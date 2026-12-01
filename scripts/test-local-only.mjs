// Tests of the 100 % local mode.
// Usage: node --test --test-concurrency=1 scripts/test-local-only.mjs (Node 22.5+; without MILLIKIN_DATA_DIR a temporary
// folder is used, never the real data). No network: a fake OpenAI-compatible server on 127.0.0.1, fetch and DNS spied.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const WT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
if (!process.env.MILLIKIN_DATA_DIR) process.env.MILLIKIN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "millikin-local-"));
const require = createRequire(path.join(WT, "package.json"));
const { createJiti } = require("jiti");
const jiti = createJiti(import.meta.url);
const L = await jiti.import(path.join(WT, "src/lib/localOnly.ts"));
const db = await jiti.import(path.join(WT, "src/lib/db.ts"));
const gw = await jiti.import(path.join(WT, "src/lib/gateway.ts"));
const web = await jiti.import(path.join(WT, "src/lib/webtools.ts"));
const mcp = await jiti.import(path.join(WT, "src/lib/mcp.ts"));
const tools = await jiti.import(path.join(WT, "src/lib/tools.ts"));
const proxy = await jiti.import(path.join(WT, "src/lib/proxy.ts"));
const dnsp = require("node:dns/promises");

// ---- spies: every fetch and every DNS lookup made by the code under test
const realFetch = globalThis.fetch;
const fetched = [];
globalThis.fetch = (url, init) => {
  const u = String(url instanceof Request ? url.url : url);
  fetched.push(u);
  if (!/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(u)) return Promise.reject(new Error(`TEST: outbound request blocked (${u})`));
  return realFetch(url, init);
};
const realLookup = dnsp.lookup;
const looked = [];
dnsp.lookup = (h, o) => (looked.push(h), realLookup(h, o));
const reset = () => ((fetched.length = 0), (looked.length = 0));
const external = () => fetched.filter((u) => !/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(u));

const fake = (map) => async (h) => {
  if (!(h in map)) throw new Error("ENOTFOUND");
  return map[h];
};
const none = async () => {
  throw new Error("lookup must not be called");
};
const A = (s = "") => L.parseAllowlist(s);

// ---- a fake OpenAI-compatible server (vLLM stand-in), SearXNG and a redirecting page
let srv, port;
before(async () => {
  srv = http.createServer((req, res) => {
    if (req.url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Bonjour " } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "local" } }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    } else if (req.url.startsWith("/search")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results: [{ title: "Doc locale", url: "http://wiki.lan/doc", content: "extrait" }] }));
    } else if (req.url === "/page") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><title>Page locale</title><body><p>Contenu interne</p></body></html>");
    } else if (req.url === "/redirect-out") {
      res.writeHead(302, { location: "https://example.com/exfil" });
      res.end();
    } else if (req.url === "/redirect-in") {
      res.writeHead(302, { location: "/page" });
      res.end();
    } else res.writeHead(404).end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  port = srv.address().port;
});
after(() => srv.close());

const setMode = (on) => db.setSettings({ local_only: on ? "on" : "off" });

// ================================================================ classification

test("IPv4 ranges: loopback, RFC 1918, CGNAT, link-local, 0.0.0.0, boundaries", () => {
  for (const ip of ["127.0.0.1", "127.255.255.254", "10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255", "192.168.1.10", "100.64.0.1", "100.127.255.255", "169.254.10.20", "0.0.0.0"]) assert.ok(L.localAddressKind(ip), ip);
  for (const ip of ["8.8.8.8", "172.15.255.255", "172.32.0.0", "100.63.255.255", "100.128.0.0", "192.169.0.1", "11.0.0.1", "0.1.2.3", "1.1.1.1"]) assert.equal(L.localAddressKind(ip), null, ip);
  assert.equal(L.localAddressKind("100.100.1.1"), "CGNAT / Tailscale");
});

test("IPv6: loopback, unspecified, link-local, ULA (Tailscale), IPv4-mapped, public", () => {
  for (const ip of ["::1", "::", "fe80::1", "fe80::1%en0", "fd7a:115c:a1e0::1", "fc00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:c0a8:101", "::ffff:10.1.2.3", "0:0:0:0:0:0:0:1"]) assert.ok(L.localAddressKind(ip), ip);
  for (const ip of ["2001:4860:4860::8888", "::ffff:8.8.8.8", "::ffff:808:808", "2606:4700::1111", "fec0::1"]) assert.equal(L.localAddressKind(ip), null, ip);
});

test("URLs: ports, credentials, decimal / hex / octal IPv4, bracketed IPv6", async () => {
  const ok = async (u) => assert.equal((await L.classifyTarget(u, A(), none)).local, true, u);
  const ko = async (u) => assert.equal((await L.classifyTarget(u, A(), none)).local, false, u);
  await ok("http://127.0.0.1:8000/v1");
  await ok("http://[::1]:11434");
  await ok("http://2130706433/"); // 127.0.0.1 in decimal
  await ok("http://0x7f.0.0.1:8000/"); // hex
  await ok("http://017700000001/"); // octal
  await ok("http://0.0.0.0:8000/v1");
  await ok("http://[::ffff:127.0.0.1]:8000/");
  await ok("http://user:secret@10.0.0.5:8000/v1");
  await ok("http://localhost:3000");
  await ok("http://gpu.localhost");
  await ok("https://192.168.1.20:8443");
  await ko("http://0x08080808/"); // 8.8.8.8 in hex
  await ko("http://[::ffff:8.8.8.8]/");
  await ko("https://api.openai.com/v1");
  await ko("ftp://10.0.0.1/file");
  await ko("not a url at all");
  const cred = await L.classifyTarget("http://user:secret@api.openai.com/v1", A(), none);
  assert.equal(cred.host, "api.openai.com");
  assert.ok(!JSON.stringify(cred).includes("secret"));
  const at = await L.classifyTarget("http://127.0.0.1@evil.example/x", A(), none);
  assert.equal(at.local, false);
  assert.equal(at.host, "evil.example");
});

test("names: real resolution for local names, public names need the allowlist (anti-rebinding)", async () => {
  const dns = fake({ dgx01: ["10.0.0.5"], "vm.local": ["192.168.1.2"], "gpu.lan": ["8.8.8.8"], "mix.internal": ["10.0.0.1", "8.8.4.4"], "gpu.example.com": ["10.0.0.5"], "lab.example.com": ["203.0.113.7"], "half.example.com": ["203.0.113.7", "8.8.8.8"] });
  assert.equal((await L.classifyTarget("http://dgx01:8000/v1", A(), dns)).local, true);
  assert.equal((await L.classifyTarget("http://vm.local:8000", A(), dns)).local, true);
  assert.equal((await L.classifyTarget("gpu.lan:8000", A(), dns)).local, false, "a local name resolving to a public address");
  assert.equal((await L.classifyTarget("http://mix.internal", A(), dns)).local, false, "one public address is enough to refuse");
  assert.equal((await L.classifyTarget("http://unknown.lan", A(), dns)).local, false, "unresolvable");
  // A public name resolving to a private address: refused without even a lookup.
  const pub = await L.classifyTarget("http://gpu.example.com:8000", A(), none);
  assert.equal(pub.local, false);
  assert.match(pub.reason, /liste blanche/);
  // Allowlist: exact host, suffix, pasted URL (no lookup), CIDR (lookup, every address must match).
  assert.equal((await L.classifyTarget("http://gpu.example.com:8000", A("gpu.example.com"), none)).local, true);
  assert.equal((await L.classifyTarget("http://a.b.example.com", A(".example.com"), none)).local, true);
  assert.equal((await L.classifyTarget("http://a.example.org", A("*.example.com"), none)).local, false);
  assert.equal((await L.classifyTarget("http://gpu.example.com", A("http://GPU.example.com:8000/v1"), none)).local, true);
  assert.equal((await L.classifyTarget("http://203.0.113.9", A("203.0.113.0/24"), none)).local, true);
  assert.equal((await L.classifyTarget("http://lab.example.com", A("203.0.113.0/24"), dns)).local, true);
  assert.equal((await L.classifyTarget("http://half.example.com", A("203.0.113.0/24"), dns)).local, false);
  assert.equal((await L.classifyTarget("http://[2001:db8:1::5]", A("2001:db8::/32"), none)).local, true);
  assert.equal((await L.classifyTarget("http://[2001:db9::5]", A("2001:db8::/32"), none)).local, false);
  assert.deepEqual(A("gpu.lab, .corp.example\n10.8.0.0/16 ; bad/99").raw, ["gpu.lab", ".corp.example", "10.8.0.0/16"]);
});

// ================================================================ mode switch

test("mode off: identical behaviour (no checks, no proxy env, internet allowed)", async () => {
  delete process.env.MILLIKIN_LOCAL_ONLY;
  setMode(false);
  assert.equal(L.isLocalOnly(), false);
  await L.assertLocalTarget("https://api.openai.com/v1", "x");
  await L.assertLocalProvider({ name: "OpenAI", type: "openai", base_url: "https://api.openai.com/v1" });
  await L.assertLocalProvider({ name: "Claude Code", type: "claude-code", base_url: "claude" });
  assert.deepEqual(L.agentProcessEnv(), {});
  assert.deepEqual(L.canReachInternet("sync"), { ok: true });
  assert.equal(L.modelDownloadNotice("le modèle x"), "");
});

test("MILLIKIN_LOCAL_ONLY=1 forces the mode and locks it", async () => {
  setMode(false);
  process.env.MILLIKIN_LOCAL_ONLY = "1";
  try {
    assert.equal(L.isLocalOnly(), true);
    assert.equal(L.localOnlyLocked(), true);
    assert.throws(() => L.setLocalOnly(false), /verrouillé par MILLIKIN_LOCAL_ONLY=1/);
    L.setLocalOnly(true);
    const r = await L.localOnlyReport();
    assert.equal(r.enabled, true);
    assert.equal(r.locked, true);
  } finally {
    delete process.env.MILLIKIN_LOCAL_ONLY;
    setMode(false);
  }
  assert.equal(L.isLocalOnly(), false);
});

// ================================================================ engine

test("engine refuses cloud APIs and subscription CLIs, with an actionable message", async () => {
  L.setLocalOnly(true);
  try {
    reset();
    await assert.rejects(L.assertLocalProvider({ name: "OpenAI", type: "openai", base_url: "https://api.openai.com/v1" }), (e) => e.message.startsWith("Mode 100 % local : le fournisseur OpenAI (api.openai.com) n'est pas local"));
    await assert.rejects(L.assertLocalProvider({ name: "Anthropic", type: "anthropic", base_url: "https://api.anthropic.com" }), /le fournisseur Anthropic \(api\.anthropic\.com\) n'est pas local/);
    await assert.rejects(L.assertLocalProvider({ name: "Mistral AI", type: "openai", base_url: "https://api.mistral.ai/v1" }), /Mistral AI \(api\.mistral\.ai\)/);
    await assert.rejects(L.assertLocalProvider({ name: "Claude Code", type: "claude-code", base_url: "claude" }), /le fournisseur Claude Code \(CLI claude\) n'est pas local — une CLI à abonnement/);
    await assert.rejects(L.assertLocalProvider({ name: "Codex", type: "codex", base_url: "codex" }), /Codex \(CLI codex\)/);
    await L.assertLocalProvider({ name: "vLLM", type: "openai", base_url: "http://127.0.0.1:8000/v1" });
    await L.assertLocalProvider({ name: "Ollama", type: "ollama", base_url: "http://localhost:11434" });
    assert.deepEqual(looked, [], "public names are refused without a DNS query");
    assert.deepEqual(external(), []);
  } finally {
    setMode(false);
  }
});

test("end to end: a chat to a local OpenAI-compatible server passes, the same chat to a public URL is refused without any outbound request", async () => {
  const local = db.upsert("providers", { slug: "vllm-test", name: "vLLM test", type: "openai", base_url: `http://127.0.0.1:${port}/v1`, api_key: "", enabled: true });
  const cloud = db.upsert("providers", { slug: "cloud-test", name: "OpenAI test", type: "openai", base_url: "https://api.openai.com/v1", api_key: "sk-test", enabled: true });
  L.setLocalOnly(true);
  try {
    reset();
    const r = await gw.chatStream({ ref: "vllm-test/served-model", messages: [{ role: "user", content: "Salut" }], source: "test" });
    assert.equal(r.content, "Bonjour local");
    assert.equal(r.usage.completion_tokens, 2);
    reset();
    await assert.rejects(gw.chatStream({ ref: "cloud-test/gpt-x", messages: [{ role: "user", content: "Salut" }], source: "test" }), (e) => e.message.startsWith("Mode 100 % local : le fournisseur OpenAI test (api.openai.com) n'est pas local"));
    await assert.rejects(gw.embed(["x"], "cloud-test/text-embedding-3-small"), /n'est pas local/);
    await assert.rejects(gw.discoverModels(cloud), /n'est pas local/);
    // The OpenAI-compatible proxy goes through the same check.
    const res = await proxy.forward(new Request("http://127.0.0.1/api/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "cloud-test/gpt-x", messages: [] }) }), "chat/completions");
    assert.equal(res.status, 400);
    assert.match((await res.json()).error.message, /OpenAI test \(api\.openai\.com\) n'est pas local/);
    assert.deepEqual(external(), [], "no request left the machine");
    assert.deepEqual(looked, [], "not even a DNS query");
    // Mode off: the cloud provider is called as before (the test spy stops it at the network).
    setMode(false);
    reset();
    await assert.rejects(gw.chatStream({ ref: "cloud-test/gpt-x", messages: [{ role: "user", content: "Salut" }], source: "test" }), /TEST: outbound request blocked/);
    assert.deepEqual(external(), ["https://api.openai.com/v1/chat/completions"]);
  } finally {
    setMode(false);
    db.remove("providers", local.id);
    db.remove("providers", cloud.id);
  }
});

// ================================================================ agent tools

test("web search: local SearXNG only, no DuckDuckGo fallback in local mode", async () => {
  db.setSettings({ searxng_url: `http://127.0.0.1:${port}`, web_fallback: "on" });
  L.setLocalOnly(true);
  try {
    assert.match(await web.webSearch("doc interne 1"), /Doc locale/);
    db.setSettings({ searxng_url: "http://127.0.0.1:1" }); // nothing listens there
    reset();
    await assert.rejects(web.webSearch("requête 2"), /secours bloqué par le mode 100 % local/);
    assert.deepEqual(external(), [], "DuckDuckGo not contacted");
    db.setSettings({ searxng_url: "https://searx.example.org" });
    reset();
    await assert.rejects(web.webSearch("requête 3"), /le serveur SearXNG \(searx\.example\.org\) n'est pas local/);
    assert.deepEqual(external(), []);
    // Mode off: same settings, the fallback is tried as before.
    setMode(false);
    db.setSettings({ searxng_url: "http://127.0.0.1:1" });
    reset();
    await assert.rejects(web.webSearch("requête 4"), /puis DuckDuckGo/);
    assert.ok(external().some((u) => u.startsWith("https://html.duckduckgo.com/")));
  } finally {
    setMode(false);
    db.setSettings({ searxng_url: "http://127.0.0.1:8888", web_fallback: "on" });
  }
});

test("fetch_url / http_request: local hosts only, redirects checked hop by hop", async () => {
  L.setLocalOnly(true);
  try {
    reset();
    await assert.rejects(web.fetchUrl("https://example.com/secret"), /Mode 100 % local : la page \(example\.com\) n'est pas local/);
    await assert.rejects(web.httpRequest({ url: "https://api.example.com/x", method: "POST", body: { a: 1 } }), /l'API \(api\.example\.com\) n'est pas local/);
    assert.match(await web.fetchUrl(`http://127.0.0.1:${port}/page`), /Contenu interne/);
    assert.match(await web.fetchUrl(`http://127.0.0.1:${port}/redirect-in`), /Contenu interne/);
    await assert.rejects(web.fetchUrl(`http://127.0.0.1:${port}/redirect-out`), /la page \(example\.com\) n'est pas local/);
    assert.deepEqual(external(), []);
  } finally {
    setMode(false);
  }
});

test("MCP over http/sse to a non-local host is refused", async () => {
  L.setLocalOnly(true);
  try {
    reset();
    const s = { id: "t-mcp", name: "Remote", transport: "http", url: "https://mcp.example.com/mcp", headers: {}, command: "", args: [], env: {}, enabled: true };
    await assert.rejects(mcp.listMcpTools(s), /le serveur MCP Remote \(mcp\.example\.com\) n'est pas local/);
    await assert.rejects(mcp.listMcpTools({ ...s, transport: "sse", url: "http://8.8.8.8/sse" }), /\(8\.8\.8\.8\) n'est pas local/);
    assert.deepEqual(external(), []);
  } finally {
    setMode(false);
  }
});

test("shell commands of agents get the dead proxy, NO_PROXY with the allowlist and the internal registry", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "lo-ws-"));
  const ctx = { agent: { id: "a", name: "A", tools: ["run_command"], model: "" }, workspace: ws, projectId: "p", team: [] };
  const run = async () => {
    const [, impl] = tools.buildTools(ctx).find(([d]) => d.function.name === "run_command");
    return impl({ command: "env | grep -iE '^(https?|all|no)_proxy=|^npm_config_registry=' | sort" });
  };
  db.setSettings({ local_allowlist: "gpu-vm.example.com, .lab.example", local_package_registry: "http://nexus.lan:8081/repository/npm/" });
  L.setLocalOnly(true);
  try {
    const out = await run();
    assert.match(out, /^HTTPS_PROXY=http:\/\/127\.0\.0\.1:9$/m);
    assert.match(out, /^http_proxy=http:\/\/127\.0\.0\.1:9$/m);
    assert.match(out, /^ALL_PROXY=http:\/\/127\.0\.0\.1:9$/m);
    assert.match(out, /^NO_PROXY=.*10\.0\.0\.0\/8.*gpu-vm\.example\.com,\.lab\.example,nexus\.lan/m);
    assert.match(out, /^npm_config_registry=http:\/\/nexus\.lan:8081\/repository\/npm\/$/m);
    setMode(false);
    assert.doesNotMatch(await run(), /127\.0\.0\.1:9/);
  } finally {
    setMode(false);
    db.setSettings({ local_allowlist: "", local_package_registry: "" });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("model downloads: allowed with a warning by default, refusable; canReachInternet hook", () => {
  L.setLocalOnly(true);
  try {
    assert.match(L.modelDownloadNotice("le modèle qwen3:8b"), /téléchargé depuis Internet à ta demande/);
    db.setSettings({ local_allow_model_downloads: "off" });
    assert.throws(() => L.modelDownloadNotice("le modèle qwen3:8b"), /téléchargements de modèles depuis Internet sont désactivés \(le modèle qwen3:8b\)/);
    const net = L.canReachInternet("la synchronisation du catalogue");
    assert.equal(net.ok, false);
    assert.match(net.error, /la synchronisation du catalogue demande Internet/);
  } finally {
    setMode(false);
    db.setSettings({ local_allow_model_downloads: "on" });
  }
});

test("compliance report and doctor list non-local providers, defaults, agents with their projects, MCP, SearXNG", async () => {
  const local = db.upsert("providers", { slug: "vllm-r", name: "vLLM", type: "openai", base_url: "http://127.0.0.1:8000/v1", api_key: "", enabled: true });
  const cloud = db.upsert("providers", { slug: "openai-r", name: "OpenAI", type: "openai", base_url: "https://api.openai.com/v1", api_key: "k", enabled: true });
  const cli = db.upsert("providers", { slug: "claude-r", name: "Claude Code", type: "claude-code", base_url: "claude", api_key: "", enabled: false });
  const agent = db.upsert("agents", { name: "Dev cloud", model: "openai-r/gpt-x", tools: [] });
  const agentOk = db.upsert("agents", { name: "Dev local", model: "vllm-r/qwen", tools: [] });
  const project = db.upsert("projects", { name: "Projet A", team: { agent_ids: [agent.id, agentOk.id], links: [], entry_ids: [], layout: {}, clarify: true, concert: true } });
  const remote = db.upsert("mcp", { name: "Remote MCP", transport: "http", url: "https://mcp.example.com/mcp", enabled: true });
  const before = db.getSettings();
  db.setSettings({ default_model: "vllm-r/qwen", embedding_model: "openai-r/text-embedding-3-small", escalation_model: "" });
  L.setLocalOnly(true);
  try {
    const r = await L.localOnlyReport();
    assert.equal(r.enabled, true);
    assert.equal(r.ok, false);
    assert.equal(r.providers.find((p) => p.slug === "vllm-r").local, true);
    assert.equal(r.providers.find((p) => p.slug === "openai-r").local, false);
    assert.equal(r.providers.find((p) => p.slug === "claude-r").local, false);
    assert.ok(r.issues.some((i) => i.startsWith("Fournisseur OpenAI (api.openai.com)")));
    assert.ok(!r.issues.some((i) => i.startsWith("Fournisseur Claude Code")), "a disabled provider is listed but not an issue");
    assert.ok(r.issues.some((i) => i.startsWith("Réglage embedding_model → openai-r/text-embedding-3-small")));
    assert.ok(!r.issues.some((i) => i.startsWith("Réglage default_model")));
    const a = r.agents.find((x) => x.id === agent.id);
    assert.deepEqual(a.projects, [{ id: project.id, name: "Projet A" }]);
    assert.ok(!r.agents.some((x) => x.id === agentOk.id));
    assert.ok(r.issues.some((i) => i.includes("Agent Dev cloud → openai-r/gpt-x") && i.includes("Projet A")));
    assert.ok(r.issues.some((i) => i.startsWith("Serveur MCP Remote MCP (mcp.example.com)")));
    assert.equal(r.web.fallback, "bloqué");
    assert.equal(r.shell.env.HTTPS_PROXY, L.DEAD_PROXY);
    assert.ok(r.external.some((x) => x.includes("pare-feu")));
    const d = await L.localOnlyDoctor();
    assert.equal(d.ok, false);
    assert.match(d.detail, /actif · \d+ point\(s\) non conforme\(s\)/);
    setMode(false);
    assert.equal((await L.localOnlyDoctor()).detail, "désactivé");
    assert.equal((await L.localOnlyDoctor()).ok, true);
  } finally {
    setMode(false);
    db.setSettings({ default_model: before.default_model, embedding_model: before.embedding_model, escalation_model: before.escalation_model });
    for (const [e, x] of [["providers", local], ["providers", cloud], ["providers", cli], ["agents", agent], ["agents", agentOk], ["projects", project], ["mcp", remote]]) db.remove(e, x.id);
  }
});
