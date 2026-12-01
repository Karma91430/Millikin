// Projects: list, detail, creation from a team template or picked members, planning, scoping, decisions, stats.
import { RIGORS } from "../../lib/rigor";
import type { TeamSpec } from "../../lib/team";
import type { Row } from "../core/backend";
import { detachRequested, followRun } from "../core/follow";
import { c, CliError, EXIT, fields, out, print, printJson, table, termWidth, usageError, when, wrap } from "../core/output";
import type { CommandGroup, Ctx } from "../core/registry";
import { arg, confirm, csv, find, flag, pick, str } from "../core/util";
import { phaseHint, turn } from "./chat";
import { teamLines } from "./team";

export const findProject = (ctx: Ctx, ref: string) => find(ctx.backend, "projects", ref, "Projet");

async function projectsList(ctx: Ctx) {
  const [rows, tasks] = await Promise.all([ctx.backend.list("projects"), ctx.backend.list("tasks")]);
  if (out.json) return printJson(rows);
  table(
    rows.map((p) => {
      const mine = tasks.filter((t) => t.project_id === p.id);
      return { id: p.id, nom: p.name, agents: ((p.team as TeamSpec)?.agent_ids ?? []).length, taches: `${mine.filter((t) => t.status === "done").length}/${mine.length}`, rigueur: p.rigor || "standard", maj: when(p.updated_at as number), dossier: p.path };
    }),
    [
      { key: "id", label: "ID" },
      { key: "nom", label: "NOM", max: 28 },
      { key: "agents", label: "AGENTS" },
      { key: "taches", label: "TÂCHES" },
      { key: "rigueur", label: "RIGUEUR" },
      { key: "maj", label: "MAJ" },
      { key: "dossier", label: "DOSSIER" },
    ],
  );
}

async function projectShow(ctx: Ctx) {
  const p = await findProject(ctx, arg(ctx, 0, "<projet>"));
  const [tasks, sprints, convs, runs] = await Promise.all([ctx.backend.list("tasks"), ctx.backend.list("sprints"), ctx.backend.conversations(p.id), ctx.backend.runs().catch(() => [])]);
  const mine = tasks.filter((t) => t.project_id === p.id);
  const active = runs.filter((r) => r.targetId === p.id && (r.status === "running" || r.status === "stopping"));
  if (out.json) return printJson({ ...p, tasks: mine.length, sprints: sprints.filter((s) => s.project_id === p.id), conversations: convs.length, runs: active });
  const spec = p.team as TeamSpec;
  const by = (s: string) => mine.filter((t) => t.status === s).length;
  const sprint = sprints.find((s) => s.project_id === p.id && s.status === "active");
  fields([
    ["Projet", p.name],
    ["ID", p.id],
    ["Description", p.description],
    ["Dossier", p.path],
    ["Rigueur", p.rigor || "standard"],
    ["Cadrage", spec?.clarify ? "oui" : "non"],
    ["Tâches", `${mine.length} : ${by("todo")} à faire · ${by("doing")} en cours · ${by("review")} en revue · ${by("retry")} à reprendre · ${by("done")} terminées${mine.some((t) => t.needs_human) ? c.yellow(` · ${mine.filter((t) => t.needs_human).length} à vérifier`) : ""}`],
    ["Sprint actif", sprint ? `${sprint.name} (${sprint.id})` : ""],
    ["Conversations", convs.length ? `${convs.length} — dernière : ${convs[0].title} [${convs[0].phase || "libre"}] (${convs[0].id})` : "0"],
    ["En cours", active.map((r) => `${r.title} (${r.id}, ${r.where ?? ""})`).join("\n") || ""],
  ]);
  if (spec) {
    print(c.dim("Équipe (★ = premier contact, → = peut déléguer à)"));
    for (const l of await teamLines(ctx.backend, spec)) print("  " + l);
  }
}

/** Member picks: agent names/ids, or profiles (builtin:… id or profile name). */
async function members(ctx: Ctx, refs: string[]) {
  const agents = await ctx.backend.list("agents");
  const { profiles } = await ctx.backend.profiles();
  const builtins = profiles.filter((p) => p.builtin).map((p) => ({ ...p, id: p.id }) as unknown as Row);
  return refs.map((ref) => {
    if (ref.startsWith("builtin:")) return pick(builtins, ref, "Profil").id;
    try {
      return pick(agents, ref, "Agent").id;
    } catch (e) {
      if (e instanceof CliError && e.code === EXIT.notFound) return pick(builtins, ref, "Agent ou profil").id;
      throw e;
    }
  });
}

async function projectCreate(ctx: Ctx) {
  const name = ctx.args.join(" ").trim();
  if (!name) throw usageError("Nom du projet manquant");
  const teamRef = str(ctx, "team");
  const memberRefs = csv(ctx.opts.members);
  if (!teamRef && !memberRefs.length) throw usageError("Choisis une équipe modèle (--team) ou des membres (--members)", "Équipes : millikin teams · profils : millikin profiles");
  const rigor = str(ctx, "rigor");
  if (rigor && !RIGORS.some((r) => r.id === rigor)) throw usageError(`--rigor : ${RIGORS.map((r) => r.id).join(", ")}`);
  const input: Record<string, unknown> = { name, description: str(ctx, "description") ?? "", path: str(ctx, "path"), rigor };
  if (teamRef) input.template_id = (await find(ctx.backend, "teams", teamRef, "Équipe")).id;
  else {
    const ids = await members(ctx, memberRefs);
    input.members = ids;
    const entries = csv(ctx.opts.entries);
    input.entries = entries.length ? await members(ctx, entries) : [ids[0]];
  }
  const p = await ctx.backend.createProject(input as { name: string });
  if (out.json) return printJson(p);
  if (out.quiet) return print(p.id);
  print(`${c.green("✓")} Projet créé : ${c.bold(String(p.name))} (${p.id})\n  Dossier : ${p.path}`);
  print(c.dim(`Ensuite : millikin chat ${p.id} "…"  ·  millikin project plan ${p.id} --brief "…"`));
}

async function projectDelete(ctx: Ctx) {
  const p = await findProject(ctx, arg(ctx, 0, "<projet>"));
  await confirm(ctx, `Supprimer le projet « ${p.name} » (conversations, tâches, sprints ; les fichiers restent sur le disque) ?`);
  await ctx.backend.deleteProject(p.id);
  if (!out.quiet) print("Projet supprimé (dossier conservé).");
}

async function projectStats(ctx: Ctx) {
  const p = await findProject(ctx, arg(ctx, 0, "<projet>"));
  const s = (await ctx.backend.projectStats(p.id)) as {
    usage: { calls: number; prompt_tokens: number; completion_tokens: number; compute_ms: number; errors: number };
    byAgent: { name: string; calls: number; tokens: number; compute_ms: number }[];
    tasks: { total: number; byStatus: Record<string, number>; points: number; pointsDone: number; avgScore: number | null; corrections: number; firstTry: number };
    sprints: { name: string; status: string; planned: number; done: number; tasks: number }[];
    conversations: number;
  };
  if (out.json) return printJson(s);
  fields([
    ["Projet", p.name],
    ["Appels modèle", `${s.usage.calls} (${s.usage.errors ?? 0} erreurs) · ${s.usage.prompt_tokens} + ${s.usage.completion_tokens} jetons · ${Math.round(s.usage.compute_ms / 1000)} s de calcul`],
    ["Tâches", `${s.tasks.total} · terminées ${s.tasks.byStatus.done ?? 0} · du premier coup ${s.tasks.firstTry} · corrections ${s.tasks.corrections}`],
    ["Points", `${s.tasks.pointsDone}/${s.tasks.points}`],
    ["Note moyenne", s.tasks.avgScore === null ? "" : `${s.tasks.avgScore.toFixed(1)}/5`],
    ["Conversations", s.conversations],
  ]);
  if (s.byAgent.length) {
    print();
    table(
      s.byAgent.map((a) => ({ agent: a.name ?? "?", appels: a.calls, jetons: a.tokens, calcul: `${Math.round(a.compute_ms / 1000)} s` })),
      [
        { key: "agent", label: "AGENT" },
        { key: "appels", label: "APPELS" },
        { key: "jetons", label: "JETONS" },
        { key: "calcul", label: "CALCUL" },
      ],
    );
  }
  if (s.sprints.length) {
    print();
    table(
      s.sprints.map((x) => ({ sprint: x.name, statut: x.status, taches: x.tasks, points: `${x.done}/${x.planned}` })),
      [
        { key: "sprint", label: "SPRINT" },
        { key: "statut", label: "STATUT" },
        { key: "taches", label: "TÂCHES" },
        { key: "points", label: "POINTS" },
      ],
    );
  }
}

async function projectPlan(ctx: Ctx) {
  const p = await findProject(ctx, arg(ctx, 0, "<projet>"));
  const granularity = str(ctx, "granularity") as "macro" | "standard" | "fine" | undefined;
  if (granularity && !["macro", "standard", "fine"].includes(granularity)) throw usageError("--granularity : macro, standard ou fine");
  const detach = detachRequested(ctx);
  const run = await ctx.backend.startPlan(p.id, { brief: str(ctx, "brief") ?? (ctx.args.slice(1).join(" ") || undefined), sprints: !flag(ctx, "no-sprints"), granularity });
  const { code } = await followRun(ctx, run, { detach });
  if (code === EXIT.ok && !detach && !out.json && !out.quiet) print(c.dim(`Tâches créées : millikin tasks ${p.id}`));
  return code;
}

async function projectApprove(ctx: Ctx) {
  const p = await findProject(ctx, arg(ctx, 0, "<projet>"));
  const convs = await ctx.backend.conversations(p.id);
  const id = str(ctx, "conversation") ?? convs.find((x) => x.phase === "cadrage")?.id;
  if (!id) throw new CliError("Aucune conversation en phase de cadrage sur ce projet", EXIT.notFound, `Commence-en une : millikin chat ${p.id} "…"`);
  const r = await turn(ctx, { target: { type: "project", row: p }, conversationId: id, planning: false }, ctx.args.slice(1).join(" ") || "Validé, lance l'exécution.", true);
  phaseHint(r.phase, false);
  return r.code;
}

async function projectDecisions(ctx: Ctx) {
  const p = await findProject(ctx, arg(ctx, 0, "<projet>"));
  const text = await ctx.backend.decisions(p.id);
  if (out.json) return printJson({ project: p.id, content: text });
  print(text.trim() ? wrap(text.trim(), termWidth()) : c.dim("(journal des décisions vide : docs/DECISIONS.md n'existe pas encore)"));
}

const projectArg = "<projet> = nom (ou début du nom) ou identifiant.";

export const projectsGroup: CommandGroup = {
  id: "projects",
  title: "Projets",
  description: "Un projet = un dossier de travail + une copie de la composition d'une équipe. " + projectArg,
  commands: [
    { name: "projects", aliases: ["projects list", "project list", "projets"], usage: "projects", summary: "Lister les projets", run: projectsList },
    {
      name: "project show",
      aliases: ["project status", "projet show", "projet status", "project"],
      usage: "project show <projet>",
      summary: "État d'un projet : équipe, tâches, sprint actif, conversations, exécutions en cours",
      examples: ["millikin project show Convertisseur", "millikin project status Xy12abCD34ef --json"],
      run: projectShow,
    },
    {
      name: "project create",
      aliases: ["projet create", "project new"],
      usage: "project create <nom> (--team <équipe> | --members <a,b,…> [--entries <a>]) [options]",
      summary: "Créer un projet depuis une équipe modèle ou des membres choisis",
      description:
        "Avec --team, la composition de l'équipe modèle est copiée dans le projet (la modifier ensuite ne change pas le modèle). Avec --members, chaque membre est un agent (nom ou id) ou un profil intégré (builtin:… ou nom du profil, l'agent est alors créé) ; --entries désigne les premiers contacts (le premier membre par défaut), qui délèguent à tous les autres. Un dossier dédié est créé dans le dossier de travail (réglage workspace_dir) sauf --path.",
      options: [
        { name: "team", short: "t", value: "<équipe>", description: "Équipe modèle à copier." },
        { name: "members", short: "m", value: "<a,b,…>", repeat: true, description: "Membres (agents ou profils)." },
        { name: "entries", short: "e", value: "<a,…>", repeat: true, description: "Premiers contacts parmi les membres." },
        { name: "description", short: "d", value: "<texte>", description: "Description du projet." },
        { name: "path", value: "<dossier>", description: "Dossier existant à utiliser." },
        { name: "rigor", value: "<niveau>", description: `Rigueur : ${RIGORS.map((r) => r.id).join(", ")} (standard par défaut).` },
      ],
      examples: ['millikin project create "Convertisseur" --team "Équipe dev"', 'millikin project create "Site vitrine" -m "Chef d\'équipe,Développeur" -e "Chef d\'équipe" --rigor prototype'],
      run: projectCreate,
    },
    { name: "project delete", aliases: ["project rm", "projet delete"], usage: "project delete <projet> [--yes]", summary: "Supprimer un projet (le dossier reste sur le disque)", run: projectDelete },
    { name: "project stats", aliases: ["projet stats", "stats"], usage: "project stats <projet>", summary: "Statistiques : appels, jetons, tâches, points, sprints, par agent", run: projectStats },
    {
      name: "project plan",
      aliases: ["projet plan"],
      usage: "project plan <projet> [brief…] [--brief <texte>] [--granularity <g>] [--no-sprints] [--detach]",
      summary: "Faire découper le projet en tâches (et sprints) par ses premiers contacts",
      description: "Lance la planification en arrière-plan et la suit en direct. Les tâches arrivent dans le board (millikin tasks <projet>).",
      options: [
        { name: "brief", short: "b", value: "<texte>", description: "Ce qu'il faut construire (sinon la description du projet)." },
        { name: "granularity", short: "g", value: "<g>", description: "macro, standard ou fine (selon la rigueur par défaut)." },
        { name: "no-sprints", description: "Ne pas répartir en sprints." },
        { name: "detach", short: "d", description: "Avec --server : lancer sans suivre (affiche l'identifiant)." },
      ],
      examples: ['millikin project plan Convertisseur --brief "CLI qui convertit CSV ↔ JSON, avec tests"'],
      run: projectPlan,
    },
    {
      name: "project approve",
      aliases: ["projet approve", "project valider"],
      usage: "project approve <projet> [message…] [--conversation <id>]",
      summary: "Valider le cadrage en cours et lancer l'exécution",
      description: "Prend la dernière conversation du projet en phase de cadrage (ou --conversation) et la valide, comme le bouton « Valider et lancer » du web. Pour une conversation de planification, les tâches sont créées.",
      options: [{ name: "conversation", short: "c", value: "<id>", description: "Conversation à valider." }],
      examples: ['millikin project approve Convertisseur "OK, commence par le parseur"'],
      run: projectApprove,
    },
    { name: "project decisions", aliases: ["decisions", "projet decisions"], usage: "project decisions <projet>", summary: "Journal des décisions (docs/DECISIONS.md du projet)", run: projectDecisions },
  ],
};
