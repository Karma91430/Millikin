import { modelRefs, PROVIDER_PRESETS } from "@/lib/gateway";
import { BUILTIN_TOOLS } from "@/lib/orchestrator";

/** Static catalogs the UI needs: presets, built-in tools, and the model list as "slug/model" refs. */
export async function GET() {
  return Response.json({ presets: PROVIDER_PRESETS, tools: BUILTIN_TOOLS, models: await modelRefs() });
}
