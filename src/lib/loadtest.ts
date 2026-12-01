// Load test: what this machine can do with Millikin. It extends the test bench (same scenarios, same hidden
// checks, same bench runs) with a machine map, a model library check, confirmed pulls, hidden teams of
// 3, 5 or 8 agents, resource sampling and a comparative report. No dependency on Next: the API routes and the
// command line call these functions directly.
//
// Contract
// - planLoadTest(opts): Promise<LoadTestPlan>
//     What would run, without running anything: hardware, models per role, models to pull (with sizes),
//     team compositions, scenarios and a rough duration estimate. Same as startLoadTest({ ...opts, dryRun: true }).
// - startLoadTest(opts): Promise<{ id, plan, finished }>
//     Plans, then runs in the background: machine → library → pulls → project (one bench batch per team size)
//     → report. `finished` resolves with the stored report (null for a dry run). Throws before starting when
//     a bench or a load test is already running, or when models must be pulled and `confirmPulls` is not true.
//     `onProgress(ev)` receives every stage change, log line and resource sample (usable from a terminal).
// - loadTestStatus(): { busy, current } — the running (or last finished in this process) load test, its stages.
// - stopLoadTest(): boolean — clean stop at any time (aborts a pull or a measure, stops the bench run);
//     the report is still written with what was measured, status "stopped".
// - listLoadTestReports(): LoadTestSummary[] — stored load tests, newest first.
// - loadTestReport(id) → LoadTestReport | null; loadTestReport(id, "json" | "markdown") → string | null.
// - deleteLoadTestReport(id): removes the report, its bench runs, hidden projects and folders.
// - roleLibrary(hw, numCtx, installed): { models, recs, missing } — models per role (lead, builder, reviewer,
//     embedding) in the shapes of machine.ts recommendForRoles / missingForRoles; pickRoleModels(recs, models, mode).
// - buildLoadTestReport(input), reportMarkdown(report), recommendTeamSize(rows): pure, for tests and the CLI.
import os from "node:os";
import { benchBusy, deleteBenchBatch, ensureBenchTeam, listBenchRuns, startBench, stopBench, waitForBench, type BenchConfig, type BenchRun } from "./bench";
import { BENCH_SCENARIOS, BENCH_TEAM_SIZES, benchTeam } from "./benchScenarios";
import { db, getSettings, list, newId, now, type Provider } from "./db";
import { ollamaBase, ollamaHeaders } from "./gateway";
import { assess, detectHardware, type Assessment, type Fit, type Hardware } from "./machine";
import { BUILTIN_PROFILES } from "./profiles";
import { type Rigor } from "./rigor";

const GB = 1024 ** 3;
const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

// ---------------------------------------------------------------- types

export type ModelChoice = "recommended" | "installed" | { lead: string; builder: string };

export type LoadTestOptions = {
  /** Team sizes to run, among 3, 5 and 8 (default [3]; [3, 5, 8] for the series). */
  sizes?: number[];
  /** Models of the first contacts (lead) and builders: recommended for this machine, best installed, or chosen refs. */
  models?: ModelChoice;
  /** Ollama models to micro-measure (default: the chosen lead and builder models). */
  measure?: string[];
  /** Short scenario (stats-lib, prototype rigor) instead of the medium project. */
  quick?: boolean;
  /** Bench scenarios to run (overrides quick). */
  scenarios?: string[];
  rigor?: Rigor;
  /** Plan only: nothing is pulled, measured or run. */
  dryRun?: boolean;
  /** Explicit consent to download the missing models listed by the plan. */
  confirmPulls?: boolean;
  /** Skip the micro-measures of stage a (hardware is still detected). */
  skipMeasure?: boolean;
  /** Resource sampling interval (ms, default 3000). */
  sampleMs?: number;
  onProgress?: (ev: LoadTestEvent) => void;
};

export type StageId = "machine" | "library" | "pulls" | "project" | "report";
export type StageStatus = "pending" | "running" | "done" | "skipped" | "error" | "stopped";
export type Stage = { id: StageId; status: StageStatus; progress: number; message: string; started_at?: number; ended_at?: number };
export const STAGES: StageId[] = ["machine", "library", "pulls", "project", "report"];

export type Sample = { t: number; memUsedGB: number; modelMemGB: number; cpuPct: number; load1: number };
export type UsageSummary = { samples: number; peakMemGB: number; avgMemGB: number; peakModelMemGB: number; avgCpuPct: number; peakCpuPct: number; peakLoad1: number };

export type LoadTestEvent =
  | { type: "stage"; stage: Stage }
  | { type: "log"; message: string }
  | { type: "sample"; sample: Sample }
  | { type: "done"; id: string; status: LoadTestRunStatus };

export type LoadTestRunStatus = "running" | "done" | "error" | "stopped";

export type Role = "lead" | "builder" | "reviewer" | "embedding";
/** Model used for a role in this test. */
export type RoleChoice = { role: Role; model?: string; installed: boolean; sizeGB?: number; fit?: Fit; tokensPerSec?: number };
export type RolePicks = Record<Role, RoleChoice>;
/** Same shapes as RoleRecommendation / MissingModel of machine.ts (model library). */
export type RoleRecommendation = { role: Role; best?: { name: string; why: string }; lighter?: { name: string; why: string }; ambitious?: { name: string; why: string }; installed?: string };
export type MissingModel = { name: string; sizeGB: number; needGB: number; fit: Fit; for: { role: Role; pick: "best" | "lighter" | "ambitious" }[]; pull: string };

export type ModelMeasure = {
  model: string;
  tokensPerSec?: number;
  promptTokensPerSec?: number;
  loadSec: number;
  totalSec?: number;
  /** Memory the loaded model occupies (Ollama /api/ps), and the part in GPU memory. */
  memoryGB?: number;
  vramGB?: number;
  error?: string;
};

export type PullItem = { model: string; sizeGB?: number; roles: Role[]; status?: "pending" | "pulling" | "done" | "error"; error?: string };
export type PlannedTeam = { size: number; entries: { key: string; name: string }[]; builders: { key: string; name: string }[]; parallel: number };

export type LoadTestPlan = {
  hardware: Hardware;
  ollama: { available: boolean; error?: string; installed: string[]; slug?: string };
  mode: "recommended" | "installed" | "custom";
  picks: RolePicks;
  /** Recommended models per role that are not installed (informative; only the test's own models are pulled). */
  missing: MissingModel[];
  /** Model refs given to the bench ("slug/model"), and plain names. */
  models: { lead: string; builder: string; leadName: string; builderName: string };
  pulls: PullItem[];
  pullTotalGB: number;
  measure: string[];
  teams: PlannedTeam[];
  scenarios: { id: string; name: string }[];
  rigor: Rigor;
  quick: boolean;
  estimate: { perSize: { size: number; minutes: number }[]; totalMinutes: number; basis: string };
  warnings: string[];
};

export type SizeTotals = {
  passed: number;
  total: number;
  tasks: number;
  done: number;
  firstTry: number;
  attempts: number;
  needsHuman: number;
  planMs: number;
  buildMs: number;
  modelCalls: number;
  promptTokens: number;
  completionTokens: number;
  modelErrors: number;
  modelMs: number;
};

export type SizeResult = {
  size: number;
  batch: string;
  parallel: number;
  leadModel: string;
  builderModel: string;
  status: "done" | "error" | "stopped";
  runs: { scenario: string; status: string; error: string }[];
  totals: SizeTotals;
  usage: UsageSummary;
  started_at: number;
  ended_at: number;
};

export type ReportRow = {
  size: number;
  leadModel: string;
  builderModel: string;
  parallel: number;
  status: SizeResult["status"];
  durationMs: number;
  planMs: number;
  buildMs: number;
  passed: number;
  total: number;
  successRate: number;
  tasks: number;
  firstTry: number;
  attempts: number;
  modelCalls: number;
  promptTokens: number;
  completionTokens: number;
  modelErrors: number;
  /** Completion tokens per second of model time (each call's own rate, parallel calls overlap). */
  tokensPerSec: number;
  /** Completion tokens per second of wall-clock time (what the team really got out of the machine). */
  throughput: number;
  peakMemGB: number;
  peakModelMemGB: number;
  avgCpuPct: number;
  peakCpuPct: number;
  peakLoad1: number;
};

export type Recommendation = { size: number | null; reason: string; rule: string[] };

export type LoadTestReport = {
  id: string;
  status: LoadTestRunStatus;
  created_at: number;
  ended_at: number;
  machine: { hardware: Pick<Hardware, "os" | "arch" | "cpu" | "cores" | "ramGB" | "freeRamGB" | "gpus" | "diskFreeGB" | "acceleration" | "modelMemoryGB">; models: ModelMeasure[] };
  library: { picks: RolePicks; missing: MissingModel[]; installed: string[] };
  pulls: PullItem[];
  scenarios: string[];
  rigor: Rigor;
  quick: boolean;
  rows: ReportRow[];
  recommendation: Recommendation;
};

export type LoadTestSummary = { id: string; status: LoadTestRunStatus; created_at: number; ended_at: number | null; sizes: number[]; models: string; recommended: number | null };

// ---------------------------------------------------------------- library check (stage b)

const ROLES: Role[] = ["lead", "builder", "reviewer", "embedding"];
/** Role → what a model must offer: lead = general/reasoning with tools, builder = code/general with tools, reviewer = general, embedding. */
const ROLE_RULES: Record<Role, { uses: Assessment["uses"]; tools: boolean }> = {
  lead: { uses: ["general", "reasoning"], tools: true },
  builder: { uses: ["code", "general"], tools: true },
  reviewer: { uses: ["general"], tools: false },
  embedding: { uses: ["embedding"], tools: false },
};
const quality = (m: Assessment) => (m.totalParams ?? m.params) + (m.tools ? 2 : 0);
const whyOf = (m: Assessment, lead: string) => [lead, m.tools && "outils", m.tokensPerSec && `≈ ${m.tokensPerSec} tok/s estimés`, `${m.needGB} Go en mémoire`].filter(Boolean).join(" · ");

// Local stand-ins for recommendForRoles / missingForRoles of machine.ts (model library, another branch), with
// the same signatures and return shapes, built on assess() only.
function recommendForRolesLocal(list: Assessment[]): RoleRecommendation[] {
  return ROLES.map((role) => {
    const rule = ROLE_RULES[role];
    const byQuality = (a: Assessment, b: Assessment) => quality(b) - quality(a);
    const candidates = list.filter((m) => m.uses.some((u) => rule.uses.includes(u)) && (!rule.tools || m.tools));
    const smooth = candidates.filter((m) => m.fit === "smooth").sort(byQuality);
    const best = smooth[0];
    const lighter = best && smooth.filter((m) => m !== best && m.needGB <= best.needGB * 0.8)[0];
    const ambitious = candidates.filter((m) => m.fit === "tight").sort(byQuality)[0];
    const installed = candidates.filter((m) => m.installed && m.fit !== "too_big").sort(byQuality)[0];
    return {
      role,
      best: best && { name: best.name, why: whyOf(best, "meilleur choix fluide") },
      lighter: lighter && { name: lighter.name, why: whyOf(lighter, "plus léger") },
      ambitious: ambitious && { name: ambitious.name, why: whyOf(ambitious, "meilleur mais serré en mémoire") },
      installed: installed?.name,
    };
  });
}
function missingForRolesLocal(list: Assessment[]): MissingModel[] {
  const byName = new Map(list.map((m) => [m.name, m]));
  const out = new Map<string, MissingModel>();
  for (const r of recommendForRolesLocal(list))
    for (const pick of ["best", "lighter", "ambitious"] as const) {
      const m = r[pick] && byName.get(r[pick].name);
      if (!m || m.installed) continue;
      const entry = out.get(m.name) ?? { name: m.name, sizeGB: m.sizeGB, needGB: m.needGB, fit: m.fit, for: [], pull: `ollama pull ${m.name}` };
      entry.for.push({ role: r.role, pick });
      out.set(m.name, entry);
    }
  return [...out.values()];
}

/**
 * Model library for this machine: catalogue models assessed, recommendations per role and missing models.
 * À REBRANCHER à l'intégration de la bibliothèque de modèles (machine.ts) : remplacer le corps par
 *   const models = library(hw, numCtx, installed);
 *   return { models, recs: recommendForRoles(models), missing: missingForRoles(models) };
 * puis supprimer recommendForRolesLocal / missingForRolesLocal et les types RoleRecommendation / MissingModel
 * locaux (importés de machine.ts). Le reste du module ne dépend que de ces formes.
 */
export function roleLibrary(hw: Hardware, numCtx: number, installed: string[]): { models: Assessment[]; recs: RoleRecommendation[]; missing: MissingModel[] } {
  const models = assess(hw, numCtx, installed);
  return { models, recs: recommendForRolesLocal(models), missing: missingForRolesLocal(models) };
}

/** Model per role for the test: the recommended one (`best`), or the best installed one (`installed`). */
export function pickRoleModels(recs: RoleRecommendation[], models: Assessment[], mode: "recommended" | "installed" = "recommended"): RolePicks {
  const out = {} as RolePicks;
  for (const r of recs) {
    const name = mode === "installed" ? r.installed : r.best?.name;
    const m = name ? models.find((x) => x.name === name) : undefined;
    out[r.role] = m ? { role: r.role, model: m.name, installed: m.installed, sizeGB: m.sizeGB, fit: m.fit, tokensPerSec: m.tokensPerSec } : { role: r.role, model: name, installed: false };
  }
  return out;
}

// ---------------------------------------------------------------- Ollama (injectable for tests)

type OllamaState = { provider?: Provider; installed: { name: string; size: number }[]; loaded: { name: string; size: number; size_vram: number }[]; error?: string };

export const ollamaProvider = () => list<Provider>("providers").find((x) => x.enabled && x.type === "ollama");

async function ollamaState(): Promise<OllamaState> {
  const p = ollamaProvider();
  if (!p) return { installed: [], loaded: [], error: "Aucun hôte Ollama configuré" };
  try {
    const [tags, ps] = await Promise.all([
      fetch(`${ollamaBase(p)}/api/tags`, { headers: ollamaHeaders(p), signal: AbortSignal.timeout(5000) }).then((r) => r.json()),
      fetch(`${ollamaBase(p)}/api/ps`, { headers: ollamaHeaders(p), signal: AbortSignal.timeout(5000) }).then((r) => r.json()),
    ]);
    return { provider: p, installed: tags.models ?? [], loaded: ps.models ?? [] };
  } catch (e) {
    return { provider: p, installed: [], loaded: [], error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Real speed of a model on this machine: a short generation, timings reported by Ollama, then the memory the
 * loaded model occupies (/api/ps). `cold` unloads it first so the load time is measured too.
 */
export async function measureModel(p: Provider, model: string, opts: { cold?: boolean; signal?: AbortSignal } = {}): Promise<ModelMeasure> {
  const base = ollamaBase(p);
  const headers = ollamaHeaders(p);
  if (opts.cold) await fetch(`${base}/api/generate`, { method: "POST", headers, body: JSON.stringify({ model, keep_alive: 0 }), signal: opts.signal }).catch(() => {});
  const r = await fetch(`${base}/api/generate`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      prompt: "Explique en cinq phrases ce qu'est une base de données relationnelle.",
      stream: false,
      think: false,
      keep_alive: getSettings().keep_alive || "10m",
      options: { num_predict: 160, temperature: 0 },
    }),
    signal: opts.signal,
  });
  const j = (await r.json()) as { error?: string; eval_count?: number; eval_duration?: number; prompt_eval_count?: number; prompt_eval_duration?: number; load_duration?: number; total_duration?: number };
  if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
  const rate = (n?: number, ns?: number) => (n && ns ? round(n / (ns / 1e9)) : undefined);
  const ps = (await fetch(`${base}/api/ps`, { headers, signal: opts.signal })
    .then((x) => x.json())
    .catch(() => ({}))) as { models?: { name: string; size: number; size_vram: number }[] };
  const loaded = ps.models?.find((m) => m.name === model || m.name === `${model}:latest`);
  return {
    model,
    tokensPerSec: rate(j.eval_count, j.eval_duration),
    promptTokensPerSec: rate(j.prompt_eval_count, j.prompt_eval_duration),
    loadSec: j.load_duration ? round(j.load_duration / 1e9) : 0,
    totalSec: j.total_duration ? round(j.total_duration / 1e9) : undefined,
    ...(loaded ? { memoryGB: round(loaded.size / GB, 2), vramGB: round(loaded.size_vram / GB, 2) } : {}),
  };
}

/** Download a model through Ollama, reporting progress (0–100). Only called after an explicit confirmation. */
export async function pullModel(p: Provider, model: string, onProgress: (pct: number | undefined, status: string) => void, signal?: AbortSignal) {
  const r = await fetch(`${ollamaBase(p)}/api/pull`, { method: "POST", headers: ollamaHeaders(p), body: JSON.stringify({ model, stream: true }), signal });
  if (!r.ok || !r.body) throw new Error((await r.text().catch(() => "")) || `HTTP ${r.status}`);
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines.filter(Boolean)) {
      const e = JSON.parse(line) as { status?: string; total?: number; completed?: number; error?: string };
      if (e.error) throw new Error(e.error);
      onProgress(e.total ? Math.round(((e.completed ?? 0) / e.total) * 100) : undefined, e.status ?? "");
    }
  }
}

/** Run one team size as a bench batch and return its runs once finished. */
async function runSizeWithBench(scenarios: string[], config: BenchConfig, onUpdate: (runId: string, patch: Partial<BenchRun>) => void) {
  const batch = startBench(scenarios, config, { onUpdate });
  await waitForBench();
  return { batch, runs: listBenchRuns().filter((r) => r.batch === batch) };
}

export type LoadTestDeps = {
  hardware: () => Promise<Hardware>;
  ollama: () => Promise<OllamaState>;
  measure: (p: Provider, model: string, signal: AbortSignal) => Promise<ModelMeasure>;
  pull: (p: Provider, model: string, onProgress: (pct: number | undefined, status: string) => void, signal: AbortSignal) => Promise<void>;
  runSize: typeof runSizeWithBench;
  stopBench: () => void;
};
const DEFAULT_DEPS: LoadTestDeps = {
  hardware: detectHardware,
  ollama: ollamaState,
  measure: (p, model, signal) => measureModel(p, model, { cold: true, signal }),
  pull: pullModel,
  runSize: runSizeWithBench,
  stopBench,
};
let deps: LoadTestDeps = DEFAULT_DEPS;
/** Tests only: replace the parts that touch the machine, Ollama or the bench (call with no argument to reset). */
export function setLoadTestDeps(d?: Partial<LoadTestDeps>) {
  deps = { ...DEFAULT_DEPS, ...(d ?? {}) };
}

// ---------------------------------------------------------------- plan

const QUICK = { scenarios: ["stats-lib"], rigor: "prototype" as Rigor };
const FULL = { scenarios: ["library"], rigor: "standard" as Rigor };

/**
 * Rough completion tokens of a scenario for a 3-agent team at standard rigor (order of magnitude seen on
 * bench runs). The estimate only sizes the wait; the real figures come from the run.
 */
const SCENARIO_TOKENS: Record<string, number> = { "stats-lib": 12000, "todo-cli": 14000, "csv-report": 14000, library: 45000 };
const ESTIMATE_BASIS =
  "Estimation grossière : tokens de complétion attendus par scénario (×0,5 en prototype, +12 % par agent au-delà de 3), prompts ≈ 8 × la complétion, au débit mesuré (ou estimé) du modèle des exécutants, + 30 s par scénario pour les vérifications.";

export function estimateMinutes(size: number, scenarios: string[], rigor: Rigor, genTps: number, promptTps: number) {
  const factor = (rigor === "prototype" ? 0.5 : rigor === "entreprise" ? 1.5 : 1) * (1 + 0.12 * Math.max(0, size - 3));
  let sec = 0;
  for (const s of scenarios) {
    const completion = (SCENARIO_TOKENS[s] ?? 20000) * factor;
    sec += completion / Math.max(0.5, genTps) + (completion * 8) / Math.max(1, promptTps) + 30;
  }
  return Math.max(1, Math.round(sec / 60));
}

const plainName = (ref: string, slug?: string) => (slug && ref.startsWith(`${slug}/`) ? ref.slice(slug.length + 1) : ref);

export function plannedTeam(size: number): PlannedTeam {
  const spec = benchTeam(size);
  if (!spec) throw new Error(`Taille d'équipe non prévue : ${size} (au choix : ${BENCH_TEAM_SIZES.join(", ")})`);
  const named = (key: string) => ({ key, name: BUILTIN_PROFILES.find((p) => p.id === `builtin:${key}`)?.name ?? key });
  return { size, entries: spec.entries.map(named), builders: spec.builders.map(named), parallel: Math.max(1, spec.builders.length) };
}

/** What a load test with these options would do, without doing anything. */
export async function planLoadTest(opts: LoadTestOptions = {}, measured: ModelMeasure[] = []): Promise<LoadTestPlan> {
  const sizes = [...new Set(opts.sizes?.length ? opts.sizes : [3])].sort((a, b) => a - b);
  const teams = sizes.map(plannedTeam);
  const quick = !!opts.quick;
  const scenarioIds = opts.scenarios?.length ? opts.scenarios : (quick ? QUICK : FULL).scenarios;
  const scenarios = scenarioIds.map((id) => {
    const s = BENCH_SCENARIOS.find((x) => x.id === id);
    if (!s) throw new Error(`Scénario inconnu : ${id}`);
    return { id: s.id, name: s.name };
  });
  const rigor = opts.rigor ?? (quick ? QUICK : FULL).rigor;

  const [hardware, ol] = await Promise.all([deps.hardware(), deps.ollama()]);
  const installed = ol.installed.map((m) => m.name);
  const numCtx = Number(getSettings().num_ctx) || 16384;
  const lib = roleLibrary(hardware, numCtx, installed);
  const assessed = lib.models;
  const choice = opts.models ?? "recommended";
  const mode = typeof choice === "string" ? choice : "custom";
  const picks = pickRoleModels(lib.recs, assessed, mode === "installed" ? "installed" : "recommended");
  const slug = ol.provider?.slug;
  const warnings: string[] = [];
  if (ol.error) warnings.push(`Ollama : ${ol.error}`);

  const toRef = (m: string) => (!m ? "" : m.includes("/") && list<Provider>("providers").some((p) => m.startsWith(`${p.slug}/`)) ? m : slug ? `${slug}/${m}` : m);
  const leadRef = toRef(typeof choice === "object" ? choice.lead : (picks.lead.model ?? ""));
  const builderRef = toRef(typeof choice === "object" ? choice.builder || choice.lead : (picks.builder.model ?? picks.lead.model ?? ""));
  if (!leadRef || !builderRef) warnings.push("Aucun modèle adapté trouvé pour les premiers contacts ou les exécutants : choisis-les à la main.");
  const leadName = plainName(leadRef, slug);
  const builderName = plainName(builderRef, slug);
  const isOllama = (ref: string) => !!slug && ref.startsWith(`${slug}/`);
  const has = (name: string) => installed.some((i) => i === name || i === `${name}:latest` || i.replace(/:latest$/, "") === name);

  // Only the models the test itself needs are pulled (the embedding model is only reported).
  const pulls: PullItem[] = [];
  for (const [ref, name, role] of [
    [leadRef, leadName, "lead"],
    [builderRef, builderName, "builder"],
  ] as const) {
    if (!ref || !isOllama(ref) || has(name)) continue;
    const existing = pulls.find((p) => p.model === name);
    if (existing) existing.roles.push(role);
    else pulls.push({ model: name, sizeGB: assessed.find((c) => c.name === name.replace(/:latest$/, ""))?.sizeGB, roles: [role], status: "pending" });
  }
  const pullTotalGB = round(pulls.reduce((s, p) => s + (p.sizeGB ?? 0), 0));
  if (pulls.length && hardware.diskFreeGB !== undefined && pullTotalGB > hardware.diskFreeGB - 2) warnings.push(`Espace disque insuffisant pour télécharger ${pullTotalGB} Go (${round(hardware.diskFreeGB)} Go libres).`);
  for (const p of pulls) if (p.sizeGB === undefined) warnings.push(`Taille inconnue pour ${p.model} (hors catalogue).`);

  const measure = opts.skipMeasure ? [] : [...new Set(opts.measure?.length ? opts.measure : [leadRef, builderRef].filter(isOllama).map((r) => plainName(r, slug)))];
  const assessOf = (name: string) => assessed.find((a) => a.name === name.replace(/:latest$/, ""));
  const builderMeasure = measured.find((m) => m.model === builderName);
  const genTps = builderMeasure?.tokensPerSec ?? assessOf(builderName)?.tokensPerSec ?? (isOllama(builderRef) ? 8 : 30);
  const promptTps = builderMeasure?.promptTokensPerSec ?? genTps * 12;
  const perSize = sizes.map((size) => ({ size, minutes: estimateMinutes(size, scenarioIds, rigor, genTps, promptTps) }));
  const fitOf = (name: string) => assessOf(name)?.fit;
  for (const name of new Set([leadName, builderName])) if (fitOf(name) === "too_big") warnings.push(`${name} est trop lourd pour cette machine.`);
  if (sizes.some((s) => s >= 5) && leadName !== builderName && fitOf(leadName) && fitOf(builderName)) {
    const both = (assessOf(leadName)?.needGB ?? 0) + (assessOf(builderName)?.needGB ?? 0);
    if (both > hardware.modelMemoryGB) warnings.push(`Les deux modèles ensemble (${round(both)} Go) dépassent la mémoire utilisable (${round(hardware.modelMemoryGB)} Go) : Ollama les alternera.`);
  }

  return {
    hardware,
    ollama: { available: !!ol.provider && !ol.error, error: ol.error, installed, slug },
    mode,
    picks,
    missing: lib.missing,
    models: { lead: leadRef, builder: builderRef, leadName, builderName },
    pulls,
    pullTotalGB,
    measure,
    teams,
    scenarios,
    rigor,
    quick,
    estimate: { perSize, totalMinutes: perSize.reduce((s, x) => s + x.minutes, 0) + pulls.length * 3, basis: ESTIMATE_BASIS },
    warnings,
  };
}

// ---------------------------------------------------------------- resource sampling

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.irq + c.times.idle;
  }
  return { idle, total };
}

/** Sample memory, model memory (Ollama /api/ps) and CPU every `ms` until stopped. */
export function startSampler(ms: number, onSample?: (s: Sample) => void) {
  const samples: Sample[] = [];
  let prev = cpuTimes();
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const cur = cpuTimes();
      const dt = cur.total - prev.total;
      const cpuPct = dt > 0 ? round(100 * (1 - (cur.idle - prev.idle) / dt)) : 0;
      prev = cur;
      const ol = await deps.ollama().catch(() => null);
      const s: Sample = {
        t: now(),
        memUsedGB: round((os.totalmem() - os.freemem()) / GB, 2),
        modelMemGB: round((ol?.loaded ?? []).reduce((n, m) => n + (m.size || 0), 0) / GB, 2),
        cpuPct,
        load1: round(os.loadavg()[0], 2),
      };
      samples.push(s);
      onSample?.(s);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), ms);
  void tick();
  return {
    samples,
    stop: async (): Promise<UsageSummary> => {
      clearInterval(timer);
      await tick();
      return summarise(samples);
    },
  };
}

export function summarise(samples: Sample[]): UsageSummary {
  const max = (f: (s: Sample) => number) => (samples.length ? Math.max(...samples.map(f)) : 0);
  const avg = (f: (s: Sample) => number) => (samples.length ? round(samples.reduce((n, s) => n + f(s), 0) / samples.length) : 0);
  return {
    samples: samples.length,
    peakMemGB: max((s) => s.memUsedGB),
    avgMemGB: avg((s) => s.memUsedGB),
    peakModelMemGB: max((s) => s.modelMemGB),
    avgCpuPct: avg((s) => s.cpuPct),
    peakCpuPct: max((s) => s.cpuPct),
    peakLoad1: max((s) => s.load1),
  };
}

// ---------------------------------------------------------------- report

const ZERO: SizeTotals = { passed: 0, total: 0, tasks: 0, done: 0, firstTry: 0, attempts: 0, needsHuman: 0, planMs: 0, buildMs: 0, modelCalls: 0, promptTokens: 0, completionTokens: 0, modelErrors: 0, modelMs: 0 };

export function totalsOf(runs: BenchRun[]): SizeTotals {
  const t = { ...ZERO };
  for (const r of runs) {
    const res = r.result;
    if (!res) continue;
    for (const k of Object.keys(ZERO) as (keyof SizeTotals)[]) t[k] += Number((res as Record<string, unknown>)[k] ?? 0) || 0;
  }
  return t;
}

export function rowOf(s: SizeResult): ReportRow {
  const t = s.totals;
  const durationMs = t.planMs + t.buildMs;
  return {
    size: s.size,
    leadModel: s.leadModel,
    builderModel: s.builderModel,
    parallel: s.parallel,
    status: s.status,
    durationMs,
    planMs: t.planMs,
    buildMs: t.buildMs,
    passed: t.passed,
    total: t.total,
    successRate: t.total ? round(t.passed / t.total, 3) : 0,
    tasks: t.tasks,
    firstTry: t.firstTry,
    attempts: t.attempts,
    modelCalls: t.modelCalls,
    promptTokens: t.promptTokens,
    completionTokens: t.completionTokens,
    modelErrors: t.modelErrors,
    tokensPerSec: t.modelMs ? round(t.completionTokens / (t.modelMs / 1000)) : 0,
    throughput: durationMs ? round(t.completionTokens / (durationMs / 1000)) : 0,
    peakMemGB: s.usage.peakMemGB,
    peakModelMemGB: s.usage.peakModelMemGB,
    avgCpuPct: s.usage.avgCpuPct,
    peakCpuPct: s.usage.peakCpuPct,
    peakLoad1: s.usage.peakLoad1,
  };
}

/** The rule behind « taille d'équipe recommandée », shown with every report. */
export const RECOMMENDATION_RULE = [
  "Seules les tailles terminées (statut « done ») sont prises en compte.",
  "Éligibles : taux de vérifications cachées réussies ≥ meilleur taux − 10 points, pic de mémoire des modèles chargés (Ollama) ≤ mémoire utilisable par les modèles, erreurs de modèle ≤ 10 % des appels. (La mémoire système totale est rapportée mais pas utilisée : le système compte son cache comme mémoire occupée.)",
  "Parmi les éligibles : la plus rapide (durée planification + construction) ; une équipe plus petite dont la durée reste à 10 % près est préférée (même résultat pour moins de charge).",
  "Aucune taille éligible : pas de recommandation, la plus petite taille testée reste le choix prudent.",
];

export function recommendTeamSize(rows: ReportRow[], modelMemoryGB: number): Recommendation {
  const done = rows.filter((r) => r.status === "done");
  if (!done.length) return { size: null, reason: "Aucune taille terminée : pas de recommandation.", rule: RECOMMENDATION_RULE };
  const best = Math.max(...done.map((r) => r.successRate));
  const eligible = done.filter((r) => r.successRate >= best - 0.1 && r.peakModelMemGB <= modelMemoryGB && r.modelErrors <= Math.max(0, r.modelCalls * 0.1));
  if (!eligible.length) {
    const smallest = Math.min(...done.map((r) => r.size));
    return { size: null, reason: `Aucune taille ne remplit les critères (réussite, mémoire, erreurs) ; ${smallest} agents reste le choix prudent.`, rule: RECOMMENDATION_RULE };
  }
  const fastest = [...eligible].sort((a, b) => a.durationMs - b.durationMs || a.size - b.size)[0];
  const pick = [...eligible].filter((r) => r.durationMs <= fastest.durationMs * 1.1).sort((a, b) => a.size - b.size)[0];
  const pct = (x: number) => `${Math.round(x * 100)} %`;
  const reason =
    pick === fastest
      ? `${pick.size} agents : la plus rapide parmi les tailles éligibles (${pct(pick.successRate)} de vérifications réussies, ${Math.round(pick.durationMs / 60000)} min).`
      : `${pick.size} agents : à 10 % près de la plus rapide (${fastest.size} agents) pour moins de charge (${pct(pick.successRate)} de vérifications réussies).`;
  return { size: pick.size, reason, rule: RECOMMENDATION_RULE };
}

export type ReportInput = {
  id: string;
  status: LoadTestRunStatus;
  created_at: number;
  ended_at: number;
  hardware: Hardware;
  measures: ModelMeasure[];
  plan: Pick<LoadTestPlan, "picks" | "missing" | "pulls" | "scenarios" | "rigor" | "quick" | "ollama">;
  sizes: SizeResult[];
};

export function buildLoadTestReport(i: ReportInput): LoadTestReport {
  const { os: o, arch, cpu, cores, ramGB, freeRamGB, gpus, diskFreeGB, acceleration, modelMemoryGB } = i.hardware;
  const rows = i.sizes.map(rowOf);
  return {
    id: i.id,
    status: i.status,
    created_at: i.created_at,
    ended_at: i.ended_at,
    machine: { hardware: { os: o, arch, cpu, cores, ramGB: round(ramGB), freeRamGB: round(freeRamGB), gpus, diskFreeGB: diskFreeGB === undefined ? undefined : round(diskFreeGB), acceleration, modelMemoryGB: round(modelMemoryGB) }, models: i.measures },
    library: { picks: i.plan.picks, missing: i.plan.missing, installed: i.plan.ollama.installed },
    pulls: i.plan.pulls,
    scenarios: i.plan.scenarios.map((s) => s.id),
    rigor: i.plan.rigor,
    quick: i.plan.quick,
    rows,
    recommendation: recommendTeamSize(rows, i.hardware.modelMemoryGB),
  };
}

const min = (ms: number) => (ms >= 60000 ? `${round(ms / 60000)} min` : `${Math.round(ms / 1000)} s`);
const v = (x: number | undefined, unit = "") => (x === undefined || x === null ? "—" : `${x}${unit}`);

export function reportMarkdown(r: LoadTestReport): string {
  const h = r.machine.hardware;
  const lines = [
    `# Test sous charge Millikin`,
    "",
    `- Date : ${new Date(r.created_at).toISOString()} · statut : ${r.status}`,
    `- Machine : ${h.cpu} (${h.cores} cœurs), ${h.ramGB} Go de RAM (${h.freeRamGB} Go libres au départ), ${h.gpus.map((g) => g.name).join(", ") || "pas de GPU"} · ${h.acceleration} · ${h.os} ${h.arch}${h.diskFreeGB !== undefined ? ` · ${h.diskFreeGB} Go libres sur le disque` : ""}`,
    `- Scénarios : ${r.scenarios.join(", ")} · rigueur ${r.rigor}${r.quick ? " · rapide" : ""}`,
    "",
    "## Modèles (micro-mesures)",
    "",
    "| Modèle | Génération (tok/s) | Prompt (tok/s) | Chargement | Mémoire (dont GPU) | Erreur |",
    "|---|---:|---:|---:|---:|---|",
    ...r.machine.models.map((m) => `| ${m.model} | ${v(m.tokensPerSec)} | ${v(m.promptTokensPerSec)} | ${v(m.loadSec, " s")} | ${m.memoryGB !== undefined ? `${m.memoryGB} Go (${v(m.vramGB, " Go")})` : "—"} | ${m.error ?? ""} |`),
    "",
    "## Bibliothèque",
    "",
    "| Rôle | Modèle | Installé |",
    "|---|---|---|",
    ...Object.values(r.library.picks).map((p) => `| ${p.role} | ${p.model ?? "—"} | ${p.installed ? "oui" : "non"} |`),
    "",
    r.library.missing.length
      ? `Recommandés non installés : ${r.library.missing.map((m) => `${m.name} (${m.sizeGB} Go, ${m.for.map((f) => `${f.role}/${f.pick}`).join(", ")})`).join(" ; ")}`
      : "Tous les modèles recommandés sont installés.",
    "",
    r.pulls.length ? `Téléchargements : ${r.pulls.map((p) => `${p.model} (${v(p.sizeGB, " Go")}, ${p.status ?? "pending"})`).join(", ")}` : "Aucun téléchargement nécessaire.",
    "",
    "## Comparatif par taille d'équipe",
    "",
    "| Agents | Premiers contacts / exécutants | Statut | Durée (plan + construction) | Vérifications | 1er coup | Passages | Appels | Tokens entrée / sortie | tok/s (modèle) | tok/s (réel) | Pic mémoire | Pic mémoire modèles | CPU moyen / pic | Charge 1 min (pic) |",
    "|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...r.rows.map(
      (x) =>
        `| ${x.size} | ${x.leadModel} / ${x.builderModel} | ${x.status} | ${min(x.durationMs)} (${min(x.planMs)} + ${min(x.buildMs)}) | ${x.passed}/${x.total} | ${x.firstTry}/${x.tasks} | ${x.attempts} | ${x.modelCalls} | ${x.promptTokens} / ${x.completionTokens} | ${x.tokensPerSec} | ${x.throughput} | ${x.peakMemGB} Go | ${x.peakModelMemGB} Go | ${x.avgCpuPct} % / ${x.peakCpuPct} % | ${x.peakLoad1} |`,
    ),
    "",
    "## Conclusion",
    "",
    `**Taille d'équipe recommandée sur cette machine : ${r.recommendation.size ? `${r.recommendation.size} agents` : "non déterminée"}.** ${r.recommendation.reason}`,
    "",
    "Règle :",
    ...r.recommendation.rule.map((x, i) => `${i + 1}. ${x}`),
    "",
  ];
  return lines.join("\n");
}

// ---------------------------------------------------------------- storage

type Row = { id: string; status: LoadTestRunStatus; options: string; plan: string; stages: string; machine: string; sizes: string; report: string; error: string; created_at: number; ended_at: number | null };
const J = <T>(s: string, fallback: T): T => {
  try {
    return (JSON.parse(s) as T) ?? fallback;
  } catch {
    return fallback;
  }
};
function saveRow(id: string, patch: Partial<Record<keyof Row, unknown>>) {
  const cols = Object.keys(patch);
  const vals = cols.map((k) => {
    const x = patch[k as keyof Row];
    return typeof x === "string" || typeof x === "number" || x === null ? x : JSON.stringify(x ?? null);
  });
  db().prepare(`UPDATE loadtest_runs SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`).run(...(vals as (string | number | null)[]), id);
}

export function listLoadTestReports(): LoadTestSummary[] {
  const rows = db().prepare("SELECT id, status, plan, report, created_at, ended_at FROM loadtest_runs ORDER BY created_at DESC LIMIT 100").all() as Row[];
  return rows.map((r) => {
    const plan = J<LoadTestPlan | null>(r.plan, null);
    const report = J<LoadTestReport | null>(r.report, null);
    return {
      id: r.id,
      status: r.status,
      created_at: r.created_at,
      ended_at: r.ended_at,
      sizes: plan?.teams.map((t) => t.size) ?? [],
      models: plan ? `${plan.models.leadName} / ${plan.models.builderName}` : "",
      recommended: report?.recommendation.size ?? null,
    };
  });
}

export function loadTestReport(id: string): LoadTestReport | null;
export function loadTestReport(id: string, format: "json" | "markdown"): string | null;
export function loadTestReport(id: string, format?: "json" | "markdown") {
  const r = db().prepare("SELECT report FROM loadtest_runs WHERE id = ?").get(id) as { report: string } | undefined;
  const report = r ? J<LoadTestReport | null>(r.report, null) : null;
  if (!report) return null;
  if (format === "json") return JSON.stringify(report, null, 2);
  if (format === "markdown") return reportMarkdown(report);
  return report;
}

/** Remove a stored load test with its bench runs, hidden projects and folders. */
export async function deleteLoadTestReport(id: string) {
  if (g.__millikinLoadTest?.id === id && g.__millikinLoadTest.status === "running") throw new Error("Ce test sous charge est en cours : arrête-le d'abord");
  const r = db().prepare("SELECT sizes FROM loadtest_runs WHERE id = ?").get(id) as { sizes: string } | undefined;
  for (const s of J<SizeResult[]>(r?.sizes ?? "[]", [])) if (s.batch) await deleteBenchBatch(s.batch);
  db().prepare("DELETE FROM loadtest_runs WHERE id = ?").run(id);
}

// ---------------------------------------------------------------- run

type LiveState = {
  id: string;
  status: LoadTestRunStatus;
  stages: Stage[];
  plan: LoadTestPlan;
  measures: ModelMeasure[];
  sizes: SizeResult[];
  currentSize?: number;
  lastSample?: Sample;
  error?: string;
  stop: boolean;
  controller: AbortController;
};
const g = globalThis as unknown as { __millikinLoadTest?: LiveState };

export const loadTestBusy = () => g.__millikinLoadTest?.status === "running";

/** The running load test, or the last one of this process, with its stages and partial results. */
export function loadTestStatus() {
  const s = g.__millikinLoadTest;
  if (!s) return { busy: false, current: null };
  const { controller: _c, stop: _s, ...rest } = s;
  void _c;
  void _s;
  return { busy: s.status === "running", current: { ...rest, rows: s.sizes.map(rowOf) } };
}

/** Clean stop: aborts a pull or a measure, stops the bench run; the report is written with what was measured. */
export function stopLoadTest() {
  const s = g.__millikinLoadTest;
  if (!s || s.status !== "running") return false;
  s.stop = true;
  s.controller.abort();
  deps.stopBench();
  return true;
}

/** Thrown by startLoadTest when models must be downloaded first and confirmPulls is not set. */
export class PullConfirmationRequired extends Error {
  code = "PULL_CONFIRMATION_REQUIRED";
}

/**
 * Plan, then run the load test in the background (see the contract at the top of the file).
 * With `dryRun`, only the plan is returned and nothing is started.
 */
export async function startLoadTest(opts: LoadTestOptions = {}): Promise<{ id: string; plan: LoadTestPlan; finished: Promise<LoadTestReport | null> }> {
  if (loadTestBusy()) throw new Error("Un test sous charge est déjà en cours");
  const plan = await planLoadTest(opts);
  if (opts.dryRun) return { id: "", plan, finished: Promise.resolve(null) };
  if (loadTestBusy()) throw new Error("Un test sous charge est déjà en cours");
  if (benchBusy()) throw new Error("Un banc d'essai est déjà en cours");
  if (!plan.models.lead || !plan.models.builder) throw new Error("Aucun modèle à tester : choisis les modèles des premiers contacts et des exécutants");
  if (plan.pulls.length && !plan.ollama.available) throw new Error(`Ollama est injoignable : impossible de télécharger ${plan.pulls.map((p) => p.model).join(", ")}`);
  if (plan.pulls.length && !opts.confirmPulls)
    throw new PullConfirmationRequired(
      `Modèles à télécharger avant le test : ${plan.pulls.map((p) => `${p.model} (${p.sizeGB ?? "?"} Go)`).join(", ")}. Confirme le téléchargement (confirmPulls) ou choisis des modèles installés.`,
    );
  // Create the hidden teams now: a missing profile fails before anything long starts.
  for (const t of plan.teams) ensureBenchTeam(t.size);

  const id = newId();
  const { onProgress, ...stored } = opts;
  const state: LiveState = {
    id,
    status: "running",
    stages: STAGES.map((s) => ({ id: s, status: "pending", progress: 0, message: "" })),
    plan,
    measures: [],
    sizes: [],
    stop: false,
    controller: new AbortController(),
  };
  g.__millikinLoadTest = state;
  db()
    .prepare("INSERT INTO loadtest_runs (id, status, options, plan, stages, created_at) VALUES (?, 'running', ?, ?, ?, ?)")
    .run(id, JSON.stringify(stored), JSON.stringify(plan), JSON.stringify(state.stages), now());
  const created_at = now();

  const emit = (ev: LoadTestEvent) => {
    try {
      onProgress?.(ev);
    } catch {}
  };
  const stage = (sid: StageId, patch: Partial<Stage>) => {
    const st = state.stages.find((x) => x.id === sid)!;
    if (patch.status === "running" && !st.started_at) patch.started_at = now();
    if (patch.status && patch.status !== "running" && patch.status !== "pending") patch.ended_at = now();
    Object.assign(st, patch);
    saveRow(id, { stages: state.stages });
    emit({ type: "stage", stage: { ...st } });
  };
  const log = (message: string) => emit({ type: "log", message });

  const finished = (async (): Promise<LoadTestReport | null> => {
    let hardware = plan.hardware;
    try {
      // a. Machine map + micro-measures.
      stage("machine", { status: "running", message: "Détection du matériel" });
      hardware = await deps.hardware();
      const provider = (await deps.ollama()).provider;
      for (const [i, model] of plan.measure.entries()) {
        if (state.stop) break;
        if (!plan.ollama.installed.some((n) => n === model || n.replace(/:latest$/, "") === model)) continue;
        stage("machine", { message: `Mesure de ${model}`, progress: i / Math.max(1, plan.measure.length) });
        state.measures.push(await measureSafe(provider, model, state.controller.signal));
      }
      saveRow(id, { machine: { hardware, models: state.measures } });
      stage("machine", { status: state.stop ? "stopped" : "done", progress: 1, message: `${state.measures.length} modèle(s) mesuré(s)` });

      // b. Library check.
      if (!state.stop) {
        const missing = plan.missing.map((m) => m.name);
        stage("library", {
          status: "done",
          progress: 1,
          message: `${Object.values(plan.picks).filter((p) => p.installed).length}/${Object.values(plan.picks).filter((p) => p.model).length} modèles recommandés installés${missing.length ? ` · manquants : ${missing.join(", ")}` : ""}`,
        });
      }

      // c. Pulls (confirmed above).
      if (!state.stop) {
        if (!plan.pulls.length) stage("pulls", { status: "skipped", progress: 1, message: "Aucun téléchargement nécessaire" });
        else {
          stage("pulls", { status: "running", message: "" });
          for (const [i, p] of plan.pulls.entries()) {
            if (state.stop) break;
            p.status = "pulling";
            try {
              await deps.pull(provider!, p.model, (pct, status) => stage("pulls", { progress: (i + (pct ?? 0) / 100) / plan.pulls.length, message: `${p.model} : ${status}${pct !== undefined ? ` ${pct} %` : ""}` }), state.controller.signal);
              p.status = "done";
              if (!opts.skipMeasure && !state.stop) state.measures.push(await measureSafe(provider, p.model, state.controller.signal));
            } catch (e) {
              p.status = "error";
              p.error = e instanceof Error ? e.message : String(e);
              if (!state.stop) throw new Error(`Téléchargement de ${p.model} impossible : ${p.error}`);
            }
          }
          saveRow(id, { plan, machine: { hardware, models: state.measures } });
          stage("pulls", { status: state.stop ? "stopped" : "done", progress: 1, message: `${plan.pulls.filter((p) => p.status === "done").length} modèle(s) téléchargé(s)` });
        }
      }

      // d. Reference project, one bench batch per team size.
      if (!state.stop) {
        stage("project", { status: "running", message: "" });
        const scenarios = plan.scenarios.map((s) => s.id);
        const PHASE_PART: Record<string, number> = { planning: 0.15, build: 0.5, checks: 0.9 };
        for (const [i, team] of plan.teams.entries()) {
          if (state.stop) break;
          state.currentSize = team.size;
          const started_at = now();
          const sampler = startSampler(opts.sampleMs ?? 3000, (sample) => {
            state.lastSample = sample;
            emit({ type: "sample", sample });
          });
          const config: BenchConfig = {
            label: `Test sous charge · ${team.size} agents`,
            leadModel: plan.models.lead,
            builderModel: plan.models.builder,
            rigor: plan.rigor,
            teamSize: team.size,
            parallel: team.parallel,
          };
          const done = new Set<string>();
          stage("project", { message: `${team.size} agents : démarrage`, progress: i / plan.teams.length });
          const out = await deps
            .runSize(scenarios, config, (runId, patch) => {
              if (patch.status && patch.status !== "running") done.add(runId);
              const part = (done.size + (patch.phase ? (PHASE_PART[patch.phase] ?? 0) : 0)) / scenarios.length;
              if (patch.phase !== undefined || patch.status) stage("project", { progress: (i + Math.min(1, part)) / plan.teams.length, message: `${team.size} agents : ${patch.phase || patch.status}` });
            })
            .catch(async (e) => {
              await sampler.stop();
              throw e;
            });
          const usage = await sampler.stop();
          const status: SizeResult["status"] = out.runs.some((r) => r.status === "error") ? "error" : state.stop || out.runs.some((r) => r.status === "stopped") ? "stopped" : "done";
          state.sizes.push({
            size: team.size,
            batch: out.batch,
            parallel: team.parallel,
            leadModel: plan.models.leadName,
            builderModel: plan.models.builderName,
            status,
            runs: out.runs.map((r) => ({ scenario: r.scenario, status: r.status, error: r.error })),
            totals: totalsOf(out.runs),
            usage,
            started_at,
            ended_at: now(),
          });
          saveRow(id, { sizes: state.sizes });
          log(`${team.size} agents : ${status}`);
        }
        state.currentSize = undefined;
        stage("project", { status: state.stop ? "stopped" : "done", progress: 1, message: `${state.sizes.length} taille(s) d'équipe mesurée(s)` });
      }
      state.status = state.stop ? "stopped" : "done";
    } catch (e) {
      state.status = state.stop ? "stopped" : "error";
      state.error = e instanceof Error ? e.message : String(e);
      const running = state.stages.find((s) => s.status === "running");
      if (running) stage(running.id, { status: state.stop ? "stopped" : "error", message: state.error });
      log(`Erreur : ${state.error}`);
    }

    // f. Report, always written (partial when stopped or failed).
    stage("report", { status: "running", message: "Rédaction du rapport" });
    for (const s of state.stages) if (s.status === "pending") s.status = "skipped";
    const report = buildLoadTestReport({ id, status: state.status, created_at, ended_at: now(), hardware, measures: state.measures, plan, sizes: state.sizes });
    saveRow(id, { status: state.status, report, error: state.error ?? "", ended_at: now(), machine: { hardware, models: state.measures } });
    stage("report", {
      status: "done",
      progress: 1,
      message: report.recommendation.size ? `Taille recommandée : ${report.recommendation.size} agents` : report.recommendation.reason,
    });
    emit({ type: "done", id, status: state.status });
    return report;
  })();
  return { id, plan, finished };
}

async function measureSafe(p: Provider | undefined, model: string, signal: AbortSignal): Promise<ModelMeasure> {
  if (!p) return { model, loadSec: 0, error: "Aucun hôte Ollama configuré" };
  try {
    return await deps.measure(p, model, signal);
  } catch (e) {
    return { model, loadSec: 0, error: e instanceof Error ? e.message : String(e) };
  }
}
