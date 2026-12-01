import { getSettings, list, measuredSpeeds, type Provider } from "@/lib/db";
import { ollamaBase, ollamaHeaders } from "@/lib/gateway";
import { providerAllowed } from "@/lib/localOnly";
import { ALL_USES, detectHardware, filterLibrary, library, missingForRoles, recommend, recommendForRoles, ROLES, type LibraryFilter, type Role } from "@/lib/machine";

const bool = (v: string | null) => (v === null || v === "" ? undefined : v === "1" || v === "true");

/** Library filters from the query: ?profile=code&role=builder&fits=1&installed=0&maxGB=12&sort=quality|speed|size */
function filterFrom(q: URLSearchParams): LibraryFilter {
  const pick = <T extends string>(v: string | null, allowed: readonly T[]) => (allowed.includes(v as T) ? (v as T) : undefined);
  const maxGB = Number(q.get("maxGB"));
  return {
    profile: pick(q.get("profile"), ALL_USES),
    role: pick<Role>(q.get("role"), ROLES),
    fits: bool(q.get("fits")),
    installed: bool(q.get("installed")),
    maxGB: maxGB > 0 ? maxGB : undefined,
    sort: pick(q.get("sort"), ["quality", "speed", "size"] as const),
  };
}

/** Hardware, Ollama state, the model library judged for this machine (filterable) and recommendations by use and by Millikin role. */
export async function GET(req: Request) {
  const hardware = await detectHardware();
  const s = getSettings();
  const numCtx = Number(s.num_ctx) || 16384;
  const found = list<Provider>("providers").find((x) => x.enabled && x.type === "ollama");
  // 100 % local mode: a non-local Ollama host is not contacted.
  const p = found && (await providerAllowed(found)) ? found : undefined;
  let installed: { name: string; size: number; parameter_size?: string }[] = [];
  let loaded: { name: string; size: number; size_vram: number }[] = [];
  let version: string | undefined;
  let ollamaError: string | undefined;
  if (p) {
    const base = ollamaBase(p);
    const h = ollamaHeaders(p);
    try {
      const [tags, ps, v] = await Promise.all([
        fetch(`${base}/api/tags`, { headers: h }).then((r) => r.json()),
        fetch(`${base}/api/ps`, { headers: h }).then((r) => r.json()),
        fetch(`${base}/api/version`, { headers: h }).then((r) => r.json()).catch(() => ({})),
      ]);
      installed = (tags.models ?? []).map((m: { name: string; size: number; details?: { parameter_size?: string } }) => ({ name: m.name, size: m.size, parameter_size: m.details?.parameter_size }));
      loaded = (ps.models ?? []).map((m: { name: string; size: number; size_vram: number }) => ({ name: m.name, size: m.size, size_vram: m.size_vram }));
      version = v.version;
    } catch (e) {
      ollamaError = e instanceof Error ? e.message : String(e);
    }
  } else ollamaError = "Aucun hôte Ollama configuré";
  const measured = measuredSpeeds();
  const models = library(hardware, numCtx, installed.map((m) => m.name), measured);
  return Response.json({
    hardware,
    numCtx,
    defaults: { chat: s.default_model.replace(/^ollama\//, ""), embedding: s.embedding_model.replace(/^ollama\//, "") },
    ollama: { version, installed, loaded, error: ollamaError },
    models,
    recommendations: recommend(models),
    measured,
    library: filterLibrary(models, filterFrom(new URL(req.url).searchParams)),
    roles: recommendForRoles(models),
    missing: missingForRoles(models),
  });
}
