import { isCanvasDocumentPath } from "./canvasArtifacts";

/** Canvas accepts browser-native artifacts; JSX/TSX still require the project's build. */
export function isRepositoryCanvasPath(path: string): boolean {
  return /\.svg$/i.test(path) || isCanvasDocumentPath(path);
}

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
export function buildRepositoryCanvasDocument(content: string): string {
  const policy = "default-src 'none'; script-src 'unsafe-inline' data: https:; style-src 'unsafe-inline' https:; img-src data: blob: https:; font-src data: https:; media-src data: blob: https:; connect-src https:; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri https://canvas.invalid";
  // An explicit base prevents relative URLs from resolving against the workbench URL.
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><base href="https://canvas.invalid/"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>${content}${CANVAS_KEYDOWN_FORWARDER}</body></html>`;
}
