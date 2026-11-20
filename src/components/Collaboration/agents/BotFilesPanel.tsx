import { useCallback, useEffect, useState } from "react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import {
  App as AntApp,
  Breadcrumb,
  Button,
  Empty,
  Input,
  Modal,
  Popconfirm,
  Space,
  Tooltip,
  Typography,
} from "antd";
import {
  DeleteOutlined,
  FileAddOutlined,
  FileTextOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  ReloadOutlined,
  SaveOutlined,
  SendOutlined,
  UploadOutlined,
} from "@ant-design/icons";
import type { BotWorkspaceFileContent, BotWorkspaceFileEntry } from "../../../types/collaboration";
import {
  deleteBotWorkspaceFile,
  formatCollabError,
  importBotWorkspaceFile,
  listBotWorkspaceFiles,
  readBotWorkspaceFile,
  writeBotWorkspaceFile,
} from "../../../services/collaboration";
import { openInFinder } from "../../../services/repository";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function BotFilesPanel({
  agentId,
  workspacePath,
  refreshKey = 0,
  onCitePath,
}: {
  agentId: string;
  workspacePath: string | null;
  refreshKey?: number;
  onCitePath?: (relativePath: string) => void;
}) {
  const { message } = AntApp.useApp();
  const [currentDir, setCurrentDir] = useState("");
  const [entries, setEntries] = useState<BotWorkspaceFileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<BotWorkspaceFileContent | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [creatingPath, setCreatingPath] = useState<string | null>(null);

  const loadDir = useCallback(
    async (dir = currentDir) => {
      setLoading(true);
      try {
        const list = await listBotWorkspaceFiles(agentId, dir);
        setEntries(list);
      } catch (e) {
        message.error(formatCollabError(e));
      } finally {
        setLoading(false);
      }
    },
    [agentId, currentDir, message],
  );

  useEffect(() => {
    setCurrentDir("");
    setSelected(null);
    setDirty(false);
  }, [agentId]);

  useEffect(() => {
    void loadDir(currentDir);
  }, [currentDir, loadDir, refreshKey]);

  const openFile = async (relativePath: string) => {
    try {
      const content = await readBotWorkspaceFile(agentId, relativePath);
      setSelected(content);
      setEditDraft(content.content);
      setDirty(false);
    } catch (e) {
      message.error(formatCollabError(e));
    }
  };

  const handleSave = async () => {
    if (!selected || saving) return;
    setSaving(true);
    try {
      const updated = await writeBotWorkspaceFile(agentId, selected.relativePath, editDraft);
      setSelected(updated);
      setEditDraft(updated.content);
      setDirty(false);
      message.success(`已保存 ${updated.relativePath}`);
      void loadDir(currentDir);
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setSaving(false);
    }
  };

  const handleCreateFile = async () => {
    const raw = creatingPath?.trim();
    if (!raw) return;
    const rel = currentDir ? `${currentDir}/${raw}` : raw;
    try {
      const created = await writeBotWorkspaceFile(agentId, rel, "");
      setCreatingPath(null);
      setSelected(created);
      setEditDraft("");
      setDirty(false);
      message.success(`已创建 ${created.relativePath}`);
      void loadDir(currentDir);
    } catch (e) {
      message.error(formatCollabError(e));
    }
  };

  const handleImport = async () => {
    try {
      const picked = await openFileDialog({ multiple: true, directory: false, title: "导入文件到智能体工作区" });
      if (!picked) return;
      const paths = Array.isArray(picked) ? picked : [picked];
      for (const src of paths) {
        await importBotWorkspaceFile(agentId, src, currentDir || "uploads");
      }
      message.success(`已导入 ${paths.length} 个文件`);
      void loadDir(currentDir);
    } catch (e) {
      message.error(formatCollabError(e));
    }
  };

  const segments = currentDir ? currentDir.split("/").filter(Boolean) : [];

  return (
    <div className="bot-inspector-section">
      <div className="bot-inspector-toolbar">
        <Space size={4} wrap>
          <Button size="small" icon={<FileAddOutlined />} onClick={() => setCreatingPath("")}>
            新建文件
          </Button>
          <Button size="small" icon={<UploadOutlined />} onClick={() => void handleImport()}>
            导入文件
          </Button>
          {workspacePath && (
            <Tooltip title={`在访达中打开：${workspacePath}`}>
              <Button
                size="small"
                icon={<FolderOpenOutlined />}
                onClick={() => void openInFinder(workspacePath).catch((e) => message.error(formatCollabError(e)))}
              />
            </Tooltip>
          )}
          <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => void loadDir(currentDir)} />
        </Space>
      </div>

      <Breadcrumb
        style={{ fontSize: 12, marginBottom: 8 }}
        items={[
          {
            title: (
              <a
                onClick={(e) => {
                  e.preventDefault();
                  setCurrentDir("");
                  setSelected(null);
                }}
              >
                工作区根目录
              </a>
            ),
          },
          ...segments.map((seg, idx) => {
            const path = segments.slice(0, idx + 1).join("/");
            return {
              title: (
                <a
                  onClick={(e) => {
                    e.preventDefault();
                    setCurrentDir(path);
                    setSelected(null);
                  }}
                >
                  {seg}
                </a>
              ),
            };
          }),
        ]}
      />

      {selected ? (
        <div className="bot-file-editor">
          <div className="bot-file-editor__bar">
            <Space size={6} wrap>
              <Button size="small" onClick={() => setSelected(null)}>
                返回列表
              </Button>
              <Typography.Text strong style={{ fontSize: 12 }}>
                {selected.relativePath}
              </Typography.Text>
              <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                {formatBytes(selected.sizeBytes)}
              </Typography.Text>
            </Space>
            <Space size={4}>
              {onCitePath && (
                <Tooltip title="在对话中引用该文件">
                  <Button
                    size="small"
                    icon={<SendOutlined />}
                    onClick={() => onCitePath(selected.relativePath)}
                  >
                    引用
                  </Button>
                </Tooltip>
              )}
              {!selected.isBinary && !selected.truncated && selected.relativePath !== "agent.json" && (
                <Button
                  size="small"
                  type="primary"
                  icon={<SaveOutlined />}
                  disabled={!dirty}
                  loading={saving}
                  onClick={() => void handleSave()}
                >
                  保存
                </Button>
              )}
            </Space>
          </div>
          {selected.isBinary ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="该文件为二进制格式，可点击顶部目录按钮在系统应用中打开"
            />
          ) : (
            <Input.TextArea
              className="bot-file-editor__textarea"
              rows={16}
              readOnly={selected.truncated || selected.relativePath === "agent.json"}
              value={editDraft}
              onChange={(e) => {
                setEditDraft(e.target.value);
                setDirty(true);
              }}
            />
          )}
        </div>
      ) : entries.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前目录为空，可新建文件或导入资料" />
      ) : (
        <ul className="bot-file-list">
          {entries.map((entry) => (
            <li key={entry.relativePath} className="bot-file-row">
              <button
                type="button"
                className="bot-file-row__main"
                onClick={() => {
                  if (entry.isDir) {
                    setCurrentDir(entry.relativePath);
                  } else {
                    void openFile(entry.relativePath);
                  }
                }}
              >
                {entry.isDir ? <FolderOutlined /> : <FileTextOutlined />}
                <span className="bot-file-row__name" title={entry.relativePath}>
                  {entry.name}
                </span>
                {!entry.isDir && <span className="bot-file-row__meta">{formatBytes(entry.sizeBytes)}</span>}
              </button>
              <Space size={2}>
                {!entry.isDir && onCitePath && (
                  <Tooltip title="引用到对话">
                    <Button
                      size="small"
                      type="text"
                      icon={<SendOutlined />}
                      onClick={() => onCitePath(entry.relativePath)}
                    />
                  </Tooltip>
                )}
                {entry.relativePath !== "agent.json" && (
                  <Popconfirm
                    title={`删除「${entry.name}」？`}
                    okText="删除"
                    cancelText="取消"
                    onConfirm={async () => {
                      try {
                        await deleteBotWorkspaceFile(agentId, entry.relativePath);
                        message.success(`已删除 ${entry.name}`);
                        void loadDir(currentDir);
                      } catch (e) {
                        message.error(formatCollabError(e));
                      }
                    }}
                  >
                    <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label={`删除${entry.name}`} />
                  </Popconfirm>
                )}
              </Space>
            </li>
          ))}
        </ul>
      )}

      <Modal
        title="新建工作区文件"
        open={creatingPath != null}
        okText="创建"
        cancelText="取消"
        onCancel={() => setCreatingPath(null)}
        onOk={() => void handleCreateFile()}
      >
        <Input
          placeholder="例如：notes/briefing-template.md"
          value={creatingPath ?? ""}
          onChange={(e) => setCreatingPath(e.target.value)}
          onPressEnter={() => void handleCreateFile()}
        />
      </Modal>
    </div>
  );
}
