"use client";

import { CheckCircle2, Circle, Download, Gauge, Loader2, MinusCircle, Play, Square, Trash2, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { useT } from "@/i18n";
import type { LoadTestPlan, LoadTestReport, LoadTestSummary, ReportRow, Sample, Stage } from "@/lib/loadtest";
import { api, useData, type Meta } from "../api";
import { Badge, Button, Card, cx, ErrorNote, Field, Select } from "../ui";

type Status = { busy: boolean; current: null | { id: string; status: string; stages: Stage[]; plan: LoadTestPlan; currentSize?: number; lastSample?: Sample; error?: string; rows: ReportRow[] } };
type Data = { status: Status; reports: LoadTestSummary[]; sizes: number[] };

const URL_ = "/api/bench/loadtest";
const fmtMs = (ms: number) => (ms >= 60000 ? `${Math.round(ms / 60000)} min` : `${Math.round(ms / 1000)} s`);
const fmtTok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} M` : n >= 1000 ? `${Math.round(n / 1000)} k` : String(n));
const STAGE: Record<string, string> = { machine: "Cartographie machine", library: "Bibliothèque de modèles", pulls: "Téléchargements", project: "Projet test", report: "Rapport" };
const ROLE: Record<string, string> = { lead: "Premiers contacts", builder: "Exécutants", reviewer: "Relecture", embedding: "Embeddings" };

function StageIcon({ s }: { s: Stage["status"] }) {
  if (s === "running") return <Loader2 size={13} className="animate-spin text-accent" />;
  if (s === "done") return <CheckCircle2 size={13} className="text-emerald-400" />;
  if (s === "error") return <XCircle size={13} className="text-red-400" />;
  if (s === "stopped" || s === "skipped") return <MinusCircle size={13} className="text-fg-subtle" />;
  return <Circle size={13} className="text-fg-subtle" />;
}

/** Comparative table of a load test, one row per team size. */
function RowsTable({ rows }: { rows: ReportRow[] }) {
  const { t } = useT();
  return (
    <table className="w-full min-w-[900px] text-xs">
      <thead className="text-left text-fg-subtle">
        <tr>
          <th className="pb-2 font-medium">{t("Agents")}</th>
          <th className="pb-2 font-medium">{t("Modèles")}</th>
          <th className="pb-2 text-right font-medium">{t("Durée")}</th>
          <th className="pb-2 text-right font-medium">{t("Vérifications")}</th>
          <th className="pb-2 text-right font-medium">{t("1er coup")}</th>
          <th className="pb-2 text-right font-medium">{t("Appels")}</th>
          <th className="pb-2 text-right font-medium">{t("Tokens (entrée / sortie)")}</th>
          <th className="pb-2 text-right font-medium">{t("tok/s (modèle / réel)")}</th>
          <th className="pb-2 text-right font-medium">{t("Pic mémoire (modèles)")}</th>
          <th className="pb-2 text-right font-medium">{t("CPU moyen / pic")}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.size} className="border-t border-line">
            <td className="py-2 font-medium">
              {r.size} <span className="text-[11px] font-normal text-fg-subtle">×{r.parallel}</span>
              {r.status !== "done" && <div className="text-[11px] font-normal text-fg-subtle">{t(r.status === "stopped" ? "arrêté" : "erreur")}</div>}
            </td>
            <td className="py-2">
              {r.leadModel} / {r.builderModel}
            </td>
            <td className="py-2 text-right tabular-nums">{fmtMs(r.durationMs)}</td>
            <td className="py-2 text-right">
              <Badge color={r.total && r.passed === r.total ? "#10b981" : r.passed ? "#f59e0b" : "#ef4444"}>
                {r.passed}/{r.total}
              </Badge>
            </td>
            <td className="py-2 text-right tabular-nums">
              {r.firstTry}/{r.tasks}
            </td>
            <td className="py-2 text-right tabular-nums">{r.modelCalls}</td>
            <td className="py-2 text-right tabular-nums">
              {fmtTok(r.promptTokens)} / {fmtTok(r.completionTokens)}
            </td>
            <td className="py-2 text-right tabular-nums">
              {r.tokensPerSec} / {r.throughput}
            </td>
            <td className="py-2 text-right tabular-nums">
              {r.peakMemGB} Go ({r.peakModelMemGB} Go)
            </td>
            <td className="py-2 text-right tabular-nums">
              {r.avgCpuPct} % / {r.peakCpuPct} %
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * Load test: what this machine can do with Millikin (machine map, model library, confirmed pulls, the bench's
 * reference project with hidden teams of 3, 5 or 8 agents, comparative report). Lives with the bench because it
 * runs the bench's scenarios and checks; the Machine page keeps the model library.
 */
export function LoadTestPanel({ meta }: { meta: Meta }) {
  const { t } = useT();
  const data = useData<Data>(URL_);
  const [sizes, setSizes] = useState<number[]>([3]);
  const [mode, setMode] = useState<"recommended" | "installed" | "custom">("installed");
  const [lead, setLead] = useState("");
  const [builder, setBuilder] = useState("");
  const [quick, setQuick] = useState(true);
  const [plan, setPlan] = useState<LoadTestPlan | null>(null);
  const [error, setError] = useState<string>();
  const [open, setOpen] = useState<string | null>(null);
  const [report, setReport] = useState<LoadTestReport | null>(null);
  const busy = data.data?.status.busy;
  const reload = data.reload;
  const models = meta.models.filter((m) => m.kind !== "embedding");

  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(reload, 3000);
    return () => clearInterval(timer);
  }, [busy, reload]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    api<LoadTestReport>(`${URL_}?id=${open}`).then(
      (r) => alive && setReport(r),
      () => alive && setReport(null),
    );
    return () => {
      alive = false;
    };
  }, [open, busy]);

  if (!data.data) return null;
  const options = () => ({ sizes, quick, models: mode === "custom" ? { lead, builder: builder || lead } : mode });
  const call = async (json: Record<string, unknown>) => {
    setError(undefined);
    try {
      return await api<{ plan?: LoadTestPlan; id?: string }>(URL_, { method: "POST", json });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return null;
    }
  };
  const preview = async () => {
    const r = await call({ action: "plan", ...options() });
    if (r?.plan) setPlan(r.plan);
  };
  const start = async (confirmPulls: boolean) => {
    const r = await call({ action: "start", ...options(), confirmPulls });
    if (r?.id) {
      setPlan(null);
      setOpen(r.id);
    }
    reload();
  };
  const cur = data.data.status.current;
  const changed = () => setPlan(null);

  return (
    <Card className="flex flex-col gap-4 p-4">
      <div className="flex items-start gap-3">
        <Gauge size={18} className="mt-0.5 text-accent" />
        <div>
          <div className="text-sm font-semibold">{t("Test sous charge")}</div>
          <p className="text-xs text-fg-muted">
            {t("Ce que cette machine sait faire avec Millikin : cartographie du matériel et vitesse réelle des modèles, vérification de la bibliothèque, puis un projet de référence réalisé par des équipes cachées de 3, 5 ou 8 agents, avec la mémoire et le CPU mesurés en continu.")}
          </p>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Field label={t("Tailles d'équipe")}>
          <div className="flex flex-wrap gap-1.5">
            {data.data.sizes.map((n) => (
              <button
                key={n}
                type="button"
                onClick={() => (changed(), setSizes((x) => (x.includes(n) ? (x.length > 1 ? x.filter((y) => y !== n) : x) : [...x, n].sort((a, b) => a - b))))}
                className={cx("rounded-lg border px-3 py-1 text-sm", sizes.includes(n) ? "border-accent/50 bg-accent/10 text-fg" : "border-line text-fg-muted")}
              >
                {t("{n} agents", { n })}
              </button>
            ))}
            <button type="button" onClick={() => (changed(), setSizes(data.data!.sizes))} className="rounded-lg px-2 py-1 text-xs text-fg-subtle hover:text-fg">
              {t("série complète")}
            </button>
          </div>
        </Field>
        <Field label={t("Modèles")}>
          <Select value={mode} onChange={(e) => (changed(), setMode(e.target.value as typeof mode))}>
            <option value="installed">{t("Les meilleurs modèles installés")}</option>
            <option value="recommended">{t("Les modèles recommandés pour cette machine")}</option>
            <option value="custom">{t("Choisir les modèles")}</option>
          </Select>
        </Field>
        <Field label={t("Scénario")}>
          <label className="flex h-9 items-center gap-2 text-sm">
            <input type="checkbox" checked={quick} onChange={(e) => (changed(), setQuick(e.target.checked))} className="accent-[var(--accent)]" />
            {t("Rapide (scénario court)")}
          </label>
        </Field>
        {mode === "custom" && (
          <>
            <Field label={t("Modèle des premiers contacts (planification, contrôle)")}>
              <Select value={lead} onChange={(e) => (changed(), setLead(e.target.value))}>
                <option value="">{t("Choisir")}</option>
                {models.map((m) => (
                  <option key={m.ref} value={m.ref}>
                    {m.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={t("Modèle des exécutants")}>
              <Select value={builder} onChange={(e) => (changed(), setBuilder(e.target.value))}>
                <option value="">{t("le même")}</option>
                {models.map((m) => (
                  <option key={m.ref} value={m.ref}>
                    {m.label}
                  </option>
                ))}
              </Select>
            </Field>
          </>
        )}
      </div>

      <ErrorNote>{error}</ErrorNote>
      <div className="flex flex-wrap gap-2">
        {busy ? (
          <Button variant="soft" onClick={async () => (await call({ action: "stop" }), reload())}>
            <Square size={14} /> {t("Arrêter le test sous charge")}
          </Button>
        ) : (
          <>
            <Button variant="soft" onClick={preview} disabled={mode === "custom" && !lead}>
              {t("Prévisualiser (sans rien lancer)")}
            </Button>
            {plan && !plan.pulls.length && (
              <Button variant="primary" onClick={() => start(false)}>
                <Play size={14} /> {t("Lancer le test")}
              </Button>
            )}
          </>
        )}
      </div>

      {plan && !busy && (
        <div className="flex flex-col gap-2 rounded-lg border border-line p-3 text-xs">
          <div>
            <span className="font-medium">{t("Modèles")} : </span>
            {plan.models.leadName} / {plan.models.builderName}
            <span className="text-fg-subtle"> · {plan.scenarios.map((s) => t(s.name)).join(", ")} · {plan.rigor}</span>
          </div>
          <div className="text-fg-muted">
            {Object.values(plan.picks)
              .map((p) => `${t(ROLE[p.role])} : ${p.model ?? "—"}${p.model && !p.installed ? ` (${t("non installé")})` : ""}`)
              .join(" · ")}
          </div>
          {plan.missing.length > 0 && (
            <div className="text-fg-subtle">
              {t("Recommandés non installés (non téléchargés par le test)")} : {plan.missing.map((m) => `${m.name} (${m.sizeGB} Go)`).join(", ")}
            </div>
          )}
          <ul className="space-y-0.5">
            {plan.teams.map((tm) => (
              <li key={tm.size}>
                <span className="font-medium">{t("{n} agents", { n: tm.size })}</span> — {t("premiers contacts")} : {tm.entries.map((e) => e.name).join(", ")} · {t("exécutants")} : {tm.builders.map((b) => b.name).join(", ")} ·{" "}
                {t("{n} ticket(s) en parallèle", { n: tm.parallel })} · ≈ {plan.estimate.perSize.find((x) => x.size === tm.size)?.minutes} min
              </li>
            ))}
          </ul>
          <div className="text-fg-subtle" title={plan.estimate.basis}>
            {t("Durée estimée : environ {n} min", { n: plan.estimate.totalMinutes })}
          </div>
          {plan.warnings.map((w) => (
            <div key={w} className="text-amber-400">
              {w}
            </div>
          ))}
          {plan.pulls.length > 0 && (
            <div className="flex flex-col gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5">
              <div>
                {t("Modèles à télécharger avant le test")} : {plan.pulls.map((p) => `${p.model} (${p.sizeGB ?? "?"} Go)`).join(", ")}
              </div>
              <Button variant="primary" size="sm" className="self-start" onClick={() => start(true)}>
                <Download size={13} /> {t("Confirmer le téléchargement ({gb} Go) et lancer", { gb: plan.pullTotalGB })}
              </Button>
            </div>
          )}
        </div>
      )}

      {cur && (
        <div className="flex flex-col gap-1.5 text-xs">
          {cur.stages.map((s) => (
            <div key={s.id} className="flex items-center gap-2">
              <StageIcon s={s.status} />
              <span className="w-44 shrink-0">{t(STAGE[s.id])}</span>
              <div className="h-1.5 w-32 shrink-0 overflow-hidden rounded bg-surface-3">
                <div className="h-full bg-accent" style={{ width: `${Math.round(s.progress * 100)}%` }} />
              </div>
              <span className="truncate text-fg-muted">{s.message}</span>
            </div>
          ))}
          {busy && cur.lastSample && (
            <div className="text-fg-subtle">
              {t("Mémoire utilisée : {mem} Go (modèles {model} Go) · CPU {cpu} % · charge {load}", { mem: cur.lastSample.memUsedGB, model: cur.lastSample.modelMemGB, cpu: cur.lastSample.cpuPct, load: cur.lastSample.load1 })}
            </div>
          )}
          {cur.error && <div className="text-red-400">{cur.error}</div>}
        </div>
      )}

      {data.data.reports.length > 0 && (
        <div className="flex flex-col gap-2">
          <div className="text-sm font-semibold">{t("Rapports")}</div>
          {data.data.reports.map((r) => (
            <div key={r.id} className="rounded-lg border border-line">
              <div className="flex items-center gap-2 p-2 text-xs">
                <button className="flex-1 text-left hover:underline" onClick={() => setOpen(open === r.id ? null : r.id)}>
                  {new Date(r.created_at).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })} · {r.sizes.map((n) => t("{n} agents", { n })).join(", ")} · {r.models}
                </button>
                {r.status === "running" ? <Loader2 size={12} className="animate-spin text-accent" /> : r.status !== "done" && <Badge>{t(r.status === "stopped" ? "arrêté" : "erreur")}</Badge>}
                {r.recommended && <Badge color="#10b981">{t("recommandé : {n} agents", { n: r.recommended })}</Badge>}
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
                  {report.machine.models.length > 0 && (
                    <div className="text-[11px] text-fg-muted">
                      {report.machine.hardware.cpu} · {Math.round(report.machine.hardware.ramGB)} Go ·{" "}
                      {report.machine.models
                        .map((m) => (m.error ? `${m.model} : ${m.error}` : `${m.model} : ${m.tokensPerSec ?? "?"} tok/s, prompt ${m.promptTokensPerSec ?? "?"} tok/s, ${t("chargement")} ${m.loadSec} s${m.memoryGB ? `, ${m.memoryGB} Go` : ""}`))
                        .join(" · ")}
                    </div>
                  )}
                  {report.rows.length ? <RowsTable rows={report.rows} /> : <div className="text-xs text-fg-muted">{t("Aucune taille d'équipe mesurée.")}</div>}
                  <div className="text-xs">
                    <span className="font-medium">{t("Taille d'équipe recommandée sur cette machine")} : </span>
                    {report.recommendation.size ? t("{n} agents", { n: report.recommendation.size }) : t("non déterminée")}. <span className="text-fg-muted">{report.recommendation.reason}</span>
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
