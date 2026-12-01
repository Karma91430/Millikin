// Model library: the Ollama models Millikin knows, with their profiles, size, expected quality and the
// roles they suit, judged against one machine. Pure functions without Node imports, so the interface can
// filter and sort on its own; hardware detection stays in machine.ts, which re-exports this module.
import type { Hardware } from "./machine";

// ---------------------------------------------------------------- catalogue

export type Use = "general" | "code" | "reasoning" | "vision" | "light" | "embedding";
export const ALL_USES: Use[] = ["general", "code", "reasoning", "vision", "light", "embedding"];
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

export type Fit = "smooth" | "tight" | "too_big";
export type Assessment = CatalogModel & { needGB: number; fit: Fit; tokensPerSec?: number; installed: boolean };

/** Memory needed at runtime: weights + runtime overhead + KV cache for the context. */
export function memoryNeeded(m: CatalogModel, numCtx: number) {
  if (m.uses.includes("embedding")) return m.sizeGB * 1.2 + 0.2;
  const kvAt16k = 0.5 + 0.15 * (m.totalParams ? Math.min(m.totalParams, 32) * 0.5 : m.params);
  return m.sizeGB * 1.1 + 0.4 + kvAt16k * (numCtx / 16384);
}

const bare = (name: string) => name.replace(/:latest$/, "");
/** Names an installed copy of the model can have: its tag, and the bare family name when the tag is `latest`. */
const aliases = (m: CatalogModel) => (m.latest ? [m.name, m.name.split(":")[0]] : [bare(m.name)]);

export function assess(hw: Hardware, numCtx: number, installed: string[]): Assessment[] {
  const have = new Set(installed.map(bare));
  return CATALOG.map((m) => {
    const needGB = memoryNeeded(m, numCtx);
    const fit: Fit = needGB <= hw.modelMemoryGB * 0.85 ? "smooth" : needGB <= hw.modelMemoryGB ? "tight" : "too_big";
    // Each generated token reads the active weights once: speed ≈ bandwidth / active size (×0.6 for real-world efficiency).
    const activeGB = m.totalParams ? m.sizeGB * (m.params / m.totalParams) : m.sizeGB;
    const tokensPerSec = m.uses.includes("embedding") ? undefined : Math.round((hw.bandwidthGBs / Math.max(0.3, activeGB)) * 0.6);
    return { ...m, needGB: Math.round(needGB * 10) / 10, fit, tokensPerSec, installed: aliases(m).some((a) => have.has(a)) };
  });
}

/** Quality order: the tier first, then the size (all parameters) within a tier. */
const quality = (m: CatalogModel) => m.tier * 1000 + (m.totalParams ?? m.params);

/** For each use: the best model that runs smoothly (best quality, tools preferred for agents), a lighter one and a more ambitious one. */
export function recommend(list: Assessment[]) {
  const score = (m: Assessment) => quality(m) + (m.tools ? 2 : 0);
  return ALL_USES.map((use) => {
    const forUse = list.filter((m) => m.uses.includes(use));
    const smooth = forUse.filter((m) => m.fit === "smooth").sort((a, b) => score(b) - score(a));
    const best = smooth[0];
    const lighter = smooth.filter((m) => m !== best).sort((a, b) => (b.tokensPerSec ?? 0) - (a.tokensPerSec ?? 0))[0];
    const ambitious = forUse.filter((m) => m.fit === "tight").sort((a, b) => score(b) - score(a))[0];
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

/** The whole catalogue judged for this machine, with roles, and the measured speed in place of the estimate when there is one. */
export function library(hw: Hardware, numCtx: number, installed: string[], measured: MeasuredSpeeds = {}): LibraryModel[] {
  const speeds = new Map(Object.entries(measured).map(([k, v]) => [bare(k), v]));
  return assess(hw, numCtx, installed).map((m) => {
    const real = m.uses.includes("embedding") ? undefined : aliases(m).map((a) => speeds.get(a)).find((v) => v !== undefined);
    return {
      ...m,
      quant: m.quant ?? "Q4_K_M",
      roles: rolesOf(m),
      estimatedTokensPerSec: m.tokensPerSec,
      measuredTokensPerSec: real,
      tokensPerSec: real ?? m.tokensPerSec,
      speedSource: real !== undefined ? "measured" : m.tokensPerSec !== undefined ? "estimated" : undefined,
    };
  });
}

export type LibrarySort = "quality" | "speed" | "size";
export type LibraryFilter = { profile?: Use; role?: Role; fits?: boolean; installed?: boolean; maxGB?: number; sort?: LibrarySort };

/** fits: true keeps the models that fit (smooth or tight), false the ones that do not; maxGB caps the memory needed. Catalogue order unless sorted. */
export function filterLibrary<T extends LibraryModel>(list: T[], f: LibraryFilter = {}): T[] {
  const out = list.filter(
    (m) =>
      (!f.profile || m.uses.includes(f.profile)) &&
      (!f.role || m.roles.includes(f.role)) &&
      (f.fits === undefined || (m.fit !== "too_big") === f.fits) &&
      (f.installed === undefined || m.installed === f.installed) &&
      (f.maxGB === undefined || m.needGB <= f.maxGB),
  );
  if (f.sort === "quality") out.sort((a, b) => quality(b) - quality(a));
  else if (f.sort === "speed") out.sort((a, b) => (b.tokensPerSec ?? -1) - (a.tokensPerSec ?? -1) || a.sizeGB - b.sizeGB);
  else if (f.sort === "size") out.sort((a, b) => a.sizeGB - b.sizeGB || quality(b) - quality(a));
  return out;
}

// How much each role values a model, and the slowest speed (tokens/s) at which it stays usable for it.
const ROLE_SCORE: Record<Role, (m: LibraryModel) => number> = {
  lead: (m) => quality(m) + (m.thinking ? 300 : 0) + (m.uses.includes("reasoning") ? 200 : 0),
  builder: (m) => quality(m) + (m.uses.includes("code") ? 400 : 0) + Math.min(m.tokensPerSec ?? 0, 60) * 10,
  reviewer: (m) => quality(m) + (m.thinking || m.uses.includes("reasoning") ? 300 : 0) + (m.uses.includes("code") ? 200 : 0),
  embedding: (m) => quality(m),
};
const MIN_SPEED: Record<Role, number> = { lead: 10, builder: 15, reviewer: 8, embedding: 0 };

export type RolePick = { name: string; why: string };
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
const why = (m: LibraryModel, lead: string) => [lead, `niveau ${m.tier}/5`, capsText(m), speedText(m), `${gbText(m.needGB)} en mémoire`].filter(Boolean).join(" · ");

/**
 * Model choice for each Millikin role on this machine.
 * Returns one entry per role, in ROLES order (lead, builder, reviewer, embedding):
 * `{ role, best?: { name, why }, lighter?: { name, why }, ambitious?: { name, why }, installed?: string }`
 * where `why` is a short French justification (quality tier, capabilities, speed, memory). A field is absent
 * when no catalogue model qualifies; `installed` is the best installed candidate that fits.
 */
export function recommendForRoles(list: LibraryModel[]): RoleRecommendation[] {
  return ROLES.map((role) => {
    const score = ROLE_SCORE[role];
    const byScore = (a: LibraryModel, b: LibraryModel) => score(b) - score(a);
    const candidates = list.filter((m) => m.roles.includes(role));
    const fastEnough = (m: LibraryModel) => m.tokensPerSec === undefined || m.tokensPerSec >= MIN_SPEED[role];
    const smooth = candidates.filter((m) => m.fit === "smooth").sort(byScore);
    const best = smooth.find(fastEnough) ?? smooth[0];
    // Lighter: at most 80 % of the memory of `best`, still fast enough for the role.
    const lighter = best && smooth.filter((m) => m !== best && m.needGB <= best.needGB * 0.8 && fastEnough(m)).sort(byScore)[0];
    const ambitious = candidates
      .filter((m) => m !== best && m.fit !== "too_big" && (!best || m.tier > best.tier))
      .sort(byScore)[0];
    const installed = candidates.filter((m) => m.installed && m.fit !== "too_big").sort(byScore)[0];
    return {
      role,
      best: best && { name: best.name, why: why(best, "meilleur choix fluide") },
      lighter: lighter && { name: lighter.name, why: why(lighter, "plus léger") },
      ambitious: ambitious && { name: ambitious.name, why: why(ambitious, ambitious.fit === "tight" ? "meilleur mais serré en mémoire" : "meilleur mais plus lent") },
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
  /** Command to install it; Millikin only pulls after the user confirms. */
  pull: string;
};

/** Recommended models (recommendForRoles) not installed yet, without duplicates, in role order. */
export function missingForRoles(list: LibraryModel[]): MissingModel[] {
  const byName = new Map(list.map((m) => [m.name, m]));
  const out = new Map<string, MissingModel>();
  for (const r of recommendForRoles(list))
    for (const pick of ["best", "lighter", "ambitious"] as const) {
      const m = r[pick] && byName.get(r[pick].name);
      if (!m || m.installed) continue;
      const entry = out.get(m.name) ?? { name: m.name, sizeGB: m.sizeGB, needGB: m.needGB, fit: m.fit, for: [], pull: `ollama pull ${m.name}` };
      entry.for.push({ role: r.role, pick });
      out.set(m.name, entry);
    }
  return [...out.values()];
}
