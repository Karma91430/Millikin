"use client";

import { Brain, CheckCircle2, ChevronLeft, ChevronRight, Code2, Cpu, Database, Eye, Feather, Gauge, Hammer, HardDrive, Loader2, MemoryStick, MessageSquare, Play, RefreshCw, Search, ShieldCheck, Star, TriangleAlert, XCircle, Zap } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { useT } from "@/i18n";
import type { Hardware } from "@/lib/machine";
import type { CatalogInfo, CatalogSyncJob } from "@/lib/modelCatalog";
import { commandsFor, ROLES, type Assessment, type Backend, type Cap, type LibraryFacets, type LibraryModel, type LibraryPage, type LibrarySort, type MissingModel, type Role, type RoleRecommendation, type SourceKind, type Use } from "@/lib/modelLibrary";
import { api, useData } from "../api";
import { Badge, Button, cx, ErrorNote, Input, PageHeader, Select } from "../ui";

type MachineInfo = {
  hardware: Hardware;
  numCtx: number;
  defaults: { chat: string; embedding: string };
  ollama: { version?: string; installed: { name: string; size: number; parameter_size?: string }[]; loaded: { name: string; size: number; size_vram: number }[]; error?: string };
  models: LibraryModel[];
  recommendations: { use: Use; best?: string; lighter?: string; ambitious?: string }[];
  measured: Record<string, number>;
  roles: RoleRecommendation[];
  missing: MissingModel[];
  catalog: CatalogInfo;
};
type LibraryResponse = LibraryPage<LibraryModel> & { facets: LibraryFacets; modelMemoryGB: number; catalog: CatalogInfo };
type Bench = { tokensPerSec?: number; promptTokensPerSec?: number; loadSec?: number; error?: string };

const USES: Record<Use, { label: string; hint: string; icon: typeof Brain }> = {
  general: { label: "Agents et chat", hint: "Modèle par défaut des agents : outils et bon français", icon: MessageSquare },
  code: { label: "Code", hint: "Développeurs, revue de code, scripts", icon: Code2 },
  reasoning: { label: "Raisonnement", hint: "Chefs d'équipe, planification, décisions", icon: Brain },
  vision: { label: "Vision", hint: "Lire des images, captures et documents scannés", icon: Eye },
  light: { label: "Rapide et léger", hint: "Tâches simples, tri, résumés courts", icon: Feather },
  embedding: { label: "Embeddings (RAG)", hint: "Indexation et recherche dans les connaissances", icon: Database },
};
const ROLE_INFO: Record<Role, { label: string; hint: string; icon: typeof Brain }> = {
  lead: { label: "Premier contact", hint: "Planifie, délègue et décide : outils et raisonnement", icon: Star },
  builder: { label: "Développeur", hint: "Écrit le code avec les outils : fiable et rapide", icon: Hammer },
  reviewer: { label: "Reviewer", hint: "Relit et vérifie le travail : la qualité avant la vitesse", icon: ShieldCheck },
  embedding: { label: "Embeddings (RAG)", hint: "Indexation et recherche dans les connaissances", icon: Database },
};
const SORTS: { id: LibrarySort; label: string }[] = [
  { id: "quality", label: "Qualité" },
  { id: "popularity", label: "Popularité" },
  { id: "recent", label: "Récence" },
  { id: "size", label: "Taille" },
  { id: "speed", label: "Vitesse" },
];
const BACKEND_LABEL: Record<Backend, string> = { ollama: "Ollama", vllm: "vLLM", llamacpp: "llama.cpp" };
const CAPS: { id: Cap; label: string }[] = [
  { id: "tools", label: "outils" },
  { id: "thinking", label: "réflexion" },
  { id: "vision", label: "images" },
];
// Parameter ranges (billions, all parameters for MoE): "min-max", empty bound = open.
const PARAM_RANGES = ["", "0-4", "4-15", "15-40", "40-150", "150-"];
// Memory budgets to judge against, besides this machine: one or several NVIDIA GPUs (80 GB each), a DGX node (8 × 80 or 8 × 141 GB).
const BUDGETS = [24, 48, 80, 160, 320, 640, 1128];
const PAGE_SIZE = 40;
/** The Ollama tag of a model, if it has one (what `ollama pull` and the default model need). */
const ollamaTag = (m: LibraryModel) => (m.sources ? m.sources.find((s) => s.kind === "ollama")?.tag : m.name);
// Status colours carry an icon and a label too, never colour alone.
const FIT = {
  smooth: { label: "Fluide", color: "#10b981", icon: CheckCircle2 },
  tight: { label: "Possible, serré", color: "#f59e0b", icon: TriangleAlert },
  too_big: { label: "Trop lourd", color: "#ef4444", icon: XCircle },
} as const;

function FitBadge({ fit }: { fit: Assessment["fit"] }) {
  const { t } = useT();
  const f = FIT[fit];
  return (
    <span className="inline-flex items-center gap-1 text-[11px] font-medium" style={{ color: f.color }}>
      <f.icon size={12} /> {t(f.label)}
    </span>
  );
}

/** Expected quality, 1 to 5 (tier of the model library). */
function TierMeter({ tier }: { tier: number }) {
  const { t } = useT();
  return (
    <span className="inline-flex items-center gap-1.5" title={t("Qualité attendue : niveau {n} sur 5", { n: tier })}>
      <span className="flex gap-0.5">
        {[1, 2, 3, 4, 5].map((i) => (
          <span key={i} className={cx("h-2.5 w-1.5 rounded-sm", i <= tier ? "bg-accent" : "bg-surface-3")} />
        ))}
      </span>
      <span className="text-[11px] tabular-nums text-fg-muted">{tier}/5</span>
    </span>
  );
}

function Stat({ icon: Icon, label, value, sub }: { icon: typeof Cpu; label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-xl border border-line bg-surface-1 p-4">
      <div className="flex items-center gap-2 text-xs text-fg-muted">
        <Icon size={14} /> {label}
      </div>
      <div className="mt-1 text-lg font-semibold">{value}</div>
      {sub && <div className="text-xs text-fg-subtle">{sub}</div>}
    </div>
  );
}

export function MachineView({ onChange }: { onChange: () => void }) {
  const { t, lang } = useT();
  // Picks by role for Ollama (this machine) or for vLLM (Hugging Face weights on NVIDIA GPUs).
  const [roleBackend, setRoleBackend] = useState<"" | "vllm">("");
  const info = useData<MachineInfo>(`/api/machine${roleBackend ? `?backend=${roleBackend}` : ""}`);
  const [libTick, setLibTick] = useState(0);
  const [pulling, setPulling] = useState<{ model: string; pct?: number; status: string } | null>(null);
  const [bench, setBench] = useState<Record<string, Bench | "running">>({});
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const d = info.data;
  const hw = d?.hardware;
  const byName = new Map((d?.models ?? []).map((m) => [m.name, m]));
  const gb = (n: number) => `${n < 10 ? n.toFixed(1) : Math.round(n)} ${lang === "en" ? "GB" : "Go"}`;

  async function install(model: string) {
    if (pulling) return;
    setError(undefined);
    setNotice(undefined);
    setPulling({ model, status: "" });
    try {
      const r = await fetch("/api/ollama", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "pull", model }) });
      if (!r.ok || !r.body) throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`);
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let ok = false;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const l of lines.filter((x) => x.trim())) {
          const j = JSON.parse(l) as { status?: string; total?: number; completed?: number; error?: string };
          if (j.error) throw new Error(j.error);
          if (j.status === "success") ok = true;
          setPulling({ model, status: j.status ?? "", pct: j.total ? Math.round(((j.completed ?? 0) / j.total) * 100) : undefined });
        }
      }
      if (!ok) throw new Error(t("Téléchargement interrompu avant la fin"));
      setNotice(t("{model} est installé.", { model }));
      info.reload();
      setLibTick((n) => n + 1);
      onChange();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPulling(null);
    }
  }

  async function makeDefault(model: string, kind: "chat" | "embedding") {
    await api("/api/settings", { method: "POST", json: kind === "chat" ? { default_model: `ollama/${model}` } : { embedding_model: `ollama/${model}` } });
    setNotice(
      kind === "chat"
        ? t("{model} est maintenant le modèle par défaut des agents.", { model })
        : t("{model} est maintenant le modèle d'embedding. Réindexe les bases de connaissances pour en profiter.", { model }),
    );
    info.reload();
    onChange();
  }

  async function runBench(model: string) {
    setBench((b) => ({ ...b, [model]: "running" }));
    try {
      const r = await api<Bench>("/api/machine/bench", { method: "POST", json: { model } });
      setBench((b) => ({ ...b, [model]: r }));
      // The measured speed is kept by the server: the library shows it instead of the estimate.
      info.reload();
    } catch (e) {
      setBench((b) => ({ ...b, [model]: { error: e instanceof Error ? e.message : String(e) } }));
    }
  }

  function actions(m: LibraryModel, kind: "chat" | "embedding") {
    const tag = ollamaTag(m);
    // Without an Ollama tag (vLLM weights only), the row shows the hf-models commands instead.
    if (!tag) return null;
    const isDefault = kind === "chat" ? d?.defaults.chat === tag : d?.defaults.embedding === tag;
    if (!m.installed)
      return (
        <Button size="sm" onClick={() => install(tag)} disabled={!!pulling || m.fit === "too_big"} title={m.fit === "too_big" ? t("Trop lourd pour cette machine") : undefined}>
          {pulling?.model === tag ? (
            <>
              <Loader2 size={12} className="animate-spin" /> {pulling.pct !== undefined ? `${pulling.pct} %` : "…"}
            </>
          ) : (
            t("Installer ({size})", { size: gb(m.sizeGB) })
          )}
        </Button>
      );
    return isDefault ? (
      <Badge color="#7c6cf6">{t("par défaut")}</Badge>
    ) : (
      <Button size="sm" variant="soft" onClick={() => makeDefault(tag, kind)}>
        {t("Utiliser par défaut")}
      </Button>
    );
  }

  const caps = (m: Assessment) => [m.tools && t("outils"), m.thinking && t("réflexion"), m.vision && t("images"), m.uses.includes("embedding") && "embeddings"].filter(Boolean).join(" · ");

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title={t("Machine")}
        subtitle={t("Performances de cet ordinateur et modèles Ollama les plus adaptés.")}
        actions={
          <Button onClick={info.reload}>
            <RefreshCw size={15} /> {t("Actualiser")}
          </Button>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        {!d || !hw ? (
          <div className="flex items-center gap-2 text-sm text-fg-muted">
            <Loader2 size={15} className="animate-spin" /> {t("Analyse de la machine…")}
          </div>
        ) : (
          <div className="flex flex-col gap-6">
            <ErrorNote>{error}</ErrorNote>
            {notice && (
              <div className="flex items-center gap-2 rounded-lg bg-emerald-500/10 px-3 py-2 text-sm text-emerald-400">
                <CheckCircle2 size={15} /> {notice}
              </div>
            )}

            {/* hardware */}
            <section className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-5">
              <Stat
                icon={Cpu}
                label={t("Processeur")}
                value={hw.cpu}
                sub={`${t("{n} cœurs", { n: hw.cores })}${hw.perfCores ? ` (${t("{p} performance", { p: hw.perfCores })})` : ""} · ${hw.os}`}
              />
              <Stat icon={MemoryStick} label={hw.unified ? t("Mémoire unifiée") : t("Mémoire vive")} value={gb(hw.ramGB)} sub={t("{free} libres en ce moment", { free: gb(hw.freeRamGB) })} />
              <Stat
                icon={Gauge}
                label={t("Accélération")}
                value={hw.acceleration === "metal" ? t("GPU Apple (Metal)") : hw.acceleration === "cuda" ? t("GPU NVIDIA (CUDA)") : t("Processeur seul")}
                sub={hw.gpus.map((g) => [g.name, g.cores && t("{n} cœurs GPU", { n: g.cores }), g.vramGB && gb(g.vramGB)].filter(Boolean).join(" · ")).join(", ") || t("Aucun GPU détecté")}
              />
              <Stat icon={HardDrive} label={t("Disque disponible")} value={hw.diskFreeGB !== undefined ? gb(hw.diskFreeGB) : "—"} sub={t("Les modèles sont stockés dans ~/.ollama")} />
              <Stat
                icon={Zap}
                label="Ollama"
                value={d.ollama.version ? `v${d.ollama.version}` : t("injoignable")}
                sub={d.ollama.error || t("{n} modèle(s) installé(s), {l} chargé(s)", { n: d.ollama.installed.length, l: d.ollama.loaded.length })}
              />
            </section>

            {/* memory budget */}
            <section className="rounded-xl border border-line bg-surface-1 p-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div className="text-sm font-semibold">{t("Mémoire disponible pour les modèles : ≈ {n}", { n: gb(hw.modelMemoryGB) })}</div>
                <div className="text-xs text-fg-subtle">{t("Contexte réglé à {n} tokens · bande passante ≈ {bw} Go/s", { n: d.numCtx, bw: hw.bandwidthGBs })}</div>
              </div>
              <p className="mt-1 text-xs text-fg-muted">
                {hw.unified
                  ? t("Sur Mac, le GPU partage la mémoire avec le système : environ deux tiers sont utilisables par un modèle. Un modèle doit tenir entièrement dans cette enveloppe, avec son contexte, pour rester rapide.")
                  : hw.acceleration === "cuda"
                    ? t("Un modèle qui dépasse la mémoire du GPU déborde sur la mémoire vive et devient beaucoup plus lent.")
                    : t("Sans GPU, les modèles tournent sur le processeur : privilégie les petits modèles (4B et moins).")}
              </p>
              {d.ollama.loaded.length > 0 && (
                <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-fg-subtle">{t("Chargés maintenant :")}</span>
                  {d.ollama.loaded.map((m) => (
                    <Badge key={m.name}>
                      {m.name} · {gb(m.size / 1024 ** 3)}
                      {m.size_vram < m.size ? ` · ${t("{p} % sur GPU", { p: Math.round((m.size_vram / m.size) * 100) })}` : ""}
                    </Badge>
                  ))}
                </div>
              )}
            </section>

            {/* recommendations */}
            <section>
              <h2 className="mb-3 text-sm font-semibold">{t("Recommandations pour cette machine")}</h2>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2 2xl:grid-cols-3">
                {d.recommendations.map((r) => {
                  const u = USES[r.use];
                  const best = r.best ? byName.get(r.best) : undefined;
                  return (
                    <div key={r.use} className="flex flex-col gap-3 rounded-xl border border-line bg-surface-1 p-4">
                      <div className="flex items-start gap-2">
                        <u.icon size={16} className="mt-0.5 text-accent" />
                        <div>
                          <div className="text-sm font-semibold">{t(u.label)}</div>
                          <div className="text-xs text-fg-muted">{t(u.hint)}</div>
                        </div>
                      </div>
                      {best ? (
                        <div className="rounded-lg border border-line bg-surface-2 p-3">
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-sm font-semibold">{best.name}</span>
                            {best.installed && <Badge>{t("installé")}</Badge>}
                            <span className="ml-auto">
                              <FitBadge fit={best.fit} />
                            </span>
                          </div>
                          <div className="mt-1 text-xs text-fg-muted">{t(best.note)}</div>
                          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-fg-subtle">
                            <span>{t("≈ {n} en mémoire", { n: gb(best.needGB) })}</span>
                            {best.tokensPerSec && <span>{t("≈ {n} tokens/s estimés", { n: best.tokensPerSec })}</span>}
                            {caps(best) && <span>{caps(best)}</span>}
                            <span className="ml-auto">{actions(best, r.use === "embedding" ? "embedding" : "chat")}</span>
                          </div>
                        </div>
                      ) : (
                        <div className="text-xs text-fg-subtle">{t("Aucun modèle de cette catégorie ne tient confortablement dans la mémoire disponible.")}</div>
                      )}
                      {(r.lighter || r.ambitious) && (
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-fg-muted">
                          {r.lighter && (
                            <span>
                              {t("Plus rapide :")} <span className="font-mono text-fg">{r.lighter}</span>
                            </span>
                          )}
                          {r.ambitious && (
                            <span>
                              {t("Plus ambitieux (serré) :")} <span className="font-mono text-fg">{r.ambitious}</span>
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>

            {/* installed: real speed */}
            {d.ollama.installed.length > 0 && (
              <section>
                <h2 className="mb-1 text-sm font-semibold">{t("Vitesse réelle des modèles installés")}</h2>
                <p className="mb-3 text-xs text-fg-muted">{t("Un test court (environ 160 tokens) mesure la vitesse de génération sur cette machine. Le premier test charge le modèle en mémoire.")}</p>
                <div className="overflow-hidden rounded-xl border border-line">
                  {d.ollama.installed.map((m) => {
                    const b = bench[m.name];
                    const est = byName.get(m.name.replace(/:latest$/, ""))?.estimatedTokensPerSec;
                    const kept = d.measured[m.name.replace(/:latest$/, "")];
                    const isEmbedding = /embed|bge|nomic/i.test(m.name);
                    return (
                      <div key={m.name} className="flex flex-wrap items-center gap-3 border-b border-line bg-surface-1 px-4 py-2.5 text-sm last:border-0">
                        <span className="min-w-48 font-mono">{m.name}</span>
                        <span className="text-xs text-fg-subtle">
                          {gb(m.size / 1024 ** 3)}
                          {m.parameter_size ? ` · ${m.parameter_size}` : ""}
                        </span>
                        {est && <span className="text-xs text-fg-subtle">{t("estimé ≈ {n} tok/s", { n: est })}</span>}
                        <span className="ml-auto flex items-center gap-3">
                          {b === "running" ? (
                            <span className="flex items-center gap-1.5 text-xs text-fg-muted">
                              <Loader2 size={13} className="animate-spin" /> {t("test en cours…")}
                            </span>
                          ) : b?.error ? (
                            <span className="text-xs text-red-400">{b.error}</span>
                          ) : b ? (
                            <span className="text-xs">
                              <b className="text-sm text-emerald-400">{b.tokensPerSec} tok/s</b>
                              <span className="text-fg-subtle">
                                {" · "}
                                {t("lecture {n} tok/s", { n: b.promptTokensPerSec ?? "—" })}
                                {b.loadSec ? ` · ${t("chargement {n} s", { n: b.loadSec })}` : ""}
                              </span>
                            </span>
                          ) : kept ? (
                            <span className="text-xs text-fg-muted">{t("dernière mesure : {n} tok/s", { n: kept })}</span>
                          ) : null}
                          {!isEmbedding && (
                            <Button size="sm" variant="soft" onClick={() => runBench(m.name)} disabled={b === "running"}>
                              <Play size={12} /> {t("Tester la vitesse")}
                            </Button>
                          )}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* model library */}
            <section>
              <h2 className="text-sm font-semibold">{t("Bibliothèque de modèles")}</h2>
              <p className="mb-3 text-xs text-fg-muted">{t("Modèles open-weight d'Ollama et de Hugging Face classés par profil, qualité et taille, jugés pour cette machine, avec les rôles qu'ils tiennent bien dans Millikin.")}</p>
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <span className="mr-1 text-xs text-fg-subtle">{t("Conseils par rôle pour")}</span>
                <button onClick={() => setRoleBackend("")} className={chip(!roleBackend)}>
                  {t("Ollama (cette machine)")}
                </button>
                <button onClick={() => setRoleBackend("vllm")} className={chip(roleBackend === "vllm")}>
                  {t("vLLM (GPU NVIDIA)")}
                </button>
              </div>

              {/* best model per Millikin role */}
              <div className="mb-4 grid grid-cols-1 gap-3 md:grid-cols-2 2xl:grid-cols-4">
                {d.roles.map((r) => {
                  const role = ROLE_INFO[r.role];
                  const best = r.best ? byName.get(r.best.name) : undefined;
                  return (
                    <div key={r.role} className="flex flex-col gap-2 rounded-xl border border-line bg-surface-1 p-3">
                      <div className="flex items-start gap-2">
                        <role.icon size={15} className="mt-0.5 text-accent" />
                        <div>
                          <div className="text-sm font-semibold">{t(role.label)}</div>
                          <div className="text-[11px] text-fg-muted">{t(role.hint)}</div>
                        </div>
                      </div>
                      {best ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-sm font-semibold">{best.name}</span>
                          <FitBadge fit={best.fit} />
                          {r.best?.estimated && <Badge>{t("estimé")}</Badge>}
                          <span className="ml-auto">
                            {roleBackend === "vllm" && best.sources?.[0] ? <span className="font-mono text-[10px] text-fg-subtle select-all">{commandsFor(best.sources[0]).at(-1)}</span> : actions(best, r.role === "embedding" ? "embedding" : "chat")}
                          </span>
                        </div>
                      ) : (
                        <div className="text-xs text-fg-subtle">{t("Aucun modèle de ce rôle ne tient confortablement dans la mémoire disponible.")}</div>
                      )}
                      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-fg-muted">
                        {r.lighter && (
                          <span>
                            {t("Plus léger :")} <span className="font-mono text-fg">{r.lighter.name}</span>
                          </span>
                        )}
                        {r.ambitious && (
                          <span>
                            {t("Plus ambitieux :")} <span className="font-mono text-fg">{r.ambitious.name}</span>
                          </span>
                        )}
                        {r.installed && r.installed !== r.best?.name && (
                          <span>
                            {t("Déjà installé :")} <span className="font-mono text-fg">{r.installed}</span>
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              {d.missing.length > 0 && (
                <div className="mb-4 rounded-lg border border-line bg-surface-1 px-3 py-2 text-xs text-fg-muted">
                  <span className="mr-2">{t("Conseillés mais pas installés ({size} à télécharger) :", { size: gb(d.missing.reduce((n, m) => n + m.sizeGB, 0)) })}</span>
                  {d.missing.map((m) => (
                    <span key={m.name} className="mr-3 inline-flex items-center gap-1" title={m.pull}>
                      <span className="font-mono text-fg">{m.name}</span>
                      <span className="text-fg-subtle">({gb(m.sizeGB)})</span>
                    </span>
                  ))}
                </div>
              )}

              <LibraryBrowser hw={hw} gb={gb} actions={actions} refresh={libTick} onCatalogChange={info.reload} />
            </section>
          </div>
        )}
      </div>
    </div>
  );
}

const chip = (on: boolean) => cx("rounded-full border px-2.5 py-1 text-xs", on ? "border-accent bg-accent/15" : "border-line text-fg-muted hover:text-fg");
const COMMERCIAL = { yes: { label: "usage commercial", color: "#10b981" }, terms: { label: "commercial sous conditions", color: "#f59e0b" }, no: { label: "non commercial", color: "#ef4444" } } as const;

/**
 * The whole model library (curated core + extended catalogue), searched, filtered, sorted and paged by the server
 * (/api/machine/library), with the commands to get each model from each source.
 */
function LibraryBrowser({ hw, gb, actions, refresh, onCatalogChange }: { hw: Hardware; gb: (n: number) => string; actions: (m: LibraryModel, kind: "chat" | "embedding") => ReactNode; refresh: number; onCatalogChange: () => void }) {
  const { t, lang } = useT();
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const [source, setSource] = useState<SourceKind | "">("");
  const [backend, setBackend] = useState<Backend | "">("");
  const [publisher, setPublisher] = useState("");
  const [profile, setProfile] = useState<Use | "">("");
  const [role, setRole] = useState<Role | "">("");
  const [caps, setCaps] = useState<Cap[]>([]);
  const [params, setParams] = useState("");
  const [curated, setCurated] = useState<"" | "1" | "0">("");
  const [commercial, setCommercial] = useState(false);
  const [fitsOnly, setFitsOnly] = useState(false);
  const [installedOnly, setInstalledOnly] = useState(false);
  const [memGB, setMemGB] = useState(0);
  const [sort, setSort] = useState<LibrarySort>("quality");
  const [page, setPage] = useState(1);
  const [sync, setSync] = useState<CatalogSyncJob>();
  const [syncError, setSyncError] = useState<string>();

  // Search as one types, without a request per keystroke.
  useEffect(() => {
    const timer = setTimeout(() => setQ(text.trim()), 300);
    return () => clearTimeout(timer);
  }, [text]);
  const [minP, maxP] = params.split("-");
  const query = new URLSearchParams(
    Object.entries({ q, source, backend, publisher, profile, role, caps: caps.join(","), minParams: minP ?? "", maxParams: maxP ?? "", curated, commercial: commercial ? "1" : "", fits: fitsOnly ? "1" : "", installed: installedOnly ? "1" : "", memGB: memGB ? String(memGB) : "", sort, page: String(page), pageSize: String(PAGE_SIZE), r: String(refresh) }).filter(([, v]) => v !== ""),
  );
  const lib = useData<LibraryResponse>(`/api/machine/library?${query}`);
  const data = lib.data;
  // Any filter change goes back to the first page.
  const set = <T,>(setter: (v: T) => void) => (v: T) => {
    setter(v);
    setPage(1);
  };

  // While a resync runs, follow its progress; reload the library when it ends.
  const reloadLib = lib.reload;
  useEffect(() => {
    if (!sync?.running) return;
    const timer = setInterval(async () => {
      const r = await api<{ sync: CatalogSyncJob }>("/api/machine/catalog").catch(() => undefined);
      if (!r) return;
      setSync(r.sync);
      if (!r.sync.running) {
        reloadLib();
        onCatalogChange();
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [sync?.running, reloadLib, onCatalogChange]);

  async function resync() {
    setSyncError(undefined);
    try {
      setSync((await api<{ sync: CatalogSyncJob }>("/api/machine/catalog", { method: "POST" })).sync);
    } catch (e) {
      setSyncError(e instanceof Error ? e.message : String(e));
    }
  }

  const budget = data?.modelMemoryGB ?? hw.modelMemoryGB;
  const items = data?.items ?? [];
  const maxNeed = Math.max(budget, ...items.map((m) => m.needGB));
  const info = data?.catalog;
  const date = (iso?: string) => (iso ? new Date(iso).toLocaleDateString(lang === "en" ? "en-GB" : "fr-FR") : "—");
  const paramsText = (m: LibraryModel) => (m.totalParams ? t("{total}B ({active}B actifs)", { total: m.totalParams, active: m.params }) : `${m.params}B`);
  const capsText = (m: Assessment) => [m.tools && t("outils"), m.thinking && t("réflexion"), m.vision && t("images"), m.uses.includes("embedding") && "embeddings"].filter(Boolean).join(" · ");
  const speed = (m: LibraryModel) =>
    m.tokensPerSec === undefined || memGB ? (
      "—"
    ) : m.speedSource === "measured" ? (
      <span title={t("Mesuré sur cette machine (estimation : ≈ {n} tok/s)", { n: m.estimatedTokensPerSec ?? "—" })}>
        <b className="text-emerald-400">{m.tokensPerSec} tok/s</b> <span className="text-fg-subtle">{t("mesuré")}</span>
      </span>
    ) : (
      `≈ ${m.tokensPerSec} tok/s`
    );
  const select = "h-8 w-auto py-0 text-xs";

  return (
    <>
      {/* catalogue origin and resync */}
      <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface-1 px-3 py-2 text-xs text-fg-muted">
        <Database size={14} className="text-accent" />
        {info && (
          <span>
            {t("Catalogue : {n} modèles dont {c} vérifiés", { n: info.total, c: info.curated })}
            {info.counts.ollama !== undefined && ` · Ollama ${info.counts.ollama} · Hugging Face ${info.counts.huggingface}`}
            {" · "}
            {info.origin === "synced" ? t("mis à jour le {d}", { d: date(info.generatedAt) }) : info.origin === "snapshot" ? t("instantané du {d}", { d: date(info.generatedAt) }) : t("noyau vérifié seulement")}
          </span>
        )}
        <span className="ml-auto flex items-center gap-2">
          {sync?.running && (
            <span className="flex items-center gap-1.5">
              <Loader2 size={13} className="animate-spin" /> {sync.progress[sync.progress.length - 1] ?? t("Mise à jour…")}
            </span>
          )}
          {!sync?.running && sync?.result && <span className="text-emerald-400">{t("{n} modèles synchronisés", { n: sync.result.models })}</span>}
          {!sync?.running && (sync?.error || syncError) && <span className="text-red-400">{sync?.error || syncError}</span>}
          <Button size="sm" onClick={resync} disabled={sync?.running} title={t("Relit les métadonnées publiques (Hugging Face, ollama.com, vLLM) ; aucun poids n'est téléchargé. Quelques minutes.")}>
            <RefreshCw size={12} /> {t("Mettre à jour le catalogue")}
          </Button>
        </span>
      </div>

      {/* filters */}
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <div className="relative w-full max-w-sm">
          <Search size={14} className="absolute top-2.5 left-2.5 text-fg-subtle" />
          <Input value={text} onChange={(e) => (setText(e.target.value), setPage(1))} placeholder={t("Rechercher : nom, famille, éditeur, dépôt…")} className="h-8 pl-8 text-xs" />
        </div>
        <Select value={source} onChange={(e) => set(setSource)(e.target.value as SourceKind | "")} className={select} aria-label={t("Source")}>
          <option value="">{t("Toutes les sources")}</option>
          <option value="ollama">Ollama</option>
          <option value="huggingface">Hugging Face</option>
        </Select>
        <Select value={backend} onChange={(e) => set(setBackend)(e.target.value as Backend | "")} className={select} aria-label={t("Moteur")}>
          <option value="">{t("Tous les moteurs")}</option>
          {(Object.keys(BACKEND_LABEL) as Backend[]).map((b) => (
            <option key={b} value={b}>
              {BACKEND_LABEL[b]} ({data?.facets.backends[b] ?? "…"})
            </option>
          ))}
        </Select>
        <Select value={publisher} onChange={(e) => set(setPublisher)(e.target.value)} className={select} aria-label={t("Éditeur")}>
          <option value="">{t("Tous les éditeurs")}</option>
          {(data?.facets.publishers ?? []).map(([p, n]) => (
            <option key={p} value={p}>
              {p} ({n})
            </option>
          ))}
        </Select>
        <Select value={params} onChange={(e) => set(setParams)(e.target.value)} className={select} aria-label={t("Paramètres")}>
          {PARAM_RANGES.map((r) => (
            <option key={r} value={r}>
              {r === "" ? t("Toutes les tailles") : r.endsWith("-") ? t("plus de {n}B", { n: r.slice(0, -1) }) : r.startsWith("0-") ? t("jusqu'à {n}B", { n: r.slice(2) }) : `${r.replace("-", "–")}B`}
            </option>
          ))}
        </Select>
        <Select value={curated} onChange={(e) => set(setCurated)(e.target.value as "" | "1" | "0")} className={select} aria-label={t("Niveau")}>
          <option value="">{t("Vérifiés et estimés")}</option>
          <option value="1">{t("Vérifiés seulement")}</option>
          <option value="0">{t("Estimés seulement")}</option>
        </Select>
        <Select value={memGB} onChange={(e) => set(setMemGB)(Number(e.target.value))} className={select} aria-label={t("Juger pour")} title={t("Mémoire avec laquelle juger les modèles : cette machine, ou un serveur GPU (vLLM) joint d'ici")}>
          <option value={0}>{t("Juger pour cette machine ({n})", { n: gb(hw.modelMemoryGB) })}</option>
          {BUDGETS.map((g) => (
            <option key={g} value={g}>
              {t("Juger pour {n} de mémoire GPU", { n: gb(g) })}
            </option>
          ))}
        </Select>
      </div>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="mr-1 text-xs text-fg-subtle">{t("Profil")}</span>
        <button onClick={() => set(setProfile)("")} className={chip(!profile)}>
          {t("Tous")}
        </button>
        {(Object.keys(USES) as Use[]).map((u) => (
          <button key={u} onClick={() => set(setProfile)(profile === u ? "" : u)} className={chip(profile === u)}>
            {t(USES[u].label)}
          </button>
        ))}
        <span className="mr-1 ml-3 text-xs text-fg-subtle">{t("Capacités")}</span>
        {CAPS.map((c) => (
          <button key={c.id} onClick={() => set(setCaps)(caps.includes(c.id) ? caps.filter((x) => x !== c.id) : [...caps, c.id])} className={chip(caps.includes(c.id))}>
            {t(c.label)}
          </button>
        ))}
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span className="mr-1 text-xs text-fg-subtle">{t("Rôle")}</span>
        <button onClick={() => set(setRole)("")} className={chip(!role)}>
          {t("Tous")}
        </button>
        {ROLES.map((r) => (
          <button key={r} onClick={() => set(setRole)(role === r ? "" : r)} className={chip(role === r)}>
            {t(ROLE_INFO[r].label)}
          </button>
        ))}
        <label className="ml-2 flex items-center gap-2 text-xs text-fg-muted">
          <input type="checkbox" checked={fitsOnly} onChange={(e) => set(setFitsOnly)(e.target.checked)} className="accent-[var(--accent)]" />
          {memGB ? t("Tient dans {n}", { n: gb(memGB) }) : t("Tient sur ma machine")}
        </label>
        <label className="flex items-center gap-2 text-xs text-fg-muted">
          <input type="checkbox" checked={installedOnly} onChange={(e) => set(setInstalledOnly)(e.target.checked)} className="accent-[var(--accent)]" />
          {t("Installés seulement")}
        </label>
        <label className="flex items-center gap-2 text-xs text-fg-muted">
          <input type="checkbox" checked={commercial} onChange={(e) => set(setCommercial)(e.target.checked)} className="accent-[var(--accent)]" />
          {t("Usage commercial permis")}
        </label>
        <span className="ml-auto flex flex-wrap items-center gap-1 text-xs text-fg-subtle">
          {t("Trier par")}
          {SORTS.map((o) => (
            <button key={o.id} onClick={() => set(setSort)(o.id)} className={chip(sort === o.id)}>
              {t(o.label)}
            </button>
          ))}
        </span>
      </div>

      <ErrorNote>{lib.error}</ErrorNote>
      <div className="overflow-x-auto rounded-xl border border-line">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-line bg-surface-1 text-left text-xs text-fg-muted">
              <th className="px-4 py-2 font-medium">{t("Modèle")}</th>
              <th className="px-4 py-2 font-medium">{t("Qualité")}</th>
              <th className="px-4 py-2 font-medium">{t("Taille")}</th>
              <th className="px-4 py-2 font-medium">{t("Mémoire nécessaire")}</th>
              <th className="px-4 py-2 font-medium">{t("Verdict")}</th>
              <th className="px-4 py-2 text-right font-medium">{t("Débit")}</th>
              <th className="px-4 py-2 font-medium">{t("Capacités")}</th>
              <th className="px-4 py-2 font-medium">{t("Rôles conseillés")}</th>
              <th className="px-4 py-2" />
            </tr>
          </thead>
          <tbody className={cx(!data && "opacity-50")}>
            {items.map((m) => (
              <tr key={m.name} className="border-b border-line align-top last:border-0">
                <td className="max-w-md px-4 py-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-sm break-all">{m.name}</span>
                    {m.installed && <Badge>{t("installé")}</Badge>}
                    {m.gated && <Badge color="#f59e0b">{t("accès sur demande")}</Badge>}
                    {m.commercial && <Badge color={COMMERCIAL[m.commercial].color}>{t(COMMERCIAL[m.commercial].label)}</Badge>}
                  </div>
                  <div className="text-[11px] text-fg-subtle">
                    {[m.publisher, m.license, m.released && t("du {d}", { d: date(m.released) }), m.backends.map((b) => BACKEND_LABEL[b]).join(" · ")].filter(Boolean).join(" · ")}
                  </div>
                  {m.note && <div className="text-[11px] text-fg-muted">{t(m.note)}</div>}
                  <details className="mt-0.5 text-[11px] text-fg-subtle">
                    <summary className="cursor-pointer select-none">{t("Sources et commandes ({n})", { n: m.sources?.length ?? 1 })}</summary>
                    <ul className="mt-1 flex flex-col gap-1.5">
                      {(m.sources ?? []).map((s) => (
                        <li key={s.kind === "ollama" ? s.tag : s.repo}>
                          <div>
                            <span className="font-medium text-fg-muted">{s.kind === "ollama" ? "Ollama" : "Hugging Face"}</span> <span className="font-mono">{s.kind === "ollama" ? s.tag : s.repo}</span>
                            {" · "}
                            {s.kind === "ollama" ? (s.quant ?? "Q4_K_M") : s.format.toUpperCase()}
                            {s.sizeGB ? ` · ${gb(s.sizeGB)}` : ""}
                            {s.kind === "huggingface" && s.format !== "gguf" && ` · vLLM ${s.vllm ? "✓" : s.vllm === false ? "✗" : "?"}`}
                            {s.kind === "huggingface" && s.format === "gguf" && " · llama.cpp / Ollama"}
                            {s.kind === "ollama" && s.variants && ` · ${s.variants.map(([v, size]) => `${v} ${gb(size)}`).join(", ")}`}
                          </div>
                          {commandsFor(s).map((c) => (
                            <div key={c} className="font-mono text-[10px] text-fg-subtle select-all">
                              {c}
                            </div>
                          ))}
                        </li>
                      ))}
                    </ul>
                  </details>
                </td>
                <td className="px-4 py-2">
                  <TierMeter tier={m.tier} />
                  {m.estimated ? (
                    <div className="text-[10px] text-fg-subtle" title={t("Niveau et rôles déduits de la taille, de la date et des capacités : non vérifiés")}>
                      {t("estimé")}
                    </div>
                  ) : (
                    <div className="text-[10px] text-emerald-400">{t("vérifié")}</div>
                  )}
                </td>
                <td className="px-4 py-2 text-xs whitespace-nowrap">
                  <div>{gb(m.sizeGB)}</div>
                  <div className="text-[11px] text-fg-subtle">
                    {paramsText(m)} · {m.quant}
                    {m.ctx ? ` · ${t("contexte {n}K", { n: m.ctx })}` : ""}
                  </div>
                </td>
                <td className="w-56 px-4 py-2">
                  {/* need vs the memory available for models (dashed marker) */}
                  <div className="relative h-2 rounded-full bg-surface-3">
                    <div className="h-2 rounded-full" style={{ width: `${Math.min(100, (m.needGB / maxNeed) * 100)}%`, background: FIT[m.fit].color }} />
                    <div className="absolute -top-1 h-4 border-l-2 border-dashed border-fg-muted" style={{ left: `${(budget / maxNeed) * 100}%` }} title={t("Mémoire disponible")} />
                  </div>
                  <div className="mt-1 text-[11px] text-fg-subtle">
                    {gb(m.needGB)} / {gb(budget)}
                  </div>
                </td>
                <td className="px-4 py-2">
                  <FitBadge fit={m.fit} />
                </td>
                <td className="px-4 py-2 text-right text-xs whitespace-nowrap tabular-nums">{speed(m)}</td>
                <td className="px-4 py-2 text-[11px] text-fg-muted">{capsText(m) || "—"}</td>
                <td className="px-4 py-2">
                  <div className="flex flex-wrap gap-1">{m.roles.length ? m.roles.map((r) => <Badge key={r}>{t(ROLE_INFO[r].label)}</Badge>) : <span className="text-[11px] text-fg-subtle">—</span>}</div>
                </td>
                <td className="px-4 py-2 text-right">{actions(m, m.uses.includes("embedding") ? "embedding" : "chat")}</td>
              </tr>
            ))}
            {data && items.length === 0 && (
              <tr>
                <td colSpan={9} className="px-4 py-6 text-center text-xs text-fg-subtle">
                  {t("Aucun modèle ne correspond à ces filtres.")}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {data && (
        <div className="mt-2 flex items-center justify-end gap-2 text-xs text-fg-muted">
          <span>{t("{n} modèle(s) · page {p} sur {pages}", { n: data.total, p: data.page, pages: data.pages })}</span>
          <Button size="sm" variant="ghost" onClick={() => setPage(data.page - 1)} disabled={data.page <= 1} aria-label={t("Page précédente")}>
            <ChevronLeft size={14} />
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setPage(data.page + 1)} disabled={data.page >= data.pages} aria-label={t("Page suivante")}>
            <ChevronRight size={14} />
          </Button>
        </div>
      )}
      <p className="mt-2 text-[11px] text-fg-subtle">
        {t("Estimations : poids du modèle (quantification par défaut ≈ Q4) + cache de contexte. La vitesse dépend de la bande passante mémoire ; le test réel ci-dessus fait foi.")}{" "}
        {t("Qualité : niveau de 1 (tri, réponses courtes) à 5 (meilleurs modèles locaux), d'après la génération, la taille et les bancs d'essai publiés.")}{" "}
        {t("Les modèles « estimés » viennent du catalogue étendu (Hugging Face, ollama.com) : leur niveau et leurs rôles sont déduits de la taille, de la date et des capacités, sans vérification ; les recommandations par rôle privilégient toujours les modèles vérifiés.")}{" "}
        {t("Hugging Face : python3 scripts/hf-models/hfmodels.py download puis serve (vLLM, GPU NVIDIA) ; un dépôt GGUF s'installe dans Ollama avec ollama pull hf.co/<dépôt>.")}
      </p>
    </>
  );
}
