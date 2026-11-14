import { isCanvasDocumentPath } from "./canvasArtifacts";

/** Canvas accepts browser-native artifacts; JSX/TSX still require the project's build. */
export function isRepositoryCanvasPath(path: string): boolean {
  return /\.(?:svg|html?)$/i.test(path) || isCanvasDocumentPath(path);
}

/** 整页 HTML 走沙箱 iframe 渲染，Markdown 走文档排版，两者共用画布但入口文案不同。 */
export function isHtmlCanvasPath(path: string): boolean {
  return /\.html?$/i.test(path);
}

/**
 * 生成的报告类 HTML 常有几百 KB：预览只是一段 srcDoc，成本远低于 Markdown 的 rehype 重排，
 * 因此放行到 2MB（编辑器仍按 128K 走大文件模式，源码照常可看）。
 */
export const HTML_CANVAS_PREVIEW_MAX_CHARS = 2 * 1024 * 1024;

/** 沙箱 iframe 内的 keydown 不会冒泡到宿主 window，转发脚本以此类型 postMessage。 */
export const REPOSITORY_CANVAS_KEYDOWN_MESSAGE = "wise-canvas-keydown";

export interface RepositoryCanvasKeydown {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/** 校验转发消息并收敛为可重放的 keydown 字段；非法输入返回 null。 */
export function repositoryCanvasKeydownFromMessage(data: unknown): RepositoryCanvasKeydown | null {
  if (!data || typeof data !== "object") return null;
  const detail = data as Record<string, unknown>;
  if (detail.type !== REPOSITORY_CANVAS_KEYDOWN_MESSAGE) return null;
  if (typeof detail.key !== "string" || typeof detail.code !== "string") return null;
  return {
    key: detail.key,
    code: detail.code,
    metaKey: detail.metaKey === true,
    ctrlKey: detail.ctrlKey === true,
    shiftKey: detail.shiftKey === true,
    altKey: detail.altKey === true,
  };
}

// 只转发文件编辑器面板消费的快捷键（⌘W/⌘S/⌥L/Esc），其余按键留给画布自身。
const CANVAS_KEYDOWN_FORWARDER = `<script>(function(){addEventListener("keydown",function(event){var mod=event.metaKey||event.ctrlKey;var key=event.key;var code=event.code;var forward=(mod&&!event.shiftKey&&!event.altKey&&(key==="w"||key==="W"||code==="KeyW"||key==="s"||key==="S"||code==="KeyS"))||(event.altKey&&!event.metaKey&&!event.ctrlKey&&!event.shiftKey&&(key==="l"||key==="L"||code==="KeyL"))||(!mod&&!event.shiftKey&&!event.altKey&&key==="Escape");if(!forward)return;event.preventDefault();event.stopPropagation();parent.postMessage({type:${JSON.stringify(REPOSITORY_CANVAS_KEYDOWN_MESSAGE)},key:key,code:code,metaKey:event.metaKey,ctrlKey:event.ctrlKey,shiftKey:event.shiftKey,altKey:event.altKey},"*");},true);})();</script>`;

/** Opaque-origin iframe plus CSP: artifact scripts never share Wise's origin or IPC. */
const CANVAS_POLICY = "default-src 'none'; script-src 'unsafe-inline' data: https:; style-src 'unsafe-inline' https:; img-src data: blob: https:; font-src data: https:; media-src data: blob: https:; connect-src https:; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri https://canvas.invalid";

// 沙箱文档的头部：CSP/固定 base 必须排在作者内容之前，否则首个 base 与首次资源加载会抢在前面。
const CANVAS_HEAD_INJECTION = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CANVAS_POLICY}"><base href="https://canvas.invalid/"><meta name="viewport" content="width=device-width, initial-scale=1">`;

/** 整页 HTML（doctype / html / head）不能塞进 body，否则 head 样式与 body 上的 class（主题）会丢。 */
export function isFullHtmlDocument(content: string): boolean {
  return /<\s*(?:!doctype\s+html|html[\s>]|head[\s>])/i.test(content);
}

function insertBeforeLastTag(document: string, closingTag: string, snippet: string): string {
  const index = document.toLowerCase().lastIndexOf(closingTag);
  return index < 0 ? document + snippet : document.slice(0, index) + snippet + document.slice(index);
}

function withCanvasChrome(content: string): string {
  let document = content.replace(/<!doctype[^>]*>/gi, "").trim();
  if (/<head[\s>]/i.test(document)) {
    document = document.replace(/<head([^>]*)>/i, (_match, attributes: string) => `<head${attributes}>${CANVAS_HEAD_INJECTION}`);
  } else if (/<html[\s>]/i.test(document)) {
    document = document.replace(/<html([^>]*)>/i, (_match, attributes: string) => `<html${attributes}><head>${CANVAS_HEAD_INJECTION}</head>`);
  } else {
    document = `<head>${CANVAS_HEAD_INJECTION}</head>${document}`;
  }
  // 转发脚本放在正文末尾：有 </body> 就插在前，没有就追加（浏览器会自行纠正）。
  return insertBeforeLastTag(document, "</body>", CANVAS_KEYDOWN_FORWARDER);
}

export function buildRepositoryCanvasDocument(content: string): string {
  // 片段（svg / 裸标签）包进受控壳；整页 HTML 保留作者自己的 html/head/body 结构与属性。
  if (isFullHtmlDocument(content)) return `<!doctype html>${withCanvasChrome(content)}`;
  return `<!doctype html><html><head>${CANVAS_HEAD_INJECTION}</head><body>${content}${CANVAS_KEYDOWN_FORWARDER}</body></html>`;
}
