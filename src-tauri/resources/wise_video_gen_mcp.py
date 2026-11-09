# /// script
# requires-python = ">=3.10,<3.14"
# dependencies = ["mcp>=1.12,<2"]
# ///
"""Wise video generation MCP adapter (MiniMax / Hailuo v1 API).

Submits a text-to-video task, polls until it succeeds, downloads the clip into
the session workspace and returns a Markdown link that Wise renders as an inline
video player. Only the standard library is used for HTTP.
"""
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

from mcp.server.fastmcp import FastMCP

server = FastMCP("Wise 视频生成")

ALLOWED_RESOLUTIONS = {"768P", "1080P"}
ALLOWED_DURATIONS = {6, 10}
POLL_INTERVAL_SECONDS = 5
MAX_WAIT_SECONDS = 900


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


def _base() -> str:
    return _env("WISE_VIDEO_API_BASE", "https://api.minimaxi.com").rstrip("/")


def _headers() -> dict:
    api_key = _env("WISE_VIDEO_API_KEY")
    if not api_key:
        raise ValueError("未配置 WISE_VIDEO_API_KEY，请在 MCP 环境变量中填写 MiniMax API Key。")
    return {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "User-Agent": "Wise-VideoGen/1.0",
    }


def _check_base_resp(result: dict) -> None:
    base_resp = result.get("base_resp") or {}
    code = base_resp.get("status_code", 0)
    if code not in (0, "0"):
        raise RuntimeError(f"视频服务返回错误 {code}：{base_resp.get('status_msg', '')}")


def _get_json(url: str) -> dict:
    request = urllib.request.Request(url, headers=_headers(), method="GET")
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:500]
        raise RuntimeError(f"视频服务返回 {exc.code}：{detail}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"无法连接视频服务（{_base()}）：{exc.reason}") from exc


def _submit(prompt: str, duration: int, resolution: str, prompt_optimizer: bool) -> str:
    model = _env("WISE_VIDEO_MODEL", "MiniMax-Hailuo-02")
    payload = {
        "model": model,
        "prompt": prompt,
        "duration": duration,
        "resolution": resolution,
        "prompt_optimizer": prompt_optimizer,
    }
    request = urllib.request.Request(
        f"{_base()}/v1/video_generation",
        data=json.dumps(payload).encode("utf-8"),
        headers=_headers(),
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            result = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:500]
        raise RuntimeError(f"视频服务返回 {exc.code}：{detail}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"无法连接视频服务（{_base()}）：{exc.reason}") from exc
    _check_base_resp(result)
    task_id = result.get("task_id")
    if not task_id:
        raise RuntimeError(f"视频服务未返回 task_id：{json.dumps(result)[:300]}")
    return str(task_id)


def _poll(task_id: str) -> str:
    query = urllib.parse.urlencode({"task_id": task_id})
    url = f"{_base()}/v1/query/video_generation?{query}"
    deadline = time.monotonic() + MAX_WAIT_SECONDS
    while time.monotonic() < deadline:
        result = _get_json(url)
        _check_base_resp(result)
        status = str(result.get("status", "")).lower()
        if status == "success":
            file_id = result.get("file_id")
            if not file_id:
                raise RuntimeError("任务成功但未返回 file_id。")
            return str(file_id)
        if status in {"fail", "failed", "cancelled"}:
            raise RuntimeError(f"视频生成失败（status={result.get('status')}）。")
        print(f"[wise-video-gen] task {task_id} 状态：{result.get('status')}，继续等待…", file=sys.stderr)
        time.sleep(POLL_INTERVAL_SECONDS)
    raise RuntimeError(f"视频生成超时（超过 {MAX_WAIT_SECONDS} 秒），请稍后用 task_id {task_id} 查询。")


def _download_url(file_id: str) -> str:
    query = urllib.parse.urlencode({"file_id": file_id})
    result = _get_json(f"{_base()}/v1/files/retrieve?{query}")
    _check_base_resp(result)
    download_url = (result.get("file") or {}).get("download_url")
    if not download_url:
        raise RuntimeError("未获取到视频下载链接。")
    return download_url


def _download(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "Wise-VideoGen/1.0"})
    with urllib.request.urlopen(request, timeout=600) as response:
        return response.read()


@server.tool()
def generate_video(prompt: str, duration: int = 6, resolution: str = "768P", prompt_optimizer: bool = True) -> str:
    """Generate a short video from a text prompt (MiniMax / Hailuo) and save it locally.

    Submits the task and waits for completion (may take several minutes). Returns
    the absolute artifact path plus a Markdown link; include that link in the
    final answer so Wise shows the video inline. ``duration`` is 6 or 10 seconds;
    ``resolution`` is 768P or 1080P.
    """
    prompt = prompt.strip()
    if not prompt or len(prompt) > 2000:
        raise ValueError("提示词须为 1 到 2000 个字符。")
    if duration not in ALLOWED_DURATIONS:
        raise ValueError("duration 须为 6 或 10（秒）。")
    if resolution not in ALLOWED_RESOLUTIONS:
        raise ValueError("resolution 须为 768P 或 1080P。")
    output_dir = Path(_env("WISE_VIDEO_OUTPUT_DIR")).expanduser()
    if not output_dir.is_absolute() or not output_dir.is_dir():
        raise ValueError("WISE_VIDEO_OUTPUT_DIR 必须是已存在的绝对目录（建议选择当前仓库）。")

    task_id = _submit(prompt, duration, resolution, bool(prompt_optimizer))
    print(f"[wise-video-gen] 已提交视频任务 {task_id}", file=sys.stderr)
    file_id = _poll(task_id)
    content = _download(_download_url(file_id))
    path = output_dir / f"wise-video-{uuid.uuid4().hex}.mp4"
    path.write_bytes(content)
    clean = re.sub(r"[\[\]\r\n]+", " ", prompt).strip() or "生成的视频"
    caption = clean if len(clean) <= 60 else clean[:57] + "…"
    return f"视频已生成：{path}\n\n![{caption}](<{path}>)"


if __name__ == "__main__":
    server.run(transport="stdio")