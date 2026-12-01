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
"""
import argparse
import json
import os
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
PRESETS = {p["id"]: p for p in json.loads((HERE / "models.json").read_text())["presets"]}
MODELS_DIR = Path(os.environ.get("MODELS_DIR", Path.home() / "models")).expanduser()
HF_ENDPOINT = os.environ.get("HF_ENDPOINT", "https://huggingface.co").rstrip("/")
# Pinned versions (override with the environment variables): a vLLM release known to run on DGX hosts.
VLLM_IMAGE = os.environ.get("VLLM_IMAGE", "vllm/vllm-openai:v0.34.0")
LLAMA_CPP_REF = os.environ.get("LLAMA_CPP_REF", "b6500")
LLAMA_CPP_DIR = Path(os.environ.get("LLAMA_CPP_DIR", MODELS_DIR / ".llama.cpp")).expanduser()
# Weights, configs and tokenizers only: skips duplicate formats (.bin, .pth, original/, gguf).
WEIGHT_PATTERNS = ["*.safetensors", "*.json", "*.model", "*.tiktoken", "*.txt", "*.jinja", "*.py"]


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
    print("\nAny other Hugging Face repo id works too, e.g. `hfmodels.py info mistralai/Mistral-Small-3.2-24B-Instruct-2506`.")
    return 0


def cmd_info(a):
    repo, preset = resolve(a.model)
    info, files = repo_files(repo, a.revision)
    weights = selected(files, WEIGHT_PATTERNS)
    size = sum(s for _, s in weights) / 1e9
    card = info.get("cardData") or {}
    print(f"repo        {repo}  (revision {a.revision}, sha {info.get('sha', '?')[:12]})")
    print(f"licence     {card.get('license', '?')}{'  · gated: accept it on the model page' if info.get('gated') else ''}")
    print(f"download    {size:.1f} GB in {len(weights)} files (safetensors + configs + tokenizer)")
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
    repo, _ = resolve(a.model)
    _, files = repo_files(repo, a.revision)
    patterns = a.include or WEIGHT_PATTERNS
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


def serve_command(repo, preset, a):
    g = gpus()
    src = local_dir(repo)
    model_arg = "/models/" + src.name if src.exists() else repo
    tp = a.tp or tp_for(preset.get("vramGB") or 0, g)
    name = a.name or preset.get("id") or repo.split("/")[-1].lower()
    args = ["--model", model_arg, "--served-model-name", name, "--tensor-parallel-size", tp,
            "--pipeline-parallel-size", a.pp, "--max-model-len", a.max_len or preset.get("maxLen", 32768),
            "--gpu-memory-utilization", a.gpu_util, "--host", "0.0.0.0", "--port", a.port,
            "--enable-auto-tool-choice", "--tool-call-parser", a.tool_parser or tool_parser(repo)]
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
    if not a.print and port_in_use(a.port):
        die(f"port {a.port} is already in use, probably by a running vLLM server. Point Millikin at it as is "
            f"(check it with `smoke --url http://127.0.0.1:{a.port}/v1`), or serve this model on another port "
            f"and other GPUs: --port {a.port + 1} -- --device ... / CUDA_VISIBLE_DEVICES.")
    if not local_dir(repo).exists():
        print(f"note: no local copy in {local_dir(repo)}; vLLM will download {repo} itself on first start")
    cmd, name = serve_command(repo, preset, a)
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
                                       "VLLM_IMAGE, LLAMA_CPP_REF, LLAMA_CPP_DIR.")
    sub = p.add_subparsers(dest="cmd", required=True)

    sub.add_parser("doctor", help="check GPUs, disk, Docker/NVIDIA runtime, huggingface_hub, token")

    s = sub.add_parser("list", help="presets with size, GPU memory and whether they fit here")
    s.add_argument("--use", help="general, reasoning, code, vision, lead, builder")
    s.add_argument("--fits", action="store_true", help="only presets that fit in this machine's GPU memory")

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
    s.add_argument("--port", type=int, default=8000)
    s.add_argument("--max-len", type=int, help="context length (default from the preset, else 32768)")
    s.add_argument("--gpu-util", type=float, default=0.90)
    s.add_argument("--name", help="model name exposed by the API (default: preset id)")
    s.add_argument("--tool-parser", help="vLLM tool-call parser (default: guessed from the model family)")
    s.add_argument("--api-key", help="require this key on the API")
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
