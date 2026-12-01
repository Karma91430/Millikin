import { withAccess } from "@/lib/access";
import { BENCH_TEAM_SIZES } from "@/lib/benchScenarios";
import { deleteLoadTestReport, listLoadTestReports, loadTestReport, loadTestStatus, planLoadTest, startLoadTest, stopLoadTest, type LoadTestOptions, type ModelChoice } from "@/lib/loadtest";
import { RIGORS, type Rigor } from "@/lib/rigor";

/**
 * Load test (extends the test bench).
 * GET                       → { status, reports, sizes }
 * GET ?id=…                 → the report (JSON object)
 * GET ?id=…&format=json|md  → export as a file (attachment)
 */
async function handleGET(req: Request) {
  const u = new URL(req.url);
  const id = u.searchParams.get("id");
  if (!id) return Response.json({ status: loadTestStatus(), reports: listLoadTestReports(), sizes: BENCH_TEAM_SIZES });
  const format = u.searchParams.get("format");
  if (format === "json" || format === "md" || format === "markdown") {
    const md = format !== "json";
    const body = loadTestReport(id, md ? "markdown" : "json");
    if (body === null) return Response.json({ error: "Rapport introuvable" }, { status: 404 });
    return new Response(body, {
      headers: {
        "content-type": md ? "text/markdown; charset=utf-8" : "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="millikin-test-sous-charge-${id}.${md ? "md" : "json"}"`,
      },
    });
  }
  const report = loadTestReport(id);
  return report ? Response.json(report) : Response.json({ error: "Rapport introuvable" }, { status: 404 });
}

/** Options from the request body (only known fields, validated). */
function optionsOf(b: Record<string, unknown>): LoadTestOptions {
  const sizes = Array.isArray(b.sizes) ? b.sizes.map(Number).filter((n) => BENCH_TEAM_SIZES.includes(n)) : undefined;
  const m = b.models as unknown;
  const models: ModelChoice | undefined =
    m === "recommended" || m === "installed" ? m : m && typeof m === "object" && "lead" in m ? { lead: String((m as { lead: unknown }).lead ?? ""), builder: String((m as { builder?: unknown }).builder ?? "") } : undefined;
  return {
    sizes,
    models,
    quick: !!b.quick,
    rigor: RIGORS.some((r) => r.id === b.rigor) ? (b.rigor as Rigor) : undefined,
    scenarios: Array.isArray(b.scenarios) ? b.scenarios.map(String) : undefined,
    measure: Array.isArray(b.measure) ? b.measure.map(String) : undefined,
    skipMeasure: !!b.skipMeasure,
    dryRun: !!b.dryRun,
    // Downloads only happen with this explicit flag (the UI's confirmation button).
    confirmPulls: b.confirmPulls === true,
  };
}

/** plan {options} · start {options, dryRun?, confirmPulls?} · stop */
async function handlePOST(req: Request) {
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    if (b.action === "stop") return Response.json({ ok: stopLoadTest() });
    const opts = optionsOf(b);
    if (b.action === "plan" || opts.dryRun) return Response.json({ plan: await planLoadTest(opts) });
    if (b.action !== "start") return Response.json({ error: `Action inconnue : ${String(b.action)}` }, { status: 400 });
    const { id, plan, finished } = await startLoadTest(opts);
    finished.catch(() => {});
    return Response.json({ id, plan });
  } catch (e) {
    const code = (e as { code?: string }).code;
    return Response.json({ error: e instanceof Error ? e.message : String(e), ...(code ? { code } : {}) }, { status: code === "PULL_CONFIRMATION_REQUIRED" ? 409 : 400 });
  }
}

/** ?id= : delete a stored load test with its bench runs. */
async function handleDELETE(req: Request) {
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return Response.json({ error: "id manquant" }, { status: 400 });
  try {
    await deleteLoadTestReport(id);
    return Response.json({ ok: true });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}

export const GET = withAccess("admin", handleGET);
export const POST = withAccess("admin", handlePOST, { credits: true });
export const DELETE = withAccess("admin", handleDELETE);
