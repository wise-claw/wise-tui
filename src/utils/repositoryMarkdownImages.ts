/**
 * 仓库 Markdown 文档里的本地图片解析与读取。
 *
 * WebView 会把 `![图](images/fig.svg)` 相对自身页面地址（tauri://localhost）解析，
 * 必然 404 并显示「图片无法显示」。这里把引用还原成仓库相对路径，再走已有的
 * `read_project_relative_file_base64` 通道内联为 data: URL —— 与 HTML 画布资源
 * 的做法一致，也不受 assetProtocol.scope 仅允许 ~/.wise 的限制。
 */
import { readProjectRelativeFileBase64 } from "../services/projectRelativeFiles";
import { resolveRepositoryMarkdownPath } from "./repositoryMarkdownLinks";

/** 只允许图片文件进入读取通道，避免 `![x](notes.txt)` 之类把任意文件读进前端。 */
const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  // 技术书 / 方案文档的配图大量使用 SVG；SVG 以 <img> 加载时处于静态图片模式，
  // 不执行脚本，仍由 urlTransform 的严格白名单把住入口。
  svg: "image/svg+xml",
};

/**
 * 严格放行内联位图 data URL。不能用宽泛的 `data:`，否则 `<a href="data:text/html,…">`
 * 之类也会绕过 react-markdown 的默认协议过滤。
 */
const INLINE_IMAGE_DATA_URL =
  /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|svg\+xml|svg|x-icon);base64,[a-z0-9+/=\s]+$/i;

export function isInlineImageDataUrl(url: string): boolean {
  return INLINE_IMAGE_DATA_URL.test(url);
}

export function repositoryMarkdownImageMime(relativePath: string): string | null {
  const ext = relativePath.split(/[?#]/)[0]!.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_MIME[ext] ?? null;
}

export interface ResolvedRepositoryImage {
  /** 仓库根相对路径，交给后端做路径安全校验后读取。 */
  relativePath: string;
  mime: string;
}

/**
 * 把 Markdown 图片 src 解析为可读取的仓库图片。
 *
 * - 相对路径相对当前 md 所在目录；`/images/x.svg` 视为仓库根相对。
 * - 外链、锚点、内联 data URL、越界路径、非图片扩展名返回 null（沿用原渲染）。
 */
export function resolveRepositoryMarkdownImage(
  fromRelativePath: string,
  src: string | undefined,
): ResolvedRepositoryImage | null {
  if (!src) return null;
  const relativePath = resolveRepositoryMarkdownPath(fromRelativePath, src);
  if (!relativePath) return null;
  const mime = repositoryMarkdownImageMime(relativePath);
  return mime ? { relativePath, mime } : null;
}

interface CacheEntry {
  url: Promise<string>;
  expiresAt: number;
  chars: number;
}

const CACHE_LIMIT = 32;
// 数量上限无法限制大图驻留，另按已解析的 data URL 总字符数淘汰最久未使用的图片。
const CACHE_MAX_CHARS = 24 * 1024 * 1024;
const CACHE_TTL_MS = 30_000;
/** 后端上限 45MB；文档内联再收一道，避免把超大 base64 塞进 React 树。 */
const MAX_INLINE_BASE64_CHARS = 8 * 1024 * 1024;
const imageCache = new Map<string, CacheEntry>();
let expirySweepTimer: ReturnType<typeof setTimeout> | null = null;

function pruneExpiredImageCache(now = Date.now()): void {
  for (const [k, entry] of imageCache) {
    if (entry.expiresAt <= now) {
      imageCache.delete(k);
    }
  }
  if (imageCache.size === 0 && expirySweepTimer !== null) {
    clearTimeout(expirySweepTimer);
    expirySweepTimer = null;
  }
}

function scheduleExpirySweep(): void {
  if (expirySweepTimer !== null) return;
  const nextExpiry = Math.min(...Array.from(imageCache.values(), (entry) => entry.expiresAt));
  expirySweepTimer = setTimeout(() => {
    expirySweepTimer = null;
    pruneExpiredImageCache();
    if (imageCache.size > 0) {
      scheduleExpirySweep();
    }
  }, Math.max(0, nextExpiry - Date.now()));
}

/**
 * 读取仓库内图片并内联成 data: URL。短 TTL 缓存避免同一文档滚动/重渲染时
 * 反复走 IPC，同时保证用户替换图片后最多 30 秒自动刷新，并在过期后主动释放大体积 base64 内存。
 */
export function loadRepositoryMarkdownImage(
  rootPath: string,
  relativePath: string,
  mime: string,
): Promise<string> {
  const key = `${rootPath}\0${relativePath}\0${mime}`;
  const now = Date.now();
  pruneExpiredImageCache(now);
  const hit = imageCache.get(key);
  if (hit && hit.expiresAt > now) {
    imageCache.delete(key);
    imageCache.set(key, hit);
    return hit.url;
  }

  const url = readProjectRelativeFileBase64(rootPath, relativePath).then((base64) => {
    const compact = base64.replace(/\s/g, "");
    if (compact.length > MAX_INLINE_BASE64_CHARS) {
      throw new Error("图片过大，无法在文档预览中内联显示");
    }
    const dataUrl = `data:${mime};base64,${compact}`;
    // 超时、切仓库、LRU 淘汰后的迟到响应只交还原调用方，不能挤掉新缓存。
    if (imageCache.get(key) === entry) {
      entry.chars = dataUrl.length;
      let chars = 0;
      for (const item of imageCache.values()) chars += item.chars;
      for (const [oldKey, item] of imageCache) {
        if (chars <= CACHE_MAX_CHARS) break;
        if (!item.chars) continue;
        imageCache.delete(oldKey);
        chars -= item.chars;
      }
    }
    return dataUrl;
  });
  const entry: CacheEntry = { url, expiresAt: now + CACHE_TTL_MS, chars: 0 };
  imageCache.set(key, entry);
  // 读失败不缓存，文件补上后可立即重试。
  void url.catch(() => {
    if (imageCache.get(key) === entry) {
      imageCache.delete(key);
      pruneExpiredImageCache();
    }
  });
  while (imageCache.size > CACHE_LIMIT) {
    const oldest = imageCache.keys().next().value;
    if (oldest === undefined) break;
    imageCache.delete(oldest);
  }
  scheduleExpirySweep();
  return url;
}

/** 测试或仓库切换时清空内联图片缓存。 */
export function clearRepositoryMarkdownImageCache(): void {
  if (expirySweepTimer !== null) {
    clearTimeout(expirySweepTimer);
    expirySweepTimer = null;
  }
  imageCache.clear();
}
