// Conversations and their messages (shared by the API and the CLI; visibility rules stay in the route).
import { db } from "./db";

export type Conversation = { id: string; target_type: string; target_id: string; title: string; phase: string; kind: string; user_id?: string; created_at: number; updated_at: number };
export type StoredMessage = { id: string; conversation_id: string; role: "user" | "assistant"; agent_id: string | null; content: string; trace: unknown; created_at: number };

export const getConversation = (id: string) => db().prepare("SELECT * FROM conversations WHERE id = ?").get(id) as Conversation | undefined;

/** Conversations of a target (project or agent), or the 100 most recent. */
export const listConversations = (targetId?: string | null) =>
  (targetId
    ? db().prepare("SELECT * FROM conversations WHERE target_id = ? ORDER BY updated_at DESC").all(targetId)
    : db().prepare("SELECT * FROM conversations ORDER BY updated_at DESC LIMIT 100").all()) as Conversation[];

export const conversationMessages = (id: string): StoredMessage[] =>
  (db().prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at").all(id) as Record<string, unknown>[]).map(
    (r) => ({ ...r, trace: r.trace ? JSON.parse(String(r.trace)) : null }) as StoredMessage,
  );

export function deleteConversation(id: string) {
  db().prepare("DELETE FROM messages WHERE conversation_id = ?").run(id);
  db().prepare("DELETE FROM conversations WHERE id = ?").run(id);
}
