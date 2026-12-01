// Extended model catalogue: metadata of open-weight models read from public sources (Hugging Face Hub API,
// Ollama library pages, vLLM's list of supported architectures), merged into one entry per model with all
// its sources. Metadata only: no weights are ever downloaded. Node only (fetch, fs), no Next, so the web
// route, the CLI and scripts/sync-model-catalog.mjs share it. Tier and roles are not decided here: the
// library estimates them on load (modelLibrary.ts), so the heuristics stay in one place.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { CatalogSnapshot, Cap, HfFormat, HfSource, OllamaSource, SyncedModel } from "./modelLibrary";

const UA = "Millikin-model-catalog-sync/1.0 (open-source; metadata only)";
/** Part of the cache key: bump it when a parser changes, so cached pages are parsed again. */
const CACHE_VERSION = 4;
const HF = "https://huggingface.co";
const OLLAMA = "https://ollama.com";
/** vLLM release whose supported architectures are checked (the one pinned by scripts/hf-models). */
export const VLLM_REF = "v0.34.0";

// ---------------------------------------------------------------- sources to query

/** Open-weight publishers on Hugging Face, queried one by one (text and image-text models). */
export const HF_PUBLISHERS = [
  "Qwen", "meta-llama", "mistralai", "google", "microsoft", "deepseek-ai", "openai", "nvidia", "zai-org", "THUDM",
  "moonshotai", "ibm-granite", "allenai", "HuggingFaceTB", "tiiuae", "LiquidAI", "internlm", "baidu", "tencent",
  "stepfun-ai", "CohereLabs", "MiniMaxAI", "XiaomiMiMo", "ByteDance-Seed", "upstage", "LGAI-EXAONE", "NousResearch",
  "arcee-ai", "ServiceNow-AI", "inclusionAI", "meituan-longcat", "PrimeIntellect", "openbmb", "swiss-ai", "Skywork",
  "rednote-hilab", "apple", "amd", "Salesforce", "bigcode", "01-ai", "OpenGVLab", "ai21labs", "deepcogito",
  "sarvamai", "utter-project", "kakaocorp", "naver-hyperclovax", "Motif-Technologies", "thinkingmachines",
];
/** Publishers with many models: two pages of each list instead of one. */
const HF_BIG = new Set(["Qwen", "nvidia", "google", "meta-llama", "mistralai", "microsoft", "deepseek-ai", "unsloth"]);
/** Embedding publishers (RAG): feature-extraction and sentence-similarity lists. */
export const HF_EMBEDDING_PUBLISHERS = [
  "Qwen", "BAAI", "intfloat", "nomic-ai", "sentence-transformers", "mixedbread-ai", "Alibaba-NLP", "jinaai",
  "Snowflake", "google", "ibm-granite", "nvidia", "microsoft", "Linq-AI-Research", "infly", "codefuse-ai",
];
/** Quantisers: their repos only join the model they quantise when it is in the catalogue (never alone). */
export const HF_QUANTIZERS = ["unsloth", "RedHatAI", "ggml-org", "bartowski", "lmstudio-community"];
const OFFICIAL = new Set([...HF_PUBLISHERS, ...HF_EMBEDDING_PUBLISHERS]);
const TEXT_PIPES = ["text-generation", "image-text-to-text", "any-to-any"];
const EMBED_PIPES = ["feature-extraction", "sentence-similarity"];

/**
 * Ollama tags (or aliases) whose Hugging Face repo has another name than the automatic match finds (see linkKey).
 * A link is only kept when the repo was actually returned by the Hub during the sync.
 */
export const OLLAMA_HF_LINKS: Record<string, string> = {
  "mistral-small3.2:24b": "mistralai/Mistral-Small-3.2-24B-Instruct-2506",
  "phi4:14b": "microsoft/phi-4",
  "phi4-mini:3.8b": "microsoft/Phi-4-mini-instruct",
  "deepseek-r1:8b": "deepseek-ai/DeepSeek-R1-0528-Qwen3-8B",
  "deepseek-r1:14b": "deepseek-ai/DeepSeek-R1-Distill-Qwen-14B",
  "deepseek-r1:32b": "deepseek-ai/DeepSeek-R1-Distill-Qwen-32B",
  "deepseek-r1:70b": "deepseek-ai/DeepSeek-R1-Distill-Llama-70B",
  "nomic-embed-text": "nomic-ai/nomic-embed-text-v1.5",
  "bge-m3": "BAAI/bge-m3",
  "granite4:micro-h": "ibm-granite/granite-4.0-h-micro",
  "qwen2.5-coder:7b": "Qwen/Qwen2.5-Coder-7B-Instruct",
  "qwen2.5-coder:14b": "Qwen/Qwen2.5-Coder-14B-Instruct",
  "qwen2.5-coder:32b": "Qwen/Qwen2.5-Coder-32B-Instruct",
  "qwen3-coder:30b": "Qwen/Qwen3-Coder-30B-A3B-Instruct",
  "qwen3-vl:8b": "Qwen/Qwen3-VL-8B-Instruct",
  "qwen2.5vl:7b": "Qwen/Qwen2.5-VL-7B-Instruct",
  "devstral-small-2:24b": "mistralai/Devstral-Small-2-24B-Instruct-2512",
};

/** Ollama family prefix -> Hugging Face organisation of the publisher (for models the Hub match misses). */
const OLLAMA_PUBLISHER: [RegExp, string][] = [
  [/^(qwen|qwq|codeqwen)/, "Qwen"],
  [/^(llama|codellama|llama-guard)/, "meta-llama"],
  [/^(gemma|codegemma|embeddinggemma|medgemma|paligemma|shieldgemma|functiongemma|translategemma)/, "google"],
  [/^(mistral|mixtral|ministral|magistral|devstral|codestral|mathstral)/, "mistralai"],
  [/^(phi|orca)/, "microsoft"],
  [/^deepseek/, "deepseek-ai"],
  [/^granite/, "ibm-granite"],
  [/^gpt-oss/, "openai"],
  [/^nemotron/, "nvidia"],
  [/^(glm|codegeex|chatglm)/, "zai-org"],
  [/^kimi/, "moonshotai"],
  [/^olmo/, "allenai"],
  [/^smollm/, "HuggingFaceTB"],
  [/^falcon/, "tiiuae"],
  [/^lfm/, "LiquidAI"],
  [/^internlm/, "internlm"],
  [/^(command-|aya)/, "CohereLabs"],
  [/^exaone/, "LGAI-EXAONE"],
  [/^minimax/, "MiniMaxAI"],
  [/^(hermes|nous-hermes)/, "NousResearch"],
  [/^nomic/, "nomic-ai"],
  [/^bge/, "BAAI"],
  [/^mxbai/, "mixedbread-ai"],
  [/^snowflake/, "Snowflake"],
  [/^(all-minilm|paraphrase-multilingual)/, "sentence-transformers"],
  [/^starcoder/, "bigcode"],
  [/^ernie/, "baidu"],
  [/^hunyuan/, "tencent"],
  [/^step/, "stepfun-ai"],
  [/^cogito/, "deepcogito"],
  [/^mimo/, "XiaomiMiMo"],
  [/^seed/, "ByteDance-Seed"],
  [/^yi\b|^yi[-:]/, "01-ai"],
  [/^solar/, "upstage"],
  [/^tinyllama/, "TinyLlama"],
  [/^dolphin/, "cognitivecomputations"],
  [/^openthinker/, "open-thoughts"],
];

// ---------------------------------------------------------------- Hugging Face

/** One repo as the Hub listing returns it with the expand[] fields below (only what is read). */
type HfRaw = {
  id: string;
  author?: string;
  private?: boolean;
  disabled?: boolean;
  gated?: boolean | string;
  downloads?: number;
  likes?: number;
  tags?: string[];
  pipeline_tag?: string;
  library_name?: string;
  createdAt?: string;
  cardData?: { license?: string | string[]; license_name?: string };
  safetensors?: { parameters?: Record<string, number>; total?: number };
  gguf?: { total?: number; context_length?: number; chat_template?: string };
  config?: { architectures?: string[]; quantization_config?: { quant_method?: string }; tokenizer_config?: { chat_template?: unknown }; chat_template_jinja?: unknown };
  baseModels?: { relation?: string; models?: { id: string }[] };
};
const HF_EXPAND = ["safetensors", "cardData", "gated", "downloads", "likes", "tags", "pipeline_tag", "createdAt", "config", "gguf", "baseModels", "library_name"];

/** A Hub repo reduced to what the catalogue keeps. */
export type HfModel = {
  repo: string;
  author: string;
  pipeline?: string;
  format: HfFormat;
  arch?: string;
  /** Billions of parameters (unpacked for 4-bit formats). */
  params?: number;
  sizeGB?: number;
  ctx?: number;
  caps: Cap[];
  license?: string;
  gated?: boolean;
  created?: string;
  downloads: number;
  likes: number;
  conversational: boolean;
  base?: { relation: string; repo: string };
};

const BYTES: Record<string, number> = { F64: 8, I64: 8, U64: 8, F32: 4, I32: 4, U32: 4, BF16: 2, F16: 2, I16: 2, U16: 2 };
const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
const billions = (n: number) => round(n / 1e9, n < 1e9 ? 2 : 1);

/** Weight format of a repo: its name first (vendors name their quantised repos), then the quantisation config, then the dominant dtype. */
export function hfFormat(repo: string, tags: string[], quantMethod: string | undefined, dtypes: Record<string, number>): HfFormat {
  const n = repo.toLowerCase();
  if (tags.includes("gguf") || /gguf/.test(n)) return "gguf";
  if (/nvfp4|[-_]fp4\b/.test(n)) return "nvfp4";
  if (/mxfp4/.test(n)) return "mxfp4";
  if (/awq/.test(n)) return "awq";
  if (/gptq/.test(n)) return "gptq";
  if (/fp8|float8/.test(n)) return "fp8";
  if (/w4a16|int4|4bit/.test(n)) return "int4";
  if (/w8a8|int8|8bit/.test(n)) return "int8";
  const q = (quantMethod ?? "").toLowerCase();
  if (q === "fp8") return "fp8";
  if (q === "mxfp4") return "mxfp4";
  if (q === "awq") return "awq";
  if (q === "gptq") return "gptq";
  if (q.startsWith("modelopt")) return dtypes.U8 ? "nvfp4" : "fp8";
  if (q === "compressed-tensors") return Object.keys(dtypes).some((k) => k.startsWith("F8")) ? "fp8" : "int4";
  if (q === "bitsandbytes") return "int4";
  const top = Object.entries(dtypes).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "BF16";
  return top.startsWith("F8") ? "fp8" : top === "F16" ? "fp16" : top === "F32" ? "fp32" : "bf16";
}

const templateText = (c: HfRaw["config"], g: HfRaw["gguf"]) => {
  const t = c?.tokenizer_config?.chat_template ?? c?.chat_template_jinja ?? g?.chat_template;
  return typeof t === "string" ? t : t ? JSON.stringify(t) : "";
};

/** Reduces one listing item; null when it is not a usable open-weight model (private, adapter, test repo…). */
export function parseHfModel(raw: HfRaw): HfModel | null {
  if (!raw?.id || raw.private || raw.disabled) return null;
  const tags = raw.tags ?? [];
  if (raw.library_name === "peft" || tags.includes("lora") || raw.baseModels?.relation === "adapter") return null;
  if (/(^|[-_/])(tiny|test|testing|random|dummy|debug)([-_]|$)/i.test(raw.id)) return null;
  // Apple MLX and ONNX exports: neither vLLM nor Ollama run them.
  if (/mlx|onnx/i.test(raw.id) || tags.includes("mlx") || raw.library_name === "onnx") return null;
  const dtypes = raw.safetensors?.parameters ?? {};
  const format = hfFormat(raw.id, tags, raw.config?.quantization_config?.quant_method, dtypes);
  let params: number | undefined;
  let sizeGB: number | undefined;
  if (Object.keys(dtypes).length) {
    const total = raw.safetensors?.total ?? 0;
    if (["nvfp4", "mxfp4", "int4", "awq", "gptq"].includes(format) && (dtypes.U8 || dtypes.I32)) {
      // 4-bit weights sit in U8 / I32 tensors that repos count either as stored elements or as unpacked values:
      // neither the total nor the bytes can be trusted. The size in the name, else the total, gives the
      // parameters; the library estimates the download from them (no sizeGB here).
      params = Number(/(?:^|[-_])(\d+(?:\.\d+)?)[bB](?:[-_]|$)/.exec(raw.id.split("/")[1])?.[1]) || billions(total);
    } else {
      params = billions(total);
      sizeGB = round(Object.entries(dtypes).reduce((s, [k, v]) => s + v * (BYTES[k] ?? 1), 0) / 1e9);
    }
  } else if (raw.gguf?.total) {
    params = billions(raw.gguf.total);
  }
  const template = templateText(raw.config, raw.gguf);
  const pipe = raw.pipeline_tag;
  // Pretrained (base) language models: no chat format, no reliable tool calls; embedding models keep "base" names (bge-base…).
  if (!(pipe && EMBED_PIPES.includes(pipe)) && /(^|[-_.])base($|[-_.])/i.test(raw.id.split("/")[1])) return null;
  const caps: Cap[] = [];
  // Mistral's chat format (mistral-common, no template in the repo) includes function calling.
  if (/\btools\b/.test(template) || tags.includes("mistral-common")) caps.push("tools");
  if (/enable_thinking|<think>|reasoning_effort|thinking/.test(template)) caps.push("thinking");
  if (pipe === "image-text-to-text" || pipe === "any-to-any") caps.push("vision");
  if (pipe === "any-to-any" || pipe === "audio-text-to-text") caps.push("audio");
  if (pipe && EMBED_PIPES.includes(pipe)) caps.push("embedding");
  const lic = raw.cardData?.license;
  const license = (Array.isArray(lic) ? lic[0] : lic) === "other" ? (raw.cardData?.license_name ?? "other") : Array.isArray(lic) ? lic[0] : lic;
  const base = raw.baseModels?.models?.[0]?.id;
  return {
    repo: raw.id,
    author: raw.author ?? raw.id.split("/")[0],
    pipeline: pipe,
    format,
    arch: raw.config?.architectures?.[0],
    params: params || undefined,
    sizeGB: format === "gguf" ? undefined : sizeGB,
    ctx: raw.gguf?.context_length ? Math.round(raw.gguf.context_length / 1024) : undefined,
    caps,
    license: license || undefined,
    gated: raw.gated === true || raw.gated === "auto" || raw.gated === "manual" ? true : undefined,
    created: raw.createdAt?.slice(0, 10),
    downloads: raw.downloads ?? 0,
    likes: raw.likes ?? 0,
    // Mistral ships its chat format in mistral-common (no template in the tokenizer config).
    conversational: tags.includes("conversational") || tags.includes("mistral-common") || template.length > 0,
    base: base && raw.baseModels?.relation ? { relation: raw.baseModels.relation, repo: base } : undefined,
  };
}

/** Supported architectures of a vLLM release, from its model registry (keys of the model tables). */
export function parseVllmRegistry(py: string): string[] {
  const start = py.indexOf("_TEXT_GENERATION_MODELS");
  const end = py.indexOf("_SPECULATIVE_DECODING_MODELS");
  if (start < 0) return [];
  const body = py.slice(start, end > start ? end : undefined);
  return [...new Set([...body.matchAll(/^\s*"(\w+)":\s*\(/gm)].map((m) => m[1]))];
}

// ---------------------------------------------------------------- Ollama

export type OllamaFamily = { family: string; description: string; caps: string[]; sizes: string[]; pulls?: number; tags?: number; updated?: string };
export type OllamaTag = { name: string; digest: string; sizeGB?: number; ctx?: number; inputs: string[]; latest: boolean; cloud: boolean };

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
/** "45.3M" -> 45300000 */
export const countOf = (s: string) => {
  const m = /^([\d.]+)\s*([KMB])?$/i.exec(s.trim());
  return m ? Math.round(Number(m[1]) * ({ K: 1e3, M: 1e6, B: 1e9 }[(m[2] ?? "").toUpperCase() as "K"] ?? 1)) : undefined;
};
const gbOf = (s: string) => {
  const m = /([\d.]+)\s*(KB|MB|GB|TB)\b/i.exec(s);
  return m ? round(Number(m[1]) * { KB: 1e-6, MB: 1e-3, GB: 1, TB: 1e3 }[m[2].toUpperCase() as "GB"], 2) : undefined;
};
const ctxOf = (s: string) => {
  const m = /([\d.]+)\s*([KM])\s*context/i.exec(s);
  return m ? Math.round(Number(m[1]) * (m[2].toUpperCase() === "M" ? 1024 : 1)) : undefined;
};

/** Model families of ollama.com/library: one <li> per family with its badges (capabilities, sizes), pulls and update date. */
export function parseOllamaLibrary(html: string): OllamaFamily[] {
  const out: OllamaFamily[] = [];
  for (const block of html.split(/<li\b/).slice(1)) {
    const name = /href="\/library\/([a-z0-9][\w.\-]*)"/i.exec(block)?.[1];
    if (!name || out.some((f) => f.family === name)) continue;
    const badges = [...block.matchAll(/<span[^>]*class="[^"]*rounded-md[^"]*"[^>]*>\s*([^<]+?)\s*<\/span>/g)].map((m) => m[1].trim().toLowerCase());
    const stat = (label: string) => new RegExp(`<span[^>]*>\\s*([\\d.]+[KMB]?)\\s*</span>\\s*<span[^>]*>(?:&nbsp;|\\s)*${label}`, "i").exec(block)?.[1];
    const updated = /title="([A-Z][a-z]{2} \d{1,2}, \d{4})[^"]*"/.exec(block)?.[1];
    const date = updated ? new Date(`${updated} UTC`) : undefined;
    out.push({
      family: name,
      description: text(/<p[^>]*class="[^"]*max-w-lg[^"]*"[^>]*>([\s\S]*?)<\/p>/.exec(block)?.[1] ?? ""),
      caps: badges.filter((b) => !/^(e?[\d.]+[bmkt](-a[\d.]+b)?|[\d.]+x[\d.]+b)$/.test(b)),
      sizes: badges.filter((b) => /^(e?[\d.]+[bmkt](-a[\d.]+b)?|[\d.]+x[\d.]+b)$/.test(b)),
      pulls: countOf(stat("Pulls") ?? ""),
      tags: countOf(stat("Tags") ?? ""),
      updated: date && !isNaN(date.getTime()) ? date.toISOString().slice(0, 10) : undefined,
    });
  }
  return out;
}

/** Tags of ollama.com/library/<family>/tags: name, digest, size, context, inputs, `latest` badge, cloud tags. */
export function parseOllamaTags(html: string): OllamaTag[] {
  const out: OllamaTag[] = [];
  // Each tag has a compact (mobile) link holding all its facts in one line: digest • size • context • inputs • age.
  for (const m of html.matchAll(/<a\s+href="\/library\/([^"]+:[^"]+)"\s+class="[^"]*md:hidden[^"]*"[^>]*>([\s\S]*?)<\/a>/g)) {
    const name = m[1];
    if (out.some((t) => t.name === name)) continue;
    const line = text(m[2]);
    const inputs = /([A-Za-z, ]+?)\s+input\b/.exec(line)?.[1].split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) ?? [];
    out.push({
      name,
      digest: /\b([0-9a-f]{12})\b/.exec(line)?.[1] ?? "",
      sizeGB: gbOf(line),
      ctx: ctxOf(line),
      inputs,
      latest: new RegExp(`${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+latest\\b`).test(line),
      cloud: /(^|[-:])cloud$/.test(name) || /\bUsage\b/.test(line),
    });
  }
  return out;
}

const QUANT_RE = /^(q\d(_[a-z0-9]+)*|iq\d\w*|fp16|bf16|f16|fp32|fp8|int4|int8|mxfp4|mxfp8|nvfp4|mlx\w*)$/i;
const SIZE_RE = /^(e)?(\d+(?:\.\d+)?)([bmk])(?:-a(\d+(?:\.\d+)?)b)?$/i;

/** Size label of an Ollama tag -> billions of parameters (active and total for MoE). */
export function paramsOfTag(tag: string): { params?: number; totalParams?: number } {
  const m = SIZE_RE.exec(tag.split("-").slice(0, /-a\d/.test(tag) ? 2 : 1).join("-"));
  if (!m) return {};
  const n = Number(m[2]) * (m[3].toLowerCase() === "m" ? 1e-3 : m[3].toLowerCase() === "k" ? 1e-6 : 1);
  return m[4] ? { params: Number(m[4]), totalParams: n } : { params: round(n, n < 1 ? 2 : 1) };
}

/**
 * Local models of one family: tags without a quantisation suffix, one per weights digest (aliases dropped),
 * each with its quantisation variants. Cloud-only tags are left out.
 */
export function ollamaModels(fam: OllamaFamily, tags: OllamaTag[]): SyncedModel[] {
  const local = tags.filter((t) => !t.cloud && t.sizeGB);
  const tagOf = (t: OllamaTag) => t.name.slice(t.name.indexOf(":") + 1);
  const quantOf = (t: OllamaTag) => {
    const parts = tagOf(t).split("-");
    for (let i = 1; i < parts.length; i++) if (QUANT_RE.test(parts.slice(i).join("_")) || QUANT_RE.test(parts[i])) return { base: parts.slice(0, i).join("-"), quant: parts.slice(i).join("_") };
    return QUANT_RE.test(tagOf(t)) ? { base: "latest", quant: tagOf(t) } : undefined;
  };
  const defaults = local.filter((t) => !quantOf(t));
  // Same digest = same weights: keep a size tag ("8b"), else a named one ("micro-h"), else `latest`; the others become aliases.
  const rank = (t: OllamaTag) => (SIZE_RE.test(tagOf(t).split("-")[0]) ? 0 : tagOf(t) === "latest" ? 2 : 1) * 100 + tagOf(t).length;
  const byDigest = new Map<string, OllamaTag>();
  for (const t of [...defaults].sort((a, b) => rank(a) - rank(b))) if (!byDigest.has(t.digest)) byDigest.set(t.digest, t);
  const latestDigest = local.find((t) => tagOf(t) === "latest")?.digest;
  const caps = new Set(fam.caps);
  return [...byDigest.values()].map((t) => {
    const tag = tagOf(t);
    const variants = local.filter((v) => quantOf(v)?.base === tag).map((v) => [quantOf(v)!.quant, v.sizeGB!] as [string, number]);
    const quant = local.find((v) => v.digest === t.digest && quantOf(v)?.base === tag)?.name;
    const name = tag === "latest" ? fam.family : t.name;
    const aliases = defaults.filter((a) => a.digest === t.digest && a !== t).map((a) => (tagOf(a) === "latest" ? fam.family : a.name));
    const src: OllamaSource = {
      kind: "ollama",
      tag: name,
      sizeGB: t.sizeGB!,
      quant: quant ? quantOf(local.find((v) => v.name === quant)!)!.quant.toUpperCase() : undefined,
      variants: variants.length ? variants : undefined,
      aliases: aliases.length ? aliases : undefined,
    };
    const p = paramsOfTag(tag);
    const modelCaps: Cap[] = (["tools", "thinking", "vision", "embedding", "audio"] as Cap[]).filter((c) => caps.has(c) || (c === "vision" && t.inputs.includes("image")));
    return {
      name,
      family: fam.family,
      publisher: OLLAMA_PUBLISHER.find(([re]) => re.test(fam.family))?.[1] ?? "",
      ...p,
      ctx: t.ctx,
      caps: modelCaps,
      latest: t.digest === latestDigest && tag !== "latest" ? true : undefined,
      released: fam.updated,
      pulls: fam.pulls,
      note: fam.description.length > 160 ? `${fam.description.slice(0, 157)}…` : fam.description,
      sources: [src],
    } satisfies SyncedModel;
  });
}

// ---------------------------------------------------------------- merging

const FORMAT_ORDER: HfFormat[] = ["bf16", "fp16", "fp32", "fp8", "nvfp4", "mxfp4", "awq", "gptq", "int8", "int4", "gguf"];
const QUANT_SUFFIX = /[-_.](gguf|fp8([-_]\w+)?|nvfp4([-_]\w+)?|fp4|mxfp4|awq|gptq([-_]int\d)?|w4a16|w8a8([-_]fp8)?|int[48]|bnb[-_]4bit|unsloth[-_]bnb[-_]4bit|\d?bit|mlx\w*|quantized\.\w+)$/i;

/** Repo name without its quantisation suffixes: "Qwen3-8B-FP8" -> "Qwen3-8B". */
export function stripQuant(name: string) {
  let n = name;
  for (let prev = ""; prev !== n; ) {
    prev = n;
    n = n.replace(QUANT_SUFFIX, "");
  }
  return n;
}

/** Key shared by an Ollama tag and the official Hugging Face repo of the same model, e.g. qwen3:8b and Qwen/Qwen3-8B -> "qwen38b". */
export function linkKey(name: string) {
  const s = name.includes(":") ? name.replace(":", "-").replace(/-latest$/, "") : stripQuant(name.split("/").pop() ?? name);
  return s
    .toLowerCase()
    .replace(/[-_](instruct|it|chat|hf)$/g, "")
    .replace(/[-_]a\d+(\.\d+)?b\b/g, "")
    .replace(/[^a-z0-9.]/g, "");
}

/** Family of a Hub repo: the name up to its size, "Qwen3-30B-A3B-Instruct-2507" -> "Qwen3". */
export const hfFamily = (repo: string) => {
  const n = stripQuant(repo.split("/").pop() ?? repo);
  return n.replace(/[-_ ](\d+(\.\d+)?x)?\d+(\.\d+)?[BbMm]\b.*$/, "").replace(/[-_]/g, " ").trim() || n;
};

const hfSource = (m: HfModel, vllm?: Set<string>): HfSource => ({
  kind: "huggingface",
  repo: m.repo,
  format: m.format,
  sizeGB: m.sizeGB,
  downloads: m.downloads || undefined,
  gated: m.gated,
  vllm: m.format === "gguf" ? false : vllm?.size && m.arch ? vllm.has(m.arch) : undefined,
});

/** Groups Hub repos into models: quantised copies (FP8, NVFP4, GGUF…) join the repo they come from. */
export function hfModels(list: HfModel[], vllm?: Set<string>, maxModels = 2500): SyncedModel[] {
  const byRepo = new Map(list.map((m) => [m.repo.toLowerCase(), m]));
  const isQuantizer = (m: HfModel) => HF_QUANTIZERS.includes(m.author);
  const nameOf = (m: HfModel) => m.repo.split("/")[1].toLowerCase();
  /** The model a copy comes from: its declared base, else the same publisher's repo without the suffix. */
  const parentOf = (m: HfModel): HfModel | undefined => {
    const b = m.base && byRepo.get(m.base.repo.toLowerCase());
    if (b && b !== m) return b;
    const stripped = stripQuant(m.repo.split("/")[1]);
    return stripped !== m.repo.split("/")[1] ? byRepo.get(`${m.author}/${stripped}`.toLowerCase()) : undefined;
  };
  // A copy joins its model only when it is the same weights under the same name (suffix aside), from the
  // publisher or a known quantiser: fine-tunes and community re-uploads never pass for the original.
  const sameName = (c: HfModel, p: HfModel) => stripQuant(c.repo.split("/")[1]).toLowerCase() === nameOf(p);
  const sameModel = (c: HfModel, p: HfModel) => (OFFICIAL.has(c.author) || isQuantizer(c)) && sameName(c, p);
  const quantizedCopy = (m: HfModel) => isQuantizer(m) || m.format === "gguf";
  const groups = new Map<string, HfModel[]>();
  for (const m of list) {
    let r = m;
    for (let i = 0, p = parentOf(r); i < 4 && p && p !== r && sameModel(r, p); i++, p = parentOf(r)) r = p;
    if (r === m) {
      // Left out: a quantiser's copy or a GGUF without its model, a re-upload of a model that is here, no size at all.
      const p = parentOf(m);
      if (quantizedCopy(m) || (p && p !== m && sameName(m, p)) || (!m.sizeGB && !m.params && !m.caps.includes("embedding"))) continue;
    } else if (quantizedCopy(r)) continue;
    groups.set(r.repo, [...(groups.get(r.repo) ?? []), ...(r === m ? [] : [m])]);
  }
  const out: SyncedModel[] = [];
  for (const [repo, children] of groups) {
    const m = byRepo.get(repo.toLowerCase())!;
    if (!m.conversational && !m.caps.includes("embedding")) continue;
    const all = [m, ...children];
    const official = (x: HfModel) => (isQuantizer(x) ? 1 : 0);
    const sources = [m, ...children.sort((a, b) => official(a) - official(b) || FORMAT_ORDER.indexOf(a.format) - FORMAT_ORDER.indexOf(b.format) || b.downloads - a.downloads)]
      .filter((x, i, arr) => arr.findIndex((y) => y.repo === x.repo) === i)
      .slice(0, 8)
      .map((x) => hfSource(x, vllm));
    const caps = [...new Set(all.flatMap((x) => x.caps))] as Cap[];
    const size = /(\d+(?:\.\d+)?)[Bb]-A(\d+(?:\.\d+)?)[Bb]/.exec(m.repo);
    const params = m.format === "bf16" || m.format === "fp16" || m.format === "fp32" ? m.params : (all.find((x) => ["bf16", "fp16"].includes(x.format))?.params ?? m.params);
    out.push({
      name: m.repo,
      family: hfFamily(m.repo),
      publisher: m.author,
      ...(size ? { params: Number(size[2]), totalParams: params ?? Number(size[1]) } : { params }),
      ctx: all.find((x) => x.ctx)?.ctx,
      caps,
      license: m.license,
      gated: m.gated,
      released: m.created,
      downloads: all.reduce((s, x) => s + x.downloads, 0) || undefined,
      likes: m.likes || undefined,
      sources,
    });
  }
  return out.sort((a, b) => (b.downloads ?? 0) + (b.likes ?? 0) * 50 - ((a.downloads ?? 0) + (a.likes ?? 0) * 50)).slice(0, maxModels);
}

/**
 * Joins Ollama models to the Hugging Face model they package: by the explicit table, else by the same name and size
 * (linkKey) with an official publisher. Never guesses beyond that: an unmatched model stays on its own.
 */
export function linkModels(ollama: SyncedModel[], hf: SyncedModel[]): SyncedModel[] {
  const byRepo = new Map(hf.map((m) => [m.name.toLowerCase(), m]));
  const byKey = new Map<string, SyncedModel>();
  for (const m of hf) if (OFFICIAL.has(m.publisher) && !byKey.has(linkKey(m.name))) byKey.set(linkKey(m.name), m);
  const used = new Set<SyncedModel>();
  const merged = ollama.map((o) => {
    const src = o.sources[0];
    const names = [o.name, ...(src?.kind === "ollama" ? (src.aliases ?? []) : [])];
    const explicit = names.map((n) => OLLAMA_HF_LINKS[n]).find(Boolean);
    const h = explicit ? byRepo.get(explicit.toLowerCase()) : names.map((n) => byKey.get(linkKey(n))).find(Boolean);
    if (!h || used.has(h)) return o;
    used.add(h);
    return {
      ...o,
      family: h.family,
      publisher: h.publisher,
      // The Hub's name gives the MoE split ("-A35B") that Ollama tags often leave out.
      ...(h.totalParams ? { params: h.params, totalParams: h.totalParams } : { params: o.params ?? h.params, totalParams: o.totalParams }),
      ctx: o.ctx ?? h.ctx,
      caps: [...new Set([...o.caps, ...h.caps.filter((c) => c === "vision" || c === "embedding")])] as Cap[],
      license: h.license,
      gated: h.gated,
      released: h.released ?? o.released,
      downloads: h.downloads,
      likes: h.likes,
      sources: [...o.sources, ...h.sources],
    };
  });
  return [...merged, ...hf.filter((m) => !used.has(m))];
}

// ---------------------------------------------------------------- fetching

export type SyncOptions = {
  /** Where the catalogue is written (atomically). */
  outFile: string;
  /** Cache of parsed pages, so an interrupted sync resumes without asking again. */
  cacheDir?: string;
  /** Cached pages younger than this are reused (default 24 h; 0 = always ask again). */
  maxAgeHours?: number;
  /** Pause between two requests to the same site, in ms (defaults: Hugging Face 250, Ollama 700). */
  pauseMs?: { hf?: number; ollama?: number };
  /** vLLM release whose supported architectures are checked (default VLLM_REF). */
  vllmRef?: string;
  onProgress?: (message: string) => void;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
};
export type SyncResult = { file: string; generatedAt: string; models: number; counts: CatalogSnapshot["counts"]; requests: number; cached: number; errors: string[]; seconds: number };

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });

/** Polite HTTP client: one request at a time per site, pauses, retries with backoff, honours 429 and the Hub's RateLimit header, caches parsed results. */
class Client {
  requests = 0;
  cached = 0;
  errors: string[] = [];
  private last: Record<string, number> = {};
  private o: SyncOptions;
  constructor(o: SyncOptions) {
    this.o = o;
  }

  private async wait(host: string) {
    const pause = host.includes("huggingface") ? (this.o.pauseMs?.hf ?? 250) : (this.o.pauseMs?.ollama ?? 700);
    const delay = (this.last[host] ?? 0) + pause - Date.now();
    if (delay > 0) await sleep(delay, this.o.signal);
    this.last[host] = Date.now();
  }

  async fetch(url: string): Promise<{ body: string; next?: string }> {
    // ollama.com answers a bare list of tag names whenever `accept` mentions JSON: ask it for the page only.
    const host = new URL(url).host;
    const f = this.o.fetchImpl ?? fetch;
    for (let attempt = 1; ; attempt++) {
      await this.wait(host);
      this.requests++;
      try {
        const r = await f(url, { headers: { "user-agent": UA, accept: host === "ollama.com" ? "text/html" : "application/json" }, signal: AbortSignal.any([AbortSignal.timeout(30000), ...(this.o.signal ? [this.o.signal] : [])]) });
        // RateLimit: "api";r=<left>;t=<seconds to reset>
        const rl = /r=(\d+);t=(\d+)/.exec(r.headers.get("ratelimit") ?? "");
        if (r.status === 429 || (rl && Number(rl[1]) < 3)) {
          const s = Number(r.headers.get("retry-after")) || (rl ? Number(rl[2]) + 1 : 30);
          this.o.onProgress?.(`limite de débit atteinte sur ${host} : pause de ${s} s`);
          await sleep(Math.min(s, 300) * 1000, this.o.signal);
          if (r.status === 429) continue;
        }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const next = /<([^>]+)>;\s*rel="next"/.exec(r.headers.get("link") ?? "")?.[1];
        return { body: await r.text(), next };
      } catch (e) {
        if (this.o.signal?.aborted) throw e;
        if (attempt >= 3) throw e;
        await sleep(1000 * 2 ** attempt, this.o.signal);
      }
    }
  }

  /** Parsed result of a URL, from the cache when fresh enough. */
  async get<T>(url: string, parse: (body: string) => T): Promise<{ value: T; next?: string }> {
    const file = this.o.cacheDir && path.join(this.o.cacheDir, `${createHash("sha1").update(`${CACHE_VERSION} ${url}`).digest("hex")}.json`);
    const maxAge = (this.o.maxAgeHours ?? 24) * 3600e3;
    if (file && maxAge > 0) {
      try {
        const st = await fs.stat(file);
        if (Date.now() - st.mtimeMs < maxAge) {
          this.cached++;
          return JSON.parse(await fs.readFile(file, "utf8"));
        }
      } catch {}
    }
    const { body, next } = await this.fetch(url);
    const out = { value: parse(body), next };
    // An empty result is not cached: a page whose layout changed must be asked again next time.
    if (file && !(Array.isArray(out.value) && out.value.length === 0)) await fs.mkdir(path.dirname(file), { recursive: true }).then(() => fs.writeFile(file, JSON.stringify(out)));
    return out;
  }
}

const hfListUrl = (q: Record<string, string>, limit: number) =>
  `${HF}/api/models?${new URLSearchParams({ ...q, direction: "-1", limit: String(limit) })}${HF_EXPAND.map((e) => `&expand[]=${e}`).join("")}`;

/** All Hub lists, page by page (cursor of the Link header). Each list keeps going when another one fails. */
async function fetchHf(c: Client, progress: (m: string) => void): Promise<HfModel[]> {
  // pages: at most; a list stops earlier once its models fall below `min` downloads (sorted by downloads).
  const lists: { q: Record<string, string>; pages: number; limit: number; min: number }[] = [];
  for (const author of HF_PUBLISHERS)
    for (const pipeline_tag of TEXT_PIPES) if (pipeline_tag !== "any-to-any" || HF_BIG.has(author)) lists.push({ q: { author, pipeline_tag, sort: "downloads" }, pages: HF_BIG.has(author) ? 5 : 3, limit: 100, min: 100 });
  // Some publishers leave the pipeline out (Mistral's vLLM-only repos): their most downloaded repos, any pipeline.
  for (const author of HF_PUBLISHERS) if (HF_BIG.has(author)) lists.push({ q: { author, sort: "downloads" }, pages: 2, limit: 100, min: 1000 });
  for (const author of HF_EMBEDDING_PUBLISHERS) for (const pipeline_tag of EMBED_PIPES) lists.push({ q: { author, pipeline_tag, sort: "downloads" }, pages: 1, limit: 50, min: 500 });
  for (const author of HF_QUANTIZERS) lists.push({ q: { author, sort: "downloads" }, pages: HF_BIG.has(author) ? 4 : 2, limit: 100, min: 1000 });
  // The whole Hub, most downloaded / liked / trending: community models that matter, with a higher bar.
  for (const pipeline_tag of [...TEXT_PIPES, ...EMBED_PIPES])
    for (const [sort, pages] of [["downloads", pipeline_tag === "text-generation" ? 3 : 1], ["likes", pipeline_tag === "text-generation" ? 2 : 1], ["trendingScore", 1]] as const)
      if (!(EMBED_PIPES.includes(pipeline_tag) && sort !== "downloads")) lists.push({ q: { pipeline_tag, sort }, pages, limit: 100, min: 20000 });
  const out = new Map<string, HfModel>();
  for (const [i, l] of lists.entries()) {
    let url: string | undefined = hfListUrl(l.q, l.limit);
    for (let page = 0; url && page < l.pages; page++) {
      try {
        const r: { value: HfModel[]; next?: string } = await c.get(url, (body) => (JSON.parse(body) as HfRaw[]).map(parseHfModel).filter((m): m is HfModel => !!m));
        // Below the bar: obscure research uploads, unless liked. Other pipelines (speech, images…) are not language models.
        for (const m of r.value)
          if ((!m.pipeline || TEXT_PIPES.includes(m.pipeline) || EMBED_PIPES.includes(m.pipeline)) && (m.downloads >= l.min || m.likes >= (OFFICIAL.has(m.author) ? 10 : 200)) && !out.has(m.repo)) out.set(m.repo, m);
        const last = r.value[r.value.length - 1];
        url = l.q.sort === "downloads" && (!last || last.downloads < l.min * 10) ? undefined : r.next;
      } catch (e) {
        c.errors.push(`huggingface ${JSON.stringify(l.q)}: ${e instanceof Error ? e.message : e}`);
        break;
      }
    }
    if (i % 10 === 9) progress(`Hugging Face : ${i + 1}/${lists.length} listes, ${out.size} dépôts`);
  }
  return [...out.values()];
}

async function fetchOllama(c: Client, progress: (m: string) => void): Promise<SyncedModel[]> {
  const families = (await c.get(`${OLLAMA}/library?sort=popular`, parseOllamaLibrary)).value;
  if (!families.length) throw new Error("ollama.com/library : aucune famille reconnue (la page a peut-être changé)");
  const out: SyncedModel[] = [];
  for (const [i, fam] of families.entries()) {
    try {
      const tags = (await c.get(`${OLLAMA}/library/${encodeURIComponent(fam.family)}/tags`, parseOllamaTags)).value;
      out.push(...ollamaModels(fam, tags));
    } catch (e) {
      c.errors.push(`ollama ${fam.family}: ${e instanceof Error ? e.message : e}`);
    }
    if (i % 25 === 24) progress(`Ollama : ${i + 1}/${families.length} familles, ${out.length} modèles`);
  }
  return out;
}

/**
 * Builds the extended catalogue from the public sources and writes it to `outFile` (temporary file then rename,
 * so a failed sync leaves the previous catalogue in place). Throws when a whole source is unreachable.
 */
export async function syncModelCatalog(o: SyncOptions): Promise<SyncResult> {
  const t0 = Date.now();
  const c = new Client(o);
  const progress = (m: string) => o.onProgress?.(m);
  const ref = o.vllmRef ?? VLLM_REF;
  let vllm: Set<string> | undefined;
  try {
    vllm = new Set((await c.get(`https://raw.githubusercontent.com/vllm-project/vllm/${ref}/vllm/model_executor/models/registry.py`, parseVllmRegistry)).value);
    progress(`vLLM ${ref} : ${vllm.size} architectures prises en charge`);
  } catch (e) {
    c.errors.push(`vllm registry ${ref}: ${e instanceof Error ? e.message : e}`);
  }
  progress("Ollama : lecture de la bibliothèque…");
  const ollama = await fetchOllama(c, progress);
  progress("Hugging Face : lecture des listes de modèles…");
  const hfRaw = await fetchHf(c, progress);
  if (!hfRaw.length) throw new Error("Hugging Face : aucune réponse exploitable");
  const hf = hfModels(hfRaw, vllm);
  const models = linkModels(ollama, hf);
  const has = (m: SyncedModel, kind: string) => m.sources.some((s) => s.kind === kind);
  const generatedAt = new Date().toISOString();
  const snapshot: CatalogSnapshot = {
    version: 1,
    generatedAt,
    vllmRef: vllm ? ref : undefined,
    counts: { models: models.length, ollama: models.filter((m) => has(m, "ollama")).length, huggingface: models.filter((m) => has(m, "huggingface")).length, both: models.filter((m) => has(m, "ollama") && has(m, "huggingface")).length },
    models,
  };
  await fs.mkdir(path.dirname(o.outFile), { recursive: true });
  const tmp = `${o.outFile}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(snapshot));
  await fs.rename(tmp, o.outFile);
  progress(`${models.length} modèles écrits dans ${path.basename(o.outFile)}`);
  return { file: o.outFile, generatedAt, models: models.length, counts: snapshot.counts, requests: c.requests, cached: c.cached, errors: c.errors, seconds: Math.round((Date.now() - t0) / 1000) };
}
