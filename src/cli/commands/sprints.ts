// Sprints of a project: list, detail with figures and review, creation, start, close (then review).
import type { SprintReview } from "../../lib/db";
import type { RunSummary } from "../core/backend";
import { detachRequested, followRun } from "../core/follow";
import { c, EXIT, fields, info, out, print, printJson, table, termWidth, usageError, wrap } from "../core/output";
import type { CommandGroup, Ctx } from "../core/registry";
import { arg, confirm, flag, pick, str } from "../core/util";
import { findProject } from "./projects";

async function findSprint(ctx: Ctx, ref: string) {
  let rows = await ctx.backend.list("sprints");
  const p = str(ctx, "project");
  if (p) {
    const id = (await findProject(ctx, p)).id;
    rows = rows.filter((s) => s.project_id === id);
  }
  return pick(rows, ref, "Sprint");
}

async function sprintsList(ctx: Ctx) {
  const p = await findProject(ctx, arg(ctx, 0, "<projet>"));
  const [sprints, tasks] = await Promise.all([ctx.backend.list("sprints"), ctx.backend.list("tasks")]);
  const rows = sprints.filter((s) => s.project_id === p.id);
  if (out.json) return printJson(rows);
  table(
    rows.map((s) => {
      const mine = tasks.filter((t) => t.sprint_id === s.id);
      const pts = (xs: typeof mine) => xs.reduce((n, t) => n + (Number(t.complexity) || 0), 0);
      return { id: s.id, nom: s.name, statut: s.status === "active" ? c.blue("active") : s.status === "done" ? c.green("done") : "planned", taches: `${mine.filter((t) => t.status === "done").length}/${mine.length}`, points: `${pts(mine.filter((t) => t.status === "done"))}/${pts(mine)}`, dates: [s.start_date, s.end_date].filter(Boolean).join(" → "), objectif: s.goal };
    }),
    [
      { key: "id", label: "ID" },
      { key: "nom", label: "NOM", max: 20 },
      { key: "statut", label: "STATUT" },
      { key: "taches", label: "TÂCHES" },
      { key: "points", label: "POINTS" },
      { key: "dates", label: "DATES" },
      { key: "objectif", label: "OBJECTIF" },
    ],
  );
}

async function sprintShow(ctx: Ctx) {
  const s = await findSprint(ctx, arg(ctx, 0, "<sprint>"));
  if (out.json) return printJson(s);
  const review = s.review as SprintReview | null;
  const a = review?.analytics;
  fields([
    ["Sprint", s.name],
    ["ID", s.id],
    ["Statut", s.status],
    ["Objectif", s.goal],
    ["Dates", [s.start_date, s.end_date].filter(Boolean).join(" → ")],
    ["Bilan", a ? `${a.done}/${a.tasks} tâches · ${a.pointsDone}/${a.points} points · ${a.firstTry} du premier coup · ${a.retries} reprises · ${a.tokens} jetons` : ""],
    ["Revue", review ? (review.status === "done" ? "" : review.status + (review.error ? ` — ${review.error}` : "")) : ""],
  ]);
  if (review?.summary) {
    print();
    print(wrap(review.summary, termWidth()));
  }
}

async function sprintCreate(ctx: Ctx) {
  const p = await findProject(ctx, arg(ctx, 0, "<projet>"));
  const name = ctx.args.slice(1).join(" ").trim();
  if (!name) throw usageError("Nom du sprint manquant");
  const date = (k: string) => {
    const v = str(ctx, k);
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw usageError(`--${k} attend une date AAAA-MM-JJ`);
    return v ?? "";
  };
  const s = await ctx.backend.save("sprints", { project_id: p.id, name, goal: str(ctx, "goal") ?? "", start_date: date("start"), end_date: date("end"), status: "planned" });
  if (out.json) return printJson(s);
  if (out.quiet) return print(s.id);
  print(`${c.green("✓")} Sprint créé : ${c.bold(name)} (${s.id})`);
}

async function sprintStart(ctx: Ctx) {
  const s = await findSprint(ctx, arg(ctx, 0, "<sprint>"));
  const r = await ctx.backend.sprintAction(s.id, "start");
  if (out.json) return printJson(r);
  if (!out.quiet) print(`${c.green("✓")} Sprint « ${s.name} » démarré.`);
}

/** In standalone mode the review runs in this process: follow it, or it would stop when the CLI exits. */
async function followReview(ctx: Ctx, run: RunSummary | undefined) {
  if (!run) return EXIT.ok;
  if (ctx.backend.mode === "server" && !flag(ctx, "wait")) {
    if (!out.quiet && !out.json) info(c.dim(`Revue en cours sur le serveur : millikin runs follow ${run.id} --server …`));
    return EXIT.ok;
  }
  return (await followRun(ctx, run)).code;
}

async function sprintClose(ctx: Ctx) {
  const s = await findSprint(ctx, arg(ctx, 0, "<sprint>"));
  const r = (await ctx.backend.sprintAction(s.id, "close")) as { moved?: number; to?: string; reviewError?: string; run?: RunSummary };
  if (out.json) printJson(r);
  else if (!out.quiet) print(`${c.green("✓")} Sprint « ${s.name} » clôturé${r.moved ? ` — ${r.moved} tâche(s) non terminée(s) déplacée(s) vers ${r.to}` : ""}.${r.reviewError ? c.yellow(` Revue non lancée : ${r.reviewError}`) : ""}`);
  if (ctx.backend.mode === "server") {
    const run = (await ctx.backend.runs()).find((x) => x.key === `review:${s.id}` && x.status === "running");
    return followReview(ctx, run);
  }
  return followReview(ctx, r.run);
}

async function sprintReview(ctx: Ctx) {
  const s = await findSprint(ctx, arg(ctx, 0, "<sprint>"));
  if (!flag(ctx, "regenerate")) {
    const review = s.review as SprintReview | null;
    if (out.json) return printJson(review);
    if (!review) return print(c.dim("Pas encore de revue : elle est écrite à la clôture du sprint (ou --regenerate)."));
    if (review.status !== "done") print(c.yellow(`Revue ${review.status}${review.error ? ` : ${review.error}` : ""}`));
    for (const f of review.feedback ?? []) print(`${c.dim("— avis " + f.agentId)}\n${wrap(f.text, termWidth(), "  ")}\n`);
    if (review.summary) print(wrap(review.summary, termWidth()));
    return;
  }
  const detach = detachRequested(ctx);
  const run = await ctx.backend.startSprintReview(s.id);
  return (await followRun(ctx, run, { detach })).code;
}

async function sprintDelete(ctx: Ctx) {
  const s = await findSprint(ctx, arg(ctx, 0, "<sprint>"));
  await confirm(ctx, `Supprimer le sprint « ${s.name} » (ses tâches restent dans le backlog du projet) ?`);
  for (const t of (await ctx.backend.list("tasks")).filter((t) => t.sprint_id === s.id)) await ctx.backend.save("tasks", { id: t.id, sprint_id: "" });
  await ctx.backend.remove("sprints", s.id);
  if (!out.quiet) print("Sprint supprimé.");
}

const projectOpt = { name: "project", short: "p", value: "<projet>", description: "Chercher le sprint par nom dans ce projet." };

export const sprintsGroup: CommandGroup = {
  id: "sprints",
  title: "Sprints",
  description: "Un sprint démarre avec sa première tâche lancée et se clôt avec la dernière ; la clôture déclenche la revue par les premiers contacts. <sprint> = identifiant, ou nom (avec --project si plusieurs projets l'utilisent).",
  commands: [
    { name: "sprints", aliases: ["sprints list", "sprint list"], usage: "sprints <projet>", summary: "Lister les sprints d'un projet (tâches et points faits/prévus)", run: sprintsList },
    { name: "sprint show", aliases: ["sprint"], usage: "sprint show <sprint> [--project <projet>]", summary: "Détail d'un sprint : objectif, bilan chiffré, revue", options: [projectOpt], run: sprintShow },
    {
      name: "sprint create",
      aliases: ["sprint add", "sprint new"],
      usage: "sprint create <projet> <nom…> [--goal <texte>] [--start <date>] [--end <date>]",
      summary: "Créer un sprint planifié",
      options: [
        { name: "goal", value: "<texte>", description: "Objectif du sprint." },
        { name: "start", value: "<AAAA-MM-JJ>", description: "Date de début." },
        { name: "end", value: "<AAAA-MM-JJ>", description: "Date de fin." },
      ],
      examples: ['millikin sprint create Convertisseur "Sprint 2" --goal "Export JSON"'],
      run: sprintCreate,
    },
    { name: "sprint start", usage: "sprint start <sprint>", summary: "Démarrer un sprint (un seul actif par projet)", options: [projectOpt], run: sprintStart },
    {
      name: "sprint close",
      usage: "sprint close <sprint> [--wait]",
      summary: "Clôturer : les tâches non finies passent au sprint suivant, puis revue",
      description: "En mode autonome la revue s'exécute dans ce processus : la commande la suit jusqu'au bout (Ctrl-C l'arrête). Avec --server elle tourne sur le serveur ; --wait la suit.",
      options: [{ name: "wait", short: "w", description: "Avec --server : suivre la revue." }, projectOpt],
      run: sprintClose,
    },
    {
      name: "sprint review",
      usage: "sprint review <sprint> [--regenerate] [--detach]",
      summary: "Afficher la revue d'un sprint, ou la réécrire (--regenerate)",
      options: [{ name: "regenerate", short: "r", description: "Relancer la revue (les chiffres de clôture sont gardés)." }, { name: "detach", short: "d", description: "Avec --regenerate et --server : lancer sans suivre." }, projectOpt],
      run: sprintReview,
    },
    { name: "sprint delete", aliases: ["sprint rm"], usage: "sprint delete <sprint> [--yes]", summary: "Supprimer un sprint (ses tâches retournent au backlog)", options: [projectOpt], run: sprintDelete },
  ],
};
