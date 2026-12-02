import { useEffect } from "react";
import { ensureMacTerminalsDetected, isMacPlatform } from "../services/macosTerminal";
import { hydrateTerminalAppPreference } from "../services/terminalAppPreference";
import { hydrateGlobalExternalTerminalPreExecCommand } from "../services/externalTerminalPreExecCommand";

/** 应用启动时在 macOS 上预加载终端检测结果、默认终端偏好与全局预执行命令。 */
export function useMacTerminalDetectionBootstrap(): void {
  useEffect(() => {
    if (!isMacPlatform()) return;
    void (async () => {
      await ensureMacTerminalsDetected();
      await Promise.all([
        hydrateTerminalAppPreference(),
        hydrateGlobalExternalTerminalPreExecCommand(),
      ]);
    })();
  }, []);
}
