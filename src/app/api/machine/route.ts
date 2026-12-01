import { machineOverview } from "@/lib/machineState";

/** Hardware, Ollama state, recommendations and the curated library judged for this machine (see machineOverview). */
export async function GET(req: Request) {
  return Response.json(await machineOverview(new URL(req.url).searchParams));
}
