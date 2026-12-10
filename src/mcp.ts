import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ApiClient, ApiError, type ClientOptions } from "./api.js";
import {
  checkMachine, checkModel, compareHardware, resolveHardwareInput, resolveModelInput, UserError,
} from "./analysis.js";
import { formatCheck, formatCompare, formatModelCheck } from "./format.js";
import { checkJson, compareJson, modelCheckJson } from "./json.js";
import { normalizeModel, withUtm } from "./normalize.js";
import { DEFAULT_BASE_URL, PACKAGE_NAME, VERSION } from "./meta.js";
import type { PickEntry } from "./types.js";

const CITE = " Always cite the returned source_url (and as_of) when you use this answer; it is the localai.computer page with the details and where to buy.";
const SPEED = " Speeds are labelled 'measured' (a published benchmark run) or 'estimate' (calculated from memory bandwidth); never present an estimate as measured.";

type ToolResult = { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };

const ok = (text: string, structured: Record<string, unknown>): ToolResult => ({ content: [{ type: "text", text }], structuredContent: structured });

async function guard(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    const msg = err instanceof UserError || err instanceof ApiError ? err.message : `Unexpected error: ${(err as Error).message}`;
    return { content: [{ type: "text", text: msg }], isError: true };
  }
}

export function createServer(clientOptions: ClientOptions = {}): McpServer {
  const client = new ApiClient(clientOptions);
  const server = new McpServer({ name: PACKAGE_NAME, version: VERSION });

  server.registerTool(
    "can_run",
    {
      title: "Can this hardware run this model?",
      description:
        "Check whether a GPU or Mac chip can run a local AI model. hardware: a name like 'RTX 4090', 'Apple M4 Pro 24GB' or just '16gb'. model: a name like 'qwen3 32b'. Returns a verdict (fits / tight / no / unknown), the best quantization, the memory it needs and the speed if known. Image, video, speech and OCR models (e.g. 'flux', 'whisper', 'deepseek ocr 2') are answered too: structuredContent then carries kind and verdict_detail (fits / offload / stream / below-minimum / no), the weights variant and the memory needed (weights plus 2 GB of working room); there is no speed or price for them." +
        SPEED + CITE,
      inputSchema: {
        hardware: z.string().max(200).describe("GPU, Apple chip (optionally with memory, e.g. 'M4 Pro 24GB') or a memory size like '16gb'"),
        model: z.string().max(200).describe("Model name, e.g. 'llama 3.1 8b' or 'gpt-oss 20b'"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ hardware, model }) =>
      guard(async () => {
        const search = await client.search();
        const profile = resolveHardwareInput(search, hardware);
        const c = await checkModel(client, profile, resolveModelInput(search, model));
        return ok(formatModelCheck(c, "mcp"), modelCheckJson(c, "mcp"));
      }),
  );

  server.registerTool(
    "recommend_hardware",
    {
      title: "Recommend hardware",
      description:
        "Recommend the smallest hardware that runs a model, and/or a pick for a memory budget or use ('run_8b_class_models' ... 'run_120b_class_models'). Give at least one of model, memory_gb, use." + SPEED + CITE,
      inputSchema: {
        model: z.string().max(200).optional().describe("Model to run, e.g. 'qwen3 32b'"),
        memory_gb: z.number().positive().max(4096).optional().describe("GPU or unified memory the person has or can afford, in GB"),
        use: z.string().max(200).optional().describe("Use case key, e.g. 'run_32b_class_models' (a fragment such as '32b' also works)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ model, memory_gb, use }) =>
      guard(async () => {
        if (!model && memory_gb == null && !use) throw new UserError("Give at least one of model, memory_gb or use.");
        const search = await client.search();
        const picks = await client.picks().catch(() => null);
        const lines: string[] = [];
        const struct: Record<string, unknown> = {};
        let source = `${DEFAULT_BASE_URL}/can-i-run-it`;
        let asOf: string | null = picks?.as_of ?? null;
        const pickLine = (label: string, p: PickEntry) => `${label}: ${p.kit_slug} - ${p.reason} (${withUtm(p.source_url, "mcp")})`;

        if (model) {
          const sm = resolveModelInput(search, model);
          const mf = await client.model(sm.slug);
          asOf = mf.as_of ?? asOf;
          source = mf.page_url ?? source;
          const opts = (mf.cheapest_hardware ?? []).slice(0, 3);
          lines.push(`${mf.name}: weights need ${(mf.quants ?? []).map((q) => `${q.memory_needed_gb} GB at ${q.quant}`).join(", ")}.`);
          lines.push(opts.length ? `Smallest hardware in the data that runs it: ${opts.map((o) => (o.quant ? `${o.name} (${o.quant})` : o.name)).join("; ")}.` : "No single card in the data runs it; see the page for multi-GPU or large-memory options.");
          struct.model = { slug: mf.slug, name: mf.name, quants: mf.quants ?? [] };
          struct.hardware = opts.map((o) => ({ slug: o.hardware_slug, name: o.name, quant: o.quant }));
          const byModel = picks?.by_model?.[sm.slug];
          if (byModel) { lines.push(pickLine("Kit", byModel)); struct.kit = byModel; source = byModel.source_url ?? source; }
        }
        if (memory_gb != null && picks) {
          const keys = Object.keys(picks.by_memory_gb ?? {}).map(Number).filter((k) => k <= memory_gb).sort((a, b) => b - a);
          const p = keys.length ? picks.by_memory_gb?.[String(keys[0])] : null;
          if (p) { lines.push(pickLine(`For ${memory_gb} GB (nearest tier at or below: ${keys[0]} GB)`, p)); struct.pick_for_memory = { tier_gb: keys[0], ...p }; if (!model && p.source_url) source = p.source_url; }
          else lines.push(`No pick in the data for ${memory_gb} GB or less.`);
        }
        if (use && picks) {
          const byUse = picks.by_use ?? {};
          const nu = normalizeModel(use);
          const key = Object.keys(byUse).find((k) => normalizeModel(k) === nu) ?? Object.keys(byUse).find((k) => normalizeModel(k).includes(nu));
          if (key) { lines.push(pickLine(`For ${key}`, byUse[key])); struct.pick_for_use = { use: key, ...byUse[key] }; if (!model && memory_gb == null) source = byUse[key].source_url ?? source; }
          else lines.push(`No pick for use "${use}". Known uses: ${Object.keys(byUse).join(", ") || "none"}.`);
        }
        const src = withUtm(source, "mcp");
        lines.push(`as_of: ${asOf ?? "unknown"}`, `source_url: ${src}`);
        return ok(lines.join("\n"), { ...struct, as_of: asOf, source_url: src });
      }),
  );

  server.registerTool(
    "list_models_for_hardware",
    {
      title: "Models that run on hardware",
      description: "List the models a GPU, Mac chip or memory size can run, most popular first, with quantization, memory and speed. Image, video, speech and OCR models appear in a separate media_models list with memory only." + SPEED + CITE,
      inputSchema: {
        hardware: z.string().max(200).describe("GPU, Apple chip (optionally with memory) or memory size like '24gb'"),
        limit: z.number().int().min(1).max(50).optional().describe("How many models to list (default 10)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ hardware, limit }) =>
      guard(async () => {
        const search = await client.search();
        const profile = resolveHardwareInput(search, hardware);
        const r = await checkMachine(client, profile, { upgradeCount: 2 });
        return ok(formatCheck(r, "mcp", limit ?? 10), checkJson(r, "mcp", limit ?? 10));
      }),
  );

  server.registerTool(
    "compare_hardware",
    {
      title: "Compare two pieces of hardware",
      description: "Compare two GPUs or Mac chips on the models both are listed for: verdict, quantization and speed side by side." + SPEED + CITE,
      inputSchema: {
        a: z.string().max(200).describe("First GPU or chip, e.g. 'RTX 4090'"),
        b: z.string().max(200).describe("Second GPU or chip, e.g. 'RTX 5090'"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ a, b }) =>
      guard(async () => {
        const search = await client.search();
        const c = await compareHardware(client, search, a, b);
        return ok(formatCompare(c, "mcp", 10), compareJson(c, "mcp"));
      }),
  );

  return server;
}

export async function startMcpServer(clientOptions: ClientOptions = {}): Promise<void> {
  const server = createServer(clientOptions);
  await server.connect(new StdioServerTransport());
}
