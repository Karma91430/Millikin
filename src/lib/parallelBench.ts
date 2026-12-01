// Parallelism sweep (load test): the same scenario of N independent sub-tasks run with 1, 2, 4… agents at
// once, on a chosen provider and model, to find the concurrency that pays on this provider. No dependency on
// Next: the API route and the command line (`millikin loadtest parallel …`) call these functions directly.
//
// Contract
// - planParallelSweep(opts) → SweepPlan: model, provider and its limit, levels kept and dropped (with why).
// - startParallelSweep(opts) → { id, plan, finished }: runs the levels one after the other in the background;
//     `finished` resolves with the stored report. Throws when a bench, a load test or a sweep is running.
//     `onProgress(ev)` receives level changes, log lines and resource samples.
// - parallelSweepStatus(), stopParallelSweep(), listParallelSweeps(), parallelSweepReport(id[, "json"|"markdown"]),
//   deleteParallelSweep(id).
// - sweepRows(levels), recommendConcurrency(rows), sweepMarkdown(report), planLevels(…): pure, for tests and the CLI.
// Modes: "direct" — Millikin fans the N sub-tasks out itself (same fan-out as delegate_parallel, deterministic);
//        "lead" — the lead receives the N sub-tasks and must launch them with delegate_parallel (tests the lead).
import fs from "node:fs/promises";
import path from "node:path";
import { benchBusy, ensureBenchTeam, runCheck } from "./bench";
import { parallelScenario } from "./benchScenarios";
import { fanOut, FileClaims, providerLimit, setLimitOverride, type ResolvedLimit } from "./concurrency";
import { dataDir, db, get, list, newId, now, remove, upsert, type Agent, type Project, type Provider } from "./db";
import { resolveModel, withModelOverride } from "./gateway";
import { loadTestBusy, startSampler, summarise, type Sample, type UsageSummary } from "./loadtest";
import { runAgent, slugify, teamRuntime } from "./orchestrator";
import { modelFor, percentile, recordMeasured, SOURCE_LABEL } from "./parallel";
import { startRun, stopRun, type Run } from "./runs";
import { peakOverlap } from "./trace";

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

export type SweepPreset = "quick" | "standard" | "dgx";
/** quick: Ollama on a laptop · standard: a good GPU · dgx: a vLLM server on DGX nodes (raise the provider limit first). */
export const SWEEP_PRESETS: Record<SweepPreset, { n: number; levels: number[] }> = {
  quick: { n: 4, levels: [1, 2] },
  standard: { n: 16, levels: [1, 2, 4, 8, 16] },
  dgx: { n: 32, levels: [1, 2, 4, 8, 16, 32, 64] },
};

export type SweepOptions = {
  preset?: SweepPreset;
  /** Number of independent sub-tasks (default: the preset's). */
  n?: number;
  /** Concurrency levels (maxConcurrentAgents); 1 is always added (the sequential reference). */
  levels?: number[];
  /** Model ref "slug/model" (default: the provider's model, else the default model). */
  model?: string;
  /** Provider slug or id (used when no model is given). */
  provider?: string;
  mode?: "direct" | "lead";
  /** Model steps per sub-agent (default 10). */
  maxSteps?: number;
  sampleMs?: number;
  /** Store the recommended concurrency as the provider's measured limit for this model (default true). */
  record?: boolean;
  dryRun?: boolean;
  onProgress?: (ev: SweepEvent) => void;
};

export type SweepEvent = { type: "level"; c: number; status: string; message?: string } | { type: "log"; message: string } | { type: "sample"; sample: Sample } | { type: "done"; id: string; status: SweepStatus };
export type SweepStatus = "running" | "done" | "error" | "stopped";

export type SweepPlan = {
  n: number;
  levels: number[];
  skipped: { level: number; reason: string }[];
  model: string;
  modelName: string;
  provider: { id: string; name: string; slug: string; type: string };
  providerLimit: ResolvedLimit;
  mode: "direct" | "lead";
  preset?: SweepPreset;
  maxSteps: number;
  warnings: string[];
};

export type LevelResult = {
  c: number;
  status: "done" | "error" | "stopped";
  durationMs: number;
  modelCalls: number;
  promptTokens: number;
  completionTokens: number;
  modelErrors: number;
  timeouts: number;
  /** Sub-agents that ended in error (direct mode). */
  failedAgents: number;
  latencyP50: number;
  latencyP95: number;
  /** Highest number of model calls in flight at the same time (from the usage log timings). */
  peakCalls: number;
  /** Writes refused because another parallel task had claimed the file. */
  conflicts: number;
  passed: number;
  total: number;
  usage: UsageSummary;
  error?: string;
  projectId?: string;
};

export type SweepRow = LevelResult & { speedup: number; efficiency: number; throughput: number; errorRate: number; successRate: number };
export type SweepRecommendation = { concurrency: number | null; reason: string; rule: string[] };
export type SweepReport = { id: string; status: SweepStatus; created_at: number; ended_at: number; plan: SweepPlan; rows: SweepRow[]; recommendation: SweepRecommendation; recorded: boolean };
export type SweepSummary = { id: string; status: SweepStatus; created_at: number; ended_at: number | null; n: number; levels: number[]; model: string; provider: string; recommended: number | null };

// ---------------------------------------------------------------- pure parts

/** Levels kept (1 first) and dropped: beyond N sub-tasks, or beyond the provider's limit. */
export function planLevels(levels: number[], n: number, limit: number) {
  const wanted = [...new Set([1, ...levels.map((x) => Math.floor(x)).filter((x) => x > 0)])].sort((a, b) => a - b);
  const kept: number[] = [];
  const skipped: { level: number; reason: string }[] = [];
  for (const c of wanted) {
    if (c > n) skipped.push({ level: c, reason: `au plus ${n} sous-tâches (N) : augmente N pour tester ${c}` });
    else if (c > limit) skipped.push({ level: c, reason: `au-delà de la limite du fournisseur (${limit}) : lance la sonde ou relève la limite` });
    else kept.push(c);
  }
  return { kept, skipped };
}

export function sweepRows(levels: LevelResult[]): SweepRow[] {
  const base = levels.find((l) => l.c === 1 && l.status === "done");
  return levels.map((l) => {
    const speedup = base && l.durationMs ? round(base.durationMs / l.durationMs) : 0;
    return {
      ...l,
      speedup,
      efficiency: round(speedup / l.c),
      throughput: l.durationMs ? round(l.completionTokens / (l.durationMs / 1000), 1) : 0,
      errorRate: round((l.modelErrors + l.failedAgents) / Math.max(1, l.modelCalls), 3),
      successRate: l.total ? round(l.passed / l.total, 3) : 0,
    };
  });
}

export const SWEEP_RULE = [
  "Référence : le palier 1 (un agent à la fois), qui doit être terminé ; speedup = durée du palier 1 / durée du palier, efficacité = speedup / concurrence.",
  "Éligibles : paliers terminés dont l'efficacité ≥ 60 %, le taux d'erreurs (erreurs de modèle + sous-agents en échec, par appel) ne dépasse pas celui du palier 1 de plus de 5 points, et le taux de vérifications cachées réussies reste à 10 points près de celui du palier 1.",
  "Concurrence optimale : le plus grand palier éligible ; aucun palier au-delà de 1 éligible → 1 (le parallélisme ne paie pas sur ce fournisseur).",
];

export function recommendConcurrency(rows: SweepRow[]): SweepRecommendation {
  const base = rows.find((r) => r.c === 1 && r.status === "done");
  if (!base) return { concurrency: null, reason: "Le palier 1 (référence séquentielle) n'est pas terminé : pas de recommandation.", rule: SWEEP_RULE };
  const eligible = rows.filter((r) => r.status === "done" && r.efficiency >= 0.6 && r.errorRate <= base.errorRate + 0.05 && r.successRate >= base.successRate - 0.1);
  const pick = eligible.sort((a, b) => b.c - a.c)[0] ?? base;
  const reason =
    pick.c === 1
      ? "1 : aucun palier parallèle ne garde 60 % d'efficacité sans hausse d'erreurs ou baisse de réussite."
      : `${pick.c} agents simultanés : speedup ×${pick.speedup} (efficacité ${Math.round(pick.efficiency * 100)} %), ${pick.peakCalls} appels modèle simultanés au pic, ${pick.passed}/${pick.total} vérifications.`;
  return { concurrency: pick.c, reason, rule: SWEEP_RULE };
}

const fmtMs = (ms: number) => (ms >= 60000 ? `${round(ms / 60000, 1)} min` : `${round(ms / 1000, 1)} s`);

export function sweepMarkdown(r: SweepReport): string {
  const p = r.plan;
  return [
    "# Balayage de parallélisme Millikin",
    "",
    `- Date : ${new Date(r.created_at).toISOString()} · statut : ${r.status}`,
    `- Fournisseur : ${p.provider.name} (${p.provider.type}) · modèle : ${p.modelName} · limite du fournisseur : ${p.providerLimit.value} (${SOURCE_LABEL[p.providerLimit.source]})`,
    `- Scénario : ${p.n} sous-tâches indépendantes · mode ${p.mode === "direct" ? "éventail lancé par Millikin" : "éventail lancé par le lead (delegate_parallel)"} · paliers ${p.levels.join(", ")}`,
    ...p.skipped.map((s) => `- Palier ${s.level} ignoré : ${s.reason}`),
    "",
    "| Concurrence | Statut | Durée | Speedup | Efficacité | tok/s agrégés | Latence p50 / p95 | Appels simultanés (pic) | Appels | Erreurs / timeouts | Sous-agents en échec | Conflits de fichiers | Vérifications | Pic mémoire (modèles) | CPU moyen / pic |",
    "|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...r.rows.map(
      (x) =>
        `| ${x.c} | ${x.status} | ${fmtMs(x.durationMs)} | ×${x.speedup} | ${Math.round(x.efficiency * 100)} % | ${x.throughput} | ${fmtMs(x.latencyP50)} / ${fmtMs(x.latencyP95)} | ${x.peakCalls} | ${x.modelCalls} | ${x.modelErrors} / ${x.timeouts} | ${x.failedAgents} | ${x.conflicts} | ${x.passed}/${x.total} | ${x.usage.peakMemGB} Go (${x.usage.peakModelMemGB} Go) | ${x.usage.avgCpuPct} % / ${x.usage.peakCpuPct} % |`,
    ),
    "",
    "## Speedup",
    "",
    "```",
    ...r.rows.map((x) => `${String(x.c).padStart(3)} │${"█".repeat(Math.max(0, Math.round(x.speedup * 4)))} ×${x.speedup}`),
    "```",
    "",
    "## Conclusion",
    "",
    `**Concurrence optimale sur ce fournisseur : ${r.recommendation.concurrency ?? "non déterminée"}.** ${r.recommendation.reason}${r.recorded ? " Mémorisée comme limite « mesurée » de ce fournisseur pour ce modèle." : ""}`,
    "",
    "Règle :",
    ...r.recommendation.rule.map((x, i) => `${i + 1}. ${x}`),
    "",
  ].join("\n");
}

// ---------------------------------------------------------------- plan

function providerOf(ref?: string) {
  if (!ref) return undefined;
  return list<Provider>("providers").find((p) => p.slug === ref || p.id === ref);
}

export function planParallelSweep(opts: SweepOptions = {}): SweepPlan {
  const preset = opts.preset ?? (opts.n || opts.levels ? undefined : "quick");
  const base = SWEEP_PRESETS[preset ?? "standard"];
  const n = Math.max(1, Math.min(256, Math.floor(opts.n ?? base.n)));
  const warnings: string[] = [];
  const chosen = providerOf(opts.provider);
  if (opts.provider && !chosen) throw new Error(`Fournisseur inconnu : ${opts.provider}`);
  const ref = opts.model || (chosen ? `${chosen.slug}/${modelFor(chosen)}` : undefined);
  const res = resolveModel(ref);
  if (chosen && res.provider.id !== chosen.id) warnings.push(`Le modèle ${res.ref} n'est pas servi par ${chosen.name}.`);
  if (!res.model) throw new Error("Aucun modèle : choisis-en un (option model)");
  // A previous sweep's result does not cap the next one (it would never test beyond it).
  const limit = providerLimit(res.provider, res.model, ["measured"]);
  const { kept, skipped } = planLevels(opts.levels?.length ? opts.levels : base.levels, n, limit.value);
  if (limit.source === "default") warnings.push(`La limite de ${res.provider.name} est la valeur par défaut (${limit.value}) : lance la sonde ou le calcul automatique pour la régler d'après le serveur.`);
  if (res.provider.type === "ollama" && kept.some((c) => c > 2)) warnings.push("Ollama ne sert en parallèle que OLLAMA_NUM_PARALLEL requêtes par modèle : au-delà, elles attendent.");
  return {
    n,
    levels: kept,
    skipped,
    model: res.ref,
    modelName: res.model,
    provider: { id: res.provider.id, name: res.provider.name, slug: res.provider.slug, type: res.provider.type },
    providerLimit: limit,
    mode: opts.mode === "lead" ? "lead" : "direct",
    preset,
    maxSteps: Math.max(2, Math.min(40, opts.maxSteps ?? 10)),
    warnings,
  };
}

// ---------------------------------------------------------------- storage

type Row = { id: string; status: SweepStatus; options: string; plan: string; report: string; error: string; created_at: number; ended_at: number | null };
const J = <T>(s: string, fallback: T): T => {
  try {
    return (JSON.parse(s) as T) ?? fallback;
  } catch {
    return fallback;
  }
};
const saveRow = (id: string, patch: Partial<Record<keyof Row, unknown>>) => {
  const cols = Object.keys(patch);
  const vals = cols.map((k) => {
    const x = patch[k as keyof Row];
    return typeof x === "string" || typeof x === "number" || x === null ? x : JSON.stringify(x ?? null);
  });
  db().prepare(`UPDATE parallel_runs SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`).run(...(vals as (string | number | null)[]), id);
};

export function listParallelSweeps(): SweepSummary[] {
  const rows = db().prepare("SELECT id, status, plan, report, created_at, ended_at FROM parallel_runs ORDER BY created_at DESC LIMIT 100").all() as Row[];
  return rows.map((r) => {
    const plan = J<SweepPlan | null>(r.plan, null);
    const report = J<SweepReport | null>(r.report, null);
    return { id: r.id, status: r.status, created_at: r.created_at, ended_at: r.ended_at, n: plan?.n ?? 0, levels: plan?.levels ?? [], model: plan?.modelName ?? "", provider: plan?.provider.name ?? "", recommended: report?.recommendation.concurrency ?? null };
  });
}

export function parallelSweepReport(id: string): SweepReport | null;
export function parallelSweepReport(id: string, format: "json" | "markdown"): string | null;
export function parallelSweepReport(id: string, format?: "json" | "markdown") {
  const r = db().prepare("SELECT report FROM parallel_runs WHERE id = ?").get(id) as { report: string } | undefined;
  const report = r ? J<SweepReport | null>(r.report, null) : null;
  if (!report) return null;
  if (format === "json") return JSON.stringify(report, null, 2);
  if (format === "markdown") return sweepMarkdown(report);
  return report;
}

/** Remove a stored sweep with its hidden projects and folders. */
export async function deleteParallelSweep(id: string) {
  if (g.__millikinSweep?.id === id && g.__millikinSweep.status === "running") throw new Error("Ce balayage est en cours : arrête-le d'abord");
  for (const p of list<Project>("projects").filter((x) => x.bench === `parallel:${id}`)) remove("projects", p.id);
  await fs.rm(path.join(dataDir(), "bench", "parallel", id), { recursive: true, force: true });
  db().prepare("DELETE FROM parallel_runs WHERE id = ?").run(id);
}

// ---------------------------------------------------------------- run

type Live = { id: string; status: SweepStatus; plan: SweepPlan; levels: LevelResult[]; current?: number; run?: Run; lastSample?: Sample; error?: string; stop: boolean };
const g = globalThis as unknown as { __millikinSweep?: Live };

export const parallelSweepBusy = () => g.__millikinSweep?.status === "running";

export function parallelSweepStatus() {
  const s = g.__millikinSweep;
  if (!s) return { busy: false, current: null };
  const { run: _r, stop: _s, ...rest } = s;
  void _r;
  void _s;
  return { busy: s.status === "running", current: { ...rest, rows: sweepRows(s.levels) } };
}

export function stopParallelSweep() {
  const s = g.__millikinSweep;
  if (!s || s.status !== "running") return false;
  s.stop = true;
  if (s.run) stopRun(s.run.id);
  return true;
}

const BOARD_WRITE = ["board_add_card", "board_update_card"];

/** One level: a hidden project with the parallel mode forced to `c` agents, the N sub-tasks, the hidden checks. */
async function runLevel(id: string, plan: SweepPlan, c: number, state: Live, sampleMs: number, emitEv: (ev: SweepEvent) => void): Promise<LevelResult> {
  const scenario = parallelScenario(plan.n);
  const { leadIds, builderIds } = ensureBenchTeam(3);
  const lead = get<Agent>("agents", leadIds[0])!;
  const builder = get<Agent>("agents", builderIds[0])!;
  const base = path.join(dataDir(), "bench", "parallel", id, `c${c}`);
  await fs.rm(base, { recursive: true, force: true });
  await fs.mkdir(path.join(base, "tests"), { recursive: true });
  // Real path: the file tools compare resolved paths (a data folder behind a symlink, like macOS's /var, would refuse every write).
  const dir = await fs.realpath(base);
  const project = upsert<Project>("projects", {
    name: `Banc parallélisme · ${c} agent(s)`,
    description: scenario.brief,
    path: dir,
    team: { agent_ids: [lead.id, builder.id], entry_ids: [lead.id], links: [{ from: lead.id, to: builder.id }], clarify: false, concert: false, layout: {} },
    modules: [],
    rigor: "prototype",
    bench: `parallel:${id}`,
    parallel: { mode: "on", max_agents: c },
  });
  const team = teamRuntime(project.team);
  const claims = new FileClaims();
  let failedAgents = 0;
  const sampler = startSampler(sampleMs, (sample) => {
    state.lastSample = sample;
    emitEv({ type: "sample", sample });
  });
  const t0 = now();
  const run = startRun(
    { id: newId(), conversationId: `parallel:${id}:${c}`, targetType: "project", targetId: project.id, title: `Balayage parallélisme : ${c} agent(s) · ${plan.n} sous-tâches`, userMessage: scenario.brief },
    (emit, signal) =>
      withModelOverride({ byAgent: { [lead.id]: plan.model, [builder.id]: plan.model }, fallback: plan.model }, async () => {
        const ctx = { workspace: dir, projectId: project.id, team: [lead, builder] };
        if (plan.mode === "direct") {
          const out = await fanOut(
            scenario.subtasks.map((s) => ({ agent: slugify(builder.name), mission: s.mission, files: [s.file, s.test] })),
            { claims, parentOwner: "", signal, runOne: (t, owner) => runAgent({ agent: builder, input: t.mission, team, phase: "execution", depth: 1, emit, signal, ctx, claims, claimOwner: owner, maxSteps: plan.maxSteps, excludeTools: BOARD_WRITE }) },
          );
          failedAgents = out.results.filter((r) => !r.ok).length;
        } else {
          const list = scenario.subtasks.map((s, i) => `${i + 1}. agent ${slugify(builder.name)} · fichiers ${s.file}, ${s.test}\n${s.mission}`).join("\n\n");
          await runAgent({
            agent: lead,
            input: `${scenario.brief}\n\nLance ces ${plan.n} sous-tâches TOUTES ENSEMBLE en un seul appel delegate_parallel (mission recopiée telle quelle, fichiers indiqués), puis fais un compte rendu court.\n\n${list}`,
            team,
            phase: "execution",
            emit,
            signal,
            ctx,
            claims,
            maxSteps: 4,
            excludeTools: BOARD_WRITE,
          });
        }
        emit({ type: "done", messageId: "" });
      }),
  );
  state.run = run;
  await run.finished;
  const durationMs = now() - t0;
  const usage = await sampler.stop();
  const logs = db().prepare("SELECT ts, latency_ms, status, error, prompt_tokens, completion_tokens FROM usage_logs WHERE project_id = ?").all(project.id) as {
    ts: number;
    latency_ms: number;
    status: string;
    error: string | null;
    prompt_tokens: number;
    completion_tokens: number;
  }[];
  const ok = logs.filter((l) => l.status === "ok");
  const checks = [];
  for (const ch of scenario.checks) checks.push(await runCheck(ch, dir));
  return {
    c,
    status: state.stop || run.status === "stopped" ? "stopped" : run.status === "error" ? "error" : "done",
    durationMs,
    modelCalls: logs.length,
    promptTokens: logs.reduce((n, l) => n + l.prompt_tokens, 0),
    completionTokens: logs.reduce((n, l) => n + l.completion_tokens, 0),
    modelErrors: logs.length - ok.length,
    timeouts: logs.filter((l) => l.status !== "ok" && /timeout|timed out|aborted|ETIMEDOUT/i.test(l.error ?? "")).length,
    failedAgents,
    latencyP50: percentile(ok.map((l) => l.latency_ms), 50),
    latencyP95: percentile(ok.map((l) => l.latency_ms), 95),
    peakCalls: peakOverlap(logs.map((l) => [l.ts - l.latency_ms, l.ts])),
    conflicts: claims.conflicts.length,
    passed: checks.filter((x) => x.ok).length,
    total: checks.length,
    usage,
    error: run.trace.error,
    projectId: project.id,
  };
}

/** Plan, then run the sweep in the background (see the contract at the top of the file). */
export async function startParallelSweep(opts: SweepOptions = {}): Promise<{ id: string; plan: SweepPlan; finished: Promise<SweepReport | null> }> {
  const plan = planParallelSweep(opts);
  if (opts.dryRun) return { id: "", plan, finished: Promise.resolve(null) };
  if (parallelSweepBusy()) throw new Error("Un balayage de parallélisme est déjà en cours");
  if (loadTestBusy()) throw new Error("Un test sous charge est déjà en cours");
  if (benchBusy()) throw new Error("Un banc d'essai est déjà en cours");
  ensureBenchTeam(3);
  const id = newId();
  const created_at = now();
  const { onProgress, ...stored } = opts;
  const state: Live = { id, status: "running", plan, levels: [], stop: false };
  g.__millikinSweep = state;
  db().prepare("INSERT INTO parallel_runs (id, status, options, plan, created_at) VALUES (?, 'running', ?, ?, ?)").run(id, JSON.stringify(stored), JSON.stringify(plan), created_at);
  const emit = (ev: SweepEvent) => {
    try {
      onProgress?.(ev);
    } catch {}
  };
  const finished = (async (): Promise<SweepReport> => {
    setLimitOverride(plan.provider.id, plan.providerLimit.value);
    try {
      for (const c of plan.levels) {
        if (state.stop) break;
        state.current = c;
        emit({ type: "level", c, status: "running" });
        const lvl = await runLevel(id, plan, c, state, opts.sampleMs ?? 3000, emit).catch(
          (e): LevelResult => ({ c, status: "error", durationMs: 0, modelCalls: 0, promptTokens: 0, completionTokens: 0, modelErrors: 0, timeouts: 0, failedAgents: 0, latencyP50: 0, latencyP95: 0, peakCalls: 0, conflicts: 0, passed: 0, total: 0, usage: summarise([]), error: e instanceof Error ? e.message : String(e) }),
        );
        state.levels.push(lvl);
        saveRow(id, { report: { plan, rows: sweepRows(state.levels) } });
        emit({ type: "level", c, status: lvl.status, message: `${Math.round(lvl.durationMs / 1000)} s, ${lvl.passed}/${lvl.total} vérifications, pic ${lvl.peakCalls} appels simultanés` });
      }
      state.status = state.stop ? "stopped" : "done";
    } catch (e) {
      state.status = state.stop ? "stopped" : "error";
      state.error = e instanceof Error ? e.message : String(e);
      emit({ type: "log", message: `Erreur : ${state.error}` });
    }
    setLimitOverride(plan.provider.id);
    state.current = undefined;
    const rows = sweepRows(state.levels);
    const recommendation = recommendConcurrency(rows);
    const recorded = state.status === "done" && opts.record !== false && recommendation.concurrency !== null;
    if (recorded) {
      const row = rows.find((r) => r.c === recommendation.concurrency)!;
      recordMeasured(plan.provider.id, plan.modelName, recommendation.concurrency!, `${recommendation.concurrency} : balayage du ${new Date().toISOString().slice(0, 10)} (${plan.n} sous-tâches), speedup ×${row.speedup}, efficacité ${Math.round(row.efficiency * 100)} %`);
    }
    const report: SweepReport = { id, status: state.status, created_at, ended_at: now(), plan, rows, recommendation, recorded };
    saveRow(id, { status: state.status, report, error: state.error ?? "", ended_at: now() });
    emit({ type: "done", id, status: state.status });
    return report;
  })();
  return { id, plan, finished };
}
