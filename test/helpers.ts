import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ClientOptions } from "../src/api.js";
import type { DetectedMachine } from "../src/detect.js";

const here = dirname(fileURLToPath(import.meta.url));
// compiled to dist/test; fixtures live next to package.json
export const FIXTURES = join(here, "..", "..", "fixtures", "v1");

/** fetch that serves fixtures/v1 for https://localai.computer/data/v1/* and counts requests. */
export function fixtureFetch(log: string[] = []): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    log.push(`${init?.method ?? "GET"} ${url}`);
    const m = url.match(/\/data\/v1\/(.+)$/);
    if (!m) return new Response("not found", { status: 404 });
    try {
      return new Response(await readFile(join(FIXTURES, decodeURIComponent(m[1]))), { status: 200, headers: { "content-type": "application/json" } });
    } catch {
      return new Response("not found", { status: 404 });
    }
  }) as typeof fetch;
}

export const opts = (log?: string[]): ClientOptions => ({ baseUrl: "https://localai.computer", fetch: fixtureFetch(log), cacheDir: null });

export const machine = (gpus: DetectedMachine["gpus"], platform: NodeJS.Platform = "linux", mem = 32): DetectedMachine => ({ platform, gpus, system_memory_gb: mem, notes: [] });

export async function runCli(argv: string[], deps: Partial<Parameters<typeof import("../src/cli.js").run>[1]> = {}) {
  const { run } = await import("../src/cli.js");
  let out = "";
  let err = "";
  const code = await run(argv, { stdout: (s) => (out += s), stderr: (s) => (err += s), clientOptions: opts(), ...deps });
  return { code, out, err };
}
