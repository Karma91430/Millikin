// Providers, models (default choice, test) and usage.
import type { Row } from "../core/backend";
import { c, CliError, EXIT, fields, out, print, printJson, table, usageError } from "../core/output";
import type { CommandGroup, Ctx } from "../core/registry";
import { arg, int, pick, str } from "../core/util";

async function findProvider(ctx: Ctx, ref: string): Promise<Row> {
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
    { name: "usage", aliases: ["models usage"], usage: "usage [--days <n>]", summary: "Consommation des modèles (appels, jetons, latence)", options: [{ name: "days", value: "<n>", description: "Période en jours (7 par défaut)." }], run: usage },
  ],
};
