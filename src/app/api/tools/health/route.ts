import { toolsHealth } from "@/lib/health";

/** Can the agent tools actually work on this machine? And, with the 100 % local mode on, is everything local? */
export async function GET() {
  return Response.json(await toolsHealth());
}
