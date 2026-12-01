// Server-side run registry: a chat turn keeps running when the browser leaves the page.
// Clients (re)attach with a snapshot of the trace, then receive live events.
import { currentUserId } from "./db";
import { acquireLock, describeLock, getLock, heartbeat, HEARTBEAT_MS, lockIsLive, releaseLock, releaseOwnLocks, requestStop, RunLockedError } from "./locks";
import { applyEvent, emptyTrace, type Trace, type TraceEvent } from "./trace";

export type RunStatus = "running" | "done" | "error" | "stopped";

export type Run = {
  id: string;
  conversationId: string;
  targetType: "project" | "agent" | "task";
  targetId: string;
  title: string;
  userMessage: string;
  /** Account that started the run (empty in single-user mode). */
  userId?: string;
  startedAt: number;
  endedAt?: number;
  status: RunStatus;
  trace: Trace;
  controller: AbortController;
  listeners: Set<(ev: TraceEvent) => void>;
  /** Resolves when the run has emitted "done". */
  finished: Promise<void>;
};

export type RunInfo = Omit<Run, "trace" | "controller" | "listeners" | "finished"> & { error?: string };

const KEEP_FINISHED_MS = 10 * 60_000;
const g = globalThis as unknown as { __millikinRuns?: Map<string, Run>; __millikinRunWatchers?: Set<(run: Run) => void>; __millikinHeartbeat?: NodeJS.Timeout; __millikinExitHook?: boolean };
const runs = (g.__millikinRuns ??= new Map());
const watchers = (g.__millikinRunWatchers ??= new Set());

/** Be told of every run started in this process (the CLI follows the task runs of a chain this way). */
export function watchRuns(fn: (run: Run) => void) {
  watchers.add(fn);
  return () => void watchers.delete(fn);
}

const ownRunning = (runId: string) => runs.get(runId)?.status === "running";

/** Throw if `key` is running here or in another process sharing the database (web server, CLI). */
export function assertRunFree(key: string, message = "Déjà en cours") {
  if (activeRunFor(key)) throw new Error(message);
  const l = getLock(key);
  if (l && lockIsLive(l, ownRunning)) throw new RunLockedError(`${message} ${describeLock(l)}`, l);
}

// One timer per process refreshes the locks of its running runs and picks up stop requests from other processes.
function ensureHeartbeat() {
  if (g.__millikinHeartbeat) return;
  g.__millikinHeartbeat = setInterval(() => {
    const active = [...runs.values()].filter((r) => r.status === "running");
    if (!active.length) {
      clearInterval(g.__millikinHeartbeat);
      g.__millikinHeartbeat = undefined;
      return;
    }
    for (const r of active) {
      try {
        if (heartbeat(r.conversationId, r.id)) stopRun(r.id);
      } catch {}
    }
  }, HEARTBEAT_MS);
  g.__millikinHeartbeat.unref?.();
  if (!g.__millikinExitHook) {
    g.__millikinExitHook = true;
    process.once("exit", () => {
      try {
        releaseOwnLocks();
      } catch {}
    });
  }
}

export const info = ({ trace, controller: _c, listeners: _l, finished: _f, ...rest }: Run): RunInfo => (void _c, void _l, void _f, { ...rest, ...(trace.error ? { error: trace.error } : {}) });

export function listRuns(): RunInfo[] {
  const now = Date.now();
  for (const [id, r] of runs) if (r.endedAt && now - r.endedAt > KEEP_FINISHED_MS) runs.delete(id);
  return [...runs.values()].map(info).sort((a, b) => b.startedAt - a.startedAt);
}

export const getRun = (id: string) => runs.get(id);
export const activeRunFor = (conversationId: string) => [...runs.values()].find((r) => r.conversationId === conversationId && r.status === "running");

/** Register a run and execute it in the background. `exec` must emit its events through `emit`. */
export function startRun(
  meta: Pick<Run, "id" | "conversationId" | "targetType" | "targetId" | "title" | "userMessage"> & { userId?: string },
  exec: (emit: (ev: TraceEvent) => void, signal: AbortSignal, run: Run) => Promise<void>,
): Run {
  let resolveFinished!: () => void;
  const finished = new Promise<void>((r) => (resolveFinished = r));
  // Shared with the other processes on this database: throws RunLockedError if one of them runs this key.
  acquireLock({ key: meta.conversationId, runId: meta.id, title: meta.title, targetType: meta.targetType, targetId: meta.targetId }, ownRunning);
  const run: Run = { ...meta, userId: meta.userId ?? currentUserId(), startedAt: Date.now(), status: "running", trace: emptyTrace(), controller: new AbortController(), listeners: new Set(), finished };
  runs.set(run.id, run);
  ensureHeartbeat();
  const emit = (ev: TraceEvent) => {
    if (ev.type !== "conversation" && ev.type !== "done" && ev.type !== "snapshot") run.trace = applyEvent(run.trace, ev);
    if (ev.type === "done") {
      run.endedAt = Date.now();
      if (run.status === "running") run.status = run.trace.error ? "error" : "done";
      try {
        releaseLock(run.conversationId, run.id);
      } catch {}
    }
    for (const l of run.listeners) l(ev);
    if (ev.type === "done") resolveFinished();
  };
  for (const w of watchers) w(run);
  exec(emit, run.controller.signal, run).catch((e) => {
    run.status = "error";
    emit({ type: "error", message: e instanceof Error ? e.message : String(e) });
    emit({ type: "done", messageId: "" });
  });
  return run;
}

/** Stop a run of this process, or ask the process that runs it (web server, CLI) to stop it. */
export function stopRun(id: string) {
  const r = runs.get(id);
  if (r?.status === "running") {
    r.status = "stopped";
    r.controller.abort();
  }
  if (r) return true;
  try {
    return requestStop(id);
  } catch {
    return false;
  }
}

/** SSE stream for a run: conversation info + snapshot first, then live events until the run ends. */
export function streamRun(run: Run): Response {
  const enc = new TextEncoder();
  let listener: ((ev: TraceEvent) => void) | undefined;
  const stream = new ReadableStream({
    start(controller) {
      const send = (ev: TraceEvent) => {
        try {
          controller.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`));
        } catch {
          if (listener) run.listeners.delete(listener);
        }
      };
      send({ type: "conversation", conversationId: run.conversationId, userMessageId: "", runId: run.id });
      send({ type: "snapshot", trace: run.trace });
      if (run.status !== "running") {
        send({ type: "done", messageId: "" });
        controller.close();
        return;
      }
      listener = (ev) => {
        send(ev);
        if (ev.type === "done") {
          run.listeners.delete(listener!);
          try {
            controller.close();
          } catch {}
        }
      };
      run.listeners.add(listener);
    },
    // Browser left: stop streaming to it, but let the run continue.
    cancel() {
      if (listener) run.listeners.delete(listener);
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive" },
  });
}
