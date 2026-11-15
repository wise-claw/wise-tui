import {
  isWebPreviewBlankUrl,
  normalizeWebPreviewInput,
  webPreviewSearchUrl,
} from "../utils/webPreviewUrl";

export type BrowserSearchEngineId = "bing" | "baidu" | "google" | "duckduckgo";

export interface BrowserSearchEngine {
  id: BrowserSearchEngineId;
  label: string;
  searchUrl: (query: string) => string;
}

export const BROWSER_SEARCH_ENGINES: BrowserSearchEngine[] = [
  { id: "bing", label: "必应", searchUrl: (query) => webPreviewSearchUrl(query) },
  {
    id: "baidu",
    label: "百度",
    searchUrl: (query) => `https://www.baidu.com/s?wd=${encodeURIComponent(query)}`,
  },
  {
    id: "google",
    label: "Google",
    searchUrl: (query) => `https://www.google.com/search?q=${encodeURIComponent(query)}`,
  },
  {
    id: "duckduckgo",
    label: "DuckDuckGo",
    searchUrl: (query) => `https://duckduckgo.com/?q=${encodeURIComponent(query)}`,
  },
];

export type BrowserStartPageBackdrop = "aurora" | "stardust" | "calm";

export interface BrowserStartPageSettings {
  engine: BrowserSearchEngineId;
  backdrop: BrowserStartPageBackdrop;
  accentHue: number;
  motion: boolean;
  showClock: boolean;
  showShortcuts: boolean;
  showHistory: boolean;
}

export const BROWSER_START_PAGE_DEFAULT_SETTINGS: BrowserStartPageSettings = {
  engine: "bing",
  backdrop: "aurora",
  accentHue: 210,
  motion: true,
  showClock: true,
  showShortcuts: true,
  showHistory: true,
};

export interface BrowserShortcut {
  id: string;
  name: string;
  url: string;
  hue: number;
}

export const DEFAULT_BROWSER_SHORTCUTS: BrowserShortcut[] = [
  { id: "github", name: "GitHub", url: "https://github.com", hue: 210 },
  { id: "bilibili", name: "哔哩哔哩", url: "https://www.bilibili.com", hue: 340 },
  { id: "zhihu", name: "知乎", url: "https://www.zhihu.com", hue: 220 },
  { id: "mdn", name: "MDN", url: "https://developer.mozilla.org/zh-CN/", hue: 260 },
  { id: "huggingface", name: "Hugging Face", url: "https://huggingface.co", hue: 40 },
  { id: "arxiv", name: "arXiv", url: "https://arxiv.org", hue: 0 },
  { id: "v2ex", name: "V2EX", url: "https://www.v2ex.com", hue: 160 },
  { id: "stackoverflow", name: "Stack Overflow", url: "https://stackoverflow.com", hue: 28 },
  { id: "youtube", name: "YouTube", url: "https://www.youtube.com", hue: 355 },
  { id: "wikipedia", name: "维基百科", url: "https://zh.wikipedia.org", hue: 190 },
];

export interface BrowserVisit {
  url: string;
  title: string;
  visitedAt: number;
}

const SETTINGS_KEY = "wise-browser-start-page-settings-v1";
const SHORTCUTS_KEY = "wise-browser-shortcuts-v1";
const HISTORY_KEY = "wise-browser-history-v1";
const HISTORY_LIMIT = 24;

const memoryStorage = new Map<string, string>();

function readStorage(key: string): string | null {
  try {
    if (typeof localStorage !== "undefined") return localStorage.getItem(key);
  } catch {
    /* 隐私模式等场景降级到内存 */
  }
  return memoryStorage.get(key) ?? null;
}

function writeStorage(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(key, value);
      return;
    }
  } catch {
    /* 降级到内存 */
  }
  memoryStorage.set(key, value);
}

function readJson(key: string): unknown {
  const raw = readStorage(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function clampHue(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.round(Math.min(360, Math.max(0, value)));
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

export function normalizeBrowserStartPageSettings(raw: unknown): BrowserStartPageSettings {
  const defaults = BROWSER_START_PAGE_DEFAULT_SETTINGS;
  const record = asRecord(raw);
  if (!record) return { ...defaults };
  const engine = BROWSER_SEARCH_ENGINES.some((item) => item.id === record.engine)
    ? (record.engine as BrowserSearchEngineId)
    : defaults.engine;
  const backdrop =
    record.backdrop === "aurora" || record.backdrop === "stardust" || record.backdrop === "calm"
      ? record.backdrop
      : defaults.backdrop;
  return {
    engine,
    backdrop,
    accentHue: clampHue(record.accentHue, defaults.accentHue),
    motion: boolOr(record.motion, defaults.motion),
    showClock: boolOr(record.showClock, defaults.showClock),
    showShortcuts: boolOr(record.showShortcuts, defaults.showShortcuts),
    showHistory: boolOr(record.showHistory, defaults.showHistory),
  };
}

export function loadBrowserStartPageSettings(): BrowserStartPageSettings {
  return normalizeBrowserStartPageSettings(readJson(SETTINGS_KEY));
}

export function saveBrowserStartPageSettings(settings: BrowserStartPageSettings): void {
  writeStorage(SETTINGS_KEY, JSON.stringify(normalizeBrowserStartPageSettings(settings)));
}

export function browserShortcutHue(url: string): number {
  let hash = 0;
  for (let index = 0; index < url.length; index += 1) {
    hash = (hash * 31 + url.charCodeAt(index)) >>> 0;
  }
  return hash % 360;
}

export function normalizeBrowserShortcuts(raw: unknown): BrowserShortcut[] {
  if (!Array.isArray(raw)) return DEFAULT_BROWSER_SHORTCUTS.map((item) => ({ ...item }));
  const seen = new Set<string>();
  const result: BrowserShortcut[] = [];
  for (const item of raw) {
    const record = asRecord(item);
    if (!record) continue;
    const url = typeof record.url === "string" ? record.url.trim() : "";
    const name = typeof record.name === "string" ? record.name.trim() : "";
    if (!/^https?:\/\//i.test(url) || !name || seen.has(url)) continue;
    seen.add(url);
    result.push({
      id: typeof record.id === "string" && record.id ? record.id : `s-${result.length}-${url.length}`,
      name: name.slice(0, 24),
      url,
      hue: clampHue(record.hue, browserShortcutHue(url)),
    });
    if (result.length >= 24) break;
  }
  return result;
}

export function loadBrowserShortcuts(): BrowserShortcut[] {
  const raw = readJson(SHORTCUTS_KEY);
  if (raw == null) return DEFAULT_BROWSER_SHORTCUTS.map((item) => ({ ...item }));
  return normalizeBrowserShortcuts(raw);
}

export function saveBrowserShortcuts(shortcuts: BrowserShortcut[]): void {
  writeStorage(SHORTCUTS_KEY, JSON.stringify(normalizeBrowserShortcuts(shortcuts)));
}

export function loadBrowserHistory(): BrowserVisit[] {
  const raw = readJson(HISTORY_KEY);
  if (!Array.isArray(raw)) return [];
  const result: BrowserVisit[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const record = asRecord(item);
    if (!record) continue;
    const url = typeof record.url === "string" ? record.url : "";
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    result.push({
      url,
      title: typeof record.title === "string" ? record.title : "",
      visitedAt: typeof record.visitedAt === "number" ? record.visitedAt : 0,
    });
    if (result.length >= HISTORY_LIMIT) break;
  }
  return result;
}

export function recordBrowserVisit(url: string, title = ""): void {
  if (!/^https?:\/\//i.test(url)) return;
  const history = loadBrowserHistory().filter((item) => item.url !== url);
  history.unshift({ url, title, visitedAt: Date.now() });
  writeStorage(HISTORY_KEY, JSON.stringify(history.slice(0, HISTORY_LIMIT)));
}

export function updateBrowserVisitTitle(url: string, title: string): void {
  if (!title.trim()) return;
  const history = loadBrowserHistory();
  const entry = history.find((item) => item.url === url);
  if (!entry || entry.title === title) return;
  entry.title = title;
  writeStorage(HISTORY_KEY, JSON.stringify(history));
}

export function clearBrowserHistory(): void {
  writeStorage(HISTORY_KEY, JSON.stringify([]));
}

export function resolveStartPageInput(raw: string, engine: BrowserSearchEngineId): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = normalizeWebPreviewInput(trimmed);
  if (!normalized || isWebPreviewBlankUrl(normalized)) return null;
  if (normalized === webPreviewSearchUrl(trimmed)) {
    const selected = BROWSER_SEARCH_ENGINES.find((item) => item.id === engine);
    return (selected ?? BROWSER_SEARCH_ENGINES[0]!).searchUrl(trimmed);
  }
  return normalized;
}

export function formatBrowserVisitTime(timestamp: number, now: number): string {
  const diff = Math.max(0, now - timestamp);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前`;
  const date = new Date(timestamp);
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}
