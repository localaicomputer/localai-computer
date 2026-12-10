import assert from "node:assert/strict";
import { test } from "node:test";
import { detectMachine, parseCim, parseLspci, parseNvidiaSmi, parseSystemProfiler, parseWmic, type Exec } from "../src/detect.js";

const SP = JSON.stringify({
  SPHardwareDataType: [{ machine_name: "MacBook Pro", chip_type: "Apple M3 Pro", physical_memory: "18 GB" }],
  SPDisplaysDataType: [{ sppci_model: "Apple M3 Pro", spdisplays_vendor: "sppci_vendor_Apple", sppci_cores: "18" }],
});

test("system_profiler: Apple silicon reports total unified memory", () => {
  const p = parseSystemProfiler(SP);
  assert.deepEqual(p.gpus, [{ name: "Apple M3 Pro", memory_gb: 18, unified: true, source: "system_profiler" }]);
  assert.equal(p.system_memory_gb, 18);
});

test("system_profiler: Intel Mac with a discrete AMD card reads its VRAM", () => {
  const p = parseSystemProfiler(JSON.stringify({
    SPHardwareDataType: [{ physical_memory: "32 GB" }],
    SPDisplaysDataType: [{ sppci_model: "AMD Radeon Pro 5500M", spdisplays_vendor: "sppci_vendor_amd", spdisplays_vram: "8 GB" }],
  }));
  assert.equal(p.gpus[0].memory_gb, 8);
  assert.equal(p.gpus[0].unified, false);
});

test("nvidia-smi csv, MiB to GB, two cards", () => {
  const g = parseNvidiaSmi("NVIDIA GeForce RTX 4090, 24564 MiB\nNVIDIA GeForce RTX 3060, 12288 MiB\n");
  assert.deepEqual(g.map((x) => [x.name, x.memory_gb]), [["NVIDIA GeForce RTX 4090", 24], ["NVIDIA GeForce RTX 3060", 12]]);
});

test("lspci prefers the bracketed marketing name", () => {
  const g = parseLspci("01:00.0 VGA compatible controller: NVIDIA Corporation AD102 [GeForce RTX 4090] (rev a1)\n00:02.0 Display controller: Intel Corporation Device 4680\n");
  assert.equal(g[0].name, "GeForce RTX 4090");
  assert.equal(g[0].memory_gb, null);
  assert.equal(g[1].name, "Intel Corporation Device 4680");
});

test("CIM and wmic: AdapterRAM of 4 GB or more is not trusted", () => {
  const c = parseCim('[{"Name":"NVIDIA GeForce RTX 4070","AdapterRAM":4293918720},{"Name":"Intel(R) UHD Graphics","AdapterRAM":1073741824}]');
  assert.equal(c[0].memory_gb, null);
  assert.equal(c[1].memory_gb, 1);
  const w = parseWmic("Node,AdapterRAM,Name\nPC,4293918720,NVIDIA GeForce RTX 4070\n");
  assert.equal(w[0].name, "NVIDIA GeForce RTX 4070");
  assert.equal(w[0].memory_gb, null);
});

test("detectMachine falls back from nvidia-smi to lspci on linux, and filters virtual adapters", async () => {
  const calls: string[] = [];
  const exec: Exec = async (cmd) => {
    calls.push(cmd);
    if (cmd === "nvidia-smi") return null;
    if (cmd === "lspci") return "00:02.0 VGA compatible controller: Red Hat, Inc. Virtio GPU (virtual)\n03:00.0 VGA compatible controller: Advanced Micro Devices, Inc. [AMD/ATI] Navi 31 [Radeon RX 7900 XT/7900 XTX] (rev c8)\n";
    return null;
  };
  const m = await detectMachine(exec, "linux");
  assert.deepEqual(calls, ["nvidia-smi", "lspci"]);
  assert.equal(m.gpus.length, 1);
  assert.match(m.gpus[0].name, /Radeon RX 7900/);
});

test("detectMachine on windows tries PowerShell then wmic", async () => {
  const calls: string[] = [];
  const exec: Exec = async (cmd) => {
    calls.push(cmd);
    return cmd === "wmic" ? "Node,AdapterRAM,Name\nPC,2147483648,AMD Radeon RX 6600\n" : null;
  };
  const m = await detectMachine(exec, "win32");
  assert.deepEqual(calls, ["nvidia-smi", "powershell", "wmic"]);
  assert.equal(m.gpus[0].memory_gb, 2);
});
