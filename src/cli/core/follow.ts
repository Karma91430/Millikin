// Start a run and follow it in the terminal, with Ctrl-C handling. In standalone mode the run lives in this
// process: Ctrl-C stops it (and releases its lock). With --server it lives on the server: Ctrl-C only detaches.
import type { Backend, RunEnd, RunSummary } from "./backend";
import { c, CliError, EXIT, info, out, print, printJson } from "./output";
import { RunRenderer } from "./render";
import type { Ctx } from "./registry";

export async function renderer(backend: Backend, ctx: Ctx, showRunHeaders = false) {
  const agents = (await backend.list("agents").catch(() => [])) as { id: string; name: string; emoji?: string }[];
  return new RunRenderer(agents, { verbose: ctx.global.verbose, showRunHeaders });
}

/** Run `work` with Ctrl-C mapped to `onInterrupt`; a second Ctrl-C exits at once. */
export async function interruptible<T>(work: () => Promise<T>, onInterrupt: () => Promise<void> | void): Promise<{ value?: T; interrupted: boolean }> {
  let interrupted = false;
  const handler = () => {
    if (interrupted) process.exit(EXIT.interrupted);
    interrupted = true;
    void onInterrupt();
  };
  process.on("SIGINT", handler);
  try {
    const value = await work();
    return { value, interrupted };
  } finally {
    process.off("SIGINT", handler);
  }
}

/** --detach only makes sense with --server: in standalone mode the run lives in this process. Check before starting. */
export function detachRequested(ctx: Ctx) {
  const detach = ctx.opts.detach === true;
  if (detach && ctx.backend.mode === "local") throw new CliError("--detach demande --server : en mode autonome l'exécution vit dans ce processus et s'arrêterait avec lui.", EXIT.unsupported);
  return detach;
}

export async function followRun(ctx: Ctx, run: RunSummary, opts: { detach?: boolean } = {}): Promise<{ end: RunEnd; code: number; finals: Map<string, string> }> {
  const { backend } = ctx;
  if (opts.detach) {
    if (out.json) printJson(run);
    else if (out.quiet) print(run.id);
    else print(`Exécution lancée : ${c.bold(run.id)} — ${run.title}\nSuis-la avec : millikin runs follow ${run.id}${backend.mode === "server" ? " --server …" : ""}`);
    return { end: { status: "running" }, code: EXIT.ok, finals: new Map() };
  }
  info(c.dim(`▶ ${run.title} (${run.id}) · ${backend.where}`));
  const r = await renderer(backend, ctx, run.key.startsWith("chain:"));
  const { value, interrupted } = await interruptible(
    () => backend.follow(run, r.onEvent),
    async () => {
      if (backend.mode === "server") {
        info(c.yellow(`\n⏸ Détaché : l'exécution continue sur le serveur. Arrête-la avec : millikin runs stop ${run.id}`));
        process.exit(EXIT.interrupted);
      }
      info(c.yellow("\n⏹ Arrêt demandé… (Ctrl-C encore pour quitter sans attendre)"));
      await backend.stopRun(run.id);
    },
  );
  r.end();
  const end = value ?? { status: "stopped" };
  const code = interrupted || end.status === "stopped" ? EXIT.interrupted : end.status === "error" || end.error ? EXIT.error : EXIT.ok;
  return { end, code, finals: r.finals };
}
