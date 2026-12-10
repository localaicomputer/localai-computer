import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { FIXTURES } from "./helpers.js";

const here = dirname(fileURLToPath(import.meta.url));
const NO_AFFILIATE = /amazon|amzn\.to|tag=|\/dp\//i;

async function withServer<T>(fn: (client: Client, base: string) => Promise<T>): Promise<T> {
  const http = createServer(async (req, res) => {
    try {
      const body = await readFile(join(FIXTURES, new URL(req.url!, "http://x").pathname.replace(/^\/data\/v1\//, "")));
      res.writeHead(200, { "content-type": "application/json" }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(here, "..", "src", "cli.js"), "mcp"],
    env: { ...process.env as Record<string, string>, LOCALAI_BASE_URL: base, XDG_CACHE_HOME: await mkdtemp(join(tmpdir(), "lai-mcp-")) },
    stderr: "pipe",
  });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport); // performs initialize
  try {
    return await fn(client, base);
  } finally {
    await client.close();
    http.close();
  }
}

test("MCP over stdio: initialize, tools/list, tools/call", async () => {
  await withServer(async (client) => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["can_run", "compare_hardware", "list_models_for_hardware", "recommend_hardware"]);
    for (const t of tools) assert.match(t.description ?? "", /source_url/, `${t.name} tells the agent to cite source_url`);

    const r = await client.callTool({ name: "can_run", arguments: { hardware: "RTX 4090", model: "qwen3 32b" } });
    const sc = r.structuredContent as Record<string, unknown>;
    assert.equal(sc.verdict, "fits");
    assert.equal(sc.as_of, "2026-12-10");
    assert.match(String(sc.source_url), /^http:\/\/127\.0\.0\.1:\d+\/|^https:\/\/localai\.computer\//);
    assert.match(String(sc.source_url), /utm_source=mcp/);
    const text = (r.content as Array<{ text: string }>)[0].text;
    assert.match(text, /Details and what to buy: .*utm_source=mcp/);
    assert.doesNotMatch(text, NO_AFFILIATE);
  });
});

test("MCP: the other three tools answer, label speeds, and report bad input as tool errors", async () => {
  await withServer(async (client) => {
    const rec = await client.callTool({ name: "recommend_hardware", arguments: { model: "qwen3 32b", memory_gb: 24 } });
    assert.ok((rec.structuredContent as { source_url: string }).source_url.includes("utm_source=mcp"));
    assert.match((rec.content as Array<{ text: string }>)[0].text, /Smallest hardware/);

    const list = await client.callTool({ name: "list_models_for_hardware", arguments: { hardware: "rtx 3090", limit: 3 } });
    const fits = (list.structuredContent as { fits: Array<{ speed: { kind: string } | null }> }).fits;
    assert.equal(fits.length > 0 && fits.length <= 3, true);
    assert.ok(fits.every((f) => f.speed === null || ["measured", "estimate"].includes(f.speed.kind)));

    const cmp = await client.callTool({ name: "compare_hardware", arguments: { a: "rtx 4090", b: "rtx 3090" } });
    assert.ok((cmp.structuredContent as { shared_models: unknown[] }).shared_models.length > 0);

    const bad = await client.callTool({ name: "can_run", arguments: { hardware: "rtx 9999", model: "qwen3 32b" } });
    assert.equal(bad.isError, true);
  });
});

test("MCP: all four tools, on a gpu, an Apple chip and a memory size, print no undefined/null/NaN and only localai.computer URLs", async () => {
  await withServer(async (client) => {
    const calls = [
      { name: "can_run", arguments: { hardware: "RTX 4070", model: "gpt-oss 20b" } },
      { name: "can_run", arguments: { hardware: "Apple M3 Pro 18gb", model: "qwen3 32b" } },
      { name: "can_run", arguments: { hardware: "16gb", model: "qwen3 14b" } },
      { name: "recommend_hardware", arguments: { model: "gpt-oss 120b" } },
      { name: "recommend_hardware", arguments: { memory_gb: 24, use: "32b" } },
      { name: "list_models_for_hardware", arguments: { hardware: "Apple M4 Pro 24gb", limit: 5 } },
      { name: "list_models_for_hardware", arguments: { hardware: "RTX 4070", limit: 5 } },
      { name: "compare_hardware", arguments: { a: "RTX 4090", b: "Apple M4 Pro" } },
    ];
    for (const c of calls) {
      const r = await client.callTool(c);
      const label = `${c.name} ${JSON.stringify(c.arguments)}`;
      assert.notEqual(r.isError, true, label + " " + JSON.stringify(r.content));
      const text = (r.content as Array<{ text: string }>)[0].text;
      assert.doesNotMatch(text, /undefined|\bnull\b|NaN/, label);
      const urls = [...text.matchAll(/https?:\/\/[^\s)\]"']+/g)].map((m) => m[0]);
      assert.ok(urls.length > 0, label + " has a source url");
      assert.ok(urls.every((u) => /^https:\/\/localai\.computer\//.test(u)), `${label}: ${urls.join(" ")}`);
      const sc = JSON.stringify(r.structuredContent);
      assert.ok(!/undefined|NaN/.test(sc), label);
      assert.ok(typeof (r.structuredContent as { source_url?: string }).source_url === "string", label + " structured source_url");
      assert.ok(typeof (r.structuredContent as { as_of?: string | null }).as_of !== "undefined", label + " as_of");
    }
  });
});

test("MCP can_run answers for a media model with kind, verdict_detail, variant and no speed", async () => {
  await withServer(async (client) => {
    const r = await client.callTool({ name: "can_run", arguments: { hardware: "RTX 3060 12GB", model: "deepseek ocr 2" } });
    assert.notEqual(r.isError, true, JSON.stringify(r.content));
    const sc = r.structuredContent as Record<string, unknown>;
    assert.equal(sc.verdict, "fits");
    assert.equal(sc.verdict_detail, "fits");
    assert.equal(sc.kind, "vision-language");
    assert.equal(sc.speed, null);
    assert.ok(typeof sc.variant === "string");
    assert.match(String(sc.source_url), /utm_source=mcp/);
    const text = (r.content as Array<{ text: string }>)[0].text;
    assert.match(text, /Fits/);
    assert.match(text, /no speed figure/);
    assert.match(text, /Details: https:\/\/localai\.computer\//);
  });
});
