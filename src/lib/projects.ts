// Project creation, deletion and statistics (shared by the API and the CLI; access checks stay in the routes).
import fs from "node:fs";
import path from "node:path";
import { db, get, getSettings, list, upsert, userAgents, type Agent, type Project, type Sprint, type Task, type Team } from "./db";
import { ALL_MODULES } from "./modules";
import { BUILTIN_PROFILES } from "./profiles";
import { rigorOf } from "./rigor";
import { specFromTeam } from "./team";
import { slug } from "./tools";

export type ProjectInput = { name: string; description?: string; template_id?: string; path?: string; members?: string[]; entries?: string[]; modules?: string[]; rigor?: string };

/** Agent for a member pick: an existing agent id, or a built-in profile id (an agent of that name is reused, else created). */
function memberAgent(id: string): string | null {
  if (!id.startsWith("builtin:")) return get<Agent>("agents", id) ? id : null;
  const profile = BUILTIN_PROFILES.find((p) => p.id === id);
  if (!profile) return null;
  const existing = userAgents().find((a) => a.name === profile.name);
  if (existing) return existing.id;
  const { name, role, emoji, color, system_prompt, tools, think } = profile;
  return upsert<Agent>("agents", { name, role, emoji, color, system_prompt, tools, think, model: "", temperature: 0.4, skill_ids: [], kb_ids: [], mcp_ids: [] }).id;
}

/** Number of agents the project will have (for the team size limit). */
export function projectTeamSize(b: ProjectInput) {
  const template = b.template_id ? get<Team>("teams", b.template_id) : undefined;
  return template ? specFromTeam(template).agent_ids.length : (b.members ?? []).length;
}

/**
 * Create a project. The team comes from a template (copied), or from picked members (agents or
 * built-in profiles) with their first contacts; `modules` lists the optional sections to show.
 */
export function createProject(b: ProjectInput, ownerId = ""): Project {
  if (!b.name?.trim()) throw new Error("Le nom du projet est obligatoire");
  const template = b.template_id ? get<Team>("teams", b.template_id) : undefined;
  let spec = template ? specFromTeam(template) : specFromTeam({});
  if (!template && b.members?.length) {
    const ids = new Map(b.members.map((m) => [m, memberAgent(m)]));
    const agent_ids = [...new Set([...ids.values()].filter((x): x is string => !!x))];
    const entry_ids = (b.entries ?? []).map((e) => ids.get(e) ?? memberAgent(e)).filter((x): x is string => !!x && agent_ids.includes(x));
    // First contacts delegate to everyone else.
    spec = specFromTeam({ entry_ids: entry_ids.length ? entry_ids : agent_ids.slice(0, 1), member_ids: agent_ids });
  }
  const modules = (b.modules ?? []).filter((m) => (ALL_MODULES as string[]).includes(m));
  let dir = b.path?.trim();
  if (!dir) {
    // A dedicated, well-named folder per project (suffixed if the name is already taken).
    const base = path.join(getSettings().workspace_dir, slug(b.name));
    dir = base;
    for (let i = 2; fs.existsSync(dir) && fs.readdirSync(dir).length; i++) dir = `${base}-${i}`;
  }
  fs.mkdirSync(dir, { recursive: true });
  return upsert<Project>("projects", { name: b.name.trim(), description: b.description ?? "", path: dir, template_id: template?.id ?? "", team: spec, modules: modules.length ? modules : ALL_MODULES, owner_id: ownerId, rigor: rigorOf(b) });
}

/** Delete a project with its conversations, tasks and sprints. Files on disk are kept. */
export function deleteProject(id: string) {
  const d = db();
  const convs = d.prepare("SELECT id FROM conversations WHERE target_type = 'project' AND target_id = ?").all(id) as { id: string }[];
  for (const c of convs) d.prepare("DELETE FROM messages WHERE conversation_id = ?").run(c.id);
  d.prepare("DELETE FROM conversations WHERE target_type = 'project' AND target_id = ?").run(id);
  d.prepare("DELETE FROM tasks WHERE project_id = ?").run(id);
  d.prepare("DELETE FROM sprints WHERE project_id = ?").run(id);
  d.prepare("DELETE FROM projects WHERE id = ?").run(id);
}

/** Usage and delivery statistics for one project. */
export function projectStats(id: string) {
  const d = db();
  const usage = d
    .prepare(
      `SELECT COUNT(*) AS calls, COALESCE(SUM(prompt_tokens),0) AS prompt_tokens, COALESCE(SUM(completion_tokens),0) AS completion_tokens,
       COALESCE(SUM(latency_ms),0) AS compute_ms, SUM(status = 'error') AS errors FROM usage_logs WHERE project_id = ?`,
    )
    .get(id);
  const byAgent = d
    .prepare(
      `SELECT u.agent_id, a.name, a.emoji, a.color, COUNT(*) AS calls, SUM(u.prompt_tokens + u.completion_tokens) AS tokens, SUM(u.latency_ms) AS compute_ms
       FROM usage_logs u LEFT JOIN agents a ON a.id = u.agent_id WHERE u.project_id = ? AND u.agent_id IS NOT NULL GROUP BY u.agent_id ORDER BY compute_ms DESC`,
    )
    .all(id);
  const tasks = list<Task>("tasks").filter((t) => t.project_id === id);
  const evaluated = tasks.filter((t) => t.evaluation);
  const corrections = tasks.reduce((n, t) => n + (t.notes ?? []).filter((x) => x.text.startsWith("↩️")).length, 0);
  const firstTry = tasks.filter((t) => t.status === "done" && !(t.notes ?? []).some((x) => x.text.startsWith("↩️"))).length;
  const points = (ts: Task[]) => ts.reduce((n, t) => n + (t.complexity || 0), 0);
  const sprints = list<Sprint>("sprints")
    .filter((s) => s.project_id === id)
    .map((s) => {
      const mine = tasks.filter((t) => t.sprint_id === s.id);
      return { id: s.id, name: s.name, status: s.status, planned: points(mine), done: points(mine.filter((t) => t.status === "done")), tasks: mine.length };
    });
  const conversations = d.prepare("SELECT COUNT(*) AS n FROM conversations WHERE target_type = 'project' AND target_id = ?").get(id) as { n: number };
  return {
    usage,
    byAgent,
    tasks: {
      total: tasks.length,
      byStatus: Object.fromEntries(["todo", "retry", "doing", "review", "done"].map((s) => [s, tasks.filter((t) => t.status === s).length])),
      points: points(tasks),
      pointsDone: points(tasks.filter((t) => t.status === "done")),
      avgScore: evaluated.length ? evaluated.reduce((n, t) => n + (t.evaluation?.score ?? 0), 0) / evaluated.length : null,
      corrections,
      firstTry,
      estimated: tasks.filter((t) => t.complexity > 0).length,
    },
    sprints,
    conversations: conversations.n,
  };
}
