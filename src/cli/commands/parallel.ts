// Parallel mode: the global switch, the number of agents at once, and each provider's concurrency limit with
// where it comes from (manual, measured by a sweep, probed, estimated, default). Engine: src/lib/parallel.ts.
import type { LimitSource } from "../../lib/concurrency";
import { get, type Provider } from "../../lib/db";
import { autoEstimate, clearAutoLimit, modelFor, parallelOverview, probeProvider, PROBE_RULE, SOURCE_LABEL, type ProbeLevel, type ProbeResult } from "../../lib/parallel";
import { interruptible } from "../core/follow";
import { c, duration, EXIT, info, out, print, printJson, table, termWidth, usageError, wrap } from "../core/output";
import type { CommandGroup, Ctx } from "../core/registry";
import { RemoteBackend } from "../core/remote";
import { arg, str, viaApi } from "../core/util";
import { findProvider } from "./models";

type Overview = Awaited<ReturnType<typeof parallelOverview>>;
const API = "/api/parallel";
const MAX_AGENTS = 64;
const RESETTABLE: LimitSource[] = ["measured", "probed", "estimated"];

const fetchOverview = (ctx: Ctx) => viaApi<Overview>(ctx, parallelOverview, "GET", API);

async function parallelShow(ctx: Ctx) {
  const o = await fetchOverview(ctx);
  if (out.json) return printJson(o);
  const a = o.agents;
  print(wrap(`${c.bold("Mode parallèle")} ${a.on ? c.green("activé") : c.dim("désactivé")} · agents simultanés : ${a.maxAgents} ${c.dim(a.auto ? `(auto : ${a.detail})` : "(réglé à la main)")}`, termWidth()));
  print();
  table(
    o.providers.map((p) => ({ slug: p.slug, type: p.type, modele: p.model || c.dim("—"), limite: p.limit.value, source: SOURCE_LABEL[p.limit.source], activite: p.active || p.waiting ? `${p.active} / ${p.waiting} en attente` : "" })),
    [
      { key: "slug", label: "FOURNISSEUR" },
      { key: "type", label: "TYPE" },
      { key: "modele", label: "MODÈLE", max: 26 },
      { key: "limite", label: "LIMITE" },
      { key: "source", label: "SOURCE" },
      { key: "activite", label: "EN COURS" },
    ],
  );
  print();
  for (const p of o.providers) print(wrap(`${c.bold(p.slug)} : ${p.limit.detail}${p.manual ? "" : c.dim(` (${p.sources.map((s) => `${SOURCE_LABEL[s.source]} ${s.value}`).join(", ") || "aucune mesure"})`)}`, termWidth()));
  print(c.dim(wrap("\nPriorité : réglée à la main > mesurée par balayage > sondée > estimée > par défaut. Mode désactivé : comme avant, sans limite d'agents.", termWidth())));
}

async function parallelAuto(ctx: Ctx) {
  const p = str(ctx, "provider") ? await findProvider(ctx, str(ctx, "provider")!) : undefined;
  const { estimates } = await viaApi(ctx, async () => ({ estimates: await autoEstimate({ providerId: p?.id }) }), "POST", API, { action: "auto", providerId: p?.id });
  if (out.json) return printJson(estimates);
  if (!estimates.length) print(c.dim("Aucun fournisseur actif."));
  for (const e of estimates) {
    print(`${c.green("✓")} ${c.bold(e.provider.name)} (${e.model || "sans modèle"}) : ${e.estimate.value} requête(s) simultanée(s)`);
    print(c.dim(wrap(e.estimate.detail, termWidth(), "  ")));
    if (e.estimate.suggestion) print(c.yellow(wrap(e.estimate.suggestion, termWidth(), "  ")));
  }
  if (!out.quiet && estimates.length) print(c.dim("Valeur « estimée » : une sonde (parallel probe) ou un balayage la remplace."));
}

function printProbe(r: ProbeResult) {
  table(
    r.levels.map((l: ProbeLevel) => ({ c: l.c, duree: duration(l.wallMs), debit: `${l.throughput} tok/s`, p50: duration(l.p50), p95: duration(l.p95), erreurs: l.errors || "", retenu: l.c === r.chosen ? c.green("◀") : "" })),
    [
      { key: "c", label: "SIMULT." },
      { key: "duree", label: "DURÉE" },
      { key: "debit", label: "DÉBIT AGRÉGÉ" },
      { key: "p50", label: "P50" },
      { key: "p95", label: "P95" },
      { key: "erreurs", label: "ERREURS" },
      { key: "retenu", label: "" },
    ],
  );
  print(wrap(`${c.bold(`Limite sondée : ${r.chosen}`)} — ${r.detail}`, termWidth()));
  print(c.dim(wrap(PROBE_RULE, termWidth())));
}

async function parallelProbe(ctx: Ctx) {
  const row = await findProvider(ctx, arg(ctx, 0, "<fournisseur>"));
  if (ctx.backend instanceof RemoteBackend) {
    const model = ctx.args[1] ?? (await fetchOverview(ctx)).providers.find((p) => p.id === row.id)?.model;
    if (!model) throw usageError(`Aucun modèle de chat connu pour ${row.slug} : précise-le (millikin parallel probe ${row.slug} <modèle>)`);
    info(c.dim(`Sonde de ${row.slug} (${model}) sur le serveur…`));
    const { probe } = await ctx.backend.json<{ probe: ProbeResult }>("POST", API, { action: "probe", providerId: row.id, model });
    return out.json ? printJson(probe) : printProbe(probe);
  }
  const p = get<Provider>("providers", row.id)!;
  const model = ctx.args[1] ?? modelFor(p);
  if (!model) throw usageError(`Aucun modèle de chat connu pour ${p.slug} : précise-le (millikin parallel probe ${p.slug} <modèle>)`);
  info(c.dim(`Sonde de ${p.slug} (${model}) : 1, 2, 4… petites requêtes simultanées. Ctrl-C annule.`));
  const controller = new AbortController();
  const { value, interrupted } = await interruptible(
    () =>
      probeProvider(p, model, { signal: controller.signal, onLevel: (l) => info(c.dim(`  ${l.c} simultanée(s) : ${l.throughput} tok/s agrégés, p95 ${duration(l.p95)}${l.errors ? `, ${l.errors} erreur(s)` : ""}`)) }).catch((e) => {
        if (controller.signal.aborted) return undefined;
        throw e;
      }),
    () => controller.abort(),
  );
  if (interrupted || !value) {
    info(c.yellow("Sonde annulée : limite inchangée."));
    return EXIT.interrupted;
  }
  if (out.json) return printJson(value);
  printProbe(value);
}

async function parallelReset(ctx: Ctx) {
  const p = await findProvider(ctx, arg(ctx, 0, "<fournisseur>"));
  const source = str(ctx, "source") as LimitSource | undefined;
  if (source && !RESETTABLE.includes(source)) throw usageError(`--source : ${RESETTABLE.join(", ")}`);
  await viaApi(ctx, () => clearAutoLimit(p.id, source ? { source } : {}), "POST", API, { action: "reset", providerId: p.id, source });
  if (!out.quiet) print(`${c.green("✓")} ${p.slug} : ${source ? `valeur ${SOURCE_LABEL[source]} oubliée` : "valeurs mesurée, sondée et estimée oubliées"}${p.max_concurrency ? c.dim(" (la valeur réglée à la main reste prioritaire)") : ""}.`);
}

async function parallelToggle(ctx: Ctx, on: boolean) {
  await ctx.backend.setSettings({ parallel_mode: on ? "on" : "off" });
  if (!out.quiet) print(on ? `${c.green("✓")} Mode parallèle activé : les agents travaillent en même temps, dans la limite de chaque fournisseur.` : "Mode parallèle désactivé : fonctionnement d'avant (ni limite d'agents ni éventail delegate_parallel).");
}

async function parallelMax(ctx: Ctx) {
  const v = arg(ctx, 0, "<n|auto>").toLowerCase();
  const n = Number(v);
  if (v !== "auto" && !(Number.isInteger(n) && n >= 1 && n <= MAX_AGENTS)) throw usageError(`Valeur : auto, ou un entier de 1 à ${MAX_AGENTS}`);
  await ctx.backend.setSettings({ max_concurrent_agents: v });
  if (out.json) return printJson({ max_concurrent_agents: v });
  if (!out.quiet) print(`${c.green("✓")} Agents simultanés : ${v === "auto" ? "auto (limite du fournisseur du modèle)" : v}.`);
}

export const PARALLEL_TOPIC = {
  id: "parallel",
  aliases: ["parallele", "parallelisme", "concurrence"],
  title: "Parallélisme : mode, limites, balayage",
  text: `Mode parallèle (millikin parallel on) : plusieurs agents travaillent en même temps (éventail delegate_parallel, chaînes de tâches plus larges), dans deux limites. Les agents simultanés : max_concurrent_agents (millikin parallel max <n|auto> ; auto = la limite du fournisseur du modèle par défaut). Les requêtes simultanées envoyées à chaque fournisseur : sa limite, vue par millikin parallel show. Mode désactivé : fonctionnement d'avant.

D'où vient la limite d'un fournisseur, par priorité :
  manuelle   réglée sur le fournisseur (champ max_concurrency)
  mesurée    l'optimum d'un balayage (loadtest parallel run)
  sondée     millikin parallel probe : 1, 2, 4… requêtes jusqu'au plafond
  estimée    millikin parallel auto : matériel, modèle, ce qu'expose le serveur
  défaut     selon le type (Ollama 1 à 4, vLLM local relevé par l'estimation)
L'estimation lit OLLAMA_NUM_PARALLEL d'Ollama, ou /v1/models et /metrics de vLLM (longueur de contexte, cache KV). millikin parallel reset <fournisseur> oublie les valeurs automatiques.

Balayage (millikin loadtest parallel run) : N sous-tâches indépendantes lancées avec 1, 2, 4… agents à la fois sur un même modèle, dans des projets cachés, avec vérifications. Préréglages :
  quick      4 sous-tâches, paliers 1 et 2 (Ollama sur un portable)
  standard   16 sous-tâches, paliers 1 à 16 (un bon GPU)
  dgx        32 sous-tâches, paliers 1 à 64 (vLLM sur une VM GPU)
Les paliers au-delà de N ou de la limite du fournisseur sont ignorés : sonde d'abord, ou relève la limite. Mode direct (défaut) : Millikin lance l'éventail ; mode lead : le premier contact doit le lancer lui-même.

Lire le rapport (millikin loadtest parallel show <id>) : speedup = durée du palier 1 / durée du palier ; efficacité = speedup / concurrence ; PIC = appels modèle simultanés au plus fort (le serveur suit-il ?) ; P50/P95 = latence par appel, hors attente. Concurrence optimale : le plus grand palier qui garde 60 % d'efficacité sans hausse d'erreurs (5 points) ni baisse des vérifications (10 points) ; elle devient la limite « mesurée » du fournisseur pour ce modèle (sauf --no-record).`,
};

export const parallelGroup: CommandGroup = {
  id: "parallel",
  title: "Parallélisme",
  description: "Mode parallèle (plusieurs agents en même temps) et limite de requêtes simultanées de chaque fournisseur. Voir millikin help parallel.",
  commands: [
    {
      name: "parallel show",
      aliases: ["parallel"],
      usage: "parallel show",
      summary: "Valeur effective par fournisseur, sa source et son explication, mode global",
      description: "Les fournisseurs jamais estimés le sont d'abord (matériel, modèle, ce que le serveur expose : OLLAMA_NUM_PARALLEL, /v1/models et /metrics de vLLM).",
      run: parallelShow,
    },
    {
      name: "parallel auto",
      usage: "parallel auto [--provider <slug>]",
      summary: "Estimer la limite de chaque fournisseur actif (ou d'un seul)",
      options: [{ name: "provider", value: "<slug>", description: "Seulement ce fournisseur." }],
      examples: ["millikin parallel auto", "millikin parallel auto --provider vllm"],
      run: parallelAuto,
    },
    {
      name: "parallel probe",
      usage: "parallel probe <fournisseur> [modèle]",
      summary: "Sonder un fournisseur : 1, 2, 4… requêtes simultanées jusqu'au plafond de débit",
      description: "Quelques secondes sur un serveur GPU (petites requêtes, après une chauffe). Le résultat devient la limite « sondée » du fournisseur pour ce modèle. Modèle par défaut : le modèle par défaut s'il est chez ce fournisseur, sinon son premier modèle de chat.",
      examples: ["millikin parallel probe vllm", "millikin parallel probe ollama qwen3:8b"],
      run: parallelProbe,
    },
    {
      name: "parallel reset",
      usage: "parallel reset <fournisseur> [--source measured|probed|estimated]",
      summary: "Oublier les limites mesurée, sondée ou estimée d'un fournisseur",
      options: [{ name: "source", value: "<source>", description: "Seulement celle-ci (toutes sinon ; la valeur manuelle n'est pas touchée)." }],
      examples: ["millikin parallel reset vllm --source measured"],
      run: parallelReset,
    },
    { name: "parallel on", usage: "parallel on", summary: "Activer le mode parallèle (réglage parallel_mode)", run: (ctx) => parallelToggle(ctx, true) },
    { name: "parallel off", usage: "parallel off", summary: "Désactiver le mode parallèle (fonctionnement d'avant)", run: (ctx) => parallelToggle(ctx, false) },
    {
      name: "parallel max",
      usage: "parallel max <n|auto>",
      summary: "Agents simultanés au plus (réglage max_concurrent_agents)",
      description: `auto : la limite du fournisseur du modèle par défaut (les agents passent aussi du temps dans leurs outils). Sinon un entier de 1 à ${MAX_AGENTS}. Un projet peut avoir sa propre valeur.`,
      examples: ["millikin parallel max 8", "millikin parallel max auto"],
      run: parallelMax,
    },
  ],
};
