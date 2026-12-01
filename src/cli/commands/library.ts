// Model library: the catalogue judged for this machine (or a given GPU budget), picks per Millikin role, missing
// models, one model's sheet and the catalogue resync. Same figures as the Machine page (src/lib/machineState.ts).
import { dataDir } from "../../lib/db";
import { loadCatalog, syncCatalog, type CatalogInfo, type CatalogSyncJob } from "../../lib/modelCatalog";
import { libraryPage, machineOverview } from "../../lib/machineState";
import { ALL_USES, BACKENDS, commandsFor, LIBRARY_SORTS, ROLES, type Backend, type LibraryModel, type LibraryPage, type MissingModel, type ModelSource, type RoleRecommendation } from "../../lib/modelLibrary";
import type { SyncResult } from "../../lib/modelCatalogSync";
import { interruptible } from "../core/follow";
import { c, CliError, EXIT, fields, info, out, print, printJson, table, termWidth, usageError, wrap } from "../core/output";
import type { CommandGroup, Ctx, OptionSpec } from "../core/registry";
import { RemoteBackend } from "../core/remote";
import { arg, flag, int, str, viaApi } from "../core/util";

type Overview = Awaited<ReturnType<typeof machineOverview>>;
type Page = LibraryPage<LibraryModel> & { modelMemoryGB: number; catalog: CatalogInfo };

const FIT: Record<string, string> = { smooth: "fluide", tight: "juste", too_big: "trop gros" };
const fitText = (f: string) => (f === "smooth" ? c.green(FIT[f]) : f === "tight" ? c.yellow(FIT[f]) : c.red(FIT[f] ?? f));
const gb = (n?: number) => (n === undefined || n === null ? "" : `${n < 10 ? Math.round(n * 10) / 10 : Math.round(n)} Go`);
const tier = (m: LibraryModel) => `${m.tier}/5${m.estimated ? " est." : ""}`;
const speed = (m: LibraryModel) => (m.tokensPerSec ? `${m.speedSource === "measured" ? "" : "≈"}${m.tokensPerSec} tok/s` : "");
const ROLE_TITLE: Record<string, string> = { lead: "Premiers contacts (lead)", builder: "Exécutants (builder)", reviewer: "Relecteurs (reviewer)", embedding: "Embedding (RAG)" };
/** Compact roles column: L lead, B builder, R reviewer, E embedding. */
const ROLE_LETTER: Record<string, string> = { lead: "L", builder: "B", reviewer: "R", embedding: "E" };
const SLOT: Record<string, string> = { best: "meilleur", lighter: "plus léger", ambitious: "plus ambitieux" };

/** Value of an enumerated option, or a usage error listing the allowed values. */
function oneOf<T extends string>(ctx: Ctx, name: string, allowed: readonly T[]): T | undefined {
  const v = str(ctx, name);
  if (v !== undefined && !allowed.includes(v as T)) throw usageError(`--${name} : ${allowed.join(", ")}`);
  return v as T | undefined;
}

/** The library query of /api/machine/library (and /api/machine) from the command's options. */
function libraryQuery(ctx: Ctx, sorts: readonly string[] = LIBRARY_SORTS) {
  const q = new URLSearchParams();
  const set = (k: string, v: string | number | undefined) => v !== undefined && v !== "" && q.set(k, String(v));
  set("profile", oneOf(ctx, "profile", ALL_USES));
  set("role", oneOf(ctx, "role", ROLES));
  set("backend", oneOf(ctx, "backend", BACKENDS));
  set("source", oneOf(ctx, "source", ["ollama", "huggingface"] as const));
  set("sort", oneOf(ctx, "sort", sorts));
  set("publisher", str(ctx, "publisher"));
  for (const k of ["fits", "installed", "commercial"]) if (flag(ctx, k)) q.set(k, "1");
  if (flag(ctx, "curated") && flag(ctx, "estimated")) throw usageError("--curated ou --estimated, pas les deux");
  if (flag(ctx, "curated")) q.set("curated", "1");
  if (flag(ctx, "estimated")) q.set("curated", "0");
  for (const [opt, key] of [["max-gb", "maxGB"], ["budget", "memGB"], ["page", "page"], ["limit", "pageSize"]] as const) {
    const n = int(ctx, opt);
    if (n !== undefined && n <= 0) throw usageError(`--${opt} attend un nombre positif`);
    set(key, n);
  }
  return q;
}

const fetchPage = (ctx: Ctx, q: URLSearchParams) => viaApi<Page>(ctx, () => libraryPage(q) as Promise<Page>, "GET", `/api/machine/library?${q}`);
const fetchOverview = (ctx: Ctx, q: URLSearchParams) => viaApi<Overview>(ctx, () => machineOverview(q), "GET", `/api/machine?${q}`);

function catalogLine(cat: CatalogInfo) {
  const origin = cat.origin === "synced" ? "synchronisé" : cat.origin === "snapshot" ? "instantané livré avec le code" : "noyau seul";
  return `catalogue ${origin}${cat.generatedAt ? ` du ${cat.generatedAt.slice(0, 10)}` : ""} · ${cat.total} modèles dont ${cat.curated} vérifiés`;
}

async function libraryList(ctx: Ctx) {
  const q = libraryQuery(ctx, ["quality", "speed", "size"]);
  if (oneOf(ctx, "catalog", ["core", "full"] as const) !== "full") q.set("curated", "1");
  if (!q.has("pageSize")) q.set("pageSize", "200");
  const page = await fetchPage(ctx, q);
  if (out.json) return printJson({ modelMemoryGB: page.modelMemoryGB, total: page.total, models: page.items });
  if (!out.quiet) info(c.dim(wrap(`${gb(page.modelMemoryGB)} utilisables par un modèle · ${catalogLine(page.catalog)}`, termWidth())));
  table(
    page.items.map((m) => ({ nom: m.name, niveau: tier(m), taille: gb(m.sizeGB), memoire: gb(m.needGB), verdict: fitText(m.fit), debit: speed(m), roles: m.roles.map((r) => ROLE_LETTER[r]).join(""), installe: m.installed ? c.green("oui") : "" })),
    [
      { key: "nom", label: "MODÈLE", max: 26 },
      { key: "niveau", label: "NIV." },
      { key: "taille", label: "TAILLE" },
      { key: "memoire", label: "MÉM." },
      { key: "verdict", label: "VERDICT" },
      { key: "debit", label: "DÉBIT" },
      { key: "installe", label: "INST." },
      { key: "roles", label: "RÔLES" },
    ],
  );
  if (!out.quiet) {
    if (page.total > page.items.length) print(c.dim(`${page.items.length} sur ${page.total} : --limit pour en voir plus.`));
    print(c.dim("≈ débit estimé (bande passante mémoire), sinon mesuré (models speed) · est. : niveau estimé\nRôles : L premier contact (lead), B exécutant (builder), R relecteur (reviewer), E embedding"));
  }
}

async function librarySearch(ctx: Ctx) {
  const q = libraryQuery(ctx);
  if (ctx.args.length) q.set("q", ctx.args.join(" "));
  if (!q.has("pageSize")) q.set("pageSize", "30");
  const page = await fetchPage(ctx, q);
  if (out.json) return printJson(page);
  if (!out.quiet) info(c.dim(wrap(`${page.total} modèle(s) · jugés pour ${gb(page.modelMemoryGB)}${q.has("memGB") ? " (--budget)" : " utilisables ici"} · ${catalogLine(page.catalog)}`, termWidth())));
  table(
    page.items.map((m) => ({ nom: m.name, niveau: tier(m), taille: gb(m.sizeGB), memoire: gb(m.needGB), verdict: fitText(m.fit), moteurs: m.backends.join(","), licence: m.license ?? "" })),
    [
      { key: "nom", label: "MODÈLE", max: 30 },
      { key: "niveau", label: "NIV." },
      { key: "taille", label: "TAILLE" },
      { key: "memoire", label: "MÉM." },
      { key: "verdict", label: "VERDICT" },
      { key: "moteurs", label: "MOTEURS", max: 20 },
      { key: "licence", label: "LICENCE" },
    ],
  );
  if (!out.quiet && page.pages > 1) print(c.dim(`Page ${page.page}/${page.pages} : --page ${Math.min(page.pages, page.page + 1)} pour la suite.`));
}

/** The overview query: backend and catalogue (checked core by default). */
function overviewQuery(ctx: Ctx) {
  const q = new URLSearchParams();
  const backend = oneOf(ctx, "backend", BACKENDS);
  if (backend) q.set("backend", backend);
  if ((oneOf(ctx, "catalog", ["core", "full"] as const) ?? "core") === "core") q.set("catalog", "core");
  return q;
}

function overviewHeader(o: Overview) {
  info(c.dim(wrap(`${gb(o.hardware.modelMemoryGB)} utilisables par un modèle · moteur : ${o.backend ?? "tous"} · ${catalogLine(o.catalog)}`, termWidth())));
}

async function libraryRecommend(ctx: Ctx) {
  const o = await fetchOverview(ctx, overviewQuery(ctx));
  if (out.json) return printJson({ backend: o.backend ?? null, modelMemoryGB: o.hardware.modelMemoryGB, roles: o.roles });
  if (!out.quiet) overviewHeader(o);
  for (const r of o.roles as RoleRecommendation[]) {
    print();
    print(c.bold(ROLE_TITLE[r.role] ?? r.role));
    for (const slot of ["best", "lighter", "ambitious"] as const) {
      const p = r[slot];
      print(`  ${SLOT[slot].padEnd(16)}${p ? `${c.bold(p.name)}${p.estimated ? c.yellow(" (estimé)") : ""}` : c.dim("—")}`);
      if (p) print(c.dim(wrap(p.why, termWidth(), " ".repeat(18))));
    }
    print(`  ${"déjà installé".padEnd(16)}${r.installed ? c.green(r.installed) : c.dim("aucun")}`);
  }
}

async function libraryMissing(ctx: Ctx) {
  const o = await fetchOverview(ctx, overviewQuery(ctx));
  const missing = o.missing as MissingModel[];
  const totalGB = Math.round(missing.reduce((s, m) => s + m.sizeGB, 0) * 10) / 10;
  if (out.json) return printJson({ backend: o.backend ?? null, missing, totalGB });
  if (out.quiet) return missing.forEach((m) => print(m.pull));
  overviewHeader(o);
  if (!missing.length) return print(c.green("✓ Tous les modèles conseillés sont installés."));
  table(
    missing.map((m) => ({ nom: m.name, taille: gb(m.sizeGB), memoire: gb(m.needGB), verdict: fitText(m.fit), pour: m.for.map((f) => `${f.role}/${SLOT[f.pick]}`).join(", ") })),
    [
      { key: "nom", label: "MODÈLE", max: 30 },
      { key: "taille", label: "TAILLE" },
      { key: "memoire", label: "MÉM." },
      { key: "verdict", label: "VERDICT" },
      { key: "pour", label: "CONSEILLÉ POUR" },
    ],
  );
  print();
  print(`${missing.length} modèle(s), ${gb(totalGB)} à télécharger. Millikin ne télécharge rien de lui-même ; pour les installer :`);
  for (const m of missing) print(`  ${m.pull}`);
}

// ---------------------------------------------------------------- info

const sourceLine = (s: ModelSource) =>
  s.kind === "ollama"
    ? `Ollama ${s.tag} · ${s.quant ?? "Q4_K_M"} · ${gb(s.sizeGB)}${s.aliases?.length ? ` · aussi ${s.aliases.join(", ")}` : ""}`
    : `Hugging Face ${s.repo} · ${s.format.toUpperCase()}${s.sizeGB ? ` · ${gb(s.sizeGB)}` : ""}${s.gated ? " · accès restreint" : ""}${s.vllm === false ? " · architecture hors vLLM" : ""}`;

const COMMERCIAL: Record<string, string> = { yes: "usage commercial permis", terms: "usage commercial selon la licence", no: "pas d'usage commercial" };

async function libraryInfo(ctx: Ctx) {
  const name = arg(ctx, 0, "<nom|repo>");
  const q = new URLSearchParams({ q: name, pageSize: "200" });
  const page = await fetchPage(ctx, q);
  const key = name.toLowerCase();
  const keys = (m: LibraryModel) => [m.name, ...(m.sources ?? []).flatMap((s) => (s.kind === "ollama" ? [s.tag, ...(s.aliases ?? [])] : [s.repo]))].map((x) => x.toLowerCase());
  const m = page.items.find((x) => keys(x).includes(key)) ?? (page.items.length === 1 ? page.items[0] : undefined);
  if (!m) {
    const close = page.items.slice(0, 6).map((x) => x.name);
    throw new CliError(`Modèle introuvable dans le catalogue : ${name}`, EXIT.notFound, close.length ? `Proches : ${close.join(", ")}` : "Cherche-le : millikin models search <texte>");
  }
  // Where it ranks for each backend that can run it.
  const placements: { backend: Backend; role: string; slot: string }[] = [];
  for (const backend of m.backends) {
    const o = await fetchOverview(ctx, new URLSearchParams({ backend }));
    for (const r of o.roles as RoleRecommendation[]) {
      for (const slot of ["best", "lighter", "ambitious"] as const) if (r[slot]?.name === m.name) placements.push({ backend, role: r.role, slot: SLOT[slot] });
      if (r.installed === m.name) placements.push({ backend, role: r.role, slot: "déjà installé" });
    }
  }
  const sources = (m.sources ?? []).map((s) => ({ ...s, commands: commandsFor(s) }));
  if (out.json) return printJson({ ...m, sources, placements, modelMemoryGB: page.modelMemoryGB });
  print(c.bold(m.name) + (m.estimated ? c.yellow("  (fiche estimée : niveau et rôles déduits des sources)") : c.green("  (fiche vérifiée)")));
  fields([
    ["Famille", m.family],
    ["Éditeur", m.publisher],
    ["Niveau", `${m.tier}/5${m.estimated ? " (estimé)" : ""}`],
    ["Paramètres", m.totalParams ? `${m.totalParams} G au total, ${m.params} G actifs (MoE)` : `${m.params} G`],
    ["Contexte", m.ctx ? `${m.ctx} k jetons` : ""],
    ["Capacités", [m.tools && "outils", m.thinking && "réflexion", m.vision && "images"].filter(Boolean).join(", ") || "—"],
    ["Usages", m.uses.join(", ")],
    ["Rôles", m.roles.join(", ") || "aucun (pas d'appels d'outils)"],
    ["Licence", m.license ? `${m.license}${m.commercial ? ` (${COMMERCIAL[m.commercial]})` : ""}` : "inconnue"],
    ["Accès restreint", m.gated ? "oui (accepter les conditions sur Hugging Face, jeton HF_TOKEN)" : ""],
    ["Publié", m.released],
    ["Popularité", [m.downloads && `${m.downloads.toLocaleString("fr-FR")} téléchargements / 30 j`, m.likes && `${m.likes.toLocaleString("fr-FR")} likes`, m.pulls && `${m.pulls.toLocaleString("fr-FR")} pulls Ollama`].filter(Boolean).join(" · ")],
    ["Ici", `${gb(m.needGB)} en mémoire sur ${gb(page.modelMemoryGB)} : ${FIT[m.fit]}${m.tokensPerSec ? ` · ${speed(m)}` : ""}${m.installed ? " · installé" : ""}`],
    ["Moteurs", m.backends.join(", ")],
    ["Note", m.note],
  ]);
  print();
  print(c.bold("Sources"));
  for (const s of sources) {
    print(`  ${sourceLine(s)}`);
    for (const cmd of s.commands) print(c.dim(`    ${cmd}`));
  }
  print();
  print(c.bold("Recommandations"));
  if (!placements.length) print(c.dim("  Conseillé pour aucun rôle sur cette machine."));
  for (const p of placements) print(`  ${p.backend.padEnd(9)} ${(ROLE_TITLE[p.role] ?? p.role).padEnd(26)} ${p.slot}`);
}

// ---------------------------------------------------------------- sync

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function printSync(r: SyncResult) {
  if (out.json) return printJson(r);
  print(`${c.green("✓")} ${r.models} modèles (Ollama ${r.counts.ollama ?? 0}, Hugging Face ${r.counts.huggingface ?? 0}, les deux ${r.counts.both ?? 0}) en ${r.seconds} s`);
  print(c.dim(`${r.requests} requête(s), ${r.cached} page(s) reprise(s) du cache, ${r.errors.length} erreur(s)`));
  for (const e of r.errors.slice(0, 5)) print(c.yellow(`  ${e}`));
}

async function syncRemote(b: RemoteBackend) {
  const { sync } = await b.json<{ sync: CatalogSyncJob }>("POST", "/api/machine/catalog");
  let shown = 0;
  let job = sync;
  const { interrupted } = await interruptible(
    async () => {
      for (;;) {
        const fresh = job.progress.slice(shown);
        for (const m of fresh) info(c.dim(wrap(`· ${m}`, termWidth())));
        shown = job.progress.length;
        if (!job.running) return;
        await sleep(1500);
        job = (await b.json<{ sync: CatalogSyncJob }>("GET", "/api/machine/catalog")).sync;
        // The server keeps the last 50 lines: never print a line twice when it trims them.
        shown = Math.min(shown, job.progress.length);
      }
    },
    () => {
      info(c.yellow("\n⏸ Détaché : la synchronisation continue sur le serveur."));
      process.exit(EXIT.interrupted);
    },
  );
  if (interrupted) return EXIT.interrupted;
  if (job.error) throw new CliError(`Synchronisation impossible : ${job.error}`, EXIT.error);
  if (job.result) printSync(job.result);
}

async function librarySync(ctx: Ctx) {
  if (ctx.backend instanceof RemoteBackend) return syncRemote(ctx.backend);
  const controller = new AbortController();
  info(c.dim(wrap(`Synchronisation du catalogue (métadonnées publiques de Hugging Face, ollama.com et vLLM) dans ${dataDir()}…`, termWidth())));
  const { value, interrupted } = await interruptible(
    () =>
      syncCatalog(dataDir(), (m) => info(c.dim(wrap(`· ${m}`, termWidth()))), controller.signal).catch((e) => {
        if (e instanceof Error && e.name === "LocalOnlyError") throw new CliError(e.message, EXIT.unsupported, "millikin local status · millikin help local");
        if (controller.signal.aborted) return undefined;
        throw e;
      }),
    () => controller.abort(),
  );
  if (interrupted || !value) {
    info(c.yellow("Synchronisation interrompue : les pages déjà lues restent en cache, relance pour reprendre."));
    return EXIT.interrupted;
  }
  printSync(value);
  if (!out.json && !out.quiet) print(c.dim(catalogLine(loadCatalog(dataDir()).info)));
}

// ---------------------------------------------------------------- group

const FILTERS: OptionSpec[] = [
  { name: "profile", value: "<usage>", description: `Usage : ${ALL_USES.join(", ")}.` },
  { name: "role", value: "<rôle>", description: "Rôle Millikin : lead, builder, reviewer ou embedding." },
  { name: "backend", value: "<moteur>", description: "ollama, vllm ou llamacpp : modèles que ce moteur sert, taille de sa source." },
  { name: "fits", description: "Seulement ceux qui tiennent en mémoire (fluide ou juste)." },
  { name: "installed", description: "Seulement ceux installés dans Ollama." },
];
const CATALOG_OPT: OptionSpec = { name: "catalog", value: "core|full", description: "core : noyau vérifié (défaut) ; full : tout le catalogue (niveaux estimés en secours)." };
const BACKEND_OPT: OptionSpec = { name: "backend", value: "ollama|vllm", description: "Juger pour ce moteur (taille et format de sa source ; vllm pour une VM GPU)." };

export const libraryGroup: CommandGroup = {
  id: "library",
  title: "Bibliothèque de modèles",
  description:
    "Le catalogue de modèles (noyau vérifié + catalogue étendu Ollama et Hugging Face) jugé pour cette machine : mémoire requise, verdict, débit, rôles conseillés. Mêmes chiffres que la page Machine. Rien n'est téléchargé : les commandes ollama pull ou hfmodels.py sont affichées, à lancer soi-même.",
  commands: [
    {
      name: "models library",
      aliases: ["model library", "models lib"],
      usage: "models library [--profile <u>] [--role <r>] [--fits] [--installed] [--max-gb <n>] [--sort quality|speed|size] [--limit <n>] [--backend <m>] [--catalog full]",
      summary: "Modèles jugés pour cette machine : niveau, taille, mémoire, verdict, débit, rôles",
      description:
        "Verdict : fluide (≤ 85 % de la mémoire utilisable par un modèle), juste (≤ 100 %), trop gros. Le débit est mesuré quand millikin models speed l'a enregistré, sinon estimé d'après la bande passante mémoire (≈). Par défaut le noyau vérifié ; --catalog full ajoute le catalogue étendu (niveaux estimés).",
      options: [
        ...FILTERS,
        { name: "max-gb", value: "<n>", description: "Mémoire requise au plus (Go)." },
        { name: "sort", value: "<tri>", description: "quality, speed ou size (ordre du catalogue sinon)." },
        { name: "limit", short: "n", value: "<n>", description: "Nombre de lignes (200 au plus)." },
        CATALOG_OPT,
      ],
      examples: ["millikin models library --fits --sort quality", "millikin models library --role builder --installed", "millikin models library --profile code --max-gb 20 --json"],
      run: libraryList,
    },
    {
      name: "models search",
      aliases: ["model search"],
      usage: "models search [texte] [--source ollama|huggingface] [--backend <m>] [--publisher <x>] [--profile <u>] [--role <r>] [--curated|--estimated] [--commercial] [--fits] [--budget <Go>] [--sort <tri>] [--page <n>] [--limit <n>]",
      summary: "Chercher dans tout le catalogue (Ollama + Hugging Face), filtrer, juger pour un budget",
      description:
        "Tous les mots du texte doivent apparaître dans le nom, la famille, l'éditeur, la note ou une source (tag, dépôt). --budget juge la mémoire contre une mémoire GPU donnée (ex. une VM GPU jointe d'ici) au lieu de celle de cette machine, comme le sélecteur « Juger pour » de la page Machine. Le niveau « est. » est estimé (taille, date, capacités), sinon vérifié.",
      options: [
        { name: "source", value: "<source>", description: "ollama ou huggingface." },
        { name: "publisher", value: "<x>", description: "Éditeur Hugging Face (Qwen, meta-llama, mistralai…)." },
        ...FILTERS.filter((o) => o.name !== "installed"),
        { name: "curated", description: "Seulement les modèles vérifiés." },
        { name: "estimated", description: "Seulement les modèles estimés." },
        { name: "commercial", description: "Licence qui permet l'usage commercial (éventuellement sous conditions)." },
        { name: "budget", value: "<Go>", description: "Mémoire GPU contre laquelle juger." },
        { name: "sort", value: "<tri>", description: "quality, popularity, recent, size, speed ou params." },
        { name: "page", value: "<n>", description: "Page (1 par défaut)." },
        { name: "limit", short: "n", value: "<n>", description: "Modèles par page (30 par défaut, 200 au plus)." },
      ],
      examples: ["millikin models search qwen coder --fits", "millikin models search --source huggingface --backend vllm --budget 80 --sort quality", "millikin models search --publisher mistralai --commercial --json"],
      run: librarySearch,
    },
    {
      name: "models recommend",
      aliases: ["model recommend", "models reco"],
      usage: "models recommend [--backend ollama|vllm] [--catalog full]",
      summary: "Modèle conseillé par rôle : meilleur, plus léger, plus ambitieux, déjà installé",
      description:
        "Pour chaque rôle Millikin (premiers contacts, exécutants, relecteurs, embedding) : le meilleur modèle qui tourne de façon fluide et assez vite, un plus léger (≤ 80 % de sa mémoire), un plus ambitieux (niveau au-dessus, serré ou plus lent) et le meilleur déjà installé, chacun avec sa justification. Les modèles estimés ne sont proposés qu'à défaut de modèle vérifié.",
      options: [BACKEND_OPT, CATALOG_OPT],
      examples: ["millikin models recommend", "millikin models recommend --backend vllm --catalog full", "millikin models recommend --json"],
      run: libraryRecommend,
    },
    {
      name: "models missing",
      aliases: ["model missing"],
      usage: "models missing [--backend ollama|vllm] [--catalog full]",
      summary: "Modèles conseillés non installés : taille totale et commandes pour les installer",
      description: "Aucun téléchargement automatique : la commande affiche ollama pull (ou hfmodels.py download pour vLLM) à lancer soi-même. --quiet n'affiche que les commandes.",
      options: [BACKEND_OPT, CATALOG_OPT],
      examples: ["millikin models missing", "millikin models missing --quiet | sh   # après relecture"],
      run: libraryMissing,
    },
    {
      name: "models info",
      aliases: ["model info"],
      usage: "models info <nom|repo>",
      summary: "Fiche d'un modèle : sources, formats, tailles, licence, capacités, rôles, commandes",
      description: "Accepte un nom du catalogue, un tag Ollama ou un dépôt Hugging Face. Donne les commandes pour chaque source (ollama pull, hfmodels.py download/serve) et la place du modèle dans les recommandations par rôle, pour chaque moteur qui le sert.",
      examples: ["millikin models info qwen3:8b", "millikin models info Qwen/Qwen3-32B-FP8", "millikin models info gpt-oss:20b --json"],
      run: libraryInfo,
    },
    {
      name: "models sync",
      aliases: ["model sync", "catalog sync"],
      usage: "models sync",
      summary: "Mettre à jour le catalogue étendu depuis Hugging Face, ollama.com et vLLM",
      description:
        "Lit les métadonnées publiques (aucun poids téléchargé) et écrit model-catalog.json dans le dossier de données ; quelques minutes, les sources sont interrogées poliment. Les pages lues sont gardées en cache : Ctrl-C interrompt proprement et une relance reprend. Refusé en mode 100 % local (code 7). Avec --server, la synchronisation tourne sur le serveur (Ctrl-C détache).",
      examples: ["millikin models sync", "millikin models sync --server http://gpu.local:3210"],
      run: librarySync,
    },
  ],
};
