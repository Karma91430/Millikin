// Chat with an agent or a project (one shot or interactive), and the stored conversations.
import readline from "node:readline";
import type { ChatTurn } from "../../lib/chat";
import type { Backend, Row } from "../core/backend";
import { interruptible, renderer } from "../core/follow";
import { c, CliError, EXIT, info, out, print, printJson, printJsonLine, table, termWidth, usageError, when, wrap } from "../core/output";
import type { CommandGroup, Ctx } from "../core/registry";
import { arg, confirm, int, pick, readStdin, str, flag } from "../core/util";

export type Target = { type: "project" | "agent"; row: Row };

/** "agent:Nom", "projet:Nom" / "project:Nom", or a name or id looked up in the projects then the agents. */
export async function resolveTarget(backend: Backend, ref: string): Promise<Target> {
  const m = ref.match(/^(agent|projet|project|p|a):(.+)$/i);
  if (m) {
    const type = /^a/i.test(m[1]) ? "agent" : "project";
    return { type, row: pick(await backend.list(type === "agent" ? "agents" : "projects"), m[2], type === "agent" ? "Agent" : "Projet") };
  }
  const [projects, agents] = await Promise.all([backend.list("projects"), backend.list("agents")]);
  const tryPick = (rows: Row[], label: string) => {
    try {
      return pick(rows, ref, label);
    } catch (e) {
      if (e instanceof CliError && e.code === EXIT.notFound) return null;
      throw e;
    }
  };
  const p = tryPick(projects, "Projet");
  const a = tryPick(agents, "Agent");
  if (p && a) {
    const exact = (r: Row) => r.id === ref || String(r.name).toLowerCase() === ref.toLowerCase();
    if (exact(p) && !exact(a)) return { type: "project", row: p };
    if (exact(a) && !exact(p)) return { type: "agent", row: a };
    throw usageError(`« ${ref} » désigne un projet et un agent`, `Précise : projet:${ref} ou agent:${ref}`);
  }
  if (p) return { type: "project", row: p };
  if (a) return { type: "agent", row: a };
  throw new CliError(`Ni projet ni agent ne correspond à « ${ref} »`, EXIT.notFound, "Liste-les avec : millikin projects / millikin agents");
}

export type Session = { target: Target; conversationId?: string; planning: boolean };

/** One turn: stream the answer, then return the conversation's phase. */
export async function turn(ctx: Ctx, s: Session, message: string, approve = false, stopOnInterrupt = false) {
  const { backend } = ctx;
  const r = await renderer(backend, ctx);
  const body: ChatTurn = { targetType: s.target.type, targetId: s.target.row.id, message, conversationId: s.conversationId, approve: approve || undefined, kind: s.planning && !s.conversationId ? "planning" : undefined };
  let runId = "";
  const { value, interrupted } = await interruptible(
    () =>
      backend.chat(body, (ev, meta) => {
        runId = meta.id || runId;
        r.onEvent(ev, meta);
      }),
    async () => {
      if (backend.mode === "server" && !stopOnInterrupt) {
        info(c.yellow(`\n⏸ Détaché : la réponse continue sur le serveur${runId ? ` (millikin runs stop ${runId})` : ""}.`));
        process.exit(EXIT.interrupted);
      }
      info(c.yellow("\n⏹ Arrêt demandé…"));
      if (runId) await backend.stopRun(runId);
    },
  );
  r.end();
  if (!value) return { code: EXIT.interrupted, phase: "" };
  s.conversationId = value.conversationId;
  const conv = (await backend.conversations(s.target.row.id).catch(() => [])).find((x) => x.id === value.conversationId);
  const answer = [...(await backend.messages(value.conversationId).catch(() => []))].reverse().find((m) => m.role === "assistant")?.content ?? "";
  if (out.json) printJsonLine({ type: "result", conversationId: value.conversationId, runId: value.runId, status: value.status, phase: conv?.phase ?? "", error: value.error, answer });
  else if (out.quiet) print(answer);
  const code = interrupted ? EXIT.interrupted : value.status === "error" || value.error ? EXIT.error : EXIT.ok;
  return { code, phase: conv?.phase ?? "" };
}

export function phaseHint(phase: string, repl: boolean) {
  if (phase !== "cadrage" || out.json || out.quiet) return;
  info(c.yellow(`Phase de cadrage : réponds aux questions, puis valide pour lancer l'exécution${repl ? " avec /approve [message]" : " avec --approve (même conversation)"}.`));
}

const REPL_HELP = `Commandes de la session :
  /help              cette aide
  /approve [texte]   valide le cadrage et lance l'exécution (ou la planification)
  /new [--planning]  nouvelle conversation (--planning : cadrage puis découpage en tâches)
  /history           messages de la conversation en cours
  /id                identifiant de la conversation (pour --conversation)
  /exit, /quit       quitter (Ctrl-D aussi)
Ctrl-C pendant une réponse l'arrête ; Ctrl-C à l'invite quitte.`;

async function repl(ctx: Ctx, s: Session) {
  const label = `${s.target.type === "project" ? "projet" : "agent"} ${s.target.row.name}`;
  print(c.bold(`Millikin · ${label}`) + c.dim(`  (${ctx.backend.where}) — /help pour les commandes, /exit pour quitter`));
  if (s.conversationId) print(c.dim(`Conversation ${s.conversationId}`));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true, historySize: 200 });
  const question = () => new Promise<string | null>((resolve) => {
    let done = false;
    rl.question(c.green("toi › "), (a) => {
      done = true;
      resolve(a);
    });
    rl.once("close", () => !done && resolve(null));
  });
  let code: number = EXIT.ok;
  for (;;) {
    const line = await question();
    if (line === null) break;
    const text = line.trim();
    if (!text) continue;
    if (text.startsWith("/")) {
      const [cmd, ...rest] = text.split(/\s+/);
      const restText = rest.join(" ");
      if (cmd === "/exit" || cmd === "/quit" || cmd === "/q") break;
      if (cmd === "/help" || cmd === "/?") print(REPL_HELP);
      else if (cmd === "/id") print(s.conversationId ?? c.dim("(pas encore de conversation)"));
      else if (cmd === "/new") {
        s.conversationId = undefined;
        s.planning = rest.includes("--planning");
        print(c.dim(`Nouvelle conversation${s.planning ? " de cadrage (planification)" : ""}.`));
      } else if (cmd === "/history") {
        if (!s.conversationId) print(c.dim("(pas encore de conversation)"));
        else for (const m of await ctx.backend.messages(s.conversationId)) print(`${m.role === "user" ? c.green("toi") : c.cyan("agent")} ${c.dim(when(m.created_at))}\n${wrap(m.content, termWidth(), "  ")}\n`);
      } else if (cmd === "/approve" || cmd === "/valider") {
        if (!s.conversationId) print(c.dim("Rien à valider : commence la conversation."));
        else {
          rl.pause();
          const r = await turn(ctx, s, restText || "Validé, lance l'exécution.", true, true);
          rl.resume();
          code = r.code;
          phaseHint(r.phase, true);
        }
      } else print(c.dim(`Commande inconnue ${cmd} — /help`));
      continue;
    }
    rl.pause();
    const r = await turn(ctx, s, text, false, true);
    rl.resume();
    code = r.code === EXIT.interrupted ? EXIT.ok : r.code;
    phaseHint(r.phase, true);
  }
  rl.close();
  return code;
}

async function chat(ctx: Ctx) {
  const target = await resolveTarget(ctx.backend, arg(ctx, 0, "<agent|projet>"));
  const s: Session = { target, planning: flag(ctx, "planning") };
  s.conversationId = str(ctx, "conversation");
  if (flag(ctx, "continue") && !s.conversationId) {
    s.conversationId = (await ctx.backend.conversations(target.row.id))[0]?.id;
    if (!s.conversationId) throw new CliError("Aucune conversation à reprendre pour cette cible", EXIT.notFound);
  }
  let message = ctx.args.slice(1).join(" ");
  if (message === "-" || (!message && !process.stdin.isTTY)) message = (await readStdin()).trim();
  if (!message) {
    if (flag(ctx, "approve")) message = "Validé, lance l'exécution.";
    else if (out.json || out.quiet) throw usageError("Message manquant (le mode interactif n'existe pas avec --json/--quiet)");
    else return repl(ctx, s);
  }
  if (flag(ctx, "approve") && !s.conversationId) throw usageError("--approve valide une conversation existante : ajoute --conversation <id> ou --continue");
  const r = await turn(ctx, s, message, flag(ctx, "approve"));
  if (!out.json && !out.quiet) info(c.dim(`Conversation ${s.conversationId} — continue avec : millikin chat ${ctx.args[0]} --conversation ${s.conversationId} "…"`));
  phaseHint(r.phase, false);
  return r.code;
}

async function conversationsList(ctx: Ctx) {
  const ref = str(ctx, "target") ?? ctx.args[0];
  const target = ref ? await resolveTarget(ctx.backend, ref) : undefined;
  const rows = (await ctx.backend.conversations(target?.row.id)).slice(0, int(ctx, "limit", 30));
  if (out.json) return printJson(rows);
  const names = new Map([...(await ctx.backend.list("projects")), ...(await ctx.backend.list("agents"))].map((r) => [r.id, String(r.name)]));
  table(
    rows.map((r) => ({ id: r.id, cible: `${r.target_type === "project" ? "projet" : "agent"} ${names.get(r.target_id) ?? r.target_id}`, phase: r.phase || "", maj: when(r.updated_at), titre: r.title })),
    [
      { key: "id", label: "ID" },
      { key: "cible", label: "CIBLE", max: 26 },
      { key: "phase", label: "PHASE" },
      { key: "maj", label: "MAJ" },
      { key: "titre", label: "TITRE" },
    ],
  );
}

async function conversationShow(ctx: Ctx) {
  const id = arg(ctx, 0, "<conversation>");
  const msgs = await ctx.backend.messages(id);
  if (!msgs.length) throw new CliError("Conversation introuvable ou vide", EXIT.notFound);
  if (out.json) return printJson(msgs);
  const agents = new Map((await ctx.backend.list("agents")).map((a) => [a.id, String(a.name)]));
  for (const m of msgs) {
    print(`${m.role === "user" ? c.green(c.bold("Toi")) : c.cyan(c.bold(agents.get(m.agent_id ?? "") ?? "Agent"))} ${c.dim(when(m.created_at))}`);
    print(wrap(m.content, termWidth(), "  "));
    print();
  }
}

async function conversationDelete(ctx: Ctx) {
  const id = arg(ctx, 0, "<conversation>");
  await confirm(ctx, `Supprimer la conversation ${id} et ses messages ?`);
  await ctx.backend.deleteConversation(id);
  if (!out.quiet) print("Conversation supprimée.");
}

export const chatGroup: CommandGroup = {
  id: "chat",
  title: "Discussion",
  description: "Parler à un agent ou à un projet (son premier contact), et retrouver les conversations.",
  commands: [
    {
      name: "chat",
      usage: "chat <agent|projet> [message…]",
      summary: "Discuter avec un agent ou un projet (une question, ou session interactive)",
      description:
        "Avec un message : envoie-le, affiche la réponse en direct (texte, délégations, outils) et rend la main. Sans message sur un terminal : session interactive (/help, /approve, /new, /history, /exit). Sans message et avec une entrée redirigée : lit le message sur stdin (ou « - »). La cible est un nom ou un identifiant ; préfixe-la par projet: ou agent: en cas d'ambiguïté. Pour un projet, c'est son premier contact qui répond ; si l'équipe a la phase de cadrage, il pose d'abord ses questions et attend ta validation (--approve).",
      options: [
        { name: "conversation", short: "c", value: "<id>", description: "Continuer cette conversation." },
        { name: "continue", description: "Continuer la dernière conversation de la cible." },
        { name: "approve", description: "Valider le cadrage de la conversation et lancer l'exécution (ou créer les tâches pour une conversation de planification)." },
        { name: "planning", description: "Nouvelle conversation de cadrage qui se termine par le découpage du projet en tâches et sprints (projets uniquement)." },
      ],
      examples: [
        'millikin chat Architecte "Quelle base pour un petit SaaS ?"',
        'millikin chat projet:Convertisseur "Ajoute un export CSV"',
        'millikin chat Convertisseur --continue --approve "OK pour ce plan"',
        "millikin chat Convertisseur --planning   # session interactive de cadrage",
        'echo "Résume le README" | millikin chat Développeur -q',
      ],
      run: chat,
    },
    {
      name: "conversations",
      aliases: ["conversations list", "conv", "conv list"],
      usage: "conversations [cible] [--limit <n>]",
      summary: "Lister les conversations (toutes, ou d'un projet/agent)",
      options: [
        { name: "target", short: "t", value: "<cible>", description: "Projet ou agent (comme l'argument)." },
        { name: "limit", short: "n", value: "<n>", description: "Nombre maximum (30 par défaut)." },
      ],
      examples: ["millikin conversations", "millikin conversations Convertisseur -n 5"],
      run: conversationsList,
    },
    {
      name: "conversations show",
      aliases: ["conv show"],
      usage: "conversations show <id>",
      summary: "Afficher les messages d'une conversation",
      examples: ["millikin conversations show Xy12abCD34ef"],
      run: conversationShow,
    },
    {
      name: "conversations delete",
      aliases: ["conv delete", "conversations rm"],
      usage: "conversations delete <id> [--yes]",
      summary: "Supprimer une conversation et ses messages",
      run: conversationDelete,
    },
  ],
};
