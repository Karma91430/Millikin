import { withAccess } from "@/lib/access";
import { deleteParallelSweep, listParallelSweeps, parallelSweepReport, parallelSweepStatus, planParallelSweep, startParallelSweep, stopParallelSweep, SWEEP_PRESETS, type SweepOptions, type SweepPreset } from "@/lib/parallelBench";

/**
 * Parallelism sweep (load test).
 * GET                       → { status, reports, presets }
 * GET ?id=…                 → the report (JSON object)
 * GET ?id=…&format=json|md  → export as a file (attachment)
 */
async function handleGET(req: Request) {
  const u = new URL(req.url);
  const id = u.searchParams.get("id");
  if (!id) return Response.json({ status: parallelSweepStatus(), reports: listParallelSweeps(), presets: SWEEP_PRESETS });
  const format = u.searchParams.get("format");
  if (format === "json" || format === "md" || format === "markdown") {
    const md = format !== "json";
    const body = parallelSweepReport(id, md ? "markdown" : "json");
    if (body === null) return Response.json({ error: "Rapport introuvable" }, { status: 404 });
    return new Response(body, {
      headers: {
        "content-type": md ? "text/markdown; charset=utf-8" : "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="millikin-parallelisme-${id}.${md ? "md" : "json"}"`,
      },
    });
  }
  const report = parallelSweepReport(id);
  return report ? Response.json(report) : Response.json({ error: "Rapport introuvable" }, { status: 404 });
}

/** Options from the request body (only known fields). */
function optionsOf(b: Record<string, unknown>): SweepOptions {
  const nums = (v: unknown) => (Array.isArray(v) ? v.map(Number).filter((n) => Number.isFinite(n) && n > 0) : undefined);
  return {
    preset: typeof b.preset === "string" && b.preset in SWEEP_PRESETS ? (b.preset as SweepPreset) : undefined,
    n: Number(b.n) > 0 ? Number(b.n) : undefined,
    levels: nums(b.levels),
    model: typeof b.model === "string" && b.model ? b.model : undefined,
    provider: typeof b.provider === "string" && b.provider ? b.provider : undefined,
    mode: b.mode === "lead" ? "lead" : "direct",
    record: b.record !== false,
  };
}

/** plan {options} · start {options} · stop */
async function handlePOST(req: Request) {
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    if (b.action === "stop") return Response.json({ ok: stopParallelSweep() });
    const opts = optionsOf(b);
    if (b.action === "plan") return Response.json({ plan: planParallelSweep(opts) });
    if (b.action !== "start") return Response.json({ error: `Action inconnue : ${String(b.action)}` }, { status: 400 });
    const { id, plan, finished } = await startParallelSweep(opts);
    finished.catch(() => {});
    return Response.json({ id, plan });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}

/** ?id= : delete a stored sweep with its hidden projects. */
async function handleDELETE(req: Request) {
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return Response.json({ error: "id manquant" }, { status: 400 });
  try {
    await deleteParallelSweep(id);
    return Response.json({ ok: true });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}

export const GET = withAccess("admin", handleGET);
export const POST = withAccess("admin", handlePOST, { credits: true });
export const DELETE = withAccess("admin", handleDELETE);
