import { withAccess } from "@/lib/access";
import { autoRows } from "@/lib/concurrency";
import { get, list, type Provider } from "@/lib/db";
import { autoEstimate, clearAutoLimit, concurrencyOverview, PROBE_RULE, probeProvider } from "@/lib/parallel";

/**
 * Parallel mode limits (the on/off switch and max agents are ordinary settings, the manual provider limit a
 * provider field).
 * GET → overview: agents setting, providers with their effective limit, source and explanation. Providers never
 *       estimated are estimated first (hardware + model + what the server exposes).
 */
async function handleGET() {
  const missing = list<Provider>("providers").filter((p) => p.enabled && !autoRows(p.id).some((r) => r.source === "estimated"));
  if (missing.length) await autoEstimate().catch(() => null);
  return Response.json({ ...concurrencyOverview(), probeRule: PROBE_RULE });
}

/** auto {providerId?} · probe {providerId, model} · reset {providerId, source?} */
async function handlePOST(req: Request) {
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const providerId = typeof b.providerId === "string" ? b.providerId : undefined;
  try {
    if (b.action === "auto") return Response.json({ estimates: await autoEstimate({ providerId }) });
    const p = providerId ? get<Provider>("providers", providerId) : undefined;
    if (!p) return Response.json({ error: "Fournisseur introuvable" }, { status: 404 });
    if (b.action === "probe") return Response.json({ probe: await probeProvider(p, String(b.model ?? ""), { signal: req.signal }) });
    if (b.action === "reset") {
      const source = b.source === "measured" || b.source === "probed" || b.source === "estimated" ? b.source : undefined;
      clearAutoLimit(p.id, source ? { source } : {});
      return Response.json({ ok: true });
    }
    return Response.json({ error: `Action inconnue : ${String(b.action)}` }, { status: 400 });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}

export const GET = withAccess("admin", handleGET);
export const POST = withAccess("admin", handlePOST, { credits: true });
