// Parallel mode: settings (global + per project), automatic limits and calibration. No dependency on Next:
// the API routes and the command line (`millikin parallel auto|probe|show`) call these functions directly.
//
// Contract
// - parallelFor(projectId?, modelRef?) → { on, maxAgents, auto, detail } — effective setting of a project.
// - agentSlot(projectId, modelRef, signal) → AgentSlot — held by an agent turn while the mode is on; `pause(fn)`
//     gives it back while the agent waits for its delegations (no deadlock however small the limit).
// - estimateCapacity(input) → { value, detail, suggestion? } — pure: hardware + model + provider type + what the
//     server exposes (Ollama OLLAMA_NUM_PARALLEL, vLLM /v1/models and /metrics).
// - autoEstimate(opts?) → estimates for every enabled provider (or one), stored as source "estimated".
// - probeProvider(provider, model, opts?) → short calibration (1, 2, 4… simultaneous small requests until the
//     aggregate throughput stops rising or p95 latency explodes), stored as source "probed".
// - recordMeasured(providerId, model, value, detail) — the parallelism sweep's result, source "measured".
// - concurrencyOverview() → providers with their effective limit, source and explanation; agents' setting.
// - parallelOverview() → the same, after estimating the providers never estimated, with the probe's rule (GET /api/parallel).
// Priority of a provider limit: manual > measured (sweep) > probed > estimated > default per type.
import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import { autoRows, clearAutoLimit, gate, gateStats, LIMIT_SOURCES, providerLimit, saveAutoLimit, type LimitSource, type ResolvedLimit } from "./concurrency";
import { db, get, getSettings, list, type Project, type Provider } from "./db";
import { ollamaBase, ollamaHeaders, resolveModel } from "./gateway";
import { CATALOG, detectHardware, memoryNeeded, type Hardware } from "./machine";

const MAX_AGENTS = 64;
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(n)));
const r1 = (n: number) => Math.round(n * 10) / 10;

export const SOURCE_LABEL: Record<LimitSource, string> = { manual: "réglée à la main", measured: "mesurée par balayage", probed: "sondée", estimated: "estimée", default: "par défaut" };

// ---------------------------------------------------------------- settings

export type ParallelSettings = { on: boolean; maxAgents: number; auto: boolean; scope: "project" | "global"; detail: string };

/** Automatic number of agents: the limit of the provider serving `modelRef` (agents also spend time in tools). */
export function autoAgents(modelRef?: string | null): { value: number; detail: string } {
  try {
    const r = resolveModel(modelRef);
    const lim = providerLimit(r.provider, r.model);
    return { value: clamp(lim.value, 1, MAX_AGENTS), detail: `limite de ${r.provider.name} pour ${r.model} (${SOURCE_LABEL[lim.source]} : ${lim.detail})` };
  } catch (e) {
    return { value: 2, detail: `aucun fournisseur utilisable (${e instanceof Error ? e.message : String(e)})` };
  }
}

/** Effective parallel mode of a project (its override, else the global setting). */
export function parallelFor(projectId?: string | null, modelRef?: string | null): ParallelSettings {
  const s = getSettings();
  const pp = (projectId ? get<Project>("projects", projectId)?.parallel : undefined) ?? {};
  const forced = pp.mode === "on" || pp.mode === "off";
  const on = forced ? pp.mode === "on" : s.parallel_mode === "on";
  const own = pp.max_agents !== undefined && pp.max_agents !== "";
  const raw = String(own ? pp.max_agents : s.max_concurrent_agents || "auto");
  const scope = forced || own ? "project" : "global";
  const n = Number(raw);
  if (raw !== "auto" && n > 0) return { on, maxAgents: clamp(n, 1, MAX_AGENTS), auto: false, scope, detail: "valeur réglée à la main" };
  const a = autoAgents(modelRef);
  return { on, maxAgents: a.value, auto: true, scope, detail: a.detail };
}

export type AgentSlot = { pause: <T>(fn: () => Promise<T>) => Promise<T>; release: () => void };
const NO_SLOT: AgentSlot = { pause: (fn) => fn(), release: () => {} };

/**
 * Slot of an agent turn in its project's agent gate (parallel mode only; mode off → no gate, as before).
 * While the agent waits for its delegations (`pause`), the slot goes back to the pool.
 */
export async function agentSlot(projectId: string | null | undefined, modelRef: string | null | undefined, signal?: AbortSignal): Promise<AgentSlot> {
  const cfg = parallelFor(projectId, modelRef);
  if (!cfg.on) return NO_SLOT;
  const sem = gate(`agents:${projectId || "global"}`, cfg.maxAgents);
  let held: (() => void) | null = await sem.acquire(signal);
  let pauses = 0;
  return {
    async pause(fn) {
      if (pauses++ === 0) {
        held?.();
        held = null;
      }
      try {
        return await fn();
      } finally {
        if (--pauses === 0) {
          const back = await sem.acquire(signal);
          // Another delegation started meanwhile: keep waiting without a slot.
          if (pauses > 0) back();
          else held = back;
        }
      }
    },
    release: () => {
      held?.();
      held = null;
    },
  };
}

// ---------------------------------------------------------------- estimate

export type HwLike = Pick<Hardware, "gpus" | "modelMemoryGB" | "ramGB" | "unified" | "acceleration" | "cores">;
export type ServerInfo = {
  reachable: boolean;
  error?: string;
  ollama?: { numParallel?: number; maxLoaded?: number; from?: string };
  vllm?: { models?: string[]; maxModelLen?: number; kvTokens?: number; running?: number; waiting?: number; cacheUsage?: number; metrics: boolean };
};
export type CapacityInput = { type: string; local: boolean; hw?: HwLike; model?: string; numCtx: number; server?: ServerInfo };
export type CapacityEstimate = { value: number; detail: string; suggestion?: string };

const plain = (model = "") => model.replace(/:latest$/, "");

/** Weights and KV cache per simultaneous request of a model (catalog when known, else from the size in its name). */
export function footprint(model: string | undefined, numCtx: number, type: string): { weightsGB?: number; kvGB: number; known: boolean } {
  const m = model ? CATALOG.find((c) => c.name === plain(model) || c.name === plain(model.split("/").pop())) : undefined;
  if (m) return { weightsGB: m.sizeGB * 1.1 + 0.4, kvGB: memoryNeeded(m, numCtx) - memoryNeeded(m, 0), known: true };
  // Hugging Face names: "Qwen3-30B-A3B" (MoE: 30 B in memory), "Llama-3.1-70B-Instruct", "gemma-3-27b-it".
  const total = Number(model?.match(/(\d+(?:\.\d+)?)\s*[bB](?![a-zA-Z])/)?.[1]);
  if (!total) return { kvGB: 2 * (numCtx / 16384), known: false };
  const moe = /-A\d+(?:\.\d+)?B/i.test(model ?? "");
  // vLLM serves 16-bit weights by default; Ollama ≈ 4-bit.
  const weightsGB = total * (type === "ollama" ? 0.6 : 2) + 0.5;
  return { weightsGB, kvGB: (0.5 + 0.15 * Math.min(total, 32) * (moe ? 0.5 : 1)) * (numCtx / 16384), known: true };
}

function hwText(hw: HwLike) {
  const nv = hw.gpus.filter((g) => g.kind === "nvidia");
  if (nv.length) return `${nv.length} GPU × ${Math.round(nv[0].vramGB ?? 0)} Go`;
  if (hw.unified) return `mémoire unifiée ${Math.round(hw.ramGB)} Go`;
  return `CPU seul (${hw.cores} cœurs, ${Math.round(hw.ramGB)} Go)`;
}

/**
 * Simultaneous requests a provider can serve well. Memory slots = (memory for models − weights) / KV cache per
 * request; Ollama is capped by OLLAMA_NUM_PARALLEL (when unknown, its documented default: 4 if memory allows,
 * else 1); vLLM by the KV cache it reports; remote APIs and CLIs get careful values.
 */
export function estimateCapacity(i: CapacityInput): CapacityEstimate {
  if (i.type === "claude-code" || i.type === "codex") return { value: 2, detail: "2 : chaque appel lance un processus de la CLI (lourd, et soumis aux limites de l'abonnement)" };
  if (i.type === "anthropic" || (i.type === "openai" && !i.local && !i.server?.vllm?.metrics))
    return { value: 4, detail: "4 : API distante, valeur prudente (augmente-la selon le quota de requêtes simultanées de ton compte)" };
  const fp = footprint(i.model, i.numCtx, i.type);
  const parts: string[] = [];
  let memSlots: number | undefined;
  if (i.local && i.hw) {
    parts.push(hwText(i.hw));
    if (fp.weightsGB !== undefined) {
      memSlots = Math.max(1, Math.floor((i.hw.modelMemoryGB - fp.weightsGB) / Math.max(0.1, fp.kvGB)));
      parts.push(`modèle ${r1(fp.weightsGB)} Go`, `cache KV ~${r1(fp.kvGB)} Go/requête (contexte ${i.numCtx})`);
    } else parts.push("taille du modèle inconnue");
  } else if (!i.local) parts.push("serveur sur une autre machine : mémoire inconnue d'ici");

  if (i.type === "ollama") {
    let value = memSlots ?? 2;
    if (i.local && i.hw?.acceleration === "cpu") {
      value = Math.min(value, 2);
      parts.push("CPU seul : les requêtes simultanées se partagent les cœurs");
    }
    const np = i.server?.ollama?.numParallel;
    const cap = np ?? (memSlots === undefined ? undefined : memSlots >= 4 ? 4 : 1);
    if (cap !== undefined) {
      value = Math.min(value, cap);
      parts.push(np ? `OLLAMA_NUM_PARALLEL=${np}${i.server?.ollama?.from ? ` (${i.server.ollama.from})` : ""}` : `plafond Ollama par défaut ${cap} (OLLAMA_NUM_PARALLEL non lu)`);
    }
    value = clamp(value, 1, 16);
    const suggestion = memSlots && memSlots > (cap ?? 1) && i.hw?.acceleration !== "cpu" ? `OLLAMA_NUM_PARALLEL=${Math.min(memSlots, 8)}` : undefined;
    if (suggestion) parts.push(`la mémoire permettrait ${Math.min(memSlots!, 8)} : règle ${suggestion} puis relance Ollama`);
    return { value, detail: `${value} : ${parts.join(", ")}`, suggestion };
  }

  // Local OpenAI-compatible server (vLLM, LM Studio…).
  const vl = i.server?.vllm;
  let value: number;
  if (vl?.kvTokens) {
    const ctx = Math.min(i.numCtx, vl.maxModelLen ?? i.numCtx);
    value = Math.floor(vl.kvTokens / ctx);
    parts.push(`vLLM signale un cache KV de ${vl.kvTokens} tokens, soit ${value} requêtes de ${ctx} tokens`);
  } else if (memSlots !== undefined) value = memSlots;
  else {
    value = 8;
    parts.push("ni métriques ni mémoire connues : valeur prudente");
  }
  if (vl?.maxModelLen) parts.push(`contexte max ${vl.maxModelLen}`);
  if (vl?.running) parts.push(`${vl.running} requête(s) déjà en cours sur le serveur`);
  value = clamp(value, 1, 128);
  return { value, detail: `${value} : ${parts.join(", ")}` };
}

// ---------------------------------------------------------------- what the server exposes

const LOCAL_HOSTS = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?)$/i;
export const isLocalUrl = (u: string) => {
  try {
    return LOCAL_HOSTS.test(new URL(u.includes("://") ? u : `http://${u}`).hostname);
  } catch {
    return false;
  }
};
const authHeaders = (p: Provider): Record<string, string> => (p.api_key ? { authorization: `Bearer ${p.api_key}` } : {});
const openaiRoot = (p: Provider) => p.base_url.replace(/\/+$/, "").replace(/\/v1$/, "");

/** vLLM's Prometheus metrics: requests running / waiting, KV cache use and size (cache_config_info). */
export function parseVllmMetrics(text: string): Omit<NonNullable<ServerInfo["vllm"]>, "models" | "maxModelLen"> {
  const val = (name: string) => {
    const m = text.match(new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\{[^}]*\\})?\\s+([0-9.eE+-]+)`, "m"));
    return m ? Number(m[1]) : undefined;
  };
  const info = text.match(/^vllm:cache_config_info\{([^}]*)\}/m)?.[1] ?? "";
  const label = (k: string) => Number(info.match(new RegExp(`${k}="(\\d+)"`))?.[1]) || 0;
  const kvTokens = label("num_gpu_blocks") * label("block_size") || undefined;
  return {
    metrics: /^vllm:/m.test(text),
    running: val("vllm:num_requests_running"),
    waiting: val("vllm:num_requests_waiting"),
    cacheUsage: val("vllm:gpu_cache_usage_perc") ?? val("vllm:kv_cache_usage_perc"),
    kvTokens,
  };
}

const run = promisify(execFile);
/** Ollama's own parallel settings, when they can be read from here (environment, macOS launchctl). */
async function ollamaEnv() {
  const read = async (k: string) => {
    if (process.env[k]) return { v: Number(process.env[k]), from: "environnement de Millikin" };
    if (os.platform() === "darwin") {
      const out = await run("launchctl", ["getenv", k], { timeout: 3000 })
        .then((r) => r.stdout.trim())
        .catch(() => "");
      if (out) return { v: Number(out), from: "launchctl" };
    }
    return undefined;
  };
  const [np, ml] = await Promise.all([read("OLLAMA_NUM_PARALLEL"), read("OLLAMA_MAX_LOADED_MODELS")]);
  return { numParallel: np?.v || undefined, maxLoaded: ml?.v || undefined, from: np?.from };
}

export async function serverInfo(p: Provider): Promise<ServerInfo> {
  const t = () => AbortSignal.timeout(4000);
  try {
    if (p.type === "ollama") {
      const r = await fetch(`${ollamaBase(p)}/api/version`, { headers: ollamaHeaders(p), signal: t() });
      return { reachable: r.ok, ollama: isLocalUrl(p.base_url) ? await ollamaEnv() : {} };
    }
    if (p.type !== "openai") return { reachable: true };
    const models = (await fetch(`${p.base_url.replace(/\/+$/, "")}/models`, { headers: authHeaders(p), signal: t() }).then((r) => (r.ok ? r.json() : null))) as { data?: { id: string; max_model_len?: number }[] } | null;
    const metrics = await fetch(`${openaiRoot(p)}/metrics`, { headers: authHeaders(p), signal: t() })
      .then((r) => (r.ok ? r.text() : ""))
      .catch(() => "");
    const lens = (models?.data ?? []).map((m) => m.max_model_len).filter((n): n is number => !!n);
    const vm = metrics ? parseVllmMetrics(metrics) : { metrics: false };
    return { reachable: !!models, vllm: { ...vm, models: models?.data?.map((m) => m.id), maxModelLen: lens.length ? Math.max(...lens) : undefined } };
  } catch (e) {
    return { reachable: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Model the limit is computed for: the default model when it is on this provider, else its first chat model. */
export function modelFor(p: Provider): string {
  const def = getSettings().default_model;
  if (def.startsWith(`${p.slug}/`)) return def.slice(p.slug.length + 1);
  const row = db().prepare("SELECT model FROM models WHERE provider_id = ? AND kind = 'chat' AND enabled = 1 ORDER BY model LIMIT 1").get(p.id) as { model: string } | undefined;
  return row?.model ?? "";
}

export type AutoDeps = { hardware: () => Promise<HwLike>; server: (p: Provider) => Promise<ServerInfo> };
const AUTO_DEPS: AutoDeps = { hardware: detectHardware, server: serverInfo };

/** Estimate (and store as "estimated") the limit of every enabled provider, or of one. */
export async function autoEstimate(opts: { providerId?: string; deps?: Partial<AutoDeps> } = {}) {
  const deps = { ...AUTO_DEPS, ...opts.deps };
  const providers = list<Provider>("providers").filter((p) => p.enabled && (!opts.providerId || p.id === opts.providerId));
  const hw = await deps.hardware();
  const numCtx = Number(getSettings().num_ctx) || 16384;
  const out = [];
  for (const p of providers) {
    const model = modelFor(p);
    const server = await deps.server(p);
    const est = estimateCapacity({ type: p.type, local: isLocalUrl(p.base_url), hw, model, numCtx, server });
    saveAutoLimit(p.id, "", "estimated", est.value, est.detail);
    out.push({ provider: { id: p.id, name: p.name, type: p.type }, model, server, estimate: est });
  }
  return out;
}

// ---------------------------------------------------------------- probe

export type ProbeLevel = { c: number; wallMs: number; tokens: number; throughput: number; p50: number; p95: number; errors: number };
export type ProbeResult = { provider: string; model: string; levels: ProbeLevel[]; chosen: number; detail: string };

export const percentile = (xs: number[], p: number) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
};

const PROBE_PROMPT = "Compte de 1 à 30 en chiffres, séparés par des virgules, sans autre texte.";

/** One small request straight to the provider (no gate: the probe measures the server itself). */
async function probeRequest(p: Provider, model: string, maxTokens: number, signal?: AbortSignal): Promise<{ ms: number; tokens: number }> {
  const t0 = Date.now();
  const s = signal ? AbortSignal.any([signal, AbortSignal.timeout(180_000)]) : AbortSignal.timeout(180_000);
  if (p.type === "ollama") {
    const r = await fetch(`${ollamaBase(p)}/api/chat`, {
      method: "POST",
      headers: ollamaHeaders(p),
      body: JSON.stringify({ model, messages: [{ role: "user", content: PROBE_PROMPT }], stream: false, options: { num_predict: maxTokens, temperature: 0 }, keep_alive: getSettings().keep_alive || "10m" }),
      signal: s,
    });
    const j = (await r.json()) as { eval_count?: number; error?: string };
    if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
    return { ms: Date.now() - t0, tokens: j.eval_count ?? 0 };
  }
  if (p.type !== "openai") throw new Error(`Sonde indisponible pour le type ${p.type}`);
  const r = await fetch(`${p.base_url.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...authHeaders(p) },
    body: JSON.stringify({ model, messages: [{ role: "user", content: PROBE_PROMPT }], max_tokens: maxTokens, temperature: 0, stream: false }),
    signal: s,
  });
  const j = (await r.json().catch(() => ({}))) as { usage?: { completion_tokens?: number }; error?: unknown };
  if (!r.ok || j.error) throw new Error(`HTTP ${r.status} ${JSON.stringify(j.error ?? "").slice(0, 200)}`);
  return { ms: Date.now() - t0, tokens: j.usage?.completion_tokens ?? 0 };
}

/** Rule of the probe, shown with its result. */
export const PROBE_RULE =
  "Paliers 1, 2, 4, 8… requêtes simultanées (après une requête de chauffe) ; arrêt dès qu'un palier a une erreur, n'augmente pas le débit agrégé d'au moins 15 % ou multiplie la latence p95 par plus de 4 : la limite retenue est le dernier palier qui a progressé.";

/** Short calibration of a provider (a few seconds on a GPU server); stores the result as "probed". */
export async function probeProvider(p: Provider, model: string, opts: { maxLevel?: number; maxTokens?: number; signal?: AbortSignal; onLevel?: (l: ProbeLevel) => void; save?: boolean } = {}): Promise<ProbeResult> {
  const maxLevel = opts.maxLevel ?? (p.type === "ollama" ? 8 : 64);
  const maxTokens = opts.maxTokens ?? 48;
  await probeRequest(p, model, 8, opts.signal); // warm-up (model load), not measured
  const levels: ProbeLevel[] = [];
  let chosen = 1;
  for (let c = 1; c <= maxLevel; c *= 2) {
    const t0 = Date.now();
    const settled = await Promise.allSettled(Array.from({ length: c }, () => probeRequest(p, model, maxTokens, opts.signal)));
    if (opts.signal?.aborted) throw new Error("Arrêtée");
    const ok = settled.filter((s): s is PromiseFulfilledResult<{ ms: number; tokens: number }> => s.status === "fulfilled").map((s) => s.value);
    const wallMs = Date.now() - t0;
    const tokens = ok.reduce((n, x) => n + x.tokens, 0);
    const lvl: ProbeLevel = { c, wallMs, tokens, throughput: r1(tokens / Math.max(0.001, wallMs / 1000)), p50: percentile(ok.map((x) => x.ms), 50), p95: percentile(ok.map((x) => x.ms), 95), errors: c - ok.length };
    levels.push(lvl);
    opts.onLevel?.(lvl);
    const prev = levels[levels.length - 2];
    if (lvl.errors) break;
    if (prev && (lvl.throughput < prev.throughput * 1.15 || lvl.p95 > levels[0].p95 * 4)) break;
    chosen = c;
  }
  const best = levels.find((l) => l.c === chosen)!;
  const last = levels[levels.length - 1];
  const why = last.c === chosen ? "dernier palier testé" : last.errors ? `erreurs à ${last.c}` : last.throughput < best.throughput * 1.15 ? `débit plafonné au-delà (${last.throughput} tok/s à ${last.c})` : `latence p95 trop haute à ${last.c}`;
  const detail = `${chosen} : sonde du ${new Date().toISOString().slice(0, 10)}, ${best.throughput} tok/s agrégés à ${chosen} requêtes simultanées, ${why}`;
  if (opts.save !== false) saveAutoLimit(p.id, model, "probed", chosen, detail);
  return { provider: p.id, model, levels, chosen, detail };
}

/** The parallelism sweep's recommended concurrency becomes the measured limit for this provider + model. */
export function recordMeasured(providerId: string, model: string, value: number, detail: string) {
  saveAutoLimit(providerId, model, "measured", value, detail);
}

export { clearAutoLimit };

// ---------------------------------------------------------------- overview

export type ProviderConcurrency = {
  id: string;
  name: string;
  slug: string;
  type: string;
  model: string;
  manual: number;
  limit: ResolvedLimit;
  sources: { source: LimitSource; model: string; value: number; detail: string; at: number }[];
  active: number;
  waiting: number;
  peak: number;
};

/** Every enabled provider with its effective limit (and why), plus the global agents setting. */
export function concurrencyOverview() {
  const stats = new Map(gateStats().map((s) => [s.key, s]));
  const providers: ProviderConcurrency[] = list<Provider>("providers")
    .filter((p) => p.enabled)
    .map((p) => {
      const model = modelFor(p);
      const st = stats.get(`provider:${p.id}`);
      return {
        id: p.id,
        name: p.name,
        slug: p.slug,
        type: p.type,
        model,
        manual: Number(p.max_concurrency) || 0,
        limit: providerLimit(p, model),
        sources: autoRows(p.id).sort((a, b) => LIMIT_SOURCES.indexOf(a.source) - LIMIT_SOURCES.indexOf(b.source)),
        active: st?.active ?? 0,
        waiting: st?.waiting ?? 0,
        peak: st?.peak ?? 0,
      };
    });
  const agentGates = gateStats().filter((s) => s.key.startsWith("agents:"));
  return { agents: parallelFor(null), providers, agentGates };
}

/** GET /api/parallel and `millikin parallel show`: providers never estimated are estimated first, then the overview. */
export async function parallelOverview() {
  const missing = list<Provider>("providers").filter((p) => p.enabled && !autoRows(p.id).some((r) => r.source === "estimated"));
  if (missing.length) await autoEstimate().catch(() => null);
  return { ...concurrencyOverview(), probeRule: PROBE_RULE };
}
