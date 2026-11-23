import { useCallback, useEffect, useState } from "react";
import {
  loadTopbarChromeDefaultsFromStore,
  WISE_TOPBAR_CHROME_DEFAULT_CHANGED,
} from "../services/wiseDefaultConfigStore";

/** 主会话顶栏工具图标是否显示（`wise.defaultConfig.v1`）。 */
export function useWiseTopbarChromeVisibility(): {
  showLlmProxyTopbar: boolean;
  showFccTopbar: boolean;
  showFccTrafficTopbar: boolean;
  showOpencodeProxyTopbar: boolean;
  showSessionDataLinkTopbar: boolean;
  showSessionFeedbackLoopTopbar: boolean;
  showRemoteEntryTopbar: boolean;
  showTopbarRepositoryName: boolean;
  showTopbarOpenInTerminal: boolean;
  showTopbarOpenDirectory: boolean;
} {
  const [showLlmProxyTopbar, setShowLlmProxyTopbar] = useState(false);
  const [showFccTopbar, setShowFccTopbar] = useState(false);
  const [showFccTrafficTopbar, setShowFccTrafficTopbar] = useState(false);
  const [showOpencodeProxyTopbar, setShowOpencodeProxyTopbar] = useState(false);
  const [showSessionDataLinkTopbar, setShowSessionDataLinkTopbar] = useState(true);
  const [showSessionFeedbackLoopTopbar, setShowSessionFeedbackLoopTopbar] = useState(true);
  const [showRemoteEntryTopbar, setShowRemoteEntryTopbar] = useState(false);
  const [showTopbarRepositoryName, setShowTopbarRepositoryName] = useState(false);
  const [showTopbarOpenInTerminal, setShowTopbarOpenInTerminal] = useState(false);
  const [showTopbarOpenDirectory, setShowTopbarOpenDirectory] = useState(false);

  const apply = useCallback(
    (next: {
      showLlmProxyTopbar?: boolean;
      showFccTopbar?: boolean;
      showFccTrafficTopbar?: boolean;
      showOpencodeProxyTopbar?: boolean;
      showSessionDataLinkTopbar?: boolean;
      showSessionFeedbackLoopTopbar?: boolean;
      showRemoteEntryTopbar?: boolean;
      showTopbarRepositoryName?: boolean;
      showTopbarOpenInTerminal?: boolean;
      showTopbarOpenDirectory?: boolean;
    }) => {
      if (typeof next.showLlmProxyTopbar === "boolean") {
        setShowLlmProxyTopbar(next.showLlmProxyTopbar);
      }
      if (typeof next.showFccTopbar === "boolean") {
        setShowFccTopbar(next.showFccTopbar);
      }
      if (typeof next.showFccTrafficTopbar === "boolean") {
        setShowFccTrafficTopbar(next.showFccTrafficTopbar);
      }
      if (typeof next.showOpencodeProxyTopbar === "boolean") {
        setShowOpencodeProxyTopbar(next.showOpencodeProxyTopbar);
      }
      if (typeof next.showSessionDataLinkTopbar === "boolean") {
        setShowSessionDataLinkTopbar(next.showSessionDataLinkTopbar);
      }
      if (typeof next.showSessionFeedbackLoopTopbar === "boolean") {
        setShowSessionFeedbackLoopTopbar(next.showSessionFeedbackLoopTopbar);
      }
      if (typeof next.showRemoteEntryTopbar === "boolean") {
        setShowRemoteEntryTopbar(next.showRemoteEntryTopbar);
      }
      if (typeof next.showTopbarRepositoryName === "boolean") {
        setShowTopbarRepositoryName(next.showTopbarRepositoryName);
      }
      if (typeof next.showTopbarOpenInTerminal === "boolean") {
        setShowTopbarOpenInTerminal(next.showTopbarOpenInTerminal);
      }
      if (typeof next.showTopbarOpenDirectory === "boolean") {
        setShowTopbarOpenDirectory(next.showTopbarOpenDirectory);
      }
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    void loadTopbarChromeDefaultsFromStore().then((loaded) => {
      if (!cancelled) apply(loaded);
    });
    const onChanged = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          showLlmProxyTopbar?: boolean;
          showFccTopbar?: boolean;
          showFccTrafficTopbar?: boolean;
          showSessionDataLinkTopbar?: boolean;
          showSessionFeedbackLoopTopbar?: boolean;
          showRemoteEntryTopbar?: boolean;
          showTopbarRepositoryName?: boolean;
          showTopbarOpenInTerminal?: boolean;
          showTopbarOpenDirectory?: boolean;
        }>
      ).detail;
      if (detail) apply(detail);
    };
    window.addEventListener(WISE_TOPBAR_CHROME_DEFAULT_CHANGED, onChanged);
    return () => {
      cancelled = true;
      window.removeEventListener(WISE_TOPBAR_CHROME_DEFAULT_CHANGED, onChanged);
    };
  }, [apply]);

  return {
    showLlmProxyTopbar,
    showFccTopbar,
    showFccTrafficTopbar,
    showOpencodeProxyTopbar,
    showSessionDataLinkTopbar,
    showSessionFeedbackLoopTopbar,
    showRemoteEntryTopbar,
    showTopbarRepositoryName,
    showTopbarOpenInTerminal,
    showTopbarOpenDirectory,
  };
}
