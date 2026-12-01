// Run locks shared by every process on the same database (web server, CLI): one run at a time per key
// (a conversation, `task:<id>`, `chain:<project>`…). The owner refreshes its locks with a heartbeat and
// releases them when the run ends; a lock whose owner died or stopped refreshing is taken over.
import crypto from "node:crypto";
import os from "node:os";
import { db, now } from "./db";

/** A lock is stale when its owner has not refreshed it for this long. */
export const LOCK_TTL_MS = 30_000;
export const HEARTBEAT_MS = 3_000;

export type RunLock = {
  key: string;
  run_id: string;
  title: string;
  target_type: string;
  target_id: string;
  owner: string;
  label: string;
  pid: number;
  host: string;
  started_at: number;
  heartbeat_at: number;
  expires_at: number;
  stop_requested: number;
};

const g = globalThis as unknown as { __millikinLockOwner?: string; __millikinProcessLabel?: string };
/** This process (a pid can be reused, an owner id cannot). */
export const lockOwner = () => (g.__millikinLockOwner ??= crypto.randomUUID());
/** Who holds the lock, shown in the error message: "web" unless the process says otherwise (the CLI sets "cli"). */
const processLabel = () => g.__millikinProcessLabel ?? "web";

export class RunLockedError extends Error {
  // A plain field, not a parameter property: the test scripts run the TypeScript sources with Node's type stripping.
  readonly lock: RunLock;
  constructor(message: string, lock: RunLock) {
    super(message);
    this.name = "RunLockedError";
    this.lock = lock;
  }
}

function pidAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to another user.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Held by a live owner other than a run this process no longer has (`ownRunning` says which of ours still run). */
export function lockIsLive(l: RunLock, ownRunning: (runId: string) => boolean) {
  if (l.expires_at < now()) return false;
  if (l.owner === lockOwner()) return ownRunning(l.run_id);
  if (l.host === os.hostname() && l.pid && !pidAlive(l.pid)) return false;
  return true;
}

const ago = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);
export const describeLock = (l: RunLock) =>
  `dans un autre processus Millikin (${l.label || "?"}, pid ${l.pid} sur ${l.host}, depuis ${ago(now() - l.started_at)})`;

export const getLock = (key: string) => db().prepare("SELECT * FROM run_locks WHERE key = ?").get(key) as RunLock | undefined;
export const listLocks = () => db().prepare("SELECT * FROM run_locks ORDER BY started_at DESC").all() as RunLock[];
export const lockForRun = (runId: string) => db().prepare("SELECT * FROM run_locks WHERE run_id = ?").get(runId) as RunLock | undefined;

/** Take the lock for `key` or throw RunLockedError if a live owner holds it (stale locks are taken over). */
export function acquireLock(meta: { key: string; runId: string; title: string; targetType: string; targetId: string }, ownRunning: (runId: string) => boolean) {
  const d = db();
  d.exec("BEGIN IMMEDIATE");
  try {
    const held = getLock(meta.key);
    if (held && lockIsLive(held, ownRunning)) throw new RunLockedError(`Exécution déjà en cours ${describeLock(held)}`, held);
    const t = now();
    d.prepare(
      `INSERT OR REPLACE INTO run_locks (key, run_id, title, target_type, target_id, owner, label, pid, host, started_at, heartbeat_at, expires_at, stop_requested)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0)`,
    ).run(meta.key, meta.runId, meta.title, meta.targetType, meta.targetId, lockOwner(), processLabel(), process.pid, os.hostname(), t, t, t + LOCK_TTL_MS);
    d.exec("COMMIT");
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
}

/** Refresh our lock; returns true when another process asked this run to stop. */
export function heartbeat(key: string, runId: string): boolean {
  const t = now();
  db().prepare("UPDATE run_locks SET heartbeat_at = ?, expires_at = ? WHERE key = ? AND run_id = ? AND owner = ?").run(t, t + LOCK_TTL_MS, key, runId, lockOwner());
  const row = db().prepare("SELECT stop_requested FROM run_locks WHERE key = ? AND run_id = ?").get(key, runId) as { stop_requested: number } | undefined;
  return !!row?.stop_requested;
}

export function releaseLock(key: string, runId: string) {
  db().prepare("DELETE FROM run_locks WHERE key = ? AND run_id = ? AND owner = ?").run(key, runId, lockOwner());
}

/** Release every lock of this process (on exit). */
export function releaseOwnLocks() {
  db().prepare("DELETE FROM run_locks WHERE owner = ?").run(lockOwner());
}

/** Ask the process that owns a run to stop it (picked up at its next heartbeat). */
export function requestStop(runId: string) {
  return db().prepare("UPDATE run_locks SET stop_requested = 1 WHERE run_id = ?").run(runId).changes > 0;
}

/** Remove locks whose owner is gone; returns how many. */
export function pruneStaleLocks(ownRunning: (runId: string) => boolean) {
  let n = 0;
  for (const l of listLocks())
    if (!lockIsLive(l, ownRunning)) {
      db().prepare("DELETE FROM run_locks WHERE key = ? AND run_id = ?").run(l.key, l.run_id);
      n++;
    }
  return n;
}
