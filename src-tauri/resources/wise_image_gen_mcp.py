# /// script
# requires-python = ">=3.10,<3.14"
# dependencies = ["mcp>=1.12,<2"]
# ///
"""Wise image generation MCP adapter.

Calls an OpenAI-compatible ``/images/generations`` endpoint (OpenAI, DashScope
compatible-mode, SiliconFlow, etc.), saves the result into the session workspace
and returns a Markdown image link that Wise renders as an inline image card.
Only the standard library is used for HTTP so the adapter stays dependency-light.
"""
import base64
import json
import os
import re
import sys
import urllib.error
import urllib.request
import uuid
from pathlib import Path

from mcp.server.fastmcp import FastMCP

server = FastMCP("Wise 图片生成")

ALLOWED_SIZES = {
    "1024x1024", "1536x1024", "1024x1536", "1792x1024", "1024x1792",
    "512x512", "256x256", "auto",
}
ALLOWED_QUALITY = {"auto", "low", "medium", "high", "standard", "hd"}


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


def _download(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "Wise-ImageGen/1.0"})
    with urllib.request.urlopen(request, timeout=300) as response:
        return response.read()


def _request_image(prompt: str, size: str, quality: str, n: int) -> list:
    api_key = _env("WISE_IMAGE_API_KEY")
    if not api_key:
        raise ValueError("未配置 WISE_IMAGE_API_KEY，请在 MCP 环境变量中填写图片服务的 API Key。")
    base = _env("WISE_IMAGE_API_BASE", "https://api.openai.com/v1").rstrip("/")
    model = _env("WISE_IMAGE_MODEL", "gpt-image-1")
    payload = {"model": model, "prompt": prompt, "n": n, "size": size}
    # gpt-image-* 始终返回 b64_json 且不接受 response_format；其余模型显式请求 base64。
    if not model.lower().startswith("gpt-image"):
        payload["response_format"] = "b64_json"
        if quality not in {"auto", "low", "medium", "high"}:
            payload["quality"] = quality
    elif quality != "auto":
        payload["quality"] = quality
    body = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        f"{base}/images/generations",
        data=body,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "User-Agent": "Wise-ImageGen/1.0",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=300) as response:
            result = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:500]
        raise RuntimeError(f"图片服务返回 {exc.code}：{detail}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"无法连接图片服务（{base}）：{exc.reason}") from exc
    data = result.get("data")
    if not isinstance(data, list) or not data:
        raise RuntimeError(f"图片服务未返回有效结果：{json.dumps(result)[:300]}")
    return data


@server.tool()
def generate_image(prompt: str, size: str = "1024x1024", quality: str = "auto", n: int = 1) -> str:
    """Generate an image from a text prompt and save it into the session workspace.

    Returns the absolute artifact path plus a Markdown image link; include that
    link in the final answer so Wise shows the image inline. ``size`` may be
    1024x1024 / 1536x1024 / 1024x1536 / 1792x1024 / 1024x1792 / auto.
    ``quality`` may be auto / low / medium / high / standard / hd. ``n`` is 1-4.
    """
    prompt = prompt.strip()
    if not prompt or len(prompt) > 4000:
        raise ValueError("提示词须为 1 到 4000 个字符。")
    if size not in ALLOWED_SIZES:
        raise ValueError(f"size 须为 {', '.join(sorted(ALLOWED_SIZES))} 之一。")
    if quality not in ALLOWED_QUALITY:
        raise ValueError(f"quality 须为 {', '.join(sorted(ALLOWED_QUALITY))} 之一。")
    if not isinstance(n, int) or n < 1 or n > 4:
        raise ValueError("n 须为 1 到 4 的整数。")
    output_dir = Path(_env("WISE_IMAGE_OUTPUT_DIR")).expanduser()
    if not output_dir.is_absolute() or not output_dir.is_dir():
        raise ValueError("WISE_IMAGE_OUTPUT_DIR 必须是已存在的绝对目录（建议选择当前仓库）。")

    data = _request_image(prompt, size, quality, n)
    lines = []
    clean = re.sub(r"[\[\]\r\n]+", " ", prompt).strip() or "生成的图片"
    caption = clean if len(clean) <= 60 else clean[:57] + "…"
    for index, item in enumerate(data):
        raw = item.get("b64_json")
        if raw:
            content = base64.b64decode(raw)
        elif item.get("url"):
            content = _download(item["url"])
        else:
            raise RuntimeError("图片结果既无 b64_json 也无 url，无法保存。")
        suffix = f"-{index + 1}" if len(data) > 1 else ""
        path = output_dir / f"wise-image-{uuid.uuid4().hex}{suffix}.png"
        path.write_bytes(content)
        lines.append(f"![{caption}](<{path}>)")
    paths = "\n".join(lines)
    return f"图片已生成（{len(data)} 张）：\n\n{paths}"


if __name__ == "__main__":
    # 诊断信息写到 stderr，stdout 保留给 MCP 协议。
    server.run(transport="stdio")