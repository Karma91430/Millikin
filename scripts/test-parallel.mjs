// Tests of the parallel mode (src/lib/concurrency.ts, parallel.ts, parallelBench.ts) without Next, GPU or real model:
// provider semaphore, fan-out, file claims, mode off = as before, automatic limits, calibration probe, sweep
// computations, and end to end against a FAKE OpenAI-compatible server started here (simulated latency and
// capacity, it counts the requests it serves at the same time).
// Usage: MILLIKIN_DATA_DIR=/a/scratch/folder node scripts/test-parallel.mjs
//        … node scripts/test-parallel.mjs --real-quick [slug/model]   tiny real sweep (N=2, levels 1 and 2) on a local model
// (Node 22.18+; without MILLIKIN_DATA_DIR a temporary folder is used, never the real data.)
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
if (!process.env.MILLIKIN_DATA_DIR) process.env.MILLIKIN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "millikin-parallel-"));
console.log(`data: ${process.env.MILLIKIN_DATA_DIR}`);

const SRC = pathToFileURL(path.join(root, "src")).href + "/";
const candidates = (spec) => {
  if (spec.startsWith("@/")) spec = SRC + spec.slice(2);
  const bare = (spec.startsWith(".") || spec.startsWith("file:")) && !/\.[cm]?[jt]sx?$/.test(spec);
  return bare ? [".ts", ".tsx", "/index.ts"].map((ext) => spec + ext) : [spec];
};
module.registerHooks({
  resolve(spec, ctx, next) {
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
const C = await lib("concurrency.ts");
const P = await lib("parallel.ts");
const PB = await lib("parallelBench.ts");
const { runConcurrency, peakOverlap, applyEvent, emptyTrace } = await lib("trace.ts");
const { db, upsert, list, get, setSettings, newId } = await lib("db.ts");
const { runAgent, teamRuntime } = await lib("orchestrator.ts");
const { startChainRun } = await lib("taskrun.ts");
const { ensureBenchTeam } = await lib("bench.ts");
const { parallelScenario } = await lib("benchScenarios.ts");

// Tiny real sweep on a local model (Ollama must be running; nothing is pulled).
if (process.argv.includes("--real-quick")) {
  const model = process.argv[process.argv.indexOf("--real-quick") + 1];
  const t0 = Date.now();
  const { plan, finished } = await PB.startParallelSweep({
    preset: "quick",
    n: 2,
    levels: [1, 2],
    model: model && !model.startsWith("--") ? model : undefined,
    record: false,
    onProgress: (e) => e.type !== "sample" && console.log(`[${Math.round((Date.now() - t0) / 1000)} s]`, JSON.stringify(e)),
  });
  console.log(`plan: ${plan.modelName} on ${plan.provider.name} (limit ${plan.providerLimit.value}, ${plan.providerLimit.source}), levels ${plan.levels.join(", ")}`, plan.skipped, plan.warnings);
  const report = await finished;
  console.log(PB.sweepMarkdown(report));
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- fake OpenAI-compatible server

/** Python module matching a parallelism sub-task's spec (so the hidden checks pass). */
function moduleFor(mission) {
  let m;
  if ((m = mission.match(/(affine_\d+)\(x\) renvoie (\d+) \* x \+ (\d+)/))) return `def ${m[1]}(x):\n    if not isinstance(x, int) or isinstance(x, bool):\n        raise TypeError("x")\n    return ${m[2]} * x + ${m[3]}\n`;
  if ((m = mission.match(/(tag_\d+)\(s\)[^"]*"-(\d+)"/))) return `def ${m[1]}(s):\n    return s[::-1].upper() + "-${m[2]}"\n`;
  if ((m = mission.match(/(power_sum_\d+)\(values\).*?puissance (\d+)/))) return `def ${m[1]}(values):\n    return sum(v ** ${m[2]} for v in values)\n`;
  if ((m = mission.match(/(count_\d+)\(text\).*?« (\w) »/))) return `def ${m[1]}(text):\n    return text.lower().count("${m[2]}")\n`;
  if ((m = mission.match(/(clamp_\d+)\(x\).*?\[-(\d+), (\d+)\]/))) return `def ${m[1]}(x):\n    return min(max(x, -${m[2]}), ${m[3]})\n`;
  return "VALUE = 1\n";
}

const fake = { latency: 250, capacity: 64, active: 0, peak: 0, served: 0, aborted: 0, queue: [], log: [] };
const resetFake = (o = {}) => Object.assign(fake, { active: 0, peak: 0, served: 0, aborted: 0, log: [], bodies: [] }, o);
async function capacitySlot() {
  if (fake.active < fake.capacity) return;
  await new Promise((r) => fake.queue.push(r));
}
function freeSlot() {
  fake.queue.shift()?.();
}

/** What the fake model answers: a fan-out for a lead that has delegate_parallel, file writes for a builder, then a short report. */
function answer(body) {
  const msgs = body.messages ?? [];
  const tools = (body.tools ?? []).map((t) => t.function.name);
  const user = [...msgs].reverse().find((m) => m.role === "user")?.content ?? "";
  if (msgs.some((m) => m.role === "tool")) return { content: "Fichiers : écrits\nCommandes : aucune\nStatut : terminé" };
  if (tools.includes("delegate_parallel")) {
    const tasks = [...user.matchAll(/^\d+\. agent (\S+) · fichiers (\S+), (\S+)\n([\s\S]*?)(?=\n\n\d+\. agent |\s*$)/gm)].map((m) => ({ agent: m[1], files: [m[2], m[3]], mission: m[4] }));
    if (tasks.length) return { calls: [{ name: "delegate_parallel", args: { tasks } }] };
  }
  const part = user.match(/module Python (part_\d+)\.py/)?.[1];
  if (part && tools.includes("write_file"))
    return {
      calls: [
        { name: "write_file", args: { path: `${part}.py`, content: moduleFor(user) } },
        { name: "write_file", args: { path: `tests/test_${part}.py`, content: `import unittest\nimport ${part}\n\n\nclass T(unittest.TestCase):\n    def test_import(self):\n        self.assertTrue(${part})\n` } },
      ],
    };
  if (tools.includes("write_file")) return { calls: [{ name: "write_file", args: { path: `notes/${newId()}.md`, content: "# Note\n" } }] };
  return { content: "Réponse." };
}

const server = http.createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  if (req.url.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: "fake-model", max_model_len: 32768 }] }));
  if (req.url.endsWith("/metrics")) return res.end(`vllm:num_requests_running 0\nvllm:num_requests_waiting 0\nvllm:cache_config_info{block_size="16",num_gpu_blocks="4096"} 1\n`);
  const body = JSON.parse(raw || "{}");
  fake.bodies?.push({ tools: (body.tools ?? []).map((t) => t.function.name), system: body.messages?.[0]?.content ?? "" });
  let closed = false;
  res.on("close", () => {
    if (res.writableFinished) return;
    closed = true;
    fake.aborted++;
  });
  await capacitySlot();
  fake.active++;
  fake.peak = Math.max(fake.peak, fake.active);
  const t0 = Date.now();
  await sleep(fake.latency);
  fake.active--;
  freeSlot();
  fake.served++;
  fake.log.push([t0, Date.now()]);
  if (closed) return;
  const a = answer(body);
  if (!body.stream) return res.end(JSON.stringify({ choices: [{ message: { content: "1, 2, 3" } }], usage: { prompt_tokens: 20, completion_tokens: 40 } }));
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (j) => res.write(`data: ${JSON.stringify(j)}\n\n`);
  if (a.content) send({ choices: [{ delta: { content: a.content } }] });
  (a.calls ?? []).forEach((c, index) => send({ choices: [{ delta: { tool_calls: [{ index, id: `call_${newId()}`, function: { name: c.name, arguments: JSON.stringify(c.args) } }] } }] }));
  send({ choices: [], usage: { prompt_tokens: 500, completion_tokens: 50 } });
  res.end("data: [DONE]\n\n");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const PORT = server.address().port;

const provider = upsert("providers", { slug: "fake", name: "Faux vLLM", type: "openai", base_url: `http://127.0.0.1:${PORT}/v1`, api_key: "", enabled: true, max_concurrency: 0 });
db().prepare("INSERT OR IGNORE INTO models (id, provider_id, model, label, kind, supports_tools, enabled) VALUES (?,?,?,?,?,1,1)").run(newId(), provider.id, "fake-model", "", "chat");
setSettings({ default_model: "fake/fake-model", parallel_mode: "off", max_concurrent_agents: "auto" });

// ---------------------------------------------------------------- semaphore

await test("sémaphore : jamais plus de K, ordre FIFO, libération sur erreur et sur abandon", async () => {
  const s = new C.Semaphore(3);
  let cur = 0;
  let max = 0;
  const started = [];
  const job = (i) =>
    s.run(async () => {
      started.push(i);
      cur++;
      max = Math.max(max, cur);
      await sleep(20);
      cur--;
      if (i === 4) throw new Error("boom");
      return i;
    });
  const out = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => job(i)));
  assert.equal(max, 3);
  assert.equal(s.peak, 3);
  assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], "FIFO");
  assert.equal(out[4].status, "rejected");
  assert.equal(s.active, 0, "libéré après l'erreur");
  // Abort while waiting: the waiter leaves the queue, the others go on.
  const r1 = await s.acquire();
  const r2 = await s.acquire();
  const r3 = await s.acquire();
  const ctrl = new AbortController();
  const waiting = s.acquire(ctrl.signal);
  const next = s.acquire();
  assert.equal(s.waiting, 2);
  ctrl.abort();
  await assert.rejects(waiting);
  assert.equal(s.waiting, 1);
  r1();
  r1(); // idempotent
  const r4 = await next;
  assert.equal(s.active, 3);
  [r2, r3, r4].forEach((r) => r());
  assert.equal(s.active, 0);
  await assert.rejects(s.acquire(AbortSignal.abort()));
  // A lower limit applies to the next grants.
  s.setLimit(1);
  const a = await s.acquire();
  let got = false;
  s.acquire().then((r) => ((got = true), r()));
  await sleep(5);
  assert.equal(got, false);
  a();
  await sleep(5);
  assert.equal(got, true);
});

await test("limite par fournisseur : priorité manuel > mesuré > sondé > estimé > défaut, réversible", () => {
  const p = upsert("providers", { slug: "prio", name: "Prio", type: "openai", base_url: "http://127.0.0.1:1/v1", enabled: false, max_concurrency: 0 });
  assert.deepEqual([C.providerLimit(p).value, C.providerLimit(p).source], [4, "default"]);
  C.saveAutoLimit(p.id, "", "estimated", 12, "12 : estimé");
  assert.equal(C.providerLimit(p, "m").source, "estimated");
  C.saveAutoLimit(p.id, "m", "probed", 24, "24 : sondé");
  assert.deepEqual([C.providerLimit(p, "m").value, C.providerLimit(p, "m").source], [24, "probed"]);
  assert.equal(C.providerLimit(p, "autre").source, "estimated", "la sonde vaut pour son modèle");
  C.saveAutoLimit(p.id, "m", "measured", 16, "16 : balayage");
  assert.deepEqual([C.providerLimit(p, "m").value, C.providerLimit(p, "m").source], [16, "measured"]);
  assert.deepEqual([C.providerLimit({ ...p, max_concurrency: 3 }, "m").value, C.providerLimit({ ...p, max_concurrency: 3 }, "m").source], [3, "manual"]);
  C.clearAutoLimit(p.id, { source: "measured" });
  assert.equal(C.providerLimit(p, "m").source, "probed");
  C.clearAutoLimit(p.id);
  assert.equal(C.providerLimit(p, "m").source, "default");
  assert.equal(C.providerLimit({ type: "ollama", id: "x" }).value, 2);
});

// ---------------------------------------------------------------- file claims, fan-out

await test("isolation : périmètres déclarés disjoints, réservation au premier écrit, conflits comptés, libération", async () => {
  const claims = new C.FileClaims();
  assert.match(claims.declare([{ owner: "1", label: "A", files: ["src/a.py"] }, { owner: "2", label: "B", files: ["./src/a.py"] }]).join(), /src\/a.py \(A et B\)/);
  assert.match(claims.declare([{ owner: "1", label: "A", files: ["src/"] }, { owner: "2", label: "B", files: ["src/b.py"] }]).join(), /A et B/, "un dossier couvre ses fichiers");
  assert.deepEqual(claims.declare([{ owner: "1", label: "A", files: ["a.py"] }, { owner: "2", label: "B", files: ["b.py"] }]), []);
  assert.equal(claims.check("1", "A", "a.py"), null);
  assert.match(claims.check("2", "B", "a.py"), /réservé par A/);
  assert.equal(claims.check("1.1", "A1", "a.py"), null, "un sous-agent écrit dans le périmètre de sa tâche");
  assert.equal(claims.check("2", "B", "free.txt"), null);
  assert.match(claims.check("1", "A", "free.txt"), /réservé par B/, "premier arrivé");
  assert.match(claims.check("", "lead", "b.py"), /réservé/, "le lead attend la fin de l'éventail");
  assert.equal(claims.conflicts.length, 3);
  claims.release(["1", "2"]);
  assert.equal(claims.check("", "lead", "a.py"), null, "libéré à la fin");
  // guardWrites: refused before the tool runs, other tools untouched.
  const c2 = new C.FileClaims();
  c2.declare([{ owner: "1", label: "A", files: ["x.py"] }]);
  let ran = 0;
  const impl = async () => (ran++, "Fichier écrit : y");
  assert.match(await C.guardWrites("edit_files", impl, c2, "2", "B")({ edits: [{ path: "x.py" }] }), /réservé par A/);
  assert.equal(ran, 0);
  assert.equal(await C.guardWrites("read_file", impl, c2, "2", "B")({ path: "x.py" }), "Fichier écrit : y");
  assert.equal(C.guardWrites("write_file", impl, undefined, "", "B"), impl, "sans éventail : outil inchangé");
});

await test("éventail : sous-agents lancés en même temps, agrégation, échec partiel, refus des doublons, annulation", async () => {
  const starts = [];
  const tasks = [0, 1, 2, 3].map((i) => ({ agent: `a${i}`, mission: `m${i}`, files: [`f${i}.py`] }));
  const out = await C.fanOut(tasks, {
    claims: new C.FileClaims(),
    parentOwner: "",
    runOne: async (t, owner) => {
      starts.push(Date.now());
      await sleep(60);
      if (t.agent === "a1") throw new Error("plantage");
      if (t.agent === "a2") return "Erreur chez a2 : modèle injoignable";
      return `fait par ${owner}`;
    },
  });
  assert.ok(Math.max(...starts) - Math.min(...starts) < 30, "lancés ensemble");
  assert.deepEqual(out.results.map((r) => r.ok), [true, false, false, true]);
  assert.equal(out.results[3].output, "fait par 4");
  const text = C.fanOutSummary(out.results, 4);
  assert.match(text, /2 réussie\(s\), 2 en échec/);
  assert.match(text, /plantage/);
  assert.match(text, /fait par 1/);
  const dup = await C.fanOut([{ agent: "a", mission: "", files: ["x.py"] }, { agent: "b", mission: "", files: ["x.py"] }], { claims: new C.FileClaims(), parentOwner: "", runOne: async () => "" });
  assert.match(dup.refused, /x.py/);
  const ctrl = new AbortController();
  const p = C.fanOut(tasks, { claims: new C.FileClaims(), parentOwner: "", signal: ctrl.signal, runOne: () => new Promise((_, rej) => ctrl.signal.addEventListener("abort", () => rej(new Error("Arrêtée")))) });
  setTimeout(() => ctrl.abort(), 20);
  await assert.rejects(p, /Arrêtée/);
});

// ---------------------------------------------------------------- automatic limits

const hw = (o) => ({ gpus: [], modelMemoryGB: 12, ramGB: 18, unified: true, acceleration: "metal", cores: 12, ...o });
await test("calcul auto : Mac 18 Go + Ollama, VM 8×H100 + vLLM, VM CPU seule, API cloud ; plafond OLLAMA_NUM_PARALLEL", () => {
  const mac = hw({ modelMemoryGB: 18 * 0.67 });
  const m1 = P.estimateCapacity({ type: "ollama", local: true, hw: mac, model: "qwen3:8b", numCtx: 16384, server: { reachable: true, ollama: {} } });
  // (12.06 − 6.12 Go de poids) / 1.7 Go de cache KV = 3 places mémoire ; plafond Ollama par défaut 1 (moins de 4 places).
  assert.equal(m1.value, 1, m1.detail);
  assert.equal(m1.suggestion, "OLLAMA_NUM_PARALLEL=3");
  assert.match(m1.detail, /mémoire unifiée 18 Go.*modèle 6.1 Go.*cache KV ~1.7 Go/);
  for (const np of [1, 2, 8]) {
    const v = P.estimateCapacity({ type: "ollama", local: true, hw: mac, model: "qwen3:8b", numCtx: 16384, server: { reachable: true, ollama: { numParallel: np, from: "env" } } }).value;
    assert.ok(v <= np && v <= 3, `plafond ${np} → ${v}`);
  }
  const h100 = hw({ unified: false, acceleration: "cuda", ramGB: 2048, cores: 224, gpus: Array.from({ length: 8 }, () => ({ name: "NVIDIA H100 80GB HBM3", vramGB: 80, kind: "nvidia" })), modelMemoryGB: 640 * 0.92 });
  const v1 = P.estimateCapacity({ type: "openai", local: true, hw: h100, model: "Qwen/Qwen3-30B-A3B", numCtx: 16384, server: { reachable: true, vllm: { metrics: true, kvTokens: 4096 * 160, maxModelLen: 40960 } } });
  assert.equal(v1.value, 40, v1.detail);
  assert.match(v1.detail, /8 GPU × 80 Go.*modèle 60.5 Go.*vLLM signale un cache KV de 655360 tokens/);
  const v2 = P.estimateCapacity({ type: "openai", local: true, hw: h100, model: "Qwen/Qwen3-30B-A3B", numCtx: 16384, server: { reachable: true, vllm: { metrics: false } } });
  assert.equal(v2.value, 128, "sans métriques : par la mémoire GPU, plafonné à 128");
  const cpu = hw({ unified: false, acceleration: "cpu", ramGB: 32, modelMemoryGB: 19.2, cores: 16 });
  const c1 = P.estimateCapacity({ type: "ollama", local: true, hw: cpu, model: "qwen3:8b", numCtx: 16384, server: { reachable: true, ollama: {} } });
  assert.ok(c1.value <= 2 && !c1.suggestion, c1.detail);
  assert.equal(P.estimateCapacity({ type: "openai", local: false, numCtx: 16384 }).value, 4);
  assert.equal(P.estimateCapacity({ type: "claude-code", local: true, numCtx: 16384 }).value, 2);
  assert.equal(P.estimateCapacity({ type: "openai", local: true, hw: hw({ unified: false, acceleration: "cuda" }), model: "x", numCtx: 16384, server: { reachable: true, vllm: { metrics: false } } }).value, 8, "rien de connu : 8");
  const mx = P.parseVllmMetrics(`# HELP x\nvllm:num_requests_running{model_name="m"} 3.0\nvllm:num_requests_waiting{model_name="m"} 1.0\nvllm:kv_cache_usage_perc{model_name="m"} 0.25\nvllm:cache_config_info{block_size="16",gpu_memory_utilization="0.9",num_gpu_blocks="1000"} 1.0\n`);
  assert.deepEqual(mx, { metrics: true, running: 3, waiting: 1, cacheUsage: 0.25, kvTokens: 16000 });
});

await test("calcul auto stocké (estimé) via autoEstimate, serveur interrogé (/v1/models, /metrics)", async () => {
  const info = await P.serverInfo(provider);
  assert.equal(info.vllm.maxModelLen, 32768);
  assert.equal(info.vllm.kvTokens, 65536);
  const out = await P.autoEstimate({ providerId: provider.id, deps: { hardware: async () => hw({ unified: false, acceleration: "cuda", gpus: [{ name: "H100", vramGB: 80, kind: "nvidia" }], modelMemoryGB: 73 }) } });
  assert.equal(out[0].estimate.value, 4, out[0].estimate.detail); // 65536 tokens / 16384
  assert.equal(C.providerLimit(get("providers", provider.id), "fake-model").source, "estimated");
});

// ---------------------------------------------------------------- probe

await test("sonde de calibration : trouve le plafond de capacité du serveur (8), puis 16", async () => {
  resetFake({ capacity: 8, latency: 150 });
  const r = await P.probeProvider(get("providers", provider.id), "fake-model", { maxLevel: 64 });
  console.log(`  paliers : ${r.levels.map((l) => `${l.c}→${l.throughput} tok/s p95 ${l.p95} ms`).join(" · ")}`);
  assert.equal(r.chosen, 8, r.detail);
  assert.ok(r.levels.length <= 5, "s'arrête au plateau");
  assert.deepEqual([C.providerLimit(get("providers", provider.id), "fake-model").value, C.providerLimit(get("providers", provider.id), "fake-model").source], [8, "probed"]);
  resetFake({ capacity: 64, latency: 150 });
  const r2 = await P.probeProvider(get("providers", provider.id), "fake-model", { maxLevel: 16 });
  assert.equal(r2.chosen, 16);
});

// ---------------------------------------------------------------- pure sweep parts

await test("calculs : p95, chevauchements, speedup/efficacité, règle de recommandation, plan des paliers", () => {
  assert.equal(P.percentile([5, 1, 3, 2, 4], 50), 3);
  assert.equal(P.percentile(Array.from({ length: 100 }, (_, i) => i + 1), 95), 95);
  assert.equal(P.percentile([], 95), 0);
  assert.equal(peakOverlap([[0, 10], [5, 15], [9, 12], [15, 20]]), 3);
  assert.equal(peakOverlap([[0, 5], [5, 10]]), 1, "fin puis début au même instant");
  const lvl = (c, durationMs, o = {}) => ({ c, status: "done", durationMs, modelCalls: 100, promptTokens: 0, completionTokens: 10000, modelErrors: 0, timeouts: 0, failedAgents: 0, latencyP50: 1, latencyP95: 2, peakCalls: c, conflicts: 0, passed: 9, total: 9, usage: {}, ...o });
  const rows = PB.sweepRows([lvl(1, 80000), lvl(2, 41000), lvl(4, 22000), lvl(8, 13000), lvl(16, 9000)]);
  assert.deepEqual(rows.map((r) => r.speedup), [1, 1.95, 3.64, 6.15, 8.89]);
  assert.deepEqual(rows.map((r) => r.efficiency), [1, 0.98, 0.91, 0.77, 0.56]);
  assert.equal(rows[0].throughput, 125);
  assert.equal(PB.recommendConcurrency(rows).concurrency, 8, "16 sous 60 % d'efficacité");
  const errs = PB.sweepRows([lvl(1, 80000), lvl(2, 41000), lvl(4, 22000, { modelErrors: 10 })]);
  assert.equal(PB.recommendConcurrency(errs).concurrency, 2, "hausse d'erreurs exclue");
  const worse = PB.sweepRows([lvl(1, 80000), lvl(2, 41000, { passed: 6 })]);
  assert.equal(PB.recommendConcurrency(worse).concurrency, 1, "baisse de réussite exclue");
  assert.equal(PB.recommendConcurrency(PB.sweepRows([lvl(2, 1000)])).concurrency, null, "sans palier 1");
  assert.equal(PB.recommendConcurrency(rows).rule.length, 3);
  const plan = PB.planLevels([64, 2, 8, 32, 16, 4], 32, 16);
  assert.deepEqual(plan.kept, [1, 2, 4, 8, 16]);
  assert.deepEqual(plan.skipped.map((s) => s.level), [32, 64]);
  assert.match(plan.skipped[0].reason, /limite du fournisseur/);
  assert.match(PB.planLevels([64], 32, 128).skipped[0].reason, /au plus 32 sous-tâches/);
  const sc = parallelScenario(32);
  assert.equal(sc.subtasks.length, 32);
  assert.equal(new Set(sc.subtasks.flatMap((s) => [s.file, s.test])).size, 64, "fichiers tous distincts");
  assert.equal(sc.checks.length, 33);
  // Trace: peaks of agents and model calls.
  let t = emptyTrace();
  const ev = (e) => (t = applyEvent(t, e));
  ev({ type: "agent_start", callId: "L", agentId: "lead", parentCallId: null, input: "" });
  ev({ type: "tool_call", callId: "L", toolCallId: "d", name: "delegate_parallel", args: {} });
  ev({ type: "agent_start", callId: "A", agentId: "b", parentCallId: "L", input: "" });
  ev({ type: "agent_start", callId: "B", agentId: "b", parentCallId: "L", input: "" });
  ev({ type: "llm", callId: "A", model: "m", promptTokens: 1, completionTokens: 1, ms: 1000 });
  ev({ type: "llm", callId: "B", model: "m", promptTokens: 1, completionTokens: 1, ms: 1000 });
  const cc = runConcurrency(t);
  assert.equal(t.calls.L.status, "waiting");
  assert.deepEqual(cc.active.map((c) => c.callId), ["A", "B"]);
  assert.equal(cc.peakAgents, 2);
  assert.equal(cc.peakModelCalls, 2);
});

// ---------------------------------------------------------------- end to end with the fake provider

await test("de bout en bout : balayage N=8, paliers 1/2/8 → ~8 appels simultanés et accélération (faux fournisseur)", async () => {
  resetFake({ capacity: 64, latency: 300 });
  const peaks = [];
  const { plan, finished } = await PB.startParallelSweep({
    model: "fake/fake-model",
    n: 8,
    levels: [2, 8],
    sampleMs: 500,
    onProgress: (e) => {
      if (e.type === "level" && e.status === "running") fake.peak = 0;
      if (e.type === "level" && e.status !== "running") peaks.push([e.c, fake.peak]);
    },
  });
  assert.deepEqual(plan.levels, [1, 2, 8]);
  assert.equal(plan.providerLimit.value, 16);
  const r = await finished;
  for (const x of r.rows) console.log(`  c=${x.c} : ${x.durationMs} ms, speedup ×${x.speedup}, efficacité ${Math.round(x.efficiency * 100)} %, pic ${x.peakCalls} appels (serveur : ${peaks.find((p) => p[0] === x.c)?.[1]}), ${x.modelCalls} appels, p50 ${x.latencyP50} ms / p95 ${x.latencyP95} ms, ${x.throughput} tok/s, ${x.passed}/${x.total} vérifications, conflits ${x.conflicts}`);
  assert.equal(r.status, "done");
  const by = Object.fromEntries(r.rows.map((x) => [x.c, x]));
  assert.ok(by[1].peakCalls === 1 && peaks.find((p) => p[0] === 1)[1] === 1, "séquentiel");
  assert.ok(by[8].peakCalls >= 7 && peaks.find((p) => p[0] === 8)[1] >= 7, `≈8 simultanés (rapport ${by[8].peakCalls})`);
  assert.ok(by[8].speedup >= 4, `accélération ${by[8].speedup}`);
  assert.ok(r.rows.every((x) => x.passed === x.total && x.conflicts === 0 && x.modelErrors === 0), "vérifications cachées réussies");
  assert.equal(by[8].modelCalls, 16);
  assert.ok(by[8].latencyP95 < 1000, "la latence par appel exclut l'attente");
  assert.equal(r.recommendation.concurrency, 8);
  assert.ok(r.recorded);
  assert.deepEqual([C.providerLimit(get("providers", provider.id), "fake-model").value, C.providerLimit(get("providers", provider.id), "fake-model").source], [8, "measured"]);
  const md = PB.parallelSweepReport(r.id, "markdown");
  assert.match(md, /Concurrence optimale sur ce fournisseur : 8/);
  assert.equal(PB.planParallelSweep({ model: "fake/fake-model", n: 16, levels: [16] }).levels.at(-1), 16, "la valeur mesurée ne plafonne pas le balayage suivant");
  assert.match(md, /\| 8 \| done \|/);
  assert.equal(PB.listParallelSweeps()[0].recommended, 8);
  await PB.deleteParallelSweep(r.id);
  assert.equal(PB.parallelSweepReport(r.id), null);
  assert.equal(list("projects").filter((p) => p.bench === `parallel:${r.id}`).length, 0);
});

await test("mode lead : le lead lance l'éventail avec delegate_parallel (paliers 1 et 4), sans interblocage à 1", async () => {
  resetFake({ capacity: 64, latency: 150 });
  const { finished } = await PB.startParallelSweep({ model: "fake/fake-model", n: 4, levels: [4], mode: "lead", sampleMs: 500, record: false });
  const r = await finished;
  for (const x of r.rows) console.log(`  c=${x.c} : ${x.durationMs} ms, pic ${x.peakCalls}, ${x.passed}/${x.total}`);
  assert.equal(r.status, "done");
  assert.ok(r.rows.every((x) => x.passed === x.total), "les 4 modules écrits via le lead");
  assert.ok(r.rows.find((x) => x.c === 4).peakCalls >= 3);
  assert.equal(r.rows.find((x) => x.c === 1).peakCalls, 1, "lead en pause pendant l'éventail : un seul agent actif");
  await PB.deleteParallelSweep(r.id);
});

/** A small project with the bench team (lead → builder) and parallel settings. */
function smallProject(parallel) {
  const { leadIds, builderIds } = ensureBenchTeam(3);
  const dir = fs.mkdtempSync(path.join(process.env.MILLIKIN_DATA_DIR, "proj-"));
  return upsert("projects", { name: `p-${newId()}`, description: "", path: dir, team: { agent_ids: [leadIds[0], builderIds[0]], entry_ids: [leadIds[0]], links: [{ from: leadIds[0], to: builderIds[0] }], clarify: false, concert: false, layout: {} }, modules: ["board"], rigor: "prototype", parallel });
}

await test("plafond d'agents du projet : 6 sous-agents en éventail, maxConcurrentAgents=2 → 2 appels simultanés", async () => {
  resetFake({ capacity: 64, latency: 200 });
  const proj = smallProject({ mode: "on", max_agents: 2 });
  const team = teamRuntime(proj.team);
  const builder = team.agents.get(proj.team.agent_ids[1]);
  const ctx = { workspace: proj.path, projectId: proj.id, team: [...team.agents.values()] };
  const sc = parallelScenario(6);
  const out = await C.fanOut(
    sc.subtasks.map((s) => ({ agent: "b", mission: s.mission, files: [s.file, s.test] })),
    { claims: new C.FileClaims(), parentOwner: "", runOne: (t, owner) => runAgent({ agent: builder, input: t.mission, team, depth: 1, emit: () => {}, ctx, phase: "execution", claimOwner: owner }) },
  );
  assert.ok(out.results.every((r) => r.ok));
  assert.equal(fake.peak, 2);
  assert.equal(P.parallelFor(proj.id).maxAgents, 2);
});

await test("mode désactivé = comme avant : pas de delegate_parallel ni de consigne, chaîne à 2 tickets ; activé : chaîne à maxConcurrentAgents", async () => {
  // Prompt and tools seen by the model for the lead.
  const capture = async (proj) => {
    const team = teamRuntime(proj.team);
    const lead = team.agents.get(proj.team.entry_ids[0]);
    resetFake({ latency: 20 });
    await runAgent({ agent: lead, input: "Bonjour", team, phase: "execution", emit: () => {}, ctx: { workspace: proj.path, projectId: proj.id, team: [...team.agents.values()] } });
    return fake.bodies[0];
  };
  const off = await capture(smallProject({}));
  assert.ok(off.tools.includes("ask_agent") && !off.tools.includes("delegate_parallel"));
  assert.ok(!off.system.includes("Mode parallèle"));
  const on = await capture(smallProject({ mode: "on", max_agents: 3 }));
  assert.ok(on.tools.includes("delegate_parallel") && on.tools.includes("ask_agent"));
  assert.match(on.system, /au plus 3 agents à la fois/);
  // Chains: 6 independent tickets.
  const chainPeak = async (parallel) => {
    const proj = smallProject(parallel);
    for (let i = 0; i < 6; i++) upsert("tasks", { project_id: proj.id, title: `Note ${i}`, description: "Écrire une note.", status: "todo", assignee_id: proj.team.agent_ids[1], depends_on: [] });
    resetFake({ capacity: 64, latency: 250 });
    const run = startChainRun(proj.id);
    await run.finished;
    assert.equal(list("tasks").filter((t) => t.project_id === proj.id && t.status === "done").length, 6, "tickets validés");
    return fake.peak;
  };
  assert.equal(await chainPeak({}), 2, "mode désactivé : 2 tickets à la fois, comme avant");
  assert.equal(await chainPeak({ mode: "on", max_agents: 4 }), 4, "mode activé : 4 tickets à la fois");
});

await test("un balayage peut dépasser la limite mesurée précédemment (16 > 8) sans la changer", async () => {
  resetFake({ capacity: 64, latency: 200 });
  const { plan, finished } = await PB.startParallelSweep({ model: "fake/fake-model", n: 16, levels: [16], sampleMs: 500, record: false, onProgress: (e) => e.type === "level" && e.status === "running" && (fake.peak = 0) });
  assert.deepEqual(plan.levels, [1, 16]);
  const r = await finished;
  assert.ok(r.rows.find((x) => x.c === 16).peakCalls >= 15, `pic ${r.rows.find((x) => x.c === 16).peakCalls}`);
  assert.equal(C.providerLimit(get("providers", provider.id), "fake-model").value, 8, "limite mesurée inchangée (record: false)");
  await PB.deleteParallelSweep(r.id);
});

await test("arrêt : stopParallelSweep annule tous les sous-agents en vol, rapport « stopped »", async () => {
  resetFake({ capacity: 64, latency: 3000 });
  const t0 = Date.now();
  const { finished } = await PB.startParallelSweep({ model: "fake/fake-model", n: 6, levels: [1, 6], sampleMs: 500, record: false });
  await sleep(400);
  assert.ok(PB.parallelSweepBusy());
  assert.equal(PB.stopParallelSweep(), true);
  const r = await finished;
  assert.equal(r.status, "stopped");
  assert.ok(Date.now() - t0 < 2500, `arrêt rapide (${Date.now() - t0} ms)`);
  assert.deepEqual(r.rows.map((x) => x.c), [1], "les paliers suivants ne démarrent pas");
  await sleep(50);
  assert.ok(fake.aborted >= 1, "requête en vol coupée");
  assert.equal(PB.stopParallelSweep(), false);
  await PB.deleteParallelSweep(r.id);
});

await test("aperçu : limites effectives avec leur source et leur explication", () => {
  const o = P.concurrencyOverview();
  const f = o.providers.find((p) => p.id === provider.id);
  assert.equal(f.limit.source, "measured");
  assert.ok(f.sources.some((s) => s.source === "probed") && f.sources.some((s) => s.source === "estimated"));
  assert.equal(o.agents.on, false);
  assert.equal(o.agents.maxAgents, 8, "auto : limite du fournisseur du modèle par défaut");
  assert.match(o.agents.detail, /mesurée par balayage/);
});

server.close();
console.log(failed ? `\n${failed} test(s) en échec` : "\nTous les tests passent");
process.exit(failed ? 1 : 0);
