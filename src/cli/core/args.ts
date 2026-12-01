// Argument parsing: global options anywhere, then the longest matching command name, then its options.
import { usageError } from "./output";
import { GLOBAL_OPTIONS, type CommandSpec, type GlobalOptions, type OptionSpec } from "./registry";

type Values = Record<string, string | boolean | string[] | undefined>;

function findOption(specs: OptionSpec[], token: string): { spec: OptionSpec; inline?: string } | null {
  if (token.startsWith("--")) {
    const [name, ...rest] = token.slice(2).split("=");
    const spec = specs.find((o) => o.name === name);
    return spec ? { spec, inline: rest.length ? rest.join("=") : undefined } : null;
  }
  if (/^-[a-zA-Z]$/.test(token)) {
    const spec = specs.find((o) => o.short === token.slice(1));
    return spec ? { spec } : null;
  }
  return null;
}

const NANOID = /^[\w-]{12}$/;
const isOption = (t: string) => t.length > 1 && t.startsWith("-") && !/^-\d/.test(t);

/** Consume the options of `specs` from `tokens`; unknown options are kept when `keepUnknown`. */
function consume(tokens: string[], specs: OptionSpec[], keepUnknown: boolean) {
  const values: Values = {};
  const rest: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === "--") {
      rest.push(...tokens.slice(i));
      break;
    }
    const found = isOption(t) ? findOption(specs, t) : null;
    if (!found) {
      // Identifiers (12 characters of nanoid's alphabet) may start with a dash: they are arguments.
      if (isOption(t) && !keepUnknown && !NANOID.test(t)) throw usageError(`Option inconnue : ${t}`);
      rest.push(t);
      continue;
    }
    const { spec, inline } = found;
    let v: string | boolean = true;
    if (spec.value) {
      if (inline !== undefined) v = inline;
      else if (i + 1 < tokens.length && tokens[i + 1] !== "--") v = tokens[++i];
      else throw usageError(`L'option --${spec.name} attend une valeur ${spec.value}`);
    } else if (inline !== undefined) v = !/^(0|false|non|no)$/i.test(inline);
    if (spec.repeat) values[spec.name] = [...((values[spec.name] as string[]) ?? []), String(v)];
    else values[spec.name] = v;
  }
  return { values, rest };
}

export function parseGlobal(argv: string[]): { global: GlobalOptions; rest: string[] } {
  const { values, rest } = consume(argv, GLOBAL_OPTIONS, true);
  return {
    global: {
      server: (values.server as string) || undefined,
      dataDir: (values["data-dir"] as string) || undefined,
      json: !!values.json,
      quiet: !!values.quiet,
      noColor: !!values["no-color"],
      yes: !!values.yes,
      verbose: !!values.verbose,
      help: !!values.help,
    },
    rest,
  };
}

/** The command named by the leading words (longest match, aliases included). */
export function findCommand(commands: CommandSpec[], tokens: string[]): { command: CommandSpec; used: number } | null {
  const words: string[] = [];
  for (const t of tokens) {
    if (isOption(t) || t === "--") break;
    words.push(t.toLowerCase());
  }
  for (let n = Math.min(3, words.length); n > 0; n--) {
    const name = words.slice(0, n).join(" ");
    const command = commands.find((c) => c.name === name || c.aliases?.includes(name));
    if (command) return { command, used: n };
  }
  return null;
}

export function parseCommand(command: CommandSpec, tokens: string[]): { args: string[]; opts: Values } {
  const { values, rest } = consume(tokens, command.options ?? [], false);
  const args = rest.filter((t, i) => !(t === "--" && rest.indexOf("--") === i));
  return { args, opts: values };
}
