// Model catalogue on the server: the synced copy in the data folder when there is one, else the snapshot committed
// with the code (so the library works offline), merged with the curated core. Node only, no Next: the web routes
// and the CLI (`millikin models sync|search|info`) share it.
import fs from "node:fs";
import path from "node:path";
import { CURATED, mergeCatalog, type CatalogModel, type CatalogSnapshot } from "./modelLibrary";
import { syncModelCatalog, type SyncResult } from "./modelCatalogSync";

// Millikin's own folder: the working directory of the web server; the CLI sets MILLIKIN_ROOT to the repository.
const ROOT = process.env.MILLIKIN_ROOT || process.cwd();
/** Snapshot shipped with the code, rebuilt by `node scripts/sync-model-catalog.mjs --snapshot`. */
export const SNAPSHOT_FILE = path.join(ROOT, "src", "lib", "modelCatalog.json");
/** Synced copy, written by a resync; it takes precedence over the snapshot. */
export const catalogFile = (dataDir: string) => path.join(dataDir, "model-catalog.json");

export type CatalogInfo = {
  origin: "synced" | "snapshot" | "none";
  generatedAt?: string;
  vllmRef?: string;
  /** Counts of the synced data (models, ollama, huggingface, both) and of the merged catalogue. */
  counts: Record<string, number>;
  total: number;
  curated: number;
};

let cache: { file: string; mtime: number; snapshot: CatalogSnapshot; models: CatalogModel[] } | undefined;

function read(file: string): CatalogSnapshot {
  const s = JSON.parse(fs.readFileSync(file, "utf8")) as CatalogSnapshot;
  if (s?.version !== 1 || !Array.isArray(s.models)) throw new Error(`${file}: not a model catalogue`);
  return s;
}

/** The whole catalogue (curated core + extended), kept in memory until the file changes. A damaged synced copy falls back on the snapshot. */
export function loadCatalog(dataDir: string): { models: CatalogModel[]; info: CatalogInfo } {
  for (const [origin, file] of [["synced", catalogFile(dataDir)], ["snapshot", SNAPSHOT_FILE]] as const) {
    let mtime: number;
    try {
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      continue;
    }
    if (!cache || cache.file !== file || cache.mtime !== mtime) {
      try {
        const snapshot = read(file);
        cache = { file, mtime, snapshot, models: mergeCatalog(snapshot.models) };
      } catch {
        continue;
      }
    }
    const { snapshot, models } = cache;
    return { models, info: { origin, generatedAt: snapshot.generatedAt, vllmRef: snapshot.vllmRef, counts: snapshot.counts, total: models.length, curated: CURATED.length } };
  }
  return { models: mergeCatalog([]), info: { origin: "none", counts: {}, total: CURATED.length, curated: CURATED.length } };
}

/** Resyncs the catalogue from the public sources into the data folder (pages cached there, so a rerun resumes). Refused in 100 % local mode. */
export async function syncCatalog(dataDir: string, onProgress?: (message: string) => void, signal?: AbortSignal): Promise<SyncResult> {
  // Loaded on demand: the catalogue itself (and its tests) needs no database.
  const { canReachInternet, LocalOnlyError } = await import("./localOnly");
  const net = canReachInternet("la mise à jour du catalogue de modèles");
  if (!net.ok) throw new LocalOnlyError(net.error);
  return syncModelCatalog({ outFile: catalogFile(dataDir), cacheDir: path.join(dataDir, "model-catalog-cache"), onProgress, signal });
}

export type CatalogSyncJob = { running: boolean; startedAt?: number; finishedAt?: number; progress: string[]; result?: SyncResult; error?: string };
// One sync at a time for the whole server process (kept on globalThis so hot reloads in dev share it).
const store = globalThis as { __millikinCatalogSync?: CatalogSyncJob };

export const catalogSyncStatus = (): CatalogSyncJob => store.__millikinCatalogSync ?? { running: false, progress: [] };

/** Starts a background resync (a few minutes: the sources are asked politely); a running one is returned as is. */
export function startCatalogSync(dataDir: string): CatalogSyncJob {
  if (store.__millikinCatalogSync?.running) return store.__millikinCatalogSync;
  const job: CatalogSyncJob = { running: true, startedAt: Date.now(), progress: [] };
  store.__millikinCatalogSync = job;
  syncCatalog(dataDir, (m) => job.progress.push(m) > 50 && job.progress.shift())
    .then((r) => (job.result = r))
    .catch((e) => (job.error = e instanceof Error ? e.message : String(e)))
    .finally(() => {
      job.running = false;
      job.finishedAt = Date.now();
    });
  return job;
}
