import { withAccess } from "@/lib/access";
import { get, type Sprint } from "@/lib/db";
import { sprintAction } from "@/lib/sprintreview";

/** start: one active sprint per project · close: unfinished tasks move to the next planned sprint (or the backlog), then the first contacts review it. */
async function handlePOST(req: Request) {
  const { id, action } = (await req.json()) as { id: string; action: "start" | "close" };
  try {
    const r = sprintAction(id, action === "start" ? "start" : "close");
    if (!("moved" in r)) return Response.json(r.sprint);
    return Response.json({ sprint: r.sprint, moved: r.moved, to: r.to, reviewError: r.reviewError });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return Response.json({ error: message }, { status: message === "Sprint introuvable" ? 404 : 400 });
  }
}

export const POST = withAccess("edit", handlePOST, { project: (b) => get<Sprint>("sprints", String(b.id ?? ""))?.project_id });
