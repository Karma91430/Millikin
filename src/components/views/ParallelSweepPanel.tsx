"use client";

import { GitFork, Loader2, Play, Square, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useT } from "@/i18n";
import type { Sample } from "@/lib/loadtest";
import type { SweepPlan, SweepPreset, SweepReport, SweepRow, SweepSummary } from "@/lib/parallelBench";
import { api, useData, type Meta } from "../api";
import { Badge, Button, Card, ErrorNote, Field, Input, Select } from "../ui";

type Status = { busy: boolean; current: null | { id: string; status: string; plan: SweepPlan; current?: number; lastSample?: Sample; error?: string; rows: SweepRow[] } };
type Data = { status: Status; reports: SweepSummary[]; presets: Record<SweepPreset, { n: number; levels: number[] }> };

const URL_ = "/api/bench/loadtest/parallel";
const fmtMs = (ms: number) => (ms >= 60000 ? `${(ms / 60000).toFixed(1)} min` : `${(ms / 1000).toFixed(1)} s`);
const PRESET: Record<SweepPreset, string> = { quick: "Rapide (Ollama sur un Mac)", standard: "Standard (un bon GPU)", dgx: "DGX (serveur vLLM)" };

/** One row per concurrency level, with the speedup as a bar. */
function SweepTable({ rows }: { rows: SweepRow[] }) {
  const { t } = useT();
  const max = Math.max(1, ...rows.map((r) => r.speedup));
  return (
    <table className="w-full min-w-[900px] text-xs">
      <thead className="text-left text-fg-subtle">
        <tr>
          <th className="pb-2 font-medium">{t("Concurrence")}</th>
          <th className="pb-2 text-right font-medium">{t("Durée")}</th>
          <th className="pb-2 font-medium">{t("Speedup")}</th>
          <th className="pb-2 text-right font-medium">{t("Efficacité")}</th>
          <th className="pb-2 text-right font-medium">{t("tok/s agrégés")}</th>
          <th className="pb-2 text-right font-medium">{t("Latence p50 / p95")}</th>
          <th className="pb-2 text-right font-medium">{t("Appels simultanés (pic)")}</th>
          <th className="pb-2 text-right font-medium">{t("Erreurs")}</th>
          <th className="pb-2 text-right font-medium">{t("Conflits")}</th>
          <th className="pb-2 text-right font-medium">{t("Vérifications")}</th>
          <th className="pb-2 text-right font-medium">{t("Pic mémoire (modèles)")}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.c} className="border-t border-line">
            <td className="py-2 font-medium">
              {r.c}
              {r.status !== "done" && <div className="text-[11px] font-normal text-fg-subtle">{t(r.status === "stopped" ? "arrêté" : "erreur")}</div>}
            </td>
            <td className="py-2 text-right tabular-nums">{fmtMs(r.durationMs)}</td>
            <td className="py-2">
              <div className="flex items-center gap-1.5">
                <div className="h-1.5 w-24 overflow-hidden rounded bg-surface-3">
                  <div className="h-full bg-accent" style={{ width: `${Math.round((r.speedup / max) * 100)}%` }} />
                </div>
                <span className="tabular-nums">×{r.speedup}</span>
              </div>
            </td>
            <td className="py-2 text-right tabular-nums">{Math.round(r.efficiency * 100)} %</td>
            <td className="py-2 text-right tabular-nums">{r.throughput}</td>
            <td className="py-2 text-right tabular-nums">
              {fmtMs(r.latencyP50)} / {fmtMs(r.latencyP95)}
            </td>
            <td className="py-2 text-right tabular-nums">{r.peakCalls}</td>
            <td className="py-2 text-right tabular-nums">
              {r.modelErrors + r.failedAgents}
              {r.timeouts ? ` (${r.timeouts} timeouts)` : ""}
            </td>
            <td className="py-2 text-right tabular-nums">{r.conflicts}</td>
            <td className="py-2 text-right">
              <Badge color={r.total && r.passed === r.total ? "#10b981" : r.passed ? "#f59e0b" : "#ef4444"}>
                {r.passed}/{r.total}
              </Badge>
            </td>
            <td className="py-2 text-right tabular-nums">
              {r.usage.peakMemGB} Go ({r.usage.peakModelMemGB} Go)
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * Parallelism sweep of the load test: the same N independent sub-tasks run with 1, 2, 4… agents at once on a
 * chosen provider and model; speedup, efficiency, throughput, latency and the optimal concurrency.
 */
export function ParallelSweepPanel({ meta }: { meta: Meta }) {
  const { t } = useT();
  const data = useData<Data>(URL_);
  const [preset, setPreset] = useState<SweepPreset>("quick");
  const [n, setN] = useState("");
  const [levels, setLevels] = useState("");
  const [model, setModel] = useState("");
  const [mode, setMode] = useState<"direct" | "lead">("direct");
  const [plan, setPlan] = useState<SweepPlan | null>(null);
  const [error, setError] = useState<string>();
  const [open, setOpen] = useState<string | null>(null);
  const [report, setReport] = useState<SweepReport | null>(null);
  const busy = data.data?.status.busy;
  const reload = data.reload;
  const models = meta.models.filter((m) => m.kind !== "embedding" && m.supports_tools);

  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(reload, 3000);
    return () => clearInterval(timer);
  }, [busy, reload]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    api<SweepReport>(`${URL_}?id=${open}`).then(
      (r) => alive && setReport(r),
      () => alive && setReport(null),
    );
    return () => {
      alive = false;
    };
  }, [open, busy]);

  if (!data.data) return null;
  const presetOf = data.data.presets[preset];
  const options = () => ({
    preset,
    n: Number(n) || undefined,
    levels: levels.trim() ? levels.split(/[\s,;]+/).map(Number).filter((x) => x > 0) : undefined,
    model: model || undefined,
    mode,
  });
  const call = async (json: Record<string, unknown>) => {
    setError(undefined);
    try {
      return await api<{ plan?: SweepPlan; id?: string }>(URL_, { method: "POST", json });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return null;
    }
  };
  const changed = () => setPlan(null);
  const cur = data.data.status.current;

  return (
    <Card className="flex flex-col gap-4 p-4">
      <div className="flex items-start gap-3">
        <GitFork size={18} className="mt-0.5 text-accent" />
        <div>
          <div className="text-sm font-semibold">{t("Balayage de parallélisme")}</div>
          <p className="text-xs text-fg-muted">
            {t("Le même projet de N sous-tâches indépendantes réalisé avec 1, 2, 4… agents en même temps, sur le fournisseur et le modèle choisis : durée, accélération, efficacité, débit, latence, appels simultanés et la concurrence optimale, mémorisée comme limite du fournisseur.")}
          </p>
        </div>
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        <Field label={t("Préréglage")}>
          <Select value={preset} onChange={(e) => (changed(), setPreset(e.target.value as SweepPreset))}>
            {(Object.keys(PRESET) as SweepPreset[]).map((p) => (
              <option key={p} value={p}>
                {t(PRESET[p])} · N={data.data!.presets[p].n}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("Sous-tâches (N)")}>
          <Input type="number" min={1} max={256} placeholder={String(presetOf.n)} value={n} onChange={(e) => (changed(), setN(e.target.value))} />
        </Field>
        <Field label={t("Paliers de concurrence")}>
          <Input placeholder={presetOf.levels.join(", ")} value={levels} onChange={(e) => (changed(), setLevels(e.target.value))} />
        </Field>
        <Field label={t("Modèle (et donc fournisseur)")}>
          <Select value={model} onChange={(e) => (changed(), setModel(e.target.value))}>
            <option value="">{t("Le modèle par défaut")}</option>
            {models.map((m) => (
              <option key={m.ref} value={m.ref}>
                {m.label} ({m.ref.split("/")[0]})
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("Qui lance l'éventail")}>
          <Select value={mode} onChange={(e) => (changed(), setMode(e.target.value as typeof mode))}>
            <option value="direct">{t("Millikin (mesure de l'infrastructure)")}</option>
            <option value="lead">{t("Le premier contact, avec delegate_parallel")}</option>
          </Select>
        </Field>
      </div>
      <ErrorNote>{error}</ErrorNote>
      <div className="flex flex-wrap gap-2">
        {busy ? (
          <Button variant="soft" onClick={async () => (await call({ action: "stop" }), reload())}>
            <Square size={14} /> {t("Arrêter le balayage")}
          </Button>
        ) : (
          <>
            <Button variant="soft" onClick={async () => setPlan((await call({ action: "plan", ...options() }))?.plan ?? null)}>
              {t("Prévisualiser (sans rien lancer)")}
            </Button>
            {plan && (
              <Button
                variant="primary"
                onClick={async () => {
                  const r = await call({ action: "start", ...options() });
                  if (r?.id) {
                    setPlan(null);
                    setOpen(r.id);
                  }
                  reload();
                }}
              >
                <Play size={14} /> {t("Lancer le balayage")}
              </Button>
            )}
          </>
        )}
      </div>
      {plan && !busy && (
        <div className="flex flex-col gap-1 rounded-lg border border-line p-3 text-xs">
          <div>
            <span className="font-medium">{plan.modelName}</span> · {plan.provider.name} ·{" "}
            {t("limite du fournisseur : {n}", { n: plan.providerLimit.value })} <span className="text-fg-subtle">({plan.providerLimit.detail})</span>
          </div>
          <div>
            {t("{n} sous-tâches · paliers {levels}", { n: plan.n, levels: plan.levels.join(", ") })}
          </div>
          {plan.skipped.map((s) => (
            <div key={s.level} className="text-fg-subtle">
              {t("Palier {n} ignoré", { n: s.level })} : {s.reason}
            </div>
          ))}
          {plan.warnings.map((w) => (
            <div key={w} className="text-amber-400">
              {w}
            </div>
          ))}
        </div>
      )}
      {cur && cur.status === "running" && (
        <div className="flex flex-col gap-2 text-xs">
          <div className="flex items-center gap-2">
            <Loader2 size={13} className="animate-spin text-accent" />
            {t("Palier en cours : {n} agent(s) · paliers {levels}", { n: cur.current ?? "—", levels: cur.plan.levels.join(", ") })}
          </div>
          {cur.lastSample && (
            <div className="text-fg-subtle">
              {t("Mémoire utilisée : {mem} Go (modèles {model} Go) · CPU {cpu} % · charge {load}", { mem: cur.lastSample.memUsedGB, model: cur.lastSample.modelMemGB, cpu: cur.lastSample.cpuPct, load: cur.lastSample.load1 })}
            </div>
          )}
          {cur.rows.length > 0 && (
            <div className="overflow-x-auto">
              <SweepTable rows={cur.rows} />
            </div>
          )}
        </div>
      )}
      {data.data.reports.length > 0 && (
        <div className="flex flex-col gap-2">
          <div className="text-sm font-semibold">{t("Rapports")}</div>
          {data.data.reports.map((r) => (
            <div key={r.id} className="rounded-lg border border-line">
              <div className="flex items-center gap-2 p-2 text-xs">
                <button className="flex-1 text-left hover:underline" onClick={() => setOpen(open === r.id ? null : r.id)}>
                  {new Date(r.created_at).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })} · {r.provider} · {r.model} · N={r.n} · {r.levels.join(", ")}
                </button>
                {r.status === "running" ? <Loader2 size={12} className="animate-spin text-accent" /> : r.status !== "done" && <Badge>{t(r.status === "stopped" ? "arrêté" : "erreur")}</Badge>}
                {r.recommended && <Badge color="#10b981">{t("optimal : {n}", { n: r.recommended })}</Badge>}
                <a className="text-fg-subtle hover:text-fg" href={`${URL_}?id=${r.id}&format=json`}>
                  JSON
                </a>
                <a className="text-fg-subtle hover:text-fg" href={`${URL_}?id=${r.id}&format=md`}>
                  Markdown
                </a>
                {r.status !== "running" && (
                  <button
                    title={t("Supprimer ces résultats")}
                    aria-label={t("Supprimer ces résultats")}
                    className="text-fg-subtle hover:text-red-400"
                    onClick={async () => (await api(`${URL_}?id=${r.id}`, { method: "DELETE" }).catch((e) => setError(String(e))), open === r.id && setOpen(null), reload())}
                  >
                    <Trash2 size={13} />
                  </button>
                )}
              </div>
              {open === r.id && report?.id === r.id && (
                <div className="flex flex-col gap-2 overflow-x-auto border-t border-line p-2">
                  {report.rows.length ? <SweepTable rows={report.rows} /> : <div className="text-xs text-fg-muted">{t("Aucun palier mesuré.")}</div>}
                  <div className="text-xs">
                    <span className="font-medium">{t("Concurrence optimale sur ce fournisseur")} : </span>
                    {report.recommendation.concurrency ?? t("non déterminée")}. <span className="text-fg-muted">{report.recommendation.reason}</span>
                    {report.recorded && <span className="text-fg-subtle"> {t("Mémorisée comme limite « mesurée » du fournisseur pour ce modèle.")}</span>}
                  </div>
                  <ol className="list-decimal pl-5 text-[11px] text-fg-subtle">
                    {report.recommendation.rule.map((x) => (
                      <li key={x}>{x}</li>
                    ))}
                  </ol>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
