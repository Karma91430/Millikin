import { withAccess } from "@/lib/access";
import { measureModel, ollamaProvider } from "@/lib/loadtest";
import { assertLocalProvider } from "@/lib/localOnly";
import { saveSpeed } from "@/lib/speedtest";

/** Measure real speed on this machine: a short generation, timings reported by Ollama. */
async function handlePOST(req: Request) {
  const { model } = (await req.json()) as { model: string };
  const p = ollamaProvider();
  if (!p || !model) return Response.json({ error: "Modèle ou hôte manquant" }, { status: 400 });
  try {
    await assertLocalProvider(p);
    const m = await measureModel(p, model, { signal: req.signal });
    // Kept so the model library shows the measured speed instead of its estimate.
    if (m.tokensPerSec) saveSpeed(model, m.tokensPerSec);
    return Response.json(m);
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}

export const POST = withAccess("edit", handlePOST, { credits: true });
