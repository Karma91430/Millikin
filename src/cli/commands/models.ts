// Providers, models (default choice, test) and usage.
import { listSpeedTargets, measureSpeed, saveSpeed, type SpeedResult, type SpeedTarget } from "../../lib/speedtest";
import type { Row } from "../core/backend";
import { interruptible } from "../core/follow";
import { c, CliError, EXIT, fields, info, out, print, printJson, table, usageError } from "../core/output";
import type { CommandGroup, Ctx } from "../core/registry";
import { arg, choose, flag, int, pick, str } from "../core/util";

/** A provider by slug, id or name. */
export async function findProvider(ctx: Ctx, ref: string): Promise<Row> {
  const rows = await ctx.backend.list("providers");
  return rows.find((p) => p.slug === ref) ?? pick(rows, ref, "Fournisseur");
}

async function providersList(ctx: Ctx) {
  const [rows, models] = await Promise.all([ctx.backend.list("providers"), ctx.backend.list("models")]);
  if (out.json) return printJson(rows.map((p) => ({ ...p, api_key: p.api_key ? "••••••••" : "" })));
  table(
    rows.map((p) => ({ id: p.id, slug: p.slug, nom: p.name, type: p.type, actif: p.enabled ? c.green("oui") : c.dim("non"), modeles: models.filter((m) => m.provider_id === p.id).length, adresse: p.base_url })),
    [
      { key: "id", label: "ID" },
      { key: "slug", label: "SLUG" },
      { key: "nom", label: "NOM", max: 22 },
      { key: "type", label: "TYPE" },
      { key: "actif", label: "ACTIF" },
      { key: "modeles", label: "MODÈLES" },
      { key: "adresse", label: "ADRESSE" },
    ],
  );
}

async function providerTest(ctx: Ctx) {
  const targets = ctx.args.length ? [await findProvider(ctx, ctx.args[0])] : (await ctx.backend.list("providers")).filter((p) => p.enabled);
  let failed = 0;
  const results = [];
  for (const p of targets) {
    const r = await ctx.backend.testProvider(p.id);
    results.push({ provider: p.slug, ...r });
    if (!r.ok) failed++;
    if (!out.json && !out.quiet) print(`${r.ok ? c.green("✓") : c.red("✗")} ${p.name} (${p.slug}) : ${r.ok ? r.detail : r.error}`);
  }
  if (out.json) printJson(results);
  return failed ? EXIT.error : EXIT.ok;
}

async function providerDiscover(ctx: Ctx) {
  const p = ctx.args[0] ? await findProvider(ctx, ctx.args[0]) : undefined;
  const r = await ctx.backend.discover(p?.id);
  if (out.json) return printJson(r);
  for (const x of r) print(x.error ? `${c.red("✗")} ${x.provider} : ${x.error}` : `${c.green("✓")} ${x.provider} : ${x.total} modèles (${x.added} nouveaux)`);
}

async function providerToggle(ctx: Ctx, enabled: boolean) {
  const p = await findProvider(ctx, arg(ctx, 0, "<fournisseur>"));
  await ctx.backend.save("providers", { id: p.id, enabled });
  if (!out.quiet) print(`${p.name} ${enabled ? "activé" : "désactivé"}.`);
}

async function modelsList(ctx: Ctx) {
  const kind = str(ctx, "kind");
  const [refs, settings] = await Promise.all([ctx.backend.modelRefs(), ctx.backend.settings()]);
  const rows = refs.filter((m) => !kind || m.kind === kind);
  if (out.json) return printJson(rows);
  table(
    rows.map((m) => ({
      ref: m.ref,
      type: m.kind,
      outils: m.kind === "chat" ? (m.supports_tools ? "oui" : c.dim("non")) : "",
      defaut: m.ref === settings.default_model ? c.green("chat") : m.ref === settings.embedding_model ? c.green("embedding") : m.ref === settings.escalation_model ? c.yellow("secours") : "",
      fournisseur: m.provider,
    })),
    [
      { key: "ref", label: "MODÈLE", max: 44 },
      { key: "type", label: "TYPE" },
      { key: "outils", label: "OUTILS" },
      { key: "defaut", label: "DÉFAUT" },
      { key: "fournisseur", label: "FOURNISSEUR" },
    ],
  );
}

async function modelTest(ctx: Ctx) {
  const ref = ctx.args[0] ?? (await ctx.backend.settings()).default_model;
  const r = await ctx.backend.testModel(ref);
  if (out.json) printJson({ model: ref, ...r });
  else print(r.ok ? `${c.green("✓")} ${ref} répond en ${r.latency_ms} ms : ${r.reply}` : `${c.red("✗")} ${ref} : ${r.error}`);
  return r.ok ? EXIT.ok : EXIT.error;
}

async function modelDefault(ctx: Ctx) {
  const key = str(ctx, "role") === "embedding" ? "embedding_model" : str(ctx, "role") === "escalation" ? "escalation_model" : "default_model";
  if (str(ctx, "role") && !["chat", "embedding", "escalation"].includes(str(ctx, "role")!)) throw usageError("--role : chat, embedding ou escalation");
  const ref = ctx.args[0];
  if (!ref) {
    const s = await ctx.backend.settings();
    if (out.json) return printJson({ default_model: s.default_model, embedding_model: s.embedding_model, escalation_model: s.escalation_model });
    return fields([
      ["Chat", s.default_model],
      ["Embedding", s.embedding_model],
      ["Secours", s.escalation_model || c.dim("(aucun)")],
    ]);
  }
  const refs = await ctx.backend.modelRefs();
  if (ref !== "" && !refs.some((m) => m.ref === ref)) throw new CliError(`Modèle inconnu : ${ref}`, EXIT.notFound, "Liste : millikin models (forme fournisseur/modèle, ex. ollama/qwen3:8b)");
  await ctx.backend.setSettings({ [key]: ref });
  if (!out.quiet) print(`${c.green("✓")} ${key} = ${ref}`);
}

async function usage(ctx: Ctx) {
  const days = int(ctx, "days", 7)!;
  const u = (await ctx.backend.usage(days)) as {
    totals: { calls: number; prompt_tokens: number; completion_tokens: number; avg_latency: number; errors: number };
    byModel: { provider: string; model: string; calls: number; prompt_tokens: number; completion_tokens: number; avg_latency: number; errors: number }[];
  };
  if (out.json) return printJson(u);
  print(`${days} derniers jours : ${u.totals.calls} appels, ${u.totals.prompt_tokens} + ${u.totals.completion_tokens} jetons, ${Math.round(u.totals.avg_latency)} ms en moyenne, ${u.totals.errors ?? 0} erreurs`);
  if (u.byModel.length) {
    print();
    table(
      u.byModel.map((m) => ({ modele: `${m.provider}/${m.model}`, appels: m.calls, jetons: `${m.prompt_tokens} + ${m.completion_tokens}`, latence: `${Math.round(m.avg_latency)} ms`, erreurs: m.errors || "" })),
      [
        { key: "modele", label: "MODÈLE", max: 40 },
        { key: "appels", label: "APPELS" },
        { key: "jetons", label: "JETONS" },
        { key: "latence", label: "LATENCE" },
        { key: "erreurs", label: "ERREURS" },
      ],
    );
  }
}

const PROMPTS: Record<string, number> = { short: 32, long: 2000 };

async function speedTarget(ctx: Ctx): Promise<SpeedTarget> {
  const lists = await listSpeedTargets(str(ctx, "provider"));
  if (!lists.length) throw new CliError(str(ctx, "provider") ? `Fournisseur introuvable ou non mesurable : ${str(ctx, "provider")}` : "Aucun fournisseur Ollama ou compatible OpenAI actif", EXIT.notFound);
  const all = lists.flatMap((l) => l.models.map((model) => ({ ref: `${l.provider.slug}/${model}`, model, provider: l.provider })));
  for (const l of lists) if (l.error) info(c.yellow(`${l.provider.name} : ${l.error}`));
  const ref = ctx.args[0];
  if (ref) {
    const t = all.find((x) => x.ref === ref) ?? all.find((x) => x.model === ref);
    if (!t) throw new CliError(`Modèle introuvable chez les fournisseurs actifs : ${ref}`, EXIT.notFound, "Sans argument, la commande propose la liste.");
    return t;
  }
  return choose(
    "Modèle à mesurer :",
    all.map((t) => ({ label: t.ref, group: t.provider.name, value: t })),
  );
}

function bar(done: number, total: number, label: string) {
  if (out.json || out.quiet || !process.stderr.isTTY) return;
  const w = 24;
  const fill = Math.round((done / Math.max(1, total)) * w);
  process.stderr.write(`\r${"█".repeat(fill)}${"░".repeat(w - fill)} ${done}/${total} ${label}\x1b[K`);
}

function printSpeed(r: SpeedResult) {
  const row = (label: string, s: { median: number; min: number; max: number } | null, unit: string) => (s ? { mesure: label, mediane: `${s.median} ${unit}`, min: `${s.min}`, max: `${s.max}` } : null);
  print(`${c.bold(r.ref)} ${c.dim(`· ${r.runs} mesure(s) × ${r.concurrency} requête(s) · ${r.maxTokens} jetons max · prompt ≈ ${r.promptTokens} jetons`)}`);
  table(
    [
      row("Génération", r.genTokensPerSec, "jetons/s"),
      row("Prompt (prefill)", r.promptTokensPerSec, "jetons/s"),
      row("1er jeton (TTFT)", r.ttftMs, "ms"),
    ].filter((x): x is NonNullable<typeof x> => !!x),
    [
      { key: "mesure", label: "MESURE" },
      { key: "mediane", label: "MÉDIANE" },
      { key: "min", label: "MIN" },
      { key: "max", label: "MAX" },
    ],
  );
  fields([
    ["Débit agrégé", r.aggregateTokensPerSec === null ? "" : `${r.aggregateTokensPerSec} jetons/s pour ${r.concurrency} requêtes simultanées`],
    ["Chargement", r.loadMs === null ? "" : `${r.loadMs} ms`],
    ["Mémoire", r.memoryGB === null ? "" : `${r.memoryGB} Go (dont ${r.vramGB} Go en mémoire GPU)`],
  ]);
  if (r.source === "chunks") print(c.yellow("Estimation : le serveur ne renvoie pas l'usage, les jetons sont comptés par fragments du flux."));
  if (r.providerType !== "ollama") print(c.dim("Prefill estimé : jetons du prompt / temps jusqu'au premier jeton (réseau et file d'attente compris)."));
}

async function modelSpeed(ctx: Ctx) {
  const target = await speedTarget(ctx);
  const prompt = str(ctx, "prompt");
  if (prompt && !(prompt in PROMPTS)) throw usageError("--prompt : short ou long");
  const opts = {
    runs: int(ctx, "runs", 3)!,
    maxTokens: int(ctx, "max-tokens", 256)!,
    promptTokens: int(ctx, "prompt-tokens") ?? PROMPTS[prompt ?? "short"],
    concurrency: int(ctx, "concurrency", 1)!,
    cold: flag(ctx, "cold"),
  };
  if (opts.runs < 1 || opts.maxTokens < 1 || opts.concurrency < 1 || opts.promptTokens < 1) throw usageError("--runs, --max-tokens, --concurrency et --prompt-tokens attendent des nombres positifs");
  if (opts.cold && target.provider.type !== "ollama") info(c.yellow("--cold ne décharge que les modèles Ollama : mesure à chaud."));
  const controller = new AbortController();
  info(c.dim(`Mesure de ${target.ref}…`));
  const { value, interrupted } = await interruptible(
    () => measureSpeed(target, { ...opts, signal: controller.signal }, (p) => bar(p.done, p.total, p.label)).catch((e) => {
      if (controller.signal.aborted) return undefined;
      throw e;
    }),
    () => controller.abort(),
  );
  if (!out.json && !out.quiet && process.stderr.isTTY) process.stderr.write("\r\x1b[K");
  if (interrupted || !value) {
    info(c.yellow("Mesure annulée."));
    return EXIT.interrupted;
  }
  if (!flag(ctx, "no-save") && value.genTokensPerSec.median > 0) saveSpeed(target.model, value.genTokensPerSec.median);
  if (out.json) printJson(value);
  else if (out.quiet) print(String(value.genTokensPerSec.median));
  else {
    printSpeed(value);
    if (!flag(ctx, "no-save")) print(c.dim(`Débit enregistré pour ${target.model} (réglage model_speeds).`));
  }
}

export const modelsGroup: CommandGroup = {
  id: "models",
  title: "Modèles et fournisseurs",
  description: "Les fournisseurs (Ollama, API compatibles OpenAI, Anthropic, CLI Claude Code / Codex) et leurs modèles, désignés par fournisseur/modèle (ex. ollama/qwen3:8b).",
  commands: [
    { name: "providers", aliases: ["providers list", "provider list", "fournisseurs"], usage: "providers", summary: "Lister les fournisseurs", run: providersList },
    { name: "providers test", aliases: ["provider test"], usage: "providers test [fournisseur]", summary: "Vérifier un fournisseur (ou tous les actifs) et synchroniser ses modèles", examples: ["millikin providers test ollama"], run: providerTest },
    { name: "providers discover", aliases: ["provider discover", "providers sync"], usage: "providers discover [fournisseur]", summary: "Resynchroniser la liste des modèles", run: providerDiscover },
    { name: "providers enable", aliases: ["provider enable"], usage: "providers enable <fournisseur>", summary: "Activer un fournisseur", run: (ctx) => providerToggle(ctx, true) },
    { name: "providers disable", aliases: ["provider disable"], usage: "providers disable <fournisseur>", summary: "Désactiver un fournisseur", run: (ctx) => providerToggle(ctx, false) },
    {
      name: "models",
      aliases: ["models list", "model list", "modeles"],
      usage: "models [--kind chat|embedding]",
      summary: "Lister les modèles disponibles (et les défauts)",
      description: "Synchronise d'abord le catalogue avec Ollama (modèles ajoutés ou retirés en ligne de commande).",
      options: [{ name: "kind", short: "k", value: "<type>", description: "chat ou embedding." }],
      run: modelsList,
    },
    { name: "models test", aliases: ["model test"], usage: "models test [modèle]", summary: "Envoyer un message court à un modèle et mesurer la réponse", examples: ["millikin models test ollama/qwen3:8b"], run: modelTest },
    {
      name: "models default",
      aliases: ["model default", "models use"],
      usage: "models default [modèle] [--role chat|embedding|escalation]",
      summary: "Voir ou choisir le modèle par défaut (chat, embedding, secours)",
      description: "Le modèle par défaut sert aux agents sans modèle propre ; embedding sert aux bases de connaissances ; escalation (secours) reprend une tâche après un rejet ou un échec. Un modèle vide (\"\") retire le secours.",
      options: [{ name: "role", short: "r", value: "<rôle>", description: "chat (défaut), embedding ou escalation." }],
      examples: ["millikin models default", "millikin models default ollama/qwen3:8b", "millikin models default ollama/nomic-embed-text:latest --role embedding"],
      run: modelDefault,
    },
    {
      name: "models speed",
      aliases: ["model speed", "models bench"],
      usage: "models speed [modèle] [--provider <p>] [--runs <n>] [--prompt short|long] [--max-tokens <n>] [--concurrency <n>] [--cold]",
      summary: "Mesurer les jetons/s d'un modèle (génération, prompt, 1er jeton, chargement, mémoire)",
      description:
        "Sans modèle, propose la liste des modèles servis par les fournisseurs actifs : modèles installés d'Ollama, et modèles de chaque serveur compatible OpenAI (vLLM, LM Studio…). Ollama donne ses propres mesures (génération, prompt, chargement) et la mémoire occupée ; pour un serveur compatible OpenAI, la requête est suivie en flux : temps jusqu'au premier jeton, puis débit sur les jetons suivants (usage du serveur, ou comptage des fragments signalé comme estimation). Une requête de chauffe précède les mesures, sauf avec --cold (Ollama : le modèle est déchargé d'abord et son temps de chargement mesuré). --concurrency envoie plusieurs requêtes à la fois et donne le débit agrégé (utile avec vLLM) ; Millikin n'impose pas de limite de concurrence par fournisseur. Le débit médian est enregistré dans le réglage model_speeds (sauf --no-save). Ctrl-C annule.",
      options: [
        { name: "provider", value: "<fournisseur>", description: "Ne proposer que les modèles de ce fournisseur (slug)." },
        { name: "runs", short: "n", value: "<n>", description: "Mesures (3 par défaut) : médiane, min et max." },
        { name: "prompt", value: "<taille>", description: "short (≈ 32 jetons, défaut) ou long (≈ 2000 jetons)." },
        { name: "prompt-tokens", value: "<n>", description: "Prompt synthétique d'environ n jetons (mesure du prefill)." },
        { name: "max-tokens", value: "<n>", description: "Jetons générés au plus par requête (256 par défaut)." },
        { name: "concurrency", short: "c", value: "<n>", description: "Requêtes simultanées par mesure (1 par défaut)." },
        { name: "cold", description: "À froid : décharge le modèle (Ollama) et garde la première mesure." },
        { name: "no-save", description: "Ne pas enregistrer le débit mesuré." },
      ],
      examples: ["millikin models speed", "millikin models speed ollama/qwen3:8b --runs 5", "millikin models speed --provider vllm --concurrency 8 --prompt long", "millikin models speed ollama/qwen3:8b --cold --json"],
      availability: "local",
      localReason: "la mesure part de cette machine vers le fournisseur",
      run: modelSpeed,
    },
    { name: "usage", aliases: ["models usage"], usage: "usage [--days <n>]", summary: "Consommation des modèles (appels, jetons, latence)", options: [{ name: "days", value: "<n>", description: "Période en jours (7 par défaut)." }], run: usage },
  ],
};
