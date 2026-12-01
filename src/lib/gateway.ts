// Model gateway. Ollama (the default, local) is reached through its native API, which lets us set
// num_ctx and toggle thinking; other providers (OpenAI-compatible, Anthropic, Claude Code, Codex) go
// through the adapters in providers.ts with the same contract: streamed text, tool calls, usage.
import { AsyncLocalStorage } from "node:async_hooks";
import { db, getSettings, list, logUsage, newId, type ModelRow, type Provider } from "./db";
import { withProviderSlot } from "./concurrency";
import { assertLocalProvider, providerAllowed } from "./localOnly";
import { anthropicChat, cliAvailable, cliChat, listProviderModels, openaiChat, openaiEmbed, PROVIDER_PRESETS } from "./providers";
import { CALL_OPEN, extractTextToolCalls } from "./toolcalls";

export { PROVIDER_PRESETS };

export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string };
export type ToolDef = { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } };
export type Usage = { prompt_tokens: number; completion_tokens: number };


export type Resolved = { provider: Provider; model: string; row?: ModelRow; ref: string };

/** Resolve "host-slug/model-name" (model names may themselves contain "/", e.g. hf.co/...). */
export function resolveModel(ref?: string | null, kind: "chat" | "embedding" = "chat"): Resolved {
  const s = getSettings();
  const r = (ref && ref.trim()) || (kind === "chat" ? s.default_model : s.embedding_model);
  const providers = list<Provider>("providers");
  const slash = r.indexOf("/");
  let provider = slash > 0 ? providers.find((p) => p.slug === r.slice(0, slash)) : undefined;
  let model = provider ? r.slice(slash + 1) : r;
  if (!provider) {
    const row = db().prepare("SELECT * FROM models WHERE model = ? OR label = ? LIMIT 1").get(r, r) as ModelRow | undefined;
    provider = row ? providers.find((p) => p.id === row.provider_id) : providers.find((p) => p.enabled);
    model = row ? row.model : r;
  }
  if (!provider) throw new Error(`Aucun fournisseur configuré pour le modèle « ${r} »`);
  if (!provider.enabled) throw new Error(`L'hôte « ${provider.name} » est désactivé`);
  const row = db().prepare("SELECT * FROM models WHERE provider_id = ? AND model = ?").get(provider.id, model) as ModelRow | undefined;
  return {
    provider,
    model,
    row: row ? { ...row, supports_tools: !!row.supports_tools, enabled: !!row.enabled } : undefined,
    ref: `${provider.slug}/${model}`,
  };
}

/** Native Ollama root (tolerates a pasted ".../v1"). */
export const ollamaBase = (p: Provider) => p.base_url.replace(/\/+$/, "").replace(/\/v1$/, "");
export function ollamaHeaders(p: Provider): Record<string, string> {
  const h: Record<string, string> = { "content-type": "application/json" };
  if (p.api_key) h.authorization = `Bearer ${p.api_key}`;
  return h;
}

// ---------- capabilities (cached per host+model) ----------
const g = globalThis as unknown as { __millikinCaps?: Map<string, string[]> };
const capsCache = (g.__millikinCaps ??= new Map());

export async function capabilities(p: Provider, model: string): Promise<string[]> {
  if (p.type !== "ollama") return ["completion", "tools"];
  const key = `${p.id}:${model}`;
  const hit = capsCache.get(key);
  if (hit) return hit;
  try {
    const r = await fetch(`${ollamaBase(p)}/api/show`, { method: "POST", headers: ollamaHeaders(p), body: JSON.stringify({ model }) });
    const caps = r.ok ? (((await r.json()) as { capabilities?: string[] }).capabilities ?? []) : [];
    capsCache.set(key, caps);
    return caps;
  } catch {
    return [];
  }
}

/** Read an NDJSON stream line by line. */
async function readNDJSON(body: ReadableStream<Uint8Array>, onLine: (j: Record<string, unknown>) => void) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) onLine(JSON.parse(line));
    }
  }
  if (buf.trim()) onLine(JSON.parse(buf));
}

/** OpenAI-shaped history → Ollama native messages (object arguments, tool_name on tool results). */
function toNative(messages: ChatMessage[]) {
  const names = new Map<string, string>();
  return messages.map((m) => {
    if (m.role === "assistant") {
      for (const tc of m.tool_calls ?? []) names.set(tc.id, tc.function.name);
      return {
        role: "assistant",
        content: m.content ?? "",
        ...(m.tool_calls?.length
          ? {
              tool_calls: m.tool_calls.map((tc) => {
                let args: unknown = {};
                try {
                  args = JSON.parse(tc.function.arguments || "{}");
                } catch {}
                return { function: { name: tc.function.name, arguments: args } };
              }),
            }
          : {}),
      };
    }
    if (m.role === "tool") return { role: "tool", content: m.content, tool_name: names.get(m.tool_call_id) ?? "" };
    return m;
  });
}

export type StreamResult = { content: string; reasoning: string; toolCalls: ToolCall[]; usage: Usage };

// Tool calls written as text (CLIs, small models): parsing shared with the CLI adapter and the orchestrator.
export { extractTextToolCalls };
export type Think = "" | "on" | "off";

/** Streaming chat with tool calls, thinking split and usage logging. */
/**
 * The engine refuses because a subscription, session or rate limit is reached (any provider). Retrying
 * right away is useless: the work has to wait, and it is not a failure of the task.
 */
export const isQuotaError = (message: string) =>
  /session limit|usage limit|rate.?limit|quota|too many requests|\b429\b|credit balance|limit reached|insufficient_quota|resets? (?:at )?\d/i.test(message);

// Model forced for some agents during a test bench run, without touching the agents themselves.
type ModelOverride = { byAgent: Record<string, string>; fallback?: string };
const g3 = globalThis as unknown as { __millikinModelOverride?: AsyncLocalStorage<ModelOverride> };
const overrides = () => (g3.__millikinModelOverride ??= new AsyncLocalStorage());
/** Inside an outer override (a bench run), the inner one adds to it. */
export const withModelOverride = <T>(o: ModelOverride, fn: () => Promise<T>) => {
  const parent = overrides().getStore();
  return overrides().run(parent ? { byAgent: { ...parent.byAgent, ...o.byAgent }, fallback: o.fallback ?? parent.fallback } : o, fn);
};
/** The model an agent really uses: its own, unless a bench run forces another one. */
export function effectiveModel(agentId: string | null | undefined, ref: string | null | undefined) {
  const o = overrides().getStore();
  if (!o) return ref;
  return (agentId && o.byAgent[agentId]) || (!agentId && o.fallback) || ref;
}

type ChatOpts = Parameters<typeof chatOnce>[0];

/** A model call holds a slot of its provider (parallel mode limit) while it runs; the wait is not in its latency. */
export async function chatStream(opts: ChatOpts): Promise<StreamResult> {
  const res = resolveModel(effectiveModel(opts.agentId, opts.ref));
  return withProviderSlot(res.provider, res.model, opts.signal, () => chatOnce(opts));
}

async function chatOnce(opts: {
  ref?: string | null;
  messages: ChatMessage[];
  tools?: ToolDef[];
  temperature?: number;
  think?: Think;
  signal?: AbortSignal;
  agentId?: string | null;
  /** Attributes usage to a project (per-project stats). */
  projectId?: string | null;
  source?: string;
  json?: boolean;
  /** JSON schema the answer must follow (Ollama structured outputs); implies JSON. */
  schema?: Record<string, unknown>;
  onText?: (t: string) => void;
  onReasoning?: (t: string) => void;
}): Promise<StreamResult> {
  const res = resolveModel(effectiveModel(opts.agentId, opts.ref));
  await assertLocalProvider(res.provider);
  const s = getSettings();
  if (res.provider.type !== "ollama") return otherChat(res, opts);
  const caps = await capabilities(res.provider, res.model);
  const started = Date.now();

  const options: Record<string, unknown> = { num_ctx: Number(s.num_ctx) || 16384 };
  if (opts.temperature !== undefined) options.temperature = opts.temperature;
  const body: Record<string, unknown> = {
    model: res.model,
    messages: toNative(opts.messages),
    stream: true,
    options,
    keep_alive: s.keep_alive || "10m",
  };
  if (opts.tools?.length && (caps.length ? caps.includes("tools") : res.row?.supports_tools !== false)) body.tools = opts.tools;
  if (opts.schema) body.format = opts.schema;
  else if (opts.json) body.format = "json";
  // Only send `think` to models that support it; Ollama rejects it otherwise.
  if (caps.includes("thinking")) {
    const mode = opts.think || (s.think === "on" ? "on" : "off");
    body.think = mode === "on";
  }

  let content = "";
  let reasoning = "";
  const usage: Usage = { prompt_tokens: 0, completion_tokens: 0 };
  const toolCalls: ToolCall[] = [];

  // Some models still inline <think>…</think>; split it out, holding back partial tags.
  let inThink = false;
  let pending = "";
  const emit = (t: string) => {
    if (!t) return;
    if (inThink) {
      reasoning += t;
      opts.onReasoning?.(t);
    } else {
      content += t;
      opts.onText?.(t);
    }
  };
  const partialTail = (str: string, tag: string) => {
    for (let k = Math.min(tag.length - 1, str.length); k > 0; k--) if (str.endsWith(tag.slice(0, k))) return k;
    return 0;
  };
  const pushText = (t: string) => {
    pending += t;
    for (;;) {
      const tag = inThink ? "</think>" : "<think>";
      const at = pending.indexOf(tag);
      if (at < 0) {
        const hold = partialTail(pending, tag);
        emit(pending.slice(0, pending.length - hold));
        pending = pending.slice(pending.length - hold);
        return;
      }
      emit(pending.slice(0, at));
      pending = pending.slice(at + tag.length);
      inThink = !inThink;
    }
  };

  // Runaway thinking guard: past the cap, abort and answer directly without thinking.
  const maxReasoning = Number(s.max_reasoning) || 12000;
  const local = new AbortController();
  const onOuterAbort = () => local.abort();
  opts.signal?.addEventListener("abort", onOuterAbort);
  let overthinking = false;

  try {
    const r = await fetch(`${ollamaBase(res.provider)}/api/chat`, {
      method: "POST",
      headers: ollamaHeaders(res.provider),
      body: JSON.stringify(body),
      signal: local.signal,
    });
    if (!r.ok || !r.body) throw new Error(`Ollama ${r.status} (${res.model}) : ${(await r.text()).slice(0, 400)}`);
    await readNDJSON(r.body, (ev) => {
      if (ev.error) throw new Error(`Ollama : ${ev.error}`);
      const msg = ev.message as { content?: string; thinking?: string; tool_calls?: { function: { name: string; arguments: unknown } }[] } | undefined;
      if (msg?.thinking) {
        reasoning += msg.thinking;
        opts.onReasoning?.(msg.thinking);
        if (body.think && reasoning.length > maxReasoning && !content) {
          overthinking = true;
          local.abort();
        }
      }
      if (msg?.content) pushText(msg.content);
      for (const tc of msg?.tool_calls ?? []) {
        const args = tc.function.arguments;
        toolCalls.push({
          id: `call_${newId()}`,
          type: "function",
          function: { name: tc.function.name, arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) },
        });
      }
      if (ev.done) {
        usage.prompt_tokens = Number(ev.prompt_eval_count ?? 0);
        usage.completion_tokens = Number(ev.eval_count ?? 0);
      }
    });
    emit(pending);
    logUsage({ provider: res.provider.slug, model: res.model, agent_id: opts.agentId, project_id: opts.projectId, source: opts.source ?? "agent", ...usage, latency_ms: Date.now() - started, status: "ok" });
    opts.signal?.removeEventListener("abort", onOuterAbort);
    if (!toolCalls.length && opts.tools?.length && CALL_OPEN.test(content)) {
      const { calls, rest } = extractTextToolCalls(content, opts.tools.map((t) => t.function.name));
      if (calls.length) return { content: rest, reasoning, toolCalls: calls, usage };
    }
    return { content, reasoning, toolCalls, usage };
  } catch (e) {
    if (overthinking && !opts.signal?.aborted) {
      logUsage({ provider: res.provider.slug, model: res.model, agent_id: opts.agentId, project_id: opts.projectId, source: opts.source ?? "agent", latency_ms: Date.now() - started, status: "error", error: "réflexion trop longue, relance sans réflexion" });
      opts.onReasoning?.("\n\n[Réflexion trop longue : réponse directe sans réflexion]\n");
      return chatOnce({ ...opts, think: "off" });
    }
    const msg = e instanceof Error ? e.message : String(e);
    if (!opts.signal?.aborted)
      logUsage({ provider: res.provider.slug, model: res.model, agent_id: opts.agentId, project_id: opts.projectId, source: opts.source ?? "agent", latency_ms: Date.now() - started, status: "error", error: msg });
    throw e;
  }
}

/** Non-Ollama providers: same contract (streamed text, tool calls, usage), plus the text tool-call fallback. */
async function otherChat(res: Resolved, opts: ChatOpts): Promise<StreamResult> {
  const started = Date.now();
  const o = { model: res.model, messages: opts.messages, tools: opts.tools, temperature: opts.temperature, schema: opts.schema, json: opts.json, signal: opts.signal, onText: opts.onText };
  const log = (extra: Record<string, unknown>) =>
    logUsage({ provider: res.provider.slug, model: res.model, agent_id: opts.agentId, project_id: opts.projectId, source: opts.source ?? "agent", latency_ms: Date.now() - started, ...extra } as Parameters<typeof logUsage>[0]);
  try {
    const type = res.provider.type;
    const r = type === "openai" ? await openaiChat(res.provider, o) : type === "anthropic" ? await anthropicChat(res.provider, o) : await cliChat(res.provider, o);
    log({ ...r.usage, status: "ok" });
    if (!r.toolCalls.length && opts.tools?.length && CALL_OPEN.test(r.content)) {
      const { calls, rest } = extractTextToolCalls(r.content, opts.tools.map((t) => t.function.name));
      if (calls.length) return { ...r, content: rest, toolCalls: calls };
    }
    return r;
  } catch (e) {
    if (!opts.signal?.aborted) log({ status: "error", error: e instanceof Error ? e.message : String(e) });
    throw e;
  }
}

/** Non-streaming helper for JSON generation (thinking off: faster, and cleaner JSON). */
export async function complete(opts: { ref?: string | null; messages: ChatMessage[]; json?: boolean; schema?: Record<string, unknown>; source?: string; temperature?: number }) {
  const r = await chatStream({ ...opts, think: "off", source: opts.source ?? "generator" });
  return r.content;
}

export async function embed(texts: string[], ref?: string | null): Promise<number[][]> {
  const res = resolveModel(ref, "embedding");
  await assertLocalProvider(res.provider);
  const out: number[][] = [];
  const started = Date.now();
  let tokens = 0;
  if (res.provider.type !== "ollama") {
    if (res.provider.type !== "openai") throw new Error(`${res.provider.name} ne fournit pas d'embeddings : choisis un modèle d'embedding Ollama ou compatible OpenAI dans Réglages.`);
    try {
      for (let i = 0; i < texts.length; i += 64) {
        const r = await openaiEmbed(res.provider, res.model, texts.slice(i, i + 64));
        tokens += r.tokens;
        out.push(...r.vectors);
      }
      logUsage({ provider: res.provider.slug, model: res.model, source: "embedding", prompt_tokens: tokens, latency_ms: Date.now() - started, status: "ok" });
      return out;
    } catch (e) {
      logUsage({ provider: res.provider.slug, model: res.model, source: "embedding", latency_ms: Date.now() - started, status: "error", error: String(e) });
      throw e;
    }
  }
  try {
    for (let i = 0; i < texts.length; i += 32) {
      const r = await fetch(`${ollamaBase(res.provider)}/api/embed`, {
        method: "POST",
        headers: ollamaHeaders(res.provider),
        body: JSON.stringify({ model: res.model, input: texts.slice(i, i + 32), keep_alive: "10m" }),
      });
      if (!r.ok) {
        const body = (await r.text()).slice(0, 300);
        if (r.status === 404 && /not found/i.test(body)) throw new Error(`Le modèle d'embedding « ${res.model} » n'est pas installé sur Ollama : installe-le (onglet Modèles) ou choisis-en un autre dans Réglages.`);
        throw new Error(`Embeddings ${r.status} (${res.model}) : ${body}`);
      }
      const j = (await r.json()) as { embeddings: number[][]; prompt_eval_count?: number };
      tokens += j.prompt_eval_count ?? 0;
      out.push(...j.embeddings);
    }
    logUsage({ provider: res.provider.slug, model: res.model, source: "embedding", prompt_tokens: tokens, latency_ms: Date.now() - started, status: "ok" });
    return out;
  } catch (e) {
    logUsage({ provider: res.provider.slug, model: res.model, source: "embedding", latency_ms: Date.now() - started, status: "error", error: String(e) });
    throw e;
  }
}

/** Sync the catalog with the models installed on an Ollama host. */
export async function discoverModels(p: Provider): Promise<{ added: number; total: number }> {
  await assertLocalProvider(p);
  if (p.type !== "ollama") {
    const found = await listProviderModels(p);
    const ins = db().prepare("INSERT INTO models (id, provider_id, model, label, kind, supports_tools, enabled) VALUES (?,?,?,?,?,1,1) ON CONFLICT(provider_id, model) DO UPDATE SET kind = excluded.kind");
    let added = 0;
    for (const m of found) {
      const before = db().prepare("SELECT 1 FROM models WHERE provider_id = ? AND model = ?").get(p.id, m.model);
      ins.run(newId(), p.id, m.model, "", m.kind);
      if (!before) added++;
    }
    return { added, total: found.length };
  }
  const r = await fetch(`${ollamaBase(p)}/api/tags`, { headers: ollamaHeaders(p) });
  if (!r.ok) throw new Error(`${p.name} ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const ids = (((await r.json()) as { models?: { name: string }[] }).models ?? []).map((m) => m.name);
  const ins = db().prepare(
    "INSERT INTO models (id, provider_id, model, label, kind, supports_tools, enabled) VALUES (?,?,?,?,?,?,1) ON CONFLICT(provider_id, model) DO UPDATE SET kind = excluded.kind, supports_tools = excluded.supports_tools",
  );
  let added = 0;
  for (const id of ids) {
    capsCache.delete(`${p.id}:${id}`);
    const caps = await capabilities(p, id);
    const kind = caps.includes("embedding") && !caps.includes("completion") ? "embedding" : /embed|bge/i.test(id) && !caps.length ? "embedding" : "chat";
    const before = db().prepare("SELECT 1 FROM models WHERE provider_id = ? AND model = ?").get(p.id, id);
    ins.run(newId(), p.id, id, "", kind, caps.includes("tools") ? 1 : 0);
    if (!before) added++;
  }
  // Drop catalog rows for models that were removed from the host.
  const rows = db().prepare("SELECT id, model FROM models WHERE provider_id = ?").all(p.id) as { id: string; model: string }[];
  for (const row of rows) if (!ids.includes(row.model)) db().prepare("DELETE FROM models WHERE id = ?").run(row.id);
  return { added, total: ids.length };
}

/** Check a provider: the CLI is installed, or the API answers (and sync its model list). */
export async function testProvider(p: Provider): Promise<{ ok: true; detail: string } | { ok: false; error: string }> {
  try {
    if (p.type === "claude-code" || p.type === "codex") {
      const version = await cliAvailable(p.base_url || (p.type === "codex" ? "codex" : "claude"));
      if (!version) throw new Error(`La commande « ${p.base_url} » est introuvable : installe la CLI ${p.name} puis connecte-toi.`);
      const r = await discoverModels(p);
      return { ok: true, detail: `${version} · ${r.total} modèles` };
    }
    const r = await discoverModels(p);
    return { ok: true, detail: `${r.total} modèles disponibles` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Send a one-word prompt to a model ("slug/model") and time the answer. */
export async function testModel(model: string) {
  const t = Date.now();
  try {
    const r = await chatStream({ ref: model, source: "test", messages: [{ role: "user", content: "Réponds seulement : OK" }] });
    return { ok: true as const, reply: r.content.trim().slice(0, 200), latency_ms: Date.now() - t, usage: r.usage };
  } catch (e) {
    return { ok: false as const, error: e instanceof Error ? e.message : String(e), latency_ms: Date.now() - t };
  }
}

export type ModelRef = { ref: string; label: string; provider: string; kind: string; supports_tools: boolean };

/** Enabled models as "slug/model" refs, after syncing the catalog with Ollama (models pulled or removed from its CLI, first launch…). */
export async function modelRefs(): Promise<ModelRef[]> {
  const providers = list<Provider>("providers");
  const catalog = list<ModelRow>("models");
  for (const p of providers.filter((x) => x.enabled && x.type === "ollama")) {
    if (!(await providerAllowed(p))) continue;
    const installed = await fetch(`${ollamaBase(p)}/api/tags`, { headers: ollamaHeaders(p), signal: AbortSignal.timeout(2000) })
      .then((r) => r.json() as Promise<{ models?: { name: string }[] }>)
      .then((j) => (j.models ?? []).map((m) => m.name).sort())
      .catch(() => null);
    if (!installed) continue;
    const known = catalog.filter((m) => m.provider_id === p.id).map((m) => m.model).sort();
    if (installed.join("|") !== known.join("|")) await discoverModels(p).catch(() => {});
  }
  return list<ModelRow>("models")
    .filter((m) => m.enabled)
    .flatMap((m) => {
      const p = providers.find((x) => x.id === m.provider_id);
      return p ? [{ ref: `${p.slug}/${m.model}`, label: m.label || m.model, provider: p.name, kind: m.kind, supports_tools: m.supports_tools }] : [];
    });
}
