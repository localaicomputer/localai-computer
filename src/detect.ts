import { execFile } from "node:child_process";
import { totalmem } from "node:os";

/** Runs a command and returns stdout, or null when it is missing or fails. Injected in tests. */
export type Exec = (cmd: string, args: string[]) => Promise<string | null>;

export const realExec: Exec = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      resolve(err ? null : String(stdout));
    });
  });

export interface DetectedGpu {
  name: string;
  /** Dedicated VRAM, or total unified memory for Apple silicon. Null when the OS did not report it. */
  memory_gb: number | null;
  unified: boolean;
  source: string;
}

export interface DetectedMachine {
  platform: NodeJS.Platform;
  gpus: DetectedGpu[];
  system_memory_gb: number | null;
  notes: string[];
}

const round1 = (n: number) => Math.round(n * 10) / 10;

export function parseGbString(s: unknown): number | null {
  const m = String(s ?? "").match(/([\d.]+)\s*(TB|GB|MB)/i);
  if (!m) return null;
  const v = parseFloat(m[1]);
  const unit = m[2].toUpperCase();
  return round1(unit === "TB" ? v * 1024 : unit === "MB" ? v / 1024 : v);
}

/** macOS: `system_profiler SPDisplaysDataType SPHardwareDataType -json`. */
export function parseSystemProfiler(json: string): { gpus: DetectedGpu[]; system_memory_gb: number | null } {
  const data = JSON.parse(json) as {
    SPHardwareDataType?: Array<{ chip_type?: string; physical_memory?: string }>;
    SPDisplaysDataType?: Array<{ sppci_model?: string; spdisplays_vendor?: string; spdisplays_vram?: string; spdisplays_vram_shared?: string }>;
  };
  const hw = data.SPHardwareDataType?.[0];
  const mem = parseGbString(hw?.physical_memory);
  const gpus: DetectedGpu[] = [];
  for (const d of data.SPDisplaysDataType ?? []) {
    const name = d.sppci_model;
    if (!name) continue;
    const apple = /apple/i.test(d.spdisplays_vendor ?? "") || /^apple\s/i.test(name);
    gpus.push({
      name,
      memory_gb: apple ? mem : parseGbString(d.spdisplays_vram ?? d.spdisplays_vram_shared),
      unified: apple,
      source: "system_profiler",
    });
  }
  if (gpus.length === 0 && hw?.chip_type) gpus.push({ name: hw.chip_type, memory_gb: mem, unified: /^apple/i.test(hw.chip_type), source: "system_profiler" });
  return { gpus, system_memory_gb: mem };
}

/** `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader` -> "NVIDIA GeForce RTX 4090, 24564 MiB". */
export function parseNvidiaSmi(out: string): DetectedGpu[] {
  const gpus: DetectedGpu[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = line.trim().match(/^(.*?),\s*([\d.]+)\s*(MiB|GiB)?$/i);
    if (!m) continue;
    const mib = parseFloat(m[2]) * (/gib/i.test(m[3] ?? "") ? 1024 : 1);
    gpus.push({ name: m[1].trim(), memory_gb: round1(mib / 1024), unified: false, source: "nvidia-smi" });
  }
  return gpus;
}

/** `lspci` display controllers. The name is the bracketed marketing name when there is one. */
export function parseLspci(out: string): DetectedGpu[] {
  const gpus: DetectedGpu[] = [];
  for (const line of out.split(/\r?\n/)) {
    if (!/(VGA compatible controller|3D controller|Display controller)/i.test(line)) continue;
    const desc = line.replace(/^.*?(VGA compatible controller|3D controller|Display controller):\s*/i, "").replace(/\s*\(rev [0-9a-f]+\)\s*$/i, "");
    const bracket = [...desc.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]);
    const name = bracket.length ? bracket[bracket.length - 1] : desc;
    gpus.push({ name: name.trim(), memory_gb: null, unified: false, source: "lspci" });
  }
  return gpus;
}

/** Windows: `Get-CimInstance Win32_VideoController | ConvertTo-Json` or the wmic CSV. AdapterRAM is a 32-bit field, so 4 GB or more is not trusted. */
export function parseCim(json: string): DetectedGpu[] {
  const parsed = JSON.parse(json) as unknown;
  const list = (Array.isArray(parsed) ? parsed : [parsed]) as Array<{ Name?: string; AdapterRAM?: number | null }>;
  return list
    .filter((x) => x && x.Name)
    .map((x) => ({
      name: String(x.Name),
      memory_gb: x.AdapterRAM && x.AdapterRAM > 0 && x.AdapterRAM < 4 * 1024 ** 3 - 1024 ** 2 ? round1(x.AdapterRAM / 1024 ** 3) : null,
      unified: false,
      source: "powershell",
    }));
}
export function parseWmic(csv: string): DetectedGpu[] {
  const lines = csv.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const header = lines.shift()?.split(",") ?? [];
  const iName = header.indexOf("Name");
  const iRam = header.indexOf("AdapterRAM");
  if (iName < 0) return [];
  return lines.map((l) => {
    const c = l.split(",");
    const ram = Number(c[iRam]);
    return {
      name: c[iName],
      memory_gb: ram > 0 && ram < 4 * 1024 ** 3 - 1024 ** 2 ? round1(ram / 1024 ** 3) : null,
      unified: false,
      source: "wmic",
    };
  });
}

/** Integrated or virtual adapters are not worth reporting as "your GPU". */
const IGNORE = /(microsoft basic|remote display|virtual|vmware|hyper-v|parsec)/i;

export async function detectMachine(exec: Exec = realExec, platform: NodeJS.Platform = process.platform): Promise<DetectedMachine> {
  const notes: string[] = [];
  let gpus: DetectedGpu[] = [];
  let sysMem: number | null = round1(totalmem() / 1024 ** 3);

  if (platform === "darwin") {
    const out = await exec("system_profiler", ["SPDisplaysDataType", "SPHardwareDataType", "-json"]);
    if (out) {
      try {
        const p = parseSystemProfiler(out);
        gpus = p.gpus;
        sysMem = p.system_memory_gb ?? sysMem;
      } catch {
        notes.push("Could not read system_profiler output.");
      }
    } else notes.push("system_profiler is not available.");
  } else {
    const smi = await exec("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader"]);
    if (smi) gpus = parseNvidiaSmi(smi);
    if (gpus.length === 0 && platform === "linux") {
      const lspci = await exec("lspci", []);
      if (lspci) gpus = parseLspci(lspci);
    }
    if (gpus.length === 0 && platform === "win32") {
      const ps = await exec("powershell", [
        "-NoProfile",
        "-Command",
        "Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM | ConvertTo-Json -Compress",
      ]);
      if (ps) {
        try {
          gpus = parseCim(ps);
        } catch {
          /* fall through to wmic */
        }
      }
      if (gpus.length === 0) {
        const w = await exec("wmic", ["path", "win32_VideoController", "get", "Name,AdapterRAM", "/format:csv"]);
        if (w) gpus = parseWmic(w);
      }
    }
  }
  gpus = gpus.filter((g) => !IGNORE.test(g.name));
  if (gpus.length === 0) notes.push("No GPU was detected.");
  return { platform, gpus, system_memory_gb: sysMem, notes };
}
