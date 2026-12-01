// Terminal output: sober colors when stdout is a TTY, tables, wrapping, JSON and errors with exit codes.

/** Exit codes (also listed in `millikin help codes`). */
export const EXIT = {
  ok: 0,
  error: 1,
  usage: 2,
  notFound: 3,
  busy: 4,
  auth: 5,
  unreachable: 6,
  unsupported: 7,
  environment: 8,
  interrupted: 130,
} as const;

export class CliError extends Error {
  constructor(
    message: string,
    readonly code: number = EXIT.error,
    readonly hint?: string,
  ) {
    super(message);
  }
}

export const usageError = (message: string, hint?: string) => new CliError(message, EXIT.usage, hint);
export const notFound = (message: string) => new CliError(message, EXIT.notFound);
export const unsupported = (message: string) => new CliError(message, EXIT.unsupported);

export type OutputMode = { json: boolean; quiet: boolean; color: boolean };
export const out: OutputMode = { json: false, quiet: false, color: false };

export function configureOutput(o: { json?: boolean; quiet?: boolean; noColor?: boolean }) {
  out.json = !!o.json;
  out.quiet = !!o.quiet;
  out.color = !o.noColor && !out.json && !!process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== "dumb";
}

const wrapCode = (open: number, close: number) => (s: string) => (out.color ? `\x1b[${open}m${s}\x1b[${close}m` : s);
export const c = {
  bold: wrapCode(1, 22),
  dim: wrapCode(2, 22),
  red: wrapCode(31, 39),
  green: wrapCode(32, 39),
  yellow: wrapCode(33, 39),
  blue: wrapCode(34, 39),
  magenta: wrapCode(35, 39),
  cyan: wrapCode(36, 39),
};

/** Visible width (ANSI codes removed; emoji and CJK count double). */
export function width(s: string) {
  let w = 0;
  for (const ch of s.replace(/\x1b\[[0-9;]*m/g, "")) {
    const cp = ch.codePointAt(0)!;
    if (cp === 0xfe0f || (cp >= 0x300 && cp <= 0x36f) || cp === 0x200d) continue;
    w += cp >= 0x1f300 || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xff00 && cp <= 0xff60) ? 2 : 1;
  }
  return w;
}

export const termWidth = () => Math.max(40, Math.min(process.stdout.columns || 80, 120));

export function truncate(s: string, max: number) {
  const flat = s.replace(/\s+/g, " ").trim();
  if (width(flat) <= max) return flat;
  let r = "";
  for (const ch of flat) {
    if (width(r + ch) > max - 1) break;
    r += ch;
  }
  return r + "…";
}

/** Word-wrap a paragraph to `cols`, with an indent for every line. */
export function wrap(text: string, cols = 80, indent = "") {
  const lines: string[] = [];
  for (const para of text.split("\n")) {
    if (!para.trim()) {
      lines.push("");
      continue;
    }
    const lead = para.match(/^\s*/)![0];
    let line = indent + lead;
    let empty = true;
    // French punctuation stays with the word before it (no line starting with ":" or "»").
    const glued = para.trim().replace(/ ([:;?!»])/g, "\u00a0$1").replace(/« /g, "«\u00a0");
    for (const word of glued.split(/[ \t]+/)) {
      if (!empty && width(line) + 1 + width(word) > cols) {
        lines.push(line);
        line = indent + lead + word;
      } else line += (empty ? "" : " ") + word;
      empty = false;
    }
    lines.push(line);
  }
  return lines.join("\n");
}

export const print = (s = ""): void => void process.stdout.write(s + "\n");
export const info = (s: string) => {
  if (!out.quiet && !out.json) process.stderr.write(s + "\n");
};
/** One JSON line: the final result after a run's NDJSON events. */
export const printJsonLine = (v: unknown): void => void process.stdout.write(JSON.stringify(v) + "\n");
export const printJson = (v: unknown): void => void process.stdout.write(JSON.stringify(v, null, 2) + "\n");

/** A table: columns sized to their content, the last one truncated to the terminal width. */
export function table(rows: Record<string, unknown>[], cols: { key: string; label: string; max?: number }[]) {
  if (!rows.length) return print(c.dim("(aucun élément)"));
  const cell = (v: unknown) => (v === undefined || v === null ? "" : String(v));
  const widths = cols.map((col) => Math.min(col.max ?? 60, Math.max(width(col.label), ...rows.map((r) => width(cell(r[col.key]))))));
  const total = widths.reduce((a, b) => a + b + 2, 0);
  const tw = termWidth();
  if (total > tw) widths[widths.length - 1] = Math.max(10, widths[widths.length - 1] - (total - tw));
  const pad = (s: string, w: number) => s + " ".repeat(Math.max(0, w - width(s)));
  print(c.bold(cols.map((col, i) => pad(col.label, widths[i])).join("  ").trimEnd()));
  for (const r of rows) print(cols.map((col, i) => pad(truncate(cell(r[col.key]), widths[i]), widths[i])).join("  ").trimEnd());
}

/** Key/value block. */
export function fields(pairs: [string, unknown][]) {
  const w = Math.max(...pairs.map(([k]) => width(k)));
  for (const [k, v] of pairs) {
    if (v === undefined || v === null || v === "") continue;
    const text = String(v);
    const pad = " ".repeat(w - width(k) + 2);
    print(`${c.dim(k)}${pad}${text.includes("\n") ? "\n" + wrap(text, termWidth(), "  ") : text}`);
  }
}

export const when = (ms?: number | null) => (ms ? new Date(ms).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" }) : "");
export const duration = (ms: number) => (ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);
