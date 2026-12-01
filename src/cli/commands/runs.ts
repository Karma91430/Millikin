// Runs (chat turns, task runs, chains, planning, sprint reviews): list, follow live, stop.
import { followRun } from "../core/follow";
import { c, duration, out, print, printJson, table, when } from "../core/output";
import type { CommandGroup, Ctx } from "../core/registry";
import { arg, flag, pick } from "../core/util";

const statusColor = (s: string) => (s === "running" ? c.blue(s) : s === "done" ? c.green(s) : s === "error" ? c.red(s) : c.yellow(s));

async function runsList(ctx: Ctx) {
  let rows = await ctx.backend.runs();
  if (!flag(ctx, "all")) rows = rows.filter((r) => r.status !== "stale");
  if (out.json) return printJson(rows);
  table(
    rows.map((r) => ({ id: r.id, statut: statusColor(r.status), type: r.key.split(":")[0].length < 12 && r.key.includes(":") ? r.key.split(":")[0] : "chat", debut: when(r.startedAt), duree: duration((r.endedAt ?? Date.now()) - r.startedAt), ou: r.where ?? "", titre: r.title })),
    [
      { key: "id", label: "ID" },
      { key: "statut", label: "STATUT" },
      { key: "type", label: "TYPE" },
      { key: "debut", label: "DÉBUT" },
      { key: "duree", label: "DURÉE" },
      { key: "ou", label: "OÙ", max: 30 },
      { key: "titre", label: "TITRE" },
    ],
  );
  if (ctx.backend.mode === "local" && !out.quiet) print(c.dim("Mode autonome : exécutions de ce processus et des autres (CLI, serveur web) qui partagent la base. Les runs terminés ne sont listés que par le processus qui les a faits."));
}

async function findRun(ctx: Ctx, ref: string) {
  return pick(
    (await ctx.backend.runs()).map((r) => ({ ...r, name: r.title })),
    ref,
    "Exécution",
  );
}

async function runsFollow(ctx: Ctx) {
  const run = await findRun(ctx, arg(ctx, 0, "<exécution>"));
  return (await followRun(ctx, run)).code;
}

async function runsStop(ctx: Ctx) {
  const run = await findRun(ctx, arg(ctx, 0, "<exécution>"));
  const ok = await ctx.backend.stopRun(run.id);
  if (out.json) return printJson({ ok, id: run.id });
  if (!out.quiet) print(ok ? `Arrêt demandé pour ${run.id}${ctx.backend.mode === "local" && !run.where?.startsWith("cli (pid " + process.pid) ? " (pris en compte par son processus au prochain battement, quelques secondes)" : ""}.` : "Rien à arrêter.");
  return ok ? 0 : 3;
}

export const runsGroup: CommandGroup = {
  id: "runs",
  title: "Exécutions",
  description: "Chaque réponse, tâche, chaîne, planification ou revue est une exécution en arrière-plan. <exécution> = identifiant (ou début du titre).",
  commands: [
    {
      name: "runs",
      aliases: ["runs list", "run list"],
      usage: "runs [--all]",
      summary: "Lister les exécutions en cours (et récentes)",
      description: "Avec --server : celles du serveur (en cours et terminées depuis moins de 10 min). En mode autonome : celles de ce processus et, grâce aux verrous en base, celles des autres processus (autre terminal, serveur web) avec leur pid.",
      options: [{ name: "all", short: "a", description: "Inclure les verrous périmés (processus disparus)." }],
      run: runsList,
    },
    {
      name: "runs follow",
      aliases: ["run follow", "runs attach", "follow"],
      usage: "runs follow <exécution>",
      summary: "Suivre une exécution en direct",
      description: "Avec --server : s'attache au flux du serveur (ce qui est déjà fait, puis le direct) ; Ctrl-C détache sans arrêter. En mode autonome, une exécution d'un autre processus ne peut pas être suivie en détail : la commande attend sa fin.",
      examples: ["millikin runs follow Xy12abCD34ef --server http://127.0.0.1:3210"],
      run: runsFollow,
    },
    {
      name: "runs stop",
      aliases: ["run stop", "stop"],
      usage: "runs stop <exécution>",
      summary: "Arrêter une exécution (même lancée par un autre processus)",
      description: "En mode autonome, une exécution d'un autre processus (serveur web, autre CLI) reçoit la demande d'arrêt par la base et s'arrête au battement suivant (≈ 3 s).",
      run: runsStop,
    },
  ],
};
