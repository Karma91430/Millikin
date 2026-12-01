// Reads and writes of the generic entities with their side effects (shared by the CRUD API and the CLI).
import { list, upsert, type Project, type Task } from "./db";
import { disconnectMcp } from "./mcp";
import { BUILTIN_PROFILES, PROFILE_CATEGORIES, type Profile } from "./profiles";
import { closeSprintIfDone } from "./sprintreview";

/** Test bench projects (and their tasks and sprints) and hidden bench agents never show up in the lists. */
export function withoutBench(entity: string, rows: Record<string, unknown>[]) {
  if (entity === "projects" || entity === "agents") return rows.filter((p) => !p.bench);
  if (entity === "tasks" || entity === "sprints") {
    const bench = new Set(list<Project & { bench?: string }>("projects").filter((p) => p.bench).map((p) => p.id));
    return bench.size ? rows.filter((r) => !bench.has(String(r.project_id ?? ""))) : rows;
  }
  return rows;
}

/** Rows of an entity as the lists show them (bench projects left out). */
export const listVisible = (entity: string) => withoutBench(entity, list(entity));

/** Save a row; `before` is the row as it was (for an update). */
export async function saveEntity(entity: string, data: Record<string, unknown>, before?: Record<string, unknown>) {
  if (entity === "providers" && data.api_key === "••••••••") delete data.api_key;
  if (entity === "mcp" && data.id) await disconnectMcp(String(data.id));
  const saved = upsert(entity, data);
  // A ticket moved to Done by hand may complete its sprint, like one validated by a run.
  if (entity === "tasks" && data.status === "done" && before?.status !== "done") closeSprintIfDone(saved as Task);
  return saved;
}

/** Built-in profiles followed by the user's own (editable) profiles. */
export function allProfiles() {
  const custom = list<Omit<Profile, "builtin">>("profiles").map((p) => ({ ...p, builtin: false, category: p.category || "Mes profils" }));
  const categories = [...new Set(["Mes profils", ...PROFILE_CATEGORIES, ...custom.map((p) => p.category)])];
  return { profiles: [...custom, ...BUILTIN_PROFILES] as Profile[], categories };
}
