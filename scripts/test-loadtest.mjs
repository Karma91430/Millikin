// Tests of the load test module (src/lib/loadtest.ts) without Next, Ollama downloads or model calls:
// dry runs of the 3/5/8 series, machine map, model choice per role, mocked pulls, report on fictitious
// results, clean stop, hidden bench teams.
// Usage: MILLIKIN_DATA_DIR=/a/scratch/folder node scripts/test-loadtest.mjs
//        … node scripts/test-loadtest.mjs --real-quick   one real quick run (team of 3, installed models, no pull)
// (Node 22.18+ for node:sqlite and TypeScript type stripping; without MILLIKIN_DATA_DIR a temporary folder is used,
// never the real data.)
import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
if (!process.env.MILLIKIN_DATA_DIR) process.env.MILLIKIN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "millikin-loadtest-"));
console.log(`data: ${process.env.MILLIKIN_DATA_DIR}`);

// Resolve the app's extensionless imports and the "@/" alias to the .ts sources.
const SRC = pathToFileURL(path.join(root, "src")).href + "/";
const candidates = (spec) => {
  if (spec.startsWith("@/")) spec = SRC + spec.slice(2);
  const bare = (spec.startsWith(".") || spec.startsWith("file:")) && !/\.[cm]?[jt]sx?$/.test(spec);
  return bare ? [".ts", ".tsx", "/index.ts"].map((ext) => spec + ext) : [spec];
};
module.registerHooks({
  resolve(spec, ctx, next) {
    // Only the app's own sources (dependencies resolve as usual).
    if (!spec.startsWith("@/") && !ctx.parentURL?.startsWith(SRC)) return next(spec, ctx);
    const list = candidates(spec);
    for (const c of list.slice(0, -1)) {
      try {
        return next(c, ctx);
      } catch {}
    }
    return next(list.at(-1), ctx);
  },
});

const lib = (f) => import(pathToFileURL(path.join(root, "src/lib", f)).href);
const LT = await lib("loadtest.ts");
const { assess } = await lib("machine.ts");
const { ensureBenchTeam } = await lib("bench.ts");
const { userAgents, list, db } = await lib("db.ts");

// One real quick load test on this machine (Ollama must be running; installed models only, nothing is pulled).
if (process.argv.includes("--real-quick")) {
  const t0 = Date.now();
  const { id, plan, finished } = await LT.startLoadTest({
    sizes: [3],
    quick: true,
    models: "installed",
    onProgress: (e) => {
      if (e.type === "stage") console.log(`[${Math.round((Date.now() - t0) / 1000)} s] ${e.stage.id} ${e.stage.status} ${Math.round(e.stage.progress * 100)} % ${e.stage.message}`);
      if (e.type === "log") console.log(`  ${e.message}`);
    },
  });
  console.log(`load test ${id}: ${plan.models.leadName} / ${plan.models.builderName}, estimate ${plan.estimate.totalMinutes} min`);
  const report = await finished;
  console.log(LT.reportMarkdown(report));
  process.exit(report.status === "done" ? 0 : 1);
}

let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`✗ ${name}\n  ${e?.stack ?? e}`);
  }
}

// ---------- fakes
const GB = 1024 ** 3;
const fakeHw = (ramGB = 36) => ({
  os: "macOS 15",
  arch: "arm64",
  cpu: "Apple M3 Pro",
  cores: 12,
  perfCores: 6,
  ramGB,
  freeRamGB: ramGB / 2,
  unified: true,
  gpus: [{ name: "Apple M3 Pro", cores: 18, kind: "apple" }],
  diskFreeGB: 200,
  modelMemoryGB: ramGB * 0.67,
  bandwidthGBs: 150,
  acceleration: "metal",
});
const provider = list("providers").find((p) => p.type === "ollama");
const fakeOllama = (installed) => async () => ({ provider, installed: installed.map((name) => ({ name, size: 5 * GB })), loaded: [{ name: installed[0] ?? "x", size: 5 * GB, size_vram: 5 * GB }] });
const fakeRun = (batch, scenario, result, status = "done") => ({ id: `${batch}-${scenario}`, batch, scenario, config: {}, status, phase: "", started_at: 0, ended_at: 0, result, error: "", project_id: "" });
const fakeResult = (o = {}) => ({ checks: [], passed: 6, total: 6, tasks: 3, done: 3, firstTry: 2, attempts: 4, needsHuman: 0, planMs: 60000, buildMs: 240000, modelCalls: 40, promptTokens: 200000, completionTokens: 12000, modelErrors: 0, modelMs: 600000, ...o });

// ---------- tests
await test("cartographie machine (detectHardware réel)", async () => {
  const { detectHardware } = await lib("machine.ts");
  const hw = await detectHardware();
  assert.ok(hw.cpu && hw.cores > 0 && hw.ramGB > 0 && hw.freeRamGB >= 0 && hw.os);
  assert.ok(["metal", "cuda", "cpu"].includes(hw.acceleration));
  console.log(`  ${hw.cpu}, ${hw.cores} cœurs, ${hw.ramGB.toFixed(1)} Go (${hw.freeRamGB.toFixed(1)} libres), GPU: ${hw.gpus.map((g) => g.name).join(", ") || "—"}, disque libre ${hw.diskFreeGB?.toFixed(0)} Go, ${hw.os}`);
});

await test("sélection des modèles par rôle (recommandés / installés, formes de recommendForRoles)", () => {
  const installed = ["qwen3:8b", "qwen2.5-coder:7b", "nomic-embed-text"];
  const lib36 = LT.roleLibrary(fakeHw(36), 16384, installed);
  assert.deepEqual(lib36.recs.map((r) => r.role), ["lead", "builder", "reviewer", "embedding"]);
  for (const r of lib36.recs) assert.ok(r.best?.name && r.best.why, `rôle ${r.role} sans best`);
  const rec = LT.pickRoleModels(lib36.recs, lib36.models, "recommended");
  const byName = (n) => lib36.models.find((m) => m.name === n);
  assert.ok(byName(rec.lead.model).tools && byName(rec.builder.model).tools, "lead/builder avec outils");
  assert.ok(byName(rec.embedding.model).uses.includes("embedding"));
  assert.equal(byName(rec.lead.model).fit, "smooth");
  const inst = LT.pickRoleModels(lib36.recs, lib36.models, "installed");
  assert.equal(inst.lead.model, "qwen3:8b");
  assert.equal(inst.builder.model, "qwen2.5-coder:7b"); // the library's builder score favours code models
  assert.equal(inst.embedding.model, "nomic-embed-text");
  assert.ok(Object.values(inst).every((p) => p.installed));
  // missingForRoles shape: recommended but not installed, no duplicates, with the roles and the pull command.
  assert.ok(lib36.missing.length > 0);
  for (const m of lib36.missing) {
    assert.ok(!installed.includes(m.name) && m.sizeGB > 0 && m.needGB > 0 && m.for.length && m.pull === `ollama pull ${m.name}`);
  }
  assert.equal(new Set(lib36.missing.map((m) => m.name)).size, lib36.missing.length);
  assert.ok(lib36.missing.some((m) => m.name === rec.lead.model && m.for.some((f) => f.role === "lead" && f.pick === "best")));
  // Small machine with everything recommended installed: nothing missing for best.
  const lib8 = LT.roleLibrary(fakeHw(8), 16384, []);
  const best8 = lib8.recs.map((r) => r.best?.name).filter(Boolean);
  const full8 = LT.roleLibrary(fakeHw(8), 16384, [...new Set(lib8.missing.map((m) => m.name))]);
  assert.deepEqual(full8.missing, []);
  assert.ok(best8.length >= 2); // 8 Go: no checked lead or reviewer runs smoothly, a builder and an embedding model do
  console.log(`  recommandés (36 Go) : ${Object.values(rec).map((p) => `${p.role}=${p.model}${p.installed ? "" : "*"}`).join(", ")}`);
});

await test("dry-run série 3/5/8 : plan, compositions, durée estimée, pulls listés", async () => {
  LT.setLoadTestDeps({ hardware: async () => fakeHw(36), ollama: fakeOllama(["qwen3:8b", "qwen2.5-coder:7b"]) });
  const before = db().prepare("SELECT COUNT(*) AS n FROM loadtest_runs").get().n;
  const { id, plan, finished } = await LT.startLoadTest({ sizes: [8, 3, 5], dryRun: true });
  assert.equal(id, "");
  assert.equal(await finished, null);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM loadtest_runs").get().n, before, "un dry-run n'écrit rien");
  assert.deepEqual(plan.teams.map((t) => t.size), [3, 5, 8]);
  for (const t of plan.teams) {
    assert.equal(t.entries.length + t.builders.length, t.size, `composition ${t.size}`);
    assert.equal(new Set([...t.entries, ...t.builders].map((x) => x.name)).size, t.size, "noms distincts");
    assert.equal(t.entries[0].key, "tech-lead");
    assert.ok(t.entries.some((e) => e.key === "reviewer"));
    assert.equal(t.parallel, t.builders.length);
  }
  const m = plan.estimate.perSize.map((x) => x.minutes);
  assert.ok(m[0] <= m[1] && m[1] <= m[2] && plan.estimate.totalMinutes >= m[0] + m[1] + m[2]);
  assert.deepEqual(plan.scenarios.map((s) => s.id), ["library"]);
  assert.ok(plan.missing.length && plan.missing.every((m) => m.pull.startsWith("ollama pull ")));
  assert.equal(plan.rigor, "standard");
  // Recommended models on 36 GB are larger than what is installed: they are listed with their size.
  assert.ok(plan.pulls.length > 0 && plan.pulls.every((p) => p.sizeGB > 0));
  assert.ok(plan.pullTotalGB > 0);
  console.log(`  ${plan.teams.map((t) => `${t.size}: [${t.entries.map((e) => e.name).join(", ")}] + [${t.builders.map((b) => b.name).join(", ")}] ×${t.parallel}`).join("\n  ")}`);
  console.log(`  estimation : ${plan.estimate.perSize.map((x) => `${x.size}→${x.minutes} min`).join(", ")} ; pulls : ${plan.pulls.map((p) => `${p.model} ${p.sizeGB} Go`).join(", ")}`);
  const quick = await LT.planLoadTest({ sizes: [3], quick: true, models: "installed" });
  assert.deepEqual(quick.scenarios.map((s) => s.id), ["stats-lib"]);
  assert.equal(quick.rigor, "prototype");
  assert.equal(quick.pulls.length, 0, "modèles installés : rien à télécharger");
  assert.equal(quick.models.lead, `${provider.slug}/qwen3:8b`);
  assert.ok(quick.estimate.totalMinutes < plan.estimate.perSize[0].minutes);
  await assert.rejects(LT.planLoadTest({ sizes: [4] }), /Taille d'équipe non prévue/);
});

await test("pulls : confirmation explicite exigée", async () => {
  LT.setLoadTestDeps({ hardware: async () => fakeHw(36), ollama: fakeOllama(["qwen3:8b"]) });
  await assert.rejects(LT.startLoadTest({ sizes: [3], models: { lead: "qwen3:14b", builder: "qwen3:8b" } }), (e) => e.code === "PULL_CONFIRMATION_REQUIRED" && /qwen3:14b \(9.3 Go\)/.test(e.message));
  assert.equal(LT.loadTestBusy(), false);
});

await test("équipes cachées : agents masqués, réutilisés, jamais listés", () => {
  const visible = userAgents().length;
  const a = ensureBenchTeam(8);
  const b = ensureBenchTeam(8);
  ensureBenchTeam(3);
  assert.deepEqual(a, b, "réutilisés");
  assert.equal(a.leadIds.length + a.builderIds.length, 8);
  const hidden = list("agents").filter((x) => x.bench === "team");
  assert.equal(hidden.length, 8, "pas de doublon entre tailles");
  assert.equal(userAgents().length, visible, "absents des agents de l'utilisateur");
  assert.ok(!list("teams").some((t) => [t.lead_id, ...(t.member_ids ?? [])].some((id) => hidden.some((h) => h.id === id))), "jamais dans les équipes");
});

await test("test complet mocké : pull confirmé, mesures, tailles 3/5, rapport stocké, exports", async () => {
  const pulls = [];
  const measured = [];
  const events = [];
  LT.setLoadTestDeps({
    hardware: async () => fakeHw(36),
    ollama: fakeOllama(["qwen3:8b"]),
    measure: async (_p, model) => (measured.push(model), { model, tokensPerSec: 30, promptTokensPerSec: 400, loadSec: 2.1, memoryGB: 6.2, vramGB: 6.2 }),
    pull: async (_p, model, onProgress) => {
      pulls.push(model);
      onProgress(50, "downloading");
      onProgress(100, "success");
    },
    runSize: async (scenarios, config, onUpdate) => {
      const batch = `b${config.teamSize}`;
      onUpdate(`${batch}-r`, { phase: "planning" });
      onUpdate(`${batch}-r`, { phase: "build" });
      await new Promise((r) => setTimeout(r, 30));
      onUpdate(`${batch}-r`, { status: "done", phase: "" });
      const slow = config.teamSize === 5 ? 1.4 : 1;
      return { batch, runs: scenarios.map((s) => fakeRun(batch, s, fakeResult({ buildMs: 240000 * slow, teamSize: config.teamSize }))) };
    },
  });
  const { id, plan, finished } = await LT.startLoadTest({ sizes: [3, 5], quick: true, models: { lead: "qwen3:14b", builder: "qwen3:8b" }, confirmPulls: true, sampleMs: 10, onProgress: (e) => events.push(e) });
  assert.ok(id && LT.loadTestBusy());
  assert.equal(plan.pulls[0].model, "qwen3:14b");
  const report = await finished;
  assert.equal(LT.loadTestBusy(), false);
  assert.deepEqual(pulls, ["qwen3:14b"]);
  assert.deepEqual(measured, ["qwen3:8b", "qwen3:14b"], "mesure de l'installé, puis du modèle téléchargé");
  assert.equal(report.status, "done");
  assert.equal(report.pulls[0].status, "done");
  assert.deepEqual(report.rows.map((r) => r.size), [3, 5]);
  assert.equal(report.rows[0].tokensPerSec, 20); // 12000 tokens / 600 s of model time
  assert.equal(report.rows[0].throughput, 40); // 12000 tokens / 300 s
  assert.ok(report.rows[0].peakMemGB > 0, "échantillonnage mémoire");
  assert.equal(report.recommendation.size, 3);
  const st = LT.loadTestStatus();
  assert.equal(st.busy, false);
  assert.ok(st.current.stages.every((s) => ["done", "skipped"].includes(s.status)), JSON.stringify(st.current.stages));
  assert.ok(events.some((e) => e.type === "sample") && events.some((e) => e.type === "stage" && e.stage.id === "pulls") && events.at(-1).type === "done");
  const listed = LT.listLoadTestReports().find((r) => r.id === id);
  assert.deepEqual(listed.sizes, [3, 5]);
  assert.equal(listed.recommended, 3);
  assert.equal(JSON.parse(LT.loadTestReport(id, "json")).id, id);
  const md = LT.loadTestReport(id, "markdown");
  assert.match(md, /Taille d'équipe recommandée sur cette machine : 3 agents/);
  assert.match(md, /\| 5 \| qwen3:14b \/ qwen3:8b \| done \|/);
  assert.match(md, /Recommandés non installés : /);
  await LT.deleteLoadTestReport(id);
  assert.equal(LT.loadTestReport(id), null);
});

await test("rapport sur résultats fictifs : règle de recommandation", () => {
  const usage = (peakModelMemGB) => ({ samples: 3, peakMemGB: 17.9, avgMemGB: 17, peakModelMemGB, avgCpuPct: 40, peakCpuPct: 90, peakLoad1: 6 });
  const size = (n, o = {}, mem = 6, status = "done") => ({ size: n, batch: `b${n}`, parallel: 1, leadModel: "a", builderModel: "b", status, runs: [], totals: { ...fakeResult(), ...o }, usage: usage(mem), started_at: 0, ended_at: 0 });
  const build = (sizes, ram = 36) =>
    LT.buildLoadTestReport({ id: "x", status: "done", created_at: 0, ended_at: 1, hardware: fakeHw(ram), measures: [], plan: { picks: LT.pickRoleModels(LT.roleLibrary(fakeHw(ram), 16384, []).recs, assess(fakeHw(ram), 16384, []), "recommended"), missing: [], pulls: [], scenarios: [{ id: "library", name: "" }], rigor: "standard", quick: false, ollama: { available: true, installed: [] } }, sizes });
  // 5 is fastest but 3 is within 10 % → 3 preferred.
  assert.equal(build([size(3, { buildMs: 250000 }), size(5, { buildMs: 230000 }), size(8, { buildMs: 400000 })]).recommendation.size, 3);
  // 5 clearly faster → 5.
  assert.equal(build([size(3, { buildMs: 500000 }), size(5, { buildMs: 200000 }), size(8, { buildMs: 210000 })]).recommendation.size, 5);
  // 8 is fastest but its success rate is 20 points lower → excluded.
  assert.equal(build([size(3, { buildMs: 500000 }), size(5, { buildMs: 400000 }), size(8, { buildMs: 100000, passed: 4 })]).recommendation.size, 5);
  // 5 needs more model memory than the machine can give models (36 × 0.67 ≈ 24 GB) → excluded; total RAM use is not a criterion.
  assert.equal(build([size(3, { buildMs: 500000 }), size(5, { buildMs: 100000 }, 26)]).recommendation.size, 3);
  // Too many model errors → excluded; nothing eligible → null.
  const none = build([size(3, { modelErrors: 20 })]);
  assert.equal(none.recommendation.size, null);
  assert.equal(build([size(3, {}, 20, "stopped")]).recommendation.size, null);
  assert.equal(none.recommendation.rule.length, 4);
});

await test("arrêt propre pendant le projet test", async () => {
  let stopped = false;
  let release;
  LT.setLoadTestDeps({
    hardware: async () => fakeHw(36),
    ollama: fakeOllama(["qwen3:8b"]),
    measure: async (_p, model) => ({ model, tokensPerSec: 30, loadSec: 1 }),
    stopBench: () => ((stopped = true), release?.()),
    runSize: async (scenarios, config) => {
      await new Promise((r) => (release = r));
      return { batch: `s${config.teamSize}`, runs: scenarios.map((s) => fakeRun(`s${config.teamSize}`, s, fakeResult({ passed: 1 }), "stopped")) };
    },
  });
  const { id, finished } = await LT.startLoadTest({ sizes: [3, 5, 8], quick: true, models: "installed", sampleMs: 10 });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(LT.loadTestStatus().current.currentSize, 3);
  assert.equal(LT.stopLoadTest(), true);
  const report = await finished;
  assert.ok(stopped, "stopBench appelé");
  assert.equal(report.status, "stopped");
  assert.deepEqual(report.rows.map((r) => r.size), [3], "les tailles suivantes ne démarrent pas");
  assert.equal(report.recommendation.size, null);
  const stages = Object.fromEntries(LT.loadTestStatus().current.stages.map((s) => [s.id, s.status]));
  assert.equal(stages.project, "stopped");
  assert.equal(stages.report, "done");
  assert.equal(db().prepare("SELECT status FROM loadtest_runs WHERE id = ?").get(id).status, "stopped");
  assert.equal(LT.stopLoadTest(), false, "rien à arrêter");
});

await test("pullModel / measureModel : NDJSON et timings Ollama (fetch simulé, aucun téléchargement)", async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push([String(url), init?.body ? JSON.parse(init.body) : null]);
    if (String(url).endsWith("/api/pull"))
      return new Response(['{"status":"pulling manifest"}', '{"status":"downloading","total":200,"completed":50}', '{"status":"downloading","total":200,"completed":200}\n{"status":"success"}', ""].join("\n"));
    if (String(url).endsWith("/api/generate"))
      return Response.json(init.body.includes("prompt") ? { eval_count: 160, eval_duration: 4e9, prompt_eval_count: 30, prompt_eval_duration: 0.1e9, load_duration: 2.5e9, total_duration: 7e9 } : {});
    if (String(url).endsWith("/api/ps")) return Response.json({ models: [{ name: "qwen3:8b", size: 6 * GB, size_vram: 5 * GB }] });
    throw new Error(`unexpected ${url}`);
  };
  try {
    const progress = [];
    await LT.pullModel(provider, "qwen3:8b", (pct, status) => progress.push([pct, status]));
    assert.deepEqual(progress, [[undefined, "pulling manifest"], [25, "downloading"], [100, "downloading"], [undefined, "success"]]);
    const m = await LT.measureModel(provider, "qwen3:8b", { cold: true });
    assert.deepEqual(m, { model: "qwen3:8b", tokensPerSec: 40, promptTokensPerSec: 300, loadSec: 2.5, totalSec: 7, memoryGB: 6, vramGB: 5 });
    assert.equal(calls.filter(([u]) => u.endsWith("/api/generate"))[0][1].keep_alive, 0, "déchargé avant la mesure à froid");
    globalThis.fetch = async () => new Response('{"error":"pull model manifest: file does not exist"}\n');
    await assert.rejects(LT.pullModel(provider, "nope", () => {}), /file does not exist/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

LT.setLoadTestDeps();
console.log(failed ? `\n${failed} test(s) en échec` : "\nTous les tests passent");
process.exit(failed ? 1 : 0);
