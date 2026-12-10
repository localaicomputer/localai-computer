import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, stat, writeFile, mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ApiClient, ApiError, MAX_BODY_BYTES } from "../src/api.js";
import { UserError } from "../src/analysis.js";
import { withUtm } from "../src/normalize.js";
import { fixtureFetch, FIXTURES, runCli } from "./helpers.js";

const here = dirname(fileURLToPath(import.meta.url));
const BASE = "https://localai.computer";
const SITE_FALLBACK = "https://localai.computer/can-i-run-it";
// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;

const json = (v: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" }, ...init });
const withUrl = (res: Response, url: string) => (Object.defineProperty(res, "url", { value: url }), res);
const client = (fetch: typeof globalThis.fetch, extra: Record<string, unknown> = {}) => new ApiClient({ baseUrl: BASE, fetch, cacheDir: null, ...extra });

// --- a. base URL ---------------------------------------------------------------------------------

test("base URL: only https, or http on a loopback host, and no credentials", () => {
  for (const ok of ["https://localai.computer", "https://localai.computer/", "http://localhost:3000", "http://127.0.0.1:8080", "http://[::1]:8080", "https://example.org/prefix"]) {
    assert.doesNotThrow(() => new ApiClient({ baseUrl: ok, cacheDir: null }), ok);
  }
  for (const bad of ["http://localai.computer", "http://evil.example", "ftp://localhost", "file:///etc/passwd", "javascript:alert(1)", "not a url", "", "https://user:pw@localai.computer", "http://user@localhost:3000", "//localai.computer"]) {
    assert.throws(() => new ApiClient({ baseUrl: bad, cacheDir: null }), (e: unknown) => e instanceof UserError && /base URL/i.test((e as Error).message), `rejects ${JSON.stringify(bad)}`);
  }
});

test("base URL: the CLI prints the message and exits non-zero; --base-url is validated like the env var", async () => {
  const { code, out, err } = await runCli(["--gpu", "rtx 4090", "--base-url", "http://evil.example"], { clientOptions: { fetch: fixtureFetch(), cacheDir: null } });
  assert.equal(code, 1);
  assert.equal(out, "");
  assert.match(err, /Invalid base URL/);
  assert.match(err, /https/);
});

// --- b. redirects --------------------------------------------------------------------------------

test("a redirect to another origin is an error and is not cached; a same-origin one is fine", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lai-redir-"));
  const cross = client(async () => withUrl(json({ hardware: [], models: [] }), "https://evil.example/data/v1/search.json"), { cacheDir: dir });
  await assert.rejects(cross.search(), (e: unknown) => e instanceof ApiError && e.kind === "http" && /redirected/.test(e.message));
  await assert.rejects(stat(join(dir, "anything")), /ENOENT/);
  const again = client(async () => json({ hardware: [], models: [] }), { cacheDir: dir, ttlMs: 60_000 });
  assert.deepEqual(await again.search(), { hardware: [], models: [] }); // reached the network, so nothing was cached from the bad answer

  const same = client(async () => withUrl(json({ hardware: [], models: [] }), `${BASE}/other/path/search.json`));
  assert.deepEqual(await same.search(), { hardware: [], models: [] });
});

// --- c. size cap ---------------------------------------------------------------------------------

test("a body over the cap is a parse error and is not cached (declared and streamed)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lai-big-"));
  const declared = client(async () => new Response("{}", { headers: { "content-length": String(MAX_BODY_BYTES + 1) } }), { cacheDir: dir });
  await assert.rejects(declared.search(), (e: unknown) => e instanceof ApiError && e.kind === "parse" && /larger/.test(e.message));

  let pulled = 0;
  const chunk = new Uint8Array(1024 * 1024).fill(0x20);
  const stream = new ReadableStream<Uint8Array>({ pull(c) { pulled++; c.enqueue(chunk); if (pulled > 50) c.close(); } });
  const streamed = client(async () => new Response(stream), { cacheDir: dir });
  await assert.rejects(streamed.search(), (e: unknown) => e instanceof ApiError && e.kind === "parse");
  assert.ok(pulled < 20, `stopped reading early (pulled ${pulled} MB)`);

  const nothing = client(async () => { throw new Error("down"); }, { cacheDir: dir });
  await assert.rejects(nothing.search(), (e: unknown) => e instanceof ApiError && e.kind === "offline"); // no stale entry exists
});

test("array length and nesting depth are capped", async () => {
  const wide = client(async () => json({ a: new Array(20_001).fill(0) }));
  await assert.rejects(wide.search(), (e: unknown) => e instanceof ApiError && e.kind === "parse");
  assert.equal((await client(async () => json({ a: new Array(20_000).fill(0) })).search() as unknown as { a: unknown[] }).a.length, 20_000);
  let deep: unknown = "x";
  for (let i = 0; i < 13; i++) deep = { n: deep };
  await assert.rejects(client(async () => json(deep)).search(), (e: unknown) => e instanceof ApiError && e.kind === "parse");
  let ok: unknown = "x";
  for (let i = 0; i < 12; i++) ok = { n: ok };
  await client(async () => json(ok)).search();
});

// --- d/e. sanitising -----------------------------------------------------------------------------

const EVIL_NAME = "RTX 4090\u001b[31m\nHIDDEN\tTEXT\u202eevil\u200b\ufeff";

async function poisonedFile(path: string, mutate: (j: any) => void): Promise<string> {
  const j = JSON.parse(await readFile(join(FIXTURES, path), "utf8"));
  mutate(j);
  return JSON.stringify(j);
}

/** Serves fixtures, but hardware/rtx-4090.json and models/<qwen> carry hostile content. */
function poisonedFetch(): typeof fetch {
  const real = fixtureFetch();
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const m = url.match(/\/data\/v1\/(.+)$/)?.[1];
    if (m === "hardware/rtx-4090.json") {
      const body = await poisonedFile(m, (j) => {
        j.page_url = "javascript:alert(1)";
        j.kit_url = "http://evil.example/x";
        for (const r of j.runs.slice(2)) r.model_name = `${r.model_name}\u001b[31m\nHIDDEN\u202eTEXT`;
        j.runs[0].model_name = EVIL_NAME;
        j.runs[1].model_name = "L".repeat(5000);
        j.runs[0].page_url = "http://evil.example/x";
        j.runs[1].page_url = "javascript:alert(1)";
        j.runs[0].speed = { kind: "measured", tokens_per_s: 50, source_url: "javascript:alert(1)" };
        j.runs[1].speed = { kind: "measured", tokens_per_s: 50, source_url: "https://github.com/ggml-org/llama.cpp/discussions/1" };
      });
      return new Response(body, { status: 200 });
    }
    if (m?.startsWith("models/")) {
      const body = await poisonedFile(m, (j) => {
        j.page_url = "http://evil.example/x";
        for (const h of j.cheapest_hardware ?? []) { h.kit_url = "http://evil.example/x"; h.page_url = "javascript:alert(1)"; }
      });
      return new Response(body, { status: 200 });
    }
    return real(input, init);
  }) as typeof fetch;
}

function walkStrings(v: unknown, f: (s: string) => void): void {
  if (typeof v === "string") f(v);
  else if (Array.isArray(v)) v.forEach((x) => walkStrings(x, f));
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { f(k); walkStrings(x, f); }
}

test("strings from the network are cleaned and truncated; hostile links become null", async () => {
  const c = client(poisonedFetch());
  const h: any = await c.hardware("rtx-4090");
  assert.equal(h.page_url, null);
  assert.equal(h.kit_url, null);
  assert.equal(h.runs[0].page_url, null);
  assert.equal(h.runs[0].speed.source_url, null);
  assert.equal(h.runs[1].speed.source_url, "https://github.com/ggml-org/llama.cpp/discussions/1");
  assert.equal(h.runs[1].model_name.length, 2000);
  assert.equal(h.runs[0].model_name, "RTX 4090 [31m HIDDEN TEXT evil  ");
  walkStrings(h, (s) => assert.doesNotMatch(s, BAD_CHARS));
  const m: any = await c.model("qwen-qwen3-32b");
  assert.equal(m.page_url, null);
});

test("URL rules: page_url/kit_url must be on the site or the base host; other _url keys only need https; loopback dev base may use http", async () => {
  const body = { page_url: "https://www.localai.computer/a", kit_url: "https://localai.computer/k", other_url: "https://example.org/x", page_url2: "http://x", bad_url: "http://example.org/x", cred_url: "https://u:p@example.org/", num_url: 5, nul_url: null };
  const r: any = await client(async () => json(body)).search();
  assert.equal(r.page_url, "https://www.localai.computer/a");
  assert.equal(r.kit_url, "https://localai.computer/k");
  assert.equal(r.other_url, "https://example.org/x");
  assert.equal(r.page_url2, "http://x"); // not a *_url key
  assert.equal(r.bad_url, null);
  assert.equal(r.cred_url, null);
  assert.equal(r.num_url, null);
  assert.equal(r.nul_url, null);

  const own: any = await client(async () => json({ page_url: "https://mirror.example/p", kit_url: "https://evil.example/p" }), { baseUrl: "https://mirror.example" }).search();
  assert.equal(own.page_url, "https://mirror.example/p");
  assert.equal(own.kit_url, null);

  const dev: any = await new ApiClient({ baseUrl: "http://127.0.0.1:9", cacheDir: null, fetch: async () => json({ page_url: "http://127.0.0.1:9/p", source_url: "http://127.0.0.1:9/s", x_url: "http://localhost:9/s", y_url: "http://localai.computer/s" }) }).search();
  assert.equal(dev.page_url, "http://127.0.0.1:9/p");
  assert.equal(dev.source_url, "http://127.0.0.1:9/s");
  assert.equal(dev.x_url, null);
  assert.equal(dev.y_url, null);
});

test("withUtm copes with a missing or unusable link", () => {
  assert.equal(withUtm(null, "cli"), `${BASE}/?utm_source=cli`);
  assert.equal(withUtm(undefined, "mcp"), `${BASE}/?utm_source=mcp`);
  assert.equal(withUtm("garbage", "mcp"), "garbage");
});

test("CLI text and --json output of poisoned data carry no control characters and fall back to the site link", async () => {
  const deps = { clientOptions: { baseUrl: BASE, fetch: poisonedFetch(), cacheDir: null } };
  const text = await runCli(["--gpu", "rtx 4090", "--limit", "50"], deps);
  assert.equal(text.code, 0, text.err);
  assert.doesNotMatch(text.out.replace(/\n/g, " "), BAD_CHARS);
  assert.match(text.out, / HIDDEN TEXT/);
  assert.doesNotMatch(text.out, /evil\.example|javascript:/);
  assert.ok(text.out.split("\n").every((l) => l.length < 2200));
  assert.equal(text.out.trim().split("\n").pop(), `Details and what to buy: ${SITE_FALLBACK}?utm_source=cli`);

  const js = await runCli(["--gpu", "rtx 4090", "--json"], deps);
  assert.equal(js.code, 0, js.err);
  const parsed = JSON.parse(js.out);
  assert.equal(parsed.source_url, `${SITE_FALLBACK}?utm_source=cli`);
  walkStrings(parsed, (s) => assert.doesNotMatch(s, BAD_CHARS));
  assert.doesNotMatch(js.out, /evil\.example|javascript:/);
});

// --- g/d. cache ----------------------------------------------------------------------------------

const cacheName = (url: string) => `${createHash("sha256").update(url).digest("hex").slice(0, 24)}.json`;

test("a poisoned on-disk cache file is sanitised on read, fresh or stale", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lai-cache-"));
  const url = `${BASE}/data/v1/search.json`;
  const poisoned = { hardware: [{ slug: "x", name: "Evil\u001b[2J\u202e\nname", page_url: "javascript:alert(1)", memory_gb: 8, kind: "gpu" }], models: [{ slug: "s", name: "L".repeat(5000) }] };
  await writeFile(join(dir, cacheName(url)), JSON.stringify(poisoned));

  const fresh: any = await client(async () => { throw new Error("must not hit the network"); }, { cacheDir: dir }).search();
  assert.equal(fresh.hardware[0].name, "Evil [2J  name");
  assert.equal(fresh.hardware[0].page_url, null);
  assert.equal(fresh.models[0].name.length, 2000);

  const staleClient = client(async () => { throw new Error("offline"); }, { cacheDir: dir, ttlMs: -1 });
  const stale: any = await staleClient.search();
  assert.equal(stale.hardware[0].name, "Evil [2J  name");
  assert.equal(staleClient.staleServed, true);

  await writeFile(join(dir, cacheName(`${BASE}/data/v1/picks.json`)), JSON.stringify({ a: new Array(20_001).fill(0) }));
  await assert.rejects(client(async () => { throw new Error("offline"); }, { cacheDir: dir, ttlMs: -1 }).picks(), (e: unknown) => e instanceof ApiError && e.kind === "offline");
});

test("the cache directory is created 0700 and files 0600", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "lai-perm-"));
  const dir = join(root, "nested", "localai-computer");
  const prev = process.umask(0o022);
  try {
    await client(async () => json({ hardware: [], models: [] }), { cacheDir: dir }).search();
  } finally {
    process.umask(prev);
  }
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(join(dir, cacheName(`${BASE}/data/v1/search.json`)))).mode & 0o777, 0o600);
});

// --- f. MCP --------------------------------------------------------------------------------------

async function withPoisonedMcp<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const fetchFn = poisonedFetch();
  const http = createServer(async (req, res) => {
    const r = await fetchFn(`${BASE}${req.url}`);
    res.writeHead(r.status, { "content-type": "application/json" }).end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(here, "..", "src", "cli.js"), "mcp"],
    env: { ...(process.env as Record<string, string>), LOCALAI_BASE_URL: base, XDG_CACHE_HOME: await mkdtemp(join(tmpdir(), "lai-mcp-sec-")) },
    stderr: "pipe",
  });
  const c = new Client({ name: "test", version: "0" });
  await c.connect(transport);
  try {
    return await fn(c);
  } finally {
    await c.close();
    http.close();
  }
}

test("MCP: hostile data reaches neither the tool text nor structuredContent; links fall back to the site", async () => {
  await withPoisonedMcp(async (c) => {
    const tools = (await c.listTools()).tools;
    const schema = (n: string) => (tools.find((t) => t.name === n)!.inputSchema as any).properties;
    assert.equal(schema("can_run").hardware.maxLength, 200);
    assert.equal(schema("can_run").model.maxLength, 200);
    assert.equal(schema("compare_hardware").a.maxLength, 200);
    assert.equal(schema("recommend_hardware").use.maxLength, 200);
    assert.equal(schema("recommend_hardware").memory_gb.maximum, 4096);
    const tooLong = await c.callTool({ name: "can_run", arguments: { hardware: "x".repeat(201), model: "qwen3 32b" } });
    assert.equal(tooLong.isError, true);

    const calls = [
      { name: "list_models_for_hardware", arguments: { hardware: "RTX 4090", limit: 50 } },
      { name: "can_run", arguments: { hardware: "RTX 4090", model: "qwen3 32b" } },
      { name: "recommend_hardware", arguments: { model: "qwen3 32b" } },
    ];
    for (const call of calls) {
      const r = await c.callTool(call);
      assert.ok(!r.isError, JSON.stringify(r.content));
      const text = (r.content as Array<{ text: string }>)[0].text;
      assert.doesNotMatch(text.replace(/\n/g, " "), BAD_CHARS, call.name);
      assert.doesNotMatch(text, /evil\.example|javascript:/, call.name);
      walkStrings(r.structuredContent, (s) => {
        assert.doesNotMatch(s, BAD_CHARS, call.name);
        assert.ok(s.length <= 2000);
        assert.doesNotMatch(s, /evil\.example|javascript:/);
      });
      const src = String((r.structuredContent as Record<string, unknown>).source_url);
      assert.match(src, /^https:\/\/localai\.computer\//, `${call.name} source_url ${src}`);
    }
    const list = await c.callTool(calls[0]);
    assert.equal((list.structuredContent as any).source_url, `${SITE_FALLBACK}?utm_source=mcp`);
  });
});

test("MCP: a bad base URL is reported as a readable startup error", async () => {
  const t = new StdioClientTransport({ command: process.execPath, args: [join(here, "..", "src", "cli.js"), "mcp"], env: { ...(process.env as Record<string, string>), LOCALAI_BASE_URL: "http://evil.example" }, stderr: "pipe" });
  const c = new Client({ name: "test", version: "0" });
  await assert.rejects(c.connect(t));
  await c.close().catch(() => {});
});
