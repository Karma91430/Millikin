<div align="center">

# Millikin

**Your AI team, running on your machine.**

Millikin is a local-first workspace where teams of AI agents scope your idea, ask the right questions,
split the work, build it and review each other — on [Ollama](https://ollama.com) by default (no cloud, no API bill),
or on the engine of your choice: your Claude Code or Codex subscription, Anthropic, OpenAI, Mistral, OpenRouter…

![Local first](https://img.shields.io/badge/local-first-10b981?style=flat-square)
![Models](https://img.shields.io/badge/models-Ollama%20%7C%20Claude%20Code%20%7C%20Codex%20%7C%20APIs-7c6cf6?style=flat-square)
![Next.js 16](https://img.shields.io/badge/Next.js-16-111?style=flat-square)
![MCP](https://img.shields.io/badge/tools-MCP-ec4899?style=flat-square)
![License: MIT](https://img.shields.io/badge/license-MIT-f59e0b?style=flat-square)

[**Website**](https://karma91430.github.io/Millikin/) · [Features](#features) · [Get started](#get-started) · [Command line](#command-line) · [How it works](#how-a-project-runs) · [Architecture](#architecture)

<img src="docs/assets/hero.svg" alt="Millikin: a user talks to a project lead and a tech lead, who delegate to a developer and a tester" width="100%">

</div>

> The interface is in French 🇫🇷 — the code, docs and this README are in English.

## Why Millikin

Cloud agent platforms are powerful but costly, and they see all your data. Local models are free and private,
but on their own they struggle with long, multi-step work. Millikin wraps them in the structure a real team uses —
roles, a first point of contact, scoping before execution, delegation, review, a board and sprints — and shows you
every exchange live.

Think of it as **LiteLLM and an agent workspace fused together**, with a Kanban board and a visual view of who is talking to whom.

## Features

| | |
|---|---|
| 🕸️ **Visual team builder** | Drag agents onto a canvas, draw “can delegate to” links, mark one or more **first points of contact** (★). |
| 🧭 **Scoping before delegation** | First contacts **consult each other**, restate your need and ask questions. Nothing is delegated until you click **Validate & launch**. |
| 💬 **Live agent graph** | Bubbles fill in as agents write; links light up during delegations; **expand** any agent’s answer while it is still streaming. |
| 🗂️ **Projects** | Created from a team template (the team is copied and stays editable), each with its **own folder**, board, conversations and stats. |
| ▶️ **Tasks that run themselves** | Launch a card: the assignee does the work, a first contact **reviews** it (verdict, score, comment) and the status updates automatically. |
| ⛓️ **Dependencies & chains** | Tasks depend on others; their results and a shared **decision log** flow to the next agent. Run a whole chain in dependency order. |
| 🏃 **Planning & sprints** | One click: the project lead, with the tech lead, breaks the project into **estimated tasks** (story points, priority, assignee) grouped into **sprints**. |
| 👤 **Agent profiles** | 34 ready-made profiles in 7 categories, each with the tools its role needs; your own profiles; AI-generated agents or whole teams. |
| 🔌 **Any model engine** | Ollama (default, local), OpenAI-compatible APIs (OpenAI, Mistral, Groq, OpenRouter, LM Studio), Anthropic, or the **Claude Code / Codex CLIs** with your subscription. Switch the default model from the sidebar. |
| 🔒 **100 % local mode** | One switch (or `MILLIKIN_LOCAL_ONLY=1`) and the engine refuses every provider, page, API or MCP server outside your network; a badge and a compliance report show what is not local. |
| 👥 **Accounts & admin space** | Optional multi-user mode: roles (admin / member / viewer), visible projects, allowed tools, team and project limits, monthly **credits** (tokens weighted per provider), local-network access. |
| 🆕 **Guided project setup** | Name and description, then a team **suggested by AI** (from your agents and 34 profiles), picked by hand or copied from a template, and the **modules** you need. |
| 📚 **RAG, skills, MCP** | Local embeddings over your docs (txt, md, pdf, code), reusable Markdown skills, and any **MCP** server (stdio or HTTP). |
| 🏷️ **Knowledge graph** | Documents tagged by the **local model** (one theme + specific tags), shown as constellations; an animated search lab shows hybrid search and reranking step by step. |
| 🧩 **Skill library** | 22 built-in skills (code review, debugging, user stories, ML evaluation, executive summary…), filterable by category and assignable to agents in one click. |
| 🖥️ **Machine advisor** | Detects your hardware (RAM, Apple Silicon / NVIDIA GPU, disk), tells which Ollama models fit smoothly for each use, installs them and measures their real speed. A **model library** of about 2,300 open-weight models (a hand-checked core plus a catalogue synced from Hugging Face and ollama.com, with estimated tiers) is searchable and filterable by source, engine (Ollama, vLLM, llama.cpp), publisher, licence, size and capabilities, and suggests one for each Millikin role (first contact, builder, reviewer, embeddings), for this machine or a vLLM GPU server. |
| 🏋️ **Load test** | In the test bench: machine map and real model speed, model library check (missing models pulled only after confirmation), then the reference project run by hidden teams of 3, 5 or 8 agents with memory and CPU sampled — a comparative report (JSON / Markdown) and the team size recommended for your machine. |
| 🔀 **Parallel mode** | Several agents of a project at once: **fan-out delegation** (`delegate_parallel`), simultaneous tickets, a **per-provider limit** of simultaneous model calls (estimated from the machine, the model and the server, probed, or measured by a **parallelism sweep**), files claimed per sub-task. |
| 🌍 **French / English** | One switch for the whole interface; agents then answer in the chosen language. |
| 🛠️ **Agent tools** | Web search (self-hosted SearXNG), page reading, sandboxed file read/write per project, optional shell commands, board management. |
| ⏳ **Background runs** | Local answers take minutes: runs keep going when you switch screens or reload, with an “answer ready” notification. |
| 📊 **Gateway & stats** | Ollama console (installed / loaded / pull), usage per agent and per project, and an **OpenAI-compatible proxy** for your other tools. |

## How a project runs

```
You            → Project lead ★
Project lead   ↔ Tech lead ★        consultation between first contacts
Project lead   → You                approach + questions            (scoping)
You            ✅ Validate & launch                                  (execution)
Tech lead      → Developer          "write src/converter.py"
Tech lead      → Tester             "write tests/test_converter.py"
Tech lead      ↩ Developer          "fix the rounding"               (review loop)
Project lead   → You                report · decisions logged in docs/DECISIONS.md
```

## Get started

**Requirements:** Node.js 22+ and Ollama with a model that supports tools (e.g. `qwen3:8b`) and an embedding model (e.g. `nomic-embed-text`).
Other engines are optional: add them in **Models → Providers** (an API key, or the `claude` / `codex` CLI installed and logged in). Embeddings need Ollama or an OpenAI-compatible provider.

```bash
ollama pull qwen3:8b
ollama pull nomic-embed-text

git clone https://github.com/Karma91430/Millikin.git
cd Millikin
npm install
npm run dev        # → http://127.0.0.1:3210
```

On first launch Millikin creates `data/millikin.db`, detects your installed Ollama models and adds a demo team template.
Then: **Projets → Nouveau projet** from a team template, and start talking to it in the workspace.

**Optional — web search:** agents with the web search tool query a [SearXNG](https://docs.searxng.org/) instance
(default `http://127.0.0.1:8888`, with the JSON format enabled). Change the URL in **Réglages**.

### Model tips

- An **8B model with tool support** (e.g. `qwen3:8b`) is a good baseline on a 16–18 GB machine; a full team cycle takes minutes.
- Give each agent **the tools its role needs, and no more**: built-in profiles come with a sensible kit, and **Réglages → Diagnostic** tells you which tools can run on your machine.
- Turn **thinking** on for leads (better orchestration) and off for specialists (faster). Runaway reasoning is capped automatically.
- For better reviews, give first contacts a larger model — on this machine or another Ollama host on your network.

## Command line

The `millikin` command drives the same projects as the web app, from a terminal or a script.

```bash
npm run build:cli && npm link      # or, without linking: node bin/millikin.mjs …
millikin help                      # every command by group; millikin /help unrolls everything
millikin doctor                    # Node, database, providers, models, Ollama, 100 % local, SearXNG
```

```bash
millikin project create "Converter" --team "Dev team"
millikin chat Converter "A CLI that converts CSV to JSON"   # the first contact scopes and asks
millikin project approve Converter "OK, go"                 # validate the scoping, run it
millikin project plan Converter --brief "…"                 # or break it into tasks and sprints
millikin tasks Converter --status todo,retry
millikin task run <task-id>                                 # assignee works, then review
millikin chain Converter --sprint "Sprint 1"                # open tasks in dependency order
millikin runs                                               # what is running, here or elsewhere
millikin models speed ollama/qwen3:8b                       # tokens/s, time to first token
```

```bash
millikin models recommend [--backend vllm]                  # model per role for this machine, with the reason
millikin models library --fits --sort quality               # checked core: memory, verdict, speed, roles
millikin models search qwen coder --budget 80               # whole catalogue, judged for a given GPU memory
millikin models info Qwen/Qwen3-32B-FP8                     # sources, licence, commands to get it
millikin models missing                                     # recommended but not installed (nothing is pulled)
millikin loadtest plan --sizes 3,5,8                        # what a load test would do, nothing started
millikin loadtest run --quick --models installed            # live stages, memory and CPU, then the report
millikin loadtest parallel run --preset dgx --provider vllm # parallelism sweep: speedup, optimal concurrency
millikin parallel show                                      # each provider's limit and where it comes from
millikin local on && millikin local status                  # 100 % local mode and its compliance report
```

- **Standalone** (default): the CLI loads the engine and opens the same SQLite database (`data/` of the repository,
  `MILLIKIN_DATA_DIR` or `--data-dir`). Agents run in the CLI process and their output streams in the terminal;
  `--json` prints NDJSON events, `--quiet` only the final answer.
- **Client**: `--server http://127.0.0.1:3210` (or `MILLIKIN_SERVER`) sends the same commands to a running server
  through its HTTP API, so runs show up live in the web app. With accounts enabled, `millikin login --server …` opens a
  session with the web login (or set `MILLIKIN_TOKEN`).
- **One run at a time**: a lock in the database (owner, pid, heartbeat) stops the same task, chain or conversation from
  running twice, whether it is started from the web app, the CLI or both; locks of a dead process are taken over.
- **GPU machine with vLLM**: `millikin setup vllm --url http://127.0.0.1:8000/v1` registers the server, picks the chat
  and embedding models and checks them (`millikin help vllm`).
- **Same features as the Machine page, the test bench and the settings**: model library (`models library`, `search`,
  `recommend`, `missing`, `info`, `sync`), load test and parallelism sweep (`loadtest …`: downloads only after an
  interactive confirmation or `--yes-pull`, Ctrl-C stops cleanly with a partial report, reports as Markdown or JSON),
  parallel mode (`parallel show|auto|probe|reset|on|off|max`) and 100 % local mode (`local status|on|off|allow`).
  With `--server` they use the same routes as the web app. See `millikin help vllm` for the whole GPU VM flow,
  `help parallel` and `help local`.
- `millikin serve` starts the web app (`--prod`, `--lan`, `--port`). Exit codes, environment variables and concepts:
  `millikin help codes`, `help env`, `help concepts`. Tests: `npm run test:cli` (on a throw-away data folder).

## Agent tools

| Tool | Notes |
|---|---|
| `ask_agent` | Delegation along the team links, given automatically. |
| `delegate_parallel` | Parallel mode only: several independent sub-tasks `[{agent, mission, files}]` launched at once; each result comes back, failures included. |
| `web_search` | SearXNG search, with an optional DuckDuckGo fallback when SearXNG is unreachable. |
| `fetch_url` | Reads a URL: readable text from HTML, pretty JSON, plain text or PDF (size-capped). |
| `http_request` | Calls an API (GET/POST/PUT/PATCH/DELETE, headers, JSON body). Disabled during task reviews. |
| `list_files`, `read_file`, `write_file`, `edit_file` | Confined to the project folder (paths escaping it, symlinks included, are refused). |
| `run_command` | Shell in the project folder (or a sub-folder) with a timeout. Opt-in per agent. |
| `board_list`, `board_add_card`, `board_update_card` | Kanban board, with dependencies and story points. |
| `record_decision` | First contacts log decisions in `docs/DECISIONS.md`, which every project agent receives. |
| `search_knowledge` | RAG search; the best passages are also injected automatically. |
| MCP tools | Every attached server adds its tools as `<server>__<tool>`. |

## Open-weight models on NVIDIA GPUs

To run Hugging Face open-weight models on a DGX or any multi-GPU Linux host, `scripts/hf-models/hfmodels.py`
downloads them, serves them with vLLM (split across GPUs, OpenAI-compatible API) or converts them to GGUF for
Ollama. Then add the **vLLM (GPU)** provider in Millikin. See [scripts/hf-models/README.md](scripts/hf-models/README.md).

## Parallel mode

Off by default: Millikin then behaves as before (two tickets of a chain at a time, several `ask_agent` calls of one
answer already run side by side). Turn it on in **Réglages → Mode parallèle**, or per project in its sheet.

| Setting | Where | Effect |
|---|---|---|
| `parallel_mode` (on / off) | Settings, project override | Gives first contacts `delegate_parallel` and the instruction to fan out independent sub-tasks; a chain runs as many tickets as agents allowed. |
| `max_concurrent_agents` (`auto` or n) | Settings, project override | Agents of a project working at the same time. `auto` = the limit of the provider of the agent's model. An agent waiting for its delegations gives its slot back, so nested delegation never deadlocks. |
| Simultaneous calls of a provider (`auto` or n) | **Modèles → Fournisseurs** | Every model call holds a slot of its provider (semaphore in the gateway, FIFO, released on error or stop; the wait is not counted in the call's latency). Applies whatever the mode, so a parallel run fills a vLLM server without flooding Ollama on a laptop. |

**Automatic limit of a provider.** Priority: value set by hand > **measured** by a parallelism sweep (per model) >
**probed** > **estimated** > default per type. The providers page shows the value, its source and why, e.g.
`40 : 8 GPU × 80 Go, modèle 60.5 Go, cache KV ~2.8 Go/requête, vLLM signale un cache KV de 655360 tokens…`.
- *Estimated* from the hardware (`detectHardware`: NVIDIA GPUs via `nvidia-smi`, Apple unified memory, CPU), the model
  (weights from the model library or from the size in a Hugging Face name, KV cache per request at `num_ctx`) and the
  provider: Ollama is capped by `OLLAMA_NUM_PARALLEL` when it can be read (Millikin's environment, `launchctl` on macOS;
  otherwise Ollama's documented default, 4 when memory allows, else 1) and the value to set is suggested; a local
  OpenAI-compatible server is read through `/v1/models` (`max_model_len`) and vLLM's `/metrics` (KV cache size,
  requests running); cloud APIs get 4, the Claude Code / Codex CLIs 2.
- *Probed*: a few seconds of small requests at 1, 2, 4, 8… at once, stopping when the aggregate throughput stops rising by
  15 % or p95 latency is multiplied by 4; the last level that improved is kept.
- *Measured*: the optimal concurrency of a finished parallelism sweep, for that provider and model. Values can be forgotten
  (reset button) to fall back to the next source.

**Isolation of files.** Each `delegate_parallel` sub-task declares its files (a path ending with `/` is a folder).
Overlapping declarations are refused before anything starts; a file nobody declared is claimed by the first sub-task that
writes it. `write_file`, `edit_file` and `edit_files` refuse a file claimed by another sub-task (counted as a conflict);
sub-agents of a sub-task inherit its claim; claims are released when the fan-out ends. Limit: `run_command` is not
checked (a shell can write anywhere).

**Stop and errors.** Stopping a run aborts every sub-agent in flight (their model calls and their waits for a slot);
a failed sub-agent is reported as such and never hides the others' results. The run views show the agents working in
parallel (count, names) and the peaks of simultaneous agents and model calls.

### Parallelism sweep

In **Test bench → Balayage de parallélisme** (or `millikin loadtest parallel run`, or `startParallelSweep` in `src/lib/parallelBench.ts`): a project of N
independent sub-tasks (small Python modules, each with its tests in its own files, checked by hidden checks) run with
`maxConcurrentAgents` = 1, 2, 4… on the chosen provider and model. Levels above N or above the provider's limit are
skipped (and said so); a previous sweep's measure does not cap the next sweep. For each level: duration, speedup vs 1, efficiency (speedup / concurrency), aggregate tokens/s,
latency per model call p50 / p95, peak of simultaneous calls (from the usage log), errors and timeouts, file conflicts,
checks passed, memory and CPU. **Optimal concurrency** = the highest level whose efficiency is ≥ 60 %, without more
errors (+5 points at most) nor fewer checks passed (−10 points at most) than level 1; it becomes the provider's
*measured* limit for this model. Report as JSON or Markdown.

| Preset | N | Levels | For |
|---|---:|---|---|
| `quick` | 4 | 1, 2 | Ollama on a Mac (a few minutes) |
| `standard` | 16 | 1, 2, 4, 8, 16 | a good GPU |
| `dgx` | 32 | 1, 2, 4, 8, 16, 32, 64 | a vLLM server on DGX nodes (use N = 64 to really test 64) |

Mode `direct` (default): Millikin fans the sub-tasks out itself, the same fan-out as `delegate_parallel` — it measures
the infrastructure. Mode `lead`: the first contact receives the N sub-tasks and must launch them with `delegate_parallel`.

### Testing on a VM with DGX nodes

1. Run Millikin on the VM, next to the vLLM server (`npm run dev`, reached through an SSH tunnel or `npm run dev:lan`).
2. **Modèles → Fournisseurs → vLLM (GPU)**: URL of the server (e.g. `http://127.0.0.1:8000/v1`), key if vLLM was started
   with `--api-key`, then *Tester et synchroniser* to list the served models (`/v1/models`). Ollama on the same VM can stay
   enabled: each provider has its own limit.
3. On the vLLM provider row: the automatic value is estimated from the GPUs, the model and vLLM's `/metrics`; click
   **Sonder** to calibrate it (a few seconds). Set a value by hand only to force it (it then takes precedence over the sweep).
4. **Test bench → Balayage de parallélisme**: preset **DGX**, the vLLM model, *Prévisualiser* (levels kept and skipped,
   provider limit), then *Lancer le balayage*.
5. Read the report: the speedup should grow almost linearly while vLLM batches the requests (efficiency near 100 %), then
   flatten when the GPUs saturate; the conclusion gives the optimal concurrency, now the provider's limit for that model.
   Turn the parallel mode on (globally or per project) with `max_concurrent_agents = auto` to use it.

From a terminal on the VM, the same steps: `millikin setup vllm`, `millikin parallel auto` / `parallel probe vllm`,
`millikin loadtest parallel run --preset dgx --provider vllm`, `millikin parallel on` (`millikin help vllm`).

Library functions without Next, for scripts and the command line: `planParallelSweep`, `startParallelSweep`,
`stopParallelSweep`, `parallelSweepReport` (`parallelBench.ts`); `autoEstimate`, `probeProvider`, `concurrencyOverview`,
`clearAutoLimit` (`parallel.ts`). Tests: `node scripts/test-parallel.mjs` (fake OpenAI-compatible server, no GPU needed);
`node scripts/test-parallel.mjs --real-quick ollama/qwen3:8b` runs a tiny real sweep.

## 100 % local mode

For deployments where nothing may leave the network (e.g. a VM next to GPU servers running vLLM —
see [the 100 % local GPU VM guide](docs/local-gpu-vm.md)). Turn it on in **Réglages → 100 % local** (or `millikin local on`), or force it
with `MILLIKIN_LOCAL_ONLY=1` (then locked in the interface). Off by default; when off nothing changes.

When on, the engine itself refuses at call time (not just in the interface), with an explicit error such as
`Mode 100 % local : le fournisseur OpenAI (api.openai.com) n'est pas local`:

- **Providers** whose URL is not local: loopback, private ranges (10/8, 172.16/12, 192.168/16, fc00::/7),
  CGNAT / Tailscale (100.64/10), link-local, `localhost`, and names of the local network (`.lan`, `.local`, `.internal`,
  `.home.arpa`, single label) that really resolve to such addresses. Cloud APIs and the Claude Code / Codex CLIs are refused.
  A public-looking name is refused even if it resolves to a private address unless it is in the **allowlist**
  (names, `.suffixes`, IPs, CIDR): the check resolves then verifies, but the connection resolves again (DNS rebinding).
  Chats, embeddings, model sync and the OpenAI-compatible proxy all go through this check.
- **Web search** through local SearXNG only (no DuckDuckGo fallback, whatever the setting); **page reading and API calls**
  only to local or allowlisted hosts, every redirect checked; **MCP servers** over http/sse only when local.
- **Model catalogue resync** (Machine page, `millikin models sync`) is refused: the catalogue already on disk stays in use.
- **Agent processes** (shell commands, stdio MCP servers) get `HTTP(S)_PROXY` / `ALL_PROXY` pointing to a closed port,
  `NO_PROXY` for the local network and the allowlist, and `npm_config_registry` when an internal registry is set.
- **Model downloads** (`ollama pull`) stay possible on your explicit action, with a warning; they can be refused once set up.

A permanent badge (green / orange) and the compliance report list providers, default models, agents (and their projects)
using a non-local model, MCP servers, web search and shell policy (`millikin local status`). `GET /api/tools/health` and `millikin doctor` include the same check.

**Limits.** The mode is an application-level guard, not a network boundary: a program started by an agent that ignores proxy
variables, the model servers themselves (vLLM, Ollama, SearXNG) and a "local" relay to a cloud API (LiteLLM…) can still reach
the internet. A firewall on the VM that only allows the local network (nftables / iptables examples in the guide) is what makes it watertight.

## OpenAI-compatible proxy

`http://127.0.0.1:3210/api/v1` exposes `/chat/completions`, `/embeddings` and `/models`. Use `ollama/qwen3:8b` as the model
name. An optional key can be set in **Réglages**. Every call is logged under **Modèles → Utilisation**.

## Architecture

| Path | Role |
|---|---|
| `src/lib/gateway.ts` | Model gateway: native Ollama calls (context size, thinking, reasoning cap) and dispatch to other providers, usage logging. |
| `src/lib/providers.ts` | Adapters for OpenAI-compatible APIs, Anthropic and the Claude Code / Codex CLIs, with a shared contract (streaming, tool calls, JSON). |
| `src/lib/orchestrator.ts` | Agent loop and tools, team-graph delegation, consultation of first contacts, scoping/execution phases. |
| `src/lib/runs.ts` | Server-side run registry: runs survive page changes; clients re-attach with a snapshot. |
| `src/lib/taskrun.ts`, `planner.ts` | Board task runs with review, dependency chains, project planning into sprints. |
| `src/lib/machine.ts`, `modelLibrary.ts` | Hardware detection; model library (profiles, quality tier, memory and speed per machine, picks per role and backend). `node scripts/test-library.mjs` checks it. |
| `src/lib/modelCatalogSync.ts`, `modelCatalog.ts`, `modelCatalog.json` | Extended catalogue: sync of open-weight model metadata (Hugging Face Hub API, ollama.com library pages, vLLM's supported architectures; never weights), the snapshot shipped with the code and the resynced copy in the data folder that replaces it. `node scripts/sync-model-catalog.mjs` resyncs (`--snapshot` rewrites the committed file), `node scripts/test-catalog.mjs` checks parsers, merge, filters and picks. |
| `src/lib/tools.ts`, `mcp.ts`, `rag.ts` | Built-in tools, MCP client, chunking + embeddings + cosine search. |
| `src/lib/bench.ts`, `loadtest.ts` | Test bench (reference scenarios, hidden checks) and the load test built on it; `loadtest.ts` has no Next dependency (contract at the top of the file). Tests: `node scripts/test-loadtest.mjs`. |
| `src/lib/concurrency.ts`, `parallel.ts`, `parallelBench.ts` | Parallel mode: semaphores (provider calls, project agents), file claims and fan-out; settings, automatic limits and probe; parallelism sweep. No Next dependency. Tests: `node scripts/test-parallel.mjs`. |
| `src/lib/localOnly.ts` | 100 % local mode: target classification, engine hooks, agent process environment, compliance report. |
| `src/lib/team.ts`, `trace.ts` | Team graph model; shared run-trace format (one node per agent call). |
| `src/lib/locks.ts` | Run locks shared by every process on the database (web server, CLI). |
| `src/cli/` | The `millikin` command: one file per command group in `commands/`, standalone and HTTP backends in `core/`. |
| `src/components/` | React UI; the live graph and the team builder use React Flow. |
| `docs/` | This project’s website (GitHub Pages). |

Data lives in SQLite (`node:sqlite`, no native dependency) under `data/`; project files under `workspace/` or any folder you choose.
Both are git-ignored.

## Security notes

- By default the server listens on **127.0.0.1 only** and runs in single-user mode: stdio MCP servers and `run_command` execute local commands with your user.
- **Accounts** (Administration → create the admin account) turn on login for everyone: scrypt-hashed passwords, httpOnly session cookies, permissions checked on every API route, tools filtered per user.
- **Local network**: enable it in Administration → Access and credits, then start with `npm run dev:lan` (or `start:lan`). The script refuses to bind to `0.0.0.0` until an admin account exists, so every network request needs a session. The OpenAI-compatible proxy accepts network calls only when a proxy key is set.
- Provider keys and MCP headers are stored in plain text in the local SQLite database.
- File tools cannot leave the project folder; `run_command` is opt-in per agent.
- The CLI in standalone mode opens the database directly and acts without an account, like single-user mode (whoever can run it can read the database files anyway); with `--server` it goes through the accounts and permissions. Its session token is stored in `~/.config/millikin/credentials.json` (mode 600), and `setup vllm` only reads an API key from an environment variable or a masked prompt.
- The **100 % local mode** refuses non-local targets inside Millikin; complete network isolation needs an egress firewall on the machine ([guide](docs/local-gpu-vm.md)).

## Contributing

Work happens on `features/<name>` branches, merged into `main`. Issues, ideas and forks are welcome.

## License

[MIT](LICENSE) © 2026 Arthur Delerue — you can use, modify and fork Millikin freely, as long as you keep the copyright and license notice.
