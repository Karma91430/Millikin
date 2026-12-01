#!/usr/bin/env python3
"""Offline checks of hfmodels.py: repo facts and warnings (custom code, base model, MoE), `serve` arguments for
chat / base / embedding models, `list --catalog`. The Hub is replaced by a recorded answer (fixtures/), nothing is
downloaded and no server is started. Usage: python3 scripts/hf-models/test_hfmodels.py"""
import contextlib
import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True  # no __pycache__ next to the script

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("hfmodels", HERE / "hfmodels.py")
hf = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hf)

# Recorded from https://huggingface.co/api/models/InfiX-ai/InfiX-V1-base/revision/main?blobs=true (trimmed).
INFIX = json.loads((HERE / "fixtures" / "infix-v1-base.json").read_text())
QWEN_EMBED = {"id": "Qwen/Qwen3-Embedding-0.6B", "pipeline_tag": "feature-extraction", "tags": ["sentence-transformers", "safetensors"],
              "config": {"architectures": ["Qwen3ForCausalLM"], "model_type": "qwen3"}, "safetensors": {"parameters": {"BF16": 595776512}, "total": 595776512}}
QWEN_CHAT = {"id": "Qwen/Qwen3-32B", "pipeline_tag": "text-generation", "tags": ["safetensors", "conversational"],
             "config": {"architectures": ["Qwen3ForCausalLM"], "model_type": "qwen3", "tokenizer_config": {"chat_template": "{% if tools %}…"}}}
ANSWERS = {"InfiX-ai/InfiX-V1-base": INFIX, "Qwen/Qwen3-Embedding-0.6B": QWEN_EMBED, "Qwen/Qwen3-32B": QWEN_CHAT}


def answer(path):
    for repo, info in ANSWERS.items():
        if path.startswith(f"models/{repo}"):
            return info
    return None


hf.hf_api = lambda path: answer(path) or hf.die(f"{path}: not found")
hf.hf_api_soft = answer
hf.gpus = lambda: []


def run(*argv):
    """(exit code, output) of `hfmodels.py argv`; die() exits with 1."""
    out = io.StringIO()
    old = hf.sys.argv
    hf.sys.argv = ["hfmodels.py", *argv]
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = hf.main()
    except SystemExit as e:
        code = e.code
    finally:
        hf.sys.argv = old
    return code, out.getvalue()


class RepoFacts(unittest.TestCase):
    def test_custom_code_and_base(self):
        self.assertTrue(hf.custom_code(INFIX))
        self.assertTrue(hf.is_base_model("InfiX-ai/InfiX-V1-base", INFIX))
        self.assertFalse(hf.custom_code(QWEN_CHAT))
        self.assertFalse(hf.is_base_model("Qwen/Qwen3-32B", QWEN_CHAT))
        self.assertEqual(hf.moe(INFIX), "13 experts per token")
        self.assertEqual(hf.precision(INFIX), "BF16")

    def test_info(self):
        code, out = run("info", "InfiX-ai/InfiX-V1-base")
        self.assertEqual(code, 0, out)
        for expected in ("InfixV1ForCausalLM", "model_type infix_v1", "210.6B parameters", "licence     mit", "MoE         13 experts per token",
                         "custom code", "--trust-remote-code", "base model (not instruct/chat)"):
            self.assertIn(expected, out)
        self.assertRegex(out, r"download    421\.\d GB")


class Serve(unittest.TestCase):
    def test_custom_code_needs_explicit_trust(self):
        code, out = run("serve", "InfiX-ai/InfiX-V1-base", "--print", "--no-docker")
        self.assertEqual(code, 1)
        self.assertIn("--trust-remote-code", out)
        self.assertNotIn("$ vllm", out)

    def test_trusted_base_model_has_no_tool_parser(self):
        code, out = run("serve", "InfiX-ai/InfiX-V1-base", "--print", "--no-docker", "--trust-remote-code")
        self.assertEqual(code, 0, out)
        cmd = next(line for line in out.splitlines() if line.startswith("$ vllm"))
        self.assertIn("--trust-remote-code", cmd)
        self.assertNotIn("--tool-call-parser", cmd)
        self.assertIn("--port 8000", cmd)

    def test_chat_model_keeps_parser_and_never_trusts_by_itself(self):
        code, out = run("serve", "qwen3-32b", "--print", "--no-docker")
        cmd = next(line for line in out.splitlines() if line.startswith("$ vllm"))
        self.assertEqual(code, 0, out)
        self.assertIn("--tool-call-parser hermes", cmd)
        self.assertNotIn("--trust-remote-code", cmd)

    def test_embedding_preset(self):
        code, out = run("serve", "qwen3-embedding-0.6b", "--print", "--no-docker")
        cmd = next(line for line in out.splitlines() if line.startswith("$ vllm"))
        self.assertEqual(code, 0, out)
        self.assertIn("--port 8001", cmd)
        self.assertIn("--runner pooling --convert embed", cmd)
        self.assertNotIn("--tool-call-parser", cmd)
        self.assertNotIn("--enable-auto-tool-choice", cmd)

    def test_pooling_args_override(self):
        code, out = run("serve", "qwen3-embedding-0.6b", "--print", "--no-docker", "--pooling-args", "--task embed", "--port", "9001")
        cmd = next(line for line in out.splitlines() if line.startswith("$ vllm"))
        self.assertIn("--task embed", cmd)
        self.assertNotIn("--runner", cmd)
        self.assertIn("--port 9001", cmd)


class Catalogue(unittest.TestCase):
    def test_list_catalog(self):
        models = [{"name": "qwen3-embedding:0.6b", "family": "Qwen3 Embedding", "publisher": "Qwen", "params": 0.6, "caps": ["embedding"], "license": "apache-2.0",
                   "sources": [{"kind": "ollama", "tag": "qwen3-embedding:0.6b", "sizeGB": 0.64},
                               {"kind": "huggingface", "repo": "Qwen/Qwen3-Embedding-0.6B", "format": "bf16", "sizeGB": 1.2, "downloads": 5, "vllm": True},
                               {"kind": "huggingface", "repo": "Qwen/Qwen3-Embedding-0.6B-GGUF", "format": "gguf", "vllm": False}]},
                  {"name": "Qwen/Qwen3-32B", "family": "Qwen3", "publisher": "Qwen", "params": 32.8, "caps": ["tools"], "sources": [
                      {"kind": "huggingface", "repo": "Qwen/Qwen3-32B", "format": "bf16", "sizeGB": 65.5, "downloads": 9, "vllm": True}]}]
        with tempfile.TemporaryDirectory() as d:
            Path(d, "model-catalog.json").write_text(json.dumps({"version": 1, "models": models}))
            old, hf._CATALOG = os.environ.get("MILLIKIN_DATA_DIR"), None
            os.environ["MILLIKIN_DATA_DIR"] = d
            try:
                code, out = run("list", "--catalog", "--use", "embedding")
                self.assertEqual(code, 0, out)
                self.assertIn("Qwen/Qwen3-Embedding-0.6B", out)
                self.assertNotIn("GGUF", out)  # llama.cpp only
                self.assertNotIn("Qwen/Qwen3-32B ", out)
                self.assertEqual(hf.catalog_entry("qwen/qwen3-embedding-0.6b")[0]["name"], "qwen3-embedding:0.6b")
                self.assertTrue(hf.is_embedding("Qwen/Qwen3-Embedding-0.6B", {}))
            finally:
                hf._CATALOG = None
                if old is None:
                    os.environ.pop("MILLIKIN_DATA_DIR")
                else:
                    os.environ["MILLIKIN_DATA_DIR"] = old


if __name__ == "__main__":
    unittest.main(verbosity=1)
