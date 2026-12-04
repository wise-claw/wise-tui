import { useCallback, useState } from "react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { App as AntApp, Button, Empty, Tooltip } from "antd";
import {
  FolderOpenOutlined,
  SendOutlined,
  UploadOutlined,
} from "@ant-design/icons";
import {
  formatCollabError,
  importBotWorkspaceFile,
} from "../../../services/collaboration";
import { openInFinder } from "../../../services/repository";
import { RepositoryFilesExplorer } from "../../GitPanel/RepositoryFilesExplorer";
import "../../GitPanel/index.css";

export function BotFilesPanel({
  agentId,
  workspacePath,
  refreshKey: _refreshKey = 0,
  activeFilePath = null,
  onOpenFile,
  onFileDeleted: _onFileDeleted,
  onCitePath,
}: {
  agentId: string;
  workspacePath: string | null;
  refreshKey?: number;
  activeFilePath?: string | null;
  onOpenFile?: (relativePath: string) => void;
  onFileDeleted?: (relativePath: string) => void;
  onCitePath?: (relativePath: string) => void;
}) {
  const { message } = AntApp.useApp();
  const [search, setSearch] = useState("");
  const [importRevision, setImportRevision] = useState(0);

  const handleOpenFile = useCallback(
    (relativePath: string) => {
      if (onOpenFile) {
        onOpenFile(relativePath);
        return;
      }
      if (workspacePath) {
        const normalizedRoot = workspacePath.replace(/\/+$/, "");
        void openInFinder(`${normalizedRoot}/${relativePath}`).catch((e) =>
          message.error(formatCollabError(e)),
        );
      }
    },
    [message, onOpenFile, workspacePath],
  );

  const handleImport = useCallback(async () => {
    try {
      const picked = await openFileDialog({
        multiple: true,
        directory: false,
        title: "导入文件到智能体工作区",
      });
      if (!picked) return;
      const paths = Array.isArray(picked) ? picked : [picked];
      for (const src of paths) {
        await importBotWorkspaceFile(agentId, src, "uploads");
      }
      message.success(`已导入 ${paths.length} 个文件到 uploads/`);
      setImportRevision((v) => v + 1);
    } catch (e) {
      message.error(formatCollabError(e));
    }
  }, [agentId, message]);

  const trimmedPath = workspacePath?.trim() ?? "";

  if (!trimmedPath) {
    return (
      <div className="bot-files-panel bot-files-panel--empty">
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="工作区目录尚未就绪" />
      </div>
    );
  }

  return (
    <div className="bot-files-panel">
      <div className="bot-files-panel__tree">
        <RepositoryFilesExplorer
          key={`${agentId}:${trimmedPath}:${importRevision}`}
          repositoryPath={trimmedPath}
          repositoryLabel="工作区根目录"
          search={search}
          showSearchField
          onSearchChange={setSearch}
          onClearExplorerSearch={() => setSearch("")}
          onOpenFile={(relativePath) => handleOpenFile(relativePath)}
          headerPrefix={
            <span className="bot-files-panel__prefix">
              <Tooltip title="导入文件到工作区（uploads/）">
                <Button
                  size="small"
                  type="text"
                  icon={<UploadOutlined />}
                  aria-label="导入文件到工作区"
                  onClick={() => void handleImport()}
                />
              </Tooltip>
              <Tooltip title={`在访达中打开：${trimmedPath}`}>
                <Button
                  size="small"
                  type="text"
                  icon={<FolderOpenOutlined />}
                  aria-label="在访达中打开工作区"
                  onClick={() =>
                    void openInFinder(trimmedPath).catch((e) =>
                      message.error(formatCollabError(e)),
                    )
                  }
                />
              </Tooltip>
              {activeFilePath && onCitePath ? (
                <Tooltip title={`在对话中引用当前文件：${activeFilePath}`}>
                  <Button
                    size="small"
                    type="text"
                    icon={<SendOutlined />}
                    aria-label="引用当前文件到对话"
                    onClick={() => onCitePath(activeFilePath)}
                  />
                </Tooltip>
              ) : null}
            </span>
          }
        />
      </div>
    </div>
  );
}
