// Can the agent tools actually work on this machine? (shared by the diagnostics page and `millikin doctor`)
import { execFile } from "node:child_process";
import { getSettings, list, type Provider } from "./db";
import { ollamaBase, ollamaHeaders } from "./gateway";
import { localOnlyDoctor, providerAllowed } from "./localOnly";
import { assess, detectHardware, recommend } from "./machine";

export type Check = { ok: boolean; detail: string };

const run = (cmd: string, args: string[]) =>
  new Promise<Check>((resolve) =>
    execFile("/bin/zsh", ["-lc", [cmd, ...args].join(" ")], { timeout: 8000 }, (err, stdout, stderr) =>
      resolve(err ? { ok: false, detail: "introuvable" } : { ok: true, detail: (stdout || stderr).trim().split("\n")[0].slice(0, 80) }),
    ),
  );

export async function probe(url: string, ok: (r: Response) => boolean | Promise<boolean>, label: (r: Response) => string): Promise<Check> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(6000), headers: { "user-agent": "Mozilla/5.0 Millikin" } });
    return (await ok(r)) ? { ok: true, detail: label(r) } : { ok: false, detail: `HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message.slice(0, 80) : "injoignable" };
  }
}

export async function toolsHealth() {
  const s = getSettings();
  const searx = s.searxng_url.replace(/\/+$/, "");
  const { report, ...local_only } = await localOnlyDoctor();
  // In 100 % local mode the diagnostic itself contacts nothing outside the local network.
  const blocked = (local: boolean) => (report.enabled && !local ? { ok: false, detail: "bloqué (mode 100 % local)" } : null);
  const host = list<Provider>("providers").find((p) => p.enabled && p.type === "ollama" && !blocked(report.providers.find((x) => x.id === p.id)?.local ?? true));
  const [searxng, fallback, ollama, node, python, git] = await Promise.all([
    blocked(report.web.searxng.local) ?? probe(`${searx}/search?q=test&format=json`, async (r) => r.ok && !!(await r.json().catch(() => null)), () => searx),
    blocked(false) ?? (s.web_fallback === "off" ? Promise.resolve({ ok: false, detail: "désactivé" }) : probe("https://html.duckduckgo.com/html/?q=test", (r) => r.ok, () => "html.duckduckgo.com")),
    host ? probe(`${ollamaBase(host)}/api/version`, (r) => r.ok, () => host.name) : Promise.resolve({ ok: false, detail: "aucun hôte" }),
    run("node", ["--version"]),
    run("python3", ["--version"]),
    run("git", ["--version"]),
  ]);
  return {
    checks: { searxng, fallback, ollama, node, python, git, local_only },
    local_only: report,
    tools: {
      web_search: searxng.ok || fallback.ok,
      fetch_url: true,
      http_request: true,
      run_command: node.ok || python.ok || git.ok,
    },
  };
}

/** Hardware, Ollama state and model recommendations for this machine (same figures as the Machine page). */
export async function machineReport() {
  const hardware = await detectHardware();
  const s = getSettings();
  const numCtx = Number(s.num_ctx) || 16384;
  const found = list<Provider>("providers").find((x) => x.enabled && x.type === "ollama");
  const p = found && (await providerAllowed(found)) ? found : undefined;
  let installed: { name: string; size: number; parameter_size?: string }[] = [];
  let loaded: { name: string; size: number; size_vram: number }[] = [];
  let version: string | undefined;
  let ollamaError: string | undefined;
  if (p) {
    const base = ollamaBase(p);
    const h = ollamaHeaders(p);
    try {
      const [tags, ps, v] = await Promise.all([
        fetch(`${base}/api/tags`, { headers: h, signal: AbortSignal.timeout(5000) }).then((r) => r.json()),
        fetch(`${base}/api/ps`, { headers: h, signal: AbortSignal.timeout(5000) }).then((r) => r.json()),
        fetch(`${base}/api/version`, { headers: h, signal: AbortSignal.timeout(5000) }).then((r) => r.json()).catch(() => ({})),
      ]);
      installed = (tags.models ?? []).map((m: { name: string; size: number; details?: { parameter_size?: string } }) => ({ name: m.name, size: m.size, parameter_size: m.details?.parameter_size }));
      loaded = (ps.models ?? []).map((m: { name: string; size: number; size_vram: number }) => ({ name: m.name, size: m.size, size_vram: m.size_vram }));
      version = v.version;
    } catch (e) {
      ollamaError = e instanceof Error ? e.message : String(e);
    }
  } else ollamaError = "Aucun hôte Ollama configuré";
  const models = assess(hardware, numCtx, installed.map((m) => m.name));
  return {
    hardware,
    numCtx,
    defaults: { chat: s.default_model.replace(/^ollama\//, ""), embedding: s.embedding_model.replace(/^ollama\//, "") },
    ollama: { version, installed, loaded, error: ollamaError },
    models,
    recommendations: recommend(models),
  };
}
