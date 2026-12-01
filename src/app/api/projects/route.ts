import { assertCanCreateProject, assertTeamSize, denied, guard, guardProject } from "@/lib/access";
import { db, list, type Agent } from "@/lib/db";
import { createProject, deleteProject, projectTeamSize, type ProjectInput } from "@/lib/projects";

/**
 * Create a project. The team comes from a template (copied), or from picked members (agents or
 * built-in profiles) with their first contacts; `modules` lists the optional sections to show.
 */
export async function POST(req: Request) {
  const b = (await req.json()) as ProjectInput;
  if (!b.name?.trim()) return Response.json({ error: "Le nom du projet est obligatoire" }, { status: 400 });
  let user;
  try {
    user = guard(req, "edit");
    assertCanCreateProject(user);
    // Picking built-in profiles creates agents: that is agent management.
    if (b.members?.some((m) => m.startsWith("builtin:")) && b.members.some((m) => !list<Agent>("agents").some((a) => a.id === m))) guard(req, "agents");
    assertTeamSize(user, projectTeamSize(b));
  } catch (e) {
    return denied(e);
  }
  try {
    return Response.json(createProject(b, user?.id ?? ""));
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}

/** Delete a project with its conversations, tasks and sprints. Files on disk are kept. */
export async function DELETE(req: Request) {
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return Response.json({ error: "id manquant" }, { status: 400 });
  try {
    const user = guard(req, "edit");
    guardProject(user, id);
    // Members delete only the projects they created.
    const owner = (db().prepare("SELECT owner_id FROM projects WHERE id = ?").get(id) as { owner_id?: string } | undefined)?.owner_id;
    if (user && user.role !== "admin" && owner !== user.id) throw Response.json({ error: "Seul le créateur du projet ou un administrateur peut le supprimer" }, { status: 403 });
  } catch (e) {
    return denied(e);
  }
  deleteProject(id);
  return Response.json({ ok: true });
}
