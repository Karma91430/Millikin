import { backendFrom, libraryFilterFrom, machineState } from "@/lib/machineState";
import { filterLibrary, library, missingForRoles, recommend, recommendForRoles } from "@/lib/machine";

/**
 * Hardware, Ollama state, recommendations by use and by Millikin role (?backend=ollama|vllm|llamacpp for one
 * backend), the curated library judged for this machine (`library`, filterable as /api/machine/library) and the
 * catalogue's origin. `models` holds the curated models and every model a recommendation names; the whole
 * catalogue is paged by /api/machine/library.
 */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const st = await machineState();
  const backend = backendFrom(q);
  const installed = st.ollama.installed.map((m) => m.name);
  const all = library(st.hardware, st.numCtx, installed, st.measured, st.catalog, backend);
  const roles = recommendForRoles(all);
  const recommendations = recommend(all);
  const named = new Set([...roles.flatMap((r) => [r.best?.name, r.lighter?.name, r.ambitious?.name, r.installed]), ...recommendations.flatMap((r) => [r.best, r.lighter, r.ambitious])]);
  const models = all.filter((m) => !m.estimated || named.has(m.name));
  return Response.json({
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
  });
}
