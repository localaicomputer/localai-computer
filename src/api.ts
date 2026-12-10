import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { UserError } from "./analysis.js";
import { DEFAULT_BASE_URL, USER_AGENT } from "./meta.js";
import { LOOPBACK_HOSTS, SanitizeError, sanitizeData, type SanitizeContext } from "./sanitize.js";
import type { HardwareFile, IndexFile, ModelFile, PicksFile, SearchIndex } from "./types.js";

export class ApiError extends Error {
  constructor(message: string, readonly kind: "offline" | "http" | "parse" = "offline") {
    super(message);
    this.name = "ApiError";
  }
}

export interface ClientOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Directory for the on-disk cache, or null to disable. */
  cacheDir?: string | null;
  ttlMs?: number;
  timeoutMs?: number;
}

/** Largest response body accepted (the biggest file the generator emits is ~110 KB). */
export const MAX_BODY_BYTES = 8 * 1024 * 1024;

/** The base URL must be https, or http on a loopback host, with no credentials. Returns it without trailing slashes. */
export function validateBaseUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new UserError(`Invalid base URL "${raw}": expected an https:// address such as ${DEFAULT_BASE_URL}.`);
  }
  if (u.username || u.password) throw new UserError("Invalid base URL: it must not contain a username or password.");
  const loopback = LOOPBACK_HOSTS.has(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) {
    throw new UserError(`Invalid base URL "${u.origin}": use https://, or http:// only for localhost, 127.0.0.1 or [::1].`);
  }
  return raw.replace(/\/+$/, "");
}

export function defaultCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.XDG_CACHE_HOME || (env.LOCALAPPDATA ?? join(homedir(), ".cache"));
  return join(root, "localai-computer");
}

/** Read-only client for the static JSON API. GET requests to the base URL only; no telemetry. */
export class ApiClient {
  readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly cacheDir: string | null;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly origin: string;
  private readonly ctx: SanitizeContext;
  private readonly memo = new Map<string, Promise<unknown>>();
  /** Set when a stale cache entry had to be served because the network failed. */
  staleServed = false;

  constructor(opts: ClientOptions = {}) {
    this.baseUrl = validateBaseUrl(opts.baseUrl ?? (process.env.LOCALAI_BASE_URL || DEFAULT_BASE_URL));
    const base = new URL(this.baseUrl);
    this.origin = base.origin;
    this.ctx = { baseHost: base.hostname, baseLoopback: LOOPBACK_HOSTS.has(base.hostname) };
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.cacheDir = opts.cacheDir === undefined ? defaultCacheDir() : opts.cacheDir;
    this.ttlMs = opts.ttlMs ?? 6 * 60 * 60 * 1000;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  url(path: string): string {
    return `${this.baseUrl}/data/v1/${path}`;
  }

  private cacheFile(url: string): string {
    const h = createHash("sha256").update(url).digest("hex").slice(0, 24);
    return join(this.cacheDir as string, `${h}.json`);
  }

  async getJson<T>(path: string): Promise<T> {
    const url = this.url(path);
    let p = this.memo.get(url) as Promise<T> | undefined;
    if (!p) {
      p = this.load<T>(url);
      this.memo.set(url, p);
      p.catch(() => this.memo.delete(url));
    }
    return p;
  }

  private async load<T>(url: string): Promise<T> {
    if (this.cacheDir) {
      try {
        const file = this.cacheFile(url);
        const s = await stat(file);
        if (Date.now() - s.mtimeMs < this.ttlMs) return sanitizeData(JSON.parse(await readFile(file, "utf8")) as T, this.ctx);
      } catch {
        /* no usable cache entry */
      }
    }
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: "GET",
        headers: { accept: "application/json", "user-agent": USER_AGENT },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const stale = await this.readStale<T>(url);
      if (stale !== undefined) {
        this.staleServed = true;
        return stale;
      }
      throw new ApiError(
        `Could not reach ${this.baseUrl} (${(err as Error).message}). Check your connection; set LOCALAI_BASE_URL to use another host.`,
        "offline",
      );
    }
    if (!res.ok) {
      throw new ApiError(`${url} answered HTTP ${res.status}.`, "http");
    }
    if (res.url) {
      let finalOrigin: string | null = null;
      try {
        finalOrigin = new URL(res.url).origin;
      } catch {
        /* unparseable: treated as a mismatch below */
      }
      if (finalOrigin !== this.origin) {
        throw new ApiError(`${url} redirected to another host (${finalOrigin ?? "unknown"}); refusing to use it.`, "http");
      }
    }
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      await res.body?.cancel().catch(() => {});
      throw new ApiError(`${url} is larger than the ${MAX_BODY_BYTES / 1024 / 1024} MB limit.`, "parse");
    }
    const text = await readLimited(res, url);
    let body: T;
    try {
      body = sanitizeData(JSON.parse(text) as T, this.ctx);
    } catch (err) {
      if (err instanceof SanitizeError) throw new ApiError(`${url} has an unexpected shape (${err.message}).`, "parse");
      throw new ApiError(`${url} did not return JSON.`, "parse");
    }
    if (this.cacheDir) {
      try {
        await mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
        await chmod(this.cacheDir, 0o700).catch(() => {});
        await writeFile(this.cacheFile(url), JSON.stringify(body), { mode: 0o600 });
      } catch {
        /* cache is best effort */
      }
    }
    return body;
  }

  private async readStale<T>(url: string): Promise<T | undefined> {
    if (!this.cacheDir) return undefined;
    try {
      return sanitizeData(JSON.parse(await readFile(this.cacheFile(url), "utf8")) as T, this.ctx);
    } catch {
      return undefined;
    }
  }

  index = () => this.getJson<IndexFile>("index.json");
  search = () => this.getJson<SearchIndex>("search.json");
  picks = () => this.getJson<PicksFile>("picks.json");
  hardware = (slug: string) => this.getJson<HardwareFile>(`hardware/${encodeURIComponent(slug)}.json`);
  model = (slug: string) => this.getJson<ModelFile>(`models/${encodeURIComponent(slug)}.json`);
}

/** Read the body as text, stopping as soon as it passes MAX_BODY_BYTES. */
async function readLimited(res: Response, url: string): Promise<string> {
  const tooBig = () => new ApiError(`${url} is larger than the ${MAX_BODY_BYTES / 1024 / 1024} MB limit.`, "parse");
  if (!res.body) {
    const t = await res.text();
    if (Buffer.byteLength(t) > MAX_BODY_BYTES) throw tooBig();
    return t;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        throw tooBig();
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(`${url} could not be read (${(err as Error).message}).`, "parse");
  }
  return Buffer.concat(chunks).toString("utf8");
}
