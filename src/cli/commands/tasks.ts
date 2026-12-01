// Board: tasks of a project, their dependencies, and running them (one task, or a chain in dependency order).
import type { Row } from "../core/backend";
import { detachRequested, followRun } from "../core/follow";
import { c, CliError, EXIT, fields, out, print, printJson, printJsonLine, table, usageError, when } from "../core/output";
import type { CommandGroup, Ctx } from "../core/registry";
import { arg, confirm, csv, flag, int, pick, str } from "../core/util";
import { findProject } from "./projects";

export const STATUSES = ["todo", "doing", "review", "retry", "done"] as const;
const STATUS_LABEL: Record<string, string> = { todo: "à faire", doing: "en cours", review: "en revue", retry: "à reprendre", done: "terminée" };
const STATUS_ALIASES: Record<string, string> = { afaire: "todo", "a-faire": "todo", encours: "doing", "en-cours": "doing", revue: "review", reprendre: "retry", fait: "done", termine: "done", terminee: "done" };
const PRIORITIES = ["low", "normal", "high"];
const POINTS = [0, 1, 2, 3, 5, 8, 13];

function status(v: string) {
  const s = STATUS_ALIASES[v.toLowerCase()] ?? v.toLowerCase();
  if (!(STATUSES as readonly string[]).includes(s)) throw usageError(`Statut inconnu « ${v} » : ${STATUSES.join(", ")}`);
  return s;
}
const colorStatus = (s: string) => (s === "done" ? c.green(s) : s === "doing" ? c.blue(s) : s === "review" ? c.magenta(s) : s === "retry" ? c.yellow(s) : s);

/** Task by id ("#id" accepted), or by title within --project. */
export async function findTask(ctx: Ctx, ref: string) {
  const tasks = await ctx.backend.list("tasks");
  const byId = tasks.find((t) => t.id === ref.replace(/^#/, ""));
  if (byId) return byId;
  const projectRef = str(ctx, "project");
  const pid = projectRef ? (await findProject(ctx, projectRef)).id : "";
  const rows = pid ? tasks.filter((t) => t.project_id === pid) : tasks;
  return pick(rows, ref, "Tâche", "title");
}

async function sprintId(ctx: Ctx, projectId: string, ref: string) {
  if (ref === "" || ref === "backlog") return "";
  return (pick((await ctx.backend.list("sprints")).filter((s) => s.project_id === projectId), ref, "Sprint")).id;
}

async function assigneeId(ctx: Ctx, project: Row, ref: string) {
  if (ref === "") return "";
  const ids = ((project.team as { agent_ids?: string[] })?.agent_ids ?? []) as string[];
  const agents = (await ctx.backend.list("agents")).filter((a) => ids.includes(a.id));
  return pick(agents, ref, "Membre du projet").id;
}

async function tasksList(ctx: Ctx) {
  const p = await findProject(ctx, arg(ctx, 0, "<projet>"));
  const [all, agents, sprints] = await Promise.all([ctx.backend.list("tasks"), ctx.backend.list("agents"), ctx.backend.list("sprints")]);
  let rows = all.filter((t) => t.project_id === p.id);
  const st = csv(ctx.opts.status).map(status);
  if (st.length) rows = rows.filter((t) => st.includes(String(t.status)));
  const sp = str(ctx, "sprint");
  if (sp !== undefined) {
    const id = await sprintId(ctx, p.id, sp);
    rows = rows.filter((t) => (t.sprint_id || "") === id);
  }
  const as = str(ctx, "assignee");
  if (as) {
    const id = await assigneeId(ctx, p, as);
    rows = rows.filter((t) => t.assignee_id === id);
  }
  if (out.json) return printJson(rows);
  const names = new Map(agents.map((a) => [a.id, String(a.name)]));
  const sprintNames = new Map(sprints.map((s) => [s.id, String(s.name)]));
  table(
    rows.map((t) => ({
      id: t.id,
      statut: colorStatus(String(t.status)) + (t.needs_human ? c.yellow("!") : ""),
      pts: t.complexity || "",
      agent: names.get(String(t.assignee_id)) ?? "",
      sprint: sprintNames.get(String(t.sprint_id)) ?? "",
      deps: ((t.depends_on as string[]) ?? []).length || "",
      titre: t.title,
    })),
    [
      { key: "id", label: "ID" },
      { key: "statut", label: "STATUT" },
      { key: "pts", label: "PTS" },
      { key: "agent", label: "AGENT", max: 18 },
      { key: "sprint", label: "SPRINT", max: 14 },
      { key: "deps", label: "DÉP." },
      { key: "titre", label: "TITRE" },
    ],
  );
}

async function taskShow(ctx: Ctx) {
  const t = await findTask(ctx, arg(ctx, 0, "<tâche>"));
  if (out.json) return printJson(t);
  const [agents, tasks, sprints] = await Promise.all([ctx.backend.list("agents"), ctx.backend.list("tasks"), ctx.backend.list("sprints")]);
  const name = (id: unknown) => String(agents.find((a) => a.id === id)?.name ?? "");
  const ev = t.evaluation as { verdict: string; score: number; comment: string; by: string } | null;
  fields([
    ["Tâche", t.title],
    ["ID", t.id],
    ["Statut", `${colorStatus(String(t.status))} (${STATUS_LABEL[String(t.status)] ?? ""})${t.needs_human ? c.yellow(" · vérification humaine demandée") : ""}`],
    ["Assignée à", name(t.assignee_id)],
    ["Priorité", t.priority],
    ["Points", t.complexity || ""],
    ["Sprint", String(sprints.find((s) => s.id === t.sprint_id)?.name ?? "")],
    ["Dépend de", ((t.depends_on as string[]) ?? []).map((id) => { const d = tasks.find((x) => x.id === id); return d ? `${d.id} ${d.title} [${d.status}]` : id; }).join("\n")],
    ["Tentatives", t.attempts || ""],
    ["Description", t.description],
    ["Contrôle", ev ? `${ev.verdict} ${ev.score}/5 par ${ev.by} — ${ev.comment}` : ""],
    ["Compte rendu", t.result],
  ]);
  const notes = (t.notes as { at: number; by: string; text: string }[]) ?? [];
  if (notes.length) {
    print(c.dim("Historique"));
    for (const n of notes.slice(-12)) print(`  ${c.dim(when(n.at))} ${n.by} : ${n.text.split("\n")[0].slice(0, 120)}`);
  }
}

/** Fields shared by create and set. */
async function taskFields(ctx: Ctx, project: Row) {
  const data: Record<string, unknown> = {};
  const title = str(ctx, "title");
  if (title !== undefined) data.title = title;
  const d = str(ctx, "description");
  if (d !== undefined) data.description = d;
  const s = str(ctx, "status");
  if (s !== undefined) data.status = status(s);
  const pr = str(ctx, "priority");
  if (pr !== undefined) {
    if (!PRIORITIES.includes(pr)) throw usageError(`--priority : ${PRIORITIES.join(", ")}`);
    data.priority = pr;
  }
  const pts = int(ctx, "points");
  if (pts !== undefined) {
    if (!POINTS.includes(pts)) throw usageError(`--points : ${POINTS.join(", ")}`);
    data.complexity = pts;
  }
  const as = str(ctx, "assignee");
  if (as !== undefined) data.assignee_id = await assigneeId(ctx, project, as);
  const sp = str(ctx, "sprint");
  if (sp !== undefined) data.sprint_id = await sprintId(ctx, project.id, sp);
  const deps = csv(ctx.opts.depends);
  if (deps.length) {
    const tasks = (await ctx.backend.list("tasks")).filter((t) => t.project_id === project.id);
    data.depends_on = deps.map((ref) => pick(tasks, ref, "Tâche", "title").id);
  }
  return data;
}

function printSaved(t: Row, verb: string) {
  if (out.json) return printJson(t);
  if (out.quiet) return print(t.id);
  print(`${c.green("✓")} Tâche ${verb} : ${c.bold(String(t.title))} (${t.id}) [${t.status}]`);
}

async function taskCreate(ctx: Ctx) {
  const p = await findProject(ctx, arg(ctx, 0, "<projet>"));
  const title = ctx.args.slice(1).join(" ").trim() || str(ctx, "title");
  if (!title) throw usageError("Titre de la tâche manquant");
  const data = await taskFields(ctx, p);
  const t = await ctx.backend.save("tasks", { status: "todo", priority: "normal", description: "", notes: [], depends_on: [], complexity: 0, sprint_id: "", assignee_id: "", ...data, project_id: p.id, title, created_by: "CLI" });
  printSaved(t, "créée");
}

async function taskSet(ctx: Ctx) {
  const t = await findTask(ctx, arg(ctx, 0, "<tâche>"));
  const p = await findProject(ctx, String(t.project_id));
  const data = await taskFields(ctx, p);
  if (ctx.args[1]) data.status = status(ctx.args[1]);
  if (!Object.keys(data).length) throw usageError("Rien à modifier : --status, --title, --assignee, --points, --sprint…");
  printSaved(await ctx.backend.save("tasks", { id: t.id, ...data }), "modifiée");
}

async function taskStatus(ctx: Ctx) {
  const t = await findTask(ctx, arg(ctx, 0, "<tâche>"));
  const s = status(arg(ctx, 1, "<statut>"));
  printSaved(await ctx.backend.save("tasks", { id: t.id, status: s }), "déplacée");
}

async function taskDepend(ctx: Ctx) {
  const t = await findTask(ctx, arg(ctx, 0, "<tâche>"));
  const tasks = (await ctx.backend.list("tasks")).filter((x) => x.project_id === t.project_id);
  let deps = [...((t.depends_on as string[]) ?? [])];
  for (const ref of csv(ctx.opts.on)) {
    const d = pick(tasks, ref, "Tâche", "title");
    if (d.id === t.id) throw usageError("Une tâche ne peut pas dépendre d'elle-même");
    if (!deps.includes(d.id)) deps.push(d.id);
  }
  for (const ref of csv(ctx.opts.remove)) {
    const d = pick(tasks, ref, "Tâche", "title");
    deps = deps.filter((x) => x !== d.id);
  }
  if (flag(ctx, "clear")) deps = [];
  if (!ctx.opts.on && !ctx.opts.remove && !flag(ctx, "clear")) {
    if (out.json) return printJson(deps);
    for (const id of deps) {
      const d = tasks.find((x) => x.id === id);
      print(`${id}  ${d ? `${colorStatus(String(d.status))}  ${d.title}` : c.dim("(supprimée)")}`);
    }
    if (!deps.length) print(c.dim("(aucune dépendance)"));
    return;
  }
  printSaved(await ctx.backend.save("tasks", { id: t.id, depends_on: deps }), "modifiée");
}

async function taskDelete(ctx: Ctx) {
  const t = await findTask(ctx, arg(ctx, 0, "<tâche>"));
  await confirm(ctx, `Supprimer la tâche « ${t.title} » ?`);
  await ctx.backend.remove("tasks", t.id);
  if (!out.quiet) print("Tâche supprimée.");
}

async function taskRun(ctx: Ctx) {
  const t = await findTask(ctx, arg(ctx, 0, "<tâche>"));
  const detach = detachRequested(ctx);
  const run = await ctx.backend.startTask(t.id);
  const { code } = await followRun(ctx, run, { detach });
  if (detach) return code;
  const after = (await ctx.backend.list("tasks")).find((x) => x.id === t.id);
  if (!after) return code;
  const ev = after.evaluation as { verdict: string; score: number; comment: string } | null;
  if (out.json) printJsonLine({ type: "result", task: after.id, status: after.status, needs_human: after.needs_human, evaluation: ev });
  else if (out.quiet) print(String(after.status));
  else print(`${after.status === "done" ? c.green("✓") : c.yellow("•")} « ${after.title} » : ${colorStatus(String(after.status))}${ev ? ` — contrôle ${ev.verdict} ${ev.score}/5` : ""}${after.needs_human ? c.yellow(" — vérification humaine demandée") : ""}`);
  return code === EXIT.ok && after.status !== "done" ? EXIT.error : code;
}

async function chain(ctx: Ctx) {
  const p = await findProject(ctx, arg(ctx, 0, "<projet>"));
  const sp = str(ctx, "sprint");
  const parallel = int(ctx, "parallel");
  if (parallel !== undefined && ctx.backend.mode === "server") throw new CliError("--parallel n'existe pas dans l'API : la chaîne du serveur lance 2 tâches à la fois", EXIT.unsupported);
  const detach = detachRequested(ctx);
  const run = await ctx.backend.startChain(p.id, { sprintId: sp ? await sprintId(ctx, p.id, sp) : undefined, parallel });
  const { code, end } = await followRun(ctx, run, { detach });
  if (detach) return code;
  const tasks = (await ctx.backend.list("tasks")).filter((t) => t.project_id === p.id);
  const done = tasks.filter((t) => t.status === "done").length;
  if (out.json) printJsonLine({ type: "result", run: run.id, status: end.status, error: end.error, done, total: tasks.length });
  else if (!out.quiet) print(`${end.error ? c.yellow("•") : c.green("✓")} Chaîne terminée : ${done}/${tasks.length} tâche(s) terminée(s)${end.error ? ` — ${end.error}` : ""}`);
  return code;
}

const taskOptions = [
  { name: "title", value: "<titre>", description: "Titre." },
  { name: "description", short: "d", value: "<texte>", description: "Consigne détaillée." },
  { name: "status", short: "s", value: "<statut>", description: `Statut : ${STATUSES.join(", ")}.` },
  { name: "assignee", short: "a", value: "<agent>", description: "Membre du projet qui la réalise (\"\" pour personne)." },
  { name: "priority", value: "<p>", description: `Priorité : ${PRIORITIES.join(", ")}.` },
  { name: "points", value: "<n>", description: `Complexité : ${POINTS.join(", ")}.` },
  { name: "sprint", value: "<sprint>", description: "Sprint (nom ou id ; backlog pour aucun)." },
  { name: "depends", value: "<t1,t2>", repeat: true, description: "Tâches à terminer avant (ids ou titres)." },
];
const projectOpt = { name: "project", short: "p", value: "<projet>", description: "Chercher la tâche par titre dans ce projet." };

export const tasksGroup: CommandGroup = {
  id: "tasks",
  title: "Board (tâches)",
  description: "Le tableau Kanban d'un projet. Statuts : todo → doing → review → done (retry = à reprendre). <tâche> = identifiant (ou titre avec --project).",
  commands: [
    {
      name: "tasks",
      aliases: ["tasks list", "task list", "board", "taches"],
      usage: "tasks <projet> [--status <s,…>] [--sprint <sprint>] [--assignee <agent>]",
      summary: "Lister les tâches d'un projet, avec filtres",
      options: [
        { name: "status", short: "s", value: "<s,…>", repeat: true, description: `Statuts à garder : ${STATUSES.join(", ")}.` },
        { name: "sprint", value: "<sprint>", description: "Sprint (nom ou id ; backlog = sans sprint)." },
        { name: "assignee", short: "a", value: "<agent>", description: "Membre assigné." },
      ],
      examples: ["millikin tasks Convertisseur", "millikin tasks Convertisseur -s todo,retry --sprint \"Sprint 1\""],
      run: tasksList,
    },
    { name: "task show", aliases: ["task"], usage: "task show <tâche>", summary: "Détail d'une tâche : consigne, contrôle, compte rendu, historique", options: [projectOpt], run: taskShow },
    {
      name: "task create",
      aliases: ["task add", "task new"],
      usage: "task create <projet> <titre…> [options]",
      summary: "Créer une tâche dans le board d'un projet",
      options: taskOptions.filter((o) => o.name !== "title"),
      examples: ['millikin task create Convertisseur "Parser le CSV" -a Développeur --points 3', 'millikin task create Convertisseur "Tests" --depends Xy12abCD34ef'],
      run: taskCreate,
    },
    {
      name: "task set",
      aliases: ["task update", "task edit"],
      usage: "task set <tâche> [statut] [options]",
      summary: "Modifier une tâche (statut, titre, assignation, points, sprint, dépendances)",
      options: [...taskOptions, projectOpt],
      examples: ["millikin task set Xy12abCD34ef --assignee Testeur --points 2", "millikin task set Xy12abCD34ef done"],
      run: taskSet,
    },
    { name: "task status", aliases: ["task move"], usage: "task status <tâche> <statut>", summary: "Déplacer une tâche dans le board", options: [projectOpt], examples: ["millikin task status Xy12abCD34ef review"], run: taskStatus },
    {
      name: "task depend",
      aliases: ["task deps", "task dependencies"],
      usage: "task depend <tâche> [--on <t,…>] [--remove <t,…>] [--clear]",
      summary: "Voir ou modifier les dépendances d'une tâche",
      options: [
        { name: "on", value: "<t,…>", repeat: true, description: "Ajouter des tâches à terminer avant." },
        { name: "remove", value: "<t,…>", repeat: true, description: "Retirer ces dépendances." },
        { name: "clear", description: "Retirer toutes les dépendances." },
        projectOpt,
      ],
      examples: ["millikin task depend Xy12abCD34ef --on Ab12cdEF34gh"],
      run: taskDepend,
    },
    { name: "task delete", aliases: ["task rm"], usage: "task delete <tâche> [--yes]", summary: "Supprimer une tâche", options: [projectOpt], run: taskDelete },
    {
      name: "task run",
      usage: "task run <tâche> [--detach]",
      summary: "Lancer une tâche : l'agent assigné la réalise, puis elle est contrôlée",
      description:
        "Le membre assigné travaille dans le dossier du projet, puis un premier contact (ou le contrôle automatique selon la rigueur) la valide ou la renvoie ; les relances automatiques suivent le réglage task_auto_retries. Une tâche bloquée par des dépendances non terminées est refusée. Code de sortie 0 si la tâche finit « done », 1 sinon, 4 si elle est déjà en cours (dans ce processus, un autre terminal ou le serveur web).",
      options: [{ name: "detach", short: "d", description: "Avec --server : lancer sans suivre (affiche l'identifiant)." }, projectOpt],
      examples: ["millikin task run Xy12abCD34ef", "millikin task run Xy12abCD34ef --server http://127.0.0.1:3210"],
      run: taskRun,
    },
    {
      name: "chain",
      aliases: ["task chain", "tasks chain"],
      usage: "chain <projet> [--sprint <sprint>] [--parallel <n>] [--detach]",
      summary: "Lancer toutes les tâches ouvertes d'un projet dans l'ordre des dépendances",
      description: "Les tâches indépendantes avancent en parallèle (2 par défaut). La chaîne s'arrête à la première tâche non validée après ses relances.",
      options: [
        { name: "sprint", value: "<sprint>", description: "Seulement les tâches de ce sprint." },
        { name: "parallel", value: "<n>", description: "Tâches simultanées (mode autonome uniquement ; 2 par défaut)." },
        { name: "detach", short: "d", description: "Avec --server : lancer sans suivre (affiche l'identifiant)." },
      ],
      examples: ["millikin chain Convertisseur", 'millikin chain Convertisseur --sprint "Sprint 1" --server http://127.0.0.1:3210'],
      run: chain,
    },
  ],
};
