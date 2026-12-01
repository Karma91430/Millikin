// Load test (teams of 3, 5 or 8 agents on the bench scenarios) and parallelism sweep (1, 2, 4… agents at once on
// one provider): plan, run with live progress, reports. The engine functions live in src/lib/loadtest.ts and
// src/lib/parallelBench.ts; with --server the same routes as the web page are used.
import fs from "node:fs";
import { BENCH_TEAM_SIZES } from "../../lib/benchScenarios";
import { modelDownloadNotice } from "../../lib/localOnly";
import {
  deleteLoadTestReport,
  listLoadTestReports,
  loadTestReport,
  loadTestStatus,
  planLoadTest,
  startLoadTest,
  stopLoadTest,
  type LoadTestEvent,
  type LoadTestOptions,
  type LoadTestPlan,
  type LoadTestReport,
  type ModelChoice,
  type Sample,
  type Stage,
} from "../../lib/loadtest";
import { SOURCE_LABEL } from "../../lib/parallel";
import {
  deleteParallelSweep,
  listParallelSweeps,
  parallelSweepReport,
  parallelSweepStatus,
  planParallelSweep,
  startParallelSweep,
  stopParallelSweep,
  SWEEP_PRESETS,
  type SweepEvent,
  type SweepOptions,
  type SweepPlan,
  type SweepPreset,
  type SweepReport,
} from "../../lib/parallelBench";
import { interruptible } from "../core/follow";
import { c, CliError, duration, EXIT, fields, info, notFound, out, print, printJson, printJsonLine, table, termWidth, usageError, when, wrap } from "../core/output";
import type { CommandGroup, Ctx, OptionSpec } from "../core/registry";
import { RemoteBackend } from "../core/remote";
import { arg, ask, confirm, csv, flag, int, str, textViaApi, viaApi } from "../core/util";

const LOADTEST_API = "/api/bench/loadtest";
const SWEEP_API = "/api/bench/loadtest/parallel";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const remote = (ctx: Ctx) => (ctx.backend instanceof RemoteBackend ? ctx.backend : null);
const gb = (n?: number) => (n === undefined || n === null ? "?" : `${Math.round(n * 10) / 10} Go`);
const pct = (x: number) => `${Math.round(x * 100)} %`;
const statusText = (s: string) => (s === "done" ? c.green(s) : s === "running" ? c.cyan(s) : s === "stopped" ? c.yellow(s) : s === "error" ? c.red(s) : s);
const exitOf = (status: string) => (status === "done" ? EXIT.ok : status === "stopped" ? EXIT.interrupted : EXIT.error);

/** Resources while a test runs: at most one line every 15 s (every event in --json). */
function sampler() {
  let last = 0;
  return (s: Sample) => {
    if (Date.now() - last < 15_000) return;
    last = Date.now();
    info(c.dim(`  mémoire ${s.memUsedGB} Go (modèles ${s.modelMemGB} Go) · CPU ${s.cpuPct} % · charge ${s.load1}`));
  };
}

// ---------------------------------------------------------------- load test

const STAGE_LABEL: Record<string, string> = { machine: "a. machine", library: "b. bibliothèque", pulls: "c. téléchargements", project: "d. projet de référence", report: "e. rapport" };

function loadTestOptions(ctx: Ctx): LoadTestOptions {
  const sizes = csv(ctx.opts.sizes).map(Number);
  const bad = sizes.filter((n) => !BENCH_TEAM_SIZES.includes(n));
  if (bad.length) throw usageError(`--sizes : tailles possibles ${BENCH_TEAM_SIZES.join(", ")} (pas ${bad.join(", ")})`);
  return { sizes: sizes.length ? sizes : undefined, quick: flag(ctx, "quick"), models: modelChoice(str(ctx, "models")) };
}

/** --models recommended | installed | lead=<ref>[,builder=<ref>] */
function modelChoice(v?: string): ModelChoice | undefined {
  if (!v) return undefined;
  if (v === "recommended" || v === "installed") return v;
  const parts = new Map(v.split(",").map((p) => [p.split("=")[0].trim(), p.split("=").slice(1).join("=").trim()] as const));
  if (!parts.get("lead") || [...parts.keys()].some((k) => k !== "lead" && k !== "builder")) throw usageError("--models : recommended, installed ou lead=<modèle>[,builder=<modèle>] (ex. lead=ollama/qwen3:8b,builder=ollama/qwen2.5-coder:7b)");
  return { lead: parts.get("lead")!, builder: parts.get("builder") ?? "" };
}

const fetchPlan = (ctx: Ctx, opts: LoadTestOptions) => viaApi<{ plan: LoadTestPlan }>(ctx, async () => ({ plan: await planLoadTest(opts) }), "POST", LOADTEST_API, { action: "plan", ...opts });

function printPlan(p: LoadTestPlan) {
  const h = p.hardware;
  fields([
    ["Machine", `${h.cpu} · ${h.cores} cœurs · ${gb(h.ramGB)} de RAM · ${gb(h.modelMemoryGB)} pour les modèles${h.gpus.length ? ` · ${h.gpus.map((g) => g.name).join(", ")}` : ""}`],
    ["Ollama", p.ollama.available ? `disponible (${p.ollama.installed.length} modèle(s) installé(s))` : c.yellow(`indisponible${p.ollama.error ? ` : ${p.ollama.error}` : ""}`)],
    ["Modèles", `premiers contacts ${p.models.lead || "—"} · exécutants ${p.models.builder || "—"} (${p.mode === "custom" ? "choisis" : p.mode === "installed" ? "meilleurs installés" : "recommandés"})`],
    ["Équipes", p.teams.map((t) => `${t.size} agents (${t.entries.map((e) => e.name).join(", ")} + ${t.builders.length} exécutant(s), ${t.parallel} en parallèle)`).join("\n")],
    ["Scénarios", `${p.scenarios.map((s) => s.name).join(", ")} · rigueur ${p.rigor}${p.quick ? " · rapide" : ""}`],
    ["Mesures", p.measure.join(", ") || "aucune"],
    ["Durée", `≈ ${p.estimate.totalMinutes} min (${p.estimate.perSize.map((x) => `${x.size} agents : ${x.minutes} min`).join(", ")})`],
    ["Téléchargements", p.pulls.length ? `${p.pulls.map((x) => `${x.model} (${gb(x.sizeGB)}, ${x.roles.join("/")})`).join(", ")} · ${gb(p.pullTotalGB)} au total` : "aucun"],
  ]);
  for (const w of p.warnings) print(c.yellow(wrap(`⚠ ${w}`, termWidth())));
  print(c.dim(wrap(p.estimate.basis, termWidth())));
}

async function loadtestPlan(ctx: Ctx) {
  const { plan } = await fetchPlan(ctx, loadTestOptions(ctx));
  if (out.json) return printJson(plan);
  printPlan(plan);
  if (!out.quiet) print(c.dim("\nRien n'a été lancé. Pour lancer : millikin loadtest run (mêmes options)."));
}

/** Models to download: --yes-pull, or an explicit yes on a terminal; refused otherwise. */
async function consentToPulls(ctx: Ctx, plan: LoadTestPlan) {
  if (!plan.pulls.length) return false;
  const what = `${plan.pulls.map((p) => `${p.model} (${gb(p.sizeGB)})`).join(", ")}, soit ${gb(plan.pullTotalGB)}`;
  if (!remote(ctx)) {
    try {
      const notice = modelDownloadNotice(plan.pulls.map((p) => p.model).join(", "));
      if (notice) info(c.yellow(notice));
    } catch (e) {
      throw new CliError(e instanceof Error ? e.message : String(e), EXIT.unsupported);
    }
  }
  if (flag(ctx, "yes-pull")) return true;
  if (!process.stdin.isTTY) throw new CliError(`Modèles à télécharger avant le test : ${what}. Rien n'a été téléchargé.`, EXIT.usage, "Confirme avec --yes-pull, ou teste les modèles installés : --models installed");
  const a = (await ask(`Télécharger ${what} avant le test ? [o/N] `)).trim().toLowerCase();
  if (!["o", "oui", "y", "yes"].includes(a)) throw new CliError("Annulé : rien n'a été téléchargé.", EXIT.error, "--models installed pour tester sans téléchargement");
  return true;
}

/** Prints a stage when its status changes, or its message (at most every 3 s while it runs). */
function stagePrinter() {
  const seen = new Map<string, { status: string; message: string; at: number }>();
  return (st: Stage) => {
    const prev = seen.get(st.id);
    const changed = !prev || prev.status !== st.status;
    if (!changed && (prev.message === st.message || Date.now() - prev.at < 3000)) return;
    seen.set(st.id, { status: st.status, message: st.message, at: Date.now() });
    const progress = st.status === "running" && st.progress > 0 ? ` (${pct(st.progress)})` : "";
    info(`${statusText(st.status).padEnd(out.color ? 16 : 7)} ${STAGE_LABEL[st.id] ?? st.id}${st.message ? c.dim(` — ${st.message}`) : ""}${progress}`);
  };
}

function printLoadTestReport(r: LoadTestReport) {
  print();
  print(c.bold(`Test sous charge ${r.id} : ${r.status}`));
  table(
    r.rows.map((x) => ({
      agents: x.size,
      statut: statusText(x.status),
      duree: duration(x.durationMs),
      verifs: `${x.passed}/${x.total}`,
      premier: `${x.firstTry}/${x.tasks}`,
      appels: x.modelCalls,
      debit: `${x.tokensPerSec} / ${x.throughput}`,
      memoire: `${x.peakModelMemGB} Go`,
      cpu: `${x.avgCpuPct}/${x.peakCpuPct} %`,
    })),
    [
      { key: "agents", label: "AGENTS" },
      { key: "statut", label: "STATUT" },
      { key: "duree", label: "DURÉE" },
      { key: "verifs", label: "VÉRIFS" },
      { key: "premier", label: "1ER COUP" },
      { key: "appels", label: "APPELS" },
      { key: "debit", label: "TOK/S" },
      { key: "memoire", label: "PIC MOD." },
      { key: "cpu", label: "CPU" },
    ],
  );
  print();
  print(wrap(`${c.bold(`Taille d'équipe recommandée : ${r.recommendation.size ? `${r.recommendation.size} agents` : "non déterminée"}.`)} ${r.recommendation.reason}`, termWidth()));
  print(c.dim(wrap(`TOK/S : débit du modèle / débit réel du projet · rapport complet : millikin loadtest show ${r.id}`, termWidth())));
}

async function loadtestRun(ctx: Ctx) {
  const opts = loadTestOptions(ctx);
  const { plan } = await fetchPlan(ctx, opts);
  if (out.json) printJsonLine({ type: "plan", plan });
  else if (!out.quiet) printPlan(plan);
  const confirmPulls = await consentToPulls(ctx, plan);
  const onStage = stagePrinter();
  const onSample = sampler();
  const onEvent = (ev: LoadTestEvent) => {
    if (out.json) return printJsonLine(ev);
    if (ev.type === "stage") onStage(ev.stage);
    else if (ev.type === "sample") onSample(ev.sample);
    else if (ev.type === "log") info(c.dim(`  ${ev.message}`));
  };
  const r = remote(ctx);
  let id: string;
  let wait: () => Promise<LoadTestReport | null>;
  let stop: () => Promise<unknown>;
  if (r) {
    id = (await r.json<{ id: string }>("POST", LOADTEST_API, { action: "start", ...opts, confirmPulls })).id;
    wait = async () => {
      for (;;) {
        const { status } = await r.json<{ status: ReturnType<typeof loadTestStatus> }>("GET", LOADTEST_API);
        const cur = status.current?.id === id ? status.current : null;
        for (const st of cur?.stages ?? []) onEvent({ type: "stage", stage: st });
        if (cur?.lastSample) onEvent({ type: "sample", sample: cur.lastSample });
        if (!cur || cur.status !== "running") break;
        await sleep(2000);
      }
      return r.json<LoadTestReport>("GET", `${LOADTEST_API}?id=${encodeURIComponent(id)}`);
    };
    stop = () => r.json("POST", LOADTEST_API, { action: "stop" });
  } else {
    const started = await startLoadTest({ ...opts, confirmPulls, onProgress: onEvent });
    id = started.id;
    wait = () => started.finished;
    stop = async () => stopLoadTest();
  }
  info(c.dim(`▶ Test sous charge ${id} · Ctrl-C arrête proprement (rapport partiel)`));
  const { value: report } = await interruptible(wait, async () => {
    info(c.yellow("\n⏹ Arrêt demandé : rédaction du rapport partiel… (Ctrl-C encore pour quitter sans attendre)"));
    await stop();
  });
  if (!report) throw new CliError("Rapport introuvable", EXIT.error);
  if (out.json) printJsonLine({ type: "report", report });
  else if (out.quiet) print(id);
  else printLoadTestReport(report);
  return exitOf(report.status);
}

async function loadtestStatus(ctx: Ctx) {
  const { status, reports } = await viaApi(ctx, () => ({ status: loadTestStatus(), reports: listLoadTestReports() }), "GET", LOADTEST_API);
  if (out.json) return printJson(status);
  const cur = status.current;
  if (!cur) {
    print(remote(ctx) ? "Aucun test sous charge depuis le démarrage du serveur." : "Aucun test sous charge dans ce processus.");
    const elsewhere = reports.filter((x) => x.status === "running");
    if (!remote(ctx) && elsewhere.length) print(c.dim(`En cours selon la base (serveur web ?) : ${elsewhere.map((x) => x.id).join(", ")} — suis-le avec --server <url>.`));
    return;
  }
  print(`${c.bold(cur.id)} ${statusText(cur.status)}${cur.currentSize ? ` · ${cur.currentSize} agents en cours` : ""}`);
  for (const st of cur.stages) print(`  ${statusText(st.status).padEnd(out.color ? 16 : 7)} ${STAGE_LABEL[st.id] ?? st.id}${st.message ? c.dim(` — ${st.message}`) : ""}`);
  if (cur.lastSample) print(c.dim(`  mémoire ${cur.lastSample.memUsedGB} Go (modèles ${cur.lastSample.modelMemGB} Go) · CPU ${cur.lastSample.cpuPct} %`));
  if (cur.error) print(c.red(`  ${cur.error}`));
}

async function loadtestStop(ctx: Ctx) {
  const { ok } = await remote(ctx)!.json<{ ok: boolean }>("POST", LOADTEST_API, { action: "stop" });
  if (!out.quiet) print(ok ? "Arrêt demandé : le rapport partiel sera écrit." : "Aucun test sous charge en cours.");
  return ok ? EXIT.ok : EXIT.notFound;
}

async function loadtestReports(ctx: Ctx) {
  const { reports } = await viaApi(ctx, () => ({ reports: listLoadTestReports() }), "GET", LOADTEST_API);
  if (out.json) return printJson(reports);
  table(
    reports.map((x) => ({ id: x.id, date: when(x.created_at), statut: statusText(x.status), tailles: x.sizes.join(", "), reco: x.recommended ? `${x.recommended} agents` : "—", modeles: x.models })),
    [
      { key: "id", label: "ID" },
      { key: "date", label: "DATE" },
      { key: "statut", label: "STATUT" },
      { key: "tailles", label: "TAILLES" },
      { key: "reco", label: "RECOMMANDÉ" },
      { key: "modeles", label: "MODÈLES" },
    ],
  );
}

// ---------------------------------------------------------------- stored reports (load test and sweep)

type Store = { label: string; api: string; report: (id: string, format: "json" | "markdown") => string | null; remove: (id: string) => Promise<void> };
const LOADTEST_STORE: Store = { label: "Test sous charge", api: LOADTEST_API, report: (id, f) => loadTestReport(id, f), remove: deleteLoadTestReport };
const SWEEP_STORE: Store = { label: "Balayage", api: SWEEP_API, report: (id, f) => parallelSweepReport(id, f), remove: deleteParallelSweep };

function formatOf(ctx: Ctx): "json" | "markdown" {
  const f = str(ctx, "format") ?? (out.json ? "json" : "md");
  if (!["md", "markdown", "json"].includes(f)) throw usageError("--format : md ou json");
  return f === "json" ? "json" : "markdown";
}

async function reportText(ctx: Ctx, store: Store, id: string, format: "json" | "markdown") {
  const text = await textViaApi(ctx, () => store.report(id, format), `${store.api}?id=${encodeURIComponent(id)}&format=${format === "json" ? "json" : "md"}`);
  if (text === null) throw notFound(`Rapport introuvable : ${id} (en cours, ou supprimé)`);
  return text;
}

async function showReport(ctx: Ctx, store: Store) {
  print((await reportText(ctx, store, arg(ctx, 0, "<id>"), formatOf(ctx))).trimEnd());
}

async function exportReport(ctx: Ctx, store: Store) {
  const id = arg(ctx, 0, "<id>");
  const format = formatOf(ctx);
  const text = await reportText(ctx, store, id, format);
  const file = str(ctx, "out");
  if (!file) return print(text.trimEnd());
  fs.writeFileSync(file, text.endsWith("\n") ? text : text + "\n");
  if (!out.quiet) info(`${c.green("✓")} ${store.label} ${id} exporté dans ${file}`);
}

async function removeReport(ctx: Ctx, store: Store) {
  const id = arg(ctx, 0, "<id>");
  await reportText(ctx, store, id, "json");
  await confirm(ctx, `Supprimer ${store.label.toLowerCase()} ${id} (rapport, projets et dossiers cachés) ?`);
  await viaApi(ctx, () => store.remove(id), "DELETE", `${store.api}?id=${encodeURIComponent(id)}`);
  if (!out.quiet) print(`${store.label} ${id} supprimé.`);
}

// ---------------------------------------------------------------- parallelism sweep

function sweepOptions(ctx: Ctx): SweepOptions {
  const preset = str(ctx, "preset");
  if (preset && !(preset in SWEEP_PRESETS)) throw usageError(`--preset : ${Object.keys(SWEEP_PRESETS).join(", ")}`);
  const mode = str(ctx, "mode");
  if (mode && mode !== "direct" && mode !== "lead") throw usageError("--mode : direct ou lead");
  const levels = csv(ctx.opts.levels).map(Number);
  if (levels.some((n) => !Number.isInteger(n) || n < 1)) throw usageError("--levels attend des entiers positifs, ex. 1,2,4,8");
  const n = int(ctx, "n");
  if (n !== undefined && (!Number.isInteger(n) || n < 1)) throw usageError("--n attend un entier positif");
  if (str(ctx, "model") && str(ctx, "provider")) throw usageError("--model ou --provider, pas les deux");
  return { preset: preset as SweepPreset | undefined, n, levels: levels.length ? levels : undefined, model: str(ctx, "model"), provider: str(ctx, "provider"), mode: mode === "lead" ? "lead" : "direct", record: !flag(ctx, "no-record") };
}

const fetchSweepPlan = (ctx: Ctx, opts: SweepOptions) => viaApi<{ plan: SweepPlan }>(ctx, () => ({ plan: planParallelSweep(opts) }), "POST", SWEEP_API, { action: "plan", ...opts });

function printSweepPlan(p: SweepPlan) {
  fields([
    ["Fournisseur", `${p.provider.name} (${p.provider.type}) · limite ${p.providerLimit.value} (${SOURCE_LABEL[p.providerLimit.source]}${p.providerLimit.detail ? ` : ${p.providerLimit.detail}` : ""})`],
    ["Modèle", p.model],
    ["Scénario", `${p.n} sous-tâches indépendantes · mode ${p.mode === "direct" ? "direct (éventail lancé par Millikin)" : "lead (éventail lancé par le premier contact)"}${p.preset ? ` · préréglage ${p.preset}` : ""}`],
    ["Paliers", p.levels.join(", ")],
    ["Ignorés", p.skipped.map((s) => `${s.level} : ${s.reason}`).join("\n")],
  ]);
  for (const w of p.warnings) print(c.yellow(wrap(`⚠ ${w}`, termWidth())));
}

async function sweepPlan(ctx: Ctx) {
  const { plan } = await fetchSweepPlan(ctx, sweepOptions(ctx));
  if (out.json) return printJson(plan);
  printSweepPlan(plan);
  if (!out.quiet) print(c.dim("\nRien n'a été lancé. Pour lancer : millikin loadtest parallel run (mêmes options)."));
}

function printSweepReport(r: SweepReport) {
  print();
  print(c.bold(`Balayage ${r.id} : ${r.status}`));
  table(
    r.rows.map((x) => ({
      c: x.c,
      statut: statusText(x.status),
      duree: duration(x.durationMs),
      speedup: `×${x.speedup}`,
      eff: pct(x.efficiency),
      debit: x.throughput,
      latence: `${duration(x.latencyP50)}/${duration(x.latencyP95)}`,
      pic: x.peakCalls,
      erreurs: x.modelErrors + x.failedAgents,
      verifs: `${x.passed}/${x.total}`,
    })),
    [
      { key: "c", label: "C" },
      { key: "statut", label: "STATUT" },
      { key: "duree", label: "DURÉE" },
      { key: "speedup", label: "SPEEDUP" },
      { key: "eff", label: "EFFIC." },
      { key: "debit", label: "TOK/S" },
      { key: "latence", label: "P50/P95" },
      { key: "pic", label: "PIC" },
      { key: "erreurs", label: "ERR." },
      { key: "verifs", label: "VÉRIFS" },
    ],
  );
  print();
  print(wrap(`${c.bold(`Concurrence optimale : ${r.recommendation.concurrency ?? "non déterminée"}.`)} ${r.recommendation.reason}${r.recorded ? " Mémorisée comme limite « mesurée » du fournisseur pour ce modèle." : ""}`, termWidth()));
  print(c.dim(wrap(`C : agents simultanés · PIC : appels modèle simultanés au plus fort · rapport complet : millikin loadtest parallel show ${r.id}`, termWidth())));
}

async function sweepRun(ctx: Ctx) {
  const opts = sweepOptions(ctx);
  const { plan } = await fetchSweepPlan(ctx, opts);
  if (out.json) printJsonLine({ type: "plan", plan });
  else if (!out.quiet) printSweepPlan(plan);
  const onSample = sampler();
  const onEvent = (ev: SweepEvent) => {
    if (out.json) return printJsonLine(ev);
    if (ev.type === "level") info(`${statusText(ev.status).padEnd(out.color ? 16 : 7)} palier ${ev.c}${ev.message ? c.dim(` — ${ev.message}`) : ""}`);
    else if (ev.type === "sample") onSample(ev.sample);
    else if (ev.type === "log") info(c.dim(`  ${ev.message}`));
  };
  const r = remote(ctx);
  let id: string;
  let wait: () => Promise<SweepReport | null>;
  let stop: () => Promise<unknown>;
  if (r) {
    id = (await r.json<{ id: string }>("POST", SWEEP_API, { action: "start", ...opts })).id;
    wait = async () => {
      let shown = 0;
      let running: number | undefined;
      for (;;) {
        const { status } = await r.json<{ status: ReturnType<typeof parallelSweepStatus> }>("GET", SWEEP_API);
        const cur = status.current?.id === id ? status.current : null;
        for (const l of cur?.rows.slice(shown) ?? []) onEvent({ type: "level", c: l.c, status: l.status, message: `${Math.round(l.durationMs / 1000)} s, ${l.passed}/${l.total} vérifications, pic ${l.peakCalls} appels simultanés` });
        shown = cur?.rows.length ?? shown;
        if (cur?.current !== undefined && cur.current !== running) onEvent({ type: "level", c: cur.current, status: "running" });
        running = cur?.current;
        if (cur?.lastSample) onEvent({ type: "sample", sample: cur.lastSample });
        if (!cur || cur.status !== "running") break;
        await sleep(2000);
      }
      return r.json<SweepReport>("GET", `${SWEEP_API}?id=${encodeURIComponent(id)}`);
    };
    stop = () => r.json("POST", SWEEP_API, { action: "stop" });
  } else {
    const started = await startParallelSweep({ ...opts, onProgress: onEvent });
    id = started.id;
    wait = () => started.finished;
    stop = async () => stopParallelSweep();
  }
  info(c.dim(`▶ Balayage ${id} · Ctrl-C arrête proprement (rapport partiel)`));
  const { value: report } = await interruptible(wait, async () => {
    info(c.yellow("\n⏹ Arrêt demandé : rédaction du rapport partiel… (Ctrl-C encore pour quitter sans attendre)"));
    await stop();
  });
  if (!report) throw new CliError("Rapport introuvable", EXIT.error);
  if (out.json) printJsonLine({ type: "report", report });
  else if (out.quiet) print(id);
  else printSweepReport(report);
  return exitOf(report.status);
}

async function sweepList(ctx: Ctx) {
  const { reports } = await viaApi(ctx, () => ({ reports: listParallelSweeps() }), "GET", SWEEP_API);
  if (out.json) return printJson(reports);
  table(
    reports.map((x) => ({ id: x.id, date: when(x.created_at), statut: statusText(x.status), n: x.n, paliers: x.levels.join(","), reco: x.recommended ?? "—", modele: `${x.provider} · ${x.model}` })),
    [
      { key: "id", label: "ID" },
      { key: "date", label: "DATE" },
      { key: "statut", label: "STATUT" },
      { key: "n", label: "N" },
      { key: "paliers", label: "PALIERS" },
      { key: "reco", label: "OPTIMUM" },
      { key: "modele", label: "MODÈLE" },
    ],
  );
}

async function sweepStop(ctx: Ctx) {
  const { ok } = await remote(ctx)!.json<{ ok: boolean }>("POST", SWEEP_API, { action: "stop" });
  if (!out.quiet) print(ok ? "Arrêt demandé : le rapport partiel sera écrit." : "Aucun balayage en cours.");
  return ok ? EXIT.ok : EXIT.notFound;
}

// ---------------------------------------------------------------- group

const LOADTEST_OPTS: OptionSpec[] = [
  { name: "sizes", value: "<3,5,8>", description: `Tailles d'équipe à tester parmi ${BENCH_TEAM_SIZES.join(", ")} (3 par défaut).` },
  { name: "quick", description: "Scénario court (stats-lib, rigueur prototype) au lieu du projet moyen." },
  { name: "models", value: "<choix>", description: "recommended (défaut), installed, ou lead=<modèle>[,builder=<modèle>]." },
];
const SWEEP_OPTS: OptionSpec[] = [
  { name: "preset", value: "<p>", description: "quick (4 sous-tâches, 1-2), standard (16, 1 à 16) ou dgx (32, 1 à 64)." },
  { name: "n", value: "<n>", description: "Nombre de sous-tâches indépendantes." },
  { name: "levels", value: "<1,2,4>", description: "Paliers de concurrence (1 toujours ajouté : la référence)." },
  { name: "model", value: "<ref>", description: "Modèle fournisseur/modèle (défaut : celui du fournisseur, sinon le modèle par défaut)." },
  { name: "provider", value: "<slug>", description: "Fournisseur (son modèle par défaut)." },
  { name: "mode", value: "<mode>", description: "direct (défaut, Millikin lance l'éventail) ou lead (le premier contact le lance)." },
  { name: "no-record", description: "Ne pas mémoriser l'optimum comme limite mesurée du fournisseur." },
];
const FORMAT_OPT: OptionSpec = { name: "format", value: "md|json", description: "Markdown (défaut) ou JSON." };
const SERVER_STOP = "En mode autonome le test vit dans le processus qui l'a lancé : Ctrl-C l'y arrête proprement. Cette commande arrête celui d'un serveur.";

export const loadtestGroup: CommandGroup = {
  id: "loadtest",
  title: "Bench et charge",
  description:
    "Test sous charge : ce que cette machine tient avec Millikin (équipes cachées de 3, 5 ou 8 agents sur les scénarios du banc, mesures des modèles, mémoire et CPU, taille d'équipe recommandée). Balayage de parallélisme : le même travail avec 1, 2, 4… agents à la fois sur un fournisseur, pour trouver la concurrence qui paie. Voir millikin help parallel.",
  commands: [
    {
      name: "loadtest plan",
      aliases: ["loadtest"],
      usage: "loadtest plan [--sizes 3,5,8] [--quick] [--models recommended|installed|lead=<ref>,builder=<ref>]",
      summary: "Ce que lancerait un test sous charge, sans rien lancer (modèles, téléchargements, durée)",
      description: "Détecte le matériel, choisit les modèles par rôle, liste les modèles à télécharger (avec leur taille), les équipes, les scénarios et une estimation grossière de la durée. Ne télécharge, ne mesure et ne lance rien.",
      options: LOADTEST_OPTS,
      examples: ["millikin loadtest plan", "millikin loadtest plan --sizes 3,5,8", "millikin loadtest plan --quick --models installed --json"],
      run: loadtestPlan,
    },
    {
      name: "loadtest run",
      usage: "loadtest run [--sizes 3,5,8] [--quick] [--models <choix>] [--yes-pull]",
      summary: "Lancer le test sous charge : progression en direct, mémoire/CPU, puis le rapport",
      description:
        "Affiche le plan, puis demande confirmation avant tout téléchargement de modèle (refusé sans terminal, sauf --yes-pull ; --models installed n'en demande aucun). Étapes : a. machine et micro-mesures, b. bibliothèque, c. téléchargements, d. projet de référence (une série par taille d'équipe), e. rapport. Ctrl-C arrête proprement et écrit le rapport partiel. Avec --json : événements NDJSON, le plan en premier, le rapport en dernier. Code de sortie : 0 terminé, 130 arrêté, 1 en erreur.",
      options: [...LOADTEST_OPTS, { name: "yes-pull", description: "Accepter les téléchargements listés par le plan sans le demander." }],
      examples: ["millikin loadtest run --quick --models installed", "millikin loadtest run --sizes 3,5,8 --yes-pull", "millikin loadtest run --server http://gpu.local:3210 --sizes 3,5"],
      run: loadtestRun,
    },
    { name: "loadtest status", usage: "loadtest status", summary: "Test sous charge en cours : étapes, mémoire, erreurs", run: loadtestStatus },
    { name: "loadtest stop", usage: "loadtest stop --server <url>", summary: "Arrêter le test sous charge d'un serveur (rapport partiel)", description: SERVER_STOP, availability: "server", run: loadtestStop },
    { name: "loadtest reports", aliases: ["loadtest list"], usage: "loadtest reports", summary: "Tests sous charge enregistrés", run: loadtestReports },
    {
      name: "loadtest show",
      usage: "loadtest show <id> [--format md|json]",
      summary: "Rapport d'un test sous charge (machine, modèles, comparatif, conclusion)",
      options: [FORMAT_OPT],
      examples: ["millikin loadtest show Xy12abCD34ef", "millikin loadtest show Xy12abCD34ef --format json"],
      run: (ctx) => showReport(ctx, LOADTEST_STORE),
    },
    {
      name: "loadtest export",
      usage: "loadtest export <id> --format md|json [--out <fichier>]",
      summary: "Exporter un rapport en Markdown ou JSON (fichier ou sortie standard)",
      options: [FORMAT_OPT, { name: "out", short: "o", value: "<fichier>", description: "Fichier à écrire (sortie standard sinon)." }],
      examples: ["millikin loadtest export Xy12abCD34ef --format md --out rapport.md"],
      run: (ctx) => exportReport(ctx, LOADTEST_STORE),
    },
    { name: "loadtest rm", aliases: ["loadtest delete"], usage: "loadtest rm <id> [--yes]", summary: "Supprimer un test sous charge (rapport, exécutions du banc, projets cachés)", run: (ctx) => removeReport(ctx, LOADTEST_STORE) },
    {
      name: "loadtest parallel plan",
      aliases: ["loadtest parallel"],
      usage: "loadtest parallel plan [--preset quick|standard|dgx] [--n <n>] [--levels 1,2,4] [--model <ref>|--provider <slug>] [--mode direct|lead]",
      summary: "Paliers d'un balayage de parallélisme et limite du fournisseur, sans rien lancer",
      description: "Sans option : préréglage quick sur le modèle par défaut. Les paliers au-delà de N ou de la limite du fournisseur sont ignorés, avec la raison (lance parallel probe ou relève la limite).",
      options: SWEEP_OPTS.filter((o) => o.name !== "no-record"),
      examples: ["millikin loadtest parallel plan", "millikin loadtest parallel plan --preset dgx --provider vllm", "millikin loadtest parallel plan --n 8 --levels 2,4,8 --model ollama/qwen3:8b"],
      run: sweepPlan,
    },
    {
      name: "loadtest parallel run",
      usage: "loadtest parallel run [--preset <p>] [--n <n>] [--levels 1,2,4] [--model <ref>|--provider <slug>] [--mode direct|lead] [--no-record]",
      summary: "Lancer le balayage : chaque palier en direct, puis speedup, efficacité et optimum",
      description:
        "Lance les paliers l'un après l'autre (projets cachés), mesure durée, speedup, efficacité, latence, appels simultanés, erreurs et vérifications. L'optimum est mémorisé comme limite « mesurée » du fournisseur pour ce modèle (sauf --no-record). Ctrl-C arrête proprement (rapport partiel). Code de sortie : 0 terminé, 130 arrêté, 1 en erreur.",
      options: SWEEP_OPTS,
      examples: ["millikin loadtest parallel run --preset quick", "millikin loadtest parallel run --preset dgx --provider vllm", "millikin loadtest parallel run --levels 1,4,16 --mode lead --no-record"],
      run: sweepRun,
    },
    { name: "loadtest parallel list", usage: "loadtest parallel list", summary: "Balayages de parallélisme enregistrés", run: sweepList },
    {
      name: "loadtest parallel show",
      usage: "loadtest parallel show <id> [--format md|json]",
      summary: "Rapport d'un balayage (tableau par palier, courbe de speedup, conclusion)",
      options: [FORMAT_OPT],
      run: (ctx) => showReport(ctx, SWEEP_STORE),
    },
    { name: "loadtest parallel stop", usage: "loadtest parallel stop --server <url>", summary: "Arrêter le balayage d'un serveur (rapport partiel)", description: SERVER_STOP, availability: "server", run: sweepStop },
    { name: "loadtest parallel rm", usage: "loadtest parallel rm <id> [--yes]", summary: "Supprimer un balayage et ses projets cachés", run: (ctx) => removeReport(ctx, SWEEP_STORE) },
  ],
};
