# Open-weight models from Hugging Face on NVIDIA GPUs

`hfmodels.py` downloads open-weight models from Hugging Face and serves them for Millikin on NVIDIA machines
(DGX or any multi-GPU Linux host). It needs Python 3.9+, and for downloads `huggingface_hub`:

```bash
pip install -U "huggingface_hub[hf_transfer]"
export MODELS_DIR=/raid/models          # a big volume: default is ~/models
export HF_TOKEN=hf_...                  # only for gated models (Llama, Gemma…): accept the licence on the model page first
python3 scripts/hf-models/hfmodels.py doctor
```

## Two ways to run a model

| | `serve` (vLLM) | `gguf` (llama.cpp + Ollama) |
|---|---|---|
| Weights | Hugging Face safetensors as they are | converted to GGUF, then quantised |
| GPUs | split across GPUs (tensor / pipeline parallel) | one machine, Ollama decides |
| Throughput | high: continuous batching, many agents at once | lower, but same path as on a laptop |
| In Millikin | "OpenAI-compatible" provider | "Ollama" or "Ollama distant" provider |

On a DGX, use `serve`: Millikin's teams send many requests in parallel, which is exactly what vLLM is built for.

## Commands

```bash
hfmodels.py list [--fits] [--use code]       # presets: size, GPU memory, fits on this host?
hfmodels.py info <preset|repo> [--files]     # real size, licence, gating, suggested GPU split
hfmodels.py download <preset|repo> [--yes]   # resumable, asks before downloading (shows the size)
hfmodels.py serve <preset|repo> [--tp 8] [--port 8000] [--api-key KEY] [--print] [-- <vLLM args>]
hfmodels.py smoke [--url http://host:8000/v1] # one request: answers? tokens/s?
hfmodels.py gguf <preset|repo> [--quant Q4_K_M] [--ollama-name name:tag]
```

Any Hugging Face repo id works where a preset is expected; presets (`models.json`) only add defaults
(context length, GPU memory estimate, extra vLLM arguments). `serve` runs the pinned `vllm/vllm-openai`
Docker image when Docker and the NVIDIA container runtime are present, otherwise the `vllm` command of the
current Python environment (`--no-docker`). It picks the tool-call parser of the model family, because
Millikin's agents work through tool calls; override it with `--tool-parser`.

## A vLLM server is already running

Nothing to install for Millikin: add the **vLLM (GPU)** provider with that server's URL and check it first:

```bash
hfmodels.py smoke --url http://<host>:8000/v1      # lists the served model and measures one request
```

`serve` refuses a port that is already taken; give another one (and other GPUs) to run a second model.

## Typical session on a DGX (8 GPUs)

```bash
hfmodels.py list --fits
hfmodels.py download qwen3-235b-a22b-fp8
hfmodels.py serve qwen3-235b-a22b-fp8 --tp 8 --api-key change-me      # leaves the server in the foreground
hfmodels.py smoke --url http://127.0.0.1:8000/v1 --api-key change-me   # from another shell
```

Then in Millikin: **Providers → OpenAI-compatible (vLLM)**, base URL `http://<dgx>:8000/v1`, the API key, and
the model name printed by `serve`. Several models can run side by side on different ports and GPU sets
(`CUDA_VISIBLE_DEVICES` / `-- --device`), e.g. a large lead model and a fast coder for the builders.

## Several DGX nodes

Within one node, tensor parallelism (`--tp`) is enough up to the node's GPU memory. Beyond (Kimi K2,
DeepSeek V3.1 in bf16…), vLLM spreads a model over nodes with a Ray cluster and pipeline parallelism:
start Ray on every node with the same vLLM image (see vLLM's *distributed serving* guide and its
`run_cluster.sh`), then on the head node:

```bash
hfmodels.py serve deepseek-v3.1 --tp 8 --pp 2      # 2 nodes × 8 GPUs
```

The weights must be at the same path on every node (shared storage, or `download` on each one).

## Measuring

`smoke` checks one request. For real figures use Millikin's load test, which runs whole projects with
teams of 3, 5 and 8 agents against the provider you configured.
