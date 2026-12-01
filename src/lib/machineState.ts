// What the Machine routes and the CLI (`millikin machine`, `millikin models library|search|recommend|missing|info`)
// share: the hardware (detected at most once a minute: system_profiler is slow), the state of the Ollama host, the
// measured speeds, the model catalogue, and the two answers built on them (overview and library page).
import { dataDir, getSettings, list, measuredSpeeds, type Provider } from "./db";
import { ollamaBase, ollamaHeaders } from "./gateway";
import { providerAllowed } from "./localOnly";
import { ALL_USES, BACKENDS, detectHardware, facetsOf, filterLibrary, library, LIBRARY_SORTS, missingForRoles, pageOf, recommend, recommendForRoles, ROLES, type Backend, type Cap, type Hardware, type LibraryFilter } from "./machine";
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
      fetch(`${base}/api/tags`, { headers: h, signal: AbortSignal.timeout(5000) }).then((r) => r.json()),
      fetch(`${base}/api/ps`, { headers: h, signal: AbortSignal.timeout(5000) }).then((r) => r.json()),
      fetch(`${base}/api/version`, { headers: h, signal: AbortSignal.timeout(5000) }).then((r) => r.json()).catch(() => ({})),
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

/**
 * GET /api/machine: hardware, Ollama state, recommendations by use and by Millikin role (?backend=ollama|vllm|llamacpp
 * for one backend; ?catalog=core judges on the checked core only), the curated library judged for this machine
 * (`library`, filterable as libraryPage) and the catalogue's origin. `models` holds the curated models and every
 * model a recommendation names; the whole catalogue is paged by libraryPage.
 */
export async function machineOverview(q: URLSearchParams = new URLSearchParams()) {
  const st = await machineState();
  const backend = backendFrom(q);
  const installed = st.ollama.installed.map((m) => m.name);
  const catalog = q.get("catalog") === "core" ? st.catalog.filter((m) => !m.estimated) : st.catalog;
  const all = library(st.hardware, st.numCtx, installed, st.measured, catalog, backend);
  const roles = recommendForRoles(all);
  const recommendations = recommend(all);
  const named = new Set([...roles.flatMap((r) => [r.best?.name, r.lighter?.name, r.ambitious?.name, r.installed]), ...recommendations.flatMap((r) => [r.best, r.lighter, r.ambitious])]);
  const models = all.filter((m) => !m.estimated || named.has(m.name));
  return {
    hardware: st.hardware,
    numCtx: st.numCtx,
    defaults: st.defaults,
    ollama: st.ollama,
    backend,
    models,
    recommendations,
    measured: st.measured,
    library: filterLibrary(models.filter((m) => !m.estimated), libraryFilterFrom(q)),
    roles,
    missing: missingForRoles(all),
    catalog: st.catalogInfo,
  };
}

/**
 * GET /api/machine/library: the whole model library (curated core + extended catalogue) judged for this machine,
 * filtered, sorted and paged: the filters of libraryFilterFrom plus ?page=1&pageSize=50. ?memGB=640 judges memory
 * against another budget (a GPU server reached from here, for example) instead of this machine's; ?backend sizes
 * each model on the source that backend would use.
 */
export async function libraryPage(q: URLSearchParams) {
  const st = await machineState();
  const memGB = Number(q.get("memGB"));
  const hardware = memGB > 0 ? { ...st.hardware, modelMemoryGB: memGB } : st.hardware;
  const all = library(hardware, st.numCtx, st.ollama.installed.map((m) => m.name), st.measured, st.catalog, backendFrom(q));
  const filtered = filterLibrary(all, libraryFilterFrom(q));
  return {
    ...pageOf(filtered, Number(q.get("page")) || 1, Number(q.get("pageSize")) || 50),
    facets: facetsOf(all),
    modelMemoryGB: hardware.modelMemoryGB,
    catalog: st.catalogInfo,
  };
}
