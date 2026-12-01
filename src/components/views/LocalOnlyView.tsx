"use client";

import { CheckCircle2, Lock, ShieldCheck, ShieldAlert, XCircle } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useT } from "@/i18n";
import { api, useData, type LocalOnlyReport } from "../api";
import { Badge, Button, Card, cx, Field, Input, Select, Textarea } from "../ui";

/** Shared by the badge, the compliance page and the provider lists. */
export const useLocalOnly = () => useData<LocalOnlyReport>("/api/local-only");

/** Why a provider cannot be used, when the 100 % local mode is on and it is not local ("" otherwise). */
export function localBlock(report: LocalOnlyReport | undefined, providerId: string) {
  const p = report?.enabled ? report.providers.find((x) => x.id === providerId) : undefined;
  return p && !p.local ? `${p.host} : ${p.reason}` : "";
}

/** Permanent badge in the menu while the mode is on: green when compliant, orange with the issues otherwise. */
export function LocalOnlyBadge({ report, onOpen, labelCls }: { report?: LocalOnlyReport; onOpen: () => void; labelCls: string }) {
  const { t } = useT();
  if (!report?.enabled) return null;
  const Icon = report.ok ? ShieldCheck : ShieldAlert;
  const title = report.ok ? t("Mode 100 % local actif : tout est conforme") : `${t("Mode 100 % local : {n} point(s) non conforme(s)", { n: report.issues.length })}\n${report.issues.map((i) => `• ${i}`).join("\n")}`;
  return (
    <button
      onClick={onOpen}
      title={title}
      className={cx("mb-2 flex h-8 shrink-0 items-center gap-2.5 rounded-lg border px-3 text-xs font-medium", report.ok ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-400" : "border-amber-500/30 bg-amber-500/10 text-amber-400")}
    >
      <Icon size={16} className="shrink-0" />
      <span className={cx("whitespace-nowrap", labelCls)}>
        {t("100 % local")}
        {!report.ok && ` · ${report.issues.length}`}
      </span>
    </button>
  );
}

const Mark = ({ ok }: { ok: boolean }) => (ok ? <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-emerald-400" /> : <XCircle size={14} className="mt-0.5 shrink-0 text-red-400" />);

function Row({ ok, title, detail, extra }: { ok: boolean; title: ReactNode; detail?: ReactNode; extra?: ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-line bg-surface-2 px-3 py-2">
      <Mark ok={ok} />
      <div className="min-w-0 flex-1">
        <div className="text-sm">{title}</div>
        {detail && <div className="break-words text-[11px] text-fg-muted">{detail}</div>}
      </div>
      {extra}
    </div>
  );
}

function Section({ title, children, empty }: { title: string; children: ReactNode[]; empty: string }) {
  return (
    <Card className="flex flex-col gap-2 p-4">
      <div className="text-sm font-semibold">{title}</div>
      {children.length ? children : <div className="text-xs text-fg-subtle">{empty}</div>}
    </Card>
  );
}

/** Settings → 100 % local: the switch, what it blocks, its settings and the compliance report. */
export function LocalOnlyView({ onChange }: { onChange: () => void }) {
  const { t } = useT();
  const local = useLocalOnly();
  const settings = useData<Record<string, string>>("/api/settings");
  const r = local.data;
  if (!r || !settings.data) return <div className="p-6 text-sm text-fg-muted">{local.error ?? settings.error ?? t("Chargement…")}</div>;
  const refresh = (next: LocalOnlyReport) => (local.setData(next), settings.reload(), onChange());
  return (
    <div className="flex max-w-5xl flex-col gap-4 p-6">
      <Switch report={r} onSaved={refresh} />
      <LocalSettings initial={settings.data} onSaved={refresh} />

      <div className="flex items-center justify-between">
        <div className="text-sm font-semibold">
          {t("Conformité")}{" "}
          {r.ok ? <Badge color="#10b981">{t("conforme")}</Badge> : <Badge color="#f59e0b">{t("{n} point(s) non conforme(s)", { n: r.issues.length })}</Badge>}
        </div>
        <Button size="sm" variant="ghost" onClick={local.reload}>
          {t("Relancer")}
        </Button>
      </div>
      {!r.enabled && <div className="text-xs text-fg-subtle">{t("Mode désactivé : la liste montre ce qui serait bloqué si tu l'activais.")}</div>}
      <div className="grid gap-4 md:grid-cols-2">
        <Section title={t("Fournisseurs")} empty={t("Aucun fournisseur.")}>
          {r.providers.map((p) => (
            <Row
              key={p.id}
              ok={p.local}
              title={
                <>
                  {p.name} <span className="font-mono text-xs text-fg-subtle">({p.slug})</span>
                </>
              }
              detail={`${p.host} · ${p.reason}`}
              extra={!p.enabled && <Badge>{t("désactivé")}</Badge>}
            />
          ))}
        </Section>
        <Section title={t("Modèles par défaut")} empty={t("Aucun modèle par défaut.")}>
          {r.defaults.map((d) => (
            <Row key={d.key} ok={d.local} title={<span className="font-mono text-xs">{d.key} → {d.ref}</span>} detail={d.provider ? `${d.provider} · ${d.reason}` : d.reason} />
          ))}
        </Section>
        <Section title={t("Agents dont le modèle n'est pas local")} empty={t("Aucun : tous les agents utilisent un modèle local.")}>
          {r.agents.map((a) => (
            <Row
              key={a.id}
              ok={false}
              title={
                <>
                  {a.name} <span className="font-mono text-xs text-fg-subtle">→ {a.ref}</span>
                  {a.usesDefault && <span className="text-xs text-fg-subtle"> ({t("modèle par défaut")})</span>}
                </>
              }
              detail={a.projects.length ? `${t("Projets :")} ${a.projects.map((p) => p.name).join(", ")}` : a.reason}
            />
          ))}
        </Section>
        <Section title={t("Serveurs MCP")} empty={t("Aucun serveur MCP.")}>
          {r.mcp.map((m) => (
            <Row key={m.id} ok={m.local} title={`${m.name} (${m.transport})`} detail={`${m.host} · ${m.reason}`} extra={!m.enabled && <Badge>{t("désactivé")}</Badge>} />
          ))}
        </Section>
        <Section title={t("Recherche web")} empty="">
          {[
            <Row key="searx" ok={r.web.searxng.local} title="SearXNG" detail={`${r.web.searxng.host} · ${r.web.searxng.reason}`} />,
            <Row
              key="ddg"
              ok={r.web.fallback !== "activé"}
              title={t("Secours DuckDuckGo")}
              detail={r.web.fallback === "bloqué" ? t("Bloqué par le mode 100 % local") : r.web.fallback === "désactivé" ? t("Désactivé dans Réglages") : t("Activé : bloqué dès que le mode est actif")}
            />,
          ]}
        </Section>
        <Section title={t("Politique shell")} empty="">
          {[
            <div key="env" className="text-xs text-fg-muted">
              {t("Les commandes des agents et les serveurs MCP stdio reçoivent un proxy invalide ; le réseau local et la liste blanche en sont exemptés.")}
            </div>,
            <pre key="vars" className="overflow-x-auto rounded-lg border border-line bg-surface-2 p-2 font-mono text-[11px]">
              {Object.entries(r.shell.env)
                .filter(([k]) => k === k.toUpperCase() || k === "npm_config_registry")
                .map(([k, v]) => `${k}=${v}`)
                .join("\n") || t("(appliqué quand le mode est actif)")}
            </pre>,
          ]}
        </Section>
      </div>
      <Card className="flex flex-col gap-2 p-4">
        <div className="text-sm font-semibold">{t("Accès externes encore possibles")}</div>
        <ul className="list-disc space-y-1 pl-5 text-xs text-fg-muted">
          {r.external.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

function Switch({ report: r, onSaved }: { report: LocalOnlyReport; onSaved: (r: LocalOnlyReport) => void }) {
  const { t } = useT();
  const [error, setError] = useState("");
  const toggle = async () => {
    setError("");
    try {
      onSaved(await api<LocalOnlyReport>("/api/local-only", { method: "POST", json: { on: !r.enabled } }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <Card className={cx("flex flex-col gap-3 p-4", r.enabled && (r.ok ? "border-emerald-500/40" : "border-amber-500/40"))}>
      <div className="flex flex-wrap items-center gap-3">
        <ShieldCheck size={20} className={r.enabled ? "text-emerald-400" : "text-fg-muted"} />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold">{t("Mode 100 % local")}</div>
          <div className="text-xs text-fg-muted">{r.enabled ? t("Actif : Millikin ne contacte que des machines de ton réseau local.") : t("Désactivé : tous les fournisseurs et outils configurés sont permis.")}</div>
        </div>
        {r.locked ? (
          <Badge color="#10b981">
            <Lock size={11} /> {t("Verrouillé par MILLIKIN_LOCAL_ONLY=1")}
          </Badge>
        ) : (
          <Button variant={r.enabled ? "soft" : "primary"} onClick={toggle} role="switch" aria-checked={r.enabled}>
            {r.enabled ? t("Désactiver") : t("Activer")}
          </Button>
        )}
      </div>
      {error && <div className="text-xs text-red-400">{error}</div>}
      <div className="text-xs text-fg-muted">
        {t("Quand il est actif, le moteur refuse au moment de l'appel :")}
        <ul className="mt-1 list-disc space-y-0.5 pl-5">
          <li>{t("les fournisseurs cloud (OpenAI, Anthropic, Mistral, OpenRouter, Groq…) et les CLI à abonnement (Claude Code, Codex) ;")}</li>
          <li>{t("tout fournisseur dont l'adresse ne résout pas vers ta machine, ton réseau privé, Tailscale ou la liste blanche ;")}</li>
          <li>{t("la recherche de secours DuckDuckGo (seul SearXNG local reste) ;")}</li>
          <li>{t("la lecture de pages et les appels d'API hors du réseau local, redirections comprises ;")}</li>
          <li>{t("les serveurs MCP http/sse distants.")}</li>
        </ul>
        <div className="mt-2">{t("Les commandes shell des agents reçoivent un proxy invalide : un programme qui l'ignore peut encore sortir. Pour une étanchéité complète, ajoute un pare-feu sur la machine (voir docs/local-gpu-vm.md).")}</div>
      </div>
    </Card>
  );
}

function LocalSettings({ initial, onSaved }: { initial: Record<string, string>; onSaved: (r: LocalOnlyReport) => void }) {
  const { t } = useT();
  const [v, setV] = useState({ local_allowlist: initial.local_allowlist, local_package_registry: initial.local_package_registry, local_allow_model_downloads: initial.local_allow_model_downloads });
  const [saved, setSaved] = useState(false);
  const set = (k: keyof typeof v, val: string) => (setV((x) => ({ ...x, [k]: val })), setSaved(false));
  return (
    <Card className="grid gap-3 p-4 md:grid-cols-2">
      <Field label={t("Liste blanche d'hôtes")} hint={t("Noms, suffixes (.lab.example), IP ou plages CIDR considérés comme locaux, séparés par des virgules ou des lignes. Exemple : le nom DNS de la VM GPU.")} className="md:row-span-2">
        <Textarea rows={4} className="font-mono text-xs" value={v.local_allowlist} onChange={(e) => set("local_allowlist", e.target.value)} placeholder={"gpu-vm.example.com\n.lab.example\n10.20.0.0/16"} />
      </Field>
      <Field label={t("Registre npm interne")} hint={t("Donné aux commandes des agents (npm_config_registry) en mode 100 % local. Vide = aucun.")}>
        <Input className="font-mono text-xs" value={v.local_package_registry} onChange={(e) => set("local_package_registry", e.target.value)} placeholder="http://nexus.lan:8081/repository/npm/" />
      </Field>
      <Field label={t("Téléchargements de modèles")} hint={t("Toujours sur ton action (ollama pull). Utile pendant la mise en place ; désactive-les ensuite.")}>
        <Select value={v.local_allow_model_downloads} onChange={(e) => set("local_allow_model_downloads", e.target.value)}>
          <option value="on">{t("Autorisés avec avertissement")}</option>
          <option value="off">{t("Refusés")}</option>
        </Select>
      </Field>
      <div className="flex justify-end md:col-span-2">
        <Button
          variant="primary"
          onClick={async () => {
            onSaved(await api<LocalOnlyReport>("/api/local-only", { method: "POST", json: v }));
            setSaved(true);
          }}
        >
          {saved ? t("Enregistré ✓") : t("Enregistrer")}
        </Button>
      </div>
    </Card>
  );
}
