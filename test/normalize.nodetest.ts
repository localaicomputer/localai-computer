import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { matchHardware, matchModel, normalizeHardware, withUtm } from "../src/normalize.js";
import type { SearchIndex } from "../src/types.js";
import { FIXTURES } from "./helpers.js";

const search = JSON.parse(readFileSync(join(FIXTURES, "search.json"), "utf8")) as SearchIndex;

test("normalizeHardware strips vendor words and marks", () => {
  assert.equal(normalizeHardware("NVIDIA GeForce RTX 4090"), "rtx 4090");
  assert.equal(normalizeHardware("AMD Radeon(TM) RX 7900 XTX"), "rx 7900 xtx");
  assert.equal(normalizeHardware("Apple M4 Pro"), "m4 pro");
});

test("exact names match, vendor spelling does not matter", () => {
  const m = matchHardware("NVIDIA GeForce RTX 4090", search.hardware);
  assert.equal(m.status, "match");
  if (m.status === "match") assert.equal(m.hardware.slug, "rtx-4090");
  const x = matchHardware("AMD Radeon RX 7900 XTX", search.hardware);
  assert.ok(x.status === "match" && x.hardware.slug === "rx-7900-xtx");
});

test("a laptop part or a neighbouring model never matches the desktop card", () => {
  assert.equal(matchHardware("NVIDIA GeForce RTX 4090 Laptop GPU", search.hardware, 16).status, "none");
  assert.equal(matchHardware("NVIDIA GeForce RTX 4080 Laptop GPU", search.hardware, 12).status, "none");
  assert.equal(matchHardware("RTX 4075", search.hardware).status, "none");
});

test("a name missing only its memory suffix needs the memory to agree", () => {
  const ok = matchHardware("NVIDIA GeForce RTX 3060", search.hardware, 12);
  assert.ok(ok.status === "match" && ok.hardware.slug === "rtx-3060-12gb");
  assert.equal(matchHardware("NVIDIA GeForce RTX 3060", search.hardware, 8).status, "none");
  assert.equal(matchHardware("NVIDIA GeForce RTX 3060", search.hardware, null).status, "none");
});

test("models: exact alias, then fewest extra words, ties are ambiguous", () => {
  const a = matchModel("qwen3 32b", search.models);
  assert.ok(a.status === "match" && a.model.slug === "qwen-qwen3-32b");
  const b = matchModel("gpt-oss 120b", search.models);
  assert.ok(b.status === "match" && b.model.slug === "openai-gpt-oss-120b");
  assert.equal(matchModel("llama", search.models).status, "ambiguous");
  assert.equal(matchModel("not a model", search.models).status, "none");
});

test("models: words written apart or together still find the model", () => {
  const a = matchModel("hunyuan video", search.models);
  assert.ok(a.status === "match" && a.model.slug === "tencent-hunyuanvideo");
  const b = matchModel("hunyuan video 1.5", search.models);
  assert.ok(b.status === "match" && b.model.slug === "tencent-hunyuanvideo-1-5");
  const c = matchModel("hunyuan ocr", search.models);
  assert.ok(c.status === "match" && c.model.slug === "tencent-hunyuanocr");
  const d = matchModel("deepseekocr 2", search.models);
  assert.ok(d.status === "match" && d.model.slug === "deepseek-ai-deepseek-ocr-2");
  assert.equal(matchModel("hunyuan audio", search.models).status, "none");
});

test("withUtm tags once and keeps existing query", () => {
  assert.equal(withUtm("https://localai.computer/gpus/rtx-4090", "mcp"), "https://localai.computer/gpus/rtx-4090?utm_source=mcp");
  assert.equal(withUtm("https://localai.computer/x?utm_source=hf", "cli"), "https://localai.computer/x?utm_source=hf");
});

test("an unambiguous memory variant is assumed only when the caller opts in; several variants are ambiguous", () => {
  const off = matchHardware("RTX 3060", search.hardware);
  assert.equal(off.status, "none");
  const on = matchHardware("RTX 3060", search.hardware, null, { allowVariantAssumption: true });
  assert.ok(on.status === "match" && on.hardware.slug === "rtx-3060-12gb" && on.via === "assumed-variant");
  const two = matchHardware("RTX 4060 Ti", search.hardware, null, { allowVariantAssumption: true });
  assert.ok(two.status === "ambiguous" && two.candidates.length === 2);
  // a stated memory size that disagrees is never overridden
  assert.equal(matchHardware("RTX 3060", search.hardware, 8, { allowVariantAssumption: true }).status, "none");
});
