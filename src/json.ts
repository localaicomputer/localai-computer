import type { CheckResult, CompareResult, ModelCheck } from "./analysis.js";
import { withUtm } from "./normalize.js";
import type { Surface } from "./format.js";

/** Plain-JSON views shared by `--json` and the MCP structuredContent. Every one carries source_url and as_of. */
export function checkJson(r: CheckResult, surface: Surface, limit = 20) {
  const row = (x: CheckResult["fits"][number]) => ({
    model_slug: x.model_slug, model: x.model_name, quant: x.quant, memory_needed_gb: x.memory_needed_gb,
    speed: x.speed ? { kind: x.speed.kind, tokens_per_s: x.speed.tokens_per_s } : null, note: x.note ?? null,
  });
  return {
    machine: { label: r.profile.label, basis: r.profile.basis, hardware: r.profile.hardware?.slug ?? null, memory_gb: r.profile.memory_gb, notes: r.profile.notes },
    fits: r.fits.slice(0, limit).map(row),
    tight: r.tight.slice(0, limit).map(row),
    does_not_fit: r.no.slice(0, limit).map(row),
    media_models: r.media.slice(0, limit).map((x) => ({ model_slug: x.model_slug, model: x.model_name, kind: x.kind ?? null, verdict_detail: x.verdict_detail ?? null, variant: x.variant ?? null, memory_needed_gb: x.memory_needed_gb })),
    upgrades: r.upgrades.map((u) => ({ model_slug: u.model_slug, options: u.options.map((o) => o.name), min_mac_memory_gb: u.min_memory_gb ?? null })),
    as_of: r.as_of,
    source_url: withUtm(r.source_url, surface),
  };
}

export function modelCheckJson(c: ModelCheck, surface: Surface) {
  return {
    machine: { label: c.profile.label, basis: c.profile.basis, hardware: c.profile.hardware?.slug ?? null, memory_gb: c.profile.memory_gb, notes: c.profile.notes },
    model: { slug: c.model.slug, name: c.model.name, params_b: c.model.params_b },
    verdict: c.verdict,
    ...(c.media ? { kind: c.media.kind, verdict_detail: c.media.verdict_detail, variant: c.media.variant, basis: c.media.basis, official_vram_gb: c.media.official_vram_gb, official_vram_comparator: c.media.official_vram_comparator ?? undefined, min_memory_gb: c.media.min_memory_gb } : {}),
    quant: c.quant,
    memory_needed_gb: c.memory_needed_gb,
    speed: c.speed ? { kind: c.speed.kind, tokens_per_s: c.speed.tokens_per_s } : null,
    note: c.note ?? null,
    quants: c.model.quants ?? [],
    smallest_hardware: c.upgrades,
    as_of: c.as_of,
    source_url: withUtm(c.source_url, surface),
  };
}

export function compareJson(c: CompareResult, surface: Surface) {
  const cell = (r: CompareResult["shared"][number]["a"]) => ({ verdict: r.verdict, quant: r.quant, speed: r.speed ? { kind: r.speed.kind, tokens_per_s: r.speed.tokens_per_s } : null });
  return {
    a: { slug: c.a.file.slug, name: c.a.file.name, memory_gb: c.a.file.memory_gb },
    b: { slug: c.b.file.slug, name: c.b.file.name, memory_gb: c.b.file.memory_gb },
    shared_models: c.shared.map((s) => ({ model_slug: s.model_slug, model: s.model_name, a: cell(s.a), b: cell(s.b) })),
    as_of: c.as_of,
    source_url: withUtm(c.source_url, surface),
  };
}
