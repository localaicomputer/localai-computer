import type { ApiClient } from "./api.js";
import { DEFAULT_BASE_URL } from "./meta.js";
import type { DetectedMachine } from "./detect.js";
import { matchHardware, matchModel } from "./normalize.js";
import type { HardwareFile, MediaKind, MediaVerdictDetail, ModelFile, Run, SearchHardware, SearchIndex, SearchModel, Speed, Verdict } from "./types.js";

/** An error whose message is meant for the person or agent that asked. */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserError";
  }
}

export interface MachineProfile {
  /** Human label, e.g. "Apple M3 Pro, 18 GB" or "24 GB of GPU memory". */
  label: string;
  /** The catalogue entry the machine matched, or null for memory-only. */
  hardware: SearchHardware | null;
  /** Memory the machine actually has (GB). For discrete cards this is the catalogue figure. */
  memory_gb: number | null;
  /**
   * hardware: a discrete card matched by name; verdicts come straight from the API.
   * unified-memory: an Apple or shared-memory chip, judged against the installed memory.
   * memory-only: no confident name match; fit is read from a card with the same memory, speed omitted.
   */
  basis: "hardware" | "unified-memory" | "memory-only";
  /** Catalogue entry whose runs are used for memory-only. */
  proxy: SearchHardware | null;
  notes: string[];
}

export interface RunView {
  model_slug: string;
  model_name: string;
  verdict: Verdict;
  /** Null when the API omits it (no runs, and shared-memory runs are Q4 figures stated by min_memory_gb). */
  quant: string | null;
  memory_needed_gb: number | null;
  speed: Speed | null;
  page_url: string | null;
  popularity_rank?: number;
  /** Plain-language qualifier ("after raising the GPU memory limit"). */
  note?: string;
  /** Smallest installed memory that runs it, for unified-memory chips. */
  min_memory_gb?: { default: number | null; raised: number | null };
  /** Media runs only (image, video, speech, OCR): memory is the whole answer, there is no speed or quant. */
  kind?: MediaKind;
  verdict_detail?: MediaVerdictDetail;
  basis?: "official" | "computed";
  official_vram_gb?: number;
  official_vram_comparator?: ">";
  variant?: string;
}

const MEDIA_KINDS: ReadonlySet<string> = new Set(["image", "image-edit", "video", "speech-to-text", "text-to-speech", "vision-language"]);
const MEDIA_DETAILS: ReadonlySet<string> = new Set(["fits", "offload", "stream", "below-minimum", "no", "unknown"]);
/** Only the kinds and verdicts this client knows; anything else from the API is treated as absent, never printed. */
const mediaKind = (k: unknown): MediaKind | undefined => (typeof k === "string" && MEDIA_KINDS.has(k) ? (k as MediaKind) : undefined);
const mediaDetail = (d: unknown): MediaVerdictDetail => (typeof d === "string" && MEDIA_DETAILS.has(d) ? (d as MediaVerdictDetail) : "unknown");
const mediaBasis = (b: unknown): "official" | "computed" | undefined => (b === "official" || b === "computed" ? b : undefined);

const MEM_ONLY = /^\s*(\d+(?:\.\d+)?)\s*gb(?:\s*(?:vram|gpu|of memory|memory))?\s*$/i;
const TRAILING_MEM = /^(.*?)[\s,]+(\d+(?:\.\d+)?)\s*gb\s*$/i;

function suggest(list: Array<{ name: string }>): string {
  return list.length ? ` Did you mean: ${list.map((c) => c.name).join("; ")}?` : "";
}

function memoryOnlyProfile(search: SearchIndex, gb: number, why: string): MachineProfile {
  const gpuCards = search.hardware.filter((h) => h.kind === "gpu" && h.memory_gb <= gb + 0.5);
  const proxy = gpuCards.sort((a, b) => b.memory_gb - a.memory_gb || a.slug.localeCompare(b.slug))[0] ?? null;
  const notes = [why];
  if (proxy) notes.push(`Fit is read from a ${proxy.memory_gb} GB card (${proxy.name}). Speed is not shown because it depends on the exact card.`);
  else notes.push("The data has no card with that little memory.");
  return { label: `${gb} GB of GPU memory`, hardware: null, memory_gb: gb, basis: "memory-only", proxy, notes };
}

function hardwareProfile(h: SearchHardware, memoryGb: number | null, assumedMax: boolean, extraNote?: string): MachineProfile {
  if (h.kind === "gpu") {
    return { notes: extraNote ? [extraNote] : [], label: /\d\s*gb$/i.test(h.name) ? h.name : `${h.name}, ${h.memory_gb} GB`, hardware: h, memory_gb: h.memory_gb, basis: "hardware", proxy: null };
  }
  const mem = memoryGb ?? h.memory_gb;
  const notes = extraNote ? [extraNote] : [];
  if (assumedMax) notes.push(`Installed memory unknown, so ${h.name} is judged at its largest configuration (${h.memory_gb} GB). Pass --vram <gb> for your machine.`);
  return { label: `${h.name}, ${mem} GB unified memory`, hardware: h, memory_gb: mem, basis: "unified-memory", proxy: null, notes };
}

/** Resolve text typed by a person or agent ("rtx 4090", "m4 pro 24gb", "16gb") to a profile. Never guesses. */
export function resolveHardwareInput(search: SearchIndex, input: string, vramGb?: number | null): MachineProfile {
  const memOnly = input.match(MEM_ONLY);
  if (memOnly) return memoryOnlyProfile(search, parseFloat(memOnly[1]), `Matched by memory size only (${memOnly[1]} GB).`);

  let vram = vramGb ?? null;
  const explicit = { allowVariantAssumption: true };
  let m = matchHardware(input, search.hardware, vram, explicit);
  if (m.status === "none") {
    const t = input.match(TRAILING_MEM);
    if (t) {
      vram = vram ?? parseFloat(t[2]);
      m = matchHardware(t[1], search.hardware, vram, explicit);
    }
  }
  if (m.status === "match") {
    const note = m.via === "assumed-variant" ? `"${input}" is not a full name; assuming ${m.hardware.name}, the only variant in the data.` : undefined;
    return hardwareProfile(m.hardware, m.hardware.kind === "gpu" ? null : vram, m.hardware.kind !== "gpu" && vram == null, note);
  }
  if (m.status === "ambiguous") throw new UserError(`"${input}" matches several entries (${m.candidates.map((c) => c.name).join("; ")}). Say which one, or add its memory size.`);
  if (vram != null) return memoryOnlyProfile(search, vram, `No confident match for "${input}"; matched by memory size only (${vram} GB).`);
  throw new UserError(`No hardware called "${input}" in the data.${suggest(m.suggestions)} You can also give just a memory size such as "16gb".`);
}

/** Detected machine plus optional --gpu / --vram overrides. */
export function resolveMachine(search: SearchIndex, detected: DetectedMachine | null, opts: { gpu?: string; vram?: number }): MachineProfile {
  if (opts.gpu) return resolveHardwareInput(search, opts.gpu, opts.vram);
  if (opts.vram != null && !detected) return memoryOnlyProfile(search, opts.vram, `Using the memory size you gave (${opts.vram} GB).`);
  if (!detected) throw new UserError("Nothing to check. Pass --gpu \"<name>\" or --vram <gb>.");

  const sorted = [...detected.gpus].sort((a, b) => (b.memory_gb ?? 0) - (a.memory_gb ?? 0));
  const notes: string[] = [];
  if (sorted.length > 1) notes.push(`${sorted.length} GPUs detected; showing the largest. Models are not split across cards here.`);

  for (const g of sorted) {
    const mem = opts.vram ?? g.memory_gb;
    const m = matchHardware(g.name, search.hardware, mem);
    if (m.status === "match") {
      const p = hardwareProfile(m.hardware, m.hardware.kind === "gpu" ? null : mem, m.hardware.kind !== "gpu" && mem == null);
      p.notes.unshift(...notes);
      return p;
    }
  }
  const top = sorted[0];
  const mem = opts.vram ?? top?.memory_gb ?? null;
  if (mem != null) {
    const why = top
      ? `Detected "${top.name}" but it is not a confident match for any card in the data, so fit is by memory size only.`
      : `Using the memory size you gave (${mem} GB).`;
    const p = memoryOnlyProfile(search, mem, why);
    p.notes.unshift(...notes);
    p.label = top ? `${top.name} (not in the data), ${mem} GB` : p.label;
    return p;
  }
  if (top) throw new UserError(`Detected "${top.name}" but not how much memory it has, and it is not in the data. Pass --vram <gb> (or --gpu "<name>").`);
  throw new UserError(`No GPU detected (${detected.notes.join(" ") || "no details"}). Pass --gpu "<name>" or --vram <gb>.`);
}

/** The hardware file whose runs describe this machine. */
export async function hardwareFileFor(client: ApiClient, p: MachineProfile): Promise<HardwareFile | null> {
  const slug = p.hardware?.slug ?? p.proxy?.slug;
  return slug ? client.hardware(slug) : null;
}

function toView(run: Run, p: MachineProfile): RunView {
  const base: RunView = {
    model_slug: run.model_slug,
    model_name: run.model_name,
    verdict: run.verdict,
    quant: run.best_quant ?? null,
    memory_needed_gb: run.memory_needed_gb,
    speed: run.speed ?? null,
    page_url: run.page_url ?? null,
    popularity_rank: run.popularity_rank,
  };
  const kind = mediaKind(run.kind);
  if (run.kind) {
    // A media run is a card's memory verdict, never judged against installed memory and never given a speed.
    // An unrecognised kind or verdict_detail becomes "unknown" rather than being shown as a text-model run.
    const detail = kind ? mediaDetail(run.verdict_detail) : "unknown";
    return { ...base, verdict: detail === "unknown" ? "unknown" : base.verdict, speed: null, kind: kind ?? "image", verdict_detail: detail, basis: mediaBasis(run.basis), official_vram_gb: typeof run.official_vram_gb === "number" ? run.official_vram_gb : undefined, official_vram_comparator: typeof run.official_vram_gb === "number" && run.official_vram_comparator === ">" ? ">" : undefined, variant: typeof run.variant === "string" ? run.variant : undefined };
  }
  if (p.basis === "memory-only") return { ...base, speed: null };
  if (p.basis === "unified-memory") {
    const mem = p.memory_gb;
    const mm = run.min_memory_gb;
    base.min_memory_gb = mm;
    if (mm) base.quant = "Q4"; // min_memory_gb is the Q4 figure (docs/agent-api.md)
    if (mm && mem != null) {
      if (mm.default != null && mem >= mm.default) return { ...base, verdict: "fits" };
      if (mm.raised != null && mem >= mm.raised) return { ...base, verdict: "tight", note: "only after raising the macOS GPU memory limit" };
      return { ...base, verdict: "no", speed: null };
    }
    if (run.verdict !== "unknown" && mem === p.hardware?.memory_gb) return base;
    return { ...base, verdict: "unknown", note: "usable GPU memory depends on the installed configuration" };
  }
  return base;
}

export interface CheckResult {
  profile: MachineProfile;
  as_of: string | null;
  source_url: string;
  fits: RunView[];
  tight: RunView[];
  no: RunView[];
  unknown: RunView[];
  /** Image, video, speech and OCR models this machine has a verdict for, kept out of the popularity-ranked text lists. */
  media: RunView[];
  upgrades: Array<{ model_slug: string; model_name: string; quant: string | null; options: Array<{ name: string; page_url?: string }>; min_memory_gb?: { default: number | null; raised: number | null } }>;
}

export async function viewsFor(client: ApiClient, p: MachineProfile): Promise<{ runs: RunView[]; file: HardwareFile | null }> {
  const file = await hardwareFileFor(client, p);
  return { runs: file ? (file.runs ?? []).map((r) => toView(r, p)) : [], file };
}

const byPopularity = (a: RunView, b: RunView) =>
  (a.popularity_rank ?? 1e9) - (b.popularity_rank ?? 1e9) || (b.memory_needed_gb ?? 0) - (a.memory_needed_gb ?? 0);

const VERDICT_ORDER: Record<string, number> = { fits: 0, tight: 1, no: 2, unknown: 3 };
const byMediaOrder = (a: RunView, b: RunView) =>
  (VERDICT_ORDER[a.verdict] ?? 9) - (VERDICT_ORDER[b.verdict] ?? 9) || (a.kind ?? "").localeCompare(b.kind ?? "") || a.model_name.localeCompare(b.model_name);

/** Links shown to people always point at the public site, whatever host the data came from. */
const SITE_URL = DEFAULT_BASE_URL;

export function fallbackSourceUrl(_client: ApiClient): string {
  return `${SITE_URL}/can-i-run-it`;
}

export function sourceUrlFor(client: ApiClient, p: MachineProfile, file: HardwareFile | null): string {
  return p.basis === "memory-only" || !file?.page_url ? fallbackSourceUrl(client) : file.page_url;
}

export async function checkMachine(client: ApiClient, p: MachineProfile, opts: { upgradeCount?: number } = {}): Promise<CheckResult> {
  const { runs: allRuns, file } = await viewsFor(client, p);
  const runs = allRuns.filter((r) => !r.kind);
  const media = allRuns.filter((r) => r.kind && r.verdict !== "unknown").sort(byMediaOrder);
  const fits = runs.filter((r) => r.verdict === "fits").sort(byPopularity);
  const tight = runs.filter((r) => r.verdict === "tight").sort(byPopularity);
  const no = runs.filter((r) => r.verdict === "no").sort((a, b) => (a.memory_needed_gb ?? 0) - (b.memory_needed_gb ?? 0));
  const unknown = runs.filter((r) => r.verdict === "unknown");
  const upgrades: CheckResult["upgrades"] = [];
  for (const r of no.slice(0, opts.upgradeCount ?? 3)) {
    const m = await client.model(r.model_slug).catch(() => null);
    const options = (m?.cheapest_hardware ?? [])
      .filter((h) => h.hardware_slug !== p.hardware?.slug && h.hardware_slug !== p.proxy?.slug)
      .slice(0, 1)
      .map((h) => ({ name: h.quant ? `${h.name} (${h.quant})` : h.name, page_url: h.page_url ?? h.kit_url }));
    upgrades.push({ model_slug: r.model_slug, model_name: r.model_name, quant: r.quant, options, min_memory_gb: r.min_memory_gb });
  }
  const idx = await client.index().catch(() => null);
  return { profile: p, as_of: file?.as_of ?? idx?.as_of ?? null, source_url: sourceUrlFor(client, p, file), fits, tight, no, unknown, media, upgrades };
}

export interface ModelCheck {
  profile: MachineProfile;
  model: ModelFile;
  verdict: Verdict;
  quant: string | null;
  memory_needed_gb: number | null;
  speed: Speed | null;
  note?: string;
  min_memory_gb?: { default: number | null; raised: number | null };
  /** Set for image, video, speech and OCR models. */
  media?: {
    kind: MediaKind;
    verdict_detail: MediaVerdictDetail;
    variant: string | null;
    basis: "official" | "computed" | null;
    official_vram_gb: number | null;
    official_vram_comparator: ">" | null;
    /** Smallest card size (GB) that fits it in VRAM / runs it with offloading, from the model file. */
    min_memory_gb: { fits: number | null; runs: number | null };
  };
  upgrades: Array<{ name: string; quant: string | null; page_url?: string }>;
  as_of: string | null;
  source_url: string;
}

export function resolveModelInput(search: SearchIndex, input: string): SearchModel {
  const m = matchModel(input, search.models);
  if (m.status === "match") return m.model;
  if (m.status === "ambiguous") throw new UserError(`"${input}" could be several models: ${m.candidates.map((c) => c.name).join("; ")}. Be more specific.`);
  throw new UserError(`No model called "${input}" in the data.${suggest(m.suggestions)}`);
}

export async function checkModel(client: ApiClient, p: MachineProfile, sm: SearchModel): Promise<ModelCheck> {
  const [model, { runs, file }] = await Promise.all([client.model(sm.slug), viewsFor(client, p)]);
  const run = runs.find((r) => r.model_slug === sm.slug);
  const excluded = new Set([p.hardware?.slug, p.proxy?.slug]);
  const upgrades = (model.cheapest_hardware ?? [])
    .filter((h) => !excluded.has(h.hardware_slug))
    .slice(0, 3)
    .map((h) => ({ name: h.name, quant: h.quant ?? null, page_url: h.page_url ?? h.kit_url }));
  const source = (run && p.basis !== "memory-only" ? run.page_url : null) ?? model.page_url;
  let media: ModelCheck["media"];
  let note = run ? run.note : "The data has no verdict for this machine and model.";
  const modelKind = mediaKind(model.kind);
  if (modelKind) {
    media = {
      kind: modelKind,
      verdict_detail: run?.verdict_detail ?? "unknown",
      variant: run?.variant ?? null,
      basis: run?.basis ?? null,
      official_vram_gb: run?.official_vram_gb ?? null,
      official_vram_comparator: run?.official_vram_gb != null ? run.official_vram_comparator ?? null : null,
      min_memory_gb: { fits: model.min_memory_gb?.fits ?? null, runs: model.min_memory_gb?.runs ?? null },
    };
    if (!run) note = `We have no verdict for ${p.label}: its usable GPU memory is not a fixed figure.`;
  }
  return {
    profile: p,
    model,
    verdict: run?.verdict ?? "unknown",
    quant: run?.quant ?? null,
    memory_needed_gb: run?.memory_needed_gb ?? null,
    speed: run?.speed ?? null,
    note,
    media,
    min_memory_gb: run?.min_memory_gb,
    upgrades,
    as_of: file?.as_of ?? model.as_of ?? null,
    source_url: source ?? sourceUrlFor(client, p, file),
  };
}

export interface CompareResult {
  a: { profile: MachineProfile; file: HardwareFile };
  b: { profile: MachineProfile; file: HardwareFile };
  shared: Array<{ model_name: string; model_slug: string; a: RunView; b: RunView }>;
  as_of: string | null;
  source_url: string;
}

export async function compareHardware(client: ApiClient, search: SearchIndex, aIn: string, bIn: string): Promise<CompareResult> {
  const pa = resolveHardwareInput(search, aIn);
  const pb = resolveHardwareInput(search, bIn);
  if (!pa.hardware || !pb.hardware) throw new UserError("compare needs two named hardware entries, not memory sizes.");
  const [fa, fb] = await Promise.all([client.hardware(pa.hardware.slug), client.hardware(pb.hardware.slug)]);
  // Media models have no speed and a different verdict scale; compare is about text models.
  const textOnly = (f: HardwareFile): HardwareFile => ({ ...f, runs: (f.runs ?? []).filter((r) => !r.kind) });
  const [ta, tb] = [textOnly(fa), textOnly(fb)];
  const va = new Map((ta.runs ?? []).map((r) => [r.model_slug, toView(r, pa)]));
  const shared: CompareResult["shared"] = [];
  for (const r of tb.runs ?? []) {
    const a = va.get(r.model_slug);
    if (a) shared.push({ model_name: r.model_name, model_slug: r.model_slug, a, b: toView(r, pb) });
  }
  shared.sort((x, y) => byPopularity(x.a, y.a));
  return { a: { profile: pa, file: ta }, b: { profile: pb, file: tb }, shared, as_of: fa.as_of ?? fb.as_of ?? null, source_url: fa.page_url ?? `${SITE_URL}/can-i-run-it` };
}

/** Largest model (by memory) that runs on this machine; used in summaries. */
export function largestThatFits(views: RunView[]): RunView | null {
  return [...views].filter((r) => r.verdict === "fits").sort((a, b) => (b.memory_needed_gb ?? 0) - (a.memory_needed_gb ?? 0))[0] ?? null;
}
