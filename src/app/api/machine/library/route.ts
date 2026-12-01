import { backendFrom, libraryFilterFrom, machineState } from "@/lib/machineState";
import { facetsOf, filterLibrary, library, pageOf } from "@/lib/machine";

/**
 * The whole model library (curated core + extended catalogue) judged for this machine, filtered, sorted and paged
 * on the server: the filters of /api/machine plus ?page=1&pageSize=50. ?memGB=640 judges memory against another
 * budget (a GPU server reached from here, for example) instead of this machine's; ?backend sizes each model on
 * the source that backend would use.
 */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const st = await machineState();
  const memGB = Number(q.get("memGB"));
  const hardware = memGB > 0 ? { ...st.hardware, modelMemoryGB: memGB } : st.hardware;
  const all = library(hardware, st.numCtx, st.ollama.installed.map((m) => m.name), st.measured, st.catalog, backendFrom(q));
  const filtered = filterLibrary(all, libraryFilterFrom(q));
  return Response.json({
    ...pageOf(filtered, Number(q.get("page")) || 1, Number(q.get("pageSize")) || 50),
    facets: facetsOf(all),
    modelMemoryGB: hardware.modelMemoryGB,
    catalog: st.catalogInfo,
  });
}
