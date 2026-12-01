import { assertCredits, denied, guard, guardProject, runAs } from "@/lib/access";
import { ChatError, startChatTurn, type ChatTurn } from "@/lib/chat";
import { streamRun } from "@/lib/runs";

/** Start a chat turn as a background run and stream it. Closing the stream does not stop the run. */
export async function POST(req: Request) {
  const body = (await req.json()) as ChatTurn;
  if (!body.message?.trim()) return Response.json({ error: "Message vide" }, { status: 400 });
  let user;
  try {
    user = guard(req, "edit");
    assertCredits(user);
    if (body.targetType === "project") guardProject(user, body.targetId);
  } catch (e) {
    return denied(e);
  }
  try {
    // The run is attributed to the user: their credits, their tool rights.
    const run = await runAs(user?.id, () => startChatTurn(body, user?.id));
    return streamRun(run);
  } catch (e) {
    const status = e instanceof ChatError ? e.status : e instanceof Error && e.name === "RunLockedError" ? 409 : 500;
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status });
  }
}
