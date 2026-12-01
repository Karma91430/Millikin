// Configuration helpers: an OpenAI-compatible vLLM server as the engine (GPU machine without Ollama), and
// a view of the providers and default models with their reachability.
import type { Provider } from "../../lib/db";
import { listProviderModels, openaiEmbed } from "../../lib/providers";
import type { Row } from "../core/backend";
import { c, CliError, EXIT, fields, info, out, print, printJson, table, usageError } from "../core/output";
import type { CommandGroup, Ctx } from "../core/registry";
import { ask, choose, confirm, flag, str } from "../core/util";

const slugify = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "vllm";

/** "http://host:8000" or ".../v1/" → "http://host:8000/v1". */
export function openaiBase(url: string) {
  const u = url.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(u)) throw usageError(`URL invalide : ${url} (attendu http://hôte:port/v1)`);
  return /\/v1$/.test(u) ? u : `${u}/v1`;
}

const pseudo = (name: string, base_url: string, api_key: string): Provider => ({ id: "", slug: "", name, type: "openai", base_url, api_key, enabled: true });

async function served(name: string, base: string, key: string) {
  try {
    return await listProviderModels(pseudo(name, base, key));
  } catch (e) {
    throw new CliError(`${name} ne répond pas sur ${base}/models : ${e instanceof Error ? e.message : String(e)}`, EXIT.unreachable, "Vérifie que vLLM tourne (vllm serve <modèle> --port 8000) et l'URL.");
  }
}

async function embeddingWorks(name: string, base: string, key: string, model: string) {
  try {
    const r = await openaiEmbed(pseudo(name, base, key), model, ["test"]);
    return r.vectors[0]?.length ? null : "réponse vide";
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** The key never comes from the command line: an environment variable, or typed without echo. */
async function readKey(ctx: Ctx): Promise<string | undefined> {
  const env = str(ctx, "api-key-env");
  if (env) {
    const v = process.env[env];
    if (!v) throw usageError(`La variable d'environnement ${env} est vide ou absente`);
    return v;
  }
  if (flag(ctx, "api-key")) {
    if (!process.stdin.isTTY) throw usageError("--api-key demande un terminal pour la saisie masquée : utilise --api-key-env <VARIABLE>");
    const v = (await ask("Clé API : ", true)).trim();
    if (!v) throw usageError("Clé vide");
    return v;
  }
  return undefined;
}

/** Create or update a provider by slug, then sync its model list. */
async function upsertProvider(ctx: Ctx, slug: string, name: string, base: string, key: string | undefined) {
  const existing = (await ctx.backend.list("providers")).find((p) => p.slug === slug);
  const data: Record<string, unknown> = { slug, name, type: "openai", base_url: base, enabled: true };
  if (existing) data.id = existing.id;
  if (key !== undefined) data.api_key = key;
  else if (!existing) data.api_key = "";
  const saved = await ctx.backend.save("providers", data);
  await ctx.backend.discover(saved.id);
  return { saved, created: !existing };
}

async function pickModel(title: string, models: string[], wanted: string | undefined, label: string) {
  if (wanted) {
    if (!models.includes(wanted)) throw new CliError(`${label} « ${wanted} » non servi. Servis : ${models.join(", ") || "aucun"}`, EXIT.notFound);
    return wanted;
  }
  if (models.length === 1) return models[0];
  return choose(
    title,
    models.map((m) => ({ label: m, value: m })),
  );
}

async function setupVllm(ctx: Ctx) {
  if (ctx.args.length) throw usageError(`Argument inattendu : ${ctx.args[0]}`, "Une clé ne se passe jamais en clair : --api-key-env <VARIABLE> ou --api-key (saisie masquée).");
  const urlOpt = str(ctx, "url");
  if (!urlOpt) throw usageError("--url manquant (ex. --url http://127.0.0.1:8000/v1)");
  const base = openaiBase(urlOpt);
  const name = str(ctx, "name") ?? "vllm";
  const slug = slugify(name);
  const key = await readKey(ctx);
  const existing = (await ctx.backend.list("providers")).find((p) => p.slug === slug);
  // To probe the server, reuse the stored key when none is given (the API masks it: then probe without).
  const probeKey = key ?? (existing && existing.api_key !== "••••••••" ? String(existing.api_key ?? "") : "");

  const models = await served(name, base, probeKey);
  const chatModels = models.filter((m) => m.kind === "chat").map((m) => m.model);
  if (!chatModels.length) throw new CliError(`Aucun modèle de chat servi sur ${base}`, EXIT.notFound);
  const chat = await pickModel("Modèle de chat (agents) :", chatModels, str(ctx, "chat"), "Modèle");

  // Embeddings: a model on this server, a second server, or none (with a clear warning).
  const embedOpt = str(ctx, "embed");
  let embed: { slug: string; name: string; base: string; model: string; second: boolean } | null = null;
  if (embedOpt && /^https?:\/\//.test(embedOpt)) {
    const eBase = openaiBase(embedOpt);
    const eName = `${name} embeddings`;
    const eModels = (await served(eName, eBase, probeKey)).map((m) => m.model);
    const model = await pickModel("Modèle d'embedding :", eModels, str(ctx, "embed-model"), "Modèle d'embedding");
    embed = { slug: `${slug}-embed`, name: eName, base: eBase, model, second: true };
  } else if (embedOpt) {
    embed = { slug, name, base, model: await pickModel("", models.map((m) => m.model), embedOpt, "Modèle d'embedding"), second: false };
  } else {
    const candidates = models.filter((m) => m.kind === "embedding").map((m) => m.model);
    if (candidates.length) embed = { slug, name, base, model: await pickModel("Modèle d'embedding :", candidates, undefined, "Modèle d'embedding"), second: false };
  }
  let embedError: string | null = null;
  if (embed) {
    embedError = await embeddingWorks(embed.name, embed.base, probeKey, embed.model);
    if (embedError) info(c.yellow(`/v1/embeddings ne répond pas pour ${embed.model} : ${embedError}`));
  }
  const embedRef = embed && !embedError ? `${embed.slug}/${embed.model}` : null;

  if (!out.json) {
    print(c.bold("Configuration proposée"));
    fields([
      ["Fournisseur", `${slug} (${existing ? "mis à jour" : "créé"}, compatible OpenAI) → ${base}`],
      ["Clé API", key !== undefined ? (str(ctx, "api-key-env") ? `depuis $${str(ctx, "api-key-env")}` : "saisie") : existing ? "inchangée" : "aucune"],
      ["Modèle de chat", `${slug}/${chat}`],
      ["Embedding", embedRef ?? c.yellow("aucun : la recherche dans les bases de connaissances (RAG) ne marchera pas")],
    ]);
  }
  await confirm(ctx, "Appliquer ?");

  await upsertProvider(ctx, slug, name, base, key);
  if (embed?.second && embedRef) await upsertProvider(ctx, embed.slug, embed.name, embed.base, key);
  await ctx.backend.setSettings({ default_model: `${slug}/${chat}`, ...(embedRef ? { embedding_model: embedRef } : {}) });
  const test = await ctx.backend.testModel(`${slug}/${chat}`);

  if (out.json) return printJson({ provider: slug, base_url: base, default_model: `${slug}/${chat}`, embedding_model: embedRef, embedding_error: embedError, test });
  print(test.ok ? `${c.green("✓")} ${slug}/${chat} répond (${test.latency_ms} ms).` : `${c.red("✗")} ${slug}/${chat} : ${test.error}`);
  if (!embedRef)
    print(
      c.yellow("⚠ Pas de modèle d'embedding : la recherche dans les bases de connaissances (RAG) ne marchera pas.\n") +
        c.dim(`  Sers-en un sur un second port, par exemple :\n    vllm serve Qwen/Qwen3-Embedding-0.6B --port 8001 --task embed   (selon la version de vLLM : --runner pooling)\n  puis : millikin setup vllm --url ${base} --chat ${chat} --embed http://127.0.0.1:8001/v1`),
    );
  const ollama = (await ctx.backend.list("providers")).find((p) => p.type === "ollama" && p.enabled);
  if (ollama) {
    const r = await ctx.backend.testProvider(ollama.id).catch(() => ({ ok: false }));
    if (!r.ok) print(c.dim(`Ollama (${ollama.slug}) ne répond pas : tu peux le désactiver avec millikin providers disable ${ollama.slug}`));
  }
  return test.ok ? EXIT.ok : EXIT.error;
}

/** Providers and default models, each with whether it answers. */
async function setupShow(ctx: Ctx) {
  const [providers, settings, refs] = await Promise.all([ctx.backend.list("providers"), ctx.backend.settings(), ctx.backend.modelRefs()]);
  const status = new Map<string, { ok: boolean; detail: string }>();
  for (const p of providers.filter((x) => x.enabled)) {
    const r = await ctx.backend.testProvider(p.id).catch((e: unknown) => ({ ok: false, error: e instanceof Error ? e.message : String(e), detail: "" }));
    status.set(String(p.slug), { ok: r.ok, detail: r.ok ? (r.detail ?? "") : (r.error ?? "") });
  }
  const roles = [
    ["chat", settings.default_model],
    ["embedding", settings.embedding_model],
    ["secours", settings.escalation_model],
  ].filter(([, ref]) => ref);
  const roleState = (ref: string) => {
    const slug = ref.split("/")[0];
    const st = status.get(slug);
    if (!providers.some((p) => p.slug === slug)) return { ok: false, detail: `fournisseur « ${slug} » inconnu` };
    if (!st) return { ok: false, detail: `fournisseur « ${slug} » désactivé` };
    if (!st.ok) return { ok: false, detail: `fournisseur injoignable : ${st.detail}` };
    return refs.some((m) => m.ref === ref) ? { ok: true, detail: "" } : { ok: false, detail: "modèle absent du catalogue du fournisseur" };
  };
  if (out.json) return printJson({ providers: providers.map((p: Row) => ({ slug: p.slug, type: p.type, base_url: p.base_url, enabled: p.enabled, ...status.get(String(p.slug)) })), roles: roles.map(([role, ref]) => ({ role, ref, ...roleState(ref) })) });
  print(c.bold("Fournisseurs"));
  table(
    providers.map((p) => {
      const st = status.get(String(p.slug));
      return { slug: p.slug, type: p.type, etat: !p.enabled ? c.dim("désactivé") : st?.ok ? c.green("✓ joignable") : c.red("✗ injoignable"), adresse: p.base_url, detail: st?.detail ?? "" };
    }),
    [
      { key: "slug", label: "SLUG" },
      { key: "type", label: "TYPE" },
      { key: "etat", label: "ÉTAT" },
      { key: "adresse", label: "ADRESSE", max: 30 },
      { key: "detail", label: "DÉTAIL" },
    ],
  );
  print();
  print(c.bold("Modèles par défaut"));
  let bad = 0;
  for (const [role, ref] of roles) {
    const s = roleState(ref);
    if (!s.ok) bad++;
    print(`${s.ok ? c.green("✓") : c.red("✗")} ${role.padEnd(10)} ${ref}${s.ok ? "" : c.dim(` — ${s.detail}`)}`);
  }
  if (bad) print(c.dim("\nGPU sans Ollama ? millikin setup vllm --url http://127.0.0.1:8000/v1 — voir millikin help vllm"));
  return bad ? EXIT.error : EXIT.ok;
}

export const VLLM_TOPIC = {
  id: "vllm",
  aliases: ["setup-vllm", "gpu"],
  title: "Setup 100 % vLLM (VM GPU)",
  text: `Sur une machine GPU sans Ollama, Millikin peut tout faire passer par un serveur vLLM (API compatible OpenAI). Les modèles se désignent toujours par fournisseur/modèle : après le setup, default_model vaut par exemple vllm/Qwen/Qwen3-32B.

1. Choisir les modèles pour la mémoire GPU de la VM (rien n'est téléchargé) :
  millikin models recommend --backend vllm --catalog full
  millikin models search --backend vllm --budget 640 --role lead --fits --sort quality
  millikin models info Qwen/Qwen3-32B-FP8

2. Télécharger et servir les poids Hugging Face avec l'outil du dépôt (Python 3.9+, huggingface_hub ; HF_TOKEN pour les modèles à accès restreint, MODELS_DIR pour le volume) :
  python3 scripts/hf-models/hfmodels.py doctor
  python3 scripts/hf-models/hfmodels.py list --fits
  python3 scripts/hf-models/hfmodels.py info Qwen/Qwen3-32B-FP8
  python3 scripts/hf-models/hfmodels.py download Qwen/Qwen3-32B-FP8
  python3 scripts/hf-models/hfmodels.py serve Qwen/Qwen3-32B-FP8 --tp 8
  python3 scripts/hf-models/hfmodels.py serve qwen3-embedding-0.6b
  python3 scripts/hf-models/hfmodels.py smoke --url http://127.0.0.1:8000/v1
serve lance vLLM (Docker si présent) avec l'analyseur d'appels d'outils de la famille du modèle, sur le port 8000 ; les modèles d'embedding sur le port 8001. gguf convertit en GGUF pour Ollama (llama.cpp). Sans l'outil : vllm serve <modèle> --port 8000 --enable-auto-tool-choice --tool-call-parser hermes.

3. Brancher Millikin dessus. La clé, seulement si vLLM a été lancé avec --api-key, vient d'une variable d'environnement, jamais de la ligne de commande :
  export VLLM_API_KEY=…
  millikin setup vllm --url http://127.0.0.1:8000/v1 --api-key-env VLLM_API_KEY --chat Qwen/Qwen3-32B-FP8 --embed http://127.0.0.1:8001/v1
  millikin setup show
  millikin providers disable ollama

4. Régler le parallélisme d'après le serveur, puis mesurer ce qui paie vraiment :
  millikin parallel auto --provider vllm
  millikin parallel probe vllm
  millikin parallel on
  millikin loadtest parallel run --preset dgx --provider vllm
  millikin models speed --provider vllm --concurrency 8

5. Fermer la VM au reste du monde (et ajouter un pare-feu, voir millikin help local) :
  millikin local on
  millikin local status

Sans modèle d'embedding, tout marche sauf la recherche dans les bases de connaissances (RAG) : setup vllm le signale.`,
};

export const setupGroup: CommandGroup = {
  id: "setup",
  title: "Configuration",
  description: "Brancher un moteur et vérifier la configuration des modèles. Voir aussi millikin help vllm.",
  commands: [
    {
      name: "setup vllm",
      usage: "setup vllm --url <url> [--api-key-env <VAR> | --api-key] [--name <nom>] [--chat <modèle>] [--embed <modèle|url>] [--yes]",
      summary: "Utiliser un serveur vLLM (compatible OpenAI) comme moteur : fournisseur, chat, embedding",
      description:
        "Crée ou met à jour un fournisseur compatible OpenAI (vllm par défaut), liste les modèles servis (/v1/models) et règle default_model sur le modèle choisi (--chat, sinon le seul servi, sinon choix interactif). Pour l'embedding : --embed <modèle> sur le même serveur, ou --embed <url> d'un second serveur (fournisseur <nom>-embed), sinon un modèle d'embedding servi s'il y en a un ; /v1/embeddings est vérifié avant de régler embedding_model. Sans embedding, avertit que le RAG ne marchera pas et donne la commande pour en servir un. La clé n'est jamais lue sur la ligne de commande : variable d'environnement (--api-key-env) ou saisie masquée (--api-key). Demande confirmation (sauf --yes), puis teste le modèle de chat. Avec --server, le serveur vLLM doit être joignable depuis cette machine et depuis le serveur Millikin.",
      options: [
        { name: "url", value: "<url>", description: "Adresse de l'API, ex. http://127.0.0.1:8000/v1 (/v1 ajouté si absent)." },
        { name: "api-key-env", value: "<VAR>", description: "Variable d'environnement qui contient la clé API." },
        { name: "api-key", description: "Saisir la clé (masquée) au lieu d'une variable." },
        { name: "name", value: "<nom>", description: "Nom du fournisseur (vllm par défaut ; son slug préfixe les modèles)." },
        { name: "chat", value: "<modèle>", description: "Modèle de chat parmi ceux servis." },
        { name: "embed", value: "<modèle|url>", description: "Modèle d'embedding servi, ou URL d'un second serveur." },
        { name: "embed-model", value: "<modèle>", description: "Avec --embed <url> : modèle à utiliser sur ce second serveur." },
      ],
      examples: [
        "millikin setup vllm --url http://127.0.0.1:8000/v1",
        "millikin setup vllm --url http://127.0.0.1:8000/v1 --chat Qwen/Qwen3-32B --embed http://127.0.0.1:8001/v1 --yes",
        "millikin setup vllm --url http://gpu.local:8000 --api-key-env VLLM_API_KEY --name gpu",
      ],
      run: setupVllm,
    },
    { name: "setup show", aliases: ["setup"], usage: "setup show", summary: "Fournisseurs, modèles par défaut (chat, embedding, secours) et leur accessibilité", run: setupShow },
  ],
};
