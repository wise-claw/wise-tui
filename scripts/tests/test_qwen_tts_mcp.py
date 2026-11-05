import importlib.util
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch


class FakeFastMCP:
    def __init__(self, name):
        self.name = name

    def tool(self):
        return lambda function: function


mcp = types.ModuleType("mcp")
mcp_server = types.ModuleType("mcp.server")
fastmcp = types.ModuleType("mcp.server.fastmcp")
fastmcp.FastMCP = FakeFastMCP
with patch.dict(sys.modules, {"mcp": mcp, "mcp.server": mcp_server, "mcp.server.fastmcp": fastmcp}):
    spec = importlib.util.spec_from_file_location("wise_qwen_tts", Path(__file__).resolve().parents[2] / "src-tauri/resources/qwen3_tts_mcp.py")
    adapter = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(adapter)


class QwenAdapterTest(unittest.TestCase):
    def test_generate_returns_unique_wav_path_in_configured_directory(self):
        calls = []
        soundfile = types.SimpleNamespace(write=lambda path, audio, rate: calls.append((path, audio, rate)))
        model = types.SimpleNamespace(generate_custom_voice=lambda **kwargs: (["samples"], 24000))
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"WISE_TTS_OUTPUT_DIR": directory}), patch.dict(sys.modules, {"soundfile": soundfile}), patch.object(adapter, "load_model", return_value=model):
            result = adapter.generate_speech("你好")
            path = Path(calls[0][0])
            self.assertEqual(path.parent, Path(directory))
            self.assertEqual(path.suffix, ".wav")
            self.assertIn(str(path), result)
            self.assertIn(f"![播放语音](<{path}>)", result)
            self.assertEqual(calls[0][1:], ("samples", 24000))

    def test_selects_larger_model_for_sufficient_memory_and_allows_override(self):
        with patch.dict(os.environ, {"WISE_TTS_MODEL": "auto"}), patch.object(adapter.os, "sysconf", side_effect=lambda key: 4096 if key == "SC_PAGE_SIZE" else 24 * 1024**3 // 4096):
            self.assertEqual(adapter.selected_model(), "1.7b")
        with patch.dict(os.environ, {"WISE_TTS_MODEL": "0.6b"}):
            self.assertEqual(adapter.selected_model(), "0.6b")

    def test_modelscope_download_and_complete_cache_work_offline(self):
        calls = []
        required = ["config.json", "model.safetensors", "speech_tokenizer/config.json", "speech_tokenizer/model.safetensors"]
        def download(model_id, local_dir):
            calls.append(model_id)
            for name in required:
                path = Path(local_dir) / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("fixture")
            return local_dir
        with tempfile.TemporaryDirectory() as home, patch.object(adapter.Path, "home", return_value=Path(home)), patch.dict(os.environ, {"WISE_TTS_MODEL": "1.7b"}), patch.dict(sys.modules, {"modelscope": types.SimpleNamespace(snapshot_download=download)}):
            path = adapter.resolve_model_path()
            self.assertEqual(calls, ["Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice"])
            self.assertTrue(Path(path, ".wise-download-complete").is_file())
            adapter.resolve_model_path()
            self.assertEqual(len(calls), 1)
            Path(path, "speech_tokenizer/model.safetensors").unlink()
            adapter.resolve_model_path()
            self.assertEqual(len(calls), 2)

    def test_rejects_empty_or_excessive_text_before_loading(self):
        with patch.object(adapter, "load_model", side_effect=AssertionError("must not load")):
            for text in (" ", "字" * 2001):
                with self.assertRaises(ValueError):
                    adapter.generate_speech(text)


if __name__ == "__main__":
    unittest.main()
