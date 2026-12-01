// "100 % local" mode: when on, Millikin itself only talks to machines of the local network (model
// providers, SearXNG, pages read by agents, MCP servers) and refuses everything else at call time.
// Plain Node (no Next): the CLI calls the same functions (`millikin local on|off|status`, `millikin doctor`).
//
// Classification of a target (URL or host):
//  1. the explicit allowlist (setting local_allowlist: host names, ".suffix", IPs or CIDR) always wins;
//  2. an IP literal is local when it is loopback (127/8, ::1, 0.0.0.0, ::), private (10/8, 172.16/12,
//     192.168/16, fc00::/7), CGNAT / Tailscale (100.64/10) or link-local (169.254/16, fe80::/10);
//     IPv4-mapped IPv6 is judged as IPv4, and the URL parser already turns decimal / hex / octal IPv4
//     notations (http://2130706433, http://0x7f.1) into the dotted form;
//  3. "localhost" and *.localhost are local without a lookup;
//  4. any other name is resolved for real (every address must be local):
//     - local-network names (single label, .local, .lan, .internal, .home.arpa) are allowed when they do;
//     - a public-looking name is refused even when it resolves to a private address, unless it is in
//       the allowlist. Anti-rebinding rule: we resolve, then check the addresses, but the HTTP client
//       resolves again when it connects; a name whose DNS a third party controls could answer a private
//       address to the check and a public one to the connection. Only names you vouch for pass.
// The window between the check and the connection cannot be closed from inside the application: a
// firewall on the machine is what makes the mode watertight (see docs/local-gpu-vm.md).
import dns from "node:dns/promises";
import net from "node:net";
import { getSettings, list, setSettings, type Agent, type McpServer, type Project, type Provider } from "./db";

export const LOCAL_ONLY_ENV = "MILLIKIN_LOCAL_ONLY";

export class LocalOnlyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalOnlyError";
  }
}

/** Forced on by MILLIKIN_LOCAL_ONLY=1 (then shown as locked and impossible to turn off from the app). */
export const localOnlyLocked = () => /^(1|true|on|yes)$/i.test(process.env[LOCAL_ONLY_ENV] ?? "");
export const isLocalOnly = () => localOnlyLocked() || getSettings().local_only === "on";

export function setLocalOnly(on: boolean) {
  if (!on && localOnlyLocked()) throw new LocalOnlyError(`Mode 100 % local verrouillé par ${LOCAL_ONLY_ENV}=1 : retire cette variable et redémarre Millikin pour le désactiver.`);
  setSettings({ local_only: on ? "on" : "off" });
}

// ---------------------------------------------------------------- addresses

const ipv4ToInt = (ip: string) => ip.split(".").reduce((n, x) => n * 256 + Number(x), 0);

/** The 8 groups of an IPv6 address (zone, "::" and an embedded IPv4 tail handled), or null. */
function ipv6Groups(ip: string): number[] | null {
  let head = ip.replace(/%.*$/, "");
  const tail: number[] = [];
  const v4 = head.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const n = ipv4ToInt(v4[1]);
    tail.push(Math.floor(n / 65536), n % 65536);
    head = head.slice(0, -v4[1].length);
    if (head.endsWith(":") && !head.endsWith("::")) head = head.slice(0, -1);
  }
  const halves = head.split("::");
  if (halves.length > 2) return null;
  const part = (s: string) => (s ? s.split(":").map((h) => parseInt(h, 16)) : []);
  const left = part(halves[0]);
  const right = halves.length === 2 ? part(halves[1]) : [];
  const fill = 8 - left.length - right.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
  const groups = [...left, ...Array(halves.length === 2 ? fill : 0).fill(0), ...right, ...tail];
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

const V4_LOCAL: [string, number, string][] = [
  ["127.0.0.0", 8, "boucle locale"],
  ["0.0.0.0", 32, "cette machine"],
  ["10.0.0.0", 8, "réseau privé"],
  ["172.16.0.0", 12, "réseau privé"],
  ["192.168.0.0", 16, "réseau privé"],
  ["100.64.0.0", 10, "CGNAT / Tailscale"],
  ["169.254.0.0", 16, "lien-local"],
];
const inV4 = (ip: string, base: string, bits: number) => bits === 0 || Math.floor(ipv4ToInt(ip) / 2 ** (32 - bits)) === Math.floor(ipv4ToInt(base) / 2 ** (32 - bits));

/** Kind of local address ("réseau privé"…), or null for a public one. */
export function localAddressKind(ip: string): string | null {
  const family = net.isIP(ip);
  if (family === 4) return V4_LOCAL.find(([base, bits]) => inV4(ip, base, bits))?.[2] ?? null;
  if (family !== 6) return null;
  const g = ipv6Groups(ip);
  if (!g) return null;
  if (g.every((x) => x === 0)) return "cette machine";
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return "boucle locale";
  // IPv4-mapped (::ffff:a.b.c.d) and the old IPv4-compatible form (::a.b.c.d): judged as IPv4.
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return localAddressKind(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  if ((g[0] & 0xffc0) === 0xfe80) return "lien-local";
  if ((g[0] & 0xfe00) === 0xfc00) return "réseau privé IPv6";
  return null;
}

// ---------------------------------------------------------------- allowlist

export type Allowlist = { hosts: Set<string>; suffixes: string[]; cidrs: { base: string; bits: number; family: number }[]; raw: string[] };

const cleanHost = (h: string) => h.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");

/** "gpu.lab, .corp.example, 10.8.0.0/16" (commas, spaces or new lines); pasted URLs keep their host. */
export function parseAllowlist(raw: string): Allowlist {
  const out: Allowlist = { hosts: new Set(), suffixes: [], cidrs: [], raw: [] };
  for (let entry of (raw ?? "").split(/[\s,;]+/).filter(Boolean)) {
    entry = entry.toLowerCase();
    if (/^[a-z]+:\/\//.test(entry)) {
      try {
        entry = new URL(entry).hostname;
      } catch {
        continue;
      }
    }
    entry = cleanHost(entry);
    const [base, bits] = entry.split("/");
    const family = net.isIP(base);
    const name = /^(\*?\.)?[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(entry);
    if (bits !== undefined) {
      const n = Number(bits);
      if (!family || !Number.isInteger(n) || n < 0 || n > (family === 4 ? 32 : 128)) continue;
      out.cidrs.push({ base, bits: n, family });
    } else if (name && /^\*?\./.test(entry)) out.suffixes.push(entry.replace(/^\*?\./, ""));
    else if (name || family) out.hosts.add(entry);
    else continue;
    out.raw.push(entry);
  }
  return out;
}

function inCidr(ip: string, c: Allowlist["cidrs"][number]) {
  const family = net.isIP(ip);
  if (family !== c.family) return false;
  if (family === 4) return inV4(ip, c.base, c.bits);
  const a = ipv6Groups(ip);
  const b = ipv6Groups(c.base);
  if (!a || !b) return false;
  for (let bit = 0; bit < c.bits; bit++) if (((a[bit >> 4] >> (15 - (bit & 15))) & 1) !== ((b[bit >> 4] >> (15 - (bit & 15))) & 1)) return false;
  return true;
}

const allowedHost = (host: string, a: Allowlist) => a.hosts.has(host) || a.suffixes.some((s) => host === s || host.endsWith(`.${s}`)) || (net.isIP(host) > 0 && a.cidrs.some((c) => inCidr(host, c)));
export const settingsAllowlist = () => parseAllowlist(getSettings().local_allowlist);

// ---------------------------------------------------------------- classification

export type Verdict = { local: boolean; host: string; reason: string; addresses?: string[] };
export type Lookup = (host: string) => Promise<string[]>;
const systemLookup: Lookup = async (host) => (await dns.lookup(host, { all: true, verbatim: true })).map((a) => a.address);

const LOCAL_SUFFIXES = ["local", "lan", "internal", "home.arpa"];
const PUBLIC_NAME = "nom de domaine public hors liste blanche (à y ajouter seulement s'il désigne une machine de ton réseau)";
const isLocalName = (host: string) => !host.includes(".") || LOCAL_SUFFIXES.some((s) => host.endsWith(`.${s}`));

/** Host of a URL (or of a bare "host:port"); null when it is not a network URL. */
export function targetHost(target: string): string | null {
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target : `http://${target}`);
  } catch {
    return null;
  }
  if (!/^(https?|wss?):$/.test(u.protocol) || !u.hostname) return null;
  return cleanHost(u.hostname);
}

/** Is this URL (or host) on the local network? See the rules at the top of this file. */
export async function classifyTarget(target: string, allow: Allowlist = settingsAllowlist(), lookup: Lookup = systemLookup): Promise<Verdict> {
  const host = targetHost(target);
  if (!host) return { local: false, host: target.slice(0, 80), reason: "adresse non reconnue (URL http(s) attendue)" };
  if (allowedHost(host, allow)) return { local: true, host, reason: "liste blanche" };
  if (net.isIP(host)) {
    const kind = localAddressKind(host);
    return kind ? { local: true, host, reason: kind } : { local: false, host, reason: "adresse publique" };
  }
  if (host === "localhost" || host.endsWith(".localhost")) return { local: true, host, reason: "boucle locale" };
  // A public name outside the allowlist is refused whatever it resolves to: no lookup, so not even the
  // DNS query leaves (unless allowlisted address ranges could match it).
  const localName = isLocalName(host);
  if (!localName && !allow.cidrs.length) return { local: false, host, reason: PUBLIC_NAME };
  let addresses: string[];
  try {
    addresses = await lookup(host);
  } catch {
    return { local: false, host, reason: "nom introuvable (résolution DNS impossible)" };
  }
  if (!addresses.length) return { local: false, host, reason: "nom introuvable (résolution DNS impossible)" };
  const shown = addresses.slice(0, 3).join(", ");
  const publicOne = addresses.find((ip) => !localAddressKind(ip) && !allow.cidrs.some((c) => inCidr(ip, c)));
  if (publicOne) return { local: false, host, addresses, reason: `résout vers une adresse publique (${publicOne})` };
  if (localName || addresses.every((ip) => allow.cidrs.some((c) => inCidr(ip, c)))) return { local: true, host, addresses, reason: `résout vers ${shown}` };
  return { local: false, host, addresses, reason: `${PUBLIC_NAME} (résout vers ${shown})` };
}

const refusal = (what: string, v: Verdict) => `Mode 100 % local : ${what} (${v.host}) n'est pas local — ${v.reason}.`;

/** Throws when the mode is on and the target is not local. No-op when the mode is off. */
export async function assertLocalTarget(url: string, purpose: string) {
  if (!isLocalOnly()) return;
  const v = await classifyTarget(url);
  if (!v.local) throw new LocalOnlyError(refusal(purpose, v));
}

/**
 * fetch() for targets the mode must check (pages read by agents, API calls, SearXNG). Mode off: plain
 * fetch. Mode on: every hop is checked, redirects included (followed by hand, at most 5).
 */
export async function guardedFetch(url: string, init: RequestInit, purpose: string): Promise<Response> {
  if (!isLocalOnly()) return fetch(url, init);
  let current = url;
  let req = { ...init };
  for (let hop = 0; hop <= 5; hop++) {
    await assertLocalTarget(current, purpose);
    const r = await fetch(current, { ...req, redirect: "manual" });
    const location = r.headers.get("location");
    if (r.status < 300 || r.status > 399 || !location || init.redirect === "manual") return r;
    current = new URL(location, current).href;
    if (r.status === 303 || ((r.status === 301 || r.status === 302) && req.method && req.method !== "GET" && req.method !== "HEAD")) req = { ...req, method: "GET", body: undefined };
  }
  throw new Error(`Trop de redirections depuis ${url}`);
}

// ---------------------------------------------------------------- providers

const CLI_TYPES = ["claude-code", "codex"];

/** Is a provider local? Subscription CLIs never are: they send the conversation to their vendor's cloud. */
export async function providerLocality(p: Provider, allow?: Allowlist): Promise<Verdict> {
  if (CLI_TYPES.includes(p.type)) return { local: false, host: `CLI ${p.base_url || p.type}`, reason: "une CLI à abonnement envoie les requêtes au cloud de son éditeur" };
  return classifyTarget(p.base_url, allow);
}

/** The engine's hook (gateway, proxy): refuses a non-local provider at call time when the mode is on. */
export async function assertLocalProvider(p: Provider) {
  if (!isLocalOnly()) return;
  const v = await providerLocality(p);
  if (!v.local) throw new LocalOnlyError(refusal(`le fournisseur ${p.name}`, v));
}

export const providerAllowed = async (p: Provider) => !isLocalOnly() || (await providerLocality(p)).local;

// ---------------------------------------------------------------- processes, internet, downloads

/** Proxy that accepts no connection: tools honouring the proxy variables fail fast instead of going out. */
export const DEAD_PROXY = "http://127.0.0.1:9";
const LOCAL_NO_PROXY = ["localhost", "127.0.0.1", "::1", ".localhost", ".local", ".lan", ".internal", ".home.arpa", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16"];

/**
 * Environment added to the processes agents start (shell commands, stdio MCP servers) when the mode is
 * on: proxies pointing nowhere, local network and allowlist exempted, the internal npm registry if one is
 * set. Programs that ignore these variables are not stopped: only a firewall does that.
 */
export function agentProcessEnv(): Record<string, string> {
  if (!isLocalOnly()) return {};
  const s = getSettings();
  const registry = s.local_package_registry.trim();
  const registryHost = registry ? targetHost(registry) : null;
  const allow = parseAllowlist(s.local_allowlist);
  const noProxy = [...new Set([...LOCAL_NO_PROXY, ...allow.hosts, ...allow.suffixes.map((x) => `.${x}`), ...allow.cidrs.map((c) => `${c.base}/${c.bits}`), ...(registryHost ? [registryHost] : [])])].join(",");
  const env: Record<string, string> = {};
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) env[k] = env[k.toLowerCase()] = DEAD_PROXY;
  env.NO_PROXY = env.no_proxy = noProxy;
  if (registry) env.npm_config_registry = registry;
  return env;
}

/** For modules that would reach the internet on their own (catalog sync…): allowed only when the mode is off. */
export function canReachInternet(purpose: string): { ok: true } | { ok: false; error: string } {
  return isLocalOnly() ? { ok: false, error: `Mode 100 % local : ${purpose} demande Internet et est désactivé.` } : { ok: true };
}

/**
 * Model downloads (ollama pull…) only ever start from an explicit action of the user. With the mode on
 * they stay allowed by default (setting up the machine needs them) and come with a warning; the setting
 * local_allow_model_downloads=off refuses them once the setup is done. Returns the warning ("" when off).
 */
export function modelDownloadNotice(what: string): string {
  if (!isLocalOnly()) return "";
  if (getSettings().local_allow_model_downloads === "off") throw new LocalOnlyError(`Mode 100 % local : les téléchargements de modèles depuis Internet sont désactivés (${what}) — Réglages → 100 % local.`);
  return `Mode 100 % local : ${what} est téléchargé depuis Internet à ta demande. Désactive les téléchargements de modèles une fois la mise en place terminée.`;
}

// ---------------------------------------------------------------- compliance report

export type ProviderCheck = Verdict & { id: string; slug: string; name: string; type: string; enabled: boolean };
export type ModelCheck = { ref: string; provider: string; local: boolean; reason: string };
export type LocalOnlyReport = {
  enabled: boolean;
  locked: boolean;
  /** Nothing configured points outside the local network. */
  ok: boolean;
  /** Non-compliant points (what the badge lists). */
  issues: string[];
  /** External accesses that stay possible even when compliant. */
  external: string[];
  allowlist: string[];
  packageRegistry: string;
  allowModelDownloads: boolean;
  providers: ProviderCheck[];
  defaults: (ModelCheck & { key: string })[];
  agents: (ModelCheck & { id: string; name: string; usesDefault: boolean; projects: { id: string; name: string }[] })[];
  mcp: { id: string; name: string; transport: string; enabled: boolean; local: boolean; host: string; reason: string }[];
  web: { searxng: Verdict; fallback: "bloqué" | "activé" | "désactivé" };
  shell: { env: Record<string, string> };
};

const DEFAULT_KEYS: [string, "chat" | "embedding"][] = [
  ["default_model", "chat"],
  ["embedding_model", "embedding"],
  ["escalation_model", "chat"],
];

/** State of the mode and of everything that could reach outside the local network. */
export async function localOnlyReport(): Promise<LocalOnlyReport> {
  const { resolveModel } = await import("./gateway");
  const s = getSettings();
  const enabled = isLocalOnly();
  const allow = parseAllowlist(s.local_allowlist);
  const providers: ProviderCheck[] = await Promise.all(
    list<Provider>("providers").map(async (p) => ({ id: p.id, slug: p.slug, name: p.name, type: p.type, enabled: p.enabled, ...(await providerLocality(p, allow)) })),
  );
  const modelCheck = (ref: string, kind: "chat" | "embedding"): ModelCheck => {
    try {
      const r = resolveModel(ref, kind);
      const p = providers.find((x) => x.id === r.provider.id)!;
      return { ref: r.ref, provider: p.name, local: p.local, reason: p.local ? p.reason : `${p.host} : ${p.reason}` };
    } catch (e) {
      return { ref, provider: "", local: true, reason: e instanceof Error ? e.message : String(e) };
    }
  };
  const defaults = DEFAULT_KEYS.filter(([key]) => s[key]).map(([key, kind]) => ({ key, ...modelCheck(s[key], kind) }));
  const projects = list<Project>("projects").filter((p) => !p.bench);
  const agents = list<Agent>("agents")
    .map((a) => ({ id: a.id, name: a.name, usesDefault: !a.model, ...modelCheck(a.model || s.default_model, "chat"), projects: projects.filter((p) => p.team?.agent_ids?.includes(a.id)).map((p) => ({ id: p.id, name: p.name })) }))
    .filter((a) => !a.local);
  const mcp = await Promise.all(
    list<McpServer>("mcp").map(async (m) => {
      const v = m.transport === "stdio" ? { local: true, host: m.command, reason: "processus local (stdio)" } : await classifyTarget(m.url, allow);
      return { id: m.id, name: m.name, transport: m.transport, enabled: m.enabled, local: v.local, host: v.host, reason: v.reason };
    }),
  );
  const searxng = await classifyTarget(s.searxng_url, allow);

  const issues: string[] = [];
  for (const p of providers) if (p.enabled && !p.local) issues.push(`Fournisseur ${p.name} (${p.host}) : ${p.reason}`);
  for (const d of defaults) if (!d.local) issues.push(`Réglage ${d.key} → ${d.ref} : fournisseur ${d.provider} non local`);
  for (const a of agents) issues.push(`Agent ${a.name} → ${a.ref}${a.usesDefault ? " (modèle par défaut)" : ""}${a.projects.length ? ` · projets : ${a.projects.map((p) => p.name).join(", ")}` : ""}`);
  for (const m of mcp) if (m.enabled && !m.local) issues.push(`Serveur MCP ${m.name} (${m.host}) : ${m.reason}`);
  if (!searxng.local) issues.push(`SearXNG (${searxng.host}) : ${searxng.reason}`);

  const external = !enabled
    ? ["Mode désactivé : tous les accès réseau configurés sont permis."]
    : [
        "Commandes shell des agents (run_command, run_checks) : un proxy invalide leur est imposé, mais un programme qui ignore les variables de proxy ou ouvre ses propres connexions peut encore sortir. Seul un pare-feu sur la machine l'empêche.",
        ...mcp.filter((m) => m.enabled && m.transport === "stdio").map((m) => `Serveur MCP stdio ${m.name} : processus local lancé avec le même proxy invalide, mêmes limites que les commandes shell.`),
        "Serveurs de modèles (vLLM, Ollama) : ils peuvent eux-mêmes accéder à Internet (téléchargement de poids, télémétrie) ; à couper sur leurs machines (HF_HUB_OFFLINE=1, pare-feu).",
        "Un fournisseur local qui relaie vers le cloud (LiteLLM, proxy…) ne peut pas être détecté par Millikin.",
        ...(s.local_allow_model_downloads !== "off" ? ["Téléchargements de modèles (ollama pull) : autorisés sur action explicite, avec un avertissement."] : []),
        ...(allow.raw.length ? [`Hôtes de la liste blanche (confiance explicite) : ${allow.raw.join(", ")}`] : []),
      ];
  return {
    enabled,
    locked: localOnlyLocked(),
    ok: !issues.length,
    issues,
    external,
    allowlist: allow.raw,
    packageRegistry: s.local_package_registry,
    allowModelDownloads: s.local_allow_model_downloads !== "off",
    providers,
    defaults,
    agents,
    mcp,
    web: { searxng, fallback: enabled ? "bloqué" : s.web_fallback === "off" ? "désactivé" : "activé" },
    shell: { env: enabled ? agentProcessEnv() : {} },
  };
}

/** One line for health checks and `millikin doctor`. */
export async function localOnlyDoctor(): Promise<{ ok: boolean; detail: string; report: LocalOnlyReport }> {
  const report = await localOnlyReport();
  const detail = !report.enabled ? "désactivé" : report.ok ? "actif · conforme" : `actif · ${report.issues.length} point(s) non conforme(s)`;
  return { ok: !report.enabled || report.ok, detail, report };
}
