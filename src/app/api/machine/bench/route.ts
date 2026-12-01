import { withAccess } from "@/lib/access";
import { measureModel, ollamaProvider } from "@/lib/loadtest";

/** Measure real speed on this machine: a short generation, timings reported by Ollama. */
async function handlePOST(req: Request) {
  const { model } = (await req.json()) as { model: string };
  const p = ollamaProvider();
  if (!p || !model) return Response.json({ error: "Modèle ou hôte manquant" }, { status: 400 });
  try {
    return Response.json(await measureModel(p, model, { signal: req.signal }));
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}

export const POST = withAccess("edit", handlePOST, { credits: true });
