// Model library: the models Millikin knows, with their profiles, size, expected quality and the roles they
// suit, judged against one machine. Two levels: a curated core checked by hand (CATALOG for Ollama, CURATED_HF
// for vLLM on NVIDIA GPUs), and an extended catalogue synced from public sources (modelCatalogSync.ts) whose
// tier and roles are estimated (estimateTier). Pure functions without Node imports, so the interface can
// filter and sort on its own; hardware detection stays in machine.ts, which re-exports this module.
import type { Hardware } from "./machine";

// ---------------------------------------------------------------- catalogue

export type Use = "general" | "code" | "reasoning" | "vision" | "light" | "embedding";
export const ALL_USES: Use[] = ["general", "code", "reasoning", "vision", "light", "embedding"];

/** Capabilities read from the sources: Ollama's badges, the Hub's pipeline and chat template. */
export type Cap = "tools" | "thinking" | "vision" | "embedding" | "audio";
/** Weight formats of Hugging Face repos: safetensors precisions and quantisations (served by vLLM), or GGUF (llama.cpp, Ollama). */
export type HfFormat = "bf16" | "fp16" | "fp32" | "fp8" | "nvfp4" | "mxfp4" | "awq" | "gptq" | "int8" | "int4" | "gguf";
export type Backend = "ollama" | "vllm" | "llamacpp";
export const BACKENDS: Backend[] = ["ollama", "vllm", "llamacpp"];
/** An Ollama tag, its download size at the default quantisation, its other quantisations ([name, GB]) and the other tags of the same weights. */
export type OllamaSource = { kind: "ollama"; tag: string; sizeGB: number; quant?: string; variants?: [string, number][]; aliases?: string[] };
/**
 * A Hugging Face repo. `vllm`: its architecture is in the model registry of the vLLM release checked by the sync
 * (false for GGUF, or an architecture vLLM does not list; absent when unknown).
 */
export type HfSource = { kind: "huggingface"; repo: string; format: HfFormat; sizeGB?: number; downloads?: number; gated?: boolean; vllm?: boolean };
export type ModelSource = OllamaSource | HfSource;
export type SourceKind = ModelSource["kind"];

/** One model of the extended catalogue as the sync writes it: facts from the sources, tier and roles are estimated on load. */
export type SyncedModel = {
  name: string;
  family: string;
  /** Hugging Face organisation of the publisher ("Qwen", "meta-llama"…), "" when unknown. */
  publisher: string;
  params?: number;
  totalParams?: number;
  ctx?: number;
  caps: Cap[];
  latest?: boolean;
  license?: string;
  gated?: boolean;
  /** Creation date of the Hugging Face repo, else the last update of the Ollama family (YYYY-MM-DD). */
  released?: string;
  /** Hugging Face downloads over the last 30 days (all sources of the model), likes, Ollama pulls (all time). */
  downloads?: number;
  likes?: number;
  pulls?: number;
  note?: string;
  sources: ModelSource[];
};
export type CatalogSnapshot = { version: 1; generatedAt: string; vllmRef?: string; counts: Record<string, number>; models: SyncedModel[] };
export type CatalogModel = {
  name: string;
  family: string;
  params: number; // billions of parameters (active ones for mixture-of-experts)
  totalParams?: number; // MoE: all parameters, which must fit in memory
  sizeGB: number; // download size at the default quantisation (≈ weights in memory)
  uses: Use[];
  tools?: boolean;
  thinking?: boolean;
  vision?: boolean;
  /**
   * Expected quality for agent work in Millikin (planning, tool calls, code), 1 to 5, judged from the model's
   * generation, its size (all parameters for MoE) and the vendors' published benchmarks. Deliberately coarse:
   * 1 tiny, sorting and short answers · 2 small, simple tool calls · 3 solid, the qwen3:8b reference ·
   * 4 strong, 14–30B or a recent MoE, good planning and code · 5 best local, recent dense 27B+ or 100B+ MoE.
   * Embedding models use the same scale for retrieval quality.
   */
  tier: number;
  quant?: string; // default quantisation when it is not Q4_K_M
  ctx: number; // longest context the model accepts, in thousands of tokens
  latest?: boolean; // this tag is also the family's `latest`, so `ollama pull family` installs it
  note: string;
  /** Where to get it; the first source is the one sizes and memory refer to (an Ollama tag when there is one). */
  sources?: ModelSource[];
  publisher?: string;
  license?: string;
  commercial?: Commercial;
  gated?: boolean;
  released?: string;
  downloads?: number;
  likes?: number;
  pulls?: number;
  /** Extended catalogue: tier, uses and roles come from a heuristic, nobody checked them. */
  estimated?: boolean;
};

/**
 * Ollama models, default quantisation. Tags, sizes, context lengths and capabilities checked against the
 * library pages on ollama.com (tags page of each family); where a page gives a size range, the upper bound.
 */
export const CATALOG: CatalogModel[] = [
  { name: "qwen3:1.7b", family: "Qwen3", params: 1.7, sizeGB: 1.4, uses: ["light"], tools: true, thinking: true, tier: 1, ctx: 40, note: "Très rapide, pour les tâches simples et le tri" },
  { name: "qwen3:4b", family: "Qwen3", params: 4, sizeGB: 2.5, uses: ["light", "general"], tools: true, thinking: true, tier: 2, ctx: 256, note: "Bon compromis pour les petites machines" },
  { name: "qwen3:8b", family: "Qwen3", params: 8, sizeGB: 5.2, uses: ["general", "reasoning"], tools: true, thinking: true, tier: 3, ctx: 40, latest: true, note: "Polyvalent, outils et raisonnement : la référence sur 16 Go" },
  { name: "qwen3:14b", family: "Qwen3", params: 14, sizeGB: 9.3, uses: ["general", "reasoning", "code"], tools: true, thinking: true, tier: 4, ctx: 40, note: "Nettement meilleur en planification, demande 24 Go+" },
  { name: "qwen3:30b", family: "Qwen3 MoE", params: 3, totalParams: 30, sizeGB: 19, uses: ["general", "reasoning"], tools: true, thinking: true, tier: 4, ctx: 256, note: "MoE : qualité d'un gros modèle, vitesse d'un 3B" },
  { name: "qwen3:32b", family: "Qwen3", params: 32, sizeGB: 20, uses: ["general", "reasoning", "code"], tools: true, thinking: true, tier: 4, ctx: 40, note: "Haut de gamme dense, pour 48 Go+" },
  { name: "qwen3.5:4b", family: "Qwen3.5", params: 4, sizeGB: 4.0, uses: ["light", "general", "vision"], tools: true, thinking: true, vision: true, tier: 3, ctx: 256, note: "Petit modèle récent : outils, réflexion et images" },
  { name: "qwen3.5:9b", family: "Qwen3.5", params: 9, sizeGB: 7.6, uses: ["general", "reasoning", "vision"], tools: true, thinking: true, vision: true, tier: 4, ctx: 256, latest: true, note: "Génération récente, au niveau des anciens 30B : idéal sur 16 à 24 Go" },
  { name: "qwen3.5:27b", family: "Qwen3.5", params: 27, sizeGB: 20, uses: ["general", "reasoning", "code", "vision"], tools: true, thinking: true, vision: true, tier: 5, ctx: 256, note: "Dense récent, excellent chef d'équipe, pour 32 Go+" },
  { name: "qwen3.5:35b", family: "Qwen3.5 MoE", params: 3, totalParams: 35, sizeGB: 22, uses: ["general", "reasoning", "vision"], tools: true, thinking: true, vision: true, tier: 4, ctx: 256, note: "MoE récent : bonne qualité, très rapide, pour 32 Go+" },
  { name: "qwen3.6:27b", family: "Qwen3.6", params: 27, sizeGB: 19, uses: ["general", "reasoning", "code", "vision"], tools: true, thinking: true, vision: true, tier: 5, ctx: 256, note: "Dernière génération dense, fort en code et en agents, pour 32 Go+" },
  { name: "qwen3.6:35b", family: "Qwen3.6 MoE", params: 3, totalParams: 35, sizeGB: 23, uses: ["general", "reasoning", "code", "vision"], tools: true, thinking: true, vision: true, tier: 4, ctx: 256, latest: true, note: "MoE de dernière génération : code et agents rapides, pour 32 Go+" },
  { name: "llama3.2:3b", family: "Llama 3.2", params: 3, sizeGB: 2.0, uses: ["light"], tools: true, tier: 2, ctx: 128, latest: true, note: "Léger et rapide, bon en anglais" },
  { name: "llama3.1:8b", family: "Llama 3.1", params: 8, sizeGB: 4.9, uses: ["general"], tools: true, tier: 3, ctx: 128, latest: true, note: "Généraliste solide, appels d'outils fiables" },
  { name: "granite4:micro-h", family: "Granite 4", params: 3, sizeGB: 1.9, uses: ["light"], tools: true, tier: 2, ctx: 1024, note: "Hybride très économe en mémoire, appels d'outils simples" },
  { name: "gemma3:4b", family: "Gemma 3", params: 4, sizeGB: 3.4, uses: ["light", "vision"], vision: true, tier: 2, ctx: 128, latest: true, note: "Petit modèle qui comprend les images" },
  { name: "gemma3:12b", family: "Gemma 3", params: 12, sizeGB: 8.2, uses: ["general", "vision"], vision: true, tier: 3, ctx: 128, note: "Rédaction de qualité et vision, sans outils" },
  { name: "gemma3:27b", family: "Gemma 3", params: 27, sizeGB: 17, uses: ["general", "vision"], vision: true, tier: 4, ctx: 128, note: "Très bon rédacteur multilingue, pour 32 Go+" },
  { name: "gemma4:e4b", family: "Gemma 4", params: 4, totalParams: 8, sizeGB: 9.5, uses: ["light", "general", "vision"], tools: true, thinking: true, vision: true, tier: 3, ctx: 128, latest: true, note: "Gemma récent pour petites machines : outils, réflexion et images" },
  { name: "gemma4:26b", family: "Gemma 4 MoE", params: 4, totalParams: 26, sizeGB: 19, uses: ["general", "reasoning", "vision"], tools: true, thinking: true, vision: true, tier: 4, ctx: 256, note: "MoE rapide, bon rédacteur multilingue, pour 32 Go+" },
  { name: "gemma4:31b", family: "Gemma 4", params: 31, sizeGB: 20, uses: ["general", "reasoning", "vision"], tools: true, thinking: true, vision: true, tier: 5, ctx: 256, note: "Dense haut de gamme, rédaction et raisonnement, pour 32 Go+" },
  { name: "mistral-small3.2:24b", family: "Mistral Small", params: 24, sizeGB: 15, uses: ["general", "vision"], tools: true, vision: true, tier: 4, ctx: 128, latest: true, note: "Excellent en français, outils et vision" },
  { name: "gpt-oss:20b", family: "gpt-oss", params: 3.6, totalParams: 21, sizeGB: 14, uses: ["general", "reasoning"], tools: true, thinking: true, tier: 4, quant: "MXFP4", ctx: 128, latest: true, note: "MoE d'OpenAI, raisonnement et outils" },
  { name: "gpt-oss:120b", family: "gpt-oss", params: 5.1, totalParams: 117, sizeGB: 65, uses: ["general", "reasoning", "code"], tools: true, thinking: true, tier: 5, quant: "MXFP4", ctx: 128, note: "Grand MoE d'OpenAI, chef d'équipe de premier plan, pour 96 Go+" },
  { name: "phi4-mini:3.8b", family: "Phi-4", params: 3.8, sizeGB: 2.5, uses: ["light"], tools: true, tier: 2, ctx: 128, latest: true, note: "Compact, bon en raisonnement simple" },
  { name: "phi4:14b", family: "Phi-4", params: 14, sizeGB: 9.1, uses: ["reasoning"], tier: 3, ctx: 16, latest: true, note: "Raisonnement et maths, sans outils" },
  { name: "deepseek-r1:8b", family: "DeepSeek-R1", params: 8, sizeGB: 5.2, uses: ["reasoning"], thinking: true, tier: 3, ctx: 128, latest: true, note: "Raisonnement pas à pas, sans outils" },
  { name: "deepseek-r1:14b", family: "DeepSeek-R1", params: 14, sizeGB: 9.0, uses: ["reasoning"], thinking: true, tier: 3, ctx: 128, note: "Raisonnement plus poussé, sans outils" },
  { name: "qwen2.5-coder:7b", family: "Qwen2.5-Coder", params: 7, sizeGB: 4.7, uses: ["code"], tools: true, tier: 3, ctx: 32, latest: true, note: "Spécialiste du code, rapide" },
  { name: "qwen2.5-coder:14b", family: "Qwen2.5-Coder", params: 14, sizeGB: 9.0, uses: ["code"], tools: true, tier: 4, ctx: 32, note: "Code de meilleure qualité, 24 Go+" },
  { name: "qwen2.5-coder:32b", family: "Qwen2.5-Coder", params: 32, sizeGB: 20, uses: ["code"], tools: true, tier: 4, ctx: 32, note: "Codeur dense éprouvé, 48 Go+" },
  { name: "qwen3-coder:30b", family: "Qwen3-Coder MoE", params: 3.3, totalParams: 30.5, sizeGB: 19, uses: ["code"], tools: true, tier: 4, ctx: 256, latest: true, note: "Codeur agentique MoE : rapide et précis, pour 32 Go+" },
  { name: "devstral-small-2:24b", family: "Devstral", params: 24, sizeGB: 15, uses: ["code", "vision"], tools: true, vision: true, tier: 4, ctx: 384, latest: true, note: "Agent de code de Mistral : outils, gros dépôts, pour 24 Go+" },
  { name: "qwen2.5vl:7b", family: "Qwen2.5-VL", params: 7, sizeGB: 6.0, uses: ["vision"], vision: true, tier: 3, ctx: 125, latest: true, note: "Lecture de documents et d'images" },
  { name: "qwen3-vl:8b", family: "Qwen3-VL", params: 8, sizeGB: 6.2, uses: ["vision", "general"], tools: true, thinking: true, vision: true, tier: 3, ctx: 256, latest: true, note: "Vision avec outils : captures, documents, interfaces" },
  { name: "qwen3-embedding:0.6b", family: "Qwen3 Embedding", params: 0.6, sizeGB: 0.64, uses: ["embedding"], tier: 3, quant: "Q8_0", ctx: 32, note: "Embeddings multilingues légers" },
  { name: "qwen3-embedding:4b", family: "Qwen3 Embedding", params: 4, sizeGB: 2.5, uses: ["embedding"], tier: 4, ctx: 40, note: "Embeddings multilingues de haute qualité" },
  { name: "qwen3-embedding:8b", family: "Qwen3 Embedding", params: 7.6, sizeGB: 4.7, uses: ["embedding"], tier: 5, ctx: 40, latest: true, note: "Les meilleurs embeddings multilingues locaux, plus lents à indexer" },
  { name: "embeddinggemma:300m", family: "EmbeddingGemma", params: 0.3, sizeGB: 0.62, uses: ["embedding"], tier: 3, quant: "BF16", ctx: 2, latest: true, note: "Embeddings multilingues compacts, passages courts" },
  { name: "bge-m3", family: "BGE-M3", params: 0.57, sizeGB: 1.2, uses: ["embedding"], tier: 3, quant: "F16", ctx: 8, note: "Embeddings multilingues, longs documents" },
  { name: "nomic-embed-text", family: "Nomic", params: 0.14, sizeGB: 0.27, uses: ["embedding"], tier: 2, quant: "F16", ctx: 2, note: "Très léger, surtout anglais" },
];

const vllmRepo = (repo: string, format: HfFormat, sizeGB: number): HfSource => ({ kind: "huggingface", repo, format, sizeGB, vllm: true });
/**
 * Large models served by vLLM on NVIDIA GPUs (Hugging Face weights), for the roles of a GPU server: the presets of
 * scripts/hf-models. Repos, formats and sizes checked against the Hugging Face API (safetensors metadata), their
 * architectures against vLLM's registry; FP8 first, the lightest format every recent NVIDIA GPU serves.
 */
export const CURATED_HF: CatalogModel[] = [
  { name: "Qwen/Qwen3-235B-A22B-Instruct-2507", family: "Qwen3 MoE", publisher: "Qwen", params: 22, totalParams: 235, sizeGB: 236, uses: ["general", "reasoning", "code"], tools: true, tier: 5, quant: "FP8", ctx: 256, note: "Grand MoE de Qwen, chef d'équipe de premier plan sur serveur GPU (FP8 sur 4 à 8 GPU)", sources: [vllmRepo("Qwen/Qwen3-235B-A22B-Instruct-2507-FP8", "fp8", 236.4), vllmRepo("Qwen/Qwen3-235B-A22B-Instruct-2507", "bf16", 470.2)] },
  { name: "Qwen/Qwen3-Coder-480B-A35B-Instruct", family: "Qwen3-Coder MoE", publisher: "Qwen", params: 35, totalParams: 480, sizeGB: 482, uses: ["code"], tools: true, tier: 5, quant: "FP8", ctx: 256, note: "Codeur agentique géant de Qwen, pour un nœud GPU entier (FP8)", sources: [vllmRepo("Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8", "fp8", 482.1), vllmRepo("Qwen/Qwen3-Coder-480B-A35B-Instruct", "bf16", 960.3)] },
  { name: "Qwen/Qwen3-30B-A3B-Instruct-2507", family: "Qwen3 MoE", publisher: "Qwen", params: 3.3, totalParams: 30.5, sizeGB: 31, uses: ["general"], tools: true, tier: 4, quant: "FP8", ctx: 256, note: "MoE rapide et polyvalent, tient sur un seul GPU en FP8", sources: [vllmRepo("Qwen/Qwen3-30B-A3B-Instruct-2507-FP8", "fp8", 31.2), vllmRepo("Qwen/Qwen3-30B-A3B-Instruct-2507", "bf16", 61.1)] },
  { name: "zai-org/GLM-4.5", family: "GLM-4.5 MoE", publisher: "zai-org", params: 32, totalParams: 355, sizeGB: 361, uses: ["general", "reasoning", "code"], tools: true, thinking: true, tier: 5, quant: "FP8", ctx: 128, note: "Grand MoE de Z.ai, fort en agents et en code (FP8 sur 8 GPU)", sources: [vllmRepo("zai-org/GLM-4.5-FP8", "fp8", 360.8), vllmRepo("zai-org/GLM-4.5", "bf16", 716.7)] },
  { name: "zai-org/GLM-4.5-Air", family: "GLM-4.5 MoE", publisher: "zai-org", params: 12, totalParams: 106, sizeGB: 112, uses: ["general", "reasoning", "code"], tools: true, thinking: true, tier: 4, quant: "FP8", ctx: 128, note: "MoE compact de Z.ai : agents et code, 2 GPU en FP8", sources: [vllmRepo("zai-org/GLM-4.5-Air-FP8", "fp8", 112.4), vllmRepo("zai-org/GLM-4.5-Air", "bf16", 220.9)] },
  { name: "deepseek-ai/DeepSeek-V3.1", family: "DeepSeek-V3 MoE", publisher: "deepseek-ai", params: 37, totalParams: 671, sizeGB: 689, uses: ["general", "reasoning", "code"], tools: true, thinking: true, tier: 5, quant: "FP8", ctx: 128, note: "Très grand MoE hybride (réflexion à la demande), un nœud de 8 GPU de 141 Go ou deux nœuds", sources: [vllmRepo("deepseek-ai/DeepSeek-V3.1", "fp8", 688.6)] },
  { name: "moonshotai/Kimi-K2-Instruct", family: "Kimi K2 MoE", publisher: "moonshotai", params: 32, totalParams: 1026, sizeGB: 1029, uses: ["general", "code"], tools: true, tier: 5, quant: "FP8", ctx: 128, note: "MoE d'un trillion de paramètres, excellent en agents et en code : plusieurs nœuds", sources: [vllmRepo("moonshotai/Kimi-K2-Instruct", "fp8", 1028.9)] },
  { name: "meta-llama/Llama-3.3-70B-Instruct", family: "Llama 3.3", publisher: "meta-llama", params: 70, sizeGB: 73, uses: ["general"], tools: true, tier: 4, quant: "FP8", ctx: 128, gated: true, note: "Dense éprouvé, appels d'outils fiables, 1 à 2 GPU en FP8", sources: [vllmRepo("RedHatAI/Llama-3.3-70B-Instruct-FP8-dynamic", "fp8", 72.7), vllmRepo("meta-llama/Llama-3.3-70B-Instruct", "bf16", 141.1)] },
  { name: "mistralai/Devstral-Small-2507", family: "Devstral", publisher: "mistralai", params: 23.6, sizeGB: 47, uses: ["code"], tools: true, tier: 4, quant: "BF16", ctx: 128, note: "Agent de code de Mistral servi en BF16 sur un GPU", sources: [vllmRepo("mistralai/Devstral-Small-2507", "bf16", 47.1)] },
];

/** The curated core: checked tier, uses and roles. */
export const CURATED: CatalogModel[] = [...CATALOG, ...CURATED_HF];

// ---------------------------------------------------------------- extended catalogue

/** Commercial use allowed by the licence: "yes" permissive, "terms" under the licence's conditions (community licences), "no" research or non-commercial only. */
export type Commercial = "yes" | "terms" | "no";
const LICENSES: [RegExp, Commercial][] = [
  [/(^|-)nc(-|$)|non-?commercial|research|mrl|internal|academic|apple-amlr|exaone/, "no"],
  [/^(apache-2\.0|apache-license-2\.0|mit|bsd[\w.-]*|cc-by-4\.0|cc-by-sa-4\.0|cc0-1\.0|unlicense|isc|mpl-2\.0|artistic-2\.0|openmdw[\w.-]*|gpl[\w.-]*|lgpl[\w.-]*|agpl[\w.-]*)$/, "yes"],
  [/^(llama[\d.]*|gemma|qwen|tongyi-qianwen|deepseek|nvidia-[\w-]*license|nvidia-open-model-agreement|[\w-]*openrail[\w+.-]*|lfm[\d.]*|falcon[\w.-]*|minimax[\w.-]*|glm-4|modified-mit|kimi[\w.-]*)$/, "terms"],
];
/** Licence id (Hugging Face) -> commercial use; undefined when the licence is unknown or unusual. */
export const commercialOf = (license?: string): Commercial | undefined => (license ? LICENSES.find(([re]) => re.test(license.toLowerCase()))?.[1] : undefined);

/** Bytes per parameter of each format, to estimate a size the source does not give. */
const BYTES_PER_PARAM: Record<HfFormat | "ollama", number> = { bf16: 2, fp16: 2, fp32: 4, fp8: 1.05, int8: 1.05, nvfp4: 0.6, mxfp4: 0.55, awq: 0.6, gptq: 0.6, int4: 0.6, gguf: 0.6, ollama: 0.6 };
/**
 * Formats vLLM serves on any recent NVIDIA GPU, preferred first: FP8 (near-lossless, half of BF16), MXFP4 (gpt-oss's
 * native format), BF16, then the 4-bit integer quantisations. NVFP4 needs Blackwell GPUs: preferred there, else last.
 */
const VLLM_FORMATS: HfFormat[] = ["fp8", "mxfp4", "bf16", "fp16", "int8", "awq", "gptq", "int4", "fp32"];
const VLLM_FORMATS_BLACKWELL: HfFormat[] = ["nvfp4", ...VLLM_FORMATS];

/** Blackwell NVIDIA GPUs (B100/B200/B300, GB200/GB300, RTX 50xx, RTX PRO Blackwell) run NVFP4 natively. */
export const isBlackwell = (hw: Pick<Hardware, "gpus">) =>
  hw.gpus.some((g) => g.kind === "nvidia" && /\b(G?B[123]00|RTX 50\d0|Blackwell)\b/i.test(g.name));
export type SourceOptions = { nvfp4?: boolean };

export const sourceKey = (s: ModelSource) => (s.kind === "ollama" ? s.tag : s.repo).toLowerCase();
/** Every name a source answers to: its tag and aliases, or its repo. */
const sourceKeys = (s: ModelSource) => (s.kind === "ollama" ? [s.tag, ...(s.aliases ?? [])].map((x) => x.toLowerCase()) : [sourceKey(s)]);
const sourceSize = (s: ModelSource, params?: number) => s.sizeGB ?? (params ? Math.round(params * BYTES_PER_PARAM[s.kind === "ollama" ? "ollama" : s.format] * 10) / 10 : undefined);
/** A source vLLM can serve: safetensors weights whose architecture vLLM lists, or unknown (vllm undefined). */
export const vllmServable = (s: ModelSource): s is HfSource => s.kind === "huggingface" && s.format !== "gguf" && s.vllm !== false;

/** The source a backend would use: the Ollama tag; for vLLM the preferred format (VLLM_FORMATS order, the publisher's repo first); for llama.cpp a GGUF repo. */
export function sourceFor(sources: ModelSource[], backend: Backend, opts: SourceOptions = {}): ModelSource | undefined {
  if (backend === "ollama") return sources.find((s) => s.kind === "ollama");
  if (backend === "llamacpp") return sources.find((s) => s.kind === "huggingface" && s.format === "gguf");
  const served = sources.filter(vllmServable);
  const order = opts.nvfp4 ? VLLM_FORMATS_BLACKWELL : VLLM_FORMATS;
  const rank = (s: HfSource) => (order.includes(s.format) ? order.indexOf(s.format) : order.length);
  return [...served].sort((a, b) => rank(a) - rank(b))[0];
}

/** Backends that can run the model, from its sources. */
export function backendsOf(m: Pick<CatalogModel, "sources" | "name">): Backend[] {
  const sources = m.sources ?? [];
  if (!sources.length) return ["ollama"];
  return BACKENDS.filter((b) => sourceFor(sources, b));
}

/** Commands to get a source: `ollama pull` for an Ollama tag or a GGUF repo (Ollama reads hf.co/…), the hf-models helper for vLLM weights. */
export function commandsFor(s: ModelSource): string[] {
  if (s.kind === "ollama") return [`ollama pull ${s.tag}`];
  if (s.format === "gguf") return [`ollama pull hf.co/${s.repo}`];
  return [`python3 scripts/hf-models/hfmodels.py download ${s.repo}`, `python3 scripts/hf-models/hfmodels.py serve ${s.repo}`];
}

const yearOf = (d?: string) => (d ? Number(d.slice(0, 4)) || undefined : undefined);
type Facts = Pick<SyncedModel, "name" | "family" | "params" | "totalParams" | "caps" | "released">;

/**
 * Tier of a model nobody checked, deliberately conservative. Size (all parameters for MoE): < 1.5B → 1, < 5B → 2,
 * < 13B → 3, < 100B → 4, 100B+ → 5. Generation (release date): a 2024 model is capped at 4, an older one loses a
 * level and is capped at 3 (unknown date counts as 2024). Capabilities: without tool calls a model is capped at 4
 * (Millikin's agents work through tools). Embeddings: < 0.2B → 2, < 1B → 3, else 4. Popularity is left out (it
 * follows age and hype): it only breaks ties when sorting by quality.
 */
export function estimateTier(m: Facts & { sizeGB?: number }): number {
  const p = m.totalParams ?? m.params ?? (m.sizeGB ? m.sizeGB / 0.6 : 0);
  if (m.caps.includes("embedding")) return p < 0.2 ? 2 : p < 1 ? 3 : 4;
  let t = p < 1.5 ? 1 : p < 5 ? 2 : p < 13 ? 3 : p < 100 ? 4 : 5;
  const y = yearOf(m.released) ?? 2024;
  if (y <= 2023) t = Math.min(3, t - 1);
  else if (y === 2024) t = Math.min(4, t);
  if (!m.caps.includes("tools")) t = Math.min(4, t);
  return Math.max(1, Math.min(5, t));
}

/** Uses of a model nobody checked, from its capabilities, name and size. */
export function estimateUses(m: Facts): Use[] {
  if (m.caps.includes("embedding")) return ["embedding"];
  const n = `${m.name} ${m.family}`.toLowerCase();
  const p = m.totalParams ?? m.params ?? 0;
  const uses: Use[] = [];
  const code = /coder|codestral|devstral|starcoder|codegemma|codellama|deepcoder|codegeex|\bswe\b|-code\b/.test(n);
  if (!code) uses.push("general");
  if (code) uses.push("code");
  if (m.caps.includes("thinking") || /(^|[-_/ :])r1\b|reason|think|qwq|magistral/.test(n)) uses.push("reasoning");
  if (m.caps.includes("vision")) uses.push("vision");
  if (p > 0 && p <= 4.5) uses.push("light");
  return uses;
}

/** A synced model as a catalogue entry: primary source first (an Ollama tag, else the preferred vLLM format, else the first repo), estimated tier and uses. */
export function fromSynced(s: SyncedModel): CatalogModel {
  const primary = sourceFor(s.sources, "ollama") ?? sourceFor(s.sources, "vllm") ?? s.sources[0];
  const sizeGB = primary ? sourceSize(primary, s.totalParams ?? s.params) : undefined;
  const params = s.params ?? (sizeGB ? Math.round((sizeGB / 0.6) * 10) / 10 : 0);
  return {
    name: s.name,
    family: s.family,
    publisher: s.publisher || undefined,
    params,
    totalParams: s.totalParams && s.totalParams > params ? s.totalParams : undefined,
    sizeGB: sizeGB ?? 0,
    uses: estimateUses(s),
    // An embedding model's chat template may mention tools: it still never acts as an agent.
    tools: (s.caps.includes("tools") && !s.caps.includes("embedding")) || undefined,
    thinking: (s.caps.includes("thinking") && !s.caps.includes("embedding")) || undefined,
    vision: s.caps.includes("vision") || undefined,
    tier: estimateTier({ ...s, sizeGB }),
    quant: primary?.kind === "ollama" ? primary.quant : primary?.format.toUpperCase(),
    ctx: s.ctx ?? 0,
    latest: s.latest,
    note: s.note ?? "",
    sources: primary ? [primary, ...s.sources.filter((x) => x !== primary)] : s.sources,
    license: s.license,
    commercial: commercialOf(s.license),
    gated: s.gated,
    released: s.released,
    downloads: s.downloads,
    likes: s.likes,
    pulls: s.pulls,
    estimated: true,
  };
}

/**
 * Curated core + extended catalogue. A curated model keeps its checked fields and gains the sources, licence and
 * popularity of the synced entry that carries the same tag or repo; every other synced model is added, estimated.
 * Models without any size (nothing to judge memory on) are left out.
 */
export function mergeCatalog(synced: SyncedModel[] = [], curated: CatalogModel[] = CURATED): CatalogModel[] {
  const bySource = new Map<string, SyncedModel>();
  for (const s of synced) for (const k of [s.name.toLowerCase(), ...s.sources.flatMap(sourceKeys)]) if (!bySource.has(k)) bySource.set(k, s);
  const used = new Set<SyncedModel>();
  const core = curated.map((c): CatalogModel => {
    const own = c.sources ?? [{ kind: "ollama", tag: c.name, sizeGB: c.sizeGB, quant: c.quant ?? "Q4_K_M" }];
    const s = [c.name.toLowerCase(), ...own.map(sourceKey)].map((k) => bySource.get(k)).find((x) => x && !used.has(x));
    if (!s) return { ...c, sources: own, commercial: c.commercial ?? commercialOf(c.license) };
    used.add(s);
    const keys = new Set(own.map(sourceKey));
    // The synced copy of a curated tag (same tag or an alias) brings its quantisation variants and aliases.
    const twinOf = (o: ModelSource) => s.sources.find((x) => sourceKeys(x).includes(sourceKey(o)));
    const ownWithVariants = own.map((o) => {
      const twin = twinOf(o);
      if (twin?.kind !== "ollama" || o.kind !== "ollama") return o;
      keys.add(sourceKey(twin));
      const aliases = [twin.tag, ...(twin.aliases ?? [])].filter((a) => a !== o.tag);
      return { ...o, variants: twin.variants, aliases: aliases.length ? aliases : undefined };
    });
    const license = c.license ?? s.license;
    return {
      ...c,
      sources: [...ownWithVariants, ...s.sources.filter((x) => !keys.has(sourceKey(x)))],
      publisher: c.publisher ?? (s.publisher || undefined),
      license,
      commercial: c.commercial ?? commercialOf(license),
      gated: c.gated ?? s.gated,
      released: c.released ?? s.released,
      downloads: s.downloads,
      likes: s.likes,
      pulls: s.pulls,
    };
  });
  return [...core, ...synced.filter((s) => !used.has(s)).map(fromSynced).filter((m) => m.sizeGB > 0 && m.params > 0)];
}

/**
 * The catalogue as one backend sees it: models it can run, each sized on the source that backend would use
 * (sourceFor), that source first. Other models are left out.
 */
export function forBackend(list: CatalogModel[], backend: Backend, opts: SourceOptions = {}): CatalogModel[] {
  return list.flatMap((m) => {
    const sources = m.sources ?? [{ kind: "ollama", tag: m.name, sizeGB: m.sizeGB, quant: m.quant }];
    const s = sourceFor(sources, backend, opts);
    if (!s) return [];
    const sizeGB = sourceSize(s, m.totalParams ?? m.params) ?? m.sizeGB;
    return [{ ...m, sizeGB, quant: s.kind === "ollama" ? (s.quant ?? m.quant) : s.format.toUpperCase(), sources: [s, ...sources.filter((x) => x !== s)] }];
  });
}

export type Fit = "smooth" | "tight" | "too_big";
export type Assessment = CatalogModel & { needGB: number; fit: Fit; tokensPerSec?: number; installed: boolean };

/** Memory needed at runtime: weights + runtime overhead + KV cache for the context. */
export function memoryNeeded(m: CatalogModel, numCtx: number) {
  if (m.uses.includes("embedding")) return m.sizeGB * 1.2 + 0.2;
  const kvAt16k = 0.5 + 0.15 * (m.totalParams ? Math.min(m.totalParams, 32) * 0.5 : m.params);
  return m.sizeGB * 1.1 + 0.4 + kvAt16k * (numCtx / 16384);
}

const bare = (name: string) => name.replace(/:latest$/, "");
/** Names an installed copy of the model can have: its tag, the bare family name when the tag is `latest`, its other Ollama tags and GGUF repos pulled from hf.co. */
const aliases = (m: CatalogModel) => {
  const own = m.latest ? [m.name, m.name.split(":")[0]] : [bare(m.name)];
  const more = (m.sources ?? []).flatMap((s) => (s.kind === "ollama" ? [s.tag, ...(s.aliases ?? [])].map(bare) : s.format === "gguf" ? [`hf.co/${s.repo}`.toLowerCase()] : []));
  return [...new Set([...own, ...more])];
};
const isInstalled = (m: CatalogModel, have: Set<string>) => aliases(m).some((a) => have.has(a) || (a.startsWith("hf.co/") && [...have].some((h) => h.toLowerCase().startsWith(a))));

/** Each model of the catalogue (the curated Ollama core by default) judged for this machine. */
export function assess(hw: Hardware, numCtx: number, installed: string[], catalog: CatalogModel[] = CATALOG): Assessment[] {
  const have = new Set(installed.map(bare));
  return catalog.map((m) => {
    const needGB = memoryNeeded(m, numCtx);
    const fit: Fit = needGB <= hw.modelMemoryGB * 0.85 ? "smooth" : needGB <= hw.modelMemoryGB ? "tight" : "too_big";
    // Each generated token reads the active weights once: speed ≈ bandwidth / active size (×0.6 for real-world efficiency).
    const activeGB = m.totalParams ? m.sizeGB * (m.params / m.totalParams) : m.sizeGB;
    const tokensPerSec = m.uses.includes("embedding") ? undefined : Math.round((hw.bandwidthGBs / Math.max(0.3, activeGB)) * 0.6);
    return { ...m, needGB: Math.round(needGB * 10) / 10, fit, tokensPerSec, installed: isInstalled(m, have) };
  });
}

/** Quality order: the tier first, then the size (all parameters, capped so a tier always wins) within a tier. */
const quality = (m: CatalogModel) => m.tier * 1000 + Math.min(m.totalParams ?? m.params, 999);
/** Popularity across sources: Hugging Face downloads (30 days, ×12 for a year) and likes, Ollama pulls (all time), on a log scale. */
export const popularity = (m: CatalogModel) => Math.log10(1 + (m.downloads ?? 0) * 12 + (m.likes ?? 0) * 100 + (m.pulls ?? 0));
/** Checked models before estimated ones, whatever their score: recommendations only fall back on estimates. */
const curatedFirst = (a: CatalogModel, b: CatalogModel) => Number(!!a.estimated) - Number(!!b.estimated);

/** For each use: the best model that runs smoothly (best quality, tools preferred for agents, checked models first), a lighter one and a more ambitious one. */
export function recommend(list: Assessment[]) {
  const score = (m: Assessment) => quality(m) + (m.tools ? 2 : 0);
  const byScore = (a: Assessment, b: Assessment) => curatedFirst(a, b) || score(b) - score(a);
  return ALL_USES.map((use) => {
    const forUse = list.filter((m) => m.uses.includes(use));
    const smooth = forUse.filter((m) => m.fit === "smooth").sort(byScore);
    const best = smooth[0];
    const lighter = smooth.filter((m) => m !== best && !m.estimated).sort((a, b) => (b.tokensPerSec ?? 0) - (a.tokensPerSec ?? 0))[0];
    const ambitious = forUse.filter((m) => m.fit === "tight").sort(byScore)[0];
    return { use, best: best?.name, lighter: lighter?.name, ambitious: ambitious?.name };
  });
}

// ---------------------------------------------------------------- library

/** Millikin roles: first contact (plans, delegates, decides), builder (writes code with tools), reviewer, RAG embeddings. */
export type Role = "lead" | "builder" | "reviewer" | "embedding";
export const ROLES: Role[] = ["lead", "builder", "reviewer", "embedding"];

/** Measured generation speeds (tokens/s) by model name, from the speed test of the Machine page. */
export type MeasuredSpeeds = Record<string, number>;

export type LibraryModel = Assessment & {
  quant: string;
  roles: Role[];
  /** Backends that can run it (an Ollama tag, vLLM-servable weights, a GGUF repo for llama.cpp). */
  backends: Backend[];
  /** Estimated from the memory bandwidth (assess); `tokensPerSec` is the measured speed when there is one, else this. */
  estimatedTokensPerSec?: number;
  measuredTokensPerSec?: number;
  speedSource?: "measured" | "estimated";
};

const isCoder = (m: CatalogModel) => m.uses.includes("code") && !m.uses.includes("general");

/**
 * Roles a model suits. Agents act through tool calls, so every agent role needs tools. A first contact plans
 * and talks to people: tier 3+, not a code specialist. A builder writes code: tier 2+ with code or general use.
 * A reviewer checks the work (reads files, runs tests): tier 3+, reasoning, thinking or code.
 */
export function rolesOf(m: CatalogModel): Role[] {
  if (m.uses.includes("embedding")) return ["embedding"];
  if (!m.tools) return [];
  const roles: Role[] = [];
  if (m.tier >= 3 && !isCoder(m)) roles.push("lead");
  if (m.tier >= 2 && (m.uses.includes("code") || m.uses.includes("general"))) roles.push("builder");
  if (m.tier >= 3 && (m.thinking || m.uses.includes("reasoning") || m.uses.includes("code"))) roles.push("reviewer");
  return roles;
}

/**
 * The catalogue judged for this machine, with roles and backends, and the measured speed in place of the estimate
 * when there is one. `catalog` defaults to the curated Ollama core; pass mergeCatalog(…) for the whole library.
 * `backend` keeps the models that backend runs, sized on the source it would use (forBackend).
 */
export function library(hw: Hardware, numCtx: number, installed: string[], measured: MeasuredSpeeds = {}, catalog: CatalogModel[] = CATALOG, backend?: Backend): LibraryModel[] {
  const speeds = new Map(Object.entries(measured).map(([k, v]) => [bare(k), v]));
  return assess(hw, numCtx, installed, backend ? forBackend(catalog, backend, { nvfp4: isBlackwell(hw) }) : catalog).map((m) => {
    const real = m.uses.includes("embedding") ? undefined : aliases(m).map((a) => speeds.get(a)).find((v) => v !== undefined);
    return {
      ...m,
      quant: m.quant ?? "Q4_K_M",
      roles: rolesOf(m),
      backends: backendsOf(m),
      estimatedTokensPerSec: m.tokensPerSec,
      measuredTokensPerSec: real,
      tokensPerSec: real ?? m.tokensPerSec,
      speedSource: real !== undefined ? "measured" : m.tokensPerSec !== undefined ? "estimated" : undefined,
    };
  });
}

export type LibrarySort = "quality" | "speed" | "size" | "popularity" | "recent" | "params";
export const LIBRARY_SORTS: LibrarySort[] = ["quality", "speed", "size", "popularity", "recent", "params"];
export type LibraryFilter = {
  profile?: Use;
  role?: Role;
  fits?: boolean;
  installed?: boolean;
  maxGB?: number;
  sort?: LibrarySort;
  /** Words that must all appear in the name, family, publisher, note or a source (tag, repo). */
  q?: string;
  source?: SourceKind;
  backend?: Backend;
  publisher?: string;
  /** true: commercial use allowed ("yes" or "terms"); false: not allowed or unknown. */
  commercial?: boolean;
  caps?: Cap[];
  /** Bounds on the parameters (billions, all parameters for MoE). */
  minParams?: number;
  maxParams?: number;
  /** true: checked models only; false: estimated ones only. */
  curated?: boolean;
};

/** Capabilities of a catalogue entry. */
export const capsOf = (m: CatalogModel): Cap[] =>
  [m.tools && "tools", m.thinking && "thinking", m.vision && "vision", m.uses.includes("embedding") && "embedding"].filter((c): c is Cap => !!c);

const haystack = (m: CatalogModel) => [m.name, m.family, m.publisher, m.note, ...(m.sources ?? []).map((s) => (s.kind === "ollama" ? s.tag : s.repo))].join(" ").toLowerCase();

/** fits: true keeps the models that fit (smooth or tight), false the ones that do not; maxGB caps the memory needed. Catalogue order unless sorted. */
export function filterLibrary<T extends LibraryModel>(list: T[], f: LibraryFilter = {}): T[] {
  const words = (f.q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const out = list.filter((m) => {
    const p = m.totalParams ?? m.params;
    return (
      (!f.profile || m.uses.includes(f.profile)) &&
      (!f.role || m.roles.includes(f.role)) &&
      (f.fits === undefined || (m.fit !== "too_big") === f.fits) &&
      (f.installed === undefined || m.installed === f.installed) &&
      (f.maxGB === undefined || m.needGB <= f.maxGB) &&
      (!words.length || words.every((w) => haystack(m).includes(w))) &&
      (!f.source || (m.sources ?? [{ kind: "ollama" }]).some((s) => s.kind === f.source)) &&
      (!f.backend || m.backends.includes(f.backend)) &&
      (!f.publisher || (m.publisher ?? "").toLowerCase() === f.publisher.toLowerCase()) &&
      (f.commercial === undefined || (m.commercial === "yes" || m.commercial === "terms") === f.commercial) &&
      (!f.caps?.length || f.caps.every((c) => capsOf(m).includes(c))) &&
      (f.minParams === undefined || p >= f.minParams) &&
      (f.maxParams === undefined || p <= f.maxParams) &&
      (f.curated === undefined || !m.estimated === f.curated)
    );
  });
  if (f.sort === "quality") out.sort((a, b) => quality(b) - quality(a) || popularity(b) - popularity(a));
  else if (f.sort === "speed") out.sort((a, b) => (b.tokensPerSec ?? -1) - (a.tokensPerSec ?? -1) || a.sizeGB - b.sizeGB);
  else if (f.sort === "size") out.sort((a, b) => a.sizeGB - b.sizeGB || quality(b) - quality(a));
  else if (f.sort === "popularity") out.sort((a, b) => popularity(b) - popularity(a));
  else if (f.sort === "recent") out.sort((a, b) => (b.released ?? "").localeCompare(a.released ?? "") || quality(b) - quality(a));
  else if (f.sort === "params") out.sort((a, b) => (b.totalParams ?? b.params) - (a.totalParams ?? a.params));
  return out;
}

export type LibraryPage<T> = { items: T[]; total: number; page: number; pageSize: number; pages: number };
/** One page (1-based) of a filtered list; the page is clamped to the last one. */
export function pageOf<T>(list: T[], page = 1, pageSize = 50): LibraryPage<T> {
  const size = Math.max(1, Math.min(200, Math.floor(pageSize) || 50));
  const pages = Math.max(1, Math.ceil(list.length / size));
  const p = Math.max(1, Math.min(pages, Math.floor(page) || 1));
  return { items: list.slice((p - 1) * size, p * size), total: list.length, page: p, pageSize: size, pages };
}

export type LibraryFacets = { publishers: [string, number][]; sources: Record<SourceKind, number>; backends: Record<Backend, number>; curated: number; estimated: number };
/** Counts for the filter controls: publishers (most models first), sources, backends, checked vs estimated. */
export function facetsOf(list: LibraryModel[]): LibraryFacets {
  const pubs = new Map<string, number>();
  for (const m of list) if (m.publisher) pubs.set(m.publisher, (pubs.get(m.publisher) ?? 0) + 1);
  const count = (pred: (m: LibraryModel) => boolean) => list.filter(pred).length;
  return {
    publishers: [...pubs].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
    sources: { ollama: count((m) => (m.sources ?? [{ kind: "ollama" }]).some((s) => s.kind === "ollama")), huggingface: count((m) => !!m.sources?.some((s) => s.kind === "huggingface")) },
    backends: Object.fromEntries(BACKENDS.map((b) => [b, count((m) => m.backends.includes(b))])) as Record<Backend, number>,
    curated: count((m) => !m.estimated),
    estimated: count((m) => !!m.estimated),
  };
}

// How much each role values a model, and the slowest speed (tokens/s) at which it stays usable for it.
const ROLE_SCORE: Record<Role, (m: LibraryModel) => number> = {
  lead: (m) => quality(m) + (m.thinking ? 300 : 0) + (m.uses.includes("reasoning") ? 200 : 0),
  builder: (m) => quality(m) + (m.uses.includes("code") ? 400 : 0) + Math.min(m.tokensPerSec ?? 0, 60) * 10,
  reviewer: (m) => quality(m) + (m.thinking || m.uses.includes("reasoning") ? 300 : 0) + (m.uses.includes("code") ? 200 : 0),
  embedding: (m) => quality(m),
};
const MIN_SPEED: Record<Role, number> = { lead: 10, builder: 15, reviewer: 8, embedding: 0 };

/** `estimated`: no checked model qualified, this pick comes from the extended catalogue (heuristic tier). */
export type RolePick = { name: string; why: string; estimated?: boolean };
export type RoleRecommendation = {
  role: Role;
  /** Best model for the role that runs smoothly (and fast enough) on this machine. */
  best?: RolePick;
  /** At most 80 % of the memory of `best` (so usually faster), for quick iterations or a busy machine. */
  lighter?: RolePick;
  /** A tier above `best` but tight in memory or slow: worth it with a smaller context or some patience. */
  ambitious?: RolePick;
  /** Best model already installed that can hold the role and fits, to use without downloading anything. */
  installed?: string;
};

const gbText = (n: number) => `${n < 10 ? n.toFixed(1) : Math.round(n)} Go`;
const capsText = (m: LibraryModel) => [m.tools && "outils", m.thinking && "réflexion", m.vision && "images", m.uses.includes("code") && "code"].filter(Boolean).join(" + ");
const speedText = (m: LibraryModel) => (m.tokensPerSec ? `≈ ${m.tokensPerSec} tok/s ${m.speedSource === "measured" ? "mesurés" : "estimés"}` : "");
const why = (m: LibraryModel, lead: string) => [lead, `niveau ${m.tier}/5${m.estimated ? " (estimé)" : ""}`, capsText(m), speedText(m), `${gbText(m.needGB)} en mémoire`].filter(Boolean).join(" · ");
const pick = (m: LibraryModel | undefined, lead: string): RolePick | undefined => m && { name: m.name, why: why(m, lead), ...(m.estimated ? { estimated: true } : {}) };

/**
 * Model choice for each Millikin role on this machine.
 * Returns one entry per role, in ROLES order (lead, builder, reviewer, embedding):
 * `{ role, best?: { name, why, estimated? }, lighter?, ambitious?, installed?: string }`
 * where `why` is a short French justification (quality tier, capabilities, speed, memory). A field is absent
 * when no catalogue model qualifies; `installed` is the best installed candidate that fits. Estimated models
 * are only picked when no checked model can hold the role on this machine; `backend` keeps the models that backend runs (build the list with
 * library(…, backend) so memory refers to that backend's source).
 */
export function recommendForRoles(list: LibraryModel[], backend?: Backend): RoleRecommendation[] {
  const pool = backend ? list.filter((m) => m.backends.includes(backend)) : list;
  return ROLES.map((role) => {
    const score = ROLE_SCORE[role];
    const byScore = (a: LibraryModel, b: LibraryModel) => curatedFirst(a, b) || score(b) - score(a);
    const all = pool.filter((m) => m.roles.includes(role));
    // Checked models only as soon as one can hold the role here; estimated ones are a fallback, never a neighbour.
    const checked = all.filter((m) => !m.estimated && m.fit !== "too_big");
    const candidates = checked.length ? all.filter((m) => !m.estimated) : all;
    const fastEnough = (m: LibraryModel) => m.tokensPerSec === undefined || m.tokensPerSec >= MIN_SPEED[role];
    const smooth = candidates.filter((m) => m.fit === "smooth").sort(byScore);
    const best = smooth.find(fastEnough) ?? smooth[0];
    // Lighter: at most 80 % of the memory of `best`, still fast enough for the role.
    const lighter = best && smooth.filter((m) => m !== best && m.needGB <= best.needGB * 0.8 && fastEnough(m)).sort(byScore)[0];
    const ambitious = candidates
      .filter((m) => m !== best && m.fit !== "too_big" && (!best || m.tier > best.tier))
      .sort(byScore)[0];
    const installed = all.filter((m) => m.installed && m.fit !== "too_big").sort(byScore)[0];
    return {
      role,
      best: pick(best, "meilleur choix fluide"),
      lighter: pick(lighter, "plus léger"),
      ambitious: ambitious && pick(ambitious, ambitious.fit === "tight" ? "meilleur mais serré en mémoire" : "meilleur mais plus lent"),
      installed: installed?.name,
    };
  });
}

export type MissingModel = {
  name: string;
  /** Download size (GB) and memory needed at the current context. */
  sizeGB: number;
  needGB: number;
  fit: Fit;
  /** Roles and slots (best, lighter, ambitious) for which it is recommended. */
  for: { role: Role; pick: "best" | "lighter" | "ambitious" }[];
  /** Command to install it (from its first source); Millikin only pulls after the user confirms. */
  pull: string;
};

/** Recommended models (recommendForRoles) not installed yet, without duplicates, in role order. */
export function missingForRoles(list: LibraryModel[], backend?: Backend): MissingModel[] {
  const byName = new Map(list.map((m) => [m.name, m]));
  const out = new Map<string, MissingModel>();
  for (const r of recommendForRoles(list, backend))
    for (const slot of ["best", "lighter", "ambitious"] as const) {
      const m = r[slot] && byName.get(r[slot].name);
      if (!m || m.installed) continue;
      const first = m.sources?.[0];
      const entry = out.get(m.name) ?? { name: m.name, sizeGB: m.sizeGB, needGB: m.needGB, fit: m.fit, for: [], pull: first ? commandsFor(first)[0] : `ollama pull ${m.name}` };
      entry.for.push({ role: r.role, pick: slot });
      out.set(m.name, entry);
    }
  return [...out.values()];
}
