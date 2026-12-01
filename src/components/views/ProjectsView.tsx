"use client";

import { Blocks, CalendarRange, Check, ChevronDown, ChevronRight, ChevronUp, Code2, Copy, Eye, File, Folder, FolderOpen, FolderPlus, Link2, ListTree, Loader2, Lock, MessageSquare, PanelLeftClose, PanelLeftOpen, Pencil, Pin, Play, Plus, RefreshCw, RotateCcw, Sparkles, Square, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useT } from "@/i18n";
import { hasModule, PROJECT_MODULES } from "@/lib/modules";
import { defaultGranularity, RIGORS, rigorOf, type Rigor } from "@/lib/rigor";
import { layoutOf, specFromTeam, type TeamSpec } from "@/lib/team";
import type { Trace } from "@/lib/trace";
import { api, crud, formatBytes, useData, type Agent, type Project, type ProjectParallel, type RunInfo, type Sprint, type Task, type Team } from "../api";
import { CallFocus } from "../chat/CallFocus";
import { ParallelBar } from "../chat/Thread";
import { ProjectResourcesPanel } from "../ProjectResources";
import { ProjectPilot } from "./ProjectPilot";
import { TeamBuilder } from "../TeamBuilder";
import { Avatar, Badge, Button, Card, cx, Empty, ErrorNote, Field, Input, Markdown, Modal, Select, Textarea, usePersistentFlag } from "../ui";
import { useRunTrace } from "../useRunTrace";

const COLUMNS: { id: Task["status"]; label: string; color: string }[] = [
  { id: "todo", label: "À faire", color: "#94a3b8" },
  { id: "retry", label: "À relancer", color: "#f43f5e" },
  { id: "doing", label: "En cours", color: "#f59e0b" },
  { id: "review", label: "En revue", color: "#8b5cf6" },
  { id: "done", label: "Terminé", color: "#10b981" },
];
const PRIORITY: Record<Task["priority"], { label: string; color?: string }> = {
  high: { label: "haute", color: "#ef4444" },
  normal: { label: "normale" },
  low: { label: "basse", color: "#64748b" },
};
type Entry = { path: string; dir: boolean; size: number; mtime: number };
type Workspace = { root: string; entries: Entry[] };
type Tab = "overview" | "tasks" | "files" | "knowledge" | "team" | "pilot" | "stats";
const POINTS = [0, 1, 2, 3, 5, 8, 13];

const ago = (ms: number, t: (fr: string, vars?: Record<string, string | number>) => string, lang: string) => {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return t("à l'instant");
  if (s < 3600) return t("il y a {n} min", { n: Math.round(s / 60) });
  if (s < 86400) return t("il y a {n} h", { n: Math.round(s / 3600) });
  return new Date(ms).toLocaleDateString(lang === "en" ? "en-GB" : "fr-FR");
};

function useCopy() {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async (text: string) => {
    await navigator.clipboard.writeText(text).catch(() => {});
    setCopied(text);
    setTimeout(() => setCopied((c) => (c === text ? null : c)), 1500);
  };
  return { copied, copy };
}

const openIn = (projectId: string, app: "finder" | "vscode", file?: string) => api("/api/workspace", { method: "POST", json: { projectId, app, file } });

export function ProjectsView({
  agents,
  teams,
  projects,
  reloadProjects,
  runs,
  onChat,
  onAgentsChange,
  selected,
  onSelect,
  createFrom,
  onCreateHandled,
  onRunsChanged,
  onPlanChat,
}: {
  agents: Agent[];
  teams: Team[];
  /** Owned by the app so the workspace sees team edits immediately. */
  projects?: Project[];
  reloadProjects: () => void;
  runs: RunInfo[];
  onChat: (projectId: string) => void;
  onAgentsChange: () => void;
  selected: string | null;
  onSelect: (id: string | null) => void;
  /** Open the "new project" dialog preset with this team template. */
  createFrom: string | null;
  onCreateHandled: () => void;
  onRunsChanged: () => void;
  /** Open a scoping-then-planning discussion with the project's first contacts. */
  onPlanChat: (projectId: string) => void;
}) {
  const { t } = useT();
  const tasks = useData<Task[]>("/api/crud/tasks");
  const [creating, setCreating] = useState(false);
  const list = projects ?? [];
  const project = list.find((p) => p.id === selected) ?? list[0];

  // Agents update the board during runs: keep it fresh.
  useEffect(() => {
    const timer = setInterval(tasks.reload, 3000);
    return () => clearInterval(timer);
  }, [tasks.reload]);

  const showCreate = creating || !!createFrom;
  const [listWide, toggleList] = usePersistentFlag("millikin:projects-list-wide", true);
  // Collapsed list: hovering the rail opens it over the content; leaving closes it, the pin keeps it open.
  const [peekList, setPeekList] = useState(false);

  return (
    <div className="flex h-full min-h-0">
      {/* project sub-menu: full list, or a thin rail of initials when collapsed (hover opens it over the content) */}
      <div className={cx("relative h-full shrink-0 transition-[width] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]", listWide ? "w-64" : "w-12")} onMouseEnter={() => !listWide && setPeekList(true)} onMouseLeave={() => setPeekList(false)}>
        {/* Same element pinned or peeked, so opening, closing and pinning all animate. */}
        <aside
          className={cx(
            "absolute inset-y-0 left-0 z-30 overflow-hidden border-r border-line bg-surface-0 transition-[width,opacity,box-shadow] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]",
            listWide ? "w-64 shadow-none" : peekList ? "w-64 opacity-100 shadow-2xl shadow-black/50" : "pointer-events-none w-12 opacity-0 shadow-none",
          )}
        >
          <div className="flex h-full w-64 flex-col">
              <div className="flex items-center justify-between px-4 pb-2 pt-4">
                <span className="text-xs font-semibold uppercase tracking-wide text-fg-subtle">{t("Projets")}</span>
                <span className="flex">
                  <Button size="sm" variant="ghost" onClick={() => setCreating(true)} title={t("Nouveau projet")}>
                    <FolderPlus size={15} />
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => (toggleList(), setPeekList(false))}
                    title={listWide ? t("Masquer la liste des projets") : t("Épingler la liste des projets")}
                    aria-label={listWide ? t("Masquer la liste des projets") : t("Épingler la liste des projets")}
                  >
                    {listWide ? <PanelLeftClose size={15} /> : <Pin size={15} />}
                  </Button>
                </span>
              </div>
              <div className="flex-1 overflow-y-auto px-2 pb-3">
                {list.map((p) => {
                  const mine = (tasks.data ?? []).filter((x) => x.project_id === p.id);
                  const done = mine.filter((x) => x.status === "done").length;
                  const busy = runs.some((r) => r.status === "running" && r.targetId === p.id);
                  return (
                    <button key={p.id} onClick={() => onSelect(p.id)} className={cx("mb-1 w-full rounded-lg px-3 py-2.5 text-left", p.id === project?.id ? "bg-surface-3" : "hover:bg-surface-2")}>
                      <div className="flex items-center gap-2">
                        <span className="flex-1 truncate text-sm font-medium">{p.name}</span>
                        {busy && <Loader2 size={13} className="animate-spin text-accent" />}
                      </div>
                      <div className="mt-1 flex items-center gap-2 text-[11px] text-fg-subtle">
                        <span>
                          {mine.length > 1 ? t("{n} tâches", { n: mine.length }) : t("{n} tâche", { n: mine.length })}
                        </span>
                        {mine.length > 0 && (
                          <span className="h-1 flex-1 overflow-hidden rounded-full bg-surface-3">
                            <span className="block h-full bg-emerald-500" style={{ width: `${(done / mine.length) * 100}%` }} />
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
                {!list.length && projects && (
                  <button onClick={() => setCreating(true)} className="w-full rounded-lg border border-dashed border-line p-3 text-left text-xs text-fg-muted hover:border-line-strong">
                    {t("Aucun projet. Crée le premier à partir d'un modèle d'équipe.")}
                  </button>
                )}
              </div>
          </div>
        </aside>
        {!listWide && (
          <aside className="flex h-full w-12 flex-col items-center gap-1 border-r border-line py-3">
            <Button size="sm" variant="ghost" onClick={toggleList} title={t("Épingler la liste des projets")} aria-label={t("Épingler la liste des projets")}>
              <PanelLeftOpen size={15} />
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setCreating(true)} title={t("Nouveau projet")} aria-label={t("Nouveau projet")}>
              <FolderPlus size={15} />
            </Button>
            <div className="my-1 h-px w-6 bg-line" />
            <div className="flex flex-1 flex-col items-center gap-1 overflow-y-auto">
              {list.map((p) => {
                const busy = runs.some((r) => r.status === "running" && r.targetId === p.id);
                return (
                  <button
                    key={p.id}
                    onClick={() => onSelect(p.id)}
                    title={p.name}
                    className={cx(
                      "relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-xs font-semibold",
                      p.id === project?.id ? "bg-accent/20 text-fg" : "bg-surface-2 text-fg-muted hover:text-fg",
                    )}
                  >
                    {p.name.trim().charAt(0).toUpperCase()}
                    {busy && <span className="absolute -right-0.5 -top-0.5 h-2 w-2 animate-pulse rounded-full bg-accent" />}
                  </button>
                );
              })}
            </div>
          </aside>
        )}
      </div>

      {project ? (
        <ProjectDetail
          key={project.id}
          project={project}
          agents={agents}
          tasks={(tasks.data ?? []).filter((x) => x.project_id === project.id)}
          reloadTasks={tasks.reload}
          runs={runs}
          onChat={() => onChat(project.id)}
          reloadProjects={reloadProjects}
          onAgentsChange={onAgentsChange}
          onRunsChanged={onRunsChanged}
          onPlanChat={() => onPlanChat(project.id)}
          onDeleted={() => (onSelect(null), reloadProjects())}
        />
      ) : (
        <Empty title={t("Aucun projet")}>{t("Un projet a son propre dossier, son tableau de tâches et une équipe copiée depuis un modèle.")}</Empty>
      )}

      {showCreate && (
        <NewProject
          teams={teams}
          agents={agents}
          templateId={createFrom}
          onClose={() => (setCreating(false), onCreateHandled())}
          onCreated={(p, scoping) => {
            setCreating(false);
            onCreateHandled();
            reloadProjects();
            onSelect(p.id);
            if (scoping) onPlanChat(p.id);
          }}
        />
      )}
    </div>
  );
}

type ProfileItem = { id: string; name: string; role: string; emoji: string; color: string; category: string; builtin: boolean };
type TeamMode = "ai" | "manual" | "template";

/** New project: name, description, a team (AI-suggested, hand-picked or from a template) and the modules to enable. */
function NewProject({
  teams,
  agents,
  templateId,
  onClose,
  onCreated,
}: {
  teams: Team[];
  agents: Agent[];
  templateId: string | null;
  onClose: () => void;
  onCreated: (p: Project, scoping: boolean) => void;
}) {
  const { t } = useT();
  const profiles = useData<{ profiles: ProfileItem[] }>("/api/profiles");
  const [scoping, setScoping] = useState(true);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [mode, setMode] = useState<TeamMode>(templateId && templateId !== "__new" ? "template" : "ai");
  const [template, setTemplate] = useState(templateId && templateId !== "__new" ? templateId : (teams[0]?.id ?? ""));
  const [members, setMembers] = useState<string[]>([]);
  const [entries, setEntries] = useState<string[]>([]);
  const [modules, setModules] = useState<string[]>(["board", "sprints", "files", "decisions", "stats"]);
  // Prototype by default: the leanest mode, closest to using the engine alone; raise it for bigger projects.
  const [rigor, setRigor] = useState<Rigor>("prototype");
  const [dir, setDir] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<"" | "team" | "modules" | "create">("");
  const [reasons, setReasons] = useState<{ team?: string; modules?: string }>({});

  // Candidates: existing agents, then built-in profiles that have no agent yet (instantiated on creation).
  const candidates: ProfileItem[] = [
    ...agents.map((a) => ({ id: a.id, name: a.name, role: a.role, emoji: a.emoji, color: a.color, category: t("Mes agents"), builtin: false })),
    ...(profiles.data?.profiles ?? []).filter((p) => p.builtin && !agents.some((a) => a.name === p.name)),
  ];
  const byId = new Map(candidates.map((c) => [c.id, c]));
  const groups = [...new Set(candidates.map((c) => c.category))];
  const toggleMember = (id: string) => {
    setMembers((m) => (m.includes(id) ? m.filter((x) => x !== id) : [...m, id]));
    setEntries((e) => e.filter((x) => x !== id || !members.includes(id)));
  };
  const toggleEntry = (id: string) => {
    if (!members.includes(id)) setMembers((m) => [...m, id]);
    setEntries((e) => (e.includes(id) ? e.filter((x) => x !== id) : [...e, id]));
  };
  const suggest = async (what: "team" | "modules") => {
    setBusy(what);
    setError(undefined);
    try {
      const r = await api<{ members?: string[]; entries?: string[]; modules?: string[]; reason?: string }>("/api/projects/suggest", { method: "POST", json: { name, description, what } });
      if (what === "team") {
        setMembers(r.members ?? []);
        setEntries(r.entries ?? []);
      } else setModules(r.modules ?? []);
      setReasons((x) => ({ ...x, [what]: r.reason }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };
  const teamReady = mode === "template" ? true : members.length > 0;

  return (
    <Modal
      open
      onClose={onClose}
      title={t("Nouveau projet")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("Annuler")}
          </Button>
          <Button
            variant="primary"
            disabled={!name.trim() || !teamReady || !!busy}
            onClick={async () => {
              setBusy("create");
              try {
                const json =
                  mode === "template" ? { name, description, template_id: template, path: dir, modules, rigor } : { name, description, members, entries, path: dir, modules, rigor };
                onCreated(await api<Project>("/api/projects", { method: "POST", json }), scoping);
              } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
                setBusy("");
              }
            }}
          >
            {busy === "create" ? t("Création…") : t("Créer le projet")}
          </Button>
        </>
      }
    >
      <div className="flex max-h-[70vh] flex-col gap-4 overflow-y-auto pr-1">
        <ErrorNote>{error}</ErrorNote>
        <Field label={t("Nom du projet")}>
          <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t("Appli de réservation de salles")} />
        </Field>
        <Field label={t("Description")} hint={t("Objectif, utilisateurs, contraintes : l'IA s'en sert pour proposer l'équipe et les modules.")}>
          <Textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} placeholder={t("Objectif, contexte, contraintes…")} />
        </Field>

        {/* team */}
        <div className="flex flex-col gap-2">
          <div className="text-sm font-semibold">{t("Équipe")}</div>
          <div className="flex rounded-lg border border-line p-0.5 text-xs">
            {(
              [
                ["ai", "Générer avec l'IA"],
                ["manual", "Choisir à la main"],
                ["template", "Depuis un modèle d'équipe"],
              ] as [TeamMode, string][]
            ).map(([m, label]) => (
              <button key={m} onClick={() => setMode(m)} className={cx("flex-1 rounded-md px-2 py-1.5", mode === m ? "bg-surface-3 text-fg" : "text-fg-muted hover:text-fg")}>
                {t(label)}
              </button>
            ))}
          </div>
          {mode === "template" ? (
            <Field label={t("Équipe (modèle)")} hint={t("La composition est copiée dans le projet : tu pourras l'ajuster sans modifier le modèle.")}>
              <Select value={template} onChange={(e) => setTemplate(e.target.value)}>
                {teams.map((tm) => (
                  <option key={tm.id} value={tm.id}>
                    👥 {tm.name}
                  </option>
                ))}
                <option value="">{t("Équipe vide (à construire)")}</option>
              </Select>
            </Field>
          ) : (
            <>
              {mode === "ai" && (
                <div className="flex items-center gap-2">
                  <Button size="sm" onClick={() => suggest("team")} disabled={!name.trim() || !!busy}>
                    <Sparkles size={13} /> {busy === "team" ? t("Composition…") : members.length ? t("Proposer une autre équipe") : t("Proposer une équipe")}
                  </Button>
                  <span className="text-xs text-fg-subtle">{reasons.team || t("Le modèle choisit parmi tes agents et les profils disponibles ; tu peux ajuster ensuite.")}</span>
                </div>
              )}
              {members.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {members.map((id) => {
                    const c = byId.get(id);
                    if (!c) return null;
                    const lead = entries.includes(id);
                    return (
                      <span key={id} className={cx("flex items-center gap-1.5 rounded-full border py-0.5 pl-1 pr-2 text-xs", lead ? "border-amber-400/60 bg-amber-400/10" : "border-line bg-surface-2")}>
                        <Avatar emoji={c.emoji} color={c.color} size={18} />
                        {c.name}
                        {!agents.some((a) => a.id === id) && <span className="text-[10px] text-fg-subtle">{t("(profil)")}</span>}
                        <button onClick={() => toggleEntry(id)} title={t("Premier contact")} className={lead ? "text-amber-400" : "text-fg-subtle hover:text-fg"}>
                          ★
                        </button>
                        <button onClick={() => toggleMember(id)} aria-label={t("Retirer")} className="text-fg-subtle hover:text-fg">
                          <X size={11} />
                        </button>
                      </span>
                    );
                  })}
                </div>
              )}
              {members.length > 0 && <p className="text-[11px] text-fg-subtle">{t("★ = premier contact : il reçoit tes messages, cadre le projet et délègue aux autres membres.")}</p>}
              {mode === "manual" && (
                <div className="max-h-56 overflow-y-auto rounded-lg border border-line">
                  {groups.map((g) => (
                    <div key={g}>
                      <div className="sticky top-0 bg-surface-1 px-3 py-1 text-[11px] font-semibold text-fg-subtle">{g}</div>
                      {candidates
                        .filter((c) => c.category === g)
                        .map((c) => (
                          <label key={c.id} className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm hover:bg-surface-2">
                            <input type="checkbox" checked={members.includes(c.id)} onChange={() => toggleMember(c.id)} className="accent-[var(--accent)]" />
                            <Avatar emoji={c.emoji} color={c.color} size={20} />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate">{c.name}</span>
                              <span className="block truncate text-[11px] text-fg-subtle">{c.role}</span>
                            </span>
                          </label>
                        ))}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        {/* rigor */}
        <div className="flex flex-col gap-2">
          <span className="text-sm font-semibold">{t("Niveau de rigueur")}</span>
          <RigorPicker value={rigor} onChange={setRigor} />
        </div>

        {/* modules */}
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold">{t("Modules du projet")}</span>
            <Button size="sm" variant="ghost" onClick={() => suggest("modules")} disabled={!name.trim() || !!busy}>
              <Sparkles size={13} /> {busy === "modules" ? t("Analyse…") : t("Suggérer avec l'IA")}
            </Button>
          </div>
          {reasons.modules && <p className="text-xs text-fg-subtle">{reasons.modules}</p>}
          <div className="grid gap-1.5 sm:grid-cols-2">
            {PROJECT_MODULES.map((m) => (
              <label key={m.id} className={cx("flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 text-sm", modules.includes(m.id) ? "border-accent/50 bg-accent/5" : "border-line")}>
                <input
                  type="checkbox"
                  checked={modules.includes(m.id)}
                  onChange={() => setModules((x) => (x.includes(m.id) ? x.filter((y) => y !== m.id) : [...x, m.id]))}
                  className="mt-0.5 accent-[var(--accent)]"
                />
                <span>
                  <span className="block font-medium">{t(m.label)}</span>
                  <span className="block text-[11px] text-fg-muted">{t(m.description)}</span>
                </span>
              </label>
            ))}
          </div>
          <p className="text-[11px] text-fg-subtle">{t("Vue d'ensemble et Équipe sont toujours présents. Tu pourras changer les modules plus tard.")}</p>
        </div>

        <Field label={t("Dossier du projet (optionnel)")} hint={t("Vide : un dossier dédié est créé dans workspace/ avec le nom du projet.")}>
          <Input className="font-mono text-xs" value={dir} onChange={(e) => setDir(e.target.value)} placeholder="/Users/moi/Projets/reservation-salles" />
        </Field>
        <label className="flex items-start gap-2 rounded-lg border border-line bg-surface-1 p-3 text-sm">
          <input type="checkbox" checked={scoping} onChange={(e) => setScoping(e.target.checked)} className="mt-0.5 accent-[var(--accent)]" />
          <span>
            <span className="block font-medium">{t("Démarrer par un échange de cadrage avec l'équipe")}</span>
            <span className="block text-xs text-fg-muted">{t("Les premiers contacts te posent leurs questions, puis découpent le projet en tâches quand tu valides.")}</span>
          </span>
        </label>
      </div>
    </Modal>
  );
}

function ProjectDetail({
  project,
  agents,
  tasks,
  reloadTasks,
  runs,
  onChat,
  reloadProjects,
  onAgentsChange,
  onRunsChanged,
  onPlanChat,
  onDeleted,
}: {
  project: Project;
  agents: Agent[];
  tasks: Task[];
  reloadTasks: () => void;
  runs: RunInfo[];
  onChat: () => void;
  reloadProjects: () => void;
  onAgentsChange: () => void;
  onRunsChanged: () => void;
  onPlanChat: () => void;
  onDeleted: () => void;
}) {
  const { t } = useT();
  const [tabState, setTab] = useState<Tab>("overview");
  const [editModules, setEditModules] = useState(false);
  const has = (id: Parameters<typeof hasModule>[1]) => hasModule(project, id);
  // A tab whose module was turned off falls back to the overview.
  const tab: Tab = (tabState === "tasks" && !has("board")) || (tabState === "files" && !has("files")) || (tabState === "knowledge" && !has("knowledge")) || (tabState === "stats" && !has("stats")) ? "overview" : tabState;
  const [openFile, setOpenFile] = useState<string | null>(null);
  const ws = useData<Workspace>(`/api/workspace?projectId=${project.id}`);
  const { copied, copy } = useCopy();
  const [editPath, setEditPath] = useState<string | null>(null);
  const byId = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const spec = specFromTeam(project.team);
  const people = spec.agent_ids.map((id) => byId.get(id)).filter((a): a is Agent => !!a);
  const busy = runs.some((r) => r.status === "running" && r.targetId === project.id);

  // Files change while agents work: refresh the listing during runs.
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(ws.reload, 3000);
    return () => clearInterval(timer);
  }, [busy, ws.reload]);

  const root = ws.data?.root ?? project.path;
  const showFile = (p: string) => (setOpenFile(p), setTab("files"));
  // Compact header by default (one line + tabs); details (description, team, folder) on demand.
  const [details, toggleDetails] = usePersistentFlag("millikin:project-header-details", false);

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className={cx("border-b border-line px-6 pb-0", details ? "pt-4" : "pt-2.5")}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className={cx("truncate font-semibold", details ? "text-lg" : "text-base")}>{project.name}</h1>
              {busy && (
                <span className="flex items-center gap-1 rounded-full bg-accent/15 px-2 py-0.5 text-[11px] text-accent">
                  <Loader2 size={11} className="animate-spin" /> {t("l'équipe travaille")}
                </span>
              )}
              {!details && (
                <span className="hidden items-center -space-x-1.5 md:flex">
                  {people.slice(0, 8).map((a) => (
                    <span key={a.id} title={`${a.name} — ${a.role}`}>
                      <Avatar emoji={a.emoji} color={a.color} size={20} />
                    </span>
                  ))}
                </span>
              )}
              <button
                onClick={toggleDetails}
                className="flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-xs text-fg-subtle hover:bg-surface-2 hover:text-fg"
                title={details ? t("Masquer les détails") : t("Afficher les détails (description, équipe, dossier)")}
                aria-expanded={details}
              >
                {details ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                {details ? t("Moins") : t("Détails")}
              </button>
            </div>
            {details && project.description && <div className="mt-0.5 max-w-2xl text-sm text-fg-muted">{project.description}</div>}
            {details && (
              <div className="mt-1.5 flex items-center -space-x-1.5">
                {people.map((a) => (
                  <span key={a.id} title={`${a.name} — ${a.role}${spec.entry_ids.includes(a.id) ? ` (${t("premier contact")})` : ""}`}>
                    <Avatar emoji={a.emoji} color={a.color} size={24} />
                  </span>
                ))}
              </div>
            )}
          </div>
          <div className="flex gap-2">
            <Button variant="primary" size={details ? "md" : "sm"} onClick={onChat}>
              <MessageSquare size={14} /> {t("Discuter avec l'équipe")}
            </Button>
            <Button
              variant="ghost"
              title={t("Supprimer le projet (les fichiers sur le disque sont conservés)")}
              onClick={async () => {
                if (!confirm(t("Supprimer le projet « {name} », ses conversations et ses tâches ?\nLes fichiers du dossier sont conservés.", { name: project.name }))) return;
                await api(`/api/projects?id=${project.id}`, { method: "DELETE" });
                onDeleted();
              }}
            >
              <Trash2 size={14} />
            </Button>
          </div>
        </div>

        {details && (
          <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface-1 px-3 py-2">
            <FolderOpen size={15} className="shrink-0 text-fg-muted" />
            {editPath === null ? (
              <>
                <code className="min-w-0 flex-1 truncate font-mono text-xs" title={root}>
                  {root}
                </code>
                <Button size="sm" variant="ghost" onClick={() => copy(root)} title={t("Copier le chemin")}>
                  {copied === root ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} />}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => openIn(project.id, "finder")} title={t("Ouvrir dans le Finder")}>
                  <Folder size={13} /> Finder
                </Button>
                <Button size="sm" variant="ghost" onClick={() => openIn(project.id, "vscode")} title={t("Ouvrir dans VS Code")}>
                  <Code2 size={13} /> VS Code
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setEditPath(project.path)} title={t("Changer le dossier du projet")}>
                  <Pencil size={13} />
                </Button>
              </>
            ) : (
              <form
                className="flex flex-1 items-center gap-2"
                onSubmit={async (e) => {
                  e.preventDefault();
                  await crud.save("projects", { id: project.id, path: editPath.trim() });
                  setEditPath(null);
                  reloadProjects();
                  ws.reload();
                }}
              >
                <Input autoFocus className="h-8 font-mono text-xs" value={editPath} onChange={(e) => setEditPath(e.target.value)} />
                <Button size="sm" variant="primary" type="submit">
                  {t("Enregistrer")}
                </Button>
                <Button size="sm" variant="ghost" type="button" onClick={() => setEditPath(null)}>
                  {t("Annuler")}
                </Button>
              </form>
            )}
          </div>
        )}

        <div className={cx("flex items-end gap-1", details ? "mt-3" : "mt-1")}>
          {(
            [
              ["overview", t("Vue d'ensemble"), true],
              ["tasks", t("Tâches ({n})", { n: tasks.length }), has("board")],
              ["files", t("Fichiers ({n})", { n: ws.data?.entries.filter((e) => !e.dir).length ?? 0 }), has("files")],
              ["knowledge", t("Connaissances et MCP"), has("knowledge")],
              ["team", t("Équipe ({n})", { n: people.length }), true],
              ["pilot", t("Pilotage"), true],
              ["stats", t("Stats"), has("stats")],
            ] as const
          )
            .filter(([, , on]) => on)
            .map(([id, label]) => (
            <button
              key={id}
              onClick={() => setTab(id)}
              className={cx("-mb-px border-b-2 px-3 py-2 text-sm", tab === id ? "border-accent text-fg" : "border-transparent text-fg-muted hover:text-fg")}
            >
              {label}
            </button>
          ))}
          <button onClick={() => setEditModules(true)} className="mb-1 ml-auto flex items-center gap-1 rounded-md px-2 py-1 text-xs text-fg-muted hover:bg-surface-2 hover:text-fg" title={t("Choisir les modules du projet")}>
            <Blocks size={13} /> {t("Modules")}
          </button>
        </div>
      </div>
      {editModules && (
        <ModulesEditor
          project={project}
          onClose={() => setEditModules(false)}
          onSaved={() => {
            setEditModules(false);
            reloadProjects();
          }}
        />
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {tab === "overview" && (
          <Overview
            project={project}
            tasks={tasks}
            byId={byId}
            ws={ws.data}
            onTab={setTab}
            onFile={showFile}
            has={has}
            onSaved={reloadProjects}
            onModules={() => setEditModules(true)}
          />
        )}
        {tab === "tasks" && (
          <Board project={project} tasks={tasks} agents={people} allAgents={byId} reload={reloadTasks} runs={runs} onRunsChanged={onRunsChanged} onPlanChat={onPlanChat} sprintsOn={has("sprints")} />
        )}
        {tab === "stats" && <ProjectStats projectId={project.id} busy={busy} />}
        {tab === "files" && <Files projectId={project.id} ws={ws.data} reload={ws.reload} selected={openFile} onSelect={setOpenFile} />}
        {tab === "pilot" && <ProjectPilot project={project} agents={agents} sprintsOn={has("sprints")} />}
        {tab === "knowledge" && <ProjectResourcesPanel key={project.id} project={project} agents={agents} onSaved={reloadProjects} />}
        {tab === "team" && <ProjectTeam project={project} agents={agents} onSaved={reloadProjects} onAgentsChange={onAgentsChange} />}
      </div>
    </div>
  );
}

/** Turn a project's optional modules on or off. */
function ModulesEditor({ project, onClose, onSaved }: { project: Project; onClose: () => void; onSaved: () => void }) {
  const { t } = useT();
  const [mods, setMods] = useState<string[]>(project.modules?.length ? project.modules : PROJECT_MODULES.map((m) => m.id));
  return (
    <Modal
      open
      onClose={onClose}
      title={t("Modules du projet")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("Annuler")}
          </Button>
          <Button variant="primary" onClick={async () => (await crud.save("projects", { id: project.id, modules: mods }), onSaved())}>
            {t("Enregistrer")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-1.5">
        {PROJECT_MODULES.map((m) => (
          <label key={m.id} className={cx("flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 text-sm", mods.includes(m.id) ? "border-accent/50 bg-accent/5" : "border-line")}>
            <input type="checkbox" checked={mods.includes(m.id)} onChange={() => setMods((x) => (x.includes(m.id) ? x.filter((y) => y !== m.id) : [...x, m.id]))} className="mt-0.5 accent-[var(--accent)]" />
            <span>
              <span className="block font-medium">{t(m.label)}</span>
              <span className="block text-[11px] text-fg-muted">{t(m.description)}</span>
            </span>
          </label>
        ))}
        <p className="text-[11px] text-fg-subtle">{t("Désactiver un module masque son onglet ; les données (tâches, fichiers, décisions) sont conservées.")}</p>
      </div>
    </Modal>
  );
}

function ProjectTeam({ project, agents, onSaved, onAgentsChange }: { project: Project; agents: Agent[]; onSaved: () => void; onAgentsChange: () => void }) {
  const { t } = useT();
  const [spec, setSpec] = useState<TeamSpec>(() => specFromTeam(project.team));
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string>();
  const update = (s: TeamSpec) => (setSpec(s), setDirty(true));
  return (
    <div className="flex h-full min-h-[520px] flex-col gap-3 p-6">
      <div className="flex flex-wrap items-center gap-4">
        <p className="flex-1 text-sm text-fg-muted">{t("Composition propre à ce projet (copiée depuis le modèle à la création). Les changements ici ne modifient pas le modèle.")}</p>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={spec.clarify} onChange={(e) => update({ ...spec, clarify: e.target.checked })} className="accent-[var(--accent)]" />
          {t("Cadrage avant délégation")}
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={spec.concert} onChange={(e) => update({ ...spec, concert: e.target.checked })} className="accent-[var(--accent)]" />
          {t("Concertation des premiers contacts")}
        </label>
        <Button
          variant="primary"
          disabled={!dirty}
          onClick={async () => {
            if (!spec.entry_ids.length) return setError(t("Définis au moins un premier contact (★)"));
            await crud.save("projects", { id: project.id, team: { ...spec, layout: layoutOf(spec) } });
            setDirty(false);
            setError(undefined);
            onSaved();
          }}
        >
          {dirty ? t("Enregistrer l'équipe") : t("Enregistré ✓")}
        </Button>
      </div>
      <ErrorNote>{error}</ErrorNote>
      <div className="min-h-0 flex-1">
        <TeamBuilder agents={agents} value={spec} onChange={update} onAgentCreated={onAgentsChange} />
      </div>
    </div>
  );
}

/** Project sheet: identity of the project (name, description, folder, modules, team, dates), editable in place. */
/** Prototype / Standard / Entreprise: how much method the planning and the controls apply. */
function RigorPicker({ value, onChange }: { value: Rigor; onChange: (r: Rigor) => void }) {
  const { t } = useT();
  return (
    <div className="grid gap-1.5 sm:grid-cols-3">
      {RIGORS.map((r) => (
        <button
          key={r.id}
          type="button"
          onClick={() => onChange(r.id)}
          className={cx("rounded-lg border p-2.5 text-left text-sm", value === r.id ? "border-accent/60 bg-accent/10" : "border-line hover:border-line-strong")}
        >
          <span className="block font-medium">{t(r.label)}</span>
          <span className="block text-[11px] text-fg-muted">{t(r.description)}</span>
        </button>
      ))}
    </div>
  );
}

function ProjectSheet({ project, byId, onSaved, onModules }: { project: Project; byId: Map<string, Agent>; onSaved: () => void; onModules: () => void }) {
  const { t, lang } = useT();
  const [edit, setEdit] = useState<{ name: string; description: string; rigor: Rigor; parallel: ProjectParallel } | null>(null);
  const [error, setError] = useState<string>();
  const spec = specFromTeam(project.team);
  const leads = spec.entry_ids.map((id) => byId.get(id)).filter((a): a is Agent => !!a);
  const members = spec.agent_ids.map((id) => byId.get(id)).filter((a): a is Agent => !!a);
  const mods = PROJECT_MODULES.filter((m) => hasModule(project, m.id));
  const date = (ms?: number) => (ms ? new Date(ms).toLocaleDateString(lang === "en" ? "en-GB" : "fr-FR", { day: "numeric", month: "long", year: "numeric" }) : "—");
  const row = (label: string, value: React.ReactNode) => (
    <div className="grid gap-1 py-2 sm:grid-cols-[160px_1fr] sm:gap-4">
      <dt className="text-xs font-medium text-fg-muted">{label}</dt>
      <dd className="min-w-0 text-sm">{value}</dd>
    </div>
  );
  return (
    <Card className="p-4 lg:col-span-2">
      <div className="mb-1 flex items-center justify-between">
        <div className="text-sm font-semibold">{t("Fiche du projet")}</div>
        {!edit && (
          <Button size="sm" variant="ghost" onClick={() => setEdit({ name: project.name, description: project.description, rigor: rigorOf(project), parallel: project.parallel ?? {} })}>
            <Pencil size={13} /> {t("Modifier")}
          </Button>
        )}
      </div>
      {edit ? (
        <form
          className="flex flex-col gap-3 pt-2"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!edit.name.trim()) return setError(t("Le nom du projet est obligatoire"));
            try {
              await crud.save("projects", { id: project.id, name: edit.name.trim(), description: edit.description, rigor: edit.rigor, parallel: edit.parallel });
              setEdit(null);
              setError(undefined);
              onSaved();
            } catch (err) {
              setError(err instanceof Error ? err.message : String(err));
            }
          }}
        >
          <ErrorNote>{error}</ErrorNote>
          <Field label={t("Nom du projet")}>
            <Input autoFocus value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
          </Field>
          <Field label={t("Description")} hint={t("Objectif, utilisateurs, contraintes : les agents la lisent avant de travailler sur le projet.")}>
            <Textarea rows={5} value={edit.description} onChange={(e) => setEdit({ ...edit, description: e.target.value })} />
          </Field>
          <Field label={t("Niveau de rigueur")} hint={t("Règle le nombre et le type de tâches à la planification, et le contrôle de chaque tâche.")}>
            <RigorPicker value={edit.rigor} onChange={(rigor) => setEdit({ ...edit, rigor })} />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t("Mode parallèle")} hint={t("Plusieurs agents du projet travaillent en même temps : délégation en éventail (delegate_parallel), tickets simultanés.")}>
              <Select value={edit.parallel.mode ?? "inherit"} onChange={(e) => setEdit({ ...edit, parallel: { ...edit.parallel, mode: e.target.value as ProjectParallel["mode"] } })}>
                <option value="inherit">{t("Comme le réglage global")}</option>
                <option value="on">{t("Activé")}</option>
                <option value="off">{t("Désactivé")}</option>
              </Select>
            </Field>
            <Field label={t("Agents simultanés au maximum")} hint={t("Vide = réglage global ; « auto » = d'après la limite du fournisseur.")}>
              <Input
                value={String(edit.parallel.max_agents ?? "")}
                placeholder={t("réglage global")}
                onChange={(e) => {
                  const v = e.target.value.trim().toLowerCase();
                  setEdit({ ...edit, parallel: { ...edit.parallel, max_agents: v === "auto" || v === "" ? v : Number(v) > 0 ? Math.min(64, Math.floor(Number(v))) : (edit.parallel.max_agents ?? "") } });
                }}
              />
            </Field>
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => (setEdit(null), setError(undefined))}>
              {t("Annuler")}
            </Button>
            <Button type="submit" variant="primary">
              {t("Enregistrer")}
            </Button>
          </div>
        </form>
      ) : (
        <dl className="divide-y divide-line">
          {row(t("Nom"), <span className="font-medium">{project.name}</span>)}
          {row(t("Description"), project.description ? <span className="whitespace-pre-wrap text-fg-muted">{project.description}</span> : <span className="text-fg-subtle">{t("Aucune description : ajoute-la pour aider l'équipe.")}</span>)}
          {row(t("Dossier"), <code className="break-all font-mono text-xs">{project.path}</code>)}
          {row(
            t("Niveau de rigueur"),
            <span>
              <span className="font-medium">{t(RIGORS.find((r) => r.id === rigorOf(project))!.label)}</span>
              <span className="text-fg-muted"> · {t(RIGORS.find((r) => r.id === rigorOf(project))!.description)}</span>
            </span>,
          )}
          {row(
            t("Mode parallèle"),
            <span className="text-fg-muted">
              {t(!project.parallel?.mode || project.parallel.mode === "inherit" ? "Comme le réglage global" : project.parallel.mode === "on" ? "Activé" : "Désactivé")}
              {project.parallel?.max_agents ? ` · ${t("{n} agents simultanés au maximum", { n: String(project.parallel.max_agents) })}` : ""}
            </span>,
          )}
          {row(
            t("Premiers contacts"),
            leads.length ? (
              <span className="flex flex-wrap gap-1.5">
                {leads.map((a) => (
                  <span key={a.id} className="flex items-center gap-1.5 rounded-full border border-amber-400/50 bg-amber-400/10 py-0.5 pl-1 pr-2 text-xs">
                    <Avatar emoji={a.emoji} color={a.color} size={18} /> {a.name}
                  </span>
                ))}
              </span>
            ) : (
              <span className="text-fg-subtle">{t("Aucun : définis-en un dans l'onglet Équipe.")}</span>
            ),
          )}
          {row(
            t("Équipe"),
            <span className="flex flex-wrap items-center gap-1">
              {members.map((a) => (
                <span key={a.id} title={`${a.name} · ${a.role}`}>
                  <Avatar emoji={a.emoji} color={a.color} size={22} />
                </span>
              ))}
              <span className="ml-1 text-xs text-fg-muted">{t("{n} agent(s)", { n: members.length })}</span>
            </span>,
          )}
          {row(
            t("Modules"),
            <span className="flex flex-wrap items-center gap-1">
              {mods.map((m) => (
                <Badge key={m.id}>{t(m.label)}</Badge>
              ))}
              <button onClick={onModules} className="ml-1 text-xs text-accent hover:underline">
                {t("Changer")}
              </button>
            </span>,
          )}
          {row(t("Créé le"), date(project.created_at))}
          {row(t("Dernière modification"), date(project.updated_at))}
        </dl>
      )}
    </Card>
  );
}

function Overview({
  project,
  tasks,
  byId,
  ws,
  onTab,
  onFile,
  has,
  onSaved,
  onModules,
}: {
  project: Project;
  tasks: Task[];
  byId: Map<string, Agent>;
  ws?: Workspace;
  onTab: (t: Tab) => void;
  onFile: (p: string) => void;
  has: (id: Parameters<typeof hasModule>[1]) => boolean;
  onSaved: () => void;
  onModules: () => void;
}) {
  const { t, lang } = useT();
  const projectId = project.id;
  const hasLog = ws?.entries.some((e) => e.path === "docs/DECISIONS.md");
  const log = useData<{ content: string }>(hasLog ? `/api/workspace?projectId=${projectId}&file=${encodeURIComponent("docs/DECISIONS.md")}` : null);
  const done = tasks.filter((x) => x.status === "done").length;
  const pct = tasks.length ? Math.round((done / tasks.length) * 100) : 0;
  const recentTasks = [...tasks].sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0)).slice(0, 6);
  const recentFiles = (ws?.entries ?? [])
    .filter((e) => !e.dir)
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 8);
  return (
    <div className="grid gap-4 p-6 lg:grid-cols-2">
      <ProjectSheet project={project} byId={byId} onSaved={onSaved} onModules={onModules} />
      {has("board") && (
        <Card className="p-4 lg:col-span-2">
          <div className="mb-3 flex items-center justify-between">
            <div className="text-sm font-semibold">{t("Avancement")}</div>
            <div className="text-sm tabular-nums text-fg-muted">{t("{n} % terminé", { n: pct })}</div>
          </div>
          <div className="mb-4 flex h-2 overflow-hidden rounded-full bg-surface-3">
            {COLUMNS.map((c) => {
              const n = tasks.filter((x) => x.status === c.id).length;
              return n ? <div key={c.id} style={{ width: `${(n / tasks.length) * 100}%`, background: c.color }} title={`${t(c.label)} : ${n}`} /> : null;
            })}
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
            {COLUMNS.map((c) => (
              <button key={c.id} onClick={() => onTab("tasks")} className="rounded-lg border border-line bg-surface-2 p-3 text-left hover:border-line-strong">
                <div className="flex items-center gap-1.5 text-xs text-fg-muted">
                  <span className="h-2 w-2 rounded-full" style={{ background: c.color }} />
                  {t(c.label)}
                </div>
                <div className="mt-1 text-xl font-semibold tabular-nums">{tasks.filter((x) => x.status === c.id).length}</div>
              </button>
            ))}
          </div>
        </Card>
      )}
      {has("board") && (
        <Card>
          <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
            <span className="text-sm font-semibold">{t("Tâches récentes")}</span>
            <button onClick={() => onTab("tasks")} className="text-xs text-accent hover:underline">
              {t("Tableau")}
            </button>
          </div>
          {recentTasks.map((task) => {
            const col = COLUMNS.find((c) => c.id === task.status)!;
            const who = byId.get(task.assignee_id);
            return (
              <div key={task.id} className="flex items-center gap-2.5 border-b border-line px-4 py-2.5 last:border-0">
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: col.color }} title={t(col.label)} />
                <span className="min-w-0 flex-1 truncate text-sm">{task.title}</span>
                {task.evaluation && <EvalBadge e={task.evaluation} />}
                <Badge color={col.color}>{t(col.label)}</Badge>
                {who && <Avatar emoji={who.emoji} color={who.color} size={20} />}
              </div>
            );
          })}
          {!tasks.length && <div className="px-4 py-4 text-sm text-fg-subtle">{t("Aucune tâche. Discute avec l'équipe pour planifier le projet, ou crée-les dans le tableau.")}</div>}
        </Card>
      )}
      {has("files") && (
        <Card>
          <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
            <span className="text-sm font-semibold">{t("Fichiers récents")}</span>
            <button onClick={() => onTab("files")} className="text-xs text-accent hover:underline">
              {t("Tous les fichiers")}
            </button>
          </div>
          {recentFiles.map((f) => (
            <button key={f.path} onClick={() => onFile(f.path)} className="flex w-full items-center gap-2.5 border-b border-line px-4 py-2.5 text-left last:border-0 hover:bg-surface-2">
              <File size={13} className="shrink-0 text-fg-muted" />
              <span className="min-w-0 flex-1 truncate font-mono text-xs">{f.path}</span>
              <span className="shrink-0 text-[11px] text-fg-subtle">{ago(f.mtime, t, lang)}</span>
            </button>
          ))}
          {!recentFiles.length && <div className="px-4 py-4 text-sm text-fg-subtle">{t("Aucun fichier pour l'instant.")}</div>}
        </Card>
      )}
      {has("decisions") && (
        <Card className="lg:col-span-2">
          <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
            <span className="text-sm font-semibold">{t("Journal des décisions")}</span>
            {hasLog && (
              <button onClick={() => onFile("docs/DECISIONS.md")} className="font-mono text-xs text-accent hover:underline">
                docs/DECISIONS.md
              </button>
            )}
          </div>
          <div className="max-h-80 overflow-y-auto px-4 py-3">
            {log.data?.content ? (
              <Markdown>{log.data.content.replace(/^# Journal des décisions\n+/, "")}</Markdown>
            ) : (
              <div className="text-sm text-fg-subtle">
                {t(
                  "Vide pour l'instant. Il se remplit quand tu valides un cadrage, quand une tâche est contrôlée, et quand les premiers contacts consignent une décision. Chaque agent du projet le reçoit.",
                )}
              </div>
            )}
          </div>
        </Card>
      )}
    </div>
  );
}

function EvalBadge({ e }: { e: NonNullable<Task["evaluation"]> }) {
  return (
    <Badge color={e.verdict === "valide" ? "#10b981" : "#f59e0b"}>
      {e.verdict === "valide" ? "✓" : "↩"} {e.score}/5
    </Badge>
  );
}

// ---------------------------------------------------------------- tasks board

function Board({
  project,
  tasks,
  agents,
  allAgents,
  reload,
  runs,
  onRunsChanged,
  onPlanChat,
  sprintsOn,
}: {
  project: Project;
  tasks: Task[];
  agents: Agent[];
  allAgents: Map<string, Agent>;
  reload: () => void;
  runs: RunInfo[];
  onRunsChanged: () => void;
  onPlanChat: () => void;
  sprintsOn: boolean;
}) {
  const { t: tr } = useT();
  const [edit, setEdit] = useState<Partial<Task> | null>(null);
  const [drag, setDrag] = useState<string | null>(null);
  const [local, setLocal] = useState<Record<string, Task["status"]>>({});
  const [error, setError] = useState<string>();
  const [planOpen, setPlanOpen] = useState(false);
  const [sprintEdit, setSprintEdit] = useState<Partial<Sprint> | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const sprintData = useData<Sprint[]>("/api/crud/sprints");
  const sprints = (sprintData.data ?? []).filter((x) => x.project_id === project.id);
  const planRun = runs.find((r) => r.status === "running" && r.conversationId === `plan:${project.id}`);
  const planTrace = useRunTrace(`plan:${project.id}`, !!planRun);
  // The planner creates sprints: refresh them while it runs and right after.
  useEffect(() => {
    sprintData.reload();
    if (!planRun) return;
    const t = setInterval(sprintData.reload, 3000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planRun?.id]);
  const [filterChoice, setFilter] = useState<string | null>(null);
  const validChoice = filterChoice === "all" || filterChoice === "backlog" || sprints.some((x) => x.id === filterChoice) ? filterChoice : null;
  const filter = validChoice ?? sprints.find((x) => x.status === "active")?.id ?? "all";
  const inFilter = (t: Task) => filter === "all" || (filter === "backlog" ? !t.sprint_id || !sprints.some((x) => x.id === t.sprint_id) : t.sprint_id === filter);
  const currentSprint = sprints.find((x) => x.id === filter);
  const byId = allAgents;
  const running = new Set(runs.filter((r) => r.status === "running" && r.conversationId.startsWith("task:")).map((r) => r.conversationId.slice(5)));
  const chain = runs.find((r) => r.status === "running" && r.conversationId === `chain:${project.id}`);
  const statusOf = (t: Task) => local[t.id] ?? t.status;
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const blockers = (t: Task) => (t.depends_on ?? []).map((id) => taskById.get(id)).filter((d): d is Task => !!d && d.status !== "done");
  const launchChain = async () => {
    setError(undefined);
    try {
      await api("/api/tasks/chain", { method: "POST", json: { projectId: project.id, sprintId: currentSprint?.id } });
      onRunsChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const move = async (id: string, status: Task["status"]) => {
    setLocal((l) => ({ ...l, [id]: status }));
    await crud.save("tasks", { id, status });
    reload();
    setLocal((l) => {
      const n = { ...l };
      delete n[id];
      return n;
    });
  };
  const launch = async (t: Task) => {
    setError(undefined);
    try {
      await api("/api/tasks/run", { method: "POST", json: { taskId: t.id } });
      onRunsChanged();
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 px-6 pt-4">
        <Button
          variant="primary"
          size="sm"
          onClick={() =>
            setEdit({ project_id: project.id, title: "", description: "", status: "todo", priority: "normal", assignee_id: "", notes: [], complexity: 0, sprint_id: currentSprint?.id ?? "", depends_on: [] })
          }
        >
          <Plus size={14} /> {tr("Tâche")}
        </Button>
        {planRun ? (
          <button onClick={() => planTrace && setFocus(planTrace.order.find((id) => !planTrace.calls[id].parentCallId) ?? null)} className="flex items-center gap-1.5 rounded-full bg-accent/15 px-2.5 py-1 text-xs text-accent">
            <Loader2 size={12} className="animate-spin" /> {tr("Planification en cours… suivre")}
          </button>
        ) : (
          <Button size="sm" variant="soft" onClick={() => setPlanOpen(true)} title={tr("Le premier contact découpe le projet en tâches (avec les autres premiers contacts)")}>
            <ListTree size={13} /> {tr("Planifier")}
          </Button>
        )}
        {chain ? (
          <>
            <span className="flex items-center gap-1.5 rounded-full bg-accent/15 px-2.5 py-1 text-xs text-accent">
              <Loader2 size={12} className="animate-spin" /> {tr("Chaîne en cours")}
            </span>
            <Button size="sm" variant="danger" onClick={async () => (await api("/api/runs/stop", { method: "POST", json: { id: chain.id } }), onRunsChanged())}>
              <Square size={12} /> {tr("Arrêter")}
            </Button>
          </>
        ) : (
          <>
            <Button size="sm" variant="soft" onClick={launchChain} title={tr("Exécute les tâches ouvertes (du sprint affiché) dans l'ordre des dépendances")}>
              <Link2 size={13} /> {currentSprint ? tr("Lancer le {name}", { name: currentSprint.name }) : tr("Lancer la chaîne")}
            </Button>
          </>
        )}
        <span className="text-xs text-fg-subtle">{tr("▶ lance une tâche · 🔒 bloquée tant que ses dépendances ne sont pas terminées")}</span>
      </div>
      {error && (
        <div className="px-6 pt-2">
          <ErrorNote>{error}</ErrorNote>
        </div>
      )}
      {sprintsOn && (
        <SprintBar
          sprints={sprints}
          tasks={tasks}
          filter={filter}
          onFilter={setFilter}
          onNew={() => setSprintEdit({ project_id: project.id, name: `Sprint ${sprints.length + 1}`, goal: "", start_date: "", end_date: "", status: "planned" })}
          onEdit={setSprintEdit}
          onAction={async (id, action) => {
            setError(undefined);
            try {
              const r = await api<{ reviewError?: string }>("/api/sprints/action", { method: "POST", json: { id, action } });
              if (r?.reviewError) setError(tr("Sprint clôturé, mais la revue n'a pas pu démarrer : {e}", { e: r.reviewError }));
              sprintData.reload();
              reload();
            } catch (e) {
              setError(e instanceof Error ? e.message : String(e));
            }
          }}
        />
      )}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 px-6 pb-6 pt-3 md:grid-cols-5">
        {COLUMNS.map((col) => {
          const items = tasks.filter((t) => inFilter(t) && statusOf(t) === col.id);
          return (
            <div key={col.id} onDragOver={(e) => e.preventDefault()} onDrop={() => drag && move(drag, col.id)} className="flex min-h-40 flex-col rounded-xl border border-line bg-surface-1/50">
              <div className="flex items-center gap-2 px-3 py-2.5 text-sm font-medium">
                <span className="h-2 w-2 rounded-full" style={{ background: col.color }} />
                {tr(col.label)}
                <span className="text-xs text-fg-subtle">{items.length}</span>
              </div>
              <div className="flex flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
                {items.map((t) => {
                  const who = byId.get(t.assignee_id);
                  const isRunning = running.has(t.id);
                  const blockedBy = blockers(t);
                  const phaseLabel = isRunning
                    ? `${t.status === "review" ? tr("contrôle en cours…") : tr("{name} travaille…", { name: who?.name ?? tr("l'agent") })}${t.attempts ? ` · ${tr("relance {n}", { n: t.attempts })}` : ""}`
                    : null;
                  return (
                    <div
                      key={t.id}
                      draggable={!isRunning}
                      onDragStart={() => setDrag(t.id)}
                      onDragEnd={() => setDrag(null)}
                      onClick={() => setEdit(t)}
                      className={cx("pop group cursor-pointer rounded-lg border bg-surface-2 p-2.5 hover:border-line-strong", isRunning ? "border-accent/60" : "border-line")}
                    >
                      <div className="flex items-start gap-2">
                        <div className="min-w-0 flex-1 text-sm font-medium leading-snug">{t.title}</div>
                        {!isRunning && t.status !== "done" && blockedBy.length > 0 && (
                          <span title={tr("Bloquée par : {list}", { list: blockedBy.map((b) => b.title).join(", ") })} className="flex h-6 w-6 shrink-0 items-center justify-center text-fg-subtle">
                            <Lock size={12} />
                          </span>
                        )}
                        {!isRunning && t.status !== "done" && !blockedBy.length && (
                          <button
                            onClick={(e) => (e.stopPropagation(), launch(t))}
                            title={
                              who
                                ? tr(t.status === "retry" ? "Relancer : {name} réalise la tâche" : "Lancer : {name} réalise la tâche", { name: who.name })
                                : tr("Assigne d'abord la tâche à un agent")
                            }
                            className={cx(
                              "flex h-6 w-6 shrink-0 items-center justify-center rounded-md",
                              who ? "bg-accent/15 text-accent hover:bg-accent/30" : "cursor-not-allowed text-fg-subtle",
                            )}
                          >
                            {t.status === "retry" ? <RotateCcw size={12} /> : <Play size={12} fill="currentColor" />}
                          </button>
                        )}
                        {isRunning && <Loader2 size={14} className="mt-0.5 shrink-0 animate-spin text-accent" />}
                      </div>
                      {phaseLabel && <div className="mt-1 text-[11px] text-accent">{phaseLabel}</div>}
                      {!phaseLabel && t.description && <div className="mt-1 line-clamp-2 text-xs text-fg-muted">{t.description}</div>}
                      {t.evaluation && !isRunning && <div className="mt-1.5 line-clamp-2 text-[11px] text-fg-muted">💬 {t.evaluation.comment}</div>}
                      {t.status === "retry" && !isRunning && t.notes?.at(-1)?.text.startsWith("⚠️") && <div className="mt-1.5 line-clamp-2 text-[11px] text-rose-400">{t.notes.at(-1)!.text}</div>}
                      {t.depends_on?.length > 0 && (
                        <div className="mt-1.5 flex flex-wrap gap-1">
                          {t.depends_on.map((id) => {
                            const d = taskById.get(id);
                            return d ? (
                              <span key={id} title={d.title} className={cx("rounded px-1 text-[10px]", d.status === "done" ? "bg-emerald-500/15 text-emerald-400" : "bg-surface-3 text-fg-muted")}>
                                ⛓ {d.title.length > 22 ? d.title.slice(0, 22) + "…" : d.title}
                              </span>
                            ) : null;
                          })}
                        </div>
                      )}
                      <div className="mt-2 flex items-center gap-1.5">
                        {who && <Avatar emoji={who.emoji} color={who.color} size={20} />}
                        {t.evaluation && <EvalBadge e={t.evaluation} />}
                        {t.needs_human && !isRunning && (
                          <span title={tr("Les relances automatiques n'ont pas suffi : relis le retour du contrôle, ajuste la consigne si besoin, puis relance.")}>
                            <Badge color="#f59e0b">{tr("🧑 vérification humaine")}</Badge>
                          </span>
                        )}
                        {t.complexity > 0 && <Badge>{tr("{n} pts", { n: t.complexity })}</Badge>}
                        {t.priority !== "normal" && <Badge color={PRIORITY[t.priority].color}>{tr(PRIORITY[t.priority].label)}</Badge>}
                        {t.notes?.length > 0 && <Badge>{t.notes.length} 💬</Badge>}
                        <span className="ml-auto text-[10px] text-fg-subtle">#{t.id.slice(0, 5)}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
      {edit && (
        <TaskEditor
          key={edit.id ?? "new"}
          initial={edit}
          live={tasks.find((t) => t.id === edit.id)}
          projectTasks={tasks}
          sprints={sprints}
          agents={agents}
          byId={byId}
          running={!!edit.id && running.has(edit.id)}
          onLaunch={(t) => launch(t)}
          onClose={() => setEdit(null)}
          onSaved={reload}
        />
      )}
      {planOpen && (
        <PlanModal
          project={project}
          onChat={() => (setPlanOpen(false), onPlanChat())}
          onClose={() => setPlanOpen(false)}
          onStarted={() => {
            setPlanOpen(false);
            onRunsChanged();
          }}
        />
      )}
      {sprintEdit && <SprintEditor initial={sprintEdit} onClose={() => setSprintEdit(null)} onSaved={() => (sprintData.reload(), reload())} />}
      {focus && planTrace && <CallFocus trace={planTrace} callId={focus} agents={byId} onClose={() => setFocus(null)} onFocus={setFocus} />}
    </div>
  );
}

function TaskEditor({
  initial,
  live,
  projectTasks,
  sprints,
  agents,
  byId,
  running,
  onLaunch,
  onClose,
  onSaved,
}: {
  initial: Partial<Task>;
  live?: Task;
  projectTasks: Task[];
  sprints: Sprint[];
  agents: Agent[];
  byId: Map<string, Agent>;
  running: boolean;
  onLaunch: (t: Task) => void;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t: tr, lang } = useT();
  const [t, setT] = useState(initial);
  const [focus, setFocus] = useState<string | null>(null);
  const set = <K extends keyof Task>(k: K, v: Task[K]) => setT((x) => ({ ...x, [k]: v }));
  // Status, notes, result and evaluation are updated by the agents: always read them fresh.
  const cur = live ?? (t as Task);
  const liveTrace = useRunTrace(t.id ? `task:${t.id}` : null, running);
  const trace: Trace | null = liveTrace ?? (cur.trace as Trace | null) ?? null;
  const roots = trace ? trace.order.map((id) => trace.calls[id]).filter((c) => c && !c.parentCallId) : [];
  const save = async () => {
    // Agent-maintained fields are never overwritten from the dialog.
    const editable = {
      id: t.id,
      title: t.title,
      description: t.description,
      priority: t.priority,
      assignee_id: t.assignee_id,
      depends_on: t.depends_on ?? [],
      complexity: t.complexity ?? 0,
      sprint_id: t.sprint_id ?? "",
    };
    await crud.save("tasks", t.id ? editable : t);
    onSaved();
  };

  return (
    <>
      <Modal
        open
        onClose={onClose}
        title={t.id ? tr("Tâche #{id}", { id: t.id.slice(0, 5) }) : tr("Nouvelle tâche")}
        footer={
          <>
            {t.id && (
              <Button
                variant="danger"
                onClick={async () => {
                  await crud.remove("tasks", t.id!);
                  onSaved();
                  onClose();
                }}
              >
                <Trash2 size={14} />
              </Button>
            )}
            <div className="flex-1" />
            {t.id && !running && cur.status !== "done" && (
              <Button
                variant="soft"
                disabled={!t.assignee_id}
                onClick={async () => {
                  await save();
                  onLaunch(cur);
                }}
              >
                {cur.status === "retry" || cur.evaluation?.verdict === "a_corriger" ? <RotateCcw size={13} /> : <Play size={13} />} {cur.status === "retry" || cur.evaluation?.verdict === "a_corriger" ? tr("Relancer") : tr("Lancer")}
              </Button>
            )}
            <Button variant="ghost" onClick={onClose}>
              {tr("Fermer")}
            </Button>
            <Button
              variant="primary"
              disabled={!t.title?.trim()}
              onClick={async () => {
                await save();
                onClose();
              }}
            >
              {tr("Enregistrer")}
            </Button>
          </>
        }
      >
        <div className="flex max-h-[65vh] flex-col gap-3 overflow-y-auto pr-1">
          <Field label={tr("Titre")}>
            <Input value={t.title} onChange={(e) => set("title", e.target.value)} />
          </Field>
          <Field label={tr("Description / consigne")}>
            <Textarea rows={4} value={t.description} onChange={(e) => set("description", e.target.value)} />
          </Field>
          <div className="grid grid-cols-3 gap-2">
            <Field label={tr("Statut")}>
              {t.id ? (
                <div className="flex h-9 items-center gap-1.5 text-sm">
                  <span className="h-2 w-2 rounded-full" style={{ background: COLUMNS.find((c) => c.id === cur.status)?.color }} />
                  {tr(COLUMNS.find((c) => c.id === cur.status)?.label ?? "")}
                  {running && <Loader2 size={12} className="animate-spin text-accent" />}
                </div>
              ) : (
                <Select value={t.status} onChange={(e) => set("status", e.target.value as Task["status"])}>
                  {COLUMNS.map((c) => (
                    <option key={c.id} value={c.id}>
                      {tr(c.label)}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label={tr("Priorité")}>
              <Select value={t.priority} onChange={(e) => set("priority", e.target.value as Task["priority"])}>
                <option value="high">{tr("Haute")}</option>
                <option value="normal">{tr("Normale")}</option>
                <option value="low">{tr("Basse")}</option>
              </Select>
            </Field>
            <Field label={tr("Assignée à")}>
              <Select value={t.assignee_id} onChange={(e) => set("assignee_id", e.target.value)}>
                <option value="">—</option>
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.emoji} {a.name}
                  </option>
                ))}
              </Select>
            </Field>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <Field label={tr("Complexité (points)")}>
              <Select value={t.complexity ?? 0} onChange={(e) => set("complexity", Number(e.target.value))}>
                {POINTS.map((p) => (
                  <option key={p} value={p}>
                    {p ? (p > 1 ? tr("{n} pts", { n: p }) : tr("{n} pt", { n: p })) : tr("Non estimée")}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={tr("Sprint")}>
              <Select value={t.sprint_id ?? ""} onChange={(e) => set("sprint_id", e.target.value)}>
                <option value="">{tr("Backlog")}</option>
                {sprints
                  .filter((sp) => sp.status !== "done" || sp.id === t.sprint_id)
                  .map((sp) => (
                    <option key={sp.id} value={sp.id}>
                      {sp.name}
                      {sp.status === "active" ? ` (${tr("actif")})` : sp.status === "done" ? ` (${tr("clôturé")})` : ""}
                    </option>
                  ))}
              </Select>
            </Field>
          </div>
          <Field label={tr("Dépend de")} hint={tr("La tâche reste bloquée tant que celles-ci ne sont pas terminées ; leur compte rendu est transmis à l'agent au lancement.")}>
            <DependencyPick task={t} tasks={projectTasks} value={t.depends_on ?? []} onChange={(v) => set("depends_on", v)} />
          </Field>

          {cur.evaluation && (
            <div className={cx("rounded-lg border p-3", cur.evaluation.verdict === "valide" ? "border-emerald-500/30 bg-emerald-500/5" : "border-amber-500/30 bg-amber-500/5")}>
              <div className="mb-1 flex items-center gap-2 text-sm font-medium">
                {cur.evaluation.verdict === "valide" ? tr("✅ Validée") : tr("↩️ À corriger")}
                <span className="text-amber-400">{"★".repeat(cur.evaluation.score)}{"☆".repeat(5 - cur.evaluation.score)}</span>
                <span className="ml-auto text-xs font-normal text-fg-subtle">{tr("par {name}", { name: cur.evaluation.by })}</span>
              </div>
              <div className="whitespace-pre-wrap text-xs text-fg-muted">{cur.evaluation.comment}</div>
            </div>
          )}

          {(roots.length > 0 || running) && (
            <Field label={tr("Déroulé")}>
              <div className="flex flex-wrap gap-2">
                {roots.map((c) => {
                  const a = byId.get(c.agentId);
                  const cl = !["done", "error"].includes(c.status);
                  return (
                    <button key={c.callId} onClick={() => setFocus(c.callId)} className="flex items-center gap-2 rounded-lg border border-line bg-surface-1 px-2.5 py-1.5 text-xs hover:bg-surface-2">
                      <Eye size={12} />
                      {a?.emoji} {a?.name} · {c === roots[0] ? tr("réalisation") : tr("contrôle")}
                      {cl && <Loader2 size={11} className="animate-spin text-accent" />}
                    </button>
                  );
                })}
                {running && !roots.length && <span className="text-xs text-fg-subtle">{tr("démarrage…")}</span>}
              </div>
              {trace && <ParallelBar trace={trace} agents={byId} />}
            </Field>
          )}

          {cur.result && (
            <details className="rounded-lg border border-line bg-surface-1 p-3">
              <summary className="cursor-pointer text-sm font-medium">{tr("Résultat de l'agent")}</summary>
              <Markdown className="mt-2">{cur.result}</Markdown>
            </details>
          )}

          {!!cur.notes?.length && (
            <Field label={tr("Suivi")}>
              <div className="flex flex-col gap-1.5">
                {[...cur.notes].reverse().map((n, i) => (
                  <div key={i} className="rounded-lg bg-surface-2 px-2.5 py-1.5 text-xs">
                    <span className="font-medium">{n.by}</span> <span className="text-fg-subtle">· {new Date(n.at).toLocaleString(lang === "en" ? "en-GB" : "fr-FR")}</span>
                    <div className="mt-0.5 line-clamp-6 whitespace-pre-wrap text-fg-muted">{n.text}</div>
                  </div>
                ))}
              </div>
            </Field>
          )}
        </div>
      </Modal>
      {focus && trace && <CallFocus trace={trace} callId={focus} agents={byId} onClose={() => setFocus(null)} onFocus={setFocus} />}
    </>
  );
}

/** Backlog / sprint selector with progress and sprint actions. */
function SprintBar({
  sprints,
  tasks,
  filter,
  onFilter,
  onNew,
  onEdit,
  onAction,
}: {
  sprints: Sprint[];
  tasks: Task[];
  filter: string;
  onFilter: (f: string) => void;
  onNew: () => void;
  onEdit: (s: Sprint) => void;
  onAction: (id: string, action: "start" | "close") => void;
}) {
  const { t } = useT();
  const pts = (ts: Task[]) => ts.reduce((n, x) => n + (x.complexity || 0), 0);
  const backlog = tasks.filter((x) => !x.sprint_id || !sprints.some((y) => y.id === x.sprint_id));
  const current = sprints.find((x) => x.id === filter);
  const mine = current ? tasks.filter((x) => x.sprint_id === current.id) : [];
  const done = pts(mine.filter((x) => x.status === "done"));
  const total = pts(mine);
  const chip = (id: string, label: React.ReactNode) => (
    <button key={id} onClick={() => onFilter(id)} className={cx("flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs", filter === id ? "bg-accent/20 text-fg" : "text-fg-muted hover:bg-surface-2")}>
      {label}
    </button>
  );
  return (
    <div className="px-6 pt-3">
      <div className="flex flex-wrap items-center gap-1">
        {chip("all", t("Tout ({n})", { n: tasks.length }))}
        {chip("backlog", t("Backlog ({n})", { n: backlog.length }))}
        {sprints.map((sp) =>
          chip(
            sp.id,
            <>
              {sp.status === "active" && <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />}
              <span className={cx(sp.status === "done" && "line-through opacity-60")}>{sp.name}</span>
              <span className="text-fg-subtle">({tasks.filter((x) => x.sprint_id === sp.id).length})</span>
            </>,
          ),
        )}
        <button onClick={onNew} className="flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-fg-subtle hover:bg-surface-2 hover:text-fg">
          <Plus size={12} /> {t("Sprint")}
        </button>
      </div>
      {current && (
        <div className="mt-2 flex flex-wrap items-center gap-3 rounded-xl border border-line bg-surface-1 px-3 py-2">
          <CalendarRange size={15} className="text-fg-muted" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-sm font-medium">
              {current.name}
              <Badge color={current.status === "active" ? "#10b981" : current.status === "done" ? "#64748b" : "#8b5cf6"}>
                {current.status === "active" ? t("actif") : current.status === "done" ? t("clôturé") : t("planifié")}
              </Badge>
              {(current.start_date || current.end_date) && (
                <span className="text-xs font-normal text-fg-subtle">
                  {current.start_date || "?"} → {current.end_date || "?"}
                </span>
              )}
            </div>
            {current.goal && <div className="truncate text-xs text-fg-muted">🎯 {current.goal}</div>}
          </div>
          <div className="w-40">
            <div className="mb-1 flex justify-between text-[11px] text-fg-muted">
              <span>{t("avancement")}</span>
              <span className="tabular-nums">
                {t("{done}/{total} pts", { done, total })}
              </span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
              <div className="h-full bg-emerald-500" style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
            </div>
          </div>
          {current.status === "planned" && (
            <Button size="sm" variant="primary" onClick={() => onAction(current.id, "start")}>
              {t("Démarrer")}
            </Button>
          )}
          {current.status === "active" && (
            <Button
              size="sm"
              variant="soft"
              onClick={() => confirm(t("Clôturer le sprint ? Les tâches non terminées passent au sprint suivant (ou au backlog).")) && onAction(current.id, "close")}
            >
              {t("Clôturer")}
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => onEdit(current)} title={t("Modifier le sprint")}>
            <Pencil size={13} />
          </Button>
        </div>
      )}
    </div>
  );
}

function SprintEditor({ initial, onClose, onSaved }: { initial: Partial<Sprint>; onClose: () => void; onSaved: () => void }) {
  const { t } = useT();
  const [sp, setSp] = useState(initial);
  return (
    <Modal
      open
      onClose={onClose}
      title={sp.id ? t("Sprint : {name}", { name: sp.name ?? "" }) : t("Nouveau sprint")}
      footer={
        <>
          {sp.id && (
            <Button
              variant="danger"
              onClick={async () => {
                if (!confirm(t("Supprimer « {name} » ? Ses tâches repassent au backlog.", { name: sp.name ?? "" }))) return;
                await crud.remove("sprints", sp.id!);
                onSaved();
                onClose();
              }}
            >
              <Trash2 size={14} />
            </Button>
          )}
          <div className="flex-1" />
          <Button variant="ghost" onClick={onClose}>
            {t("Annuler")}
          </Button>
          <Button
            variant="primary"
            disabled={!sp.name?.trim()}
            onClick={async () => {
              await crud.save("sprints", sp);
              onSaved();
              onClose();
            }}
          >
            {t("Enregistrer")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Field label={t("Nom")}>
          <Input value={sp.name} onChange={(e) => setSp({ ...sp, name: e.target.value })} />
        </Field>
        <Field label={t("Objectif du sprint")}>
          <Textarea rows={2} value={sp.goal} onChange={(e) => setSp({ ...sp, goal: e.target.value })} />
        </Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label={t("Début")}>
            <Input type="date" value={sp.start_date} onChange={(e) => setSp({ ...sp, start_date: e.target.value })} />
          </Field>
          <Field label={t("Fin")}>
            <Input type="date" value={sp.end_date} onChange={(e) => setSp({ ...sp, end_date: e.target.value })} />
          </Field>
        </div>
      </div>
    </Modal>
  );
}

function PlanModal({ project, onChat, onClose, onStarted }: { project: Project; onChat: () => void; onClose: () => void; onStarted: () => void }) {
  const { t } = useT();
  const [direct, setDirect] = useState(false);
  const [brief, setBrief] = useState("");
  const [sprints, setSprints] = useState(true);
  const rigor = rigorOf(project);
  const [granularity, setGranularity] = useState<"macro" | "standard" | "fine">(defaultGranularity(rigor));
  const [error, setError] = useState<string>();
  const entries = specFromTeam(project.team).entry_ids.length;
  return (
    <Modal
      open
      onClose={onClose}
      title={t("Planifier le projet")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("Annuler")}
          </Button>
          {direct && (
            <Button
              variant="primary"
              onClick={async () => {
                try {
                  await api("/api/projects/plan", { method: "POST", json: { projectId: project.id, brief, sprints, granularity } });
                  onStarted();
                } catch (e) {
                  setError(e instanceof Error ? e.message : String(e));
                }
              }}
            >
              <ListTree size={14} /> {t("Planifier directement")}
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <ErrorNote>{error}</ErrorNote>
        <button onClick={onChat} className="flex items-start gap-3 rounded-xl border border-accent/40 bg-accent/5 p-3 text-left hover:border-accent">
          <span className="text-xl">💬</span>
          <span>
            <span className="block text-sm font-medium">{t("Discuter d'abord avec l'équipe (recommandé)")}</span>
            <span className="block text-xs text-fg-muted">
              {t("Présente le projet en quelques phrases : les premiers contacts te posent leurs questions, puis créent les tâches quand tu valides.")}
            </span>
          </span>
        </button>
        <button onClick={() => setDirect(!direct)} className="text-left text-xs text-fg-muted hover:text-fg">
          {direct ? "▾" : "▸"} {t("Ou planifier directement à partir d'une consigne")}
        </button>
        {direct && (
        <>
        <p className="text-sm text-fg-muted">
          {entries > 1
            ? t(
                "Le premier contact reprend le contexte (description, journal des décisions, fichiers, tâches existantes), se concerte avec les autres premiers contacts puis découpe le travail en tâches avec responsable, complexité, priorité et dépendances.",
              )
            : t(
                "Le premier contact reprend le contexte (description, journal des décisions, fichiers, tâches existantes) puis découpe le travail en tâches avec responsable, complexité, priorité et dépendances.",
              )}
        </p>
        <Field label={t("Consigne (optionnelle)")}>
          <Textarea rows={3} value={brief} onChange={(e) => setBrief(e.target.value)} placeholder={t("ex : priorité au MVP, pas d'interface graphique pour l'instant")} />
        </Field>
        {rigor === "prototype" ? (
          <p className="text-xs text-fg-muted">{t("Projet en mode Prototype : quelques tâches orientées livrables, sans découpage plus fin.")}</p>
        ) : (
          <Field
            label={t("Granularité des tâches")}
            hint={t("Le premier contact définit d'abord les lots fonctionnels, puis chaque lot est découpé à cette taille. Plus c'est fin, plus il y a de tâches (et de tokens).")}
          >
            <Select value={granularity} onChange={(e) => setGranularity(e.target.value as typeof granularity)}>
              <option value="macro">{t("Large : un lot de 1 à 3 jours par tâche")}</option>
              <option value="standard">{t("Standard : ½ à 1 journée par tâche")}</option>
              <option value="fine">{t("Fine : tâches de 1 à 3 heures")}</option>
            </Select>
          </Field>
        )}
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={sprints} onChange={(e) => setSprints(e.target.checked)} className="accent-[var(--accent)]" />
          {t("Organiser les tâches en sprints")}
        </label>
        <p className="text-xs text-fg-subtle">{t("Compte quelques minutes en local. Les tâches apparaissent dans le tableau à la fin ; tu peux suivre la réflexion en direct.")}</p>
        </>
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- stats

type Stats = {
  usage: { calls: number; prompt_tokens: number; completion_tokens: number; compute_ms: number; errors: number };
  byAgent: { agent_id: string; name: string; emoji: string; color: string; calls: number; tokens: number; compute_ms: number }[];
  tasks: {
    total: number;
    byStatus: Record<Task["status"], number>;
    points: number;
    pointsDone: number;
    avgScore: number | null;
    corrections: number;
    firstTry: number;
    estimated: number;
  };
  sprints: { id: string; name: string; status: Sprint["status"]; planned: number; done: number; tasks: number }[];
  conversations: number;
};

const fmtMs = (ms: number) => (ms >= 3600000 ? `${(ms / 3600000).toFixed(1)} h` : ms >= 60000 ? `${Math.round(ms / 60000)} min` : `${Math.round(ms / 1000)} s`);
const fmtN = (n: number) => Math.round(n || 0).toLocaleString("fr-FR");

function ProjectStats({ projectId, busy }: { projectId: string; busy: boolean }) {
  const { t } = useT();
  const st = useData<Stats>(`/api/projects/stats?id=${projectId}`);
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(st.reload, 5000);
    return () => clearInterval(timer);
  }, [busy, st.reload]);
  const s = st.data;
  if (!s) return <div className="p-6 text-sm text-fg-muted">{st.error ?? t("Chargement…")}</div>;
  const maxAgent = Math.max(1, ...s.byAgent.map((a) => a.compute_ms));
  const maxSprint = Math.max(1, ...s.sprints.map((x) => x.planned));
  const tiles: [string, string, string?][] = [
    [t("Temps de calcul"), fmtMs(s.usage.compute_ms), t("{n} appels au modèle", { n: fmtN(s.usage.calls) })],
    [
      t("Tokens"),
      fmtN(s.usage.prompt_tokens + s.usage.completion_tokens),
      t("{in} en entrée · {out} en sortie", { in: fmtN(s.usage.prompt_tokens), out: fmtN(s.usage.completion_tokens) }),
    ],
    [
      t("Avancement"),
      t("{done}/{total} tâches", { done: s.tasks.byStatus.done, total: s.tasks.total }),
      s.tasks.points ? t("{done}/{total} points", { done: s.tasks.pointsDone, total: s.tasks.points }) : t("complexité non estimée"),
    ],
    [
      t("Qualité"),
      s.tasks.avgScore !== null ? `${s.tasks.avgScore.toFixed(1)}/5` : "—",
      t("{first} validée(s) du premier coup · {fixes} correction(s)", { first: s.tasks.firstTry, fixes: s.tasks.corrections }),
    ],
  ];
  return (
    <div className="flex flex-col gap-4 p-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {tiles.map(([label, value, sub]) => (
          <Card key={label} className="p-4">
            <div className="text-xs text-fg-muted">{label}</div>
            <div className="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
            {sub && <div className="mt-0.5 text-[11px] text-fg-subtle">{sub}</div>}
          </Card>
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <div className="border-b border-line px-4 py-2.5 text-sm font-semibold">{t("Temps de calcul par agent")}</div>
          <div className="flex flex-col gap-2.5 p-4">
            {s.byAgent.map((a) => (
              <div key={a.agent_id} className="text-xs" title={t("{name} : {time} · {calls} appels · {tokens} tokens", { name: a.name, time: fmtMs(a.compute_ms), calls: fmtN(a.calls), tokens: fmtN(a.tokens) })}>
                <div className="mb-1 flex justify-between">
                  <span>
                    {a.emoji} {a.name ?? t("agent supprimé")}
                  </span>
                  <span className="tabular-nums text-fg-muted">
                    {fmtMs(a.compute_ms)} · {t("{n} tokens", { n: fmtN(a.tokens) })}
                  </span>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-surface-3">
                  <div className="h-full rounded-full bg-accent" style={{ width: `${(a.compute_ms / maxAgent) * 100}%` }} />
                </div>
              </div>
            ))}
            {!s.byAgent.length && <div className="text-sm text-fg-subtle">{t("Aucune activité enregistrée pour ce projet.")}</div>}
          </div>
        </Card>
        <Card>
          <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
            <span className="text-sm font-semibold">{t("Vélocité par sprint")}</span>
            <span className="flex items-center gap-3 text-[11px] text-fg-muted">
              <span className="flex items-center gap-1">
                <span className="h-2 w-2 rounded-sm bg-surface-3 ring-1 ring-line-strong" /> {t("planifié")}
              </span>
              <span className="flex items-center gap-1">
                <span className="h-2 w-2 rounded-sm bg-accent" /> {t("terminé")}
              </span>
            </span>
          </div>
          <div className="flex flex-col gap-2.5 p-4">
            {s.sprints.map((x) => (
              <div key={x.id} className="text-xs" title={t("{name} : {done}/{planned} points terminés ({n} tâches)", { name: x.name, done: x.done, planned: x.planned, n: x.tasks })}>
                <div className="mb-1 flex justify-between">
                  <span>
                    {x.name} <span className="text-fg-subtle">· {x.status === "active" ? t("actif") : x.status === "done" ? t("clôturé") : t("planifié")}</span>
                  </span>
                  <span className="tabular-nums text-fg-muted">
                    {t("{done}/{total} pts", { done: x.done, total: x.planned })}
                  </span>
                </div>
                <div className="relative h-2 overflow-hidden rounded-full bg-surface-3" style={{ width: `${Math.max(8, (x.planned / maxSprint) * 100)}%` }}>
                  <div className="h-full rounded-full bg-accent" style={{ width: `${x.planned ? (x.done / x.planned) * 100 : 0}%` }} />
                </div>
              </div>
            ))}
            {!s.sprints.length && <div className="text-sm text-fg-subtle">{t("Aucun sprint. Crée-en depuis le tableau, ou laisse « Planifier » les proposer.")}</div>}
          </div>
        </Card>
      </div>
      <Card className="overflow-x-auto">
        <div className="border-b border-line px-4 py-2.5 text-sm font-semibold">{t("Tâches")}</div>
        <table className="w-full text-xs">
          <tbody>
            {COLUMNS.map((c) => (
              <tr key={c.id} className="border-b border-line last:border-0">
                <td className="px-4 py-2">
                  <span className="mr-2 inline-block h-2 w-2 rounded-full" style={{ background: c.color }} />
                  {t(c.label)}
                </td>
                <td className="px-4 py-2 text-right tabular-nums">{s.tasks.byStatus[c.id]}</td>
              </tr>
            ))}
            <tr>
              <td className="px-4 py-2 text-fg-muted">{t("Estimées (complexité renseignée)")}</td>
              <td className="px-4 py-2 text-right tabular-nums text-fg-muted">
                {s.tasks.estimated}/{s.tasks.total}
              </td>
            </tr>
            <tr>
              <td className="px-4 py-2 text-fg-muted">{t("Conversations du projet")}</td>
              <td className="px-4 py-2 text-right tabular-nums text-fg-muted">{s.conversations}</td>
            </tr>
          </tbody>
        </table>
      </Card>
    </div>
  );
}

/** Pick dependencies among the project's tasks, excluding the task itself and anything that depends on it. */
function DependencyPick({ task, tasks, value, onChange }: { task: Partial<Task>; tasks: Task[]; value: string[]; onChange: (v: string[]) => void }) {
  const { t } = useT();
  const dependents = new Set<string>();
  if (task.id) {
    const stack = [task.id];
    while (stack.length) {
      const id = stack.pop()!;
      for (const x of tasks)
        if (x.depends_on?.includes(id) && !dependents.has(x.id)) {
          dependents.add(x.id);
          stack.push(x.id);
        }
    }
  }
  const options = tasks.filter((x) => x.id !== task.id && !dependents.has(x.id));
  if (!options.length) return <div className="text-xs text-fg-subtle">{t("Aucune autre tâche disponible.")}</div>;
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map((o) => {
        const on = value.includes(o.id);
        const col = COLUMNS.find((c) => c.id === o.status)!;
        return (
          <button
            type="button"
            key={o.id}
            onClick={() => onChange(on ? value.filter((v) => v !== o.id) : [...value, o.id])}
            className={cx("inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs", on ? "border-accent bg-accent/15 text-fg" : "border-line bg-surface-1 text-fg-muted hover:border-line-strong")}
          >
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: col.color }} />
            {o.title}
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- files

function Files({ projectId, ws, reload, selected, onSelect }: { projectId: string; ws?: Workspace; reload: () => void; selected: string | null; onSelect: (p: string | null) => void }) {
  const { t } = useT();
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const content = useData<{ path: string; absolute: string; content: string }>(selected ? `/api/workspace?projectId=${projectId}&file=${encodeURIComponent(selected)}` : null);
  const { copied, copy } = useCopy();
  const rows = useMemo(() => (ws?.entries ?? []).filter((e) => ![...collapsed].some((c) => e.path.startsWith(c + "/"))), [ws, collapsed]);
  const file = content.data?.path === selected ? content.data : undefined;

  return (
    <div className="grid h-full min-h-0 grid-cols-1 gap-3 p-6 md:grid-cols-[320px_1fr]">
      <div className="flex min-h-0 flex-col rounded-xl border border-line bg-surface-1">
        <div className="flex items-center justify-between border-b border-line px-3 py-2">
          <span className="text-xs font-medium text-fg-muted">{t("Arborescence")}</span>
          <Button size="sm" variant="ghost" onClick={reload} title={t("Rafraîchir")}>
            <RefreshCw size={13} />
          </Button>
        </div>
        <div className="flex-1 overflow-y-auto p-1.5">
          {rows.map((e) => {
            const depth = e.path.split("/").length - 1;
            const name = e.path.split("/").at(-1);
            const isCollapsed = collapsed.has(e.path);
            return (
              <button
                key={e.path}
                onClick={() =>
                  e.dir
                    ? setCollapsed((s) => {
                        const n = new Set(s);
                        if (n.has(e.path)) n.delete(e.path);
                        else n.add(e.path);
                        return n;
                      })
                    : onSelect(e.path)
                }
                style={{ paddingLeft: 8 + depth * 14 }}
                className={cx("flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left font-mono text-xs", selected === e.path ? "bg-surface-3 text-fg" : "text-fg-muted hover:bg-surface-2")}
                title={e.path}
              >
                {e.dir ? (
                  <>
                    <ChevronRight size={12} className={cx("shrink-0 transition", !isCollapsed && "rotate-90")} />
                    <Folder size={12} className="shrink-0 text-amber-400/80" />
                  </>
                ) : (
                  <File size={12} className="ml-[18px] shrink-0" />
                )}
                <span className="truncate">{name}</span>
                {!e.dir && <span className="ml-auto shrink-0 text-[10px] text-fg-subtle">{formatBytes(e.size)}</span>}
              </button>
            );
          })}
          {!rows.length && <div className="p-3 text-xs text-fg-subtle">{t("Dossier vide. Les agents avec l'outil « Écrire des fichiers » écrivent ici.")}</div>}
        </div>
      </div>
      <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-line bg-surface-1">
        {selected ? (
          <>
            <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
              <code className="min-w-0 flex-1 truncate font-mono text-xs" title={file?.absolute}>
                {file?.absolute ?? selected}
              </code>
              {file && (
                <>
                  <Button size="sm" variant="ghost" onClick={() => copy(file.absolute)} title={t("Copier le chemin complet")}>
                    {copied === file.absolute ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} />}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => openIn(projectId, "finder", selected)} title={t("Afficher dans le Finder")}>
                    <Folder size={13} />
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => openIn(projectId, "vscode", selected)} title={t("Ouvrir dans VS Code")}>
                    <Code2 size={13} />
                  </Button>
                </>
              )}
            </div>
            <pre className="flex-1 overflow-auto p-3 font-mono text-xs leading-relaxed">{file?.content ?? (content.error ? t("Impossible de lire : {error}", { error: content.error }) : "…")}</pre>
          </>
        ) : (
          <div className="p-6 text-sm text-fg-subtle">{t("Sélectionne un fichier pour voir son contenu et son chemin complet.")}</div>
        )}
      </div>
    </div>
  );
}
