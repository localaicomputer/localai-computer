import assert from "node:assert/strict";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ApiClient } from "../src/api.js";
import { parseArgs } from "../src/cli.js";
import { MEDIA_VERDICT_TEXT } from "../src/format.js";
import { fixtureFetch, machine, opts, runCli } from "./helpers.js";

const NO_AFFILIATE = /amazon|amzn\.to|tag=|ref=|\/dp\/|affiliate/i;

test("parseArgs", () => {
  const a = parseArgs(["check", "qwen3", "32b", "--gpu=RTX 4090", "--vram", "24gb", "--json"]);
  assert.deepEqual([a.command, a.model, a.gpu, a.vram, a.json], ["check", "qwen3 32b", "RTX 4090", 24, true]);
  assert.equal(parseArgs(["mcp"]).command, "mcp");
  assert.throws(() => parseArgs(["--vram", "lots"]), /gigabytes/);
  assert.throws(() => parseArgs(["--nope"]), /Unknown option/);
});

test("NVIDIA card detected: verdicts come straight from the API, source line is last and tagged", async () => {
  const { code, out } = await runCli(["--no-cache"], {
    detect: async () => machine([{ name: "NVIDIA GeForce RTX 4090", memory_gb: 24, unified: false, source: "nvidia-smi" }]),
  });
  assert.equal(code, 0);
  assert.match(out, /Machine: RTX 4090, 24 GB/);
  assert.match(out, /Runs well/);
  assert.match(out, /\(estimate\)|\(measured\)/);
  const last = out.trim().split("\n").pop()!;
  assert.equal(last, "Details and what to buy: https://localai.computer/gpus/rtx-4090?utm_source=cli");
  assert.doesNotMatch(out, NO_AFFILIATE);
});

test("RTX 4090 cannot run Llama 3.3 70B or DeepSeek R1; says what would", async () => {
  const { out } = await runCli(["check", "llama 3.3 70b", "--gpu", "rtx 4090"]);
  assert.match(out, /No, it does not fit/);
  assert.match(out, /Smallest hardware in the data that runs it/);
  assert.match(out, /AMD Radeon Pro W7900|NVIDIA|RX|Intel/);
});

test("Apple silicon is judged by installed memory, not by the chip's largest configuration", async () => {
  const mac = (gb: number) =>
    runCli(["check", "qwen3 32b", "--json"], { detect: async () => machine([{ name: "Apple M4 Pro", memory_gb: gb, unified: true, source: "system_profiler" }], "darwin", gb) });
  const small = JSON.parse((await mac(18)).out.replace(/^Detected:.*\n/, ""));
  const big = JSON.parse((await mac(64)).out.replace(/^Detected:.*\n/, ""));
  assert.equal(small.verdict, "no");
  assert.equal(small.speed, null, "no speed for a model that does not fit");
  assert.equal(big.verdict, "fits");
  assert.equal(big.speed, null, "shared-memory runs carry no speed in the API");
  assert.equal(big.quant, "Q4");
  assert.match(big.source_url, /utm_source=cli/);
  assert.ok(big.as_of);
});

test("unrecognised GPU: says so, falls back to memory size, never guesses a card", async () => {
  const { code, out } = await runCli([], {
    detect: async () => machine([{ name: "NVIDIA GeForce RTX 4090 Laptop GPU", memory_gb: 16, unified: false, source: "nvidia-smi" }]),
  });
  assert.equal(code, 0);
  assert.match(out, /not a confident match/);
  assert.match(out, /by memory size only/);
  assert.doesNotMatch(out, /tok\/s/, "speed is not shown without the exact card");
  assert.match(out, /utm_source=cli/);
  assert.match(out, /can-i-run-it/);
});

test("--gpu with an unknown name and no --vram is an error with suggestions", async () => {
  const { code, err } = await runCli(["--gpu", "RTX 3060 Laptop GPU"]);
  assert.equal(code, 1);
  assert.match(err, /No hardware called/);
  assert.match(err, /RTX 3060 12GB/);
});

test("--vram alone works with no detection on a machine that has no GPU tools", async () => {
  const { code, out } = await runCli(["--vram", "8", "--json"], { detect: async () => machine([]) });
  assert.equal(code, 0);
  const j = JSON.parse(out);
  assert.equal(j.machine.basis, "memory-only");
  assert.ok(j.fits.length > 0);
  assert.ok(j.fits.every((r: { speed: unknown }) => r.speed === null));
});

test("offline: clear error, exit code 2", async () => {
  const { code, err } = await runCli(["--gpu", "rtx 4090"], {
    clientOptions: { baseUrl: "https://localai.computer", cacheDir: null, fetch: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch },
  });
  assert.equal(code, 2);
  assert.match(err, /Could not reach https:\/\/localai\.computer/);
});

test("on-disk cache: second client does not hit the network; a dead network falls back to stale cache", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lai-cache-"));
  const log: string[] = [];
  const a = new ApiClient({ baseUrl: "https://localai.computer", fetch: fixtureFetch(log), cacheDir: dir });
  await a.search();
  assert.equal(log.length, 1);
  const b = new ApiClient({ baseUrl: "https://localai.computer", fetch: fixtureFetch(log), cacheDir: dir });
  await b.search();
  assert.equal(log.length, 1);
  assert.equal((await readdir(dir)).length, 1);
  const stale = new ApiClient({ baseUrl: "https://localai.computer", ttlMs: 0, cacheDir: dir, fetch: (async () => { throw new Error("down"); }) as typeof fetch });
  assert.ok((await stale.search()).hardware.length > 0);
  assert.equal(stale.staleServed, true);
});

test("only GET requests, only to the base URL", async () => {
  const log: string[] = [];
  await runCli(["--gpu", "rtx 4090", "--no-cache"], { clientOptions: opts(log) });
  assert.ok(log.length > 0);
  assert.ok(log.every((l) => l.startsWith("GET https://localai.computer/data/v1/")));
});

// ---- Regressions found against the real generated API (docs/agent-api.md) ----

const BAD = /undefined|\bnull\b|NaN/;
const urls = (t: string) => t.match(/https?:\/\/[^\s)\]"']+/g) ?? [];
const onlyOurUrls = (t: string) => assert.ok(urls(t).every((u) => /^https:\/\/localai\.computer\//.test(u)), `foreign url in: ${urls(t).join(" ")}`);

test("regression 1: runs the API gives no best_quant for ('no') never print 'undefined'", async () => {
  const { code, out } = await runCli(["--gpu", "RTX 4070", "--no-cache"]);
  assert.equal(code, 0);
  assert.match(out, /Does not fit/);
  assert.match(out, /needs at least \d+ GB of weights/);
  assert.doesNotMatch(out, BAD);
});

test("regression 2: Apple chips (verdict unknown, no best_quant, no speed, min_memory_gb) work with auto-detection", async () => {
  const { code, out, err } = await runCli(["--no-cache"], {
    detect: async () => machine([{ name: "Apple M3 Pro", memory_gb: 18, unified: true, source: "system_profiler" }], "darwin", 18),
  });
  assert.equal(err, "");
  assert.equal(code, 0);
  assert.match(out, /Machine: Apple M3 Pro, 18 GB unified memory/);
  assert.match(out, /Runs well/);
  assert.match(out, /Q4 /);
  assert.doesNotMatch(out, BAD);
});

test("regression 3: --vram and --gpu never inspect the machine", async () => {
  const boom = async () => { throw new Error("detection must not run"); };
  const v = await runCli(["--vram", "16", "--json", "--no-cache"], { detect: boom });
  assert.equal(v.code, 0, v.err);
  const j = JSON.parse(v.out);
  assert.equal(j.machine.basis, "memory-only");
  assert.equal(j.machine.hardware, null);
  assert.doesNotMatch(j.machine.label, /Apple/);
  const g = await runCli(["--gpu", "RTX 4090", "--no-cache"], { detect: boom });
  assert.equal(g.code, 0, g.err);
  assert.doesNotMatch(g.out, /Detected:/);
});

test("regression 4: a single memory-size variant is used and named; several variants are asked about", async () => {
  const one = await runCli(["check", "qwen3 32b", "--gpu", "RTX 3060", "--no-cache"]);
  assert.equal(one.code, 0, one.err);
  assert.match(one.out, /Machine: RTX 3060 12GB/);
  assert.match(one.out, /assuming RTX 3060 12GB, the only variant in the data/);
  const two = await runCli(["--gpu", "RTX 4060 Ti", "--no-cache"]);
  assert.equal(two.code, 1);
  assert.match(two.err, /RTX 4060 Ti 16GB/);
  assert.match(two.err, /RTX 4060 Ti 8GB/);
  // detection with unknown memory stays conservative: it does not assume a variant
  const det = await runCli(["--no-cache"], { detect: async () => machine([{ name: "NVIDIA GeForce RTX 3060", memory_gb: null, unified: false, source: "lspci" }]) });
  assert.equal(det.code, 1);
});

test("sweep: every fixture machine, with and without a model, prints no undefined/null/NaN and only localai.computer URLs", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { FIXTURES } = await import("./helpers.js");
  const names = new Map((JSON.parse(readFileSync(join(FIXTURES, "search.json"), "utf8")) as { hardware: Array<{ slug: string; name: string; kind: string }> }).hardware.map((h) => [h.slug, h]));
  const slugs = readdirSync(join(FIXTURES, "hardware")).map((f) => f.replace(/\.json$/, ""));
  assert.ok(slugs.length >= 12);
  const kinds = new Set<string>();
  for (const slug of slugs) {
    const hw = names.get(slug)!;
    kinds.add(hw.kind);
    for (const extra of [[], ["check", "qwen3 32b"], ["check", "gpt-oss 120b"], ["--json"]]) {
      const r = await runCli([...extra, "--gpu", hw.name, ...(hw.kind === "gpu" ? [] : ["--vram", "24"]), "--no-cache"]);
      assert.equal(r.code, 0, `${slug} ${extra.join(" ")}: ${r.err}`);
      const text = extra.includes("--json") ? r.out.replace(/": null/g, '": none') : r.out; // JSON may hold literal nulls; text may not
      assert.doesNotMatch(text, BAD, `${slug} ${extra.join(" ")}`);
      onlyOurUrls(r.out);
    }
  }
  assert.deepEqual([...kinds].sort(), ["apple", "gpu", "shared-memory"]);
});

test("media model: an OCR model on an RTX 3060 12GB reads the API's verdict, variant, memory, no-speed line and page", async () => {
  const { code, out } = await runCli(["check", "deepseek ocr 2", "--gpu", "RTX 3060 12GB"]);
  assert.equal(code, 0);
  assert.match(out, /DeepSeek-OCR-2 \(vision-language and OCR\): Fits/);
  assert.match(out, /BF16 weights, \d+(\.\d)? GB needed/);
  assert.match(out, /weights plus 2 GB of working room/);
  assert.match(out, /no speed figure/);
  assert.doesNotMatch(out, /tok\/s/);
  assert.match(out.trim().split("\n").pop()!, /^Details: https:\/\/localai\.computer\/(can\/rtx-3060-12gb\/run\/deepseek-ai-deepseek-ocr-2|models\/deepseek-ai-deepseek-ocr-2)\?utm_source=cli$/);
  assert.doesNotMatch(out, NO_AFFILIATE);
  const json = JSON.parse((await runCli(["check", "deepseek ocr 2", "--gpu", "RTX 3060 12GB", "--json"])).out);
  assert.equal(json.verdict, "fits");
  assert.equal(json.verdict_detail, "fits");
  assert.equal(json.kind, "vision-language");
  assert.equal(json.speed, null);
});

test("media model: an image model on an 8 GB card says streaming, not fits; wording covers every verdict_detail", async () => {
  const { out } = await runCli(["check", "flux 1 dev", "--gpu", "RTX 4060 Ti 8GB"]);
  assert.match(out, /FLUX\.1 \[dev\] \(image generation\): Runs by streaming weights/);
  assert.match(out, /runs with offloading from \d+ GB/);
  assert.deepEqual(MEDIA_VERDICT_TEXT, {
    fits: "Fits",
    offload: "Runs with offloading",
    stream: "Runs by streaming weights",
    "below-minimum": "Below the published minimum",
    no: "Does not fit",
    unknown: "No verdict",
  });
});

test("media model: a publisher's \"more than 16GB\" is printed as \"more than 16 GB\", in text and JSON (HiDream-I1 Full)", async () => {
  const { out } = await runCli(["check", "hidream i1 full", "--gpu", "RTX 3060 12GB"]);
  assert.match(out, /HiDream-I1 Full \(image generation\)/);
  assert.match(out, /the publisher states more than 16 GB of VRAM/);
  assert.doesNotMatch(out, /states 16 GB/);
  const json = JSON.parse((await runCli(["check", "hidream i1 full", "--gpu", "RTX 3060 12GB", "--json"])).out);
  assert.equal(json.official_vram_gb, 16);
  assert.equal(json.official_vram_comparator, ">");
});

test("media model: the note under an offload or stream answer names the largest component; a fit keeps the weights sentence", async () => {
  const stream = await runCli(["check", "flux 1 dev", "--gpu", "RTX 4060 Ti 8GB"]);
  assert.match(stream.out, /Runs by streaming weights/);
  assert.match(stream.out, /the memory is the largest component plus 2 GB of working room/);
  assert.doesNotMatch(stream.out, /the memory is the model weights plus 2 GB/);
  const fit = await runCli(["check", "deepseek ocr 2", "--gpu", "RTX 3060 12GB"]);
  assert.match(fit.out, /the memory is the model weights plus 2 GB of working room/);
});

test("media model on a unified-memory machine: no verdict is claimed; the model's own minimum is given", async () => {
  const { out } = await runCli(["check", "deepseek ocr 2", "--gpu", "Apple M4 Pro", "--vram", "24"]);
  assert.match(out, /DeepSeek-OCR-2 .*: No verdict/);
  assert.match(out, /We have no verdict for Apple M4 Pro/);
  assert.match(out, /fits in VRAM from \d+ GB/);
});

test("media model on a memory-only profile reads the proxy card's run", async () => {
  const { out } = await runCli(["check", "deepseek ocr 2", "--vram", "8"]);
  assert.match(out, /DeepSeek-OCR-2 .*: Does not fit/);
});

test("media runs stay out of the popularity-ranked lists and get a short section of their own", async () => {
  const { out } = await runCli(["--gpu", "RTX 3060 12GB", "--no-cache"]);
  const [runsWell] = out.split(/\n\n/).filter((b) => b.startsWith("Runs well"));
  assert.ok(runsWell, "still prints the text-model list");
  assert.doesNotMatch(runsWell, /OCR|FLUX|Whisper/);
  assert.match(out, /Image, video, speech and OCR models \(memory only, no speed\):/);
  assert.match(out, /Stable Diffusion XL 1\.0\s+Fits/);
  assert.match(out, /\.\.\. and \d+ more; ask about one by name/);
  const json = JSON.parse((await runCli(["--gpu", "RTX 3060 12GB", "--json"])).out);
  assert.ok(json.media_models.some((m: { model_slug: string; verdict_detail: string }) => m.model_slug === "deepseek-ai-deepseek-ocr-2" && m.verdict_detail === "fits"));
  assert.ok(json.fits.every((f: { model_slug: string }) => !/ocr/.test(f.model_slug)));
});
