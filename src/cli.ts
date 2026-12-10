#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";
import { ApiClient, ApiError, type ClientOptions } from "./api.js";
import { checkMachine, checkModel, resolveMachine, resolveModelInput, UserError } from "./analysis.js";
import { detectMachine, realExec, type DetectedMachine, type Exec } from "./detect.js";
import { formatCheck, formatModelCheck } from "./format.js";
import { checkJson, modelCheckJson } from "./json.js";
import { PACKAGE_NAME, VERSION } from "./meta.js";

export interface ParsedArgs {
  command: "check" | "mcp" | "help" | "version";
  model: string | null;
  gpu?: string;
  vram?: number;
  json: boolean;
  limit: number;
  baseUrl?: string;
  noCache: boolean;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = { command: "check", model: null, json: false, limit: 8, noCache: false };
  const positional: string[] = [];
  const takeValue = (i: number, name: string): [string, number] => {
    const a = argv[i];
    const eq = a.indexOf("=");
    if (eq > 0) return [a.slice(eq + 1), i];
    if (i + 1 >= argv.length) throw new UserError(`${name} needs a value.`);
    return [argv[i + 1], i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") out.command = "help";
    else if (a === "-v" || a === "--version") out.command = "version";
    else if (a === "--json") out.json = true;
    else if (a === "--no-cache") out.noCache = true;
    else if (a === "--gpu" || a.startsWith("--gpu=")) [out.gpu, i] = takeValue(i, "--gpu");
    else if (a === "--base-url" || a.startsWith("--base-url=")) [out.baseUrl, i] = takeValue(i, "--base-url");
    else if (a === "--vram" || a.startsWith("--vram=")) {
      let v: string;
      [v, i] = takeValue(i, "--vram");
      const n = parseFloat(v.replace(/gb$/i, ""));
      if (!Number.isFinite(n) || n <= 0) throw new UserError(`--vram expects a number of gigabytes, got "${v}".`);
      out.vram = n;
    } else if (a === "--limit" || a.startsWith("--limit=")) {
      let v: string;
      [v, i] = takeValue(i, "--limit");
      out.limit = Math.max(1, parseInt(v, 10) || 8);
    } else if (a.startsWith("-")) throw new UserError(`Unknown option ${a}. Try --help.`);
    else positional.push(a);
  }
  if (positional[0] === "mcp") out.command = "mcp";
  else if (positional[0] === "check") {
    positional.shift();
    out.model = positional.join(" ") || null;
  } else if (positional[0] === "help") out.command = "help";
  else if (positional.length) throw new UserError(`Unknown command "${positional[0]}". Try --help.`);
  return out;
}

export const HELP = `${PACKAGE_NAME} ${VERSION}
Can your machine run that local AI model? Answers come from localai.computer's open data.

Usage
  ${PACKAGE_NAME} [check] [options]        Detect this machine and list what it can run
  ${PACKAGE_NAME} check <model> [options]  Answer for one model, e.g. check qwen3 32b
  ${PACKAGE_NAME} mcp                      Start the MCP server on stdio

Options
  --gpu "<name>"   Use this GPU or Mac chip instead of detecting one
  --vram <gb>      Memory in GB (unified memory for a Mac); with no match, fit is by size only
  --json           Print JSON
  --limit <n>      Models per list (default 8)
  --no-cache       Skip the on-disk cache (6 hour TTL)
  --base-url <url> API host (or LOCALAI_BASE_URL); default https://localai.computer

Only GET requests to the API host are made. No telemetry. No colour codes are printed.`;

export interface RunDeps {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  exec?: Exec;
  platform?: NodeJS.Platform;
  clientOptions?: ClientOptions;
  detect?: () => Promise<DetectedMachine>;
}

export async function run(argv: string[], deps: RunDeps): Promise<number> {
  try {
    const args = parseArgs(argv);
    if (args.command === "help") return deps.stdout(HELP + "\n"), 0;
    if (args.command === "version") return deps.stdout(VERSION + "\n"), 0;
    if (args.command === "mcp") {
      const { startMcpServer } = await import("./mcp.js");
      await startMcpServer(deps.clientOptions);
      return -1; // keep the process alive; the transport owns it
    }
    const client = new ApiClient({ baseUrl: args.baseUrl, cacheDir: args.noCache ? null : undefined, ...deps.clientOptions });
    const search = await client.search();
    // An explicit --gpu or --vram means "answer for this", so the machine is not inspected at all.
    const explicit = args.gpu != null || args.vram != null;
    const detected = explicit ? null : await (deps.detect ?? (() => detectMachine(deps.exec ?? realExec, deps.platform)))();
    const profile = resolveMachine(search, detected, { gpu: args.gpu, vram: args.vram });
    if (detected && !args.json) {
      const d = detected.gpus.map((g) => `${g.name}${g.memory_gb ? `, ${g.memory_gb} GB` : ""}`).join("; ") || "no GPU";
      deps.stdout(`Detected: ${d} (${detected.platform}, ${detected.system_memory_gb ?? "?"} GB system memory)\n`);
    }
    if (args.model) {
      const m = resolveModelInput(search, args.model);
      const c = await checkModel(client, profile, m);
      deps.stdout((args.json ? JSON.stringify(modelCheckJson(c, "cli"), null, 2) : formatModelCheck(c, "cli")) + "\n");
    } else {
      const c = await checkMachine(client, profile);
      deps.stdout((args.json ? JSON.stringify(checkJson(c, "cli"), null, 2) : formatCheck(c, "cli", args.limit)) + "\n");
    }
    if (client.staleServed) deps.stderr("note: the network was unreachable; answered from the on-disk cache, which may be out of date.\n");
    return 0;
  } catch (err) {
    if (err instanceof UserError) deps.stderr(`${err.message}\n`);
    else if (err instanceof ApiError) deps.stderr(`${err.message}\n`);
    else deps.stderr(`Unexpected error: ${(err as Error).message}\n`);
    return err instanceof ApiError ? 2 : 1;
  }
}

const isMain = (() => {
  try {
    return process.argv[1] ? import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href : false;
  } catch {
    return false;
  }
})();

if (isMain) {
  run(process.argv.slice(2), { stdout: (s) => process.stdout.write(s), stderr: (s) => process.stderr.write(s) }).then((code) => {
    if (code >= 0) process.exitCode = code;
  });
}
