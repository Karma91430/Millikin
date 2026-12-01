// Helpers shared by the command groups: finding a row by id or name, confirmations, option reading.
import readline from "node:readline";
import type { Backend, Row } from "./backend";
import { CliError, EXIT, notFound, usageError } from "./output";
import type { Ctx } from "./registry";

const norm = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();

/** Row whose id is `ref`, or whose name/title matches it (exact, then prefix, then substring; must be unique). */
export function pick<T extends Row>(rows: T[], ref: string, label: string, nameKey = "name"): T {
  const r = ref.replace(/^#/, "");
  const byId = rows.find((x) => x.id === r);
  if (byId) return byId;
  const n = norm(r);
  const name = (x: T) => norm(String(x[nameKey] ?? ""));
  for (const test of [(x: T) => name(x) === n, (x: T) => name(x).startsWith(n), (x: T) => name(x).includes(n)]) {
    const found = rows.filter(test);
    if (found.length === 1) return found[0];
    if (found.length > 1)
      throw new CliError(
        `${label} ambigu « ${ref} » : ${found
          .slice(0, 6)
          .map((x) => `${x[nameKey]} (${x.id})`)
          .join(", ")}${found.length > 6 ? "…" : ""}`,
        EXIT.usage,
        "Précise l'identifiant.",
      );
  }
  throw notFound(`${label} introuvable : ${ref}`);
}

export async function find(backend: Backend, entity: string, ref: string, label: string, nameKey = "name") {
  return pick(await backend.list(entity), ref, label, nameKey);
}

/** The n-th positional argument, or a usage error. */
export function arg(ctx: Ctx, i: number, what: string): string {
  const v = ctx.args[i];
  if (v === undefined || v === "") throw usageError(`Argument manquant : ${what}`);
  return v;
}

export const str = (ctx: Ctx, name: string) => (typeof ctx.opts[name] === "string" ? (ctx.opts[name] as string) : undefined);
export const flag = (ctx: Ctx, name: string) => ctx.opts[name] === true || (typeof ctx.opts[name] === "string" && ctx.opts[name] !== "");
/** Comma-separated and/or repeated option values. */
export const csv = (v: unknown): string[] =>
  (Array.isArray(v) ? v : typeof v === "string" ? [v] : [])
    .flatMap((x) => String(x).split(","))
    .map((x) => x.trim())
    .filter(Boolean);

export function int(ctx: Ctx, name: string, fallback?: number): number | undefined {
  const v = str(ctx, name);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw usageError(`--${name} attend un nombre`);
  return n;
}

export function ask(question: string, hidden = false): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    if (hidden) {
      const w = (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput;
      (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
        if (s.startsWith(question)) w.call(rl, question);
        else if (s.includes("\n")) w.call(rl, "\n");
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

/** Destructive action: --yes, or an explicit "o"/"oui" on a terminal; refused otherwise. */
export async function confirm(ctx: Ctx, question: string) {
  if (ctx.global.yes) return;
  if (!process.stdin.isTTY) throw usageError(`${question} Ajoute --yes pour confirmer (entrée non interactive).`);
  const a = (await ask(`${question} [o/N] `)).trim().toLowerCase();
  if (!["o", "oui", "y", "yes"].includes(a)) throw new CliError("Annulé", EXIT.error);
}

export async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const ch of process.stdin) chunks.push(ch as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
