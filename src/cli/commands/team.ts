// Agents, team templates and profiles.
import { specFromTeam, type TeamLike } from "../../lib/team";
import type { Backend, Row } from "../core/backend";
import { c, fields, out, print, printJson, table } from "../core/output";
import type { CommandGroup, Ctx } from "../core/registry";
import { arg, find, str } from "../core/util";

export const agentLabel = (a: Row | undefined) => (a ? `${a.emoji ? a.emoji + " " : ""}${a.name}` : "?");

/** Team composition lines: first contacts (★) then the others, with who they delegate to. */
export async function teamLines(backend: Backend, spec: ReturnType<typeof specFromTeam>) {
  const agents = new Map((await backend.list("agents")).map((a) => [a.id, a]));
  return spec.agent_ids.map((id) => {
    const a = agents.get(id);
    const to = spec.links.filter((l) => l.from === id).map((l) => String(agents.get(l.to)?.name ?? l.to));
    return `${spec.entry_ids.includes(id) ? c.yellow("★") : " "} ${agentLabel(a)}${a?.role ? c.dim(` — ${a.role}`) : ""}${a?.model ? c.dim(` [${a.model}]`) : ""}${to.length ? c.dim(` → ${to.join(", ")}`) : ""}`;
  });
}

async function agentsList(ctx: Ctx) {
  const rows = await ctx.backend.list("agents");
  if (out.json) return printJson(rows);
  table(
    rows.map((a) => ({ id: a.id, nom: agentLabel(a), modele: a.model || c.dim("(défaut)"), outils: ((a.tools as string[]) ?? []).join(","), role: a.role })),
    [
      { key: "id", label: "ID" },
      { key: "nom", label: "NOM", max: 24 },
      { key: "modele", label: "MODÈLE", max: 26 },
      { key: "outils", label: "OUTILS", max: 30 },
      { key: "role", label: "RÔLE" },
    ],
  );
}

async function agentShow(ctx: Ctx) {
  const a = await find(ctx.backend, "agents", arg(ctx, 0, "<agent>"), "Agent");
  if (out.json) return printJson(a);
  const skills = new Map((await ctx.backend.list("skills")).map((s) => [s.id, String(s.name)]));
  fields([
    ["Agent", agentLabel(a)],
    ["ID", a.id],
    ["Rôle", a.role],
    ["Modèle", a.model || "(modèle par défaut)"],
    ["Température", a.temperature],
    ["Réflexion", a.think || "(réglage global)"],
    ["Outils", ((a.tools as string[]) ?? []).join(", ")],
    ["Compétences", ((a.skill_ids as string[]) ?? []).map((id) => skills.get(id) ?? id).join(", ")],
    ["Bases", ((a.kb_ids as string[]) ?? []).length || ""],
    ["Consignes", a.system_prompt],
  ]);
}

async function teamsList(ctx: Ctx) {
  const rows = await ctx.backend.list("teams");
  if (out.json) return printJson(rows);
  const agents = new Map((await ctx.backend.list("agents")).map((a) => [a.id, a]));
  table(
    rows.map((t) => {
      const spec = specFromTeam(t as TeamLike);
      return { id: t.id, nom: t.name, agents: spec.agent_ids.length, contacts: spec.entry_ids.map((id) => agents.get(id)?.name ?? id).join(", "), description: t.description };
    }),
    [
      { key: "id", label: "ID" },
      { key: "nom", label: "NOM", max: 26 },
      { key: "agents", label: "AGENTS" },
      { key: "contacts", label: "PREMIERS CONTACTS", max: 30 },
      { key: "description", label: "DESCRIPTION" },
    ],
  );
}

async function teamShow(ctx: Ctx) {
  const t = await find(ctx.backend, "teams", arg(ctx, 0, "<équipe>"), "Équipe");
  if (out.json) return printJson(t);
  const spec = specFromTeam(t as TeamLike);
  fields([
    ["Équipe", t.name],
    ["ID", t.id],
    ["Description", t.description],
    ["Cadrage", spec.clarify ? "oui (questions et validation avant d'exécuter)" : "non"],
    ["Concertation", spec.concert ? "oui (les premiers contacts se consultent)" : "non"],
  ]);
  print(c.dim("Composition (★ = premier contact, → = peut déléguer à)"));
  for (const l of await teamLines(ctx.backend, spec)) print("  " + l);
}

async function profilesList(ctx: Ctx) {
  const { profiles } = await ctx.backend.profiles();
  const cat = str(ctx, "category")?.toLowerCase();
  const rows = profiles.filter((p) => !cat || p.category.toLowerCase().includes(cat));
  if (out.json) return printJson(rows);
  table(
    rows.map((p) => ({ id: p.id, nom: `${p.emoji} ${p.name}`, categorie: p.category, outils: p.tools.join(","), role: p.role })),
    [
      { key: "id", label: "ID", max: 28 },
      { key: "nom", label: "NOM", max: 26 },
      { key: "categorie", label: "CATÉGORIE", max: 20 },
      { key: "role", label: "RÔLE" },
    ],
  );
}

export const teamGroup: CommandGroup = {
  id: "team",
  title: "Agents et équipes",
  description: "Les agents, les équipes modèles (copiées dans chaque projet) et les profils prêts à l'emploi.",
  commands: [
    { name: "agents", aliases: ["agents list", "agent list"], usage: "agents", summary: "Lister les agents", run: agentsList },
    { name: "agents show", aliases: ["agent show", "agent"], usage: "agents show <agent>", summary: "Détail d'un agent (modèle, outils, consignes)", examples: ["millikin agents show Développeur"], run: agentShow },
    { name: "teams", aliases: ["teams list", "team list", "equipes"], usage: "teams", summary: "Lister les équipes modèles", run: teamsList },
    { name: "teams show", aliases: ["team show", "team"], usage: "teams show <équipe>", summary: "Composition d'une équipe (premiers contacts, délégations)", examples: ['millikin teams show "Équipe dev"'], run: teamShow },
    {
      name: "profiles",
      aliases: ["profiles list", "profils"],
      usage: "profiles [--category <texte>]",
      summary: "Lister les profils (intégrés et personnels) utilisables comme membres",
      description: "Les identifiants builtin:… servent à composer un projet sans équipe modèle : millikin project create … --members builtin:…",
      options: [{ name: "category", value: "<texte>", description: "Filtrer par catégorie." }],
      run: profilesList,
    },
  ],
};
