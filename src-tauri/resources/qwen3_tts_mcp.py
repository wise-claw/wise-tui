# /// script
# requires-python = ">=3.10,<3.13"
# dependencies = ["mcp>=1.12,<2", "qwen-tts==0.1.1", "soundfile>=0.12", "modelscope>=1.20,<2"]
# ///
"""Local Qwen3-TTS MCP adapter. Model loading is deferred until synthesis."""
import contextlib
import os
import sys
import uuid
from pathlib import Path

from mcp.server.fastmcp import FastMCP

server = FastMCP("Wise 本地语音")
_model = None
MODEL_NAMES = {
    "0.6b": "Qwen3-TTS-12Hz-0.6B-CustomVoice",
    "1.7b": "Qwen3-TTS-12Hz-1.7B-CustomVoice",
}


def selected_model():
    requested = os.environ.get("WISE_TTS_MODEL", "auto").lower().strip()
    if requested != "auto":
        if requested not in MODEL_NAMES:
            raise ValueError("WISE_TTS_MODEL 须为 auto、0.6b 或 1.7b。")
        return requested
    try:
        total_memory = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")
    except (AttributeError, OSError, ValueError):
        total_memory = 0
    return "1.7b" if total_memory >= 16 * 1024**3 else "0.6b"


def resolve_model_path():
    from modelscope import snapshot_download

    model_name = MODEL_NAMES[selected_model()]
    directory = Path.home() / ".wise" / "models" / model_name
    marker = directory / ".wise-download-complete"
    required = ["config.json", "model.safetensors", "speech_tokenizer/config.json", "speech_tokenizer/model.safetensors"]
    if marker.is_file() and all((directory / name).is_file() for name in required):
        return str(directory)
    directory.mkdir(parents=True, exist_ok=True)
    snapshot_download(f"Qwen/{model_name}", local_dir=str(directory))
    if not all((directory / name).is_file() for name in required):
        raise RuntimeError("ModelScope 模型文件不完整，请检查网络后重试。")
    marker.write_text("完整下载\n", encoding="utf-8")
    return str(directory)


def load_model():
    global _model
    if _model is None:
        # Libraries sometimes write diagnostics to stdout, which is reserved for MCP.
        with contextlib.redirect_stdout(sys.stderr):
            import torch
            from qwen_tts import Qwen3TTSModel

            device = "cuda:0" if torch.cuda.is_available() else "cpu"
            dtype = torch.bfloat16 if device.startswith("cuda") else torch.float32
            _model = Qwen3TTSModel.from_pretrained(
                resolve_model_path(),
                device_map=device,
                dtype=dtype,
                local_files_only=True,
            )
    return _model


@server.tool()
def generate_speech(text: str, speaker: str = "Vivian", language: str = "Auto") -> str:
    """Generate speech locally as a WAV file. Chinese voices include Vivian and Serena.

    The first call downloads the Qwen3-TTS model from ModelScope. Returns an absolute artifact path
    and a Markdown audio link; include that link in the final answer so Wise can show its player.
    """
    text = text.strip()
    if not text or len(text) > 2000:
        raise ValueError("文本须为 1 到 2000 个字符，请将长文本分段。")
    output_dir = Path(os.environ["WISE_TTS_OUTPUT_DIR"]).expanduser()
    if not output_dir.is_absolute() or not output_dir.is_dir():
        raise ValueError("WISE_TTS_OUTPUT_DIR 必须是已存在的绝对目录。")
    import soundfile as sf

    with contextlib.redirect_stdout(sys.stderr):
        model = load_model()
        wavs, sample_rate = model.generate_custom_voice(text=text, speaker=speaker, language=language)
        path = output_dir / f"wise-speech-{uuid.uuid4().hex}.wav"
        sf.write(str(path), wavs[0], sample_rate)
    return f"语音已生成：{path}\n\n![播放语音](<{path}>)"


if __name__ == "__main__":
    server.run(transport="stdio")
