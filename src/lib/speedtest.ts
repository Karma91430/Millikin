// Speed of a model on its provider: generation and prompt throughput, time to first token, load time and
// memory (Ollama). Ollama reports its own timings; OpenAI-compatible servers (vLLM, LM Studio…) are timed
// from the stream. Result fields match the load test's (genTokensPerSec, promptTokensPerSec, loadMs,
// memoryGB, ttftMs) so that both can share one implementation later.
import { getSettings, list, measuredSpeeds, setSettings, type Provider } from "./db";
import { ollamaBase, ollamaHeaders } from "./gateway";
import { listProviderModels } from "./providers";

export type SpeedTarget = { ref: string; model: string; provider: Pick<Provider, "id" | "slug" | "name" | "type" | "base_url" | "api_key"> };
export type SpeedProviderModels = { provider: SpeedTarget["provider"]; models: string[]; error?: string };

export type SpeedOptions = {
  /** Measured runs (a warm-up run comes first, except with `cold`). */
  runs: number;
  maxTokens: number;
  /** Approximate prompt size in tokens (synthetic text), to measure the prefill. */
  promptTokens: number;
  /** Simultaneous requests per run. */
  concurrency: number;
  /** Unload the model first (Ollama) and keep the first run: its load time is measured. */
  cold: boolean;
  signal?: AbortSignal;
};

export type SpeedSample = {
  genTokensPerSec: number;
  promptTokensPerSec: number | null;
  ttftMs: number;
  loadMs: number | null;
  promptTokens: number;
  completionTokens: number;
  totalMs: number;
};

export type Stat = { median: number; min: number; max: number };
export type SpeedResult = {
  ref: string;
  model: string;
  provider: string;
  providerType: string;
  runs: number;
  concurrency: number;
  maxTokens: number;
  promptTokens: number;
  genTokensPerSec: Stat;
  promptTokensPerSec: Stat | null;
  ttftMs: Stat;
  /** Load time of the first measured run (meaningful with `cold`). */
  loadMs: number | null;
  /** Memory the loaded model takes (Ollama /api/ps). */
  memoryGB: number | null;
  vramGB: number | null;
  /** With concurrency > 1: completion tokens of all requests per second of wall time. */
  aggregateTokensPerSec: number | null;
  /** Where the token counts come from: the server's own timings, its usage report, or a count of stream chunks (estimate). */
  source: "ollama" | "usage" | "chunks";
  samples: SpeedSample[];
};

export type SpeedProgress = { done: number; total: number; label: string };

const MEASURABLE = new Set(["ollama", "openai"]);
const trimSlash = (u: string) => u.replace(/\/+$/, "");

/** Models that can be timed, by enabled provider: Ollama's installed models, and what each OpenAI-compatible server serves. */
export async function listSpeedTargets(providerRef?: string): Promise<SpeedProviderModels[]> {
  const providers = list<Provider>("providers").filter((p) => p.enabled && MEASURABLE.has(p.type) && (!providerRef || p.slug === providerRef || p.id === providerRef || p.name === providerRef));
  return Promise.all(
    providers.map(async (p) => {
      const provider = { id: p.id, slug: p.slug, name: p.name, type: p.type, base_url: p.base_url, api_key: p.api_key };
      try {
        if (p.type === "ollama") {
          const r = await fetch(`${ollamaBase(p)}/api/tags`, { headers: ollamaHeaders(p), signal: AbortSignal.timeout(5000) });
          const j = (await r.json()) as { models?: { name: string; capabilities?: string[] }[] };
          // Embedding models cannot generate.
          const models = (j.models ?? []).filter((m) => !(m.capabilities?.includes("embedding") && !m.capabilities.includes("completion"))).map((m) => m.name);
          return { provider, models: models.sort() };
        }
        return { provider, models: (await listProviderModels(p)).filter((m) => m.kind === "chat").map((m) => m.model) };
      } catch (e) {
        return { provider, models: [], error: e instanceof Error ? e.message : String(e) };
      }
    }),
  );
}

/** A prompt of about `tokens` tokens (≈ 4 characters each) ending with a request for a long answer. */
export function syntheticPrompt(tokens: number) {
  const ask = "Explique en détail, avec des exemples, comment fonctionne une base de données relationnelle.";
  const filler = "Le système enregistre chaque commande avec sa date, son client, ses lignes et son statut de livraison. ";
  const target = Math.max(0, tokens * 4 - ask.length);
  return (filler.repeat(Math.ceil(target / filler.length)).slice(0, target) + "\n\n" + ask).trim();
}

const rate = (n: number, ms: number) => (n > 0 && ms > 0 ? Math.round((n / (ms / 1000)) * 10) / 10 : 0);
export function stat(values: number[]): Stat {
  const v = [...values].sort((a, b) => a - b);
  const mid = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
  return { median: Math.round(mid * 10) / 10, min: v[0], max: v[v.length - 1] };
}

async function ollamaOnce(p: SpeedTarget["provider"], model: string, prompt: string, opts: SpeedOptions): Promise<SpeedSample & { source: "ollama" }> {
  const s = getSettings();
  const started = Date.now();
  const r = await fetch(`${ollamaBase(p as Provider)}/api/generate`, {
    method: "POST",
    headers: ollamaHeaders(p as Provider),
    body: JSON.stringify({ model, prompt, stream: true, think: false, keep_alive: s.keep_alive || "10m", options: { num_predict: opts.maxTokens, temperature: 0, num_ctx: Number(s.num_ctx) || 16384 } }),
    signal: opts.signal,
  });
  if (!r.ok || !r.body) throw new Error(`${p.name} ${r.status} (${model}) : ${(await r.text()).slice(0, 300)}`);
  let ttft = 0;
  let last: Record<string, number> = {};
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const j = JSON.parse(line) as { response?: string; thinking?: string; done?: boolean; error?: string } & Record<string, number>;
      if (j.error) throw new Error(`${p.name} : ${j.error}`);
      // Every chunk before the last one carries a generated token (possibly empty text, e.g. hidden thinking).
      if (!ttft && !j.done) ttft = Date.now() - started;
      if (j.done) last = j;
    }
  }
  const ns = (k: string) => (last[k] ?? 0) / 1e6;
  return {
    genTokensPerSec: rate(last.eval_count ?? 0, ns("eval_duration")),
    promptTokensPerSec: last.prompt_eval_count ? rate(last.prompt_eval_count, ns("prompt_eval_duration")) : null,
    ttftMs: ttft || Date.now() - started,
    loadMs: last.load_duration ? Math.round(ns("load_duration")) : null,
    promptTokens: last.prompt_eval_count ?? 0,
    completionTokens: last.eval_count ?? 0,
    totalMs: Date.now() - started,
    source: "ollama",
  };
}

async function openaiOnce(p: SpeedTarget["provider"], model: string, prompt: string, opts: SpeedOptions): Promise<SpeedSample & { source: "usage" | "chunks" }> {
  const started = Date.now();
  const r = await fetch(`${trimSlash(p.base_url)}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(p.api_key ? { authorization: `Bearer ${p.api_key}` } : {}) },
    body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], stream: true, stream_options: { include_usage: true }, max_tokens: opts.maxTokens, temperature: 0 }),
    signal: opts.signal,
  });
  if (!r.ok || !r.body) throw new Error(`${p.name} ${r.status} (${model}) : ${(await r.text()).slice(0, 300)}`);
  let first = 0;
  let lastAt = 0;
  let chunks = 0;
  let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      const j = JSON.parse(data) as { error?: unknown; usage?: typeof usage; choices?: { delta?: { content?: string; reasoning_content?: string; reasoning?: string } }[] };
      if (j.error) throw new Error(`${p.name} : ${JSON.stringify(j.error).slice(0, 300)}`);
      if (j.usage) usage = j.usage;
      const d = j.choices?.[0]?.delta;
      if (d && (d.content || d.reasoning_content || d.reasoning)) {
        if (!first) first = Date.now();
        lastAt = Date.now();
        chunks++;
      }
    }
  }
  const end = lastAt || Date.now();
  const completion = usage?.completion_tokens ?? chunks;
  const ttft = (first || end) - started;
  return {
    // The first token arrives at TTFT: throughput counts the tokens after it, over the time after it.
    genTokensPerSec: rate(Math.max(0, completion - 1), end - (first || end)),
    // Prefill estimate: prompt tokens over the time to the first token (includes the network and queueing).
    promptTokensPerSec: usage?.prompt_tokens ? rate(usage.prompt_tokens, ttft) : null,
    ttftMs: ttft,
    loadMs: null,
    promptTokens: usage?.prompt_tokens ?? 0,
    completionTokens: completion,
    totalMs: Date.now() - started,
    source: usage?.completion_tokens !== undefined ? "usage" : "chunks",
  };
}

async function ollamaMemory(p: SpeedTarget["provider"], model: string) {
  try {
    const r = await fetch(`${ollamaBase(p as Provider)}/api/ps`, { headers: ollamaHeaders(p as Provider), signal: AbortSignal.timeout(3000) });
    const m = ((await r.json()) as { models?: { name: string; size: number; size_vram: number }[] }).models?.find((x) => x.name === model);
    return m ? { memoryGB: Math.round((m.size / 1e9) * 10) / 10, vramGB: Math.round((m.size_vram / 1e9) * 10) / 10 } : null;
  } catch {
    return null;
  }
}

/** Time a model: an optional warm-up, then `runs` runs of `concurrency` simultaneous requests. */
export async function measureSpeed(target: SpeedTarget, opts: SpeedOptions, onProgress: (p: SpeedProgress) => void = () => {}): Promise<SpeedResult> {
  const { provider: p, model } = target;
  if (!MEASURABLE.has(p.type)) throw new Error(`La mesure ne gère que les fournisseurs Ollama et compatibles OpenAI (pas ${p.type})`);
  const once = (prompt: string) => (p.type === "ollama" ? ollamaOnce(p, model, prompt, opts) : openaiOnce(p, model, prompt, opts));
  const prompt = syntheticPrompt(opts.promptTokens);
  const concurrency = Math.max(1, Math.floor(opts.concurrency));
  const runs = Math.max(1, Math.floor(opts.runs));
  const total = runs + (opts.cold ? 0 : 1);
  let done = 0;

  if (opts.cold && p.type === "ollama") {
    onProgress({ done, total, label: "déchargement du modèle" });
    await fetch(`${ollamaBase(p as Provider)}/api/generate`, { method: "POST", headers: ollamaHeaders(p as Provider), body: JSON.stringify({ model, keep_alive: 0 }), signal: opts.signal }).catch(() => {});
  }
  if (!opts.cold) {
    onProgress({ done, total, label: "chauffe" });
    await once(prompt);
    onProgress({ done: ++done, total, label: "chauffe" });
  }
  const samples: (SpeedSample & { source: SpeedResult["source"] })[] = [];
  const aggregates: number[] = [];
  for (let i = 0; i < runs; i++) {
    onProgress({ done, total, label: `mesure ${i + 1}/${runs}` });
    const t = Date.now();
    const batch = await Promise.all(Array.from({ length: concurrency }, () => once(prompt)));
    aggregates.push(rate(batch.reduce((n, s) => n + s.completionTokens, 0), Date.now() - t));
    samples.push(...batch);
    onProgress({ done: ++done, total, label: `mesure ${i + 1}/${runs}` });
  }
  const mem = p.type === "ollama" ? await ollamaMemory(p, model) : null;
  const prompts = samples.map((s) => s.promptTokensPerSec).filter((x): x is number => x !== null);
  const source = samples.some((s) => s.source === "chunks") ? "chunks" : samples[0].source;
  return {
    ref: target.ref,
    model,
    provider: p.slug,
    providerType: p.type,
    runs,
    concurrency,
    maxTokens: opts.maxTokens,
    promptTokens: Math.round(samples.reduce((n, s) => n + s.promptTokens, 0) / samples.length),
    genTokensPerSec: stat(samples.map((s) => s.genTokensPerSec)),
    promptTokensPerSec: prompts.length ? stat(prompts) : null,
    ttftMs: stat(samples.map((s) => s.ttftMs)),
    loadMs: samples[0].loadMs,
    memoryGB: mem?.memoryGB ?? null,
    vramGB: mem?.vramGB ?? null,
    aggregateTokensPerSec: concurrency > 1 ? stat(aggregates).median : null,
    source,
    samples: samples.map(({ source: _s, ...rest }) => (void _s, rest)),
  };
}

/** Keep the measured generation speed (tokens/s) of a model, read back by measuredSpeeds(). */
export function saveSpeed(model: string, tokensPerSec: number) {
  // Same key as the Machine page's speed test: the model name without ":latest".
  setSettings({ model_speeds: JSON.stringify({ ...measuredSpeeds(), [model.replace(/:latest$/, "")]: tokensPerSec }) });
}
