// Shapes of the static JSON API (EXECUTION.md, "Agent API sozlesmesi").
// Fields marked "extension" are not in the written contract yet; see README / hand-off notes.

export type HardwareKind = "gpu" | "apple" | "shared-memory";
export type Verdict = "fits" | "tight" | "no" | "unknown";
/** Image, video, speech and OCR / vision-language models. A model without `kind` is a text LLM. */
export type MediaKind = "image" | "image-edit" | "video" | "speech-to-text" | "text-to-speech" | "vision-language";
/** How a card runs a media model; `verdict` maps offload and stream to tight, below-minimum to no. */
export type MediaVerdictDetail = "fits" | "offload" | "stream" | "below-minimum" | "no" | "unknown";

export interface SearchHardware {
  slug: string;
  name: string;
  aliases?: string[];
  kind: HardwareKind;
  memory_gb: number;
}
export interface SearchModel {
  slug: string;
  name: string;
  aliases?: string[];
  params_b: number | null;
  /** extension (API 1.1): present only on media models. */
  kind?: MediaKind;
}
export interface SearchIndex {
  hardware: SearchHardware[];
  models: SearchModel[];
  as_of?: string;
}

export interface Speed {
  kind: "measured" | "estimate";
  tokens_per_s: number;
  source_url?: string;
  quant?: string; // extension
  runtime?: string; // extension
}

export interface Run {
  model_slug: string;
  model_name: string;
  verdict: Verdict;
  /** Omitted on `no` runs and on apple / shared-memory runs. */
  best_quant?: string;
  /** Media runs: null when no honest figure exists (see docs/agent-api.md). Text runs always carry one. */
  memory_needed_gb: number | null;
  speed?: Speed | null;
  page_url: string;
  /** extension: 1 = most downloaded. Used to order "popular models". */
  popularity_rank?: number;
  /** extension: smallest installed memory (GB) that runs it out of the box / after raising the GPU memory limit. Only on apple and shared-memory runs, whose verdict is "unknown". */
  min_memory_gb?: { default: number | null; raised: number | null };
  /** extension (API 1.1), media runs only: they carry no speed, best_quant or popularity_rank. */
  kind?: MediaKind;
  verdict_detail?: MediaVerdictDetail;
  /** "official": the publisher's own VRAM figure decided it; "computed": weights plus working room. */
  basis?: "official" | "computed";
  official_vram_gb?: number;
  /** ">" when the publisher says "more than official_vram_gb GB"; absent for a plain figure (API 1.1.2). */
  official_vram_comparator?: ">";
  /** The weights variant the verdict is about. */
  variant?: string;
}

export interface HardwareFile {
  slug: string;
  name: string;
  kind: HardwareKind;
  memory_gb: number;
  page_url?: string;
  kit_url?: string;
  runs?: Run[];
  as_of?: string;
}

export interface ModelFile {
  slug: string;
  name: string;
  params_b: number | null;
  params_source?: string;
  quants?: Array<{ quant: string; memory_needed_gb: number }>;
  cheapest_hardware?: Array<{ hardware_slug: string; name: string; quant?: string; variant?: string; memory_gb?: number; kit_url?: string; page_url?: string }>;
  /** extension (API 1.1), media models only. */
  kind?: MediaKind;
  license?: string;
  variants?: Array<{ label: string; weights_gb?: number; memory_needed_gb: number; counts_for_verdict?: boolean }>;
  /** Smallest card size (GB) that fits it in VRAM, and that runs it (offloading allowed). */
  min_memory_gb?: { fits?: number | null; runs?: number | null };
  note?: string;
  page_url: string | null;
  as_of?: string;
}

export interface PickEntry {
  kit_slug: string;
  reason: string;
  /** null when the API value was not an acceptable link. */
  source_url: string | null;
}
export interface PicksFile {
  by_memory_gb?: Record<string, PickEntry>;
  by_model?: Record<string, PickEntry>;
  by_use?: Record<string, PickEntry>;
  as_of?: string;
}

export interface IndexFile {
  version: string;
  as_of?: string;
  generated_at?: string;
  license?: string;
  citation?: string;
}
