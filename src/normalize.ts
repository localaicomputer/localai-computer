import { DEFAULT_BASE_URL } from "./meta.js";
import type { SearchHardware, SearchModel } from "./types.js";

const VENDOR_WORDS = new Set(["nvidia", "geforce", "amd", "radeon", "apple", "intel", "graphics", "corporation", "inc", "series"]);

/** Lowercase, drop trademark marks and vendor words, keep alphanumerics. "NVIDIA GeForce RTX 4090" -> "rtx 4090". */
export function normalizeHardware(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/\((r|tm)\)|[®™]/g, " ")
    .replace(/[^a-z0-9.+]+/g, " ")
    .trim();
  return cleaned
    .split(/\s+/)
    .filter((w) => w && !VENDOR_WORDS.has(w))
    .join(" ");
}

export function normalizeModel(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export type HardwareMatch =
  | { status: "match"; hardware: SearchHardware; via: "name" | "name+memory" | "assumed-variant" }
  | { status: "ambiguous"; candidates: SearchHardware[] }
  | { status: "none"; suggestions: SearchHardware[] };

/**
 * Conservative hardware matching. Only whole-name matches after normalisation count
 * ("rtx 4090 laptop gpu" does not match "rtx 4090"). A name that is missing only its
 * memory suffix ("rtx 3060" for "rtx 3060 12gb") matches when the machine's memory agrees
 * with that entry within 1 GB. Anything else is "none": the caller falls back to memory
 * size and never guesses a card.
 */
export function matchHardware(
  query: string,
  hardware: SearchHardware[],
  vramGb?: number | null,
  opts: { allowVariantAssumption?: boolean } = {},
): HardwareMatch {
  const q = normalizeHardware(query);
  if (!q) return { status: "none", suggestions: [] };

  const exact = hardware.filter((h) => keysOf(h).has(q));
  if (exact.length === 1) return { status: "match", hardware: exact[0], via: "name" };
  if (exact.length > 1) return { status: "ambiguous", candidates: exact };

  if (vramGb != null) {
    const base = hardware.filter((h) => {
      if (Math.abs(h.memory_gb - vramGb) > 1) return false;
      return [...keysOf(h)].some((k) => k.replace(/\s*\d+gb$/, "") === q && k !== q);
    });
    if (base.length === 1) return { status: "match", hardware: base[0], via: "name+memory" };
    if (base.length > 1) return { status: "ambiguous", candidates: base };
  }

  if (vramGb == null) {
    // "RTX 3060" when the data holds only "RTX 3060 12GB": one variant is a safe reading
    // (the caller says which was assumed), two or more must be asked about.
    const variants = hardware.filter((h) => [...keysOf(h)].some((k) => k !== q && k.replace(/\s*\d+gb$/, "") === q));
    if (variants.length > 1) return { status: "ambiguous", candidates: variants };
    if (variants.length === 1 && opts.allowVariantAssumption) return { status: "match", hardware: variants[0], via: "assumed-variant" };
  }

  const qTokens = q.split(" ");
  const scored = hardware
    .map((h) => {
      const k = new Set(normalizeHardware(h.name).split(" "));
      const score = qTokens.reduce((s, t) => s + (k.has(t) ? (/\d/.test(t) ? 2 : 1) : 0), 0);
      return { h, score };
    })
    .filter((x) => x.score >= 3)
    .sort((x, y) => y.score - x.score);
  return { status: "none", suggestions: scored.slice(0, 5).map((x) => x.h) };
}

function keysOf(h: SearchHardware): Set<string> {
  const keys = new Set<string>([normalizeHardware(h.name), normalizeHardware(h.slug.replace(/-/g, " "))]);
  for (const a of h.aliases ?? []) keys.add(normalizeHardware(a));
  keys.delete("");
  return keys;
}

export type ModelMatch =
  | { status: "match"; model: SearchModel }
  | { status: "ambiguous"; candidates: SearchModel[] }
  | { status: "none"; suggestions: SearchModel[] };

/**
 * How many words of `key` the query accounts for, or -1 when a query word is left over.
 * A word matches itself, and a run of up to three neighbouring words matches the same
 * letters written as one ("hunyuan video" for "hunyuanvideo", "deepseekocr" for "deepseek ocr").
 */
function coveredWords(qTokens: string[], key: string[]): number {
  const used = new Set<number>();
  let i = 0;
  while (i < qTokens.length) {
    const direct = key.indexOf(qTokens[i]);
    if (direct >= 0) {
      used.add(direct);
      i += 1;
      continue;
    }
    let advanced = 0;
    for (let n = 2; n <= 3 && i + n <= qTokens.length && !advanced; n++) {
      const at = key.indexOf(qTokens.slice(i, i + n).join(""));
      if (at >= 0) {
        used.add(at);
        advanced = n;
      }
    }
    for (let n = 2; n <= 3 && !advanced; n++) {
      for (let s = 0; s + n <= key.length; s++) {
        if (key.slice(s, s + n).join("") === qTokens[i]) {
          for (let x = s; x < s + n; x++) used.add(x);
          advanced = 1;
          break;
        }
      }
    }
    if (!advanced) return -1;
    i += advanced;
  }
  return used.size;
}

/** Exact alias first; then "every query word appears", preferring the model with the fewest extra words. Ties are returned as ambiguous. */
export function matchModel(query: string, models: SearchModel[]): ModelMatch {
  const q = normalizeModel(query);
  if (!q) return { status: "none", suggestions: [] };
  const keyed = models.map((m) => ({ m, keys: new Set([normalizeModel(m.name), normalizeModel(m.slug), ...(m.aliases ?? []).map(normalizeModel)]) }));
  const exact = keyed.filter((k) => k.keys.has(q)).map((k) => k.m);
  if (exact.length === 1) return { status: "match", model: exact[0] };
  if (exact.length > 1) return { status: "ambiguous", candidates: exact.slice(0, 6) };

  const qTokens = q.split(" ");
  const scored = keyed
    .map(({ m, keys }) => {
      let best = Infinity;
      for (const k of keys) {
        const t = k.split(" ");
        const used = coveredWords(qTokens, t);
        if (used >= 0) best = Math.min(best, t.length - used);
      }
      return { m, extra: best };
    })
    .filter((s) => s.extra !== Infinity)
    .sort((a, b) => a.extra - b.extra);
  if (scored.length === 0) {
    const loose = models.filter((m) => qTokens.some((w) => w.length > 2 && normalizeModel(m.name).split(" ").includes(w))).slice(0, 5);
    return { status: "none", suggestions: loose };
  }
  const top = scored.filter((s) => s.extra === scored[0].extra);
  if (top.length === 1) return { status: "match", model: top[0].m };
  return { status: "ambiguous", candidates: top.slice(0, 6).map((s) => s.m) };
}

export function withUtm(url: string | null | undefined, source: "cli" | "mcp" | "hf"): string {
  try {
    const u = new URL(url || DEFAULT_BASE_URL);
    if (!u.searchParams.has("utm_source")) u.searchParams.set("utm_source", source);
    return u.toString();
  } catch {
    return url || DEFAULT_BASE_URL;
  }
}
