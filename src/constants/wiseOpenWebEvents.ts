/**
 * 本机 CLI（`wise open <url>`）→ 后端 `ui.open-web` → 主工作区窗口事件。
 * 事件名与 `src-tauri/src/collaboration/open_web.rs::OPEN_WEB_EVENT` 一致。
 *
 * 前端复用网页地址栏同一套归一化规则：裸域名补协议、无法解析的输入转搜索、
 * `about:blank` 生成独立新标签页地址，危险协议直接拒绝。归一化后的结果才交给
 * `openRepositoryFile`，避免裸文本被当成仓库文件路径去加载。
 */
import { normalizeWebPreviewInput } from "../utils/webPreviewUrl";

export const WISE_OPEN_WEB_PREVIEW_EVENT = "wise-open-web-preview" as const;

export interface WiseOpenWebPreviewPayload {
  url?: unknown;
  focus?: boolean;
  source?: string;
}

export interface WiseOpenWebPreviewRequest {
  /** 已归一化为 http(s) / about:blank 的地址，可直接传给 openRepositoryFile。 */
  url: string;
  focus: boolean;
  source: string;
}

const MAX_URL_CHARS = 2048;

export function parseWiseOpenWebPreviewPayload(
  payload: unknown,
): WiseOpenWebPreviewRequest | null {
  if (!payload || typeof payload !== "object") return null;
  const value = payload as WiseOpenWebPreviewPayload;
  if (typeof value.url !== "string") return null;
  const trimmed = value.url.trim();
  if (!trimmed || trimmed.length > MAX_URL_CHARS) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  const url = normalizeWebPreviewInput(trimmed);
  if (!url) return null;
  return {
    url,
    focus: value.focus !== false,
    source: typeof value.source === "string" ? value.source : "wise-cli",
  };
}
