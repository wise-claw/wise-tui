import { isTauri } from "@tauri-apps/api/core";
import { App } from "antd";
import { useEffect } from "react";
import {
  AGENT_STARTUP_AUTO_UPDATE_DELAY_MS,
  runAgentStartupAutoUpdate,
  type AgentStartupUpdateSuccess,
} from "../services/agentStartupAutoUpdate";

let startupRunInitiated = false;

function formatUpdatedSummary(items: AgentStartupUpdateSuccess[]): string {
  return items
    .map((item) => {
      if (item.fromVersion && item.toVersion && item.fromVersion !== item.toVersion) {
        return `${item.name} (${item.fromVersion} → ${item.toVersion})`;
      }
      if (item.toVersion) {
        return `${item.name} (${item.toVersion})`;
      }
      return item.name;
    })
    .join("、");
}

/** 仅用于测试重置模块级一次性启动标记。 */
export function resetAgentStartupAutoUpdateState(): void {
  startupRunInitiated = false;
}

/** Wise 主窗口启动后执行一次：对勾选了「启动自动更新」的执行环境静默检测并更新。 */
export function useAgentStartupAutoUpdate() {
  const { notification } = App.useApp();

  useEffect(() => {
    if (!isTauri()) return;
    if (startupRunInitiated) return;

    let disposed = false;

    const execute = () => {
      if (disposed || startupRunInitiated) return;
      if (navigator.onLine === false) return;
      startupRunInitiated = true;
      window.removeEventListener("online", execute);

      void runAgentStartupAutoUpdate()
        .then((result) => {
          if (disposed) return;
          if (result.updated.length > 0) {
            notification.success({
              key: "wise-agent-startup-auto-update-success",
              title: "执行环境已自动更新",
              description: formatUpdatedSummary(result.updated),
              duration: 6,
            });
          }
          if (result.failed.length > 0) {
            notification.warning({
              key: "wise-agent-startup-auto-update-failed",
              title: "部分执行环境自动更新失败",
              description: result.failed.map((item) => `${item.name}：${item.error}`).join("；"),
              duration: 8,
            });
          }
        })
        .catch(() => {
          // 启动后台任务保持静默，不打断工作台使用。
        });
    };

    const timer = setTimeout(() => {
      if (navigator.onLine === false) {
        window.addEventListener("online", execute);
      } else {
        execute();
      }
    }, AGENT_STARTUP_AUTO_UPDATE_DELAY_MS);

    return () => {
      disposed = true;
      clearTimeout(timer);
      window.removeEventListener("online", execute);
    };
  }, [notification]);
}

/** 必须挂载在工作台现有的 AntdApp Provider 内，以取得有效通知实例。 */
export function AgentStartupAutoUpdate() {
  useAgentStartupAutoUpdate();
  return null;
}
