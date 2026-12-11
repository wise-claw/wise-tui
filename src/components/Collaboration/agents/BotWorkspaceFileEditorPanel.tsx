import {
  Suspense,
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { App as AntApp, Spin } from "antd";
import { lazyWithRetry } from "../../../utils/lazyWithRetry";
import { useRepositoryFileEditor } from "../../../hooks/useRepositoryFileEditor";
import { ErrorBoundary } from "../../ErrorBoundary";

const LazyRepositoryFileEditorPanel = lazyWithRetry(() =>
  import("../../RepositoryFileEditorPanel").then((m) => ({
    default: m.RepositoryFileEditorPanel,
  })),
);

const LazyRepositoryFilePreviewModal = lazyWithRetry(() =>
  import("../../RepositoryFilePreviewModal").then((m) => ({
    default: m.RepositoryFilePreviewModal,
  })),
);

/** 隔离 Bot 工作区文件编辑器的 paneIndex，避免与主工作台多屏 pane 0..N 冲突。 */
export const BOT_STUDIO_FILE_EDITOR_PANE_INDEX = 1001;
export const GLOBAL_AGENT_FILE_EDITOR_PANE_INDEX = 1002;

function readDocumentDarkTheme(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.getAttribute("data-wise-theme") === "dark";
}

function useResolvedDarkTheme(darkProp?: boolean): boolean {
  const [domDark, setDomDark] = useState<boolean>(readDocumentDarkTheme);

  useEffect(() => {
    if (darkProp !== undefined || typeof document === "undefined") return;
    setDomDark(readDocumentDarkTheme());
    const observer = new MutationObserver(() => {
      setDomDark(readDocumentDarkTheme());
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-wise-theme"],
    });
    return () => observer.disconnect();
  }, [darkProp]);

  return darkProp ?? domDark;
}

function isProtectedBotInternalFile(relativePath: string | null | undefined): boolean {
  if (!relativePath) return false;
  const normalized = relativePath.trim().replace(/^\/+/, "");
  return normalized === "agent.json";
}

export interface UseBotWorkspaceFileEditorOptions {
  workspacePath: string | null;
  paneIndex: number;
  onFileSaved?: () => void;
}

export function useBotWorkspaceFileEditor({
  workspacePath,
  paneIndex,
  onFileSaved,
}: UseBotWorkspaceFileEditorOptions) {
  const { message } = AntApp.useApp();
  const protectedWarnedRef = useRef(false);
  const editor = useRepositoryFileEditor({
    repositoryPath: workspacePath,
    paneIndex,
  });

  const openWorkspaceFile = useCallback(
    (relativePath: string) => {
      const normalized = relativePath.trim();
      if (!normalized) return;
      if (!workspacePath?.trim()) {
        message.warning("尚未解析到智能体工作区目录，请稍后重试");
        return;
      }
      if (isProtectedBotInternalFile(normalized)) {
        protectedWarnedRef.current = false;
      }
      editor.openRepositoryFile(normalized, { fileRootPath: workspacePath });
    },
    [editor, message, workspacePath],
  );

  const handleTabContentChange = useCallback(
    (relativePath: string, content: string) => {
      if (isProtectedBotInternalFile(relativePath)) {
        if (!protectedWarnedRef.current) {
          protectedWarnedRef.current = true;
          message.info("agent.json 为智能体内部配置文件（只读），请通过右上角「设置」修改");
        }
        return;
      }
      editor.updateFileEditorTabContent(relativePath, content);
    },
    [editor, message],
  );

  const handleSave = useCallback(() => {
    if (isProtectedBotInternalFile(editor.fileEditorActivePath)) {
      message.info("agent.json 为智能体内部配置文件（只读），请通过右上角「设置」修改");
      return;
    }
    void editor.saveEditor().then(() => {
      onFileSaved?.();
    });
  }, [editor, message, onFileSaved]);

  const handleFileDeleted = useCallback(() => {
    editor.refreshOpenEditorTabsFromDisk({ trigger: "focus" });
  }, [editor]);

  return {
    ...editor,
    workspacePath,
    paneIndex,
    openWorkspaceFile,
    handleTabContentChange,
    handleSave,
    handleFileDeleted,
  };
}

export type BotWorkspaceFileEditorController = ReturnType<typeof useBotWorkspaceFileEditor>;

export interface BotWorkspaceFileEditorHostProps {
  controller: BotWorkspaceFileEditorController;
  activeSessionId: string | null;
  dark?: boolean;
}

function EditorLoadingFallback() {
  return (
    <div className="app-file-editor-loading">
      <Spin size="small" />
    </div>
  );
}

export const BotWorkspaceFileEditorHost = memo(function BotWorkspaceFileEditorHost({
  controller,
  activeSessionId,
  dark: darkProp,
}: BotWorkspaceFileEditorHostProps) {
  const dark = useResolvedDarkTheme(darkProp);

  const activeTab =
    controller.fileEditorTabs.find((tab) => tab.relativePath === controller.fileEditorActivePath) ??
    null;

  return (
    <>
      {controller.editorVisible ? (
        <section
          className="bot-file-editor-panel"
          aria-label="工作区文件编辑器"
        >
          <ErrorBoundary type="local" fallbackTitle="工作区文件编辑器出错">
            <Suspense fallback={<EditorLoadingFallback />}>
              <LazyRepositoryFileEditorPanel
                paneIndex={controller.paneIndex}
                activePath={controller.fileEditorActivePath}
                activeSessionId={activeSessionId}
                dark={dark}
                dirty={
                  isProtectedBotInternalFile(controller.fileEditorActivePath)
                    ? false
                    : controller.editorDirty
                }
                mdPreviewByPath={controller.mdPreviewByPath}
                onMdPreviewTabChange={controller.setEditorTabMdPreview}
                repositoryPath={activeTab?.rootPath || controller.workspacePath || null}
                saving={controller.editorSaving}
                tabs={controller.fileEditorTabs}
                onActivePathChange={controller.setFileEditorActivePath}
                onClosePanel={controller.closeFileEditorPanel}
                onCloseTab={controller.closeFileEditorTab}
                onReloadTab={(rel) => void controller.reloadEditorTabFromDisk(rel)}
                onSave={controller.handleSave}
                onTabContentChange={controller.handleTabContentChange}
                onNavigateToFile={controller.openWorkspaceFile}
                onNavigateImageTab={(rel, delta) => void controller.navigateRepositoryImageTab(rel, delta)}
                onOpenRepositoryFile={controller.openRepositoryFile}
              />
            </Suspense>
          </ErrorBoundary>
        </section>
      ) : null}

      {controller.repositoryBinaryPreview ? (
        <Suspense fallback={null}>
          <LazyRepositoryFilePreviewModal
            preview={controller.repositoryBinaryPreview}
            onClose={controller.closeRepositoryBinaryPreview}
            onNavigateImage={controller.navigateRepositoryImagePreview}
          />
        </Suspense>
      ) : null}
    </>
  );
});
