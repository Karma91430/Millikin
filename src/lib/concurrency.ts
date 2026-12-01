// Concurrency primitives of the parallel mode, without any dependency on Next:
// - Semaphore: at most K holders, FIFO queue, a waiter leaves the queue when its signal aborts.
// - Provider gate: every model call holds a slot of its provider (limit: manual > measured > probed > estimated
//   > default per type), so a parallel run can fill a vLLM server without flooding Ollama on a laptop.
// - File claims: agents working side by side never write the same file (declared scopes + first-come claims).
import path from "node:path";
import { db, type Provider } from "./db";

// ---------------------------------------------------------------- semaphore

// Same message as a stopped run, whatever the abort reason.
const stopped = () => new Error("Arrêtée");

type Waiter = { resolve: (release: () => void) => void; reject: (e: unknown) => void; signal?: AbortSignal; onAbort: () => void };

export class Semaphore {
  limit: number;
  active = 0;
  /** Highest number of simultaneous holders seen. */
  peak = 0;
  private queue: Waiter[] = [];

  constructor(limit: number) {
    this.limit = Math.max(1, Math.floor(limit) || 1);
  }

  get waiting() {
    return this.queue.length;
  }

  setLimit(n: number) {
    this.limit = Math.max(1, Math.floor(n) || 1);
    this.drain();
  }

  /** Resolves with a release function (idempotent) once a slot is free; rejects if `signal` aborts first. */
  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(stopped());
    if (this.active < this.limit && !this.queue.length) return Promise.resolve(this.grant());
    return new Promise((resolve, reject) => {
      const w: Waiter = {
        resolve,
        reject,
        signal,
        onAbort: () => {
          this.queue = this.queue.filter((x) => x !== w);
          reject(stopped());
        },
      };
      signal?.addEventListener("abort", w.onAbort, { once: true });
      this.queue.push(w);
    });
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private grant() {
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.active--;
      this.drain();
    };
  }

  private drain() {
    while (this.active < this.limit && this.queue.length) {
      const w = this.queue.shift()!;
      w.signal?.removeEventListener("abort", w.onAbort);
      w.resolve(this.grant());
    }
  }
}

// Registries survive hot reloads (same pattern as the run registry).
const g = globalThis as unknown as { __millikinGates?: Map<string, Semaphore> };
const gates = (g.__millikinGates ??= new Map());
/** The named gate, created on first use; its limit is updated on every call. */
export function gate(key: string, limit: number) {
  let s = gates.get(key);
  if (!s) gates.set(key, (s = new Semaphore(limit)));
  else if (s.limit !== Math.max(1, Math.floor(limit) || 1)) s.setLimit(limit);
  return s;
}
/** Current state of the gates (UI, load test). */
export const gateStats = () => [...gates].map(([key, s]) => ({ key, limit: s.limit, active: s.active, waiting: s.waiting, peak: s.peak }));

// ---------------------------------------------------------------- provider limits

export type LimitSource = "manual" | "measured" | "probed" | "estimated" | "default";
export type ResolvedLimit = { value: number; source: LimitSource; detail: string; model?: string; at?: number };
export const LIMIT_SOURCES: LimitSource[] = ["manual", "measured", "probed", "estimated", "default"];

/**
 * Before any estimate: one CLI process at a time is heavy, a cloud API keeps to a careful value, Ollama
 * serves 1 to 4 requests at once depending on its memory (OLLAMA_NUM_PARALLEL), a local OpenAI-compatible
 * server (vLLM, LM Studio) is raised by the estimate, the probe or by hand.
 */
export const TYPE_DEFAULTS: Record<string, number> = { ollama: 2, openai: 4, anthropic: 4, "claude-code": 2, codex: 2 };
export const MAX_LIMIT = 256;

type AutoRow = { provider_id: string; model: string; source: LimitSource; value: number; detail: string; at: number };

export function autoRows(providerId?: string): AutoRow[] {
  const q = providerId ? db().prepare("SELECT * FROM concurrency_auto WHERE provider_id = ? ORDER BY at DESC").all(providerId) : db().prepare("SELECT * FROM concurrency_auto ORDER BY at DESC").all();
  return q as AutoRow[];
}

/** Remember an automatic value (estimated, probed or measured by the parallelism sweep) for a provider (+ model). */
export function saveAutoLimit(providerId: string, model: string, source: Exclude<LimitSource, "manual" | "default">, value: number, detail: string) {
  db()
    .prepare("INSERT INTO concurrency_auto (provider_id, model, source, value, detail, at) VALUES (?,?,?,?,?,?) ON CONFLICT(provider_id, model, source) DO UPDATE SET value = excluded.value, detail = excluded.detail, at = excluded.at")
    .run(providerId, model, source, Math.max(1, Math.min(MAX_LIMIT, Math.round(value))), detail, Date.now());
}

/** Forget automatic values (all of a provider, or one source / model): the next one down applies again. */
export function clearAutoLimit(providerId: string, opts: { source?: LimitSource; model?: string } = {}) {
  const where = ["provider_id = ?"];
  const args: string[] = [providerId];
  if (opts.source) {
    where.push("source = ?");
    args.push(opts.source);
  }
  if (opts.model !== undefined) {
    where.push("model = ?");
    args.push(opts.model);
  }
  db().prepare(`DELETE FROM concurrency_auto WHERE ${where.join(" AND ")}`).run(...args);
}

/** Simultaneous model calls allowed on a provider for a model: manual > measured > probed > estimated > default. */
export function providerLimit(p: Pick<Provider, "id" | "type" | "max_concurrency">, model = "", skip: LimitSource[] = []): ResolvedLimit {
  const manual = Number(p.max_concurrency) || 0;
  if (manual > 0) return { value: Math.min(MAX_LIMIT, manual), source: "manual", detail: "valeur réglée à la main" };
  const rows = autoRows(p.id);
  for (const source of (["measured", "probed", "estimated"] as const).filter((x) => !skip.includes(x))) {
    const r = rows.find((x) => x.source === source && x.model === model) ?? rows.find((x) => x.source === source && x.model === "");
    if (r) return { value: r.value, source, detail: r.detail, model: r.model || undefined, at: r.at };
  }
  return { value: TYPE_DEFAULTS[p.type] ?? 4, source: "default", detail: `valeur par défaut pour ce type de fournisseur (${p.type})` };
}

// Limit forced while a parallelism sweep runs on a provider (the sweep may test beyond a previous measure).
const g2 = globalThis as unknown as { __millikinLimitOverride?: Map<string, number> };
const overrides = (g2.__millikinLimitOverride ??= new Map());
export function setLimitOverride(providerId: string, value?: number) {
  if (value) overrides.set(providerId, value);
  else overrides.delete(providerId);
}

/** Hold a slot of the provider for the duration of `fn` (one model call). */
export function withProviderSlot<T>(p: Provider, model: string, signal: AbortSignal | undefined, fn: () => Promise<T>) {
  return gate(`provider:${p.id}`, overrides.get(p.id) ?? providerLimit(p, model).value).run(fn, signal);
}

// ---------------------------------------------------------------- file claims

const norm = (f: string) => path.posix.normalize(String(f).trim().replace(/\\/g, "/")).replace(/^(\.\/)+/, "").replace(/^\/+/, "");
/** A scope entry ending with "/" covers a folder. */
const covers = (scope: string, file: string) => scope === file || (scope.endsWith("/") && file.startsWith(scope));
const overlap = (a: string, b: string) => covers(a, b) || covers(b, a);
/** Owners are hierarchical ("2", "2.1"): an agent may write in what its parent fan-out task claimed. */
const within = (owner: string, claimer: string) => claimer === owner || claimer === "" || owner.startsWith(`${claimer}.`);

export type Conflict = { path: string; owner: string; by: string };

/**
 * Who may write which file while agents work side by side. A fan-out task declares its files (pre-claimed);
 * any other file is claimed by the first agent that writes it. A write to a file claimed by another task is
 * refused and counted as a conflict. Claims of a fan-out are released when it ends.
 */
export class FileClaims {
  private owners = new Map<string, { owner: string; label: string }>();
  conflicts: Conflict[] = [];

  private claimer(file: string) {
    for (const [scope, o] of this.owners) if (overlap(scope, file)) return { scope, ...o };
    return undefined;
  }

  /** Declared scopes of sibling tasks must not overlap; returns the overlaps (none = accepted and claimed). */
  declare(tasks: { owner: string; label: string; files: string[] }[]): string[] {
    const problems: string[] = [];
    const all = tasks.flatMap((t) => t.files.map(norm).filter(Boolean).map((f) => ({ f, t })));
    for (let i = 0; i < all.length; i++)
      for (let j = i + 1; j < all.length; j++)
        if (all[i].t !== all[j].t && overlap(all[i].f, all[j].f)) problems.push(`${all[i].f} (${all[i].t.label} et ${all[j].t.label})`);
    for (const { f, t } of all) {
      const c = this.claimer(f);
      if (c && !within(t.owner, c.owner)) problems.push(`${f} (déjà réservé par ${c.label})`);
    }
    if (problems.length) return [...new Set(problems)];
    for (const { f, t } of all) this.owners.set(f, { owner: t.owner, label: t.label });
    return [];
  }

  /** null when `owner` may write `file` (claiming it if nobody has), otherwise the refusal message. */
  check(owner: string, label: string, file: string): string | null {
    const f = norm(file);
    if (!f) return null;
    const c = this.claimer(f);
    if (!c) {
      if (owner) this.owners.set(f, { owner, label });
      return null;
    }
    if (within(owner, c.owner)) return null;
    this.conflicts.push({ path: f, owner: c.label, by: label });
    return `Échec : ${f} est réservé par ${c.label}, qui travaille en parallèle. Ne modifie que les fichiers de ta sous-tâche ; signale le besoin dans ton compte rendu.`;
  }

  /** End of a fan-out: its tasks' claims are released (the caller may then edit those files). */
  release(owners: string[]) {
    for (const [f, o] of this.owners) if (owners.some((x) => within(o.owner, x))) this.owners.delete(f);
  }
}

/** Tools that write files, and the paths a call writes. */
const WRITE_PATHS: Record<string, (a: Record<string, unknown>) => unknown[]> = {
  write_file: (a) => [a.path],
  edit_file: (a) => [a.path],
  edit_files: (a) => (Array.isArray(a.edits) ? (a.edits as Record<string, unknown>[]).map((e) => e?.path) : []),
};

/** Wrap a write tool so it refuses files claimed by another parallel task (other tools are returned as is). */
export function guardWrites<A extends Record<string, unknown>, R extends unknown[]>(name: string, impl: (a: A, ...rest: R) => Promise<string>, claims: FileClaims | undefined, owner: string, label: string) {
  const paths = WRITE_PATHS[name];
  if (!claims || !paths) return impl;
  return async (a: A, ...rest: R) => {
    const refused = paths(a)
      .filter((f) => typeof f === "string")
      .map((f) => claims.check(owner, label, f as string))
      .filter(Boolean);
    return refused.length ? refused.join("\n") : impl(a, ...rest);
  };
}

// ---------------------------------------------------------------- fan-out

export type FanOutTask = { agent: string; mission: string; files: string[] };
export type FanOutResult = { task: FanOutTask; ok: boolean; output: string; ms: number };
export const MAX_FANOUT = 64;

/**
 * Run independent tasks at the same time (each task's agent then waits for a slot of the project's agent gate
 * and of its provider): declared files are claimed first, a failed task never hides the others' results, and
 * the claims are released at the end. `runOne` gets the task, its owner id and the claims to pass down.
 */
export async function fanOut(
  tasks: FanOutTask[],
  opts: { claims: FileClaims; parentOwner: string; signal?: AbortSignal; runOne: (t: FanOutTask, owner: string, label: string) => Promise<string> },
): Promise<{ results: FanOutResult[]; refused?: string }> {
  const owned = tasks.map((t, i) => ({ t, owner: opts.parentOwner ? `${opts.parentOwner}.${i + 1}` : String(i + 1), label: `sous-tâche ${i + 1} (${t.agent})` }));
  const problems = opts.claims.declare(owned.map((o) => ({ owner: o.owner, label: o.label, files: o.t.files })));
  if (problems.length) return { results: [], refused: problems.join(" ; ") };
  try {
    const settled = await Promise.allSettled(
      owned.map(async (o) => {
        const t0 = Date.now();
        const output = await opts.runOne(o.t, o.owner, o.label);
        return { output, ms: Date.now() - t0 };
      }),
    );
    if (opts.signal?.aborted) throw stopped();
    return {
      results: settled.map((s, i) =>
        s.status === "fulfilled"
          ? { task: tasks[i], ok: !/^Erreur chez /.test(s.value.output), output: s.value.output, ms: s.value.ms }
          : { task: tasks[i], ok: false, output: `Erreur : ${s.reason instanceof Error ? s.reason.message : String(s.reason)}`, ms: 0 },
      ),
    };
  } finally {
    opts.claims.release(owned.map((o) => o.owner));
  }
}

/** What the lead reads back after a fan-out: one section per task, failures included. */
export function fanOutSummary(results: FanOutResult[], limit: number, clipEach = 1500) {
  const ok = results.filter((r) => r.ok).length;
  return [
    `## Résultats des ${results.length} sous-tâches lancées en parallèle (au plus ${limit} agents à la fois) : ${ok} réussie(s), ${results.length - ok} en échec`,
    ...results.map(
      (r, i) =>
        `### ${i + 1}. ${r.task.agent} — ${r.ok ? "terminé" : "ÉCHEC"}${r.task.files.length ? ` (fichiers : ${r.task.files.join(", ")})` : ""}\n${r.output.length > clipEach ? `${r.output.slice(0, clipEach)}…` : r.output}`,
    ),
    "Contrôle chaque résultat ; relance seulement les sous-tâches en échec ou incomplètes.",
  ].join("\n\n");
}
