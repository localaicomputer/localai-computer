// Everything the API (or the on-disk cache) hands us ends up printed to a terminal or returned to an
// LLM as tool text, so it is treated as untrusted: control and bidi characters are removed, strings
// are bounded, and link fields must point somewhere we expect.

export const MAX_STRING = 2000;
export const MAX_ARRAY = 20_000;
export const MAX_DEPTH = 12;

/** C0 + DEL + C1, zero-width and bidi controls, BOM. */
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

export class SanitizeError extends Error {}

export const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
export const SITE_HOSTS = ["localai.computer", "www.localai.computer"];

export function cleanString(s: string): string {
  let out = s.replace(CONTROL_RE, " ");
  if (out.length > MAX_STRING) {
    out = out.slice(0, MAX_STRING);
    const last = out.charCodeAt(out.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1); // do not leave half a surrogate pair
  }
  return out;
}

export interface SanitizeContext {
  /** Hostname of the configured base URL. */
  baseHost: string;
  /** True when the configured base URL is a loopback dev server (http allowed there). */
  baseLoopback: boolean;
}

/** The URL string if it is an acceptable link (https, or http to the loopback dev base), else null. */
export function checkUrl(value: string, ctx: SanitizeContext, hosts?: string[]): string | null {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  const httpsOk = u.protocol === "https:";
  const httpDevOk = u.protocol === "http:" && ctx.baseLoopback && u.hostname === ctx.baseHost;
  if (!httpsOk && !httpDevOk) return null;
  if (hosts && !hosts.includes(u.hostname) && u.hostname !== ctx.baseHost) return null;
  return value;
}

const SITE_ONLY_KEYS = new Set(["page_url", "kit_url"]);

/** Deep-clean parsed JSON. Throws SanitizeError when it is too deep or an array is too long. */
export function sanitizeData<T>(value: T, ctx: SanitizeContext): T {
  const walk = (v: unknown, depth: number, key?: string): unknown => {
    if (depth > MAX_DEPTH) throw new SanitizeError(`nested deeper than ${MAX_DEPTH} levels`);
    if (typeof v === "string") {
      const s = cleanString(v);
      if (key !== undefined && key.endsWith("_url")) return checkUrl(s, ctx, SITE_ONLY_KEYS.has(key) ? SITE_HOSTS : undefined);
      return s;
    }
    if (Array.isArray(v)) {
      if (v.length > MAX_ARRAY) throw new SanitizeError(`array longer than ${MAX_ARRAY} items`);
      return v.map((x) => walk(x, depth + 1));
    }
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (k === "__proto__") continue;
        out[cleanString(k)] = walk(x, depth + 1, k);
      }
      return out;
    }
    if (key !== undefined && key.endsWith("_url") && v !== null) return null; // a number or boolean where a link belongs
    return v;
  };
  return walk(value, 0) as T;
}
