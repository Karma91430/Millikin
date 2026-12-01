// Live rendering of run events in the terminal: agents' text as it streams, tool calls summarised,
// delegations indented. --json prints the raw events (NDJSON), --quiet prints nothing while it runs.
import type { CallNode, Trace, TraceEvent } from "../../lib/trace";
import type { RunListener } from "./backend";
import { c, out, truncate } from "./output";

const ARG_KEYS = ["path", "paths", "file", "command", "url", "query", "agent", "title", "id", "status", "name"];

/** One line for a tool call: its name and its most telling argument. */
export function toolSummary(name: string, args: unknown) {
  const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const key = ARG_KEYS.find((k) => a[k] !== undefined && a[k] !== "");
  let detail = key ? (Array.isArray(a[key]) ? (a[key] as unknown[]).join(", ") : String(a[key])) : Object.keys(a).length ? JSON.stringify(a) : "";
  if (name === "write_file" && typeof a.content === "string") detail += ` (${a.content.length} car.)`;
  return `${name}${detail ? " " + truncate(detail, 70) : ""}`;
}

export class RunRenderer {
  private names = new Map<string, string>();
  private calls = new Map<string, { agentId: string; depth: number }>();
  private current = "";
  private atLineStart = true;
  private runs = new Set<string>();
  private multi = false;
  /** Final answer of the top-level agent of each run. */
  readonly finals = new Map<string, string>();

  constructor(
    agents: { id: string; name: string; emoji?: string }[],
    private opts: { verbose?: boolean; showRunHeaders?: boolean } = {},
  ) {
    for (const a of agents) this.names.set(a.id, `${a.emoji ? a.emoji + " " : ""}${a.name}`);
    this.multi = !!opts.showRunHeaders;
  }

  private name = (agentId: string) => this.names.get(agentId) ?? agentId;
  private write(s: string) {
    if (!s) return;
    process.stdout.write(s);
    this.atLineStart = s.endsWith("\n");
  }
  private newline() {
    if (!this.atLineStart) this.write("\n");
  }
  private prefix(callId: string) {
    const depth = this.calls.get(callId)?.depth ?? 0;
    return depth ? c.dim("│ ".repeat(depth)) : "";
  }
  private line(callId: string, text: string) {
    this.newline();
    this.write(this.prefix(callId) + text + "\n");
  }

  private header(callId: string, cont = false) {
    const info = this.calls.get(callId);
    if (!info) return;
    this.newline();
    const title = `${this.name(info.agentId)}${cont ? c.dim(" (suite)") : ""}`;
    this.write(this.prefix(callId) + (info.depth ? c.cyan("↳ " + title) : c.bold(c.cyan("▸ " + title))) + "\n");
    this.current = callId;
  }

  private text(callId: string, text: string) {
    if (this.current !== callId) this.header(callId, true);
    const pre = this.prefix(callId);
    let s = "";
    for (const ch of text) {
      if (this.atLineStart && pre && ch !== "\n") s += pre;
      s += ch;
      this.atLineStart = ch === "\n";
    }
    process.stdout.write(s);
  }

  /** Print what a snapshot already contains (attaching to a run in progress). */
  private replay(trace: Trace) {
    for (const id of trace.order) {
      const call: CallNode | undefined = trace.calls[id];
      if (!call) continue;
      this.calls.set(id, { agentId: call.agentId, depth: call.parentCallId ? (this.calls.get(call.parentCallId)?.depth ?? 0) + 1 : 0 });
      this.header(id);
      for (const t of call.tools) this.line(id, c.dim(`  ⚙ ${toolSummary(t.name, t.args)}${t.error ? c.red(" ✗") : ""}`));
      if (call.text) this.text(id, call.text.trimEnd() + "\n");
      if (!call.parentCallId && call.status === "done") this.finals.set("", call.text);
    }
    if (trace.error) this.line("", c.red(`✖ ${trace.error}`));
  }

  readonly onEvent: RunListener = (ev: TraceEvent, run) => {
    if (out.json) {
      process.stdout.write(JSON.stringify({ run: run.id, ...ev }) + "\n");
      return;
    }
    if (ev.type === "agent_end" && !ev.callId) return;
    const root = ev.type === "agent_end" && this.calls.get(ev.callId)?.depth === 0;
    if (root) this.finals.set(run.id, ev.content);
    if (out.quiet) return;
    if (!this.runs.has(run.id)) {
      this.runs.add(run.id);
      if (this.multi || this.runs.size > 1) {
        this.newline();
        this.write(c.bold(c.magenta(`━━ ${run.title || run.key}`)) + c.dim(`  (${run.id})`) + "\n");
        this.current = "";
      }
    }
    switch (ev.type) {
      case "snapshot":
        if (ev.trace.order.length) this.replay(ev.trace);
        break;
      case "agent_start": {
        const depth = ev.parentCallId ? (this.calls.get(ev.parentCallId)?.depth ?? 0) + 1 : 0;
        this.calls.set(ev.callId, { agentId: ev.agentId, depth });
        this.header(ev.callId);
        break;
      }
      case "text":
        this.text(ev.callId, ev.text);
        break;
      case "reasoning":
        if (this.opts.verbose) {
          if (this.current !== ev.callId) this.header(ev.callId, true);
          this.write(c.dim(ev.text));
        }
        break;
      case "tool_call": {
        const a = (ev.args ?? {}) as Record<string, unknown>;
        if (ev.name === "ask_agent") {
          this.line(ev.callId, c.yellow(`  → délègue à ${String(a.agent ?? a.name ?? "?")} : `) + c.dim(truncate(String(a.task ?? a.message ?? a.question ?? ""), 60)));
        } else this.line(ev.callId, c.dim(`  ⚙ ${toolSummary(ev.name, ev.args)}`));
        this.current = ev.callId;
        break;
      }
      case "tool_result":
        if (ev.error) this.line(ev.callId, c.red(`  ✗ ${truncate(ev.result, 100)}`));
        else if (this.opts.verbose) this.line(ev.callId, c.dim(`  ✓ ${truncate(ev.result, 100)}`));
        break;
      case "llm":
        if (this.opts.verbose) this.line(ev.callId, c.dim(`  · ${ev.model} : ${ev.promptTokens} + ${ev.completionTokens} jetons, ${(ev.ms / 1000).toFixed(1)} s`));
        break;
      case "agent_end":
        if (this.current === ev.callId) this.newline();
        break;
      case "error":
        this.line(ev.callId ?? "", c.red(`✖ ${ev.message}`));
        break;
      case "done":
        this.newline();
        break;
    }
  };

  /** Make sure the cursor is at the start of a line (before printing a summary). */
  end() {
    if (!out.json && !out.quiet) this.newline();
  }
}
