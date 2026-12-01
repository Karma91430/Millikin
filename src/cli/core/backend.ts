// What the commands need from Millikin. Two implementations: local.ts (the engine and the database, in
// this process) and remote.ts (the HTTP API of a running server). Commands only talk to this interface.
import type { ChatTurn } from "../../lib/chat";
import type { Conversation, StoredMessage } from "../../lib/conversations";
import type { ModelRef } from "../../lib/gateway";
import type { ProjectInput } from "../../lib/projects";
import type { Profile } from "../../lib/profiles";
import type { TraceEvent } from "../../lib/trace";

export type Row = Record<string, unknown> & { id: string };

/** A run as listed: in this process, in another process (lock in the database) or on the server. */
export type RunSummary = {
  id: string;
  key: string;
  title: string;
  targetType: string;
  targetId: string;
  status: string;
  startedAt: number;
  endedAt?: number;
  /** Who runs it: "cli", "web" and the pid/host when known. */
  where?: string;
  error?: string;
};

export type RunEnd = { status: string; error?: string; messageId?: string; conversationId?: string };

/** Live events of a run, with the run they belong to (a chain follows the runs of its tasks too). */
export type RunListener = (ev: TraceEvent, run: { id: string; title: string; key: string }) => void;

export type PlanOptions = { brief?: string; sprints: boolean; granularity?: "macro" | "standard" | "fine" };

export interface Backend {
  readonly mode: "local" | "server";
  /** Short description for messages ("base …/millikin.db" or "serveur http://…"). */
  readonly where: string;

  // generic entities (agents, teams, projects, tasks, sprints, profiles, skills, mcp, kbs, providers, models)
  list(entity: string): Promise<Row[]>;
  save(entity: string, data: Record<string, unknown>): Promise<Row>;
  remove(entity: string, id: string): Promise<void>;

  createProject(input: ProjectInput): Promise<Row>;
  deleteProject(id: string): Promise<void>;
  projectStats(id: string): Promise<Record<string, unknown>>;
  decisions(projectId: string): Promise<string>;
  profiles(): Promise<{ profiles: Profile[]; categories: string[] }>;

  conversations(targetId?: string): Promise<Conversation[]>;
  messages(conversationId: string): Promise<StoredMessage[]>;
  deleteConversation(id: string): Promise<void>;

  /** One chat turn, streamed until the answer is complete. */
  chat(turn: ChatTurn, onEvent: RunListener): Promise<RunEnd & { conversationId: string; runId: string }>;

  startTask(taskId: string): Promise<RunSummary>;
  startChain(projectId: string, opts: { sprintId?: string; parallel?: number }): Promise<RunSummary>;
  startPlan(projectId: string, opts: PlanOptions): Promise<RunSummary>;
  sprintAction(id: string, action: "start" | "close"): Promise<Record<string, unknown>>;
  startSprintReview(id: string): Promise<RunSummary>;
  /** Stream a run (and, for a chain, the runs of its tasks) until it ends. */
  follow(run: RunSummary, onEvent: RunListener): Promise<RunEnd>;
  runs(): Promise<RunSummary[]>;
  stopRun(id: string): Promise<boolean>;

  modelRefs(): Promise<ModelRef[]>;
  testProvider(id: string): Promise<{ ok: boolean; detail?: string; error?: string }>;
  testModel(ref: string): Promise<{ ok: boolean; reply?: string; error?: string; latency_ms: number }>;
  discover(providerId?: string): Promise<Record<string, unknown>[]>;
  usage(days: number): Promise<Record<string, unknown>>;

  settings(): Promise<Record<string, string>>;
  setSettings(values: Record<string, string>): Promise<Record<string, string>>;

  librarySkills(): Promise<Record<string, unknown>[]>;
  installSkills(opts: { names?: string[]; update?: string[]; assign?: boolean }): Promise<Record<string, unknown>>;

  kbDocs(kbId: string): Promise<Record<string, unknown>[]>;
  kbAddText(kbId: string, name: string, text: string, tags: string[]): Promise<Record<string, unknown>[]>;
  kbAddFiles(kbId: string, files: string[], tags: string[]): Promise<Record<string, unknown>[]>;
  kbRemoveDoc(docId: string): Promise<void>;
  kbSearch(kbIds: string[], query: string, k: number, tags?: string[]): Promise<Record<string, unknown>[]>;
  kbTags(kbIds?: string[]): Promise<{ tag: string; count: number }[]>;

  machine(): Promise<Record<string, unknown>>;
  health(): Promise<Record<string, unknown>>;
  bench(): Promise<Record<string, unknown>>;

  /** Connected account (server mode); null in single-user mode. */
  whoami(): Promise<Record<string, unknown> | null>;
  close(): Promise<void>;
}
