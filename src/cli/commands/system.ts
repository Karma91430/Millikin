// Settings, machine, bench results, diagnostics, starting the web app, version and server login.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_SETTINGS } from "../../lib/db";
import { c, CliError, EXIT, fields, info, out, print, printJson, table, usageError, when } from "../core/output";
import type { CommandGroup, Ctx } from "../core/registry";
import { credentialsPath, RemoteBackend } from "../core/remote";
import { arg, ask, flag, int, readStdin, str } from "../core/util";

/** The repository the CLI belongs to (set by bin/millikin.mjs). */
export const repoRoot = () => process.env.MILLIKIN_ROOT || process.cwd();
export function version() {
  try {
    return (JSON.parse(fs.readFileSync(path.join(repoRoot(), "package.json"), "utf8")) as { version: string }).version;
  } catch {
    return "?";
  }
}

const SECRET = new Set(["proxy_key"]);
const VLLM_DEFAULT_URL = "http://127.0.0.1:8000/v1";
const mask = (k: string, v: string) => (SECRET.has(k) && v ? "••••••••" : v);

async function settingsList(ctx: Ctx) {
  const s = await ctx.backend.settings();
  if (out.json) return printJson(s);
  table(
    Object.keys(DEFAULT_SETTINGS).map((k) => ({ cle: k, valeur: mask(k, s[k] ?? ""), defaut: s[k] === DEFAULT_SETTINGS[k] ? c.dim("(défaut)") : "" })),
    [
      { key: "cle", label: "CLÉ" },
      { key: "defaut", label: "" },
      { key: "valeur", label: "VALEUR" },
    ],
  );
}

async function settingsGet(ctx: Ctx) {
  const k = arg(ctx, 0, "<clé>");
  if (!(k in DEFAULT_SETTINGS)) throw new CliError(`Réglage inconnu : ${k}`, EXIT.notFound, `Clés : ${Object.keys(DEFAULT_SETTINGS).join(", ")}`);
  const v = (await ctx.backend.settings())[k] ?? "";
  if (out.json) return printJson({ [k]: v });
  print(v);
}

async function settingsSet(ctx: Ctx) {
  const k = arg(ctx, 0, "<clé>");
  if (!(k in DEFAULT_SETTINGS)) throw new CliError(`Réglage inconnu : ${k}`, EXIT.notFound, `Clés : ${Object.keys(DEFAULT_SETTINGS).join(", ")}`);
  if (ctx.args.length < 2 && !flag(ctx, "reset")) throw usageError("Valeur manquante (\"\" pour vider, --reset pour la valeur par défaut)");
  const v = flag(ctx, "reset") ? DEFAULT_SETTINGS[k] : ctx.args.slice(1).join(" ");
  const s = await ctx.backend.setSettings({ [k]: v });
  if (out.json) return printJson({ [k]: s[k] });
  if (!out.quiet) print(`${c.green("✓")} ${k} = ${mask(k, s[k] ?? "")}`);
}

const gb = (n?: number) => (n === undefined ? "" : `${Math.round(n * 10) / 10} Go`);

async function machine(ctx: Ctx) {
  const m = (await ctx.backend.machine()) as {
    hardware: { os: string; arch: string; cpu: string; cores: number; ramGB: number; freeRamGB: number; gpus: { name: string; vramGB?: number }[]; diskFreeGB?: number; modelMemoryGB: number; acceleration: string };
    numCtx: number;
    defaults: { chat: string; embedding: string };
    ollama: { version?: string; installed: { name: string; size: number }[]; loaded: { name: string; size_vram: number }[]; error?: string };
    recommendations: { use: string; best?: string; lighter?: string; ambitious?: string }[];
  };
  if (out.json) return printJson(m);
  const h = m.hardware;
  fields([
    ["Système", `${h.os} (${h.arch})`],
    ["Processeur", `${h.cpu} · ${h.cores} cœurs`],
    ["Mémoire", `${gb(h.ramGB)} (${gb(h.freeRamGB)} libres) · ${gb(h.modelMemoryGB)} utilisables par un modèle`],
    ["GPU", h.gpus.map((g) => `${g.name}${g.vramGB ? ` ${gb(g.vramGB)}` : ""}`).join(", ") + ` · ${h.acceleration}`],
    ["Disque libre", gb(h.diskFreeGB)],
    ["Contexte", `${m.numCtx} jetons`],
    ["Ollama", m.ollama.error ? c.red(m.ollama.error) : `${m.ollama.version ?? "?"} · ${m.ollama.installed.length} modèle(s) installé(s) · chargés : ${m.ollama.loaded.map((x) => x.name).join(", ") || "aucun"}`],
  ]);
  print();
  table(
    m.recommendations.map((r) => ({ usage: r.use, conseille: r.best ?? c.dim("—"), leger: r.lighter ?? "", ambitieux: r.ambitious ?? "" })),
    [
      { key: "usage", label: "USAGE" },
      { key: "conseille", label: "CONSEILLÉ", max: 26 },
      { key: "leger", label: "PLUS LÉGER", max: 24 },
      { key: "ambitieux", label: "SI ÇA PASSE" },
    ],
  );
}

async function bench(ctx: Ctx) {
  const b = (await ctx.backend.bench()) as {
    scenarios: { id: string; name: string; summary: string }[];
    runs: { id: string; batch: string; scenario: string; status: string; created_at: number; config: { label: string }; result: { passed: number; total: number; done: number; tasks: number; buildMs: number } | null; error: string }[];
    busy: boolean;
  };
  if (out.json) return printJson(b);
  print(c.bold("Scénarios"));
  table(b.scenarios.map((s) => ({ id: s.id, nom: s.name, resume: s.summary })), [
    { key: "id", label: "ID", max: 24 },
    { key: "nom", label: "NOM", max: 28 },
    { key: "resume", label: "RÉSUMÉ" },
  ]);
  print();
  print(c.bold(`Résultats${b.busy ? c.yellow(" (banc en cours)") : ""}`));
  table(
    b.runs.slice(0, int(ctx, "limit", 20)).map((r) => ({
      date: when(r.created_at),
      scenario: r.scenario,
      config: r.config?.label ?? "",
      statut: r.status,
      checks: r.result ? `${r.result.passed}/${r.result.total}` : "",
      taches: r.result ? `${r.result.done}/${r.result.tasks}` : "",
      duree: r.result ? `${Math.round(r.result.buildMs / 60000)} min` : r.error.slice(0, 40),
    })),
    [
      { key: "date", label: "DATE" },
      { key: "scenario", label: "SCÉNARIO", max: 20 },
      { key: "config", label: "CONFIGURATION", max: 26 },
      { key: "statut", label: "STATUT" },
      { key: "checks", label: "CHECKS" },
      { key: "taches", label: "TÂCHES" },
      { key: "duree", label: "DURÉE" },
    ],
  );
  if (!out.quiet) print(c.dim("Lancer un banc : depuis le web (Réglages → Banc d'essai)."));
}

// ---------------------------------------------------------------- doctor

type Check = { name: string; ok: boolean | null; detail: string; critical?: boolean };

async function doctor(ctx: Ctx) {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean | null, detail: string, critical = false) => {
    checks.push({ name, ok, detail, critical });
    if (!out.json) print(`${ok === null ? c.yellow("•") : ok ? c.green("✓") : critical ? c.red("✗") : c.yellow("✗")} ${name.padEnd(18)} ${detail}`);
  };
  const major = Number(process.versions.node.split(".")[0]);
  add("Node.js", major >= 22, `${process.version}${major >= 22 ? "" : " — Millikin demande Node 22+ (node:sqlite)"}`, true);
  add("Mode", null, ctx.backend.mode === "server" ? `client du ${ctx.backend.where}` : `autonome (${ctx.backend.where})`);
  let reachable = true;
  try {
    const u = await ctx.backend.whoami();
    if (ctx.backend.mode === "server") add("Serveur", true, u ? `connecté : ${u.email} (${u.role})` : "joignable, mode mono-utilisateur");
    const s = await ctx.backend.settings();
    if (ctx.backend.mode === "local") {
      const projects = await ctx.backend.list("projects");
      add("Base de données", true, `${projects.length} projet(s)`, true);
      const ws = s.workspace_dir;
      let wsOk = false;
      try {
        fs.mkdirSync(ws, { recursive: true });
        fs.accessSync(ws, fs.constants.W_OK);
        wsOk = true;
      } catch {}
      add("Dossier de travail", wsOk, ws, true);
      const stale = (await ctx.backend.runs()).filter((r) => r.status === "stale").length;
      const running = (await ctx.backend.runs()).filter((r) => r.status === "running").length;
      add("Verrous", null, `${running} exécution(s) en cours ailleurs${stale ? `, ${stale} verrou(s) périmé(s) (repris automatiquement)` : ""}`);
    }
    const providers = (await ctx.backend.list("providers")).filter((p) => p.enabled);
    const reachable = new Map<string, boolean>();
    for (const p of providers) {
      const r = await ctx.backend.testProvider(p.id).catch((e: unknown) => ({ ok: false, error: e instanceof Error ? e.message : String(e), detail: "" }));
      reachable.set(String(p.slug), r.ok);
      add(`Fournisseur ${p.slug}`, r.ok, r.ok ? (r.detail ?? "") : (r.error ?? ""));
    }
    if (!providers.length) add("Fournisseurs", false, "aucun fournisseur actif", true);
    else if (![...reachable.values()].some(Boolean)) add("Fournisseurs", false, "aucun fournisseur joignable", true);
    const refs = await ctx.backend.modelRefs();
    // A default model is usable when its provider answers and serves it.
    const usable = (ref: string) => {
      const slug = ref.split("/")[0];
      if (!reachable.has(slug)) return `fournisseur « ${slug} » absent ou désactivé`;
      if (!reachable.get(slug)) return `fournisseur « ${slug} » injoignable`;
      return refs.some((m) => m.ref === ref) ? "" : "modèle introuvable chez son fournisseur";
    };
    const chatIssue = usable(s.default_model);
    const embedIssue = usable(s.embedding_model);
    add("Modèle par défaut", !chatIssue, s.default_model + (chatIssue ? ` — ${chatIssue} (millikin models default <modèle> ou millikin setup vllm)` : ""), true);
    add("Modèle d'embedding", !embedIssue, s.embedding_model + (embedIssue ? ` — ${embedIssue} : bases de connaissances (RAG) indisponibles` : ""));
    const h = (await ctx.backend.health()) as { checks: Record<string, { ok: boolean; detail: string }>; local_only?: { enabled: boolean } };
    add("Ollama", h.checks.ollama.ok ? true : null, h.checks.ollama.detail);
    if (h.checks.local_only) add("100 % local", !h.checks.local_only.ok ? false : h.local_only?.enabled ? true : null, h.checks.local_only.detail + (h.checks.local_only.ok ? "" : " — millikin local status"));
    // A GPU machine without Ollama: suggest the vLLM server answering on its usual port (never configured silently).
    if (!h.checks.ollama.ok && ctx.backend.mode === "local" && !providers.some((p) => p.type === "openai" && String(p.base_url).includes(":8000"))) {
      const vllm = await fetch(`${VLLM_DEFAULT_URL}/models`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok).catch(() => false);
      if (vllm) add("vLLM", null, `un serveur compatible OpenAI répond sur ${VLLM_DEFAULT_URL} : millikin setup vllm --url ${VLLM_DEFAULT_URL}`);
    }
    add("SearXNG (option)", h.checks.searxng.ok ? true : null, h.checks.searxng.ok ? h.checks.searxng.detail : `injoignable (${s.searxng_url}) — recherche web ${h.checks.fallback.ok ? "par DuckDuckGo en secours" : "indisponible"}`);
    for (const k of ["node", "python", "git"]) add(`Outil ${k}`, h.checks[k].ok ? true : null, h.checks[k].detail);
  } catch (e) {
    reachable = false;
    add(ctx.backend.mode === "server" ? "Serveur" : "Base de données", false, e instanceof Error ? e.message : String(e), true);
  }
  const failed = checks.filter((x) => x.critical && x.ok === false);
  if (out.json) printJson({ ok: !failed.length, checks });
  else print(failed.length ? c.red(`\n${failed.length} problème(s) bloquant(s).`) : c.green("\nTout est prêt."));
  return failed.length ? (reachable ? EXIT.error : ctx.backend.mode === "server" ? EXIT.unreachable : EXIT.error) : EXIT.ok;
}

// ---------------------------------------------------------------- serve

async function serve(ctx: Ctx) {
  const root = repoRoot();
  const prod = flag(ctx, "prod");
  const lan = flag(ctx, "lan");
  const port = String(int(ctx, "port", 3210));
  const host = str(ctx, "host") ?? "127.0.0.1";
  // Binding beyond this machine goes through the LAN script, which requires an admin account and network access.
  if (!lan && !["127.0.0.1", "localhost", "::1"].includes(host)) throw usageError("Seule l'adresse locale est permise ici : pour le réseau, utilise --lan (exige un compte administrateur et l'accès réseau activé).");
  const next = path.join(root, "node_modules", ".bin", "next");
  if (!fs.existsSync(next)) throw new CliError(`Next.js introuvable dans ${root} : lance d'abord npm install`, EXIT.environment);
  const env = { ...process.env, MILLIKIN_PORT: port };
  const distDir = path.join(root, process.env.NEXT_DIST_DIR || ".next");
  const run = (cmd: string, args: string[]) =>
    new Promise<number>((resolve) => {
      const child = spawn(cmd, args, { cwd: root, env, stdio: "inherit" });
      const forward = (sig: NodeJS.Signals) => child.kill(sig);
      process.on("SIGINT", forward);
      process.on("SIGTERM", forward);
      child.on("exit", (code) => {
        process.off("SIGINT", forward);
        process.off("SIGTERM", forward);
        resolve(code ?? 0);
      });
    });
  if (prod && (flag(ctx, "build") || !fs.existsSync(path.join(distDir, "BUILD_ID")))) {
    info(c.dim("Construction de l'application (next build)…"));
    const code = await run(next, ["build"]);
    if (code) return code;
  }
  if (lan) return run(process.execPath, [path.join(root, "scripts", "serve-lan.mjs"), prod ? "start" : "dev"]);
  info(c.dim(`Millikin ${prod ? "(production)" : "(développement)"} sur http://${host}:${port} — données : ${process.env.MILLIKIN_DATA_DIR || path.join(root, "data")}`));
  return run(next, [prod ? "start" : "dev", "-H", host, "-p", port]);
}

// ---------------------------------------------------------------- server session

function remote(ctx: Ctx) {
  if (!(ctx.backend instanceof RemoteBackend)) throw usageError("Cette commande concerne un serveur : ajoute --server <url> (ou MILLIKIN_SERVER)");
  return ctx.backend;
}

async function login(ctx: Ctx) {
  const b = remote(ctx);
  const email = str(ctx, "email") || process.env.MILLIKIN_EMAIL || (process.stdin.isTTY ? (await ask("E-mail : ")).trim() : "");
  let password = process.env.MILLIKIN_PASSWORD ?? "";
  if (flag(ctx, "password-stdin")) password = (await readStdin()).replace(/\r?\n$/, "");
  else if (!password) {
    if (!process.stdin.isTTY) throw usageError("Mot de passe : --password-stdin ou MILLIKIN_PASSWORD en mode non interactif");
    password = await ask("Mot de passe : ", true);
  }
  if (!email || !password) throw usageError("E-mail et mot de passe requis");
  const user = await b.login(email, password);
  if (out.json) return printJson(user);
  print(`${c.green("✓")} Connecté à ${b.server} en tant que ${user.email} (${user.role}). Session gardée dans ${credentialsPath()}.`);
}

async function logout(ctx: Ctx) {
  const b = remote(ctx);
  const had = await b.logout();
  if (!out.quiet) print(had ? `Déconnecté de ${b.server}.` : `Pas de session enregistrée pour ${b.server}.`);
}

async function whoami(ctx: Ctx) {
  const u = await ctx.backend.whoami();
  if (out.json) return printJson(u);
  if (!u) return print(ctx.backend.mode === "server" ? "Serveur en mode mono-utilisateur (aucun compte) : pas de connexion nécessaire." : "Mode autonome : accès direct à la base, sans compte.");
  fields([
    ["Utilisateur", `${u.name || ""} <${u.email}>`],
    ["Rôle", u.role],
    ["Serveur", (ctx.backend as RemoteBackend).server],
  ]);
}

export const systemGroup: CommandGroup = {
  id: "system",
  title: "Système",
  description: "Réglages, machine, diagnostic, application web et connexion à un serveur.",
  commands: [
    { name: "settings", aliases: ["settings list", "config", "reglages"], usage: "settings", summary: "Lister les réglages", run: settingsList },
    { name: "settings get", aliases: ["config get"], usage: "settings get <clé>", summary: "Lire un réglage", examples: ["millikin settings get workspace_dir"], run: settingsGet },
    {
      name: "settings set",
      aliases: ["config set"],
      usage: "settings set <clé> <valeur> | --reset",
      summary: "Modifier un réglage (administrateurs seulement avec --server)",
      options: [{ name: "reset", description: "Revenir à la valeur par défaut." }],
      examples: ["millikin settings set task_auto_retries 3", "millikin settings set language en", "millikin settings set num_ctx --reset"],
      run: settingsSet,
    },
    { name: "machine", usage: "machine", summary: "Matériel, état d'Ollama et modèles conseillés pour cette machine", run: machine },
    { name: "bench", aliases: ["bench list"], usage: "bench [--limit <n>]", summary: "Scénarios et résultats du banc d'essai (lecture seule)", options: [{ name: "limit", value: "<n>", description: "Nombre de résultats (20 par défaut)." }], run: bench },
    {
      name: "doctor",
      usage: "doctor",
      summary: "Vérifier l'installation : Node, base, fournisseurs, modèles, Ollama, 100 % local, SearXNG, outils",
      description: "Code de sortie 0 si rien de bloquant, 1 sinon (6 si le serveur est injoignable). Teste chaque fournisseur actif (ce qui resynchronise sa liste de modèles, comme le bouton Tester du web).",
      run: doctor,
    },
    {
      name: "serve",
      usage: "serve [--prod [--build]] [--port <n>] [--lan]",
      summary: "Démarrer l'application web (npm run dev / start, dev:lan / start:lan)",
      description: "Lance Next.js dans le dépôt de Millikin, sur 127.0.0.1. --prod utilise la version construite (construite d'abord si besoin, ou toujours avec --build). --lan passe par scripts/serve-lan.mjs : écoute sur le réseau local, refusé tant qu'il n'y a pas de compte administrateur et que l'accès réseau n'est pas activé. --data-dir est transmis au serveur (MILLIKIN_DATA_DIR).",
      options: [
        { name: "prod", description: "Mode production (next start)." },
        { name: "build", description: "Avec --prod : reconstruire avant de démarrer." },
        { name: "port", short: "p", value: "<n>", description: "Port (3210 par défaut)." },
        { name: "host", value: "<adresse>", description: "Adresse locale d'écoute (127.0.0.1 par défaut)." },
        { name: "lan", description: "Ouvrir au réseau local (voir ci-dessus)." },
      ],
      examples: ["millikin serve", "millikin serve --prod --port 3300", "millikin serve --data-dir ~/millikin-essai --port 3299"],
      availability: "local",
      localReason: "elle démarre un serveur sur cette machine",
      run: serve,
    },
    {
      name: "version",
      usage: "version",
      summary: "Version de Millikin et de Node.js",
      run: async () => {
        if (out.json) return printJson({ millikin: version(), node: process.version });
        print(`millikin ${version()} (Node ${process.version})`);
      },
    },
    {
      name: "login",
      usage: "login --server <url> [--email <e-mail>] [--password-stdin]",
      summary: "Ouvrir une session sur un serveur qui a des comptes",
      description: "Même connexion que la page web (e-mail + mot de passe). La session (30 jours) est gardée dans ~/.config/millikin/credentials.json (droits 600) ; MILLIKIN_TOKEN la remplace si défini. Sans compte sur le serveur, aucune connexion n'est nécessaire.",
      options: [
        { name: "email", short: "e", value: "<e-mail>", description: "E-mail (sinon MILLIKIN_EMAIL ou demandé)." },
        { name: "password-stdin", description: "Lire le mot de passe sur stdin (sinon MILLIKIN_PASSWORD ou demandé, masqué)." },
      ],
      examples: ["millikin login --server http://192.168.1.20:3210 -e moi@example.com"],
      availability: "server",
      run: login,
    },
    { name: "logout", usage: "logout --server <url>", summary: "Fermer la session enregistrée pour ce serveur", availability: "server", run: logout },
    { name: "whoami", usage: "whoami [--server <url>]", summary: "Compte connecté (ou mode mono-utilisateur)", run: whoami },
  ],
};
