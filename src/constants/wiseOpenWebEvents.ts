/**
 * 本机 CLI（`wise open <url>` / `wise reload [url]`）→ 后端 `ui.open-web` / `ui.reload-web` → 主工作区窗口事件。
 * 事件名与 `src-tauri/src/collaboration/open_web.rs::{OPEN_WEB_EVENT, RELOAD_WEB_EVENT}` 一致。
 *
 * 前端复用网页地址栏同一套归一化规则：裸域名补协议、无法解析的输入转搜索、
 * `about:blank` 生成独立新标签页地址，危险协议直接拒绝。归一化后的结果才交给
 * `openRepositoryFile`，避免裸文本被当成仓库文件路径去加载。
 */
import {
  normalizeWebPreviewAutoRefreshSeconds,
  normalizeWebPreviewInput,
} from "../utils/webPreviewUrl";

export const WISE_OPEN_WEB_PREVIEW_EVENT = "wise-open-web-preview" as const;
export const WISE_RELOAD_WEB_PREVIEW_EVENT = "wise-reload-web-preview" as const;

export interface WiseOpenWebPreviewPayload {
  url?: unknown;
  focus?: boolean;
  reload?: boolean;
  intervalSeconds?: unknown;
  autoRefreshSeconds?: unknown;
  interval?: unknown;
  source?: string;
}

export interface WiseOpenWebPreviewRequest {
  /** 已归一化为 http(s) / about:blank 的地址，可直接传给 openRepositoryFile。 */
  url: string;
  focus: boolean;
  reload: boolean;
  /** `undefined` = 不修改自动刷新；`null` = 关闭自动刷新；正整数 = 自动刷新秒数。 */
  intervalSeconds?: number | null;
  source: string;
}

export interface WiseReloadWebPreviewPayload {
  url?: unknown;
  all?: boolean;
  focus?: boolean;
  reload?: boolean;
  intervalSeconds?: unknown;
  autoRefreshSeconds?: unknown;
  interval?: unknown;
  source?: string;
}

export interface WiseReloadWebPreviewRequest {
  /** 可选目标 URL（已归一化）；未传时刷新当前活跃网页标签页。 */
  url?: string;
  all: boolean;
  focus: boolean;
  reload: boolean;
  /** `undefined` = 不修改自动刷新；`null` = 关闭自动刷新；正整数 = 自动刷新秒数。 */
  intervalSeconds?: number | null;
  source: string;
}

const MAX_URL_CHARS = 2048;

function parseNormalizedUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_CHARS) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return normalizeWebPreviewInput(trimmed);
}

function parseIntervalFromPayload(value: {
  intervalSeconds?: unknown;
  autoRefreshSeconds?: unknown;
  interval?: unknown;
}): number | null | undefined {
  const raw =
    value.intervalSeconds !== undefined
      ? value.intervalSeconds
      : value.autoRefreshSeconds !== undefined
        ? value.autoRefreshSeconds
        : value.interval;
  return normalizeWebPreviewAutoRefreshSeconds(raw);
}

export function parseWiseOpenWebPreviewPayload(
  payload: unknown,
): WiseOpenWebPreviewRequest | null {
  if (!payload || typeof payload !== "object") return null;
  const value = payload as WiseOpenWebPreviewPayload;
  const url = parseNormalizedUrl(value.url);
  if (!url) return null;
  const intervalSeconds = parseIntervalFromPayload(value);
  return {
    url,
    focus: value.focus !== false,
    reload: value.reload === true,
    ...(intervalSeconds !== undefined ? { intervalSeconds } : {}),
    source: typeof value.source === "string" ? value.source : "wise-cli",
  };
}

export function parseWiseReloadWebPreviewPayload(
  payload: unknown,
): WiseReloadWebPreviewRequest | null {
  if (!payload || typeof payload !== "object") return null;
  const value = payload as WiseReloadWebPreviewPayload;
  let url: string | undefined;
  if (value.url !== undefined && value.url !== null) {
    if (typeof value.url !== "string") return null;
    if (value.url.trim()) {
      const normalized = parseNormalizedUrl(value.url);
      if (!normalized) return null;
      url = normalized;
    }
  }
  const intervalSeconds = parseIntervalFromPayload(value);
  const defaultReload = intervalSeconds !== null;
  return {
    ...(url ? { url } : {}),
    all: value.all === true,
    focus: value.focus === true,
    reload: typeof value.reload === "boolean" ? value.reload : defaultReload,
    ...(intervalSeconds !== undefined ? { intervalSeconds } : {}),
    source: typeof value.source === "string" ? value.source : "wise-cli",
  };
}
