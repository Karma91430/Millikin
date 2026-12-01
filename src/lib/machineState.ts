// What the Machine routes share: the hardware (detected at most once a minute: system_profiler is slow), the
// state of the Ollama host, the measured speeds and the model catalogue.
import { dataDir, getSettings, list, measuredSpeeds, type Provider } from "./db";
import { ollamaBase, ollamaHeaders } from "./gateway";
import { providerAllowed } from "./localOnly";
import { ALL_USES, BACKENDS, detectHardware, LIBRARY_SORTS, ROLES, type Backend, type Cap, type Hardware, type LibraryFilter } from "./machine";
import { loadCatalog } from "./modelCatalog";

export type OllamaState = {
  version?: string;
  installed: { name: string; size: number; parameter_size?: string }[];
  loaded: { name: string; size: number; size_vram: number }[];
  error?: string;
};

let hw: { at: number; value: Promise<Hardware> } | undefined;
const hardware = () => {
  if (!hw || Date.now() - hw.at > 60_000) hw = { at: Date.now(), value: detectHardware() };
  return hw.value;
};

async function ollamaState(): Promise<OllamaState> {
  const found = list<Provider>("providers").find((x) => x.enabled && x.type === "ollama");
  if (!found) return { installed: [], loaded: [], error: "Aucun hôte Ollama configuré" };
  // 100 % local mode: a non-local Ollama host is not contacted.
  if (!(await providerAllowed(found))) return { installed: [], loaded: [], error: "Hôte Ollama non local (mode 100 % local)" };
  const p = found;
  const base = ollamaBase(p);
  const h = ollamaHeaders(p);
  try {
    const [tags, ps, v] = await Promise.all([
      fetch(`${base}/api/tags`, { headers: h }).then((r) => r.json()),
      fetch(`${base}/api/ps`, { headers: h }).then((r) => r.json()),
      fetch(`${base}/api/version`, { headers: h }).then((r) => r.json()).catch(() => ({})),
    ]);
    return {
      version: v.version,
      installed: (tags.models ?? []).map((m: { name: string; size: number; details?: { parameter_size?: string } }) => ({ name: m.name, size: m.size, parameter_size: m.details?.parameter_size })),
      loaded: (ps.models ?? []).map((m: { name: string; size: number; size_vram: number }) => ({ name: m.name, size: m.size, size_vram: m.size_vram })),
    };
  } catch (e) {
    return { installed: [], loaded: [], error: e instanceof Error ? e.message : String(e) };
  }
}

/** Everything the library needs to judge models for this machine. */
export async function machineState() {
  const s = getSettings();
  const [hardwareNow, ollama] = await Promise.all([hardware(), ollamaState()]);
  const catalog = loadCatalog(dataDir());
  return {
    hardware: hardwareNow,
    numCtx: Number(s.num_ctx) || 16384,
    defaults: { chat: s.default_model.replace(/^ollama\//, ""), embedding: s.embedding_model.replace(/^ollama\//, "") },
    ollama,
    measured: measuredSpeeds(),
    catalog: catalog.models,
    catalogInfo: catalog.info,
  };
}

/** ?backend=ollama|vllm|llamacpp from a query string. */
export const backendFrom = (q: URLSearchParams): Backend | undefined => (BACKENDS.includes(q.get("backend") as Backend) ? (q.get("backend") as Backend) : undefined);

const bool = (v: string | null) => (v === null || v === "" ? undefined : v === "1" || v === "true");
const num = (v: string | null) => (v !== null && v !== "" && Number(v) >= 0 ? Number(v) : undefined);
const CAPS: Cap[] = ["tools", "thinking", "vision", "embedding", "audio"];

/**
 * Library filters from the query: ?q=qwen coder&profile=code&role=builder&source=huggingface&backend=vllm
 * &publisher=Qwen&commercial=1&caps=tools,vision&minParams=7&maxParams=40&curated=0&fits=1&installed=0&maxGB=12
 * &sort=quality|speed|size|popularity|recent|params
 */
export function libraryFilterFrom(q: URLSearchParams): LibraryFilter {
  const pick = <T extends string>(v: string | null, allowed: readonly T[]) => (allowed.includes(v as T) ? (v as T) : undefined);
  const maxGB = Number(q.get("maxGB"));
  const caps = (q.get("caps") ?? "").split(",").filter((c): c is Cap => CAPS.includes(c as Cap));
  return {
    q: q.get("q")?.trim() || undefined,
    profile: pick(q.get("profile"), ALL_USES),
    role: pick(q.get("role"), ROLES),
    source: pick(q.get("source"), ["ollama", "huggingface"] as const),
    backend: pick(q.get("backend"), BACKENDS),
    publisher: q.get("publisher") || undefined,
    commercial: bool(q.get("commercial")),
    caps: caps.length ? caps : undefined,
    minParams: num(q.get("minParams")),
    maxParams: num(q.get("maxParams")),
    curated: bool(q.get("curated")),
    fits: bool(q.get("fits")),
    installed: bool(q.get("installed")),
    maxGB: maxGB > 0 ? maxGB : undefined,
    sort: pick(q.get("sort"), LIBRARY_SORTS),
  };
}
