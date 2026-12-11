import type { CheckResult, CompareResult, ModelCheck, RunView } from "./analysis.js";
import { largestThatFits } from "./analysis.js";
import { withUtm } from "./normalize.js";
import type { MediaKind, MediaVerdictDetail, Speed } from "./types.js";

export type Surface = "cli" | "mcp";

export function speedText(s: Speed | null): string {
  if (!s) return "";
  const n = s.tokens_per_s >= 100 ? Math.round(s.tokens_per_s) : Math.round(s.tokens_per_s * 10) / 10;
  return s.kind === "measured" ? `${n} tok/s (measured)` : `~${n} tok/s (estimate)`;
}

export const MEDIA_VERDICT_TEXT: Record<MediaVerdictDetail, string> = {
  fits: "Fits",
  offload: "Runs with offloading",
  stream: "Runs by streaming weights",
  "below-minimum": "Below the published minimum",
  no: "Does not fit",
  unknown: "No verdict",
};

export const MEDIA_KIND_TEXT: Record<MediaKind, string> = {
  image: "image generation",
  "image-edit": "image editing",
  video: "video generation",
  "speech-to-text": "speech to text",
  "text-to-speech": "text to speech",
  "vision-language": "vision-language and OCR",
};

/** What a media figure is and leaves out, in the API's words (the model file's `note` carries the longer version). */
export function mediaFootnote(kind: MediaKind, detail?: MediaVerdictDetail): string {
  // The API's own note: the weights plus 2 GB for a fit, the largest single component plus 2 GB for offload and stream.
  const basis = detail === "offload" || detail === "stream" ? "the largest component" : "the model weights";
  return `Memory only: unless the publisher states its own figure, the memory is ${basis} plus 2 GB of working room (our assumption, not a measurement). We have no speed figure for this model.${kind === "vision-language" ? " Image resolution, page size and batch size add memory on top." : kind === "video" || kind === "image" || kind === "image-edit" ? " Resolution, frame count and batch size raise it." : ""}`;
}

const gb = (n: number | null | undefined) => (n == null ? "no figure" : `${n} GB`);
const pad = (s: string, n: number) => (s.length >= n ? s : s + " ".repeat(n - s.length));

function runLine(r: RunView, w: number): string {
  const parts = [pad(r.model_name, w), pad(r.quant ?? "", 5), pad(gb(r.memory_needed_gb), 7), speedText(r.speed)];
  return "  " + parts.join(" ").trimEnd() + (r.note ? `  [${r.note}]` : "");
}

function section(title: string, rows: RunView[], limit: number): string[] {
  if (rows.length === 0) return [];
  const shown = rows.slice(0, limit);
  const w = Math.max(...shown.map((r) => r.model_name.length));
  const out = ["", `${title}`, ...shown.map((r) => runLine(r, w))];
  if (rows.length > shown.length) out.push(`  ... and ${rows.length - shown.length} more`);
  return out;
}

export function speedFootnote(rows: RunView[]): string[] {
  const kinds = new Set(rows.map((r) => r.speed?.kind).filter(Boolean));
  const out: string[] = [];
  if (kinds.has("estimate")) out.push("tok/s labelled (estimate) is calculated from memory bandwidth, not a benchmark run.");
  if (kinds.has("measured")) out.push("tok/s labelled (measured) is a published benchmark run on this hardware.");
  return out;
}

export function formatCheck(r: CheckResult, surface: Surface, limit = 8): string {
  const lines: string[] = [`Machine: ${r.profile.label}`];
  for (const n of r.profile.notes) lines.push(`  note: ${n}`);
  lines.push(...section("Runs well (most popular first):", r.fits, limit));
  lines.push(...section("Tight (may need a short context or other apps closed):", r.tight, 4));
  if (r.media.length) {
    const shown = r.media.slice(0, 6);
    const w = Math.max(...shown.map((m) => m.model_name.length));
    const n = (v: string) => r.media.filter((x) => x.verdict === v).length;
    lines.push("", `Image, video, speech and OCR models (memory only, no speed): ${n("fits")} fit, ${n("tight")} with offloading or streaming, ${n("no")} do not fit`);
    for (const m of shown) {
      lines.push("  " + `${pad(m.model_name, w)} ${pad(MEDIA_VERDICT_TEXT[m.verdict_detail ?? "unknown"], 28)} ${m.memory_needed_gb != null ? gb(m.memory_needed_gb) : ""}${m.variant ? ` (${m.variant})` : ""}`.trimEnd());
    }
    if (r.media.length > shown.length) lines.push(`  ... and ${r.media.length - shown.length} more; ask about one by name for its page`);
  }
  const big = largestThatFits(r.fits);
  if (big) lines.push("", `Largest that fits: ${big.model_name}${big.quant ? ` at ${big.quant}` : ""} (${gb(big.memory_needed_gb)})`);
  if (r.fits.length + r.tight.length === 0 && r.unknown.length > 0) lines.push("", "The data holds no verdicts for this machine yet.");
  if (r.no.length) {
    lines.push("", "Does not fit (closest misses) and the smallest way to run it:");
    for (const u of r.upgrades) {
      const run = r.no.find((x) => x.model_slug === u.model_slug);
      const need = run ? `at least ${gb(run.memory_needed_gb)} of weights` : "more memory";
      const via: string[] = [];
      if (u.options[0]) via.push(u.options[0].name);
      if (u.min_memory_gb && (u.min_memory_gb.raised ?? u.min_memory_gb.default)) via.push(`a Mac with ${u.min_memory_gb.default ?? u.min_memory_gb.raised} GB`);
      lines.push(`  ${u.model_name}: needs ${need}${via.length ? `; smallest upgrade: ${via.join(" or ")}` : ""}`);
    }
  }
  const fn = speedFootnote([...r.fits, ...r.tight]);
  if (fn.length) lines.push("", ...fn);
  lines.push("", `Data as of ${r.as_of ?? "unknown date"}.`, `Details and what to buy: ${withUtm(r.source_url, surface)}`);
  return lines.join("\n");
}

export function formatModelCheck(c: ModelCheck, surface: Surface): string {
  const lines: string[] = [`Machine: ${c.profile.label}`];
  for (const n of c.profile.notes) lines.push(`  note: ${n}`);
  if (c.media) return formatMediaCheck(c, surface, lines);
  const head: Record<string, string> = {
    fits: "Yes, it runs",
    tight: "Tight: it loads but with little headroom",
    no: "No, it does not fit",
    unknown: "Unknown",
  };
  lines.push("", `${c.model.name}: ${head[c.verdict]}${c.quant && c.verdict !== "no" ? ` at ${c.quant}` : ""}${c.memory_needed_gb != null ? ` (${c.verdict === "no" ? "at least " : ""}${gb(c.memory_needed_gb)} of weights)` : ""}`);
  if (c.note) lines.push(`  ${c.note}`);
  if (c.speed) lines.push(`  Speed: ${speedText(c.speed)}`);
  lines.push("", "Memory needed by quantization (weights only; add room for context):");
  for (const q of c.model.quants ?? []) lines.push(`  ${pad(q.quant, 5)} ${gb(q.memory_needed_gb)}`);
  if (c.min_memory_gb && (c.min_memory_gb.default || c.min_memory_gb.raised)) {
    lines.push(`  Smallest Mac memory: ${c.min_memory_gb.default ?? "none"} GB out of the box, ${c.min_memory_gb.raised ?? "none"} GB after raising the GPU limit`);
  }
  if ((c.verdict === "no" || c.verdict === "unknown") && c.upgrades.length) {
    lines.push("", "Smallest hardware in the data that runs it:");
    for (const u of c.upgrades) lines.push(`  ${u.name}${u.quant ? ` (${u.quant})` : ""}`);
  }
  const fn = speedFootnote(c.speed ? [{ speed: c.speed } as RunView] : []);
  if (fn.length) lines.push("", ...fn);
  lines.push("", `Data as of ${c.as_of ?? "unknown date"}.`, `Details and what to buy: ${withUtm(c.source_url, surface)}`);
  return lines.join("\n");
}

function formatMediaCheck(c: ModelCheck, surface: Surface, lines: string[]): string {
  const m = c.media!;
  lines.push("", `${c.model.name} (${MEDIA_KIND_TEXT[m.kind]}): ${MEDIA_VERDICT_TEXT[m.verdict_detail]}`);
  if (m.verdict_detail !== "unknown") {
    const official = m.basis === "official" && m.official_vram_gb != null;
    const via = [m.variant, official ? `the publisher states ${m.official_vram_comparator === ">" ? "more than " : ""}${gb(m.official_vram_gb!)} of VRAM` : c.memory_needed_gb != null ? `${gb(c.memory_needed_gb)} needed` : null].filter(Boolean).join(", ");
    if (via) lines.push(`  ${via}`);
    if (official) lines.push("  The verdict follows the publisher's figure.");
  } else if (c.note) {
    lines.push(`  ${c.note}`);
  }
  lines.push(`  ${mediaFootnote(m.kind, m.verdict_detail)}`);
  const { fits, runs } = m.min_memory_gb;
  if (fits != null || runs != null) {
    const parts = [];
    if (fits != null) parts.push(`fits in VRAM from ${gb(fits)}`);
    if (runs != null && runs !== fits) parts.push(`runs with offloading from ${gb(runs)}`);
    lines.push(`  Smallest card size in the data: ${parts.join(", ")}.`);
  }
  if ((m.verdict_detail === "no" || m.verdict_detail === "below-minimum" || m.verdict_detail === "unknown") && c.upgrades.length) {
    lines.push("", "Smallest hardware in the data that runs it:");
    for (const u of c.upgrades) lines.push(`  ${u.name}`);
  }
  lines.push("", `Data as of ${c.as_of ?? "unknown date"}.`, `Details: ${withUtm(c.source_url, surface)}`);
  return lines.join("\n");
}

export function formatCompare(c: CompareResult, surface: Surface, limit = 8): string {
  const { a, b } = c;
  const lines = [`${a.profile.hardware!.name} (${a.file.memory_gb} GB) vs ${b.profile.hardware!.name} (${b.file.memory_gb} GB)`];
  const cnt = (f: typeof a, v: string) => (f.file.runs ?? []).filter((r) => r.verdict === v).length;
  lines.push(`  fits: ${cnt(a, "fits")} vs ${cnt(b, "fits")} of ${(a.file.runs ?? []).length} / ${(b.file.runs ?? []).length} models in the data`);
  lines.push("", "Shared models (verdict, speed):");
  for (const s of c.shared.slice(0, limit)) {
    const cell = (r: RunView) => `${r.verdict}${r.speed ? ` ${speedText(r.speed)}` : ""}${r.verdict === "unknown" && r.min_memory_gb?.default ? ` (needs ${r.min_memory_gb.default} GB installed)` : ""}`;
    lines.push(`  ${s.model_name}: ${cell(s.a)}  |  ${cell(s.b)}`);
  }
  lines.push("", `Data as of ${c.as_of ?? "unknown date"}.`, `Details: ${withUtm(c.source_url, surface)}`);
  return lines.join("\n");
}
