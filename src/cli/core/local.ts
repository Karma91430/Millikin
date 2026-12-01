// Standalone mode: the engine runs in this process, on the same SQLite database as the web app.
import fs from "node:fs/promises";
import path from "node:path";
import { listBenchRuns, benchBusy } from "../../lib/bench";
import { BENCH_SCENARIOS } from "../../lib/benchScenarios";
import { startChatTurn, type ChatTurn } from "../../lib/chat";
import { conversationMessages, deleteConversation, listConversations } from "../../lib/conversations";
import { dataDir, get, getSettings, remove, setSettings, type Project, type Provider } from "../../lib/db";
import { readDecisions } from "../../lib/decisions";
import { allProfiles, listVisible, saveEntity } from "../../lib/entities";
import { discoverModels, modelRefs, testModel, testProvider } from "../../lib/gateway";
import { toolsHealth } from "../../lib/health";
import { describeLock, listLocks, lockForRun, lockIsLive } from "../../lib/locks";
import { machineOverview } from "../../lib/machineState";
import { disconnectMcp } from "../../lib/mcp";
import { startPlanRun } from "../../lib/planner";
import { createProject, deleteProject, projectStats, type ProjectInput } from "../../lib/projects";
import { addDocument, extractText, listDocuments, normTags, removeDocument, search, tagCounts } from "../../lib/rag";
import { getRun, listRuns, stopRun, watchRuns, type Run } from "../../lib/runs";
import { installLibrarySkills, librarySkills } from "../../lib/skills";
import { sprintAction, startSprintReview } from "../../lib/sprintreview";
import { startChainRun, startTaskRun } from "../../lib/taskrun";
import { workspaceFor } from "../../lib/tools";
import { usageReport } from "../../lib/usage";
import { emptyTrace } from "../../lib/trace";
import type { Backend, PlanOptions, Row, RunEnd, RunListener, RunSummary } from "./backend";
import { notFound } from "./output";

const summary = (r: Run): RunSummary => ({
  id: r.id,
  key: r.conversationId,
  title: r.title,
  targetType: r.targetType,
  targetId: r.targetId,
  status: r.status,
  startedAt: r.startedAt,
  endedAt: r.endedAt,
  where: `cli (pid ${process.pid})`,
  error: r.trace.error,
});

/** Attach to a run of this process: replay what it already did, then live events until "done". */
function attach(run: Run, onEvent: RunListener): Promise<void> {
  const meta = { id: run.id, title: run.title, key: run.conversationId };
  onEvent({ type: "snapshot", trace: run.trace ?? emptyTrace() }, meta);
  if (run.status !== "running") return Promise.resolve();
  const listener = (ev: Parameters<RunListener>[0]) => onEvent(ev, meta);
  run.listeners.add(listener);
  return run.finished.then(() => void run.listeners.delete(listener));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ownRunning = (id: string) => getRun(id)?.status === "running";

export class LocalBackend implements Backend {
  readonly mode = "local" as const;
  readonly where = `base ${path.join(dataDir(), "millikin.db")}`;

  async list(entity: string) {
    return listVisible(entity) as Row[];
  }
  async save(entity: string, data: Record<string, unknown>) {
    const before = data.id ? (get(entity, String(data.id)) as Record<string, unknown> | undefined) : undefined;
    return (await saveEntity(entity, data, before)) as Row;
  }
  async remove(entity: string, id: string) {
    if (entity === "mcp") await disconnectMcp(id);
    remove(entity, id);
  }

  async createProject(input: ProjectInput) {
    return createProject(input) as unknown as Row;
  }
  async deleteProject(id: string) {
    deleteProject(id);
  }
  async projectStats(id: string) {
    return projectStats(id);
  }
  async decisions(projectId: string) {
    const p = get<Project>("projects", projectId);
    if (!p) throw notFound("Projet introuvable");
    return readDecisions(await workspaceFor(p.name, p.path), 1_000_000);
  }
  async profiles() {
    return allProfiles();
  }

  async conversations(targetId?: string) {
    return listConversations(targetId);
  }
  async messages(id: string) {
    return conversationMessages(id);
  }
  async deleteConversation(id: string) {
    deleteConversation(id);
  }

  async chat(turn: ChatTurn, onEvent: RunListener) {
    const run = await startChatTurn(turn);
    let messageId = "";
    await attach(run, (ev, meta) => {
      if (ev.type === "done") messageId = ev.messageId;
      onEvent(ev, meta);
    });
    return { status: run.status, error: run.trace.error, messageId, conversationId: run.conversationId, runId: run.id };
  }

  async startTask(taskId: string) {
    return summary(startTaskRun(taskId));
  }
  async startChain(projectId: string, opts: { sprintId?: string; parallel?: number }) {
    return summary(startChainRun(projectId, opts));
  }
  async startPlan(projectId: string, opts: PlanOptions) {
    return summary(startPlanRun(projectId, opts));
  }
  async sprintAction(id: string, action: "start" | "close") {
    const { run, ...rest } = sprintAction(id, action) as ReturnType<typeof sprintAction> & { run?: Run };
    return { ...rest, ...(run ? { run: summary(run) } : {}) };
  }
  async startSprintReview(id: string) {
    return summary(startSprintReview(id));
  }

  async follow(target: RunSummary, onEvent: RunListener): Promise<RunEnd> {
    const run = getRun(target.id);
    if (!run) {
      // Run by another process (web server or another CLI): no live events here, wait for its lock to go.
      const lock = lockForRun(target.id);
      if (!lock) throw notFound("Exécution introuvable (terminée, ou lancée par un processus qui ne partage pas cette base)");
      process.stderr.write(`Exécution en cours ${describeLock(lock)}.\nSuivi en direct impossible en mode autonome : utilise --server pour voir son détail. Attente de la fin…\n`);
      while (lockForRun(target.id) && lockIsLive(lockForRun(target.id)!, ownRunning)) await sleep(2000);
      return { status: "done" };
    }
    // A chain launches one run per task: follow them too.
    const children: Promise<void>[] = [];
    const unwatch = run.conversationId.startsWith("chain:")
      ? watchRuns((child) => {
          if (child.conversationId.startsWith("task:") && child.targetId === run.targetId) children.push(attach(child, onEvent));
        })
      : () => {};
    try {
      await attach(run, onEvent);
      await Promise.all(children);
    } finally {
      unwatch();
    }
    return { status: run.status, error: run.trace.error };
  }

  async runs(): Promise<RunSummary[]> {
    const mine = listRuns().map((r) => ({ id: r.id, key: r.conversationId, title: r.title, targetType: r.targetType, targetId: r.targetId, status: r.status, startedAt: r.startedAt, endedAt: r.endedAt, where: `cli (pid ${process.pid})`, error: r.error }));
    const others = listLocks()
      .filter((l) => !mine.some((r) => r.id === l.run_id))
      .map((l) => ({
        id: l.run_id,
        key: l.key,
        title: l.title,
        targetType: l.target_type,
        targetId: l.target_id,
        status: lockIsLive(l, ownRunning) ? (l.stop_requested ? "stopping" : "running") : "stale",
        startedAt: l.started_at,
        where: `${l.label || "?"} (pid ${l.pid} sur ${l.host})`,
      }));
    return [...mine, ...others].sort((a, b) => b.startedAt - a.startedAt);
  }
  async stopRun(id: string) {
    return stopRun(id);
  }

  async modelRefs() {
    return modelRefs();
  }
  async testProvider(id: string) {
    const p = get<Provider>("providers", id);
    if (!p) throw notFound("Fournisseur introuvable");
    return testProvider(p);
  }
  async testModel(ref: string) {
    return testModel(ref);
  }
  async discover(providerId?: string) {
    const targets = (listVisible("providers") as unknown as Provider[]).filter((p) => (providerId ? p.id === providerId : p.enabled));
    const results = [];
    for (const p of targets) {
      try {
        results.push({ provider: p.name, ...(await discoverModels(p)) });
      } catch (e) {
        results.push({ provider: p.name, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return results;
  }
  async usage(days: number) {
    return usageReport(days);
  }

  async settings() {
    return getSettings();
  }
  async setSettings(values: Record<string, string>) {
    setSettings(values);
    return getSettings();
  }

  async librarySkills() {
    return librarySkills();
  }
  async installSkills(opts: { names?: string[]; update?: string[]; assign?: boolean }) {
    return installLibrarySkills(opts);
  }

  async kbDocs(kbId: string) {
    return listDocuments([kbId]) as Record<string, unknown>[];
  }
  async kbAddText(kbId: string, name: string, text: string, tags: string[]) {
    return [await addDocument(kbId, name || "Texte collé", text, normTags(tags))];
  }
  async kbAddFiles(kbId: string, files: string[], tags: string[]) {
    const results: Record<string, unknown>[] = [];
    for (const f of files) {
      const name = path.basename(f);
      try {
        const text = await extractText(name, new Uint8Array(await fs.readFile(f)));
        results.push(await addDocument(kbId, name, text, normTags(tags)));
      } catch (e) {
        results.push({ name, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return results;
  }
  async kbRemoveDoc(docId: string) {
    removeDocument(docId);
  }
  async kbSearch(kbIds: string[], query: string, k: number, tags?: string[]) {
    return search(kbIds, query, k, { tags });
  }
  async kbTags(kbIds?: string[]) {
    return tagCounts(kbIds);
  }

  async machine() {
    return machineOverview();
  }
  async health() {
    return toolsHealth();
  }
  async bench() {
    return { scenarios: BENCH_SCENARIOS.map(({ id, name, summary }) => ({ id, name, summary })), runs: listBenchRuns(), busy: benchBusy() };
  }

  async whoami() {
    return null;
  }
  async close() {
    // Never leave a run behind: stop what this process still runs, then release its locks.
    for (const r of listRuns()) if (r.status === "running") stopRun(r.id);
  }
}
