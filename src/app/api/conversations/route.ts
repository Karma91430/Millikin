import { canSeeProject, denied, guard, type User } from "@/lib/access";
import { conversationMessages, deleteConversation, getConversation, listConversations, type Conversation as Conv } from "@/lib/conversations";
import { db } from "@/lib/db";

/** Project conversations follow project access; direct chats with an agent belong to their author (admins see all). */
function canSee(u: User | null, c: Conv | undefined) {
  if (!c) return false;
  if (!u || u.role === "admin") return true;
  if (c.target_type === "project") {
    const p = db().prepare("SELECT id, owner_id FROM projects WHERE id = ?").get(c.target_id) as { id: string; owner_id: string } | undefined;
    return !p || canSeeProject(u, p);
  }
  return !c.user_id || c.user_id === u.id;
}
const conv = getConversation;

export async function GET(req: Request) {
  try {
    const u = guard(req, "read");
    const sp = new URL(req.url).searchParams;
    const id = sp.get("id");
    if (id) {
      if (!canSee(u, conv(id))) return Response.json([]);
      return Response.json(conversationMessages(id));
    }
    const targetId = sp.get("targetId");
    return Response.json(listConversations(targetId).filter((c) => canSee(u, c)));
  } catch (e) {
    return denied(e);
  }
}

export async function DELETE(req: Request) {
  try {
    const u = guard(req, "edit");
    const id = new URL(req.url).searchParams.get("id");
    if (!id) return Response.json({ error: "id manquant" }, { status: 400 });
    if (!canSee(u, conv(id))) return Response.json({ error: "Conversation introuvable" }, { status: 404 });
    deleteConversation(id);
    return Response.json({ ok: true });
  } catch (e) {
    return denied(e);
  }
}
