/**
 * 接收本机 CLI / 管理桥的 `wise open <url>` 与 `wise reload [url]` 请求，
 * 在当前工作区打开、刷新或配置内置浏览器网页 tab 的定时自动刷新。
 */
import { message } from "antd";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useEffect, useRef } from "react";
import type { OpenRepositoryFileHandler } from "../components/RepositoryFileEditorOpenFileContext";
import {
  parseWiseOpenWebPreviewPayload,
  parseWiseReloadWebPreviewPayload,
  WISE_OPEN_WEB_PREVIEW_EVENT,
  WISE_RELOAD_WEB_PREVIEW_EVENT,
} from "../constants/wiseOpenWebEvents";
import {
  dispatchWiseReloadWebRequest,
  handleWiseOpenWebRequest,
} from "../services/webPreviewControl";
import { collectTauriListeners, safeUnlisten } from "../utils/safeTauriUnlisten";

export function useWiseOpenWebPreview(openFile: OpenRepositoryFileHandler): void {
  const openFileRef = useRef(openFile);
  openFileRef.current = openFile;

  useEffect(() => {
    let cancelled = false;
    let unlisteners: UnlistenFn[] = [];
    void collectTauriListeners([
      listen(WISE_OPEN_WEB_PREVIEW_EVENT, (event) => {
        const request = parseWiseOpenWebPreviewPayload(event.payload);
        if (!request) {
          message.warning("收到无效的网页地址，已忽略");
          return;
        }
        handleWiseOpenWebRequest(request, (url) => openFileRef.current(url));
      }),
      listen(WISE_RELOAD_WEB_PREVIEW_EVENT, (event) => {
        const request = parseWiseReloadWebPreviewPayload(event.payload);
        if (!request) {
          message.warning("收到无效的网页刷新指令，已忽略");
          return;
        }
        dispatchWiseReloadWebRequest(request, (url) => openFileRef.current(url));
      }),
    ])
      .then((registered) => {
        if (cancelled) {
          registered.forEach(safeUnlisten);
          return;
        }
        unlisteners = registered;
      })
      .catch((error) => {
        if (!cancelled) console.error("Failed to register Wise web preview listeners:", error);
      });
    return () => {
      cancelled = true;
      unlisteners.forEach(safeUnlisten);
      unlisteners = [];
    };
  }, []);
}
