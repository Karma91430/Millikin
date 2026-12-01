import { denied, guard, guardProject } from "@/lib/access";
import { projectStats } from "@/lib/projects";

/** Usage and delivery statistics for one project (read access to the project given in ?id=). */
export async function GET(req: Request) {
  try {
    const id = new URL(req.url).searchParams.get("id");
    guardProject(guard(req, "read"), id);
    if (!id) return Response.json({ error: "id manquant" }, { status: 400 });
    return Response.json(projectStats(id));
  } catch (e) {
    return denied(e);
  }
}
