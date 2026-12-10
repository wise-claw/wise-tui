/**
 * 网页预览（web tab）的纯工具：地址归一化、tab 状态类型、缩放常量。
 * 与文件编辑器的文档预览 tab 同一心智模型：标签条内打开、只读、不参与磁盘刷新。
 */

export interface WebPreviewTabState {
  /** tab 唯一标识；原生子 webview label = `web-preview-${id}`。 */
  id: string;
  /** 打开时的 URL：HMR / 中心视图重挂载后据此重建子 webview。 */
  initialUrl: string;
  /** 当前页面 URL（后端 navigation / page-load 事件与轮询同步）。 */
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  zoom: number;
  /** 定时自动刷新间隔（秒）；null / undefined 表示关闭自动刷新。 */
  autoRefreshIntervalSeconds?: number | null;
  /** AI 是否正在自动操作该网页标签页（驱动标签栏脉冲指示）。 */
  automating?: boolean;
  /** 创建 / 导航失败信息；非空时 surface 展示回退操作。 */
  error: string | null;
}

export const WEB_PREVIEW_ZOOM_MIN = 0.5;
export const WEB_PREVIEW_ZOOM_MAX = 3;
export const WEB_PREVIEW_ZOOM_STEP = 0.1;
export const WEB_PREVIEW_ZOOM_DEFAULT = 1;

export const WEB_PREVIEW_AUTO_REFRESH_MIN_SECONDS = 1;
export const WEB_PREVIEW_AUTO_REFRESH_MAX_SECONDS = 3600;
export const WEB_PREVIEW_AUTO_REFRESH_PRESETS = [5, 10, 30, 60, 300] as const;

/**
 * 归一化自动刷新间隔（秒）：
 * - `0` / `null` / `false` / `"off"` → `null`（关闭）；
 * - 合法正数 → 四舍五入并限制在 `1..=3600` 秒；
 * - 其它非法值 → `undefined`（表示忽略，不改动原配置）。
 */
export function normalizeWebPreviewAutoRefreshSeconds(
  value: unknown,
): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === false || value === "off") return null;
  const num = typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(num) || num < 0) return undefined;
  const rounded = Math.round(num);
  if (rounded === 0) return null;
  return Math.min(
    WEB_PREVIEW_AUTO_REFRESH_MAX_SECONDS,
    Math.max(WEB_PREVIEW_AUTO_REFRESH_MIN_SECONDS, rounded),
  );
}

/** 将自动刷新秒数格式化为紧凑标签（如 `5s`、`1m`、`5m`）。 */
export function formatWebPreviewAutoRefreshLabel(seconds: number): string {
  const safe = Math.max(1, Math.round(seconds));
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  const rem = safe % 60;
  return rem === 0 ? `${mins}m` : `${mins}m${rem}s`;
}

/** 「打开网页」直接开新标签页的起始地址（浏览器新标签页心智）。 */
export const WEB_PREVIEW_NEW_TAB_URL = "about:blank";

/** 新标签页地址：about:blank 或带唯一 fragment 的变体（多开互不串状态）。 */
export function isWebPreviewBlankUrl(url: string): boolean {
  const value = url.trim();
  return value === WEB_PREVIEW_NEW_TAB_URL || value.startsWith(`${WEB_PREVIEW_NEW_TAB_URL}#`);
}

/** 是否为指向本地 `.html` / `.htm` 文件的 `file://` 地址。 */
export function isLocalHtmlFileUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!/^file:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "file:" && /\.html?$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

/** 将仓库根目录与相对路径拼装为可供内部浏览器打开的 `file://` HTML URL。 */
export function localHtmlPathToFileUrl(rootPath: string, relativePath: string): string | null {
  const root = rootPath.trim();
  const rel = relativePath.trim();
  if (!root || !rel || !/\.html?$/i.test(rel)) return null;
  const cleanRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
  const cleanRel = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  const joined = `${cleanRoot}/${cleanRel}`;
  const isWinDrive = /^[a-zA-Z]:\//.test(joined);
  const segments = joined.split("/").map((seg, idx) => {
    if (isWinDrive && idx === 0) return seg;
    return encodeURIComponent(seg);
  });
  const encodedPath = isWinDrive ? `/${segments.join("/")}` : segments.join("/");
  return `file://${encodedPath.startsWith("/") ? encodedPath : `/${encodedPath}`}`;
}

/** 每次开新标签页生成独立地址：tab 以 relativePath 键控状态，blank 也需唯一。 */
export function createWebPreviewNewTabUrl(): string {
  return `${WEB_PREVIEW_NEW_TAB_URL}#${createWebPreviewTabId()}`;
}

export function clampWebPreviewZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return WEB_PREVIEW_ZOOM_DEFAULT;
  const clamped = Math.min(WEB_PREVIEW_ZOOM_MAX, Math.max(WEB_PREVIEW_ZOOM_MIN, zoom));
  return Math.round(clamped * 100) / 100;
}

let webPreviewIdCounter = 0;

/** 生成 ASCII 安全 id（后端 label 校验只允许字母数字与 -/_）。 */
export function createWebPreviewTabId(): string {
  webPreviewIdCounter += 1;
  return `w${Date.now().toString(36)}-${webPreviewIdCounter.toString(36)}`;
}

/** 是否为可路由到 web tab 的地址（openRepositoryFile 用它分流）。 */
export function isWebPreviewUrl(value: string): boolean {
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) || isWebPreviewBlankUrl(trimmed) || isLocalHtmlFileUrl(trimmed);
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]"]);

export function webPreviewSearchUrl(query: string): string {
  return `https://www.bing.com/search?q=${encodeURIComponent(query)}`;
}

/**
 * 把用户输入归一化为可导航的 http(s) URL；无法作为地址使用时返回 null。
 * - about:blank（含 fragment）→ 原样保留（新标签页）；
 * - 显式 http(s) → 直接解析；
 * - 其它显式协议（file: / javascript: / ftp: …）→ null（`localhost:5173` 等
 *   host:port 形式不算协议）；
 * - 含空白或无主机特征（无点 / 无端口 / 非本地主机）→ 必应搜索；
 * - 其余按主机处理：本地主机补 http，其它补 https。
 */
export function normalizeWebPreviewInput(raw: string): string | null {
  const input = raw.trim();
  if (!input) return null;
  if (isWebPreviewBlankUrl(input)) return input;
  if (isWebPreviewUrl(input)) {
    try {
      return new URL(input).href;
    } catch {
      return null;
    }
  }
  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(input);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    // `localhost:5173` / `sub.localhost:3000` 是 host:port，不是协议。
    if (!LOCAL_HOSTS.has(scheme) && !scheme.endsWith(".localhost")) return null;
  }
  if (/\s/.test(input)) return webPreviewSearchUrl(input);
  const bare = input.startsWith("//") ? input.slice(2) : input;
  const hostPart = bare.split(/[/?#]/)[0] ?? "";
  const hostName = hostPart.startsWith("[")
    ? hostPart.slice(0, hostPart.indexOf("]") + 1).toLowerCase()
    : hostPart.split(":")[0]!.toLowerCase();
  const hasPort = /:\d+(?=$|[/?#])/.test(hostPart);
  const looksLikeHost = hostName.includes(".") || hasPort || LOCAL_HOSTS.has(hostName);
  if (!looksLikeHost) return webPreviewSearchUrl(input);
  const scheme =
    LOCAL_HOSTS.has(hostName) || hostName.endsWith(".localhost") ? "http" : "https";
  try {
    return new URL(`${scheme}://${bare}`).href;
  } catch {
    return null;
  }
}

export function webPreviewHostname(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "file:") {
      const seg = parsed.pathname.split("/").filter(Boolean).pop();
      return seg ? decodeURIComponent(seg) : url;
    }
    return parsed.hostname || url;
  } catch {
    return url;
  }
}

/** 标签条显示名：优先页面标题，回退主机名；新标签页显示「新标签页」。 */
export function webPreviewTabLabel(state: Pick<WebPreviewTabState, "title" | "url">): string {
  const title = state.title.trim();
  if (isWebPreviewBlankUrl(state.url)) return title || "新标签页";
  return title || webPreviewHostname(state.url);
}