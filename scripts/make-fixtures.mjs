// Copies a subset of a real generated agent API into packages/cli/fixtures/v1/.
// Nothing is re-derived: the files are byte copies, so tests see the real shapes.
//   node scripts/make-fixtures.mjs <path to public/data/v1>
// (the generator is scripts/generate-agent-api.ts in the site repo; contract: docs/agent-api.md)
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const src = resolve(process.argv[2] ?? "");
if (!process.argv[2] || !existsSync(join(src, "index.json"))) {
  console.error("usage: node scripts/make-fixtures.mjs <path to public/data/v1>");
  process.exit(1);
}
const out = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "v1");

// gpu, apple and shared-memory kinds; two RTX 4060 Ti sizes make "RTX 4060 Ti" ambiguous;
// RTX 3060 has only a 12 GB entry, so "RTX 3060" is an unambiguous variant.
const HARDWARE = [
  "rtx-4090", "rtx-3090", "rtx-4070", "rtx-3060-12gb", "rtx-4060-ti-8gb", "rtx-4060-ti-16gb",
  "rx-7900-xtx", "rtx-5090", "apple-m3-pro", "apple-m4-pro", "nvidia-dgx-spark-128gb", "amd-ryzen-ai-max-plus-395",
];
const MODELS = [
  "qwen-qwen3-4b", "qwen-qwen3-8b", "qwen-qwen3-14b", "qwen-qwen3-32b", "openai-gpt-oss-20b", "openai-gpt-oss-120b",
  "meta-llama-llama-3.1-8b-instruct", "meta-llama-llama-3.1-70b-instruct", "meta-llama-llama-3.3-70b-instruct", "google-gemma-4-31b-it", "deepseek-ai-deepseek-r1",
  // media models (API 1.1): a vision-language model, an image model, a video model with an official figure
  "deepseek-ai-deepseek-ocr-2", "black-forest-labs-flux-1-dev", "tencent-hunyuanvideo",
];
const KITS = ["rtx-3060-12gb-upgrade-kit", "rtx-4060-ti-16gb-upgrade-kit", "macbook-pro-16-inch-m5-pro-64gb"];

// memory-only answers read a stand-in card (largest gpu with at most that memory, then slug order),
// so include the stand-ins for the memory sizes the tests use.
const searchAll = JSON.parse(readFileSync(join(src, "search.json"), "utf8"));
for (const gb of [8, 16, 24]) {
  const proxy = searchAll.hardware.filter((h) => h.kind === "gpu" && h.memory_gb <= gb + 0.5)
    .sort((a, b) => b.memory_gb - a.memory_gb || a.slug.localeCompare(b.slug))[0];
  if (proxy && !HARDWARE.includes(proxy.slug)) HARDWARE.push(proxy.slug);
}

rmSync(out, { recursive: true, force: true });
const copy = (rel) => {
  const to = join(out, rel);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(join(src, rel), to);
};
for (const f of ["index.json", "search.json", "picks.json"]) copy(f);
const models = new Set(MODELS);
for (const h of HARDWARE) {
  copy(`hardware/${h}.json`);
  // the closest misses are the models "check" looks up for upgrade advice
  const runs = JSON.parse(readFileSync(join(src, `hardware/${h}.json`), "utf8")).runs ?? [];
  const miss = runs.filter((r) => r.verdict === "no" && !r.kind).sort((a, b) => a.memory_needed_gb - b.memory_needed_gb).slice(0, 3);
  for (const r of miss) models.add(r.model_slug);
}
for (const m of models) copy(`models/${m}.json`);
for (const k of KITS) copy(`kits/${k}.json`);
console.log(`fixtures copied from ${src}: ${HARDWARE.length} hardware, ${models.size} models, ${KITS.length} kits`);
