// `millikin help`: overview by group, one command or group in detail, topics, or everything (--all).
import { commands, groups } from "./commands";
import { c, print, width, wrap } from "./core/output";
import { GLOBAL_OPTIONS, type CommandGroup, type CommandSpec, type OptionSpec } from "./core/registry";
import { LOCAL_TOPIC } from "./commands/localOnly";
import { PARALLEL_TOPIC } from "./commands/parallel";
import { VLLM_TOPIC } from "./commands/setup";
import { version } from "./commands/system";

const COLS = () => Math.min(process.stdout.columns || 80, 80);

export const TOPICS: { id: string; aliases: string[]; title: string; text: string }[] = [
  {
    id: "concepts",
    aliases: ["concept"],
    title: "Concepts",
    text: `Équipe (modèle) : une composition d'agents réutilisable : qui la compose, qui sont les premiers contacts, qui peut déléguer à qui. Elle sert de modèle et ne travaille jamais elle-même.

Projet : un dossier de travail + une COPIE de la composition d'une équipe (ou de membres choisis). Modifier l'équipe d'un projet ne touche pas le modèle, et inversement.

Premiers contacts (★) : les agents qui reçoivent tes messages. Le premier parle au nom du groupe ; avec la concertation, ils se consultent avant de répondre.

Phase de cadrage : si l'équipe l'active, le premier contact commence par reformuler la demande et poser ses questions, puis attend ta validation (millikin chat … --approve, /approve dans une session, ou millikin project approve). Ensuite la conversation passe en exécution.

Délégation : un agent fait travailler ceux vers qui il a un lien (outil ask_agent). Les délégations s'affichent en retrait sous l'agent qui délègue.

Board : le tableau Kanban du projet (todo, doing, review, retry, done), avec dépendances entre tâches et points de complexité. Une tâche lancée (millikin task run) est réalisée par l'agent assigné dans le dossier du projet ; une chaîne (millikin chain) lance toutes les tâches ouvertes dans l'ordre des dépendances.

Revue : chaque tâche terminée est contrôlée par un premier contact (ou automatiquement sur les faits : fichiers, tests, selon la rigueur du projet) ; une tâche rejetée est relancée avec le retour du contrôle, jusqu'à task_auto_retries fois, puis signalée pour une vérification humaine.

Sprints : regroupent les tâches ; un sprint démarre avec sa première tâche et se clôt avec la dernière, puis les premiers contacts écrivent la revue de sprint. millikin project plan découpe un projet en tâches et sprints.

Fournisseurs : d'où viennent les modèles : Ollama (local, par défaut), API compatibles OpenAI (OpenAI, Mistral, OpenRouter…), Anthropic, ou les CLI Claude Code / Codex de ton abonnement. Un modèle se désigne par fournisseur/modèle, ex. ollama/qwen3:8b.

Exécutions : chaque réponse, tâche, chaîne, planification ou revue tourne en arrière-plan. Un verrou en base empêche deux exécutions simultanées de la même tâche ou conversation, même depuis deux processus (CLI et serveur web).`,
  },
  {
    id: "modes",
    aliases: ["mode", "server", "autonome"],
    title: "Modes",
    text: `Autonome (par défaut) : la CLI charge le moteur de Millikin et ouvre directement la base SQLite (data/millikin.db du dépôt, ou MILLIKIN_DATA_DIR / --data-dir). Pas besoin de serveur. Les agents tournent dans le processus de la CLI : quitter (Ctrl-C) arrête l'exécution en cours. Le web ne voit pas ces exécutions en direct, mais il voit leurs résultats (conversations, board) et le verrou empêche de lancer la même tâche des deux côtés. Pas de compte en mode autonome : qui peut lancer la CLI peut déjà lire les fichiers de la base.

Client (--server <url> ou MILLIKIN_SERVER) : chaque commande passe par l'API HTTP d'un serveur Millikin démarré ; les exécutions tournent sur le serveur et apparaissent en direct dans l'interface. Ctrl-C détache la CLI sans arrêter l'exécution (millikin runs stop pour l'arrêter). Si le serveur a des comptes, connecte-toi avec millikin login (mêmes identifiants que le web) : les permissions de ton compte s'appliquent.

Différences : serve n'existe qu'en autonome ; login/logout qu'avec --server ; chain --parallel n'existe qu'en autonome (le serveur lance 2 tâches à la fois) ; runs follow ne montre le détail en direct d'une exécution d'un autre processus qu'avec --server.`,
  },
  {
    id: "env",
    aliases: ["environnement", "variables"],
    title: "Variables d'environnement",
    text: `MILLIKIN_SERVER      URL du serveur : active le mode client (comme --server).
MILLIKIN_DATA_DIR    Dossier de la base en mode autonome (comme --data-dir) ; aussi lu par le serveur web.
MILLIKIN_TOKEN       Jeton de session pour --server (remplace celui de millikin login).
MILLIKIN_EMAIL       E-mail pour millikin login.
MILLIKIN_PASSWORD    Mot de passe pour millikin login (préfère --password-stdin).
XDG_CONFIG_HOME      Dossier de configuration (sessions dans <dossier>/millikin/credentials.json, ~/.config par défaut).
NO_COLOR             Désactive les couleurs (comme --no-color).
MILLIKIN_LOCAL_ONLY  1 : force le mode 100 % local, impossible à désactiver depuis l'application.
MILLIKIN_PORT        Port de npm run dev:lan / start:lan (3210 par défaut ; millikin serve --lan --port le règle).
NEXT_DIST_DIR        Dossier de build de Next.js pour millikin serve (.next par défaut), pour faire tourner une seconde instance.`,
  },
  {
    id: "serve",
    aliases: ["deploy", "deployer", "demarrer", "web", "install"],
    title: "Démarrer l'app web / déployer",
    text: `Depuis le dépôt (Node 22+, Ollama conseillé) :
  npm install
  npm run dev          développement, http://127.0.0.1:3210  (millikin serve)
  npm run build        construire la version de production
  npm run start        production, 127.0.0.1:3210     (millikin serve --prod)
  npm run dev:lan      réseau local, développement    (millikin serve --lan)
  npm run start:lan    réseau local, production       (serve --prod --lan)
Le réseau local exige un compte administrateur (créé depuis la machine) et l'accès réseau activé dans Administration ; chaque requête réseau demande alors une session.

Installer la commande millikin :
  npm run build:cli && npm link
(ou sans lien : node bin/millikin.mjs …). Reconstruire avec npm run build:cli après une mise à jour du dépôt.

Autre machine (ex. un Raspberry Pi ou un serveur) : le dépôt ne fournit pas d'image Docker ; installe Node 22+, clone le dépôt, npm install, npm run build, puis npm run start:lan (ou start derrière un proxy). Les données vivent dans data/ (ou MILLIKIN_DATA_DIR) : sauvegarde ce dossier.`,
  },
  VLLM_TOPIC,
  PARALLEL_TOPIC,
  LOCAL_TOPIC,
  {
    id: "codes",
    aliases: ["exit", "codes-de-sortie", "sortie"],
    title: "Codes de sortie",
    text: `0    succès (pour task run : la tâche finit « done »)
1    erreur, ou exécution terminée en erreur / tâche non validée
2    usage incorrect (commande, argument ou option)
3    introuvable (projet, tâche, agent, conversation…)
4    déjà en cours : verrou tenu par ce processus, un autre terminal ou le serveur web
5    authentification requise ou refusée (--server)
6    serveur injoignable (--server)
7    commande sans équivalent dans ce mode (ex. serve avec --server), ou refusée par le mode 100 % local
8    environnement incompatible (Node < 22, CLI non construite, mode 100 % local verrouillé par MILLIKIN_LOCAL_ONLY)
130  interrompu (Ctrl-C)`,
  },
];

/** A command line folded with shell continuations (" \\") so that it stays copyable and within `cols`. */
function shellLines(line: string, cols: number, indent = "") {
  if (width(indent + line) <= cols) return [indent + line];
  const tokens = line.match(/(?:"[^"]*"|'[^']*'|[^\s"']+)+/g) ?? [line];
  const lines: string[] = [];
  let cur = indent;
  for (const t of tokens) {
    const sep = cur.trim() ? " " : "";
    if (cur.trim() && width(cur + sep + t) + 2 > cols) {
      lines.push(cur + " \\");
      cur = indent + "    " + t;
    } else cur += sep + t;
  }
  lines.push(cur);
  return lines;
}

const pad = (s: string, w: number) => s + " ".repeat(Math.max(0, w - width(s)));

function optionLine(o: OptionSpec) {
  return `${o.short ? `-${o.short}, ` : "    "}--${o.name}${o.value ? " " + o.value : ""}`;
}

function printOptions(opts: OptionSpec[]) {
  const w = Math.min(30, Math.max(...opts.map((o) => width(optionLine(o)))) + 2);
  for (const o of opts) {
    const left = "  " + optionLine(o);
    const desc = wrap(o.description, COLS() - w - 2).split("\n");
    if (width(left) + 1 > w + 2) {
      print(left);
      for (const l of desc) print(" ".repeat(w + 2) + l);
    } else {
      print(pad(left, w + 2) + desc[0]);
      for (const l of desc.slice(1)) print(" ".repeat(w + 2) + l);
    }
  }
}

const availabilityNote = (cmd: CommandSpec) =>
  cmd.availability === "local" ? `Mode autonome uniquement${cmd.localReason ? ` (${cmd.localReason})` : ""} : pas d'équivalent dans l'API du serveur.` : cmd.availability === "server" ? "Avec --server uniquement." : "";

export function commandHelp(cmd: CommandSpec) {
  for (const l of shellLines(`millikin ${cmd.usage}`, COLS())) print(c.bold(l));
  print();
  print(wrap(cmd.summary + ".", COLS(), "  "));
  if (cmd.description) {
    print();
    print(wrap(cmd.description, COLS(), "  "));
  }
  const note = availabilityNote(cmd);
  if (note) {
    print();
    print(wrap(note, COLS(), "  "));
  }
  if (cmd.aliases?.filter((a) => !a.startsWith("-")).length) {
    print();
    print(wrap(`Alias : ${cmd.aliases.filter((a) => !a.startsWith("-")).join(", ")}`, COLS(), "  "));
  }
  if (cmd.options?.length) {
    print();
    print(c.bold("Options"));
    printOptions(cmd.options);
  }
  if (cmd.examples?.length) {
    print();
    print(c.bold("Exemples"));
    for (const e of cmd.examples) for (const l of shellLines(e, COLS(), "  ")) print(l);
  }
}

function groupSummary(g: CommandGroup) {
  print(c.bold(g.title));
  const w = 24;
  for (const cmd of g.commands) {
    const tag = cmd.availability === "local" ? " (autonome)" : cmd.availability === "server" ? " (--server)" : "";
    const desc = wrap(cmd.summary + tag, COLS() - w - 2).split("\n");
    const left = "  " + cmd.name;
    if (width(left) >= w + 1) {
      print(left);
      for (const l of desc) print(" ".repeat(w + 2) + l);
    } else {
      print(pad(left, w + 2) + desc[0]);
      for (const l of desc.slice(1)) print(" ".repeat(w + 2) + l);
    }
  }
}

export function overview() {
  print(`${c.bold("millikin")} — ton équipe d'agents Millikin en ligne de commande ${c.dim(`(v${version()})`)}`);
  print();
  print("Usage : millikin [options globales] <commande> [arguments] [options]");
  print();
  for (const g of groups) {
    groupSummary(g);
    print();
  }
  print(c.bold("Options globales"));
  printOptions(GLOBAL_OPTIONS);
  print();
  print(c.bold("Aide"));
  print("  millikin help <commande>   syntaxe, options et exemples (ex. help task run)");
  print("  millikin help <groupe>     les commandes d'un groupe (ex. help task)");
  const left = "  millikin help <sujet>      ";
  print(left + wrap(TOPICS.map((t) => t.id).join(" · "), COLS() - left.length).split("\n").join("\n" + " ".repeat(left.length)));
  print("  millikin help --all        tout dérouler (aussi : millikin /help)");
}

function topicHelp(t: (typeof TOPICS)[number]) {
  print(c.bold(t.title));
  print();
  for (const para of t.text.split("\n\n")) {
    // Indented lines are commands (folded with shell continuations), aligned lists keep their hanging indent, the rest is wrapped.
    const lines = para.split("\n").flatMap((l) => {
      if (/^ {2}\S/.test(l)) return width(l) <= COLS() ? [l] : shellLines(l.trim(), COLS(), "  ");
      const aligned = l.match(/^\S+ {2,}/);
      if (aligned) return width(l) <= COLS() ? [l] : wrap(l.slice(aligned[0].length), COLS() - aligned[0].length).split("\n").map((x, i) => (i ? " ".repeat(aligned[0].length) : aligned[0]) + x);
      return wrap(l, COLS()).split("\n");
    });
    print(lines.join("\n"));
    print();
  }
}

export function fullHelp() {
  overview();
  for (const t of TOPICS) {
    print();
    print(c.dim("─".repeat(COLS())));
    topicHelp(t);
  }
  for (const g of groups) {
    print(c.dim("═".repeat(COLS())));
    print(c.bold(g.title.toUpperCase()));
    if (g.description) print(wrap(g.description, COLS()));
    for (const cmd of g.commands) {
      print();
      print(c.dim("─".repeat(COLS())));
      commandHelp(cmd);
    }
    print();
  }
}

/** Help for the given words; returns false when nothing matches. */
export function help(words: string[]): boolean {
  const q = words.join(" ").toLowerCase().trim();
  if (!q) {
    overview();
    return true;
  }
  const topic = TOPICS.find((t) => t.id === q || t.aliases.includes(q));
  if (topic) {
    topicHelp(topic);
    return true;
  }
  const cmd = commands.find((x) => x.name === q || x.aliases?.includes(q));
  // A noun shared by several commands ("task", "project"…): show them all.
  const family = commands.filter((x) => x.name.split(" ")[0] === q || x.name.split(" ")[0] === q + "s" || x.name.split(" ")[0] + "s" === q || x.name.startsWith(q + " "));
  const group = groups.find((g) => g.id === q || g.title.toLowerCase() === q);
  if (cmd && family.length <= 1) {
    commandHelp(cmd);
    return true;
  }
  if (group || family.length) {
    const g = group ?? { id: q, title: `Commandes « ${q} »`, commands: family };
    if (g.description) print(wrap(g.description, COLS()) + "\n");
    groupSummary(g);
    print();
    print(c.dim(`Détail : millikin help ${g.commands[0].name}`));
    return true;
  }
  return false;
}
