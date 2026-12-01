// Checks the model library (src/lib/modelLibrary.ts) on three made-up machines: assess/recommend contract,
// filters, recommendations by role and missing models. Needs Node 22.18+ (runs the TypeScript directly).
// Usage: node scripts/test-library.mjs
import assert from "node:assert/strict";
import { assess, CATALOG, filterLibrary, library, missingForRoles, recommend, recommendForRoles, ROLES } from "../src/lib/modelLibrary.ts";

const machine = (ramGB, unified, bandwidthGBs, vramGB) => ({
  os: "test",
  arch: unified ? "arm64" : "x64",
  cpu: "test",
  cores: 8,
  ramGB,
  freeRamGB: ramGB / 2,
  unified,
  gpus: [],
  modelMemoryGB: unified ? ramGB * (ramGB > 36 ? 0.75 : 0.67) : vramGB ? vramGB * 0.92 : ramGB * 0.6,
  bandwidthGBs,
  acceleration: unified ? "metal" : vramGB ? "cuda" : "cpu",
});
const MACHINES = {
  "8 Go, processeur seul": machine(8, false, 40),
  "18 Go unifiés (M3 Pro)": machine(18, true, 150),
  "64 Go unifiés (M3 Max)": machine(64, true, 400),
};
const INSTALLED = ["qwen3:8b", "qwen2.5-coder:7b", "qwen3-embedding:4b"];
let checks = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  checks++;
};

// catalogue sanity
const names = CATALOG.map((m) => m.name);
ok(new Set(names).size === names.length, "duplicate catalogue tags");
for (const m of CATALOG) {
  ok(/^[a-z0-9.\-]+(:[a-z0-9.\-]+)?$/.test(m.name), `malformed tag ${m.name}`);
  ok(m.tier >= 1 && m.tier <= 5 && Number.isInteger(m.tier), `tier of ${m.name}`);
  ok(m.sizeGB > 0 && m.ctx > 0 && m.uses.length > 0, `size/ctx/uses of ${m.name}`);
  ok(!m.totalParams || m.totalParams > m.params, `MoE params of ${m.name}`);
}

for (const [label, hw] of Object.entries(MACHINES)) {
  // assess / recommend: same fields as before
  const a = assess(hw, 16384, INSTALLED);
  ok(a.length === CATALOG.length, "assess covers the catalogue");
  for (const m of a) {
    ok(typeof m.needGB === "number" && ["smooth", "tight", "too_big"].includes(m.fit) && typeof m.installed === "boolean", `assess fields ${m.name}`);
    ok(m.uses.includes("embedding") ? m.tokensPerSec === undefined : m.tokensPerSec > 0, `assess speed ${m.name}`);
  }
  ok(a.find((m) => m.name === "qwen3:8b").installed && !a.find((m) => m.name === "qwen3:14b").installed, "installed flag");
  ok(assess(hw, 16384, ["qwen3:latest"]).find((m) => m.name === "qwen3:8b").installed, "family:latest counts as the latest tag");
  const rec = recommend(a);
  ok(rec.length === 6 && rec.every((r) => r.use && Object.keys(r).join() === "use,best,lighter,ambitious"), "recommend shape");
  for (const r of rec) if (r.best) ok(a.find((m) => m.name === r.best).fit === "smooth", `recommend best is smooth (${r.use})`);

  // library: measured speed replaces the estimate
  const q8 = library(hw, 16384, INSTALLED, { "qwen3:8b": 7.5 }).find((m) => m.name === "qwen3:8b");
  ok(q8.tokensPerSec === 7.5 && q8.measuredTokensPerSec === 7.5 && q8.speedSource === "measured" && q8.estimatedTokensPerSec > 0, "measured speed");
  const lib = library(hw, 16384, INSTALLED);
  ok(lib.find((m) => m.name === "qwen3:4b").speedSource === "estimated", "estimated speed");
  ok(lib.every((m) => m.quant && Array.isArray(m.roles) && m.backends.includes("ollama")), "library fields");
  ok(lib.find((m) => m.name === "gemma3:12b").roles.length === 0, "no agent role without tools");
  ok(lib.find((m) => m.name === "qwen3-coder:30b").roles.includes("builder") && !lib.find((m) => m.name === "qwen3-coder:30b").roles.includes("lead"), "code specialist builds, does not lead");

  // filters
  ok(filterLibrary(lib, { profile: "code" }).every((m) => m.uses.includes("code")), "profile filter");
  ok(filterLibrary(lib, { role: "lead" }).every((m) => m.roles.includes("lead")), "role filter");
  ok(filterLibrary(lib, { fits: true }).every((m) => m.fit !== "too_big"), "fits filter");
  ok(filterLibrary(lib, { fits: false }).every((m) => m.fit === "too_big"), "does-not-fit filter");
  ok(filterLibrary(lib, { installed: true }).map((m) => m.name).sort().join() === [...INSTALLED].sort().join(), "installed filter");
  ok(filterLibrary(lib, { maxGB: 6 }).every((m) => m.needGB <= 6), "maxGB filter");
  ok(filterLibrary(lib, {}).length === lib.length, "no filter keeps everything");
  const bySize = filterLibrary(lib, { sort: "size" });
  ok(bySize.every((m, i) => i === 0 || bySize[i - 1].sizeGB <= m.sizeGB), "size sort");
  const bySpeed = filterLibrary(lib, { sort: "speed" }).filter((m) => m.tokensPerSec !== undefined);
  ok(bySpeed.every((m, i) => i === 0 || bySpeed[i - 1].tokensPerSec >= m.tokensPerSec), "speed sort");
  const byQuality = filterLibrary(lib, { sort: "quality" });
  ok(byQuality.every((m, i) => i === 0 || byQuality[i - 1].tier >= m.tier), "quality sort");
  ok(filterLibrary(lib, { role: "builder", fits: true, sort: "quality" }).every((m) => m.roles.includes("builder") && m.fit !== "too_big"), "combined filters");

  // roles
  const roles = recommendForRoles(lib);
  ok(roles.map((r) => r.role).join() === ROLES.join(), "one entry per role, in order");
  for (const r of roles) {
    for (const pick of ["best", "lighter", "ambitious"]) {
      if (!r[pick]) continue;
      const m = lib.find((x) => x.name === r[pick].name);
      ok(m && m.roles.includes(r.role) && typeof r[pick].why === "string" && r[pick].why.length > 0, `${r.role}.${pick} holds the role`);
      ok(m.fit !== "too_big", `${r.role}.${pick} fits`);
    }
    if (r.best) ok(lib.find((x) => x.name === r.best.name).fit === "smooth", `${r.role}.best is smooth`);
    if (r.lighter) ok(lib.find((x) => x.name === r.lighter.name).needGB <= lib.find((x) => x.name === r.best.name).needGB * 0.8, `${r.role}.lighter is lighter`);
    if (r.installed) ok(INSTALLED.includes(r.installed), `${r.role}.installed is installed`);
  }

  // missing models
  const missing = missingForRoles(lib);
  const recommended = new Set(roles.flatMap((r) => [r.best, r.lighter, r.ambitious].filter(Boolean).map((p) => p.name)));
  ok(new Set(missing.map((m) => m.name)).size === missing.length, "missing without duplicates");
  for (const m of missing) {
    ok(recommended.has(m.name) && !INSTALLED.includes(m.name), `missing ${m.name} is recommended and not installed`);
    ok(m.sizeGB > 0 && m.pull === `ollama pull ${m.name}` && m.for.length > 0, `missing ${m.name} fields`);
  }
  ok([...recommended].filter((n) => !INSTALLED.includes(n)).every((n) => missing.some((m) => m.name === n)), "every recommended model not installed is listed");

  console.log(`\n${label} — ${hw.modelMemoryGB.toFixed(1)} Go pour les modèles, ${hw.bandwidthGBs} Go/s`);
  for (const r of roles)
    console.log(`  ${r.role.padEnd(9)} best=${r.best?.name ?? "—"}  lighter=${r.lighter?.name ?? "—"}  ambitious=${r.ambitious?.name ?? "—"}  installed=${r.installed ?? "—"}${r.best ? `\n            ${r.best.why}` : ""}`);
  console.log(`  à installer : ${missing.map((m) => `${m.name} (${m.sizeGB} Go)`).join(", ") || "rien"}`);
}

// machine-specific expectations
const small = recommendForRoles(library(MACHINES["8 Go, processeur seul"], 16384, []));
const big = recommendForRoles(library(MACHINES["64 Go unifiés (M3 Max)"], 16384, []));
const tierOf = (name) => CATALOG.find((m) => m.name === name)?.tier ?? 0;
ok(small.find((r) => r.role === "embedding").best, "a small machine still gets an embedding model");
ok(tierOf(big.find((r) => r.role === "lead").best?.name) >= 4, "64 GB: tier 4+ lead");
ok(tierOf(big.find((r) => r.role === "lead").best?.name) > tierOf(small.find((r) => r.role === "lead").best?.name), "a bigger machine gets a better lead");
const mid = MACHINES["18 Go unifiés (M3 Pro)"];
const leadOn = (measured) => recommendForRoles(library(mid, 16384, INSTALLED, measured)).find((r) => r.role === "lead").best?.name;
ok(leadOn({}) === "qwen3:8b", "18 GB: qwen3:8b leads");
ok(leadOn({ "qwen3:8b": 7.5 }) !== "qwen3:8b", "a lead measured too slow gives way");
ok(missingForRoles(library(MACHINES["18 Go unifiés (M3 Pro)"], 16384, CATALOG.map((m) => m.name))).length === 0, "nothing missing when everything is installed");

console.log(`\n${checks} checks passed`);
