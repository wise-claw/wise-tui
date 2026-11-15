/**
 * 接收本机 CLI / 管理桥的 `wise open <url>` 请求，在当前工作区打开内置浏览器网页 tab。
 *
 * 只做「事件 → 打开文件入口」这一层转发，tab 创建、原生子 webview、同 URL 聚焦
 * 等既有行为全部复用 `openRepositoryFile` → `openWebPreviewTab` 链路。
 */
import { message } from "antd";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useEffect, useRef } from "react";
import type { OpenRepositoryFileHandler } from "../components/RepositoryFileEditorOpenFileContext";
import {
  parseWiseOpenWebPreviewPayload,
  WISE_OPEN_WEB_PREVIEW_EVENT,
} from "../constants/wiseOpenWebEvents";
import { safeUnlisten } from "../utils/safeTauriUnlisten";

export function useWiseOpenWebPreview(openFile: OpenRepositoryFileHandler): void {
  const openFileRef = useRef(openFile);
  openFileRef.current = openFile;

  useEffect(() => {
    let cancelled = false;
    let unlisten: UnlistenFn | null = null;
    void listen(WISE_OPEN_WEB_PREVIEW_EVENT, (event) => {
      const request = parseWiseOpenWebPreviewPayload(event.payload);
      if (!request) {
        message.warning("收到无效的网页地址，已忽略");
        return;
      }
      openFileRef.current(request.url);
    }).then((fn) => {
      if (cancelled) {
        safeUnlisten(fn);
        return;
      }
      unlisten = fn;
    });
    return () => {
      cancelled = true;
      safeUnlisten(unlisten);
      unlisten = null;
    };
  }, []);
}
