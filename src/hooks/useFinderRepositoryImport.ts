import { useEffect, useRef } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { message } from "antd";
import { listAgents } from "../services/agentRegistry";
import { pathIsAccessibleDirectory } from "../services/repository";

type Request = { id: string; paths: string[] };

/** Primary window consumes durable Finder requests after workspace state is loaded. */
export function useFinderRepositoryImport(enabled: boolean, importPath: (path: string) => Promise<void>) {
  const importRef = useRef(importPath);
  importRef.current = importPath;
  useEffect(() => {
    if (!enabled || !isTauri()) return;
    let disposed = false;
    let running = false;
    const reported = new Set<string>();
    const poll = async () => {
      if (disposed || running) return;
      running = true;
      try {
        const requests = await invoke<Request[]>("list_finder_import_requests");
        if (!requests.length || disposed) return;
        if (!reported.has("focused")) {
          await invoke("wise_main_window_focus");
          reported.add("focused");
        }
        const agents = await listAgents();
        if (!agents.some(agent => agent.available && agent.kind !== "custom")) {
          if (!reported.has("environment")) {
            reported.add("environment");
            message.info("已收到 Finder 文件夹，请先在欢迎页准备执行环境，完成后将自动添加。");
          }
          return;
        }
        for (const request of requests) {
          if (disposed) return;
          try {
            for (const path of request.paths) {
              if (!await pathIsAccessibleDirectory(path)) {
                throw new Error(`文件夹不存在或不可访问：${path}`);
              }
              await importRef.current(path);
            }
            await invoke("acknowledge_finder_import_request", { id: request.id });
            reported.delete("focused");
            message.success(`已添加 ${request.paths.length} 个文件夹到 Wise`);
          } catch (error) {
            if (!reported.has(request.id)) {
              reported.add(request.id);
              message.error(`Finder 添加失败：${String(error)}`);
            }
          }
        }
      } catch (error) {
        console.error("读取 Finder 添加请求失败", error);
      } finally { running = false; }
    };
    void poll();
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      void poll();
    }, 3000);
    const wake = () => { void poll(); };
    window.addEventListener("focus", wake);
    let unlisten: (() => void) | undefined;
    void listen("finder-import-request", wake).then((off) => {
      if (disposed) off();
      else unlisten = off;
    }).catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
      window.clearInterval(timer);
      window.removeEventListener("focus", wake);
    };
  }, [enabled]);
}
