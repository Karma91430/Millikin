// "100 % local" mode: state and compliance report, switch, allowlist. Engine: src/lib/localOnly.ts.
import { LOCAL_ONLY_ENV, localOnlyReport, parseAllowlist, setLocalOnly, type LocalOnlyReport } from "../../lib/localOnly";
import { c, CliError, EXIT, fields, notFound, out, print, printJson, table, termWidth, usageError, wrap } from "../core/output";
import type { CommandGroup, Ctx } from "../core/registry";
import { arg, viaApi } from "../core/util";

const API = "/api/local-only";
const LOCK_HINT = `Le verrou vient de la variable ${LOCAL_ONLY_ENV}=1 de l'environnement : retire-la et relance Millikin (ou la commande).`;

function badge(r: LocalOnlyReport) {
  const lock = r.locked ? c.dim(` (verrouillé par ${LOCAL_ONLY_ENV}=1)`) : "";
  if (!r.enabled) return `${c.dim("○ 100 % local : désactivé")}${lock}`;
  return (r.ok ? c.green("● 100 % local : actif · conforme") : c.yellow(`● 100 % local : actif · ${r.issues.length} point(s) non conforme(s)`)) + lock;
}

const list = (title: string, items: string[]) => {
  if (!items.length) return;
  print();
  print(c.bold(title));
  for (const i of items) print(wrap(`- ${i}`, termWidth(), "  ").replace(/^ {2}/, ""));
};

async function localStatus(ctx: Ctx) {
  const r = await viaApi(ctx, localOnlyReport, "GET", API);
  if (out.json) printJson(r);
  else {
    print(badge(r));
    list(r.enabled ? "Points non conformes" : "Points qui seraient refusés si le mode était actif", r.issues);
    list("Accès externes encore possibles", r.external);
    print();
    fields([
      ["Liste blanche", r.allowlist.join(", ") || c.dim("(vide)")],
      ["Registre npm", r.packageRegistry || c.dim("(aucun)")],
      ["Téléchargements", r.allowModelDownloads ? "modèles autorisés sur action explicite" : "modèles refusés"],
      ["Recherche web", `SearXNG ${r.web.searxng.local ? "local" : c.yellow("non local")} (${r.web.searxng.host}) · secours DuckDuckGo ${r.web.fallback}`],
    ]);
    print();
    table(
      r.providers.map((p) => ({ slug: p.slug, actif: p.enabled ? "oui" : c.dim("non"), local: p.local ? c.green("oui") : c.yellow("non"), hote: p.host, raison: p.reason })),
      [
        { key: "slug", label: "FOURNISSEUR" },
        { key: "actif", label: "ACTIF" },
        { key: "local", label: "LOCAL" },
        { key: "hote", label: "HÔTE", max: 24 },
        { key: "raison", label: "RAISON" },
      ],
    );
  }
  return r.enabled && !r.ok ? EXIT.error : EXIT.ok;
}

async function localSet(ctx: Ctx, on: boolean) {
  let r: LocalOnlyReport;
  try {
    r = await viaApi(
      ctx,
      async () => {
        setLocalOnly(on);
        return localOnlyReport();
      },
      "POST",
      API,
      { on },
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if ((e instanceof Error && e.name === "LocalOnlyError") || /verrouillé/.test(message)) throw new CliError(message, EXIT.environment, LOCK_HINT);
    throw e;
  }
  if (out.json) return printJson(r);
  print(badge(r));
  if (on && r.issues.length) {
    list("À corriger (refusé à l'usage tant que ce n'est pas local)", r.issues);
    print(c.dim("\nDétail : millikin local status"));
  }
  if (on && !out.quiet) print(c.dim(wrap("Sans pare-feu, le mode reste déclaratif pour les programmes que lancent les agents : voir millikin help local.", termWidth())));
}

/** The allowlist entry, normalised as the engine reads it (one host, .suffix, IP or CIDR). */
function entryOf(ctx: Ctx) {
  const raw = arg(ctx, 0, "<hôte|.suffixe|ip|cidr>");
  const parsed = parseAllowlist(raw).raw;
  if (parsed.length !== 1 || /[\s,;]/.test(raw.trim())) throw usageError(`Entrée invalide : ${raw} (un nom d'hôte, .suffixe, une adresse IP ou un CIDR comme 10.8.0.0/16)`);
  return parsed[0];
}

async function localAllow(ctx: Ctx, add: boolean) {
  const entry = entryOf(ctx);
  const current = parseAllowlist((await ctx.backend.settings()).local_allowlist ?? "").raw;
  if (!add && !current.includes(entry)) throw notFound(`${entry} n'est pas dans la liste blanche (${current.join(", ") || "vide"})`);
  const next = add ? [...new Set([...current, entry])] : current.filter((x) => x !== entry);
  await ctx.backend.setSettings({ local_allowlist: next.join(", ") });
  if (out.json) return printJson({ local_allowlist: next });
  if (!out.quiet) print(`${c.green("✓")} Liste blanche : ${next.join(", ") || "(vide)"}`);
}

export const LOCAL_TOPIC = {
  id: "local",
  aliases: ["100-local", "local-only", "souverain"],
  title: "Mode 100 % local",
  text: `Actif, Millikin ne parle qu'aux machines du réseau local et refuse le reste au moment de l'appel : fournisseurs de modèles (une CLI à abonnement comme Claude Code ou Codex n'est jamais locale), SearXNG, pages et API lues par les agents (redirections comprises), serveurs MCP distants, synchronisation du catalogue de modèles. La recherche web de secours (DuckDuckGo) est coupée.

Est local : boucle locale, réseaux privés (10/8, 172.16/12, 192.168/16, fc00::/7), CGNAT / Tailscale (100.64/10), lien-local, localhost, et les noms du réseau local (.local, .lan, .internal, .home.arpa, nom sans point) qui résolvent vers ces adresses. Un nom public est refusé même s'il résout vers une adresse privée, sauf s'il est dans la liste blanche (millikin local allow gpu.exemple.fr).

Limites, sans pare-feu : les commandes lancées par les agents (run_command, run_checks) et les serveurs MCP stdio reçoivent un proxy invalide, mais un programme qui ignore les variables de proxy peut encore sortir ; les serveurs de modèles peuvent eux-mêmes télécharger des poids (HF_HUB_OFFLINE=1 sur la VM) ; un proxy local qui relaie vers le cloud n'est pas détectable. Seul un pare-feu sur la machine rend le mode étanche (voir docs/local-gpu-vm.md).

Verrou : MILLIKIN_LOCAL_ONLY=1 dans l'environnement du serveur (ou de la CLI) force le mode ; il ne peut alors plus être désactivé depuis l'application (millikin local off sort avec le code 8).

  millikin local status        badge, points non conformes, accès encore possibles
  millikin local on            activer (local off pour désactiver)
  millikin local allow 10.8.0.0/16
  millikin doctor              inclut la conformité du mode`,
};

export const localGroup: CommandGroup = {
  id: "local",
  title: "100 % local",
  description: "Le mode qui limite Millikin aux machines du réseau local (fournisseurs, recherche, pages, MCP), son rapport de conformité et sa liste blanche. Voir millikin help local.",
  commands: [
    {
      name: "local status",
      aliases: ["local"],
      usage: "local status",
      summary: "Badge (actif, conforme ou non), points non conformes, accès externes encore possibles",
      description: "Code de sortie 1 quand le mode est actif mais que quelque chose de configuré n'est pas local (fournisseur, modèle par défaut, agent, MCP, SearXNG), 0 sinon.",
      run: localStatus,
    },
    { name: "local on", usage: "local on", summary: "Activer le mode 100 % local (réglage local_only)", run: (ctx) => localSet(ctx, true) },
    {
      name: "local off",
      usage: "local off",
      summary: "Désactiver le mode 100 % local",
      description: `Refusé avec le code 8 quand le mode est verrouillé par ${LOCAL_ONLY_ENV}=1.`,
      run: (ctx) => localSet(ctx, false),
    },
    {
      name: "local allow",
      usage: "local allow <hôte|.suffixe|ip|cidr>",
      summary: "Ajouter une entrée à la liste blanche (réglage local_allowlist)",
      description: "Pour un nom public qui désigne une machine de ton réseau (confiance explicite : son DNS n'est pas vérifié contre un changement d'adresse), un suffixe (.corp.exemple) ou une plage d'adresses (CIDR).",
      examples: ["millikin local allow gpu.exemple.fr", "millikin local allow .lab.exemple", "millikin local allow 10.8.0.0/16"],
      run: (ctx) => localAllow(ctx, true),
    },
    { name: "local disallow", usage: "local disallow <entrée>", summary: "Retirer une entrée de la liste blanche", run: (ctx) => localAllow(ctx, false) },
  ],
};
