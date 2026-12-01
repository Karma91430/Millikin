// Tests of the `millikin` command, on a throw-away data folder (never data/ or workspace/ of the repository).
// Usage: npm run build:cli && npm run test:cli
//   MILLIKIN_TEST_OLLAMA=1            also chat with the default model through a local Ollama
//   MILLIKIN_TEST_SERVER=<url>        also run commands through a server started on a throw-away data folder
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const bin = path.join(root, "bin", "millikin.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "millikin-cli-test-"));
const env = { ...process.env, MILLIKIN_DATA_DIR: path.join(tmp, "data"), NO_COLOR: "1", MILLIKIN_SERVER: "", MILLIKIN_TOKEN: "", XDG_CONFIG_HOME: path.join(tmp, "config") };
delete env.MILLIKIN_SERVER;

let passed = 0;
let failed = 0;
const run = (args, opts = {}) => {
  const r = spawnSync(process.execPath, [bin, ...args], { env: { ...env, ...opts.env }, cwd: opts.cwd, input: opts.input ?? "", encoding: "utf8", timeout: opts.timeout ?? 120_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`ok    ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}\n      ${e.message.split("\n").join("\n      ")}`);
  }
}
function expect(cond, message) {
  if (!cond) throw new Error(message);
}
const ok = (r, code = 0) => expect(r.code === code, `code ${r.code} (attendu ${code})\nstdout: ${r.out.slice(0, 600)}\nstderr: ${r.err.slice(0, 600)}`);
const json = (r) => {
  ok(r);
  return JSON.parse(r.out);
};

if (!fs.existsSync(path.join(root, "dist", "cli", "millikin.mjs"))) {
  console.error("Construis d'abord la CLI : npm run build:cli");
  process.exit(1);
}

// ---------------------------------------------------------------- help

test("help: overview lists every group, fits in 80 columns", () => {
  const r = run(["help"]);
  ok(r);
  for (const g of ["Discussion", "Projets", "Board (tâches)", "Sprints", "Exécutions", "Agents et équipes", "Modèles et fournisseurs", "Configuration", "Connaissances et compétences", "Système", "Bibliothèque de modèles", "Bench et charge", "Parallélisme", "100 % local", "Options globales"]) expect(r.out.includes(g), `groupe absent : ${g}`);
  const long = r.out.split("\n").filter((l) => [...l].length > 80);
  expect(!long.length, `lignes > 80 colonnes :\n${long.join("\n")}`);
});

test("help: no argument and --help show the overview", () => {
  expect(run([]).out.includes("Usage : millikin"), "millikin seul");
  expect(run(["--help"]).out.includes("Usage : millikin"), "--help");
});

test("help --all and /help unroll topics and every command", () => {
  for (const args of [["help", "--all"], ["/help"]]) {
    const r = run(args);
    ok(r);
    for (const t of ["Concepts", "Modes", "Variables d'environnement", "Démarrer l'app web / déployer", "Codes de sortie", "Setup 100 % vLLM (VM GPU)", "Parallélisme : mode, limites, balayage", "Mode 100 % local", "millikin loadtest parallel run", "millikin task run <tâche>", "millikin serve", "Exemples"]) expect(r.out.includes(t), `${args.join(" ")} : « ${t} » absent`);
    const long = r.out.split("\n").filter((l) => [...l].length > 80);
    expect(!long.length, `lignes > 80 colonnes :\n${long.slice(0, 5).join("\n")}`);
  }
});

test("help: every command and topic has a page", () => {
  const overview = run(["help"]).out;
  const names = [...overview.matchAll(/^ {2}([a-z]+(?: [a-z]+){0,2}) {2,}/gm)].map((m) => m[1]);
  expect(names.length > 60, `seulement ${names.length} commandes trouvées`);
  for (const n of ["models library", "models search", "models recommend", "models missing", "models info", "models sync", "loadtest plan", "loadtest run", "loadtest export", "loadtest parallel plan", "loadtest parallel run", "loadtest parallel rm", "parallel show", "parallel probe", "parallel max", "local status", "local allow"])
    expect(names.includes(n), `absente de l'aperçu : ${n}`);
  for (const n of names) {
    const r = run(["help", ...n.split(" ")]);
    ok(r);
    expect(r.out.trim().length > 0, `aide vide : ${n}`);
  }
  for (const t of ["concepts", "modes", "env", "serve", "vllm", "parallel", "local", "codes"]) ok(run(["help", t]));
  const vllm = run(["help", "vllm"]).out;
  for (const w of ["setup vllm", "parallel auto", "parallel probe", "--preset dgx", "local on", "hfmodels.py download", "hfmodels.py serve", "hfmodels.py smoke"]) expect(vllm.includes(w), `help vllm : « ${w} » absent`);
  for (const t of ["local", "parallel", "codes", "env"]) expect(!run(["help", t]).out.split("\n").some((l) => [...l].length > 80), `help ${t} > 80 colonnes`);
  const r = run(["task", "run", "--help"]);
  ok(r);
  expect(r.out.includes("millikin task run <tâche>") && r.out.includes("Options"), "task run --help");
});

test("help: unknown topic exits 2", () => ok(run(["help", "inexistant"]), 2));

// ---------------------------------------------------------------- basics and exit codes

test("version", () => {
  const r = run(["version"]);
  ok(r);
  expect(/^millikin \d+\.\d+\.\d+ \(Node v\d+/.test(r.out), r.out);
  ok(run(["--version"]));
});

test("exit codes: unknown command 2, unknown option 2, missing argument 2, not found 3", () => {
  ok(run(["frobnicate"]), 2);
  ok(run(["projects", "--nope"]), 2);
  ok(run(["task", "run"]), 2);
  ok(run(["project", "show", "Inexistant"]), 3);
});

test("exit codes: local-only command with --server is 7, server-only without it is 2", () => {
  ok(run(["serve", "--server", "http://127.0.0.1:9"]), 7);
  ok(run(["login"]), 2);
});

test("--server on a closed port exits 6", () => ok(run(["projects", "--server", "http://127.0.0.1:9"]), 6));

test("--json errors are JSON", () => {
  const r = run(["project", "show", "Inexistant", "--json"]);
  ok(r, 3);
  expect(JSON.parse(r.out).code === 3, r.out);
});

// ---------------------------------------------------------------- data

let project;
let t1;
let t2;
test("seeded data: agents, teams, providers, profiles", () => {
  const agents = json(run(["agents", "--json"]));
  expect(agents.length >= 4, "agents de démonstration");
  const teams = json(run(["teams", "--json"]));
  expect(teams.length >= 1, "équipe de démonstration");
  ok(run(["teams", "show", teams[0].id]));
  ok(run(["agents", "show", agents[0].name]));
  expect(json(run(["providers", "--json"])).some((p) => p.slug === "ollama"), "fournisseur ollama");
  expect(json(run(["profiles", "--json"])).some((p) => p.id.startsWith("builtin:")), "profils intégrés");
});

test("settings: set, get, reset", () => {
  ok(run(["settings", "set", "workspace_dir", path.join(tmp, "workspace")]));
  ok(run(["settings", "set", "task_auto_retries", "0"]));
  expect(run(["settings", "get", "task_auto_retries"]).out.trim() === "0", "get");
  ok(run(["settings", "set", "num_ctx", "4096"]));
  ok(run(["settings", "set", "num_ctx", "--reset"]));
  expect(run(["settings", "get", "num_ctx"]).out.trim() === "16384", "reset");
  ok(run(["settings", "get", "inconnu"]), 3);
});

test("project create from a team template and from members", () => {
  const team = json(run(["teams", "--json"]))[0];
  project = json(run(["project", "create", "Démo CLI", "--team", team.name, "-d", "Projet de test", "--json"]));
  expect(project.path.startsWith(tmp), `dossier hors du dossier de test : ${project.path}`);
  expect(fs.existsSync(project.path), "dossier créé");
  const agents = json(run(["agents", "--json"]));
  const p2 = json(run(["project", "create", "Petit projet", "-m", `${agents[0].name},${agents[2].name}`, "-e", agents[0].name, "--rigor", "prototype", "--json"]));
  expect(p2.team.entry_ids.length === 1 && p2.team.agent_ids.length === 2 && p2.rigor === "prototype", JSON.stringify(p2.team));
  ok(run(["project", "create", "Sans équipe"]), 2);
  ok(run(["project", "delete", p2.id]), 2); // no --yes on a non-interactive input
  ok(run(["project", "delete", p2.id, "--yes"]));
  expect(json(run(["projects", "--json"])).length === 1, "un seul projet restant");
});

test("tasks: create, list with filters, set, status, dependencies", () => {
  const dev = json(run(["agents", "--json"])).find((a) => project.team.agent_ids.includes(a.id) && !project.team.entry_ids.includes(a.id));
  t1 = json(run(["task", "create", project.id, "Écrire le parseur", "-a", dev.name, "--points", "3", "--json"]));
  t2 = json(run(["task", "create", project.id, "Tester le parseur", "--depends", t1.id, "--json"]));
  expect(t2.depends_on[0] === t1.id, "dépendance");
  ok(run(["task", "create", project.id, "Mauvais", "--points", "4"]), 2);
  expect(json(run(["tasks", project.name, "--json"])).length === 2, "deux tâches");
  ok(run(["task", "status", t2.id, "review"]));
  expect(json(run(["tasks", project.id, "-s", "review", "--json"])).length === 1, "filtre statut");
  ok(run(["task", "set", t2.id, "todo", "--priority", "high"]));
  ok(run(["task", "set", t2.id, "--status", "nimporte"]), 2);
  ok(run(["task", "show", t2.id]));
  ok(run(["task", "show", "Tester", "--project", project.id]));
  ok(run(["task", "depend", t2.id, "--remove", t1.id]));
  expect(json(run(["task", "depend", t2.id, "--json"])).length === 0, "dépendance retirée");
  ok(run(["task", "depend", t2.id, "--on", t1.id]));
  ok(run(["task", "run", t2.id]), 1); // blocked by its dependency: refused
});

test("--detach without --server exits 7 before starting anything", () => {
  ok(run(["task", "run", t1.id, "--detach"]), 7);
  expect(json(run(["tasks", project.id, "--json"])).find((t) => t.id === t1.id).status === "todo", "tâche non lancée");
});

test("sprints: create, list, start, filter tasks by sprint", () => {
  const s = json(run(["sprint", "create", project.id, "Sprint 1", "--goal", "Base", "--json"]));
  ok(run(["task", "set", t1.id, "--sprint", "Sprint 1"]));
  expect(json(run(["tasks", project.id, "--sprint", "Sprint 1", "--json"])).length === 1, "filtre sprint");
  ok(run(["sprint", "start", s.id]));
  expect(json(run(["sprints", project.id, "--json"]))[0].status === "active", "sprint actif");
  ok(run(["sprint", "show", "Sprint 1", "--project", project.id]));
  ok(run(["sprint", "create", project.id, "Mauvais", "--start", "demain"]), 2);
});

test("project show, stats, decisions, conversations", () => {
  const show = run(["project", "show", project.name]);
  ok(show);
  expect(show.out.includes("2 : ") && show.out.includes("★"), show.out);
  ok(run(["project", "stats", project.id]));
  ok(run(["project", "decisions", project.id]));
  ok(run(["conversations"]));
  ok(run(["project", "approve", project.id]), 3); // no scoping conversation yet
});

test("kb and skills: create a base, library, install", () => {
  const kb = json(run(["kb", "create", "Docs de test", "--json"]));
  ok(run(["kb", "docs", kb.id]));
  ok(run(["kb"]));
  expect(json(run(["skills", "library", "--json"])).length > 0, "bibliothèque");
  const r = json(run(["skills", "install", "--json"]));
  expect(r.added > 0, JSON.stringify(r));
  ok(run(["kb", "delete", kb.id, "--yes"]));
});

// ---------------------------------------------------------------- locks

const dbFile = path.join(env.MILLIKIN_DATA_DIR, "millikin.db");
const lock = (key, pid, expires) => {
  const d = new DatabaseSync(dbFile);
  d.prepare("INSERT OR REPLACE INTO run_locks (key, run_id, title, target_type, target_id, owner, label, pid, host, started_at, heartbeat_at, expires_at, stop_requested) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0)").run(
    key, "testrun00001", "Verrou de test", "task", project.id, "other-process", "web", pid, os.hostname(), Date.now(), Date.now(), expires,
  );
  d.close();
};

test("lock held by another live process: task run exits 4 and the run is listed", () => {
  // The holder: a live process of this machine (this test runner).
  lock(`task:${t1.id}`, process.pid, Date.now() + 60_000);
  const r = run(["task", "run", t1.id]);
  ok(r, 4);
  expect(/autre processus Millikin \(web, pid/.test(r.err), r.err);
  const runs = json(run(["runs", "--json"]));
  expect(runs.some((x) => x.id === "testrun00001" && x.status === "running"), JSON.stringify(runs));
  const task = json(run(["tasks", project.id, "--json"])).find((t) => t.id === t1.id);
  expect(task.status === "todo", `la tâche n'a pas bougé : ${task.status}`);
});

test("runs stop on another process's run records the stop request", () => {
  ok(run(["runs", "stop", "testrun00001"]));
  const d = new DatabaseSync(dbFile);
  const row = d.prepare("SELECT stop_requested FROM run_locks WHERE run_id = 'testrun00001'").get();
  d.close();
  expect(row?.stop_requested === 1, JSON.stringify(row));
});

test("stale lock (dead process, or expired) is taken over", () => {
  // A finished child gives a pid that no longer exists.
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout;
  lock(`task:${t1.id}`, Number(dead), Date.now() + 60_000);
  expect(json(run(["runs", "--all", "--json"])).some((x) => x.status === "stale"), "verrou périmé listé");
  // A model that does not exist makes the run fail fast: what matters is that it starts (not refused with 4).
  ok(run(["settings", "set", "default_model", "ollama/millikin-test-absent:0b"]));
  const r = run(["task", "run", t1.id], { timeout: 180_000 });
  ok(run(["settings", "set", "default_model", "--reset"]));
  expect(r.code !== 4, `verrou non repris : ${r.err}`);
  const d = new DatabaseSync(dbFile);
  const left = d.prepare("SELECT COUNT(*) AS n FROM run_locks").get();
  d.close();
  expect(left.n === 0, `verrou non libéré en fin d'exécution (${left.n})`);
});

// ---------------------------------------------------------------- fake OpenAI-compatible server (vLLM)

// Runs in a child process (spawnSync blocks this one). /noembed/v1 serves no embedding model; /stats reports
// the highest number of simultaneous chat requests and the last Authorization header.
const FAKE = `
const http = require("node:http");
let inflight = 0, maxInflight = 0, lastAuth = "", pulls = 0, catalogPolls = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
http.createServer(async (req, res) => {
  let body = "";
  for await (const ch of req) body += ch;
  lastAuth = req.headers.authorization || lastAuth;
  const noembed = req.url.startsWith("/noembed");
  const url = req.url.replace(/^\\/noembed/, "");
  const json = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  if (url === "/stats") return json({ maxInflight, lastAuth, pulls });
  // An Ollama host with no model installed (load test plans: every recommended model is missing).
  if (url === "/ollama/api/tags" || url === "/ollama/api/ps") return json({ models: [] });
  if (url === "/ollama/api/version") return json({ version: "0.0.0-fake" });
  if (url === "/ollama/api/pull") { pulls++; res.writeHead(500); return res.end("{}"); }
  // The catalogue resync route of a Millikin server (models sync --server), finished on the second poll.
  if (url === "/api/machine/catalog") {
    const done = req.method === "GET" && ++catalogPolls >= 1;
    return json({ sync: { running: !done, progress: ["vLLM : 10 architectures", ...(done ? ["42 modèles écrits"] : [])], ...(done ? { result: { file: "x", generatedAt: "2026-01-01", models: 42, counts: { models: 42, ollama: 30, huggingface: 20, both: 8 }, requests: 7, cached: 1, errors: [], seconds: 3 } } : {}) } });
  }
  if (url === "/v1/models") return json({ data: ["fake-chat", "fake-nousage", ...(noembed ? [] : ["fake-embed"])].map((id) => ({ id })) });
  if (url === "/v1/embeddings") return json({ data: [{ embedding: [0.1, 0.2, 0.3] }], usage: { prompt_tokens: 1 } });
  if (url === "/v1/chat/completions") {
    const b = JSON.parse(body);
    inflight++; maxInflight = Math.max(maxInflight, inflight);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const n = Math.min(20, b.max_tokens || 20);
    await sleep(80);
    for (let i = 0; i < n; i++) { res.write("data: " + JSON.stringify({ choices: [{ delta: { content: i ? " ok" : "OK" } }] }) + "\\n\\n"); await sleep(5); }
    if (b.model !== "fake-nousage") res.write("data: " + JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: n } }) + "\\n\\n");
    res.end("data: [DONE]\\n\\n");
    inflight--;
    return;
  }
  res.writeHead(404); res.end("{}");
}).listen(0, "127.0.0.1", function () { process.stdout.write(String(this.address().port) + "\\n"); });
`;
const fake = spawn(process.execPath, ["-e", FAKE], { stdio: ["ignore", "pipe", "inherit"] });
const fakePort = await new Promise((resolve) => fake.stdout.once("data", (d) => resolve(Number(String(d).trim()))));
const fakeUrl = `http://127.0.0.1:${fakePort}`;
const fakeStats = () => JSON.parse(spawnSync("curl", ["-s", `${fakeUrl}/stats`], { encoding: "utf8" }).stdout || "{}");

test("setup vllm: refuses a key on the command line, a missing variable, and a missing choice without a terminal", () => {
  ok(run(["setup", "vllm", "--url", fakeUrl, "--api-key", "sk-test-123", "--yes"]), 2);
  ok(run(["setup", "vllm", "--url", fakeUrl, "--api-key-env", "MILLIKIN_TEST_ABSENT_VAR", "--yes"]), 2);
  ok(run(["setup", "vllm", "--url", fakeUrl, "--yes"]), 2); // two chat models served, no --chat, no terminal
  ok(run(["setup", "vllm", "--url", "http://127.0.0.1:9", "--chat", "x", "--yes"]), 6);
});

test("setup vllm: provider, default chat and embedding models, key from the environment", () => {
  const r = run(["setup", "vllm", "--url", fakeUrl, "--api-key-env", "FAKE_VLLM_KEY", "--chat", "fake-chat", "--embed", "fake-embed", "--yes"], { env: { FAKE_VLLM_KEY: "secret-from-env" } });
  ok(r);
  expect(!r.out.includes("secret-from-env") && !r.err.includes("secret-from-env"), "la clé apparaît dans la sortie");
  expect(fakeStats().lastAuth === "Bearer secret-from-env", "clé non envoyée au serveur");
  expect(run(["settings", "get", "default_model"]).out.trim() === "vllm/fake-chat", "default_model");
  expect(run(["settings", "get", "embedding_model"]).out.trim() === "vllm/fake-embed", "embedding_model");
  const p = json(run(["providers", "--json"])).find((x) => x.slug === "vllm");
  expect(p && p.type === "openai" && p.base_url === `${fakeUrl}/v1` && p.api_key === "••••••••", JSON.stringify(p));
  ok(run(["setup", "show"]));
});

test("setup vllm: a second server for embeddings, and a clear warning without any", () => {
  ok(run(["setup", "vllm", "--url", fakeUrl, "--chat", "fake-chat", "--embed", `${fakeUrl}/v1`, "--embed-model", "fake-embed", "--yes"]));
  expect(run(["settings", "get", "embedding_model"]).out.trim() === "vllm-embed/fake-embed", "embedding sur le second fournisseur");
  ok(run(["settings", "set", "embedding_model", "--reset"]));
  const r = run(["setup", "vllm", "--url", `${fakeUrl}/noembed/v1`, "--name", "gpu", "--chat", "fake-chat", "--yes"]);
  ok(r);
  expect(/RAG/.test(r.out) && /--embed http/.test(r.out), r.out);
  expect(run(["settings", "get", "embedding_model"]).out.trim() === "ollama/nomic-embed-text:latest", "embedding inchangé");
});

test("models speed on an OpenAI-compatible server: TTFT, throughput, usage or chunk count, saved speed", () => {
  const r = json(run(["models", "speed", "vllm/fake-chat", "--runs", "2", "--max-tokens", "20", "--json"]));
  expect(r.ttftMs.median >= 70 && r.genTokensPerSec.median > 0 && r.source === "usage" && r.samples.length === 2, JSON.stringify(r));
  expect(JSON.parse(run(["settings", "get", "model_speeds"]).out)["fake-chat"] === r.genTokensPerSec.median, "débit enregistré");
  const c = json(run(["models", "speed", "vllm/fake-nousage", "--runs", "1", "--no-save", "--json"]));
  expect(c.source === "chunks", `source ${c.source}`);
  ok(run(["models", "speed"]), 2); // no model and no terminal
  ok(run(["models", "speed", "vllm/absent"]), 3);
  ok(run(["models", "speed", "vllm/fake-chat", "--server", "http://127.0.0.1:9"]), 7);
});

test("models speed --concurrency sends simultaneous requests and reports the aggregate", () => {
  const r = json(run(["models", "speed", "vllm/fake-chat", "--runs", "1", "--concurrency", "3", "--no-save", "--json"]));
  expect(r.aggregateTokensPerSec > 0 && r.samples.length === 3, JSON.stringify(r));
  expect(fakeStats().maxInflight >= 3, `concurrence vue par le serveur : ${fakeStats().maxInflight}`);
});

test("doctor flags a default model whose provider is disabled", () => {
  ok(run(["settings", "set", "default_model", "ollama/qwen3:8b"]));
  ok(run(["providers", "disable", "ollama"]));
  const r = run(["doctor"]);
  ok(r, 1);
  expect(/Modèle par défaut.*absent ou désactivé.*setup vllm/.test(r.out), r.out);
  ok(run(["providers", "enable", "ollama"]));
  ok(run(["settings", "set", "default_model", "--reset"]));
});

// ---------------------------------------------------------------- model library, load test, parallel mode, 100 % local

// Ollama of the test database: the fake host above (nothing installed, pulls counted and refused).
const sql = (query, ...args) => {
  const d = new DatabaseSync(dbFile);
  const r = d.prepare(query).all(...args);
  d.close();
  return r;
};
sql("UPDATE providers SET base_url = ? WHERE slug = 'ollama'", `${fakeUrl}/ollama`);

test("models library: table and --json, filters, sort, invalid values", () => {
  const r = run(["models", "library"]);
  ok(r);
  expect(/MODÈLE.*VERDICT.*DÉBIT/.test(r.out) && /fluide|juste|trop gros/.test(r.out), r.out.slice(0, 400));
  const all = json(run(["models", "library", "--json"]));
  expect(all.models.length >= 40 && all.models.every((m) => !m.estimated && m.needGB > 0 && ["smooth", "tight", "too_big"].includes(m.fit)), `noyau vérifié : ${all.models.length}`);
  const fits = json(run(["models", "library", "--fits", "--role", "builder", "--sort", "size", "--json"])).models;
  expect(fits.every((m) => m.fit !== "too_big" && m.roles.includes("builder")), "filtres --fits --role");
  expect(fits.every((m, i) => !i || fits[i - 1].sizeGB <= m.sizeGB), "tri par taille");
  expect(json(run(["models", "library", "--limit", "3", "--json"])).models.length === 3, "--limit");
  expect(json(run(["models", "library", "--catalog", "full", "--limit", "200", "--json"])).total > all.total, "--catalog full");
  ok(run(["models", "library", "--sort", "popularity"]), 2);
  ok(run(["models", "library", "--role", "chef"]), 2);
});

test("models recommend and missing: per role, with commands, nothing pulled", () => {
  const r = run(["models", "recommend"]);
  ok(r);
  expect(r.out.includes("Premiers contacts (lead)") && r.out.includes("plus léger") && r.out.includes("déjà installé"), r.out.slice(0, 400));
  const rec = json(run(["models", "recommend", "--json"]));
  expect(rec.roles.map((x) => x.role).join() === "lead,builder,reviewer,embedding" && rec.roles.every((x) => x.best?.why), JSON.stringify(rec.roles[0]));
  const vllm = json(run(["models", "recommend", "--backend", "vllm", "--catalog", "full", "--json"]));
  expect(vllm.backend === "vllm", "moteur vllm");
  const m = json(run(["models", "missing", "--json"]));
  expect(m.missing.length > 0 && m.missing.every((x) => x.pull.startsWith("ollama pull ")) && m.totalGB > 0, JSON.stringify(m).slice(0, 300));
  const q = run(["models", "missing", "-q"]);
  ok(q);
  expect(q.out.trim().split("\n").every((l) => l.startsWith("ollama pull ")), q.out);
  expect(fakeStats().pulls === 0, "aucun téléchargement");
});

test("models search and info: whole catalogue from the committed snapshot, from any folder", () => {
  const s = json(run(["models", "search", "qwen", "coder", "--limit", "5", "--json"], { cwd: os.tmpdir() }));
  expect(s.total > 0 && s.items.length <= 5 && s.items.every((m) => /qwen/i.test(JSON.stringify(m)) && /coder/i.test(JSON.stringify(m))), `recherche : ${s.total}`);
  expect(s.catalog.origin === "snapshot" && s.catalog.total > 1000, JSON.stringify(s.catalog));
  const hf = json(run(["models", "search", "--source", "huggingface", "--backend", "vllm", "--budget", "640", "--sort", "quality", "--page", "2", "--limit", "10", "--json"]));
  expect(hf.modelMemoryGB === 640 && hf.page === 2 && hf.items.every((m) => m.backends.includes("vllm")), JSON.stringify({ mem: hf.modelMemoryGB, page: hf.page }));
  ok(run(["models", "search", "--curated", "--estimated"]), 2);
  const t = run(["models", "search", "llama", "--estimated"]);
  ok(t);
  expect(t.out.includes("LICENCE") && t.out.includes("est."), t.out.slice(0, 300));
  const info = json(run(["models", "info", "qwen3:8b", "--json"], { cwd: os.tmpdir() }));
  expect(info.name === "qwen3:8b" && info.sources.some((x) => x.commands.includes("ollama pull qwen3:8b")) && info.sources.some((x) => x.kind === "huggingface" && x.commands.some((c) => c.includes("hfmodels.py download"))), JSON.stringify(info.sources?.[0]));
  expect(Array.isArray(info.placements), "place dans les recommandations");
  const h = run(["models", "info", "Qwen/Qwen3-8B"]);
  ok(h);
  expect(h.out.includes("Sources") && h.out.includes("Recommandations"), h.out.slice(0, 300));
  ok(run(["models", "info", "modele-qui-n-existe-pas"]), 3);
});

test("models sync: refused in 100 % local mode, followed on a server (simulated API)", () => {
  const r = run(["models", "sync"], { env: { MILLIKIN_LOCAL_ONLY: "1" } });
  ok(r, 7);
  expect(/100 % local/.test(r.err), r.err);
  const s = run(["models", "sync", "--server", fakeUrl]);
  ok(s);
  expect(/42 modèles/.test(s.out) && /7 requête/.test(s.out), s.out + s.err);
  expect(json(run(["models", "sync", "--server", fakeUrl, "--json"])).models === 42, "--json");
});

test("loadtest plan: dry run of 3/5/8, nothing started", () => {
  const plan = json(run(["loadtest", "plan", "--sizes", "3,5,8", "--json"]));
  expect(plan.teams.map((t) => t.size).join() === "3,5,8" && plan.estimate.perSize.length === 3, JSON.stringify(plan.teams));
  expect(plan.pulls.length > 0 && plan.pullTotalGB > 0, "modèles recommandés à télécharger (Ollama vide)");
  const r = run(["loadtest", "plan", "--sizes", "3,5,8"]);
  ok(r);
  expect(r.out.includes("Téléchargements") && r.out.includes("Rien n'a été lancé"), r.out);
  const custom = json(run(["loadtest", "plan", "--quick", "--models", "lead=vllm/fake-chat", "--json"]));
  expect(custom.models.lead === "vllm/fake-chat" && custom.models.builder === "vllm/fake-chat" && !custom.pulls.length && custom.quick, JSON.stringify(custom.models));
  ok(run(["loadtest", "plan", "--sizes", "4"]), 2);
  ok(run(["loadtest", "plan", "--models", "chef=x"]), 2);
  expect(sql("SELECT COUNT(*) AS n FROM loadtest_runs")[0].n === 0, "aucun test enregistré");
});

test("loadtest run: downloads refused without confirmation outside a terminal", () => {
  const r = run(["loadtest", "run", "--sizes", "3"]);
  ok(r, 2);
  expect(/--yes-pull/.test(r.err) && /Rien n'a été téléchargé/.test(r.err), r.err);
  expect(fakeStats().pulls === 0 && sql("SELECT COUNT(*) AS n FROM loadtest_runs")[0].n === 0, "rien de lancé ni téléchargé");
});

test("loadtest reports, show, export, stop, rm: empty store and exit codes", () => {
  expect(json(run(["loadtest", "reports", "--json"])).length === 0, "aucun rapport");
  ok(run(["loadtest", "status"]));
  ok(run(["loadtest", "show", "absent123456"]), 3);
  ok(run(["loadtest", "export", "absent123456", "--format", "json"]), 3);
  ok(run(["loadtest", "export", "absent123456", "--format", "pdf"]), 2);
  ok(run(["loadtest", "rm", "absent123456", "--yes"]), 3);
  ok(run(["loadtest", "stop"]), 2);
  ok(run(["loadtest", "parallel", "stop"]), 2);
});

test("loadtest parallel plan: presets, levels, limits; nothing started", () => {
  const sizes = {};
  for (const preset of ["quick", "standard", "dgx"]) {
    const p = json(run(["loadtest", "parallel", "plan", "--preset", preset, "--model", "vllm/fake-chat", "--json"]));
    sizes[preset] = p.n;
    expect(p.levels[0] === 1 && p.model === "vllm/fake-chat" && p.provider.slug === "vllm", JSON.stringify(p));
  }
  expect(sizes.quick === 4 && sizes.standard === 16 && sizes.dgx === 32, JSON.stringify(sizes));
  const dgx = json(run(["loadtest", "parallel", "plan", "--preset", "dgx", "--model", "vllm/fake-chat", "--json"]));
  expect(dgx.skipped.some((x) => x.level === 64), "64 > N ignoré");
  const custom = json(run(["loadtest", "parallel", "plan", "--n", "8", "--levels", "2,4", "--provider", "vllm", "--mode", "lead", "--json"]));
  expect(custom.n === 8 && custom.mode === "lead" && custom.levels.includes(1), JSON.stringify(custom));
  ok(run(["loadtest", "parallel", "plan", "--preset", "huge"]), 2);
  ok(run(["loadtest", "parallel", "plan", "--model", "a/b", "--provider", "vllm"]), 2);
  const r = run(["loadtest", "parallel", "plan", "--preset", "dgx", "--provider", "vllm"]);
  ok(r);
  expect(r.out.includes("Paliers") && r.out.includes("Rien n'a été lancé"), r.out);
  expect(json(run(["loadtest", "parallel", "list", "--json"])).length === 0 && sql("SELECT COUNT(*) AS n FROM parallel_runs")[0].n === 0, "aucun balayage lancé");
});

test("parallel show, auto, reset, on, off, max", () => {
  const o = json(run(["parallel", "show", "--json"]));
  expect(o.providers.some((p) => p.slug === "vllm") && typeof o.agents.on === "boolean" && o.probeRule, JSON.stringify(o).slice(0, 300));
  const r = run(["parallel", "show"]);
  ok(r);
  expect(/FOURNISSEUR.*LIMITE.*SOURCE/.test(r.out) && r.out.includes("Priorité"), r.out);
  const est = json(run(["parallel", "auto", "--provider", "vllm", "--json"]));
  expect(est.length === 1 && est[0].estimate.value >= 1, JSON.stringify(est));
  expect(json(run(["parallel", "show", "--json"])).providers.find((p) => p.slug === "vllm").limit.source === "estimated", "source estimée");
  ok(run(["parallel", "reset", "vllm", "--source", "estimated"]));
  ok(run(["parallel", "reset", "vllm", "--source", "manual"]), 2);
  ok(run(["parallel", "reset", "absent"]), 3);
  ok(run(["parallel", "on"]));
  expect(run(["settings", "get", "parallel_mode"]).out.trim() === "on", "parallel_mode on");
  ok(run(["parallel", "max", "8"]));
  expect(run(["settings", "get", "max_concurrent_agents"]).out.trim() === "8", "max 8");
  expect(json(run(["parallel", "show", "--json"])).agents.maxAgents === 8, "valeur effective");
  ok(run(["parallel", "max", "0"]), 2);
  ok(run(["parallel", "max", "beaucoup"]), 2);
  ok(run(["parallel", "max", "auto"]));
  ok(run(["parallel", "off"]));
  expect(run(["settings", "get", "parallel_mode"]).out.trim() === "off", "parallel_mode off");
});

test("local status, on, off, allow, disallow; doctor reports the mode", () => {
  const s = json(run(["local", "status", "--json"]));
  expect(s.enabled === false && s.locked === false && Array.isArray(s.issues), JSON.stringify(s).slice(0, 200));
  ok(run(["local", "on"]));
  const on = run(["local", "status"]);
  expect(/100 % local : actif/.test(on.out) && on.out.includes("Accès externes encore possibles"), on.out);
  expect(json(run(["local", "status", "--json"])).enabled === true, "activé");
  ok(run(["local", "allow", "10.8.0.0/16"]));
  ok(run(["local", "allow", "gpu.exemple.fr"]));
  expect(run(["settings", "get", "local_allowlist"]).out.trim() === "10.8.0.0/16, gpu.exemple.fr", run(["settings", "get", "local_allowlist"]).out);
  ok(run(["local", "allow", "deux entrées"]), 2);
  ok(run(["local", "disallow", "absent.lan"]), 3);
  ok(run(["local", "disallow", "10.8.0.0/16"]));
  expect(json(run(["local", "status", "--json"])).allowlist.join() === "gpu.exemple.fr", "retiré");
  expect(/100 % local/.test(run(["doctor"]).out), "doctor");
  ok(run(["local", "off"]));
  expect(json(run(["local", "status", "--json"])).enabled === false, "désactivé");
});

test("MILLIKIN_LOCAL_ONLY=1 locks the mode: local off exits 8", () => {
  const lockedEnv = { env: { MILLIKIN_LOCAL_ONLY: "1" } };
  const st = json(run(["local", "status", "--json"], lockedEnv));
  expect(st.enabled && st.locked, JSON.stringify(st).slice(0, 200));
  const r = run(["local", "off"], lockedEnv);
  ok(r, 8);
  expect(/verrouillé/.test(r.err) && /MILLIKIN_LOCAL_ONLY/.test(r.err), r.err);
  ok(run(["local", "on"], lockedEnv));
});

fake.kill();

// ---------------------------------------------------------------- optional: a real model, a real server

if (process.env.MILLIKIN_TEST_OLLAMA) {
  test("chat one-shot with the default Ollama model (--quiet and --json)", () => {
    const agent = json(run(["agents", "--json"]))[1];
    const q = run(["chat", `agent:${agent.name}`, "Réponds seulement : OK", "-q"], { timeout: 600_000 });
    ok(q);
    expect(q.out.trim().length > 0, "réponse vide");
    const j = run(["chat", `agent:${agent.name}`, "Réponds seulement : OK", "--json"], { timeout: 600_000 });
    ok(j);
    const lines = j.out.trim().split("\n").map((l) => JSON.parse(l));
    // The first agent call is in the snapshot (when it started before the CLI attached) or in an agent_start event.
    expect(lines.some((l) => l.type === "agent_start" || (l.type === "snapshot" && l.trace.order.length)) && lines.some((l) => l.type === "done"), "événements NDJSON");
    expect(lines.at(-1).type === "result" && lines.at(-1).answer, "résultat final");
    const conv = lines.at(-1).conversationId;
    expect(json(run(["conversations", "show", conv, "--json"])).length === 2, "conversation enregistrée");
  });
}

if (process.env.MILLIKIN_TEST_SERVER) {
  const server = ["--server", process.env.MILLIKIN_TEST_SERVER];
  test("--server: lists, project and task through the API", () => {
    ok(run(["whoami", ...server]));
    expect(json(run(["agents", "--json", ...server])).length >= 4, "agents");
    const team = json(run(["teams", "--json", ...server]))[0];
    const p = json(run(["project", "create", "Projet serveur", "--team", team.id, "--json", ...server]));
    const t = json(run(["task", "create", p.id, "Tâche via API", "--json", ...server]));
    ok(run(["task", "status", t.id, "doing", ...server]));
    expect(json(run(["tasks", p.id, "-s", "doing", "--json", ...server])).length === 1, "statut via API");
    ok(run(["runs", ...server]));
    ok(run(["models", ...server]));
    ok(run(["settings", "get", "language", ...server]));
    ok(run(["project", "delete", p.id, "--yes", ...server]));
  });
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} réussi(s), ${failed} échoué(s)`);
process.exit(failed ? 1 : 0);
