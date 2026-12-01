// Command registry: every command group is one file in src/cli/commands/ that exports a `CommandGroup`;
// commands/index.ts lists the groups. Help, parsing and dispatch all come from these declarations.
import type { Backend } from "./backend";

export type OptionSpec = {
  /** Long name without dashes, e.g. "status". */
  name: string;
  /** Short alias without dash, e.g. "s". */
  short?: string;
  /** Placeholder when the option takes a value, e.g. "<statut>"; boolean flag otherwise. */
  value?: string;
  /** May be repeated (values collected in a list). */
  repeat?: boolean;
  description: string;
};

/** How a command behaves with --server: "api" = same command through the HTTP API, "local" = standalone only. */
export type Availability = "both" | "local" | "server";

export type Ctx = {
  /** Positional arguments after the command name. */
  args: string[];
  /** Option values: string, true for flags, string[] for repeatable options. */
  opts: Record<string, string | boolean | string[] | undefined>;
  backend: Backend;
  /** The global options (json, quiet…). */
  global: GlobalOptions;
};

export type CommandSpec = {
  /** Full name, e.g. "task run" (a group noun followed by a verb) or "chat". */
  name: string;
  aliases?: string[];
  /** Syntax after `millikin`, e.g. "task run <tâche> [--detach]". */
  usage: string;
  summary: string;
  description?: string;
  options?: OptionSpec[];
  examples?: string[];
  availability?: Availability;
  /** Why the command is local only (shown in the help and the error). */
  localReason?: string;
  run: (ctx: Ctx) => Promise<number | void>;
};

export type CommandGroup = { id: string; title: string; description?: string; commands: CommandSpec[] };

export type GlobalOptions = {
  server?: string;
  dataDir?: string;
  json: boolean;
  quiet: boolean;
  noColor: boolean;
  yes: boolean;
  verbose: boolean;
  help: boolean;
};

export const GLOBAL_OPTIONS: OptionSpec[] = [
  { name: "server", value: "<url>", description: "Passe par l'API d'un serveur Millikin (sinon MILLIKIN_SERVER ; mode autonome par défaut)." },
  { name: "data-dir", value: "<dossier>", description: "Dossier de la base en mode autonome (sinon MILLIKIN_DATA_DIR, puis data/ du dépôt)." },
  { name: "json", short: "j", description: "Sortie machine (JSON ; événements en NDJSON pour les exécutions)." },
  { name: "quiet", short: "q", description: "Le strict nécessaire : réponse finale, identifiants." },
  { name: "no-color", description: "Sans couleurs (aussi NO_COLOR=1)." },
  { name: "yes", short: "y", description: "Confirme les actions destructrices sans demander." },
  { name: "verbose", short: "v", description: "Détails : réflexion des modèles, résultats d'outils, jetons." },
  { name: "help", short: "h", description: "Aide de la commande." },
];
