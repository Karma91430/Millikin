"use client";

import { Gauge, Loader2, RefreshCw, RotateCcw } from "lucide-react";
import { useState } from "react";
import { useT } from "@/i18n";
import type { LimitSource } from "@/lib/concurrency";
import type { ParallelSettings, ProbeResult, ProviderConcurrency } from "@/lib/parallel";
import { api, crud, useData, type Provider } from "../api";
import { Badge, Button, Card, Field, Input, Select } from "../ui";

export type Overview = { agents: ParallelSettings; providers: ProviderConcurrency[]; agentGates: { key: string; limit: number; active: number; waiting: number; peak: number }[]; probeRule: string };

const SOURCE: Record<LimitSource, string> = { manual: "réglée à la main", measured: "mesurée par balayage", probed: "sondée", estimated: "estimée", default: "par défaut" };
const SOURCE_COLOR: Record<LimitSource, string> = { manual: "#a78bfa", measured: "#10b981", probed: "#38bdf8", estimated: "#f59e0b", default: "#94a3b8" };

export const useConcurrency = () => useData<Overview>("/api/parallel");

/** Global parallel mode settings (part of the settings form: saved with the other settings). */
export function ParallelModeCard({ v, set }: { v: Record<string, string>; set: (k: string, val: string) => void }) {
  const { t } = useT();
  const o = useConcurrency();
  const auto = (v.max_concurrent_agents || "auto") === "auto";
  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex items-center gap-2 text-sm font-semibold">
        <Gauge size={15} className="text-accent" /> {t("Mode parallèle")}
      </div>
      <Field label={t("Agents en parallèle")} hint={t("Activé : le premier contact peut lancer plusieurs sous-agents en même temps (delegate_parallel) et une chaîne lance autant de tickets que d'agents permis. Chaque projet peut changer ce réglage.")}>
        <Select value={v.parallel_mode || "off"} onChange={(e) => set("parallel_mode", e.target.value)}>
          <option value="off">{t("Désactivé (comportement habituel)")}</option>
          <option value="on">{t("Activé")}</option>
        </Select>
      </Field>
      <Field label={t("Agents simultanés au maximum par projet")} hint={t("« auto » = la limite d'appels simultanés du fournisseur du modèle (réglable dans Modèles → Fournisseurs).")}>
        <div className="flex gap-2">
          <Select value={auto ? "auto" : "manual"} onChange={(e) => set("max_concurrent_agents", e.target.value === "auto" ? "auto" : String(o.data?.agents.maxAgents ?? 4))}>
            <option value="auto">{t("Automatique")}</option>
            <option value="manual">{t("Valeur fixe")}</option>
          </Select>
          {!auto && <Input type="number" min={1} max={64} value={v.max_concurrent_agents} onChange={(e) => set("max_concurrent_agents", e.target.value)} />}
        </div>
      </Field>
      {o.data && auto && (
        <div className="text-[11px] text-fg-muted">
          {t("Valeur automatique actuelle : {n} agents", { n: o.data.agents.maxAgents })} — {o.data.agents.detail}
        </div>
      )}
    </Card>
  );
}

/** Simultaneous model calls of one provider: effective value, its source and explanation, manual value, probe. */
export function ProviderConcurrencyRow({ provider, info, reload }: { provider: Provider; info?: ProviderConcurrency; reload: () => void }) {
  const { t } = useT();
  const [manual, setManual] = useState(provider.max_concurrency ? String(provider.max_concurrency) : "");
  const [busy, setBusy] = useState<"" | "probe" | "auto">("");
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [error, setError] = useState<string>();
  if (!info) return null;
  const act = async (action: "probe" | "auto" | "reset") => {
    setError(undefined);
    if (action !== "reset") setBusy(action);
    try {
      const r = await api<{ probe?: ProbeResult }>("/api/parallel", { method: "POST", json: { action, providerId: provider.id, model: info.model } });
      if (r.probe) setProbe(r.probe);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setBusy("");
    reload();
  };
  const saveManual = async (value: string) => {
    const n = Math.max(0, Math.min(256, Math.floor(Number(value) || 0)));
    await crud.save("providers", { id: provider.id, max_concurrency: n });
    reload();
  };
  const canProbe = provider.type === "ollama" || provider.type === "openai";
  return (
    <div className="flex w-full flex-col gap-1.5 border-t border-line pt-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{t("Appels simultanés")} :</span>
        <span className="text-sm font-semibold tabular-nums">{info.limit.value}</span>
        <Badge color={SOURCE_COLOR[info.limit.source]}>{t(SOURCE[info.limit.source])}</Badge>
        {info.model && <span className="text-fg-subtle">({info.model})</span>}
        {info.active > 0 && <span className="text-fg-muted">{t("{a} en cours, {w} en attente", { a: info.active, w: info.waiting })}</span>}
        <span className="ml-auto flex items-center gap-1.5">
          <Input className="h-7 w-20" placeholder="auto" value={manual} onChange={(e) => setManual(e.target.value.replace(/[^0-9]/g, ""))} onBlur={() => saveManual(manual)} title={t("Valeur à la main (vide = automatique)")} />
          <Button size="sm" variant="ghost" onClick={() => act("auto")} disabled={!!busy} title={t("Recalculer d'après la machine, le modèle et le serveur")}>
            {busy === "auto" ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
          </Button>
          {canProbe && (
            <Button size="sm" variant="ghost" onClick={() => act("probe")} disabled={!!busy || !info.model} title={t("Sonder le serveur (quelques secondes de petites requêtes simultanées)")}>
              {busy === "probe" ? <Loader2 size={13} className="animate-spin" /> : <Gauge size={13} />} {t("Sonder")}
            </Button>
          )}
          {info.sources.some((s) => s.source !== "estimated") && (
            <Button size="sm" variant="ghost" onClick={() => act("reset")} title={t("Oublier les valeurs sondées et mesurées (retour à l'estimation)")}>
              <RotateCcw size={13} />
            </Button>
          )}
        </span>
      </div>
      <div className="text-fg-muted">{info.limit.detail}</div>
      {info.sources.length > 0 && (
        <div className="text-[11px] text-fg-subtle">
          {info.sources.map((s) => `${t(SOURCE[s.source])}${s.model ? ` (${s.model})` : ""} : ${s.value} · ${new Date(s.at).toLocaleDateString()}`).join(" · ")}
        </div>
      )}
      {probe && <div className="text-[11px] text-fg-subtle">{probe.levels.map((l) => `${l.c} → ${l.throughput} tok/s, p95 ${l.p95} ms${l.errors ? `, ${l.errors} err.` : ""}`).join(" · ")}</div>}
      {error && <div className="text-red-400">{error}</div>}
    </div>
  );
}
