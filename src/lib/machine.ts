// Hardware detection; the model library (modelLibrary.ts) judges Ollama models against it.
// Estimates are deliberately simple: a model needs its weights plus a KV cache that grows with the context; generation speed is bounded by
// memory bandwidth divided by the size of the weights read for each token.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import { promisify } from "node:util";

const run = promisify(execFile);
const sh = async (cmd: string, args: string[]) => {
  try {
    return (await run(cmd, args, { timeout: 8000, maxBuffer: 4 << 20 })).stdout.trim();
  } catch {
    return "";
  }
};
const GB = 1024 ** 3;

export type Gpu = { name: string; vramGB?: number; cores?: number; kind: "apple" | "nvidia" | "other" };
export type Hardware = {
  os: string;
  arch: string;
  cpu: string;
  cores: number;
  perfCores?: number;
  ramGB: number;
  freeRamGB: number;
  unified: boolean;
  gpus: Gpu[];
  diskFreeGB?: number;
  /** Memory a model can realistically use (GPU memory, or unified memory minus the system's share). */
  modelMemoryGB: number;
  /** Rough memory bandwidth in GB/s, used to estimate generation speed. */
  bandwidthGBs: number;
  acceleration: "metal" | "cuda" | "cpu";
};

// Unified-memory bandwidth of Apple chips (GB/s), from the vendor specs.
const APPLE_BANDWIDTH: [RegExp, number][] = [
  [/M4 Max/, 546],
  [/M4 Pro/, 273],
  [/M4/, 120],
  [/M3 Ultra/, 819],
  [/M3 Max/, 400],
  [/M3 Pro/, 150],
  [/M3/, 100],
  [/M2 Ultra/, 800],
  [/M2 Max/, 400],
  [/M2 Pro/, 200],
  [/M2/, 100],
  [/M1 Ultra/, 800],
  [/M1 Max/, 400],
  [/M1 Pro/, 200],
  [/M1/, 68],
];

export async function detectHardware(): Promise<Hardware> {
  const platform = os.platform();
  const cpus = os.cpus();
  const ramGB = os.totalmem() / GB;
  let cpu = cpus[0]?.model?.trim() || "CPU";
  let perfCores: number | undefined;
  const gpus: Gpu[] = [];

  if (platform === "darwin") {
    cpu = (await sh("sysctl", ["-n", "machdep.cpu.brand_string"])) || cpu;
    perfCores = Number(await sh("sysctl", ["-n", "hw.perflevel0.physicalcpu"])) || undefined;
    const raw = await sh("system_profiler", ["SPDisplaysDataType", "-json"]);
    try {
      for (const g of (JSON.parse(raw).SPDisplaysDataType ?? []) as Record<string, string>[]) {
        const name = g.sppci_model || g._name || "GPU";
        gpus.push({ name, cores: Number(g.sppci_cores) || undefined, kind: /Apple/.test(name) ? "apple" : "other" });
      }
    } catch {}
  }
  const nvidia = await sh("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"]);
  for (const line of nvidia.split("\n").filter(Boolean)) {
    const [name, mem] = line.split(",").map((x) => x.trim());
    gpus.push({ name, vramGB: Number(mem) / 1024, kind: "nvidia" });
  }

  let diskFreeGB: number | undefined;
  try {
    const st = await fs.statfs(os.homedir());
    diskFreeGB = (st.bavail * st.bsize) / GB;
  } catch {}

  const unified = platform === "darwin" && os.arch() === "arm64";
  const vram = gpus.filter((g) => g.kind === "nvidia").reduce((s, g) => s + (g.vramGB ?? 0), 0);
  // macOS lets the GPU wire about 2/3 of memory on small configurations, 3/4 above 36 GB.
  const modelMemoryGB = unified ? ramGB * (ramGB > 36 ? 0.75 : 0.67) : vram > 0 ? vram * 0.92 : ramGB * 0.6;
  const bandwidthGBs = unified ? (APPLE_BANDWIDTH.find(([re]) => re.test(cpu))?.[1] ?? 100) : vram > 0 ? 450 : 40;

  return {
    os: platform === "darwin" ? `macOS ${await sh("sw_vers", ["-productVersion"])}`.trim() : `${platform} ${os.release()}`,
    arch: os.arch(),
    cpu,
    cores: cpus.length,
    perfCores,
    ramGB,
    freeRamGB: os.freemem() / GB,
    unified,
    gpus,
    diskFreeGB,
    modelMemoryGB,
    bandwidthGBs,
    acceleration: unified ? "metal" : vram > 0 ? "cuda" : "cpu",
  };
}

// The catalogue, assessments and recommendations live in modelLibrary.ts (no Node imports, usable by the interface).
export * from "./modelLibrary";
