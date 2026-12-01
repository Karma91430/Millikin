// Checks the extended model catalogue: parsers of the public sources on recorded extracts (scripts/fixtures/
// model-catalog, no network), merge of the curated core with the synced models, estimated tiers, filters, search,
// pagination, backends and the server loader (synced copy over the snapshot). Needs Node 22.18+ (runs the
// TypeScript of src/lib directly). Usage: node scripts/test-catalog.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const fixture = (name) => fs.readFileSync(path.join(root, "scripts/fixtures/model-catalog", name), "utf8");
// src/lib imports its siblings without extension (bundler style): resolve them to the .ts files.
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (e) {
      if (specifier.startsWith(".")) return next(`${specifier}.ts`, context);
      throw e;
    }
  },
});
process.env.MILLIKIN_ROOT = root;

const lib = await import("../src/lib/modelLibrary.ts");
const sync = await import("../src/lib/modelCatalogSync.ts");
const { loadCatalog, SNAPSHOT_FILE } = await import("../src/lib/modelCatalog.ts");
const { CATALOG, CURATED, commandsFor, commercialOf, estimateTier, facetsOf, filterLibrary, forBackend, library, mergeCatalog, missingForRoles, pageOf, recommendForRoles } = lib;

let checks = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  checks++;
};
const machine = (memGB, bandwidthGBs, acceleration = "metal") => ({ os: "test", arch: "arm64", cpu: "test", cores: 8, ramGB: memGB, freeRamGB: memGB / 2, unified: acceleration === "metal", gpus: [], modelMemoryGB: memGB, bandwidthGBs, acceleration });
const MAC18 = machine(12, 150);
const MAC64 = machine(48, 400);
const DGX = machine(589, 3000, "cuda"); // 8 × 80 GB at 92 %

// ---------------------------------------------------------------- Ollama parsers
const families = sync.parseOllamaLibrary(fixture("ollama-library.html"));
const qwen3 = families.find((f) => f.family === "qwen3");
ok(families.length === 4, "four families in the library extract");
ok(qwen3 && qwen3.caps.includes("tools") && qwen3.caps.includes("thinking") && qwen3.sizes.includes("8b") && qwen3.pulls > 1e6 && /^\d{4}-\d{2}-\d{2}$/.test(qwen3.updated), "qwen3 family: badges, pulls, date");
ok(families.find((f) => f.family === "nomic-embed-text").caps.includes("embedding"), "embedding badge");
ok(families.find((f) => f.family === "deepseek-v4.1-flash").caps.includes("cloud"), "cloud badge");
ok(sync.countOf("45.3M") === 45300000 && sync.countOf("93") === 93, "pull counts");

const tags = sync.parseOllamaTags(fixture("ollama-tags-qwen3.html"));
const t8 = tags.find((t) => t.name === "qwen3:8b");
ok(t8 && t8.sizeGB === 5.2 && t8.ctx === 40 && t8.latest && /^[0-9a-f]{12}$/.test(t8.digest) && t8.inputs.includes("text"), "qwen3:8b tag facts");
ok(tags.find((t) => t.name === "gpt-oss:120b-cloud")?.cloud === true && !t8.cloud, "cloud tag");
ok(tags.find((t) => t.name === "qwen3:latest").digest === t8.digest, "latest shares the digest of 8b");

const om = sync.ollamaModels(qwen3, tags);
const o8 = om.find((m) => m.name === "qwen3:8b");
ok(!om.some((m) => /cloud|latest|q4_K_M|q8_0|fp16/.test(m.name)), "no cloud, alias or quantisation entries");
ok(o8.latest && o8.sources[0].quant === "Q4_K_M" && o8.sources[0].aliases.includes("qwen3") && o8.sources[0].variants.some(([q]) => q === "q8_0"), "8b: default quant, latest alias, variants");
ok(o8.params === 8 && o8.ctx === 40 && o8.caps.includes("tools") && o8.publisher === "Qwen", "8b: params, context, caps, publisher");
const o30 = om.find((m) => m.name === "qwen3:30b");
ok(o30 && o30.sources[0].aliases?.includes("qwen3:30b-a3b"), "30b-a3b is an alias of 30b");
ok(JSON.stringify(sync.paramsOfTag("30b-a3b")) === JSON.stringify({ params: 3, totalParams: 30 }) && sync.paramsOfTag("e4b").params === 4 && sync.paramsOfTag("137m").params === 0.14 && !sync.paramsOfTag("latest").params, "params from tags");

// ---------------------------------------------------------------- Hugging Face parsers
const raw = JSON.parse(fixture("hf-models.json"));
const parsed = raw.map(sync.parseHfModel);
const hfBy = (repo) => parsed.find((m) => m?.repo === repo);
const q8 = hfBy("Qwen/Qwen3-8B");
ok(q8.format === "bf16" && q8.caps.includes("tools") && q8.caps.includes("thinking") && q8.params > 8 && q8.params < 8.5 && q8.sizeGB > 16 && q8.sizeGB < 17 && q8.license === "apache-2.0" && q8.arch === "Qwen3ForCausalLM", "Qwen3-8B facts");
ok(hfBy("Qwen/Qwen3-8B-FP8").format === "fp8" && hfBy("Qwen/Qwen3-8B-FP8").base?.repo === "Qwen/Qwen3-8B", "FP8 copy and its base");
ok(hfBy("nvidia/Qwen3-8B-NVFP4").format === "nvfp4" && hfBy("nvidia/Qwen3-8B-NVFP4").sizeGB === undefined && hfBy("nvidia/Qwen3-8B-NVFP4").params === 8, "NVFP4: params from the name, no trusted size");
ok(hfBy("Qwen/Qwen3-8B-GGUF").format === "gguf", "GGUF repo");
ok(parsed[raw.findIndex((r) => r.id === "Qwen/Qwen3-8B-Base")] === null, "base model left out");
ok(parsed[raw.findIndex((r) => r.id.includes("MLX"))] === null, "MLX repo left out");
const mistral = hfBy("mistralai/Mistral-Small-3.2-24B-Instruct-2506");
ok(mistral.conversational && mistral.caps.includes("tools") && mistral.pipeline === undefined, "Mistral repo without pipeline: chat and tools from mistral-common");
ok(hfBy("Qwen/Qwen3-Embedding-0.6B").caps.includes("embedding") && hfBy("BAAI/bge-m3").caps.includes("embedding"), "embedding pipelines");
ok(hfBy("openai/gpt-oss-20b").format === "mxfp4", "gpt-oss is MXFP4");
ok(sync.hfFormat("x/Model-AWQ", [], undefined, {}) === "awq" && sync.hfFormat("x/M", [], "fp8", {}) === "fp8" && sync.hfFormat("x/M", [], undefined, { F8_E4M3: 9, BF16: 1 }) === "fp8" && sync.hfFormat("x/M", [], undefined, { BF16: 1 }) === "bf16", "format detection");
ok(sync.stripQuant("Qwen3-8B-FP8") === "Qwen3-8B" && sync.stripQuant("Llama-3.1-8B-Instruct-FP8-dynamic") === "Llama-3.1-8B-Instruct" && sync.stripQuant("gemma-3-12b-it-quantized.w4a16") === "gemma-3-12b-it", "quantisation suffixes");
ok(sync.linkKey("qwen3:8b") === sync.linkKey("Qwen/Qwen3-8B") && sync.linkKey("gemma3:12b") === sync.linkKey("google/gemma-3-12b-it") && sync.linkKey("qwen3:30b") === sync.linkKey("Qwen/Qwen3-30B-A3B") && sync.linkKey("qwen3:8b") !== sync.linkKey("Qwen/Qwen3-8B-Instruct-2507"), "link keys");
ok(sync.hfFamily("Qwen/Qwen3-30B-A3B-Instruct-2507") === "Qwen3" && sync.hfFamily("meta-llama/Llama-3.3-70B-Instruct") === "Llama 3.3", "families from repo names");

const registry = sync.parseVllmRegistry(fixture("vllm-registry.py"));
ok(registry.includes("BloomForCausalLM") && registry.includes("BertModel") && !registry.includes("EagleLlamaForCausalLM"), "vLLM registry: model tables only");

const vllm = new Set(["Qwen3ForCausalLM", "Mistral3ForConditionalGeneration", "GptOssForCausalLM", "XLMRobertaModel"]);
const hf = sync.hfModels(parsed.filter(Boolean), vllm);
const hq8 = hf.find((m) => m.name === "Qwen/Qwen3-8B");
ok(hq8 && ["Qwen/Qwen3-8B", "Qwen/Qwen3-8B-FP8", "nvidia/Qwen3-8B-NVFP4", "Qwen/Qwen3-8B-GGUF"].every((r) => hq8.sources.some((s) => s.repo === r)), "copies join their model");
ok(hq8.sources[0].repo === "Qwen/Qwen3-8B" && hq8.sources.find((s) => s.format === "gguf").vllm === false && hq8.sources[0].vllm === true, "vLLM flag per source");
ok(!hf.some((m) => /FP8|NVFP4|GGUF|Base|MLX/.test(m.name)), "no copy or base model stands alone");
ok(hf.some((m) => m.name === "BAAI/bge-m3") && hf.some((m) => m.name === "mistralai/Mistral-Small-3.2-24B-Instruct-2506"), "embedding without size and Mistral kept");

const linked = sync.linkModels(om, hf);
const l8 = linked.find((m) => m.name === "qwen3:8b");
ok(l8.sources[0].kind === "ollama" && l8.sources.some((s) => s.repo === "Qwen/Qwen3-8B") && l8.license === "apache-2.0" && !linked.some((m) => m.name === "Qwen/Qwen3-8B"), "Ollama tag joined to its Hub repo");
ok(linked.find((m) => m.name === "qwen3:4b").sources.every((s) => s.kind === "ollama"), "no invented link when the repo is absent");

// ---------------------------------------------------------------- merge with the curated core
const bare = mergeCatalog([]);
ok(bare.length === CURATED.length && bare.every((m) => !m.estimated && m.sources?.length), "without a snapshot: the curated core, with sources");
const merged = mergeCatalog(linked);
const m8 = merged.find((m) => m.name === "qwen3:8b");
ok(!m8.estimated && m8.tier === 3 && m8.sources.some((s) => s.repo === "Qwen/Qwen3-8B") && m8.sources[0].variants && m8.commercial === "yes", "curated qwen3:8b keeps its tier and gains sources, variants, licence");
ok(merged.filter((m) => m.name === "qwen3:30b").length === 1 && !merged.some((m) => m.name === "qwen3:30b-a3b"), "a curated tag absorbs its alias");
const mm = merged.find((m) => m.name === "mistralai/Mistral-Small-3.2-24B-Instruct-2506");
ok(mm.estimated && mm.tier >= 1 && mm.sizeGB > 40 && mm.quant === "BF16", "uncurated model: estimated, sized on its weights");

ok(estimateTier({ name: "a", family: "a", params: 8, caps: ["tools"], released: "2025-05-01" }) === 3, "tier: 8B recent");
ok(estimateTier({ name: "a", family: "a", params: 70, caps: ["tools"], released: "2024-12-01" }) === 4, "tier: 70B 2024");
ok(estimateTier({ name: "a", family: "a", params: 22, totalParams: 235, caps: ["tools"], released: "2025-07-01" }) === 5, "tier: large recent MoE");
ok(estimateTier({ name: "a", family: "a", params: 70, caps: ["tools"], released: "2023-07-01" }) === 3, "tier: old 70B");
ok(estimateTier({ name: "a", family: "a", params: 405, caps: [], released: "2025-07-01" }) === 4, "tier: no tools caps at 4");
ok(estimateTier({ name: "a", family: "a", params: 0.6, caps: ["embedding"] }) === 3, "tier: embeddings");
ok(commercialOf("apache-2.0") === "yes" && commercialOf("llama3.1") === "terms" && commercialOf("cc-by-nc-4.0") === "no" && commercialOf("other") === undefined && commercialOf(undefined) === undefined, "licences");
ok(commandsFor({ kind: "ollama", tag: "qwen3:8b" })[0] === "ollama pull qwen3:8b" && commandsFor({ kind: "huggingface", repo: "a/B-GGUF", format: "gguf" })[0] === "ollama pull hf.co/a/B-GGUF" && commandsFor({ kind: "huggingface", repo: "a/B", format: "fp8" }).join() === "python3 scripts/hf-models/hfmodels.py download a/B,python3 scripts/hf-models/hfmodels.py serve a/B", "install commands");

// ---------------------------------------------------------------- the committed snapshot
const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, "utf8"));
const full = mergeCatalog(snapshot.models);
const size = fs.statSync(SNAPSHOT_FILE).size;
ok(snapshot.version === 1 && snapshot.models.length >= 1000 && size < 3e6, `snapshot: ${snapshot.models.length} models, ${(size / 1e6).toFixed(2)} MB`);
ok(snapshot.counts.ollama > 300 && snapshot.counts.huggingface > 1000 && snapshot.counts.both > 50, "snapshot covers both sources");
ok(!/\/Users\/|@[a-z0-9-]+\.[a-z]{2,}/i.test(fs.readFileSync(SNAPSHOT_FILE, "utf8")), "snapshot without local path or email");
ok(new Set(full.map((m) => m.name)).size === full.length, "unique names");
ok(CURATED.every((c) => full.filter((m) => m.name === c.name).length === 1 && !full.find((m) => m.name === c.name).estimated), "every curated model once, curated");
const curatedTags = new Set(CATALOG.map((m) => m.name));
ok(!full.some((m) => m.estimated && (m.sources ?? []).some((s) => s.kind === "ollama" && [s.tag, ...(s.aliases ?? [])].some((t) => curatedTags.has(t)))), "no estimated duplicate of a curated tag");
ok(full.every((m) => m.sizeGB > 0 && m.params > 0 && m.tier >= 1 && m.tier <= 5 && m.uses.length > 0), "every entry can be judged");
for (const r of ["Qwen/Qwen3-Embedding-0.6B", "Qwen/Qwen3-Embedding-8B", "BAAI/bge-m3"])
  ok(full.some((m) => m.uses.includes("embedding") && m.sources.some((s) => s.kind === "huggingface" && s.repo === r && s.vllm !== false)), `vLLM embedding ${r}`);

// ---------------------------------------------------------------- recommendations: checked models first, any backend
const pickNames = (recs) => recs.flatMap((r) => [r.best, r.lighter, r.ambitious].filter(Boolean));
for (const hw of [MAC18, MAC64]) {
  const before = recommendForRoles(library(hw, 16384, []));
  const after = recommendForRoles(library(hw, 16384, [], {}, full));
  ok(JSON.stringify(before) === JSON.stringify(after), `${hw.modelMemoryGB} GB: same picks with the extended catalogue`);
}
const fake = { ...full.find((m) => m.estimated && m.tools && m.sizeGB < 8), tier: 5, downloads: 1e9, name: "zz/fake" };
const withFake = library(MAC64, 16384, [], {}, [...full, fake]);
ok(!pickNames(recommendForRoles(withFake)).some((p) => p.name === "zz/fake"), "an estimated tier 5 never beats a checked model");
ok([MAC18, MAC64, DGX].every((hw) => pickNames(recommendForRoles(library(hw, 16384, [], {}, full))).every((p) => !p.estimated)), "checked models fill every slot when they can");
const fallback = recommendForRoles(library(MAC64, 16384, [], {}, full.filter((m) => m.estimated))).find((r) => r.role === "lead");
ok(fallback.best?.estimated === true && /\(estimé\)/.test(fallback.best.why), "without a checked candidate, an estimated pick says so");
const dgx = library(DGX, 16384, [], {}, full, "vllm");
const dgxRoles = recommendForRoles(dgx, "vllm");
ok(dgx.length > 500 && dgx.every((m) => m.backends.includes("vllm")), "vLLM view: vLLM-servable models only");
ok(dgxRoles.every((r) => r.best) && pickNames(dgxRoles).every((p) => dgx.find((m) => m.name === p.name).backends.includes("vllm")), "vLLM: a pick for every role, all servable");
ok(dgxRoles.find((r) => r.role === "lead").best && full.find((m) => m.name === dgxRoles.find((r) => r.role === "lead").best.name).tier === 5, "DGX: tier 5 lead");
ok(dgx.find((m) => m.name === dgxRoles.find((r) => r.role === "embedding").best.name).sources[0].kind === "huggingface", "DGX: embedding served from Hugging Face weights");
ok(missingForRoles(dgx, "vllm").every((m) => m.pull.startsWith("python3 scripts/hf-models/hfmodels.py download ")), "vLLM: install with the hf-models helper");
const v8 = forBackend(full, "vllm").find((m) => m.name === "qwen3:8b");
ok(v8.sources[0].kind === "huggingface" && v8.sources[0].format === "fp8" && v8.sizeGB < 12 && v8.quant === "FP8", "vLLM sizes qwen3:8b on its FP8 repo");
ok(library(MAC18, 16384, [], {}, full).find((m) => m.name === "qwen3:8b").backends.join() === "ollama,vllm,llamacpp", "backends of qwen3:8b");

// ---------------------------------------------------------------- filters, search, pagination
const all = library(MAC64, 16384, ["qwen3:8b"], {}, full);
const every = (f, pred, msg) => {
  const out = filterLibrary(all, f);
  ok(out.length > 0 && out.every(pred), `${msg} (${out.length})`);
  return out;
};
every({ q: "qwen coder" }, (m) => /qwen/i.test(JSON.stringify(m)) && /coder/i.test(JSON.stringify(m)), "search: every word");
every({ source: "huggingface" }, (m) => m.sources.some((s) => s.kind === "huggingface"), "source filter");
every({ backend: "vllm" }, (m) => m.backends.includes("vllm"), "backend filter");
every({ publisher: "meta-llama" }, (m) => m.publisher === "meta-llama", "publisher filter");
every({ commercial: true }, (m) => m.commercial === "yes" || m.commercial === "terms", "commercial filter");
every({ commercial: false }, (m) => m.commercial !== "yes" && m.commercial !== "terms", "non-commercial filter");
every({ caps: ["tools", "vision"] }, (m) => m.tools && m.vision, "capabilities filter");
every({ minParams: 7, maxParams: 40 }, (m) => (m.totalParams ?? m.params) >= 7 && (m.totalParams ?? m.params) <= 40, "parameter range");
every({ curated: true }, (m) => !m.estimated, "curated filter");
every({ curated: false }, (m) => m.estimated, "estimated filter");
every({ installed: true }, (m) => m.installed, "installed filter");
every({ fits: true, profile: "embedding", backend: "vllm" }, (m) => m.fit !== "too_big" && m.uses.includes("embedding") && m.backends.includes("vllm"), "combined filters");
const sorted = (sort, key, desc = true) => {
  const out = filterLibrary(all, { sort });
  ok(out.every((m, i) => i === 0 || (desc ? key(out[i - 1]) >= key(m) : key(out[i - 1]) <= key(m))), `${sort} sort`);
};
sorted("popularity", lib.popularity);
sorted("recent", (m) => m.released ?? "");
sorted("params", (m) => m.totalParams ?? m.params);
sorted("quality", (m) => m.tier);
sorted("size", (m) => m.sizeGB, false);
const page = pageOf(filterLibrary(all, { sort: "quality" }), 3, 25);
ok(page.items.length === 25 && page.page === 3 && page.total === all.length && page.pages === Math.ceil(all.length / 25), "page 3 of 25");
ok(pageOf(all, 9999, 50).page === Math.ceil(all.length / 50) && pageOf(all, 0, 0).pageSize === 50 && pageOf(all, 1, 1000).pageSize === 200, "page clamped");
const facets = facetsOf(all);
ok(facets.curated + facets.estimated === all.length && facets.publishers[0][1] >= facets.publishers[1][1] && facets.sources.ollama > 0 && facets.backends.vllm > 0, "facets");

// ---------------------------------------------------------------- loader: synced copy over the snapshot
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "millikin-catalog-"));
try {
  const a = loadCatalog(dir);
  ok(a.info.origin === "snapshot" && a.models.length === full.length && a.info.generatedAt === snapshot.generatedAt, "no synced copy: the snapshot");
  fs.writeFileSync(path.join(dir, "model-catalog.json"), JSON.stringify({ version: 1, generatedAt: "2030-01-01T00:00:00Z", counts: { models: linked.length }, models: linked }));
  const b = loadCatalog(dir);
  ok(b.info.origin === "synced" && b.info.generatedAt === "2030-01-01T00:00:00Z" && b.models.length === merged.length, "a synced copy takes precedence");
  fs.writeFileSync(path.join(dir, "model-catalog.json"), "{ damaged");
  ok(loadCatalog(dir).info.origin === "snapshot", "a damaged copy falls back on the snapshot");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- NVFP4 on Blackwell
const gpu = (name) => ({ ...DGX, gpus: [{ name, vramGB: 284, kind: "nvidia" }] });
ok(lib.isBlackwell(gpu("NVIDIA GB300")) && lib.isBlackwell(gpu("NVIDIA B200")) && !lib.isBlackwell(gpu("NVIDIA H100 80GB HBM3")) && !lib.isBlackwell(gpu("NVIDIA GH200 480GB")), "Blackwell detection");
const twoFormats = [
  { kind: "huggingface", repo: "acme/M-FP8", format: "fp8", sizeGB: 30 },
  { kind: "huggingface", repo: "acme/M-NVFP4", format: "nvfp4", sizeGB: 17 },
];
ok(lib.sourceFor(twoFormats, "vllm").repo === "acme/M-FP8", "vLLM picks FP8 without Blackwell");
ok(lib.sourceFor(twoFormats, "vllm", { nvfp4: true }).repo === "acme/M-NVFP4", "vLLM picks NVFP4 on Blackwell");
const m = { name: "acme-m", family: "M", params: 30, sizeGB: 30, uses: ["general"], tools: true, note: "", tier: 3, ctx: 32768, sources: twoFormats };
ok(library(gpu("NVIDIA GB300"), 16384, [], {}, [m], "vllm")[0].quant === "NVFP4" && library(gpu("NVIDIA H100 80GB HBM3"), 16384, [], {}, [m], "vllm")[0].quant === "FP8", "library sizes the model on the format the GPU runs");

console.log(`snapshot ${snapshot.generatedAt}: ${snapshot.models.length} synced models (Ollama ${snapshot.counts.ollama}, Hugging Face ${snapshot.counts.huggingface}, both ${snapshot.counts.both}), ${full.length} in the library, ${(size / 1e6).toFixed(2)} MB`);
console.log(`DGX (vLLM): ${dgxRoles.map((r) => `${r.role}=${r.best?.name}`).join("  ")}`);
console.log(`${checks} checks passed`);
