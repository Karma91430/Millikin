// Rebuilds the extended model catalogue from the public sources (Hugging Face Hub API, ollama.com library pages,
// vLLM's registry of supported architectures). Metadata only: no model weights are downloaded.
// Needs Node 22.18+ (runs the TypeScript of src/lib directly), no dependency.
// Usage: node scripts/sync-model-catalog.mjs [--snapshot] [--out FILE] [--cache DIR] [--max-age HOURS] [--vllm-ref TAG]
//   default      writes $MILLIKIN_DATA_DIR/model-catalog.json (else data/model-catalog.json), which Millikin
//                prefers over the snapshot shipped in the repository
//   --snapshot   writes src/lib/modelCatalog.json, the snapshot committed with the code (for maintainers)
//   --max-age 0  ignores the cache of a previous run (by default pages fetched less than 24 h ago are reused)
import path from "node:path";
import { syncModelCatalog } from "../src/lib/modelCatalogSync.ts";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
if (args.includes("--help") || args.includes("-h")) {
  console.log("node scripts/sync-model-catalog.mjs [--snapshot] [--out FILE] [--cache DIR] [--max-age HOURS] [--vllm-ref TAG]");
  process.exit(0);
}
const dataDir = process.env.MILLIKIN_DATA_DIR || path.join(root, "data");
const outFile = path.resolve(opt("--out") ?? (args.includes("--snapshot") ? path.join(root, "src/lib/modelCatalog.json") : path.join(dataDir, "model-catalog.json")));
const maxAge = opt("--max-age");

const controller = new AbortController();
process.on("SIGINT", () => controller.abort(new Error("interrompu")));
try {
  const r = await syncModelCatalog({
    outFile,
    cacheDir: path.resolve(opt("--cache") ?? path.join(dataDir, "model-catalog-cache")),
    maxAgeHours: maxAge === undefined ? undefined : Number(maxAge),
    vllmRef: opt("--vllm-ref"),
    signal: controller.signal,
    onProgress: (m) => console.log(`· ${m}`),
  });
  console.log(`\n${r.models} modèles (Ollama ${r.counts.ollama}, Hugging Face ${r.counts.huggingface}, les deux ${r.counts.both}) -> ${path.relative(root, r.file) || r.file}`);
  console.log(`${r.requests} requêtes, ${r.cached} pages en cache, ${r.seconds} s`);
  if (r.errors.length) console.log(`${r.errors.length} erreur(s) :\n  ${r.errors.slice(0, 20).join("\n  ")}`);
} catch (e) {
  console.error(`échec : ${e instanceof Error ? e.message : e} (le catalogue précédent est conservé)`);
  process.exit(1);
}
