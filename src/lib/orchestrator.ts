import { allowedToolGroups } from "./access";
import { fanOut, fanOutSummary, FileClaims, guardWrites, MAX_FANOUT, type FanOutTask } from "./concurrency";
import { hasIncompleteCall, stripTextToolCalls } from "./toolcalls";
import { get, getSettings, list, newId, type Agent, type McpServer, type Project, type Skill } from "./db";
import { appendDecision, readDecisions } from "./decisions";
import { chatStream, effectiveModel, isQuotaError, resolveModel, type ChatMessage, type ToolDef } from "./gateway";
import { callMcpTool, listMcpTools } from "./mcp";
import { search, tagCounts } from "./rag";
import { agentSlot, parallelFor, type AgentSlot } from "./parallel";
import { normalizeAgentRag, normalizeResources } from "./resources";
import { reportsOf, type TeamSpec } from "./team";
import { buildTools, type ToolContext } from "./tools";
import type { TraceEvent } from "./trace";

export { BUILTIN_TOOLS } from "./tools";

type Emit = (ev: TraceEvent) => void;
type ToolImpl = (args: Record<string, unknown>, toolCallId: string) => Promise<string>;

/** cadrage: entries analyse and ask questions, no delegation · execution: approved, delegate and review · free: no phases */
export type Phase = "cadrage" | "execution" | "free";

/** Tool results kept in the conversation: small local contexts get less. A cut is always announced. */
const toolResultLimit = (ref: string | null | undefined) => (resolveModel(ref).provider.type === "ollama" ? 6000 : 20000);
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n… [résultat tronqué : ${max} caractères affichés sur ${text.length}]` : text);
const MAX_DEPTH = 4;
const ANNOUNCES_ACTION = /\b(je (vais|demande|délègue|lance|transmets|passe la main|contacte|sollicite)|maintenant,? je|je m'en occupe|laisse-moi)\b/i;

const PHASE_CADRAGE = `## Phase de cadrage (l'utilisateur n'a pas encore validé)
Ne fais pas réaliser le travail maintenant. Ton rôle :
1. Reformule le besoin tel que tu le comprends.
2. Propose une approche : périmètre, grandes étapes, répartition envisagée entre les membres de l'équipe.
3. Pose les questions nécessaires pour lever les ambiguïtés (numérotées, 3 à 6 maximum, les plus importantes d'abord).
Termine en demandant à l'utilisateur de répondre aux questions ou de valider pour lancer la réalisation.`;

/** Scoping that prepares the project breakdown (used by planning conversations). */
export const PLANNING_SCOPING = `## Cadrage avant planification
L'objectif de cet échange est de préparer le découpage du projet en tâches. Tu ne crées aucune tâche maintenant.
1. À partir de ce que dit l'utilisateur, reformule en quelques lignes ce que tu as compris.
2. Pose les questions essentielles qui manquent, 3 à 5 à la fois au maximum, les plus importantes d'abord :
   objectif et utilisateurs, périmètre de la première version (MVP), fonctionnalités prioritaires, contraintes techniques (langage, plateforme, intégrations), livrables attendus, délais.
3. Quand les éléments de base sont clairs, présente un résumé du cadrage (objectif, périmètre, priorités, contraintes, grandes étapes)
   et invite l'utilisateur à cliquer sur « Valider et créer les tâches » s'il est d'accord.
Sois concret et bref : c'est une discussion, pas un document.`;

const PHASE_EXECUTION = `## Phase de réalisation (validée par l'utilisateur)
1. Répartis le travail avec ask_agent : une consigne précise et autonome par membre (objectif, contraintes, fichiers attendus).
   Quand plusieurs membres peuvent travailler indépendamment, sollicite-les EN MÊME TEMPS : plusieurs appels ask_agent dans la même réponse s'exécutent en parallèle. Enchaîne-les seulement si l'un a besoin du résultat de l'autre.
2. Contrôle chaque résultat reçu : s'il est incomplet, faux ou hors sujet, redemande une correction au même membre en expliquant quoi corriger.
3. Tiens le tableau à jour si tu en as l'outil.
4. Consigne les décisions importantes (choix techniques, arbitrages) avec record_decision.
5. Termine par un compte rendu : ce qui est fait, ce que tu as contrôlé, ce qui reste à faire ou à décider.`;

const FILE_RULES = `## Organisation des fichiers
Tes outils fichiers agissent dans le dossier du projet (chemins relatifs). Appuie-toi sur la carte du projet quand elle t'est donnée ; sinon commence par list_files pour voir l'existant.
Range les fichiers dans une arborescence claire (src/, tests/, docs/, config/…) et donne-leur des noms explicites
(snake_case pour Python, kebab-case sinon). Un fichier par responsabilité. N'utilise jamais de noms génériques (test.py, file1.txt, output.md).`;

export const slugify = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "agent";

function parseArgs(raw: string): Record<string, unknown> {
  if (!raw?.trim()) return {};
  try {
    const v = JSON.parse(raw);
    return typeof v === "object" && v ? v : { value: v };
  } catch {
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw new Error("Arguments JSON invalides");
  }
}

export type TeamRuntime = { spec: TeamSpec; agents: Map<string, Agent> };

export type RunParams = {
  agent: Agent;
  input: string;
  history?: ChatMessage[];
  /** Team graph (projects). Without it, the agent works alone. */
  team?: TeamRuntime;
  phase?: Phase;
  parentCallId?: string | null;
  viaToolCallId?: string;
  depth?: number;
  /** Raise model errors instead of returning them as text (task runs retry on errors). */
  throwErrors?: boolean;
  /** Agent ids from the root down to the caller: never delegate back up the chain. */
  chain?: string[];
  /** Extra system sections (e.g. co-leads' opinions). */
  extra?: string[];
  /** Consulted co-lead: gives an opinion only, never delegates. */
  consultOnly?: boolean;
  /** Tools withheld for this run and its delegations (e.g. board edits during a task review). */
  excludeTools?: string[];
  /** Model steps allowed for this agent's turn (default: the max_steps setting). Ticket work needs more. */
  maxSteps?: number;
  /** Called when the turn ends because it used all its steps (the work may be unfinished). */
  onStepLimit?: () => void;
  /** Replaces the default scoping instructions (e.g. scoping before planning). */
  scopingNote?: string;
  emit: Emit;
  signal?: AbortSignal;
  /** Workspace + project shared by every agent of the run (files, commands, tasks). */
  ctx: Omit<ToolContext, "agent">;
  /** Parallel mode: files claimed by agents working side by side, and this agent's fan-out task ("" = none). */
  claims?: FileClaims;
  claimOwner?: string;
};

const norm = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const STOP = new Set(["avec", "pour", "dans", "les", "des", "une", "sans", "plus", "chaque", "leur", "entre", "selon", "ses", "son", "qui", "que"]);
const words = (s: string) => new Set(norm(s).match(/[a-z0-9]{4,}/g)?.filter((w) => !STOP.has(w)) ?? []);

/** Skills worth injecting in full for this request: named in it, or sharing words with it (2 at most). Exported for tests. */
export function relevantSkills(skills: Skill[], input: string): Skill[] {
  const text = norm(input);
  const asked = words(input);
  return skills
    .map((s) => {
      const named = text.includes(norm(s.name));
      // A word of the skill's name counts double: « changelog » is enough for « Commits et changelog ».
      const nameWords = words(s.name);
      const shared = [...words(`${s.name} ${s.description}`)].filter((w) => asked.has(w)).reduce((n, w) => n + (nameWords.has(w) ? 2 : 1), 0);
      return { s, score: named ? 100 : shared };
    })
    .filter((x) => x.score >= 2)
    .sort((a, b) => b.score - a.score)
    .slice(0, 2)
    .map((x) => x.s);
}

const COMPACT_OVER = 700;
const WRITE_FIELDS = ["content", "new_text", "old_text"];

/**
 * Bound the context of a long turn: results and written contents from steps older than the last two are
 * replaced by a one-line note (the agent has used them; it can run the tool again for the detail). Messages
 * are compacted once and then stay identical, so the conversation prefix remains cacheable. Exported for tests.
 */
export function compactOld(messages: ChatMessage[], from: number, to: number) {
  const names = new Map<string, string>();
  for (let i = from; i < to; i++) {
    const m = messages[i];
    if (m.role === "assistant" && m.tool_calls?.length) {
      m.tool_calls = m.tool_calls.map((tc) => {
        names.set(tc.id, tc.function.name);
        if (tc.function.arguments.length <= COMPACT_OVER) return tc;
        try {
          const args = JSON.parse(tc.function.arguments) as Record<string, unknown>;
          for (const k of WRITE_FIELDS)
            if (typeof args[k] === "string" && (args[k] as string).length > 300) args[k] = `[${(args[k] as string).split("\n").length} lignes, déjà écrites]`;
          return { ...tc, function: { ...tc.function, arguments: JSON.stringify(args) } };
        } catch {
          return tc;
        }
      });
    }
    if (m.role === "tool" && typeof m.content === "string" && m.content.length > COMPACT_OVER && !m.content.startsWith("[Résultat compacté")) {
      const head = m.content.slice(0, 240).replace(/\s+/g, " ");
      m.content = `[Résultat compacté de ${names.get(m.tool_call_id ?? "") ?? "l'outil"} : ${m.content.length} caractères, déjà pris en compte. Début : « ${head}… » Relance l'outil si tu as besoin du détail.]`;
    }
  }
}

/** Emit a delegation the way ask_agent would, so the UI shows it identically. */
async function delegate(p: RunParams, callId: string, target: Agent, message: string, extra: Partial<RunParams> = {}) {
  const toolCallId = `call_${newId()}`;
  p.emit({ type: "tool_call", callId, toolCallId, name: "ask_agent", args: { agent: slugify(target.name), message } });
  const out = await runAgent({
    ...p,
    agent: target,
    input: message,
    history: undefined,
    extra: undefined,
    consultOnly: false,
    parentCallId: callId,
    viaToolCallId: toolCallId,
    depth: (p.depth ?? 0) + 1,
    chain: [...(p.chain ?? []), p.agent.id],
    ...extra,
  });
  p.emit({ type: "tool_result", callId, toolCallId, result: out.slice(0, 2000) });
  return out;
}

/**
 * Run one agent turn (with tool loop). Delegation spawns nested runs that emit their own events.
 * Parallel mode: the turn first takes a slot of its project's agent gate (given back while it waits for delegations).
 */
export async function runAgent(p: RunParams): Promise<string> {
  const slot = await agentSlot(p.ctx.projectId, effectiveModel(p.agent.id, p.agent.model), p.signal);
  try {
    return await runTurn(p, slot);
  } finally {
    slot.release();
  }
}

async function runTurn(p: RunParams, slot: AgentSlot): Promise<string> {
  const { agent, emit, signal, team } = p;
  const depth = p.depth ?? 0;
  const phase: Phase = p.phase ?? "free";
  const callId = newId();
  emit({ type: "agent_start", callId, agentId: agent.id, parentCallId: p.parentCallId ?? null, viaToolCallId: p.viaToolCallId, input: p.input });

  try {
    const tools: ToolDef[] = [];
    const impls: Record<string, ToolImpl> = {};
    const sys: string[] = [agent.system_prompt || `Tu es ${agent.name}. ${agent.role}`];

    // Skills: the ones that match the request are injected in full (small models follow inline instructions
    // far better than a lookup), the others only as an index with use_skill, so each call stays light.
    const skills = (agent.skill_ids ?? []).map((id) => get<Skill>("skills", id)).filter(Boolean) as Skill[];
    if (skills.length) {
      const inline = relevantSkills(skills, p.input);
      const others = skills.filter((s) => !inline.includes(s));
      if (inline.length) sys.push("## Compétences utiles pour cette demande\n" + inline.map((s) => `### ${s.name}\n${s.description}\n\n${s.content}`).join("\n\n"));
      if (others.length) {
        sys.push("## Autres compétences disponibles\n" + others.map((s) => `- ${s.name} : ${s.description}`).join("\n") + "\nSi l'une d'elles sert ta tâche, lis sa méthode avec l'outil use_skill.");
        tools.push({
          type: "function",
          function: { name: "use_skill", description: "Lire la méthode complète d'une de tes compétences.", parameters: { type: "object", properties: { name: { type: "string", description: "nom de la compétence" } }, required: ["name"] } },
        });
        impls.use_skill = async (a) => {
          const want = norm(String(a.name ?? ""));
          const s = others.find((x) => norm(x.name) === want) ?? others.find((x) => norm(x.name).includes(want) || want.includes(norm(x.name)));
          return s ? `### ${s.name}\n${s.content}` : `Compétence inconnue. Disponibles : ${others.map((x) => x.name).join(", ")}`;
        };
      }
    }

    // ---- team position
    const entries = team?.spec.entry_ids ?? [];
    const isSpeaker = depth === 0 && !!team;
    const coLeads = isSpeaker ? entries.filter((id) => id !== agent.id).map((id) => team!.agents.get(id)).filter((a): a is Agent => !!a) : [];
    const blocked = new Set([...(p.chain ?? []), agent.id]);
    const delegateIds = team && !p.consultOnly && depth < MAX_DEPTH ? [...reportsOf(team.spec, agent.id), ...coLeads.map((c) => c.id)] : [];
    const delegates = [...new Set(delegateIds)].filter((id) => !blocked.has(id)).map((id) => team!.agents.get(id)).filter((a): a is Agent => !!a);
    const canDelegate = delegates.length > 0 && phase !== "cadrage";

    if (team && depth === 0) {
      const everyone = team.spec.agent_ids.map((id) => team.agents.get(id)).filter((a): a is Agent => !!a && a.id !== agent.id);
      if (everyone.length)
        sys.push("## L'équipe du projet\n" + everyone.map((m) => `- ${m.emoji} ${m.name} : ${m.role}${entries.includes(m.id) ? " (premier contact avec toi)" : ""}`).join("\n"));
      if (phase === "cadrage") sys.push(p.scopingNote ?? PHASE_CADRAGE);
      if (phase === "execution") sys.push(PHASE_EXECUTION);
    }

    if (canDelegate) {
      const bySlug = new Map(delegates.map((m) => [slugify(m.name), m]));
      sys.push(
        "## Délégation\nTu peux faire travailler ces membres avec l'outil ask_agent :\n" +
          [...bySlug].map(([slug, m]) => `- ${slug} (${m.emoji} ${m.name}) : ${m.role}`).join("\n") +
          "\nChaque membre ne voit que ton message : donne-lui tout le contexte utile. Contrôle ce qu'il te renvoie avant de conclure.",
      );
      tools.push({
        type: "function",
        function: {
          name: "ask_agent",
          description:
            "Faire travailler un membre de l'équipe : il exécute la consigne (répondre, écrire du code, tester…) et te renvoie son résultat. C'est le SEUL moyen de faire agir un membre ; ajouter une carte au tableau ne le fait pas travailler. Plusieurs appels dans la même réponse s'exécutent en parallèle.",
          parameters: {
            type: "object",
            properties: {
              agent: { type: "string", enum: [...bySlug.keys()], description: "Identifiant du membre" },
              message: { type: "string", description: "Consigne complète et autonome pour le membre" },
            },
            required: ["agent", "message"],
          },
        },
      });
      impls.ask_agent = async (args, toolCallId) => {
        const target = bySlug.get(slugify(String(args.agent ?? "")));
        if (!target) return `Membre inconnu « ${args.agent} ». Membres : ${[...bySlug.keys()].join(", ")}`;
        return slot.pause(() => runAgent({
          ...p,
          agent: target,
          input: String(args.message ?? ""),
          history: undefined,
          extra: undefined,
          consultOnly: false,
          phase: phase === "free" ? "free" : "execution",
          parentCallId: callId,
          viaToolCallId: toolCallId,
          depth: depth + 1,
          chain: [...(p.chain ?? []), agent.id],
        }));
      };
      // Parallel mode: fan-out of independent sub-tasks in one call (one decision, easier for small models than
      // several ask_agent calls in one answer), each with its own files.
      const par = parallelFor(p.ctx.projectId, effectiveModel(agent.id, agent.model));
      if (par.on) {
        sys.push(
          `## Mode parallèle\nPour plusieurs sous-tâches INDÉPENDANTES, lance-les en une fois avec delegate_parallel : elles s'exécutent en même temps (au plus ${par.maxAgents} agents à la fois). Donne à chacune une mission complète et ses fichiers, distincts d'une sous-tâche à l'autre (un fichier d'une sous-tâche est refusé aux autres). Un même membre peut recevoir plusieurs sous-tâches. Garde ask_agent pour une tâche qui a besoin du résultat d'une autre.`,
        );
        tools.push({
          type: "function",
          function: {
            name: "delegate_parallel",
            description: "Lancer EN MÊME TEMPS plusieurs sous-tâches indépendantes, chacune confiée à un membre avec ses propres fichiers. Renvoie le résultat de chacune ; un échec n'efface pas les autres résultats.",
            parameters: {
              type: "object",
              properties: {
                tasks: {
                  type: "array",
                  description: "Sous-tâches indépendantes",
                  items: {
                    type: "object",
                    properties: {
                      agent: { type: "string", enum: [...bySlug.keys()], description: "Identifiant du membre" },
                      mission: { type: "string", description: "Consigne complète et autonome" },
                      files: { type: "array", items: { type: "string" }, description: "Fichiers ou dossiers (finissant par /) de cette sous-tâche" },
                    },
                    required: ["agent", "mission"],
                  },
                },
              },
              required: ["tasks"],
            },
          },
        });
        impls.delegate_parallel = async (args) => {
          const tasks: FanOutTask[] = (Array.isArray(args.tasks) ? (args.tasks as Record<string, unknown>[]) : []).slice(0, MAX_FANOUT).map((t) => ({
            agent: String(t?.agent ?? ""),
            mission: String(t?.mission ?? ""),
            files: Array.isArray(t?.files) ? (t.files as unknown[]).map(String).filter(Boolean) : [],
          }));
          if (!tasks.length) return "Échec : aucune sous-tâche (paramètre tasks : [{agent, mission, files}]).";
          const claims = p.claims ?? new FileClaims();
          const out = await slot.pause(() =>
            fanOut(tasks, {
              claims,
              parentOwner: p.claimOwner ?? "",
              signal,
              runOne: async (t, owner) => {
                const target = bySlug.get(slugify(t.agent));
                if (!target) return `Erreur chez ${t.agent} : membre inconnu (membres : ${[...bySlug.keys()].join(", ")})`;
                const scope = t.files.length ? `\n\nTes fichiers (à toi seul : d'autres agents travaillent en même temps sur d'autres fichiers) : ${t.files.join(", ")}` : "";
                return delegate(p, callId, target, t.mission + scope, { phase: phase === "free" ? "free" : "execution", claims, claimOwner: owner });
              },
            }),
          );
          return out.refused ? `Échec : fichiers en double entre sous-tâches : ${out.refused}. Donne à chaque sous-tâche des fichiers distincts, puis relance delegate_parallel.` : fanOutSummary(out.results, par.maxAgents);
        };
      }
    }

    const excluded = new Set(p.excludeTools ?? []);
    // The user running this may be limited to some tool groups (admin space): the agent keeps only those.
    const allowed = allowedToolGroups();
    const toolAgent = allowed ? { ...agent, tools: (agent.tools ?? []).filter((t) => allowed.includes(t)) } : agent;
    for (const [def, impl] of buildTools({ ...p.ctx, agent: toolAgent })) {
      if (excluded.has(def.function.name)) continue;
      tools.push(def);
      impls[def.function.name] = guardWrites(def.function.name, impl, p.claims, p.claimOwner ?? "", agent.name);
    }
    // First contacts keep the project's decision log up to date.
    if (team && entries.includes(agent.id) && p.ctx.projectId && !excluded.has("record_decision")) {
      tools.push({
        type: "function",
        function: {
          name: "record_decision",
          description: "Consigner une décision du projet dans le journal des décisions (partagé avec toute l'équipe).",
          parameters: {
            type: "object",
            properties: { decision: { type: "string", description: "La décision, en une ou deux phrases" }, raison: { type: "string", description: "Pourquoi" } },
            required: ["decision"],
          },
        },
      });
      impls.record_decision = async (a) => {
        await appendDecision(p.ctx.workspace, String(a.decision ?? "").slice(0, 200), a.raison ? `Raison : ${a.raison}` : "", agent.name);
        return "Décision consignée dans docs/DECISIONS.md.";
      };
    }

    if (agent.tools?.includes("files_write") && !excluded.has("write_file")) sys.push(FILE_RULES);
    else if (agent.tools?.some((t) => t.startsWith("files_") || t === "run_command"))
      sys.push("## Dossier de travail\nTes outils fichiers et commandes agissent dans le dossier du projet (chemins relatifs). Commence par list_files pour t'orienter.");
    // Interface language set to English: answer in English (prompts stay French, models follow the instruction).
    if (getSettings().language === "en") sys.push("## Language\nAlways answer in English, whatever the language of these instructions. Keep tool names and file paths unchanged.");

    // Everything below changes from call to call: it goes after the stable part of the prompt,
    // so Ollama can reuse its cache for the common prefix.
    const dynamic: string[] = [];

    // Project resources: knowledge and MCP servers are granted per agent in the project's team settings.
    const project = p.ctx.projectId ? get<Project>("projects", p.ctx.projectId) : undefined;
    // The project sheet (name + description) frames every answer; it changes rarely, so it stays in the stable part.
    if (project) sys.push(`## Le projet\n« ${project.name} »${project.description ? ` : ${project.description.slice(0, 1500)}` : ""}`);
    const res = normalizeResources(project?.resources);
    // Knowledge sources: the agent's own bases (everywhere, incl. direct chats) + the project's, if granted.
    type Source = { kb_ids: string[]; tags: string[]; mode: "auto" | "tool"; top_k: number; hybrid: boolean; rerank: "none" | "mmr" | "llm" };
    const sources: Source[] = [];
    if (agent.kb_ids?.length) sources.push({ kb_ids: agent.kb_ids, ...normalizeAgentRag(agent.rag) });
    if (res.rag.kb_ids.length && res.rag.agent_ids.includes(agent.id)) sources.push(res.rag);
    if (sources.length && !excluded.has("search_knowledge")) {
      const searchAll = async (query: string, onlyTag: string | null, auto: boolean) => {
        const hits = (
          await Promise.all(
            sources
              .filter((src) => !auto || src.mode === "auto")
              .map((src) =>
                search(src.kb_ids, query, auto ? src.top_k : Math.max(5, src.top_k), {
                  tags: onlyTag ? [onlyTag] : src.tags,
                  hybrid: src.hybrid,
                  rerank: src.rerank,
                }),
              ),
          )
        ).flat();
        // Merge sources: keep each passage once, best first.
        const seen = new Set<string>();
        return hits
          .sort((a, b) => b.score - a.score)
          .filter((h) => (seen.has(h.text) ? false : (seen.add(h.text), true)))
          .slice(0, auto ? Math.max(...sources.map((x) => x.top_k)) : 6);
      };
      const tagsInUse = [...new Set(sources.flatMap((src) => tagCounts(src.kb_ids).map((t) => t.tag).filter((t) => !src.tags.length || src.tags.includes(t))))];
      if (sources.some((src) => src.mode === "auto")) {
        try {
          const hits = await searchAll(p.input, null, true);
          if (hits.length)
            dynamic.push("## Extraits de la base de connaissances (cite la source)\n" + hits.map((h) => `[${h.doc}${h.tags.length ? ` · ${h.tags.join(", ")}` : ""}] (score ${h.score.toFixed(2)})\n${h.text}`).join("\n---\n"));
        } catch (e) {
          emit({ type: "tool_result", callId, toolCallId: "rag", result: `RAG indisponible : ${String(e)}`, error: true });
        }
      }
      tools.push({
        type: "function",
        function: {
          name: "search_knowledge",
          description: "Rechercher dans la base de connaissances interne (documents indexés). Renvoie les passages les plus pertinents avec leur source.",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "question ou mots-clés" },
              ...(tagsInUse.length ? { tag: { type: "string", enum: tagsInUse, description: "limiter à une thématique (optionnel)" } } : {}),
            },
            required: ["query"],
          },
        },
      });
      impls.search_knowledge = async (a) => {
        const hits = await searchAll(String(a.query ?? ""), a.tag && tagsInUse.includes(String(a.tag)) ? String(a.tag) : null, false);
        return hits.length ? hits.map((h) => `[${h.doc}${h.tags.length ? ` · ${h.tags.join(", ")}` : ""}] ${h.text}`).join("\n---\n") : "Aucun passage pertinent.";
      };
    }

    for (const m of res.mcp.filter((x) => x.agent_ids.includes(agent.id))) {
      const server = get<McpServer>("mcp", m.server_id);
      if (!server?.enabled) continue;
      try {
        for (const t of await listMcpTools(server)) {
          const name = `${slugify(server.name)}__${t.name}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
          if (excluded.has(name)) continue;
          tools.push({ type: "function", function: { name, description: t.description?.slice(0, 1000) || t.name, parameters: t.inputSchema ?? { type: "object", properties: {} } } });
          impls[name] = (a) => callMcpTool(server, t.name, a);
        }
      } catch (e) {
        dynamic.push(`(Le serveur MCP « ${server.name} » est indisponible : ${e instanceof Error ? e.message : e})`);
      }
    }

    // Everyone working on a project sees the latest decisions.
    if (p.ctx.projectId) {
      const log = await readDecisions(p.ctx.workspace);
      if (log) dynamic.push(`## Décisions du projet (docs/DECISIONS.md, à respecter)\n${log}`);
    }

    // ---- concertation: the speaker consults the other first contacts before answering
    if (isSpeaker && coLeads.length && team!.spec.concert && phase !== "execution") {
      const opinions = await slot.pause(() => Promise.all(
        coLeads.map(async (c) => {
          const brief = `${agent.name} et toi êtes les premiers contacts de l'utilisateur sur ce projet. Voici son dernier message :\n« ${p.input} »\n\nDonne ton analyse selon ton rôle (${c.role}) : points clés, risques, approche proposée, et les questions à poser à l'utilisateur. Sois concis et concret.`;
          const out = await delegate(p, callId, c, brief, { history: p.history, consultOnly: true, phase, scopingNote: undefined });
          return `### ${c.emoji} ${c.name} (${c.role})\n${out}`;
        }),
      ));
      dynamic.push(
        "## Avis de tes co-responsables\n" +
          opinions.join("\n\n") +
          "\n\nRédige une réponse commune qui intègre ces avis (cite qui a soulevé quel point quand c'est utile) et regroupe les questions sans doublon.",
      );
    }

    if (p.extra?.length) dynamic.push(...p.extra);
    dynamic.push(`Date du jour : ${new Date().toLocaleDateString("fr-FR", { dateStyle: "full" })}.`);
    sys.push(...dynamic);

    const messages: ChatMessage[] = [{ role: "system", content: sys.join("\n\n") }, ...(p.history ?? []), { role: "user", content: p.input }];
    const toolsOk = resolveModel(effectiveModel(agent.id, agent.model)).row?.supports_tools !== false;
    const maxSteps = Math.max(1, p.maxSteps ?? (Number(getSettings().max_steps) || 8));

    let nudged = false;
    let nudgedEmpty = false;
    let nudgedCut = false;
    // Where each step's messages begin, to compact the steps older than the last two.
    const stepStarts: number[] = [];
    const firstOwn = messages.length;
    let carried = ""; // text already streamed before a nudge, kept in the final answer
    for (let step = 0; step < maxSteps; step++) {
      const last = step === maxSteps - 1;
      stepStarts.push(messages.length);
      if (step >= 3) compactOld(messages, firstOwn, stepStarts[step - 2]);
      // Last step: tools are withdrawn, so say it, or the agent describes what it "would do" next.
      if (last && step > 0 && tools.length) {
        p.onStepLimit?.();
        messages.push({ role: "user", content: "Dernière étape : tu n'as plus accès aux outils. Termine par un compte rendu factuel : ce qui est réellement fait (fichiers, commandes et résultats) et ce qui reste à faire." });
      }
      const stepStart = Date.now();
      const call = () =>
        chatStream({
          ref: agent.model,
          messages,
          tools: toolsOk && !last ? tools : undefined,
          temperature: agent.temperature,
          think: agent.think,
          agentId: agent.id,
          projectId: p.ctx.projectId || null,
          signal,
          onText: (text) => emit({ type: "text", callId, text }),
          onReasoning: (text) => emit({ type: "reasoning", callId, text }),
        });
      let res: Awaited<ReturnType<typeof chatStream>>;
      try {
        res = await call();
      } catch (e) {
        // A model call that fails (timeout, CLI crash, network) is retried once: the turn keeps its progress.
        // Not when a quota or rate limit is reached: it would fail the same way.
        if (signal?.aborted || isQuotaError(e instanceof Error ? e.message : String(e))) throw e;
        emit({ type: "text", callId, text: `\n\n_(${e instanceof Error ? e.message : String(e)} : nouvel essai)_\n\n` });
        await new Promise((r) => setTimeout(r, 3000));
        res = await call();
      }
      emit({ type: "llm", callId, model: resolveModel(effectiveModel(agent.id, agent.model)).ref, promptTokens: res.usage.prompt_tokens, completionTokens: res.usage.completion_tokens, ms: Date.now() - stepStart });
      if (!res.toolCalls.length) {
        // Small local models often announce an action ("je demande maintenant au développeur…") and stop.
        // Nudge once so the announced step actually runs (not during scoping, where asking is the goal).
        if (!nudged && tools.length && !last && phase !== "cadrage" && ANNOUNCES_ACTION.test(res.content.slice(-400))) {
          nudged = true;
          carried += res.content.trim() + "\n\n";
          messages.push({ role: "assistant", content: res.content });
          messages.push({ role: "user", content: "Tu viens d'annoncer une action sans l'exécuter. Exécute-la maintenant avec l'outil approprié, puis donne ta réponse finale complète." });
          emit({ type: "text", callId, text: "\n\n" });
          continue;
        }
        // A final answer that is only a tool call written as text is not an answer: drop the raw block.
        const text = stripTextToolCalls(res.content);
        // A tool call cut before its end (a very long file, an engine limit) never ran: ask to send it again, smaller.
        if (hasIncompleteCall(res.content) && !nudgedCut && !last && tools.length) {
          nudgedCut = true;
          messages.push({ role: "assistant", content: res.content });
          messages.push({ role: "user", content: "Ton dernier appel d'outil a été coupé avant la fin, il n'a pas été exécuté. Renvoie-le, en le découpant en plusieurs appels plus petits si besoin (un fichier ou quelques modifications par appel)." });
          continue;
        }
        // An empty answer mid-task (it happens with CLI engines) is not a conclusion: ask once to go on.
        if (!text.trim() && !carried && !nudgedEmpty && !last && tools.length) {
          nudgedEmpty = true;
          messages.push({ role: "assistant", content: res.content || "(réponse vide)" });
          messages.push({ role: "user", content: "Ta réponse est vide. Continue la tâche avec les outils, ou donne ton compte rendu final si tout est fait." });
          continue;
        }
        const content = (carried + text).trim() || "(pas de réponse : l'agent s'est arrêté sans conclure)";
        emit({ type: "agent_end", callId, content });
        return content;
      }
      messages.push({ role: "assistant", content: res.content || null, tool_calls: res.toolCalls });
      const results = await Promise.all(
        res.toolCalls.map(async (tc) => {
          let args: Record<string, unknown> = {};
          let out: string;
          let error = false;
          let announced = false;
          try {
            args = parseArgs(tc.function.arguments);
            emit({ type: "tool_call", callId, toolCallId: tc.id, name: tc.function.name, args });
            announced = true;
            const impl = impls[tc.function.name];
            out = impl ? await impl(args, tc.id) : `Outil inconnu : ${tc.function.name}`;
            error = !impl;
          } catch (e) {
            if (signal?.aborted) throw e;
            if (!announced) emit({ type: "tool_call", callId, toolCallId: tc.id, name: tc.function.name, args: tc.function.arguments });
            out = `Erreur : ${e instanceof Error ? e.message : String(e)}`;
            error = true;
          }
          emit({ type: "tool_result", callId, toolCallId: tc.id, result: out.slice(0, 2000), error });
          return { id: tc.id, out };
        }),
      );
      const limit = toolResultLimit(effectiveModel(agent.id, agent.model));
      for (const r of results) messages.push({ role: "tool", tool_call_id: r.id, content: clip(r.out, limit) });
    }
    return "(limite d'étapes atteinte)";
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    emit({ type: "error", callId, message });
    // In a delegation the calling agent gets the error as text and can react; task runs want the real error.
    if (depth > 0 && !p.throwErrors && !signal?.aborted) return `Erreur chez ${agent.name} : ${message}`;
    throw e;
  }
}

/** Load the runtime team (agents by id) for a spec. */
export function teamRuntime(spec: TeamSpec): TeamRuntime {
  const agents = new Map(list<Agent>("agents").map((a) => [a.id, a]));
  return { spec: { ...spec, agent_ids: spec.agent_ids.filter((id) => agents.has(id)), entry_ids: spec.entry_ids.filter((id) => agents.has(id)) }, agents };
}
