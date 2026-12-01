#!/usr/bin/env python3
"""Download open-weight models from Hugging Face and serve them on NVIDIA GPUs for Millikin.

Two ways to run a model:
  serve  vLLM (recommended on DGX / multi-GPU): serves the Hugging Face weights as they are, split across
         GPUs (tensor parallel), behind an OpenAI-compatible API that Millikin uses as an "OpenAI-compatible"
         provider. No conversion step.
  gguf   llama.cpp + Ollama: converts the weights to GGUF, quantises them and registers an Ollama model.
         Useful to compare with the Ollama path or to run on a single GPU.

Only the standard library is needed to inspect models; downloading needs `huggingface_hub`
(pip install -U "huggingface_hub[hf_transfer]"). Run `hfmodels.py --help` or `hfmodels.py <command> --help`.
Besides the presets (models.json: vLLM settings), `list --catalog` and `info` read Millikin's extended model
catalogue (src/lib/modelCatalog.json, or the resynced copy in $MILLIKIN_DATA_DIR).
"""
import argparse
import json
import os
import re
import shlex
import shutil
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent.parent
PRESETS = {p["id"]: p for p in json.loads((HERE / "models.json").read_text())["presets"]}
MODELS_DIR = Path(os.environ.get("MODELS_DIR", Path.home() / "models")).expanduser()
HF_ENDPOINT = os.environ.get("HF_ENDPOINT", "https://huggingface.co").rstrip("/")
# Pinned versions (override with the environment variables): a vLLM release known to run on DGX hosts.
VLLM_IMAGE = os.environ.get("VLLM_IMAGE", "vllm/vllm-openai:v0.34.0")
LLAMA_CPP_REF = os.environ.get("LLAMA_CPP_REF", "b6500")
LLAMA_CPP_DIR = Path(os.environ.get("LLAMA_CPP_DIR", MODELS_DIR / ".llama.cpp")).expanduser()
# Weights, configs and tokenizers only: skips duplicate formats (.bin, .pth, original/, gguf).
WEIGHT_PATTERNS = ["*.safetensors", "*.json", "*.model", "*.tiktoken", "*.txt", "*.jinja", "*.py"]
CHAT_PORT, EMBED_PORT = 8000, 8001
# Pooling mode of vLLM for embedding models (vLLM docs, docs/models/pooling_models/README.md of v0.34.0:
# `--runner pooling`, plus `--convert embed` for models declared as causal LMs). Override with
# --pooling-args or VLLM_POOLING_ARGS if another vLLM version names them differently.
DEFAULT_POOLING_ARGS = ["--runner", "pooling"]


# ---------------------------------------------------------------- helpers

def die(msg, code=1):
    print(f"error: {msg}", file=sys.stderr)
    sys.exit(code)


def run(cmd, dry=False, **kw):
    print("$ " + " ".join(shlex.quote(str(c)) for c in cmd), flush=True)
    if dry:
        return 0
    return subprocess.run([str(c) for c in cmd], **kw).returncode


def ask(question, assume_yes):
    if assume_yes:
        return True
    if not sys.stdin.isatty():
        die("confirmation needed: run again with --yes")
    return input(f"{question} [y/N] ").strip().lower() in ("y", "yes", "o", "oui")


def resolve(model):
    """A preset id or a Hugging Face repo id -> (repo, preset or {})."""
    if model in PRESETS:
        return PRESETS[model]["repo"], PRESETS[model]
    if "/" not in model:
        die(f"unknown preset '{model}' (see `list`), or give a Hugging Face repo id like Qwen/Qwen3-32B")
    preset = next((p for p in PRESETS.values() if p["repo"] == model), {})
    return model, preset


def local_dir(repo):
    return MODELS_DIR / repo.replace("/", "--")


def hf_token():
    # Same lookup order as huggingface_hub; the value is never printed.
    if os.environ.get("HF_TOKEN"):
        return os.environ["HF_TOKEN"]
    f = Path(os.environ.get("HF_HOME", Path.home() / ".cache" / "huggingface")) / "token"
    return f.read_text().strip() if f.exists() else None


def ssl_context():
    # python.org builds on macOS ship without root certificates: fall back to certifi when it is installed.
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        return ssl.create_default_context()


def hf_api(path):
    req = urllib.request.Request(f"{HF_ENDPOINT}/api/{path}")
    token = hf_token()
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=30, context=ssl_context()) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            # The Hub also answers 401 for repos that do not exist, to avoid revealing private ones.
            die(f"{path}: refused ({e.code}). Check the repo id; for a gated or private model, accept its licence "
                "on the model page and set HF_TOKEN.")
        if e.code == 404:
            die(f"{path}: not found on {HF_ENDPOINT}")
        raise


def hf_api_soft(path):
    """hf_api without exiting: None when the Hub cannot be reached or refuses (offline host, gated repo)."""
    try:
        req = urllib.request.Request(f"{HF_ENDPOINT}/api/{path}")
        token = hf_token()
        if token:
            req.add_header("Authorization", f"Bearer {token}")
        with urllib.request.urlopen(req, timeout=30, context=ssl_context()) as r:
            return json.loads(r.read())
    except (urllib.error.URLError, OSError, ValueError):
        return None


# ---------------------------------------------------------------- Millikin's extended catalogue

_CATALOG = None


def catalog_file():
    """The resynced catalogue in the data folder, else the snapshot shipped with the code."""
    data = Path(os.environ.get("MILLIKIN_DATA_DIR") or REPO_ROOT / "data")
    for f in (data / "model-catalog.json", REPO_ROOT / "src" / "lib" / "modelCatalog.json"):
        if f.exists():
            return f
    return None


def catalog():
    global _CATALOG
    if _CATALOG is None:
        f = catalog_file()
        try:
            _CATALOG = json.loads(f.read_text())["models"] if f else []
        except (OSError, ValueError, KeyError):
            _CATALOG = []
    return _CATALOG


def catalog_entry(repo):
    """(model, source) of the catalogue that carries this Hugging Face repo, or (None, None)."""
    r = repo.lower()
    for m in catalog():
        for s in m.get("sources", []):
            if s.get("kind") == "huggingface" and s["repo"].lower() == r:
                return m, s
    return None, None


# ---------------------------------------------------------------- what a repo is

def chat_template(info):
    t = ((info.get("config") or {}).get("tokenizer_config") or {}).get("chat_template")
    return bool(t) or bool((info.get("config") or {}).get("chat_template_jinja"))


def custom_code(info):
    """The repo ships its own modelling code (config.auto_map or the custom_code tag)."""
    return bool((info.get("config") or {}).get("auto_map")) or "custom_code" in (info.get("tags") or [])


def is_embedding(repo, preset, info=None):
    entry, _ = catalog_entry(repo)
    tags = (info or {}).get("tags") or []
    return (preset.get("kind") == "embedding" or "embedding" in ((entry or {}).get("caps") or [])
            or (info or {}).get("pipeline_tag") in ("feature-extraction", "sentence-similarity")
            or "sentence-transformers" in tags)


def is_base_model(repo, info):
    """A pretrained model without chat tuning: its name says so, or it has neither chat template nor chat tag."""
    if re.search(r"(^|[-_.])base($|[-_.])", repo.split("/")[-1].lower()):
        return True
    tags = info.get("tags") or []
    if info.get("pipeline_tag") not in (None, "text-generation") or not tags:
        return False
    return not (chat_template(info) or "conversational" in tags or "mistral-common" in tags)


def precision(info):
    """Dominant dtype of the safetensors weights, with the quantisation method when there is one."""
    params = (info.get("safetensors") or {}).get("parameters") or {}
    top = max(params, key=params.get) if params else "?"
    q = ((info.get("config") or {}).get("quantization_config") or {}).get("quant_method")
    return f"{top} ({q})" if q else top


def moe(info):
    c = info.get("config") or {}
    per_tok = c.get("num_experts_per_tok")
    total = c.get("num_experts") or c.get("n_routed_experts") or c.get("num_local_experts")
    if not per_tok:
        return None
    return f"{per_tok} experts per token" + (f" of {total}" if total else "")


def repo_meta(repo, local=None):
    """Config and tags of a repo: the Hub when reachable, else the config.json of the local copy."""
    info = hf_api_soft(f"models/{repo}")
    if info:
        return info
    cfg = (local or local_dir(repo)) / "config.json"
    if cfg.exists():
        try:
            return {"config": json.loads(cfg.read_text()), "tags": []}
        except ValueError:
            pass
    return None


def matches(name, patterns):
    from fnmatch import fnmatch
    return any(fnmatch(name.split("/")[-1], p) for p in patterns) and not name.startswith("original/")


def skipped_patterns(files):
    """Duplicate weight formats to leave out: Mistral repos ship consolidated.safetensors next to the HF shards."""
    names = [n for n, _ in files]
    skip = ["original/*"]
    if any(n.startswith("model-") and n.endswith(".safetensors") for n in names):
        skip.append("consolidated*.safetensors")
    return skip


def selected(files, patterns):
    from fnmatch import fnmatch
    skip = skipped_patterns(files)
    return [(n, s) for n, s in files if matches(n, patterns) and not any(fnmatch(n, k) for k in skip)]


def repo_files(repo, revision="main"):
    info = hf_api(f"models/{repo}/revision/{revision}?blobs=true")
    files = [(s["rfilename"], s.get("size") or 0) for s in info.get("siblings", [])]
    return info, files


def gpus():
    """[(name, total MiB)] from nvidia-smi, or [] without NVIDIA GPUs."""
    if not shutil.which("nvidia-smi"):
        return []
    out = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
                         capture_output=True, text=True)
    if out.returncode != 0:
        return []
    rows = [l.split(",") for l in out.stdout.strip().splitlines() if l.strip()]
    return [(n.strip(), int(m)) for n, m in rows]


def free_gb(path):
    path = Path(path)
    while not path.exists():
        path = path.parent
    return shutil.disk_usage(path).free / 1e9


def tp_for(vram_needed_gb, gpu_list):
    """Smallest power-of-two GPU count whose memory holds the model (vLLM wants tp to divide the head count)."""
    if not gpu_list:
        return 1
    per = min(m for _, m in gpu_list) / 1024 * 0.9
    tp = 1
    while tp < len(gpu_list) and tp * per < vram_needed_gb:
        tp *= 2
    return min(tp, len(gpu_list))


# ---------------------------------------------------------------- commands

def cmd_doctor(a):
    ok = True
    g = gpus()
    if g:
        total = sum(m for _, m in g) / 1024
        print(f"GPUs        {len(g)} × {g[0][0]} ({g[0][1] / 1024:.0f} GiB each, {total:.0f} GiB total)")
    else:
        print("GPUs        none found (nvidia-smi missing or failing): `serve` and `gguf --cuda` need NVIDIA GPUs")
        ok = False
    print(f"Models dir  {MODELS_DIR}  ({free_gb(MODELS_DIR):.0f} GB free)")
    print(f"Python      {sys.version.split()[0]}")
    try:
        import huggingface_hub
        print(f"hf hub      {huggingface_hub.__version__}")
    except ImportError:
        print('hf hub      missing: pip install -U "huggingface_hub[hf_transfer]"  (needed for `download`)')
        ok = False
    print(f"HF token    {'set' if hf_token() else 'not set (needed for gated models such as Llama or Gemma)'}")
    docker = shutil.which("docker")
    if docker:
        rt = subprocess.run(["docker", "info", "--format", "{{json .Runtimes}}"], capture_output=True, text=True)
        nvidia = "nvidia" in rt.stdout
        print(f"Docker      yes, NVIDIA runtime {'found' if nvidia else 'NOT found (install nvidia-container-toolkit)'}")
        ok &= nvidia
    else:
        vllm = shutil.which("vllm")
        print(f"Docker      missing; vLLM in PATH: {'yes' if vllm else 'no'} (`serve` needs one of the two)")
        ok &= bool(vllm)
    print(f"Ollama      {'yes' if shutil.which('ollama') else 'no (only needed for `gguf`)'}")
    print(f"vLLM image  {VLLM_IMAGE}")
    return 0 if ok else 1


def cmd_list(a):
    g = gpus()
    total = sum(m for _, m in g) / 1024 if g else None
    if a.catalog:
        return list_catalog(a, total)
    if total:
        print(f"{len(g)} GPU(s), {total:.0f} GiB in total. 'fits' = enough GPU memory on this machine.\n")
    print(f"{'preset':22} {'size':>7} {'vram':>7}  {'fits':4}  {'params':24} repo")
    for p in PRESETS.values():
        if a.use and a.use not in p["uses"]:
            continue
        fits = "-" if total is None else ("yes" if p["vramGB"] <= total * 0.9 else "no")
        if a.fits and fits != "yes":
            continue
        gated = "  (gated)" if p["gated"] else ""
        print(f"{p['id']:22} {p['sizeGB']:>5}GB {p['vramGB']:>5}GB  {fits:4}  {p['params']:24} {p['repo']}{gated}")
    print("\nAny other Hugging Face repo id works too, e.g. `hfmodels.py info mistralai/Mistral-Small-3.2-24B-Instruct-2506`;")
    print("`list --catalog` searches Millikin's extended catalogue.")
    return 0


VLLM_FORMATS = ("bf16", "fp16", "fp32", "fp8", "nvfp4", "mxfp4", "awq", "gptq", "int8", "int4")


def list_catalog(a, total_gb):
    """Hugging Face repos of the extended catalogue that vLLM can serve, most downloaded first."""
    words = (a.search or "").lower().split()
    rows = []
    for m in catalog():
        hay = " ".join([m["name"], m.get("family", ""), m.get("publisher", "")] + [s.get("repo") or s.get("tag") for s in m["sources"]]).lower()
        if any(w not in hay for w in words):
            continue
        if a.use == "embedding" and "embedding" not in m.get("caps", []):
            continue
        for s in m["sources"]:
            if s.get("kind") != "huggingface" or s["format"] not in VLLM_FORMATS or s.get("vllm") is False:
                continue
            size = s.get("sizeGB")
            fits = "-" if total_gb is None or not size else ("yes" if size * 1.25 <= total_gb * 0.9 else "no")
            if a.fits and fits != "yes":
                continue
            rows.append((s.get("downloads") or 0, s, m, fits))
    rows.sort(key=lambda r: -r[0])
    f = catalog_file()
    print(f"catalogue: {f.relative_to(REPO_ROOT) if f and REPO_ROOT in f.parents else f or 'none'} · vLLM ✓ = architecture listed by vLLM, ? = unknown\n")
    print(f"{'repo':58} {'format':6} {'size':>7} {'params':>8}  {'vLLM':4}  {'fits':4}  licence")
    for _, s, m, fits in rows[:a.limit]:
        size = (f"{s['sizeGB']:.1f}GB" if s["sizeGB"] < 10 else f"{s['sizeGB']:.0f}GB") if s.get("sizeGB") else "?"
        total = m.get("totalParams") or m.get("params")
        params = f"{total:g}B" if total else "?"
        gated = " (gated)" if s.get("gated") else ""
        print(f"{s['repo'][:58]:58} {s['format']:6} {size:>7} {params:>8}  {'✓' if s.get('vllm') else '?':4}  {fits:4}  {m.get('license') or '?'}{gated}")
    print(f"\n{len(rows)} repo(s){f', first {a.limit} shown (--limit)' if len(rows) > a.limit else ''}.")
    return 0


def cmd_info(a):
    repo, preset = resolve(a.model)
    info, files = repo_files(repo, a.revision)
    weights = selected(files, WEIGHT_PATTERNS)
    size = sum(s for _, s in weights) / 1e9
    card = info.get("cardData") or {}
    config = info.get("config") or {}
    total = (info.get("safetensors") or {}).get("total")
    print(f"repo        {repo}  (revision {a.revision}, sha {info.get('sha', '?')[:12]})")
    print(f"licence     {card.get('license', '?')}{'  · gated: accept it on the model page' if info.get('gated') else ''}")
    print(f"download    {size:.1f} GB in {len(weights)} files (safetensors + configs + tokenizer)")
    arch = (config.get("architectures") or ["?"])[0]
    print(f"model       {arch} · model_type {config.get('model_type', '?')}" + (f" · {total / 1e9:.1f}B parameters" if total else ""))
    print(f"precision   {precision(info)}")
    if moe(info):
        print(f"MoE         {moe(info)}")
    entry, src = catalog_entry(repo)
    if entry:
        vllm = {True: "architecture supported by vLLM", False: "architecture NOT listed by vLLM (GGUF or unsupported)", None: "vLLM support unknown"}[src.get("vllm")]
        others = [s.get("repo") or s.get("tag") for s in entry["sources"] if s is not src]
        print(f"catalogue   {entry['name']} · {vllm}" + (f" · context {entry['ctx']}K" if entry.get("ctx") else ""))
        if others:
            print(f"            other sources: {', '.join(others[:6])}")
    if custom_code(info):
        print("warning     custom code: the repo ships its own Python modelling code (auto_map / custom_code).\n"
              "            vLLM may not have this architecture natively. Serving it needs `serve --trust-remote-code`,\n"
              "            which RUNS the repo's Python code: read it first. `-- --model-impl transformers` may help (slower).")
    if is_base_model(repo, info):
        print("warning     base model (not instruct/chat): no chat format and no reliable tool calls, so it suits\n"
              "            Millikin's agents poorly. Prefer the instruct variant when there is one.")
    if preset:
        print(f"preset      {preset['id']} · {preset['params']} · {preset['precision']} · ~{preset['vramGB']} GB GPU memory")
    g = gpus()
    need = preset.get("vramGB") or size * 1.25
    if g:
        print(f"this host   tensor parallel {tp_for(need, g)} of {len(g)} GPU(s) suggested")
    print(f"local copy  {local_dir(repo)}{'  (present)' if local_dir(repo).exists() else ''}")
    if a.files:
        for n, s in sorted(weights):
            print(f"  {s / 1e9:8.2f} GB  {n}")
    return 0


def cmd_download(a):
    repo, preset = resolve(a.model)
    _, files = repo_files(repo, a.revision)
    patterns = a.include or preset.get("include") or WEIGHT_PATTERNS
    size = sum(s for _, s in selected(files, patterns)) / 1e9
    dest = local_dir(repo)
    free = free_gb(MODELS_DIR)
    print(f"{repo} -> {dest}\n{size:.1f} GB to download (already present files are skipped), {free:.0f} GB free")
    if size > free * 0.95:
        die("not enough disk space (set MODELS_DIR to a bigger volume)")
    if a.dry_run or not ask(f"Download {size:.1f} GB from {HF_ENDPOINT}?", a.yes):
        return 0
    try:
        from huggingface_hub import snapshot_download
    except ImportError:
        die('huggingface_hub is missing: pip install -U "huggingface_hub[hf_transfer]"')
    try:
        import hf_transfer  # noqa: F401  (parallel downloads, much faster on big links)
        os.environ.setdefault("HF_HUB_ENABLE_HF_TRANSFER", "1")
    except ImportError:
        pass
    t = time.time()
    snapshot_download(repo_id=repo, revision=a.revision, local_dir=dest, allow_patterns=patterns,
                      ignore_patterns=skipped_patterns(files), max_workers=a.workers)
    (dest / ".hfmodels.json").write_text(json.dumps({"repo": repo, "revision": a.revision, "downloaded_at": time.time()}))
    print(f"done in {(time.time() - t) / 60:.1f} min")
    return 0


def pooling_args(preset, a):
    if a.pooling_args is not None:
        return shlex.split(a.pooling_args)
    if os.environ.get("VLLM_POOLING_ARGS") is not None:
        return shlex.split(os.environ["VLLM_POOLING_ARGS"])
    return preset.get("poolingArgs", DEFAULT_POOLING_ARGS)


def serve_command(repo, preset, a, kind="chat"):
    """kind: chat (tool-call parser), base (no parser: no reliable tool calls) or embedding (pooling runner, no parser)."""
    g = gpus()
    src = local_dir(repo)
    model_arg = "/models/" + src.name if src.exists() else repo
    tp = a.tp or tp_for(preset.get("vramGB") or 0, g)
    name = a.name or preset.get("id") or repo.split("/")[-1].lower()
    args = ["--model", model_arg, "--served-model-name", name, "--tensor-parallel-size", tp,
            "--pipeline-parallel-size", a.pp, "--max-model-len", a.max_len or preset.get("maxLen", 32768),
            "--gpu-memory-utilization", a.gpu_util, "--host", "0.0.0.0", "--port", a.port]
    if kind == "chat":
        args += ["--enable-auto-tool-choice", "--tool-call-parser", a.tool_parser or tool_parser(repo)]
    elif kind == "embedding":
        args += pooling_args(preset, a)
    if a.trust_remote_code:
        args += ["--trust-remote-code"]
    if a.api_key:
        args += ["--api-key", a.api_key]
    args += preset.get("vllmArgs", []) + a.extra
    if shutil.which("docker") and not a.no_docker:
        env = ["-e", "HF_TOKEN"] if hf_token() else []
        return ["docker", "run", "--rm", "--name", f"vllm-{name}", "--gpus", "all", "--ipc=host",
                "-p", f"{a.port}:{a.port}", "-v", f"{MODELS_DIR}:/models",
                "-v", f"{Path.home() / '.cache' / 'huggingface'}:/root/.cache/huggingface", *env,
                VLLM_IMAGE, *args], name
    # Without Docker: the vllm command of the current Python environment (model as positional argument).
    return ["vllm", "serve", str(src) if src.exists() else repo, *args[2:]], name


def tool_parser(repo):
    """vLLM's tool-call parser for the model family: Millikin agents rely on tool calls."""
    r = repo.lower()
    if "coder" in r and "qwen3" in r:
        return "qwen3_coder"
    if "qwen" in r:
        return "hermes"
    if "gpt-oss" in r:
        return "openai"
    if "llama" in r:
        return "llama3_json"
    if "glm-4.5" in r:
        return "glm45"
    if "deepseek-v3" in r:
        return "deepseek_v31" if "v3.1" in r else "deepseek_v3"
    if "kimi" in r:
        return "kimi_k2"
    if "mistral" in r or "devstral" in r:
        return "mistral"
    return "hermes"


def port_in_use(port):
    import socket
    with socket.socket() as sock:
        return sock.connect_ex(("127.0.0.1", port)) == 0


def cmd_serve(a):
    repo, preset = resolve(a.model)
    meta = repo_meta(repo)
    if meta is None:
        print("note: could not read the repo's config (Hub unreachable, no local copy): custom code and model kind not checked")
    meta = meta or {}
    kind = "embedding" if is_embedding(repo, preset, meta) else "base" if meta and is_base_model(repo, meta) else "chat"
    if a.port is None:
        a.port = EMBED_PORT if kind == "embedding" else CHAT_PORT
    if custom_code(meta) and not a.trust_remote_code:
        die(f"{repo} ships its own Python modelling code (auto_map / custom_code): vLLM may not support it natively.\n"
            "Serving it means running that code: read it on the model page first, then add --trust-remote-code\n"
            "(and possibly `-- --model-impl transformers`, slower).")
    if kind == "base":
        print(f"note: {repo} looks like a base model (not instruct/chat): served without a tool-call parser; "
              "Millikin's agents need chat and tool calls, prefer the instruct variant.")
    if not a.print and port_in_use(a.port):
        die(f"port {a.port} is already in use, probably by a running vLLM server. Point Millikin at it as is "
            f"(check it with `smoke --url http://127.0.0.1:{a.port}/v1`), or serve this model on another port "
            f"and other GPUs: --port {a.port + 1} -- --device ... / CUDA_VISIBLE_DEVICES.")
    if not local_dir(repo).exists():
        print(f"note: no local copy in {local_dir(repo)}; vLLM will download {repo} itself on first start")
    cmd, name = serve_command(repo, preset, a, kind)
    if kind == "embedding":
        print(f"\nMillikin: embedding model on port {a.port} (next to the chat server on {CHAT_PORT}): add an \"OpenAI-compatible\""
              f" provider with base URL http://<this-host>:{a.port}/v1 and pick \"{name}\" as the embedding model.\n")
    else:
        print(f"\nMillikin: add an \"OpenAI-compatible\" provider with base URL http://<this-host>:{a.port}/v1"
              f" and model \"{name}\"{' (and the API key)' if a.api_key else ''}.\n")
    return run(cmd, dry=a.print)


def cmd_smoke(a):
    """One chat request: checks the server answers and measures generation speed."""
    base = a.url.rstrip("/")
    headers = {"Content-Type": "application/json"}
    if a.api_key:
        headers["Authorization"] = f"Bearer {a.api_key}"
    with urllib.request.urlopen(urllib.request.Request(f"{base}/models", headers=headers), timeout=30) as r:
        models = [m["id"] for m in json.loads(r.read())["data"]]
    model = a.model or models[0]
    body = {"model": model, "max_tokens": a.tokens, "temperature": 0,
            "messages": [{"role": "user", "content": "Write a Python function that checks whether a string is a palindrome, then explain it."}]}
    t = time.time()
    req = urllib.request.Request(f"{base}/chat/completions", data=json.dumps(body).encode(), headers=headers)
    with urllib.request.urlopen(req, timeout=600) as r:
        out = json.loads(r.read())
    dt = time.time() - t
    u = out.get("usage", {})
    n = u.get("completion_tokens", 0)
    print(f"model       {model}  (served: {', '.join(models)})")
    print(f"tokens      {u.get('prompt_tokens', '?')} prompt, {n} completion in {dt:.1f} s -> {n / dt:.1f} tok/s (one request, latency included)")
    print("answer      " + (out["choices"][0]["message"].get("content") or "")[:200].replace("\n", " ") + "…")
    return 0


def cmd_gguf(a):
    repo, preset = resolve(a.model)
    src = local_dir(repo)
    if not src.exists() and not a.dry_run:
        die(f"download the model first: hfmodels.py download {a.model}")
    name = a.ollama_name or f"{(preset.get('id') or repo.split('/')[-1]).lower()}:{a.quant.lower()}"
    out_dir = MODELS_DIR / "gguf"
    f16 = out_dir / f"{src.name}-f16.gguf"
    quant = out_dir / f"{src.name}-{a.quant}.gguf"
    py = sys.executable
    steps = []
    if not (LLAMA_CPP_DIR / "build" / "bin" / "llama-quantize").exists():
        steps += [["git", "clone", "--depth", "1", "--branch", LLAMA_CPP_REF, "https://github.com/ggml-org/llama.cpp", LLAMA_CPP_DIR],
                  [py, "-m", "pip", "install", "-r", LLAMA_CPP_DIR / "requirements" / "requirements-convert_hf_to_gguf.txt"],
                  ["cmake", "-S", LLAMA_CPP_DIR, "-B", LLAMA_CPP_DIR / "build", f"-DGGML_CUDA={'ON' if a.cuda else 'OFF'}", "-DCMAKE_BUILD_TYPE=Release"],
                  ["cmake", "--build", LLAMA_CPP_DIR / "build", "--config", "Release", "-j", os.cpu_count() or 4, "--target", "llama-quantize"]]
    steps += [[py, LLAMA_CPP_DIR / "convert_hf_to_gguf.py", src, "--outtype", "f16", "--outfile", f16],
              [LLAMA_CPP_DIR / "build" / "bin" / "llama-quantize", f16, quant, a.quant]]
    print(f"{repo} -> {quant} -> ollama model \"{name}\"")
    if not a.dry_run:
        out_dir.mkdir(parents=True, exist_ok=True)
        need = sum(p.stat().st_size for p in src.glob("*.safetensors")) / 1e9 * 1.6
        if need > free_gb(out_dir):
            die(f"about {need:.0f} GB free needed for the f16 + quantised files")
    for s in steps:
        if run(s, dry=a.dry_run) != 0:
            die("step failed")
    modelfile = out_dir / f"{src.name}-{a.quant}.Modelfile"
    if not a.dry_run:
        modelfile.write_text(f"FROM {quant}\nPARAMETER num_ctx {a.num_ctx}\n")
        if not a.keep_f16:
            f16.unlink(missing_ok=True)
    if shutil.which("ollama") or a.dry_run:
        return run(["ollama", "create", name, "-f", modelfile], dry=a.dry_run)
    print(f"Ollama not found: register it later with `ollama create {name} -f {modelfile}`")
    return 0


# ---------------------------------------------------------------- CLI

def main():
    p = argparse.ArgumentParser(prog="hfmodels.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter,
                                epilog="Environment: MODELS_DIR (default ~/models), HF_TOKEN (gated models), HF_ENDPOINT, "
                                       "VLLM_IMAGE, VLLM_POOLING_ARGS, LLAMA_CPP_REF, LLAMA_CPP_DIR, MILLIKIN_DATA_DIR.")
    sub = p.add_subparsers(dest="cmd", required=True)

    sub.add_parser("doctor", help="check GPUs, disk, Docker/NVIDIA runtime, huggingface_hub, token")

    s = sub.add_parser("list", help="presets with size, GPU memory and whether they fit here")
    s.add_argument("--use", help="general, reasoning, code, vision, embedding, lead, builder")
    s.add_argument("--fits", action="store_true", help="only presets that fit in this machine's GPU memory")
    s.add_argument("--catalog", action="store_true", help="search Millikin's extended catalogue instead of the presets")
    s.add_argument("--search", help="with --catalog: words to find in the repo, family or publisher")
    s.add_argument("--limit", type=int, default=40, help="with --catalog: rows shown (default 40)")

    s = sub.add_parser("info", help="size, licence, gating and suggested GPU split of a preset or repo")
    s.add_argument("model")
    s.add_argument("--revision", default="main")
    s.add_argument("--files", action="store_true", help="list the files that would be downloaded")

    s = sub.add_parser("download", help="download the weights to $MODELS_DIR (resumable)")
    s.add_argument("model")
    s.add_argument("--revision", default="main")
    s.add_argument("--include", nargs="+", help=f"file patterns (default: {' '.join(WEIGHT_PATTERNS)})")
    s.add_argument("--workers", type=int, default=8)
    s.add_argument("--yes", action="store_true", help="no confirmation")
    s.add_argument("--dry-run", action="store_true", help="show size and destination only")

    s = sub.add_parser("serve", help="serve with vLLM (OpenAI-compatible API), split across GPUs")
    s.add_argument("model")
    s.add_argument("--tp", type=int, help="tensor parallel size (default: smallest GPU count that holds the model)")
    s.add_argument("--pp", type=int, default=1, help="pipeline parallel size (>1 = several nodes, see README)")
    s.add_argument("--port", type=int, help=f"default {CHAT_PORT}, {EMBED_PORT} for an embedding model (both can run side by side)")
    s.add_argument("--max-len", type=int, help="context length (default from the preset, else 32768)")
    s.add_argument("--gpu-util", type=float, default=0.90)
    s.add_argument("--name", help="model name exposed by the API (default: preset id)")
    s.add_argument("--tool-parser", help="vLLM tool-call parser (default: guessed from the model family)")
    s.add_argument("--api-key", help="require this key on the API")
    s.add_argument("--trust-remote-code", action="store_true",
                   help="allow a repo with its own Python modelling code (it runs that code: read it first)")
    s.add_argument("--pooling-args", help=f"embedding models: vLLM pooling options (default: preset, VLLM_POOLING_ARGS, "
                                          f"else \"{' '.join(DEFAULT_POOLING_ARGS)}\")")
    s.add_argument("--no-docker", action="store_true", help="use the vllm command of this Python environment")
    s.add_argument("--print", action="store_true", help="print the command without running it")
    s.epilog = "Arguments after -- go to vLLM unchanged, e.g. `serve qwen3-32b -- --enable-prefix-caching`."

    s = sub.add_parser("smoke", help="one request to a running server: answers? how fast?")
    s.add_argument("--url", default="http://127.0.0.1:8000/v1")
    s.add_argument("--model")
    s.add_argument("--tokens", type=int, default=400)
    s.add_argument("--api-key")

    s = sub.add_parser("gguf", help="convert to GGUF, quantise and register in Ollama (llama.cpp)")
    s.add_argument("model")
    s.add_argument("--quant", default="Q4_K_M", help="Q4_K_M, Q5_K_M, Q6_K, Q8_0…")
    s.add_argument("--ollama-name")
    s.add_argument("--num-ctx", type=int, default=16384)
    s.add_argument("--cuda", action=argparse.BooleanOptionalAction, default=True, help="build llama.cpp with CUDA")
    s.add_argument("--keep-f16", action="store_true", help="keep the intermediate f16 GGUF")
    s.add_argument("--dry-run", action="store_true", help="print the steps without running them")

    argv = sys.argv[1:]
    extra = argv[argv.index("--") + 1:] if "--" in argv else []
    a = p.parse_args(argv[:len(argv) - len(extra) - 1] if extra or "--" in argv else argv)
    a.extra = extra
    return {"doctor": cmd_doctor, "list": cmd_list, "info": cmd_info, "download": cmd_download,
            "serve": cmd_serve, "smoke": cmd_smoke, "gguf": cmd_gguf}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main())
