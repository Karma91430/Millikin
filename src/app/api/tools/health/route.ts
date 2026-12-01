import { toolsHealth } from "@/lib/health";

/** Can the agent tools actually work on this machine? */
export async function GET() {
  return Response.json(await toolsHealth());
}
