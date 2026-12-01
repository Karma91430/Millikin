// Client mode (--server): every command goes through the HTTP API of a running Millikin, so its runs show
// up live in the web interface. With accounts enabled the API needs a session: `millikin login` opens one
// (same login as the web page) and keeps its token in the user's config folder; MILLIKIN_TOKEN overrides it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChatTurn } from "../../lib/chat";
import type { Conversation, StoredMessage } from "../../lib/conversations";
import type { ModelRef } from "../../lib/gateway";
import type { ProjectInput } from "../../lib/projects";
import type { Profile } from "../../lib/profiles";
import type { TraceEvent } from "../../lib/trace";
import type { Backend, PlanOptions, Row, RunEnd, RunListener, RunSummary } from "./backend";
import { CliError, EXIT } from "./output";

const SESSION_COOKIE = "millikin_session";

// ---------------------------------------------------------------- stored sessions

const configDir = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "millikin");
const credentialsFile = () => path.join(configDir(), "credentials.json");
type Credentials = Record<string, { token: string; email: string; at: number }>;

function readCredentials(): Credentials {
  try {
    return JSON.parse(fs.readFileSync(credentialsFile(), "utf8")) as Credentials;
  } catch {
    return {};
  }
}
function writeCredentials(c: Credentials) {
  fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(credentialsFile(), JSON.stringify(c, null, 2), { mode: 0o600 });
}
export const credentialsPath = credentialsFile;

export function normalizeServer(url: string) {
  const u = new URL(/^https?:\/\//.test(url) ? url : `http://${url}`);
  return u.origin;
}

type RunInfo = { id: string; conversationId: string; targetType: string; targetId: string; title: string; status: string; startedAt: number; endedAt?: number; error?: string; userId?: string };
const toSummary = (r: RunInfo): RunSummary => ({ id: r.id, key: r.conversationId, title: r.title, targetType: r.targetType, targetId: r.targetId, status: r.status, startedAt: r.startedAt, endedAt: r.endedAt, where: "serveur", error: r.error });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class RemoteBackend implements Backend {
  readonly mode = "server" as const;
  readonly where: string;
  private token: string | undefined;

  constructor(readonly server: string) {
    this.server = normalizeServer(server);
    this.where = `serveur ${this.server}`;
    this.token = process.env.MILLIKIN_TOKEN || readCredentials()[this.server]?.token;
  }

  // ---------------------------------------------------------------- HTTP

  private async raw(method: string, url: string, body?: unknown, extra: RequestInit = {}): Promise<Response> {
    const headers: Record<string, string> = { accept: "application/json, text/event-stream" };
    if (this.token) headers.cookie = `${SESSION_COOKIE}=${this.token}`;
    let payload: BodyInit | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    let res: Response;
    try {
      res = await fetch(this.server + url, { method, headers, body: payload, ...extra });
    } catch (e) {
      const cause = (e as { cause?: { code?: string; message?: string } }).cause;
      throw new CliError(`Serveur injoignable : ${this.server} (${cause?.code ?? cause?.message ?? (e instanceof Error ? e.message : String(e))})`, EXIT.unreachable, "Démarre-le avec `millikin serve` ou vérifie --server / MILLIKIN_SERVER.");
    }
    if (res.ok) return res;
    const text = await res.text().catch(() => "");
    let message = text.slice(0, 500) || `HTTP ${res.status}`;
    try {
      message = (JSON.parse(text) as { error?: string }).error ?? message;
    } catch {}
    if (res.status === 401) throw new CliError(message, EXIT.auth, `Connecte-toi : millikin login --server ${this.server}  (ou MILLIKIN_TOKEN)`);
    if (res.status === 403) throw new CliError(message, EXIT.auth);
    if (res.status === 404) throw new CliError(message, EXIT.notFound);
    if (res.status === 409 || /déjà en cours/i.test(message)) throw new CliError(message, EXIT.busy);
    throw new CliError(message, EXIT.error);
  }

  /** A JSON route of the API (also used by the commands whose route has no Backend method: see util.viaApi). */
  async json<T>(method: string, url: string, body?: unknown): Promise<T> {
    const res = await this.raw(method, url, body);
    return (await res.json()) as T;
  }

  /** A text route of the API (report exports). */
  async text(url: string): Promise<string> {
    return (await this.raw("GET", url)).text();
  }

  /** Read a server-sent event stream until it ends. */
  private async sse(res: Response, onEvent: (ev: TraceEvent) => void) {
    if (!res.body) return;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = chunk
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n");
        if (data) onEvent(JSON.parse(data) as TraceEvent);
      }
    }
  }

  // ---------------------------------------------------------------- auth

  async login(email: string, password: string) {
    const res = await fetch(this.server + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) }).catch((e) => {
      throw new CliError(`Serveur injoignable : ${this.server} (${e instanceof Error ? e.message : String(e)})`, EXIT.unreachable);
    });
    const body = (await res.json().catch(() => ({}))) as { error?: string; user?: Record<string, unknown> };
    if (!res.ok) throw new CliError(body.error ?? `HTTP ${res.status}`, EXIT.auth);
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    const token = cookie?.slice(SESSION_COOKIE.length + 1).split(";")[0];
    if (!token) throw new CliError("Le serveur n'a pas renvoyé de session", EXIT.auth);
    writeCredentials({ ...readCredentials(), [this.server]: { token, email, at: Date.now() } });
    this.token = token;
    return body.user ?? {};
  }

  async logout() {
    if (this.token) await this.raw("POST", "/api/auth/logout").catch(() => {});
    const c = readCredentials();
    const had = !!c[this.server];
    delete c[this.server];
    writeCredentials(c);
    this.token = undefined;
    return had;
  }

  async whoami() {
    const res = await fetch(this.server + "/api/auth/me", { headers: this.token ? { cookie: `${SESSION_COOKIE}=${this.token}` } : {} }).catch((e) => {
      throw new CliError(`Serveur injoignable : ${this.server} (${e instanceof Error ? e.message : String(e)})`, EXIT.unreachable);
    });
    const body = (await res.json().catch(() => ({}))) as { setup?: boolean; user?: Record<string, unknown> | null; credits?: unknown };
    if (body.setup) return null;
    if (!body.user) throw new CliError("Connexion requise", EXIT.auth, `millikin login --server ${this.server}`);
    return { ...body.user, credits: body.credits };
  }

  // ---------------------------------------------------------------- data

  list(entity: string) {
    return this.json<Row[]>("GET", `/api/crud/${entity}`);
  }
  save(entity: string, data: Record<string, unknown>) {
    return this.json<Row>("POST", `/api/crud/${entity}`, data);
  }
  async remove(entity: string, id: string) {
    await this.json("DELETE", `/api/crud/${entity}?id=${encodeURIComponent(id)}`);
  }
  createProject(input: ProjectInput) {
    return this.json<Row>("POST", "/api/projects", input);
  }
  async deleteProject(id: string) {
    await this.json("DELETE", `/api/projects?id=${encodeURIComponent(id)}`);
  }
  projectStats(id: string) {
    return this.json<Record<string, unknown>>("GET", `/api/projects/stats?id=${encodeURIComponent(id)}`);
  }
  async decisions(projectId: string) {
    try {
      const r = await this.json<{ content: string }>("GET", `/api/workspace?projectId=${encodeURIComponent(projectId)}&file=${encodeURIComponent("docs/DECISIONS.md")}`);
      return r.content ?? "";
    } catch (e) {
      // No decision log yet: the server cannot read the file.
      if (e instanceof CliError && e.code === EXIT.error) return "";
      throw e;
    }
  }
  profiles() {
    return this.json<{ profiles: Profile[]; categories: string[] }>("GET", "/api/profiles");
  }

  conversations(targetId?: string) {
    return this.json<Conversation[]>("GET", `/api/conversations${targetId ? `?targetId=${encodeURIComponent(targetId)}` : ""}`);
  }
  messages(id: string) {
    return this.json<StoredMessage[]>("GET", `/api/conversations?id=${encodeURIComponent(id)}`);
  }
  async deleteConversation(id: string) {
    await this.json("DELETE", `/api/conversations?id=${encodeURIComponent(id)}`);
  }

  async chat(turn: ChatTurn, onEvent: RunListener) {
    const res = await this.raw("POST", "/api/chat", turn);
    let conversationId = turn.conversationId ?? "";
    let runId = "";
    let messageId = "";
    let error: string | undefined;
    await this.sse(res, (ev) => {
      if (ev.type === "conversation") {
        conversationId = ev.conversationId;
        runId = ev.runId ?? "";
      }
      if (ev.type === "error" && !ev.callId) error = ev.message;
      if (ev.type === "done") messageId = ev.messageId;
      onEvent(ev, { id: runId, title: turn.message.slice(0, 70), key: conversationId });
    });
    return { status: error ? "error" : "done", error, messageId, conversationId, runId };
  }

  async startTask(taskId: string) {
    return toSummary(await this.json<RunInfo>("POST", "/api/tasks/run", { taskId }));
  }
  async startChain(projectId: string, opts: { sprintId?: string; parallel?: number }) {
    return toSummary(await this.json<RunInfo>("POST", "/api/tasks/chain", { projectId, sprintId: opts.sprintId }));
  }
  async startPlan(projectId: string, opts: PlanOptions) {
    return toSummary(await this.json<RunInfo>("POST", "/api/projects/plan", { projectId, ...opts }));
  }
  sprintAction(id: string, action: "start" | "close") {
    return this.json<Record<string, unknown>>("POST", "/api/sprints/action", { id, action });
  }
  async startSprintReview(id: string) {
    return toSummary(await this.json<RunInfo>("POST", "/api/sprints/review", { id }));
  }

  private async stream(run: { id: string; title: string; key: string }, onEvent: RunListener) {
    let error: string | undefined;
    const res = await this.raw("GET", `/api/runs/stream?id=${encodeURIComponent(run.id)}`);
    await this.sse(res, (ev) => {
      if (ev.type === "error" && !ev.callId) error = ev.message;
      if (ev.type === "snapshot" && ev.trace.error) error = ev.trace.error;
      onEvent(ev, run);
    });
    return error;
  }

  async follow(target: RunSummary, onEvent: RunListener): Promise<RunEnd> {
    const meta = { id: target.id, title: target.title, key: target.key };
    if (!target.key.startsWith("chain:")) {
      const error = await this.stream(meta, onEvent);
      const final = (await this.runs().catch(() => [])).find((r) => r.id === target.id);
      return { status: final?.status ?? (error ? "error" : "done"), error: final?.error ?? error };
    }
    // A chain launches one run per task: watch for them and stream each one.
    const seen = new Set<string>();
    const children: Promise<unknown>[] = [];
    let chainDone = false;
    const main = this.stream(meta, onEvent).finally(() => (chainDone = true));
    const poll = (async () => {
      while (!chainDone) {
        for (const r of await this.runs().catch(() => [])) {
          if (seen.has(r.id) || !r.key.startsWith("task:") || r.targetId !== target.targetId || r.startedAt < target.startedAt - 1000) continue;
          seen.add(r.id);
          children.push(this.stream({ id: r.id, title: r.title, key: r.key }, onEvent).catch(() => undefined));
        }
        await sleep(1500);
      }
    })();
    const error = await main;
    await poll;
    await Promise.all(children);
    const final = (await this.runs().catch(() => [])).find((r) => r.id === target.id);
    return { status: final?.status ?? (error ? "error" : "done"), error: final?.error ?? error };
  }

  async runs() {
    return (await this.json<RunInfo[]>("GET", "/api/runs")).map(toSummary);
  }
  async stopRun(id: string) {
    return (await this.json<{ ok: boolean }>("POST", "/api/runs/stop", { id })).ok;
  }

  async modelRefs() {
    return (await this.json<{ models: ModelRef[] }>("GET", "/api/meta")).models;
  }
  testProvider(id: string) {
    return this.json<{ ok: boolean; detail?: string; error?: string }>("POST", "/api/providers/test", { providerId: id });
  }
  testModel(ref: string) {
    return this.json<{ ok: boolean; reply?: string; error?: string; latency_ms: number }>("POST", "/api/gateway/test", { model: ref });
  }
  discover(providerId?: string) {
    return this.json<Record<string, unknown>[]>("POST", "/api/gateway/discover", providerId ? { providerId } : {});
  }
  usage(days: number) {
    return this.json<Record<string, unknown>>("GET", `/api/gateway/usage?days=${days}`);
  }

  settings() {
    return this.json<Record<string, string>>("GET", "/api/settings");
  }
  setSettings(values: Record<string, string>) {
    return this.json<Record<string, string>>("POST", "/api/settings", values);
  }

  librarySkills() {
    return this.json<Record<string, unknown>[]>("GET", "/api/skills/library");
  }
  installSkills(opts: { names?: string[]; update?: string[]; assign?: boolean }) {
    return this.json<Record<string, unknown>>("POST", "/api/skills/library", opts);
  }

  kbDocs(kbId: string) {
    return this.json<Record<string, unknown>[]>("GET", `/api/kb?kbId=${encodeURIComponent(kbId)}`);
  }
  kbAddText(kbId: string, name: string, text: string, tags: string[]) {
    return this.json<Record<string, unknown>[]>("POST", "/api/kb", { kbId, name, text, tags });
  }
  async kbAddFiles(kbId: string, files: string[], tags: string[]) {
    const form = new FormData();
    form.set("kbId", kbId);
    form.set("tags", tags.join(","));
    for (const f of files) form.append("files", new Blob([fs.readFileSync(f)]), path.basename(f));
    return this.json<Record<string, unknown>[]>("POST", "/api/kb", form);
  }
  async kbRemoveDoc(docId: string) {
    await this.json("DELETE", `/api/kb?docId=${encodeURIComponent(docId)}`);
  }
  kbSearch(kbIds: string[], query: string, k: number, tags?: string[]) {
    return this.json<Record<string, unknown>[]>("POST", "/api/kb/search", { kbIds, query, k, tags });
  }
  kbTags(kbIds?: string[]) {
    return this.json<{ tag: string; count: number }[]>("GET", `/api/kb/tags${kbIds?.length ? `?kbIds=${kbIds.map(encodeURIComponent).join(",")}` : ""}`);
  }

  machine() {
    return this.json<Record<string, unknown>>("GET", "/api/machine");
  }
  health() {
    return this.json<Record<string, unknown>>("GET", "/api/tools/health");
  }
  bench() {
    return this.json<Record<string, unknown>>("GET", "/api/bench");
  }

  async close() {}
}
