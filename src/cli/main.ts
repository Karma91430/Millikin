// Entry point of the `millikin` command (bundled into dist/cli/millikin.mjs, started by bin/millikin.mjs).
import { findCommand, parseCommand, parseGlobal } from "./core/args";
import type { Backend } from "./core/backend";
import { LocalBackend } from "./core/local";
import { c, CliError, configureOutput, EXIT, out, printJson } from "./core/output";
import { RemoteBackend } from "./core/remote";
import { commands } from "./commands";
import { commandHelp, fullHelp, help } from "./help";

function suggest(words: string[]) {
  const first = (words[0] ?? "").toLowerCase();
  const close = commands.filter((x) => x.name.split(" ")[0] === first || x.name.startsWith(first.slice(0, 3)));
  return close.length ? `Commandes proches : ${close.slice(0, 6).map((x) => x.name).join(", ")}` : "Liste des commandes : millikin help";
}

/** Exit code for an error thrown by the engine or the API client. */
function codeOf(e: unknown) {
  if (e instanceof CliError) return e.code;
  const msg = e instanceof Error ? e.message : String(e);
  if ((e instanceof Error && e.name === "RunLockedError") || /déjà en cours/i.test(msg)) return EXIT.busy;
  if (/introuvable/i.test(msg)) return EXIT.notFound;
  return EXIT.error;
}

export async function main(argv: string[]): Promise<number> {
  let backend: Backend | undefined;
  try {
    const { global, rest } = parseGlobal(argv);
    configureOutput(global);
    const server = global.server ?? process.env.MILLIKIN_SERVER ?? "";

    // Help: `help [...]`, `/help [...]` (everything), `--help`, or no command at all.
    if (rest[0] === "--version" || rest[0] === "-V") rest[0] = "version";
    const head = (rest[0] ?? "").toLowerCase();
    if (!rest.length || head === "help" || head === "/help" || head === "aide") {
      const words = rest.slice(1).filter((w) => w !== "--all" && w !== "-a");
      if (rest.includes("--all") || rest.includes("-a") || (head === "/help" && !words.length)) fullHelp();
      else if (!help(words)) throw new CliError(`Aucune aide pour « ${words.join(" ")} »`, EXIT.usage, suggest(words));
      return EXIT.ok;
    }

    const found = findCommand(commands, rest);
    if (!found) throw new CliError(`Commande inconnue : ${rest.filter((t) => !t.startsWith("-")).slice(0, 2).join(" ")}`, EXIT.usage, suggest(rest));
    const { command } = found;
    if (global.help) {
      commandHelp(command);
      return EXIT.ok;
    }
    const { args, opts } = parseCommand(command, rest.slice(found.used));

    if (server && command.availability === "local")
      throw new CliError(`« millikin ${command.name} » n'existe qu'en mode autonome${command.localReason ? ` (${command.localReason})` : ""} : l'API du serveur n'a pas d'équivalent.`, EXIT.unsupported, "Retire --server (ou MILLIKIN_SERVER).");
    if (!server && command.availability === "server") throw new CliError(`« millikin ${command.name} » concerne un serveur : ajoute --server <url> (ou MILLIKIN_SERVER).`, EXIT.usage);

    backend = server ? new RemoteBackend(server) : new LocalBackend();
    const code = await command.run({ args, opts, backend, global });
    return typeof code === "number" ? code : EXIT.ok;
  } catch (e) {
    const code = codeOf(e);
    const message = e instanceof Error ? e.message : String(e);
    const hint = e instanceof CliError ? e.hint : undefined;
    if (out.json) printJson({ error: message, code, ...(hint ? { hint } : {}) });
    else process.stderr.write(`${c.red("✖")} ${message}\n${hint ? c.dim(hint) + "\n" : ""}`);
    if (process.env.MILLIKIN_DEBUG && e instanceof Error) process.stderr.write(`${e.stack}\n`);
    return code;
  } finally {
    await backend?.close().catch(() => {});
  }
}
