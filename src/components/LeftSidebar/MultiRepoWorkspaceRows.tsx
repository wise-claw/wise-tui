import { useEffect, useMemo, useState } from "react";
import { App as AntdApp, Input, Modal, Popconfirm } from "antd";
import {
  CloseOutlined,
  ClusterOutlined,
  DeleteOutlined,
  DownOutlined,
  EditOutlined,
  FolderOutlined,
  PlusOutlined,
  RightOutlined,
  SlidersOutlined,
} from "@ant-design/icons";
import type { ClaudeSession, Repository } from "../../types";
import type { MultiRepoWorkspace } from "../../types/multiRepoWorkspace";
import {
  deleteMultiRepoWorkspace,
  openEditMultiRepoWorkspaceModal,
  removeRepositoryFromMultiRepoWorkspace,
  updateMultiRepoWorkspace,
  useMultiRepoWorkspaceStore,
} from "../../stores/multiRepoWorkspaceStore";
import { closeRepositoryGroup, useGroupNavigation } from "../../stores/collabGroupNavigationStore";
import {
  listMultiRepoWorkspaceSessions,
  resolveMultiRepoWorkspaceMembers,
} from "../../utils/multiRepoWorkspace";
import { formatWorkspaceSidebarRelativeTime, workspaceSidebarSessionUpdatedAt } from "../../utils/repositoryWorkspaceTree";
import { repositorySidebarDisplayName } from "../../utils/repositoryType";
import { getSessionPreview } from "../ProgressMonitorPanel/historySessionDrawerChrome";
import { RunningMainSessionDot } from "./RunningMainSessionDot";
import {
  MultiRepoGitDirtyIndicator,
  MultiRepoMemberGitDirtyDot,
} from "./RepositoryGitDirtyIndicator";
import { useSyncWorkspaceGitDirtyPaths } from "../../stores/workspaceGitDirtyStore";
import { MoreIcon } from "./SidebarIcons";
import { SidebarMoreMenuDropdown } from "./SidebarMoreMenuDropdown";
import "./MultiRepoWorkspaceRows.css";

interface Props {
  repositories: readonly Repository[];
  sessions: readonly ClaudeSession[];
  activeSessionId?: string | null;
  filterQuery?: string;
  expandOnlySyncRequest?: { nonce: number; workspaceIds: ReadonlySet<string> } | null;
  onSelectMultiRepoWorkspace?: (workspace: MultiRepoWorkspace) => void;
  onNewSessionForMultiRepoWorkspace?: (workspace: MultiRepoWorkspace) => void;
  onSelectSession?: (sessionId: string) => void;
  onArchiveSession?: (sessionId: string) => void;
}

export function MultiRepoWorkspaceRows({
  repositories,
  sessions,
  activeSessionId = null,
  filterQuery = "",
  expandOnlySyncRequest = null,
  onSelectMultiRepoWorkspace,
  onNewSessionForMultiRepoWorkspace,
  onSelectSession,
  onArchiveSession,
}: Props) {
  const { message } = AntdApp.useApp();
  const { workspaces, activeWorkspaceId } = useMultiRepoWorkspaceStore();
  const { globalAgentId } = useGroupNavigation();
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [renamingWorkspace, setRenamingWorkspace] = useState<MultiRepoWorkspace | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    if (!activeWorkspaceId) return;
    setExpandedIds((prev) => {
      if (prev.has(activeWorkspaceId)) return prev;
      const next = new Set(prev);
      next.add(activeWorkspaceId);
      return next;
    });
  }, [activeWorkspaceId]);

  useEffect(() => {
    if (!expandOnlySyncRequest) return;
    setExpandedIds(new Set(expandOnlySyncRequest.workspaceIds));
  }, [expandOnlySyncRequest]);

  const normalizedFilter = filterQuery.trim().toLowerCase();

  const visibleWorkspaces = useMemo(() => {
    if (!normalizedFilter) return workspaces;
    return workspaces.filter((ws) => {
      if (ws.name.toLowerCase().includes(normalizedFilter)) return true;
      const members = resolveMultiRepoWorkspaceMembers(ws, repositories);
      if (
        members.some(
          (repo) =>
            repositorySidebarDisplayName(repo).toLowerCase().includes(normalizedFilter) ||
            repo.path.toLowerCase().includes(normalizedFilter),
        )
      ) {
        return true;
      }
      const wsSessions = listMultiRepoWorkspaceSessions(sessions, ws.id);
      return wsSessions.some((session) =>
        (getSessionPreview(session) || "").toLowerCase().includes(normalizedFilter),
      );
    });
  }, [normalizedFilter, repositories, sessions, workspaces]);

  const workspaceEntries = useMemo(
    () =>
      visibleWorkspaces.map((workspace) => {
        const members = resolveMultiRepoWorkspaceMembers(workspace, repositories);
        return {
          workspace,
          members,
          memberPaths: members.map((repo) => repo.path),
        };
      }),
    [repositories, visibleWorkspaces],
  );

  const allMemberPaths = useMemo(
    () => workspaceEntries.flatMap((entry) => entry.memberPaths),
    [workspaceEntries],
  );
  useSyncWorkspaceGitDirtyPaths(allMemberPaths);

  if (workspaceEntries.length === 0) {
    return null;
  }

  const toggleExpand = (workspaceId: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(workspaceId)) next.delete(workspaceId);
      else next.add(workspaceId);
      return next;
    });
  };

  const submitRename = () => {
    if (!renamingWorkspace) return;
    const trimmed = renameValue.trim();
    if (!trimmed) {
      message.warning("多仓工作区名称不能为空");
      return;
    }
    updateMultiRepoWorkspace(renamingWorkspace.id, { name: trimmed });
    setRenamingWorkspace(null);
    setRenameValue("");
  };

  return (
    <div className="multi-repo-ws-group" aria-label="多仓同步工作区">
      {workspaceEntries.map(({ workspace, members, memberPaths }) => {
        const wsSessions = listMultiRepoWorkspaceSessions(sessions, workspace.id);
        const isActive = !globalAgentId && activeWorkspaceId === workspace.id;
        const isExpanded = Boolean(normalizedFilter) || expandedIds.has(workspace.id);
        const hasRunningSession = wsSessions.some(
          (session) => session.status === "running" || session.status === "connecting",
        );

        const menuItems = [
          {
            key: "manage-repos",
            label: "调整成员仓库…",
            icon: <SlidersOutlined />,
          },
          {
            key: "new-session",
            label: "新建多仓同步会话",
            icon: <PlusOutlined />,
          },
          {
            key: "rename",
            label: "重命名",
            icon: <EditOutlined />,
          },
          { type: "divider" as const },
          {
            key: "delete",
            label: "解散多仓工作区",
            icon: <DeleteOutlined />,
            danger: true,
          },
        ];

        return (
          <div
            key={workspace.id}
            className="multi-repo-ws-item"
            data-multi-repo-workspace-id={workspace.id}
          >
            <div
              role="button"
              tabIndex={0}
              className={`multi-repo-ws-row${isActive ? " multi-repo-ws-row--active" : ""}`}
              title={`${workspace.name}（${members.map((r) => repositorySidebarDisplayName(r)).join("、") || "暂无仓库"}）`}
              onClick={() => {
                closeRepositoryGroup();
                setExpandedIds((prev) => {
                  if (prev.has(workspace.id)) return prev;
                  const next = new Set(prev);
                  next.add(workspace.id);
                  return next;
                });
                onSelectMultiRepoWorkspace?.(workspace);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  closeRepositoryGroup();
                  onSelectMultiRepoWorkspace?.(workspace);
                }
              }}
            >
              <button
                type="button"
                className="multi-repo-ws-row__chevron"
                aria-label={isExpanded ? "收起多仓工作区" : "展开多仓工作区"}
                aria-expanded={isExpanded}
                onClick={(event) => {
                  event.stopPropagation();
                  toggleExpand(workspace.id);
                }}
              >
                {isExpanded ? <DownOutlined /> : <RightOutlined />}
              </button>
              <span className="multi-repo-ws-row__icon" aria-hidden>
                <ClusterOutlined />
              </span>
              <span className="multi-repo-ws-row__name">{workspace.name}</span>
              {hasRunningSession ? <RunningMainSessionDot /> : null}
              <MultiRepoGitDirtyIndicator repositoryPaths={memberPaths} />
              <span className="multi-repo-ws-row__count">{members.length} 仓</span>
              <div
                className="multi-repo-ws-row__actions"
                onClick={(event) => event.stopPropagation()}
              >
                <button
                  type="button"
                  className="multi-repo-ws-row__btn"
                  title="新建多仓同步会话"
                  aria-label="新建多仓同步会话"
                  onClick={() => {
                    closeRepositoryGroup();
                    onNewSessionForMultiRepoWorkspace?.(workspace);
                  }}
                >
                  <PlusOutlined />
                </button>
                <button
                  type="button"
                  className="multi-repo-ws-row__btn"
                  title="调整成员仓库"
                  aria-label="调整成员仓库"
                  onClick={() => openEditMultiRepoWorkspaceModal(workspace.id)}
                >
                  <SlidersOutlined />
                </button>
                <Popconfirm
                  title={`解散「${workspace.name}」？`}
                  description="仅解散多仓组合，不会删除任何仓库或本地文件。"
                  okText="解散"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                  open={confirmDeleteId === workspace.id}
                  onOpenChange={(open) => {
                    if (!open && confirmDeleteId === workspace.id) {
                      setConfirmDeleteId(null);
                    }
                  }}
                  onConfirm={() => {
                    setConfirmDeleteId(null);
                    deleteMultiRepoWorkspace(workspace.id);
                    message.success(`已解散多仓工作区「${workspace.name}」`);
                  }}
                >
                  <SidebarMoreMenuDropdown
                    items={menuItems}
                    trigger={["click"]}
                    placement="bottomRight"
                    onMenuClick={({ key }) => {
                      if (key === "manage-repos") {
                        openEditMultiRepoWorkspaceModal(workspace.id);
                      } else if (key === "new-session") {
                        closeRepositoryGroup();
                        onNewSessionForMultiRepoWorkspace?.(workspace);
                      } else if (key === "rename") {
                        setRenamingWorkspace(workspace);
                        setRenameValue(workspace.name);
                      } else if (key === "delete") {
                        setConfirmDeleteId(workspace.id);
                      }
                    }}
                  >
                    <button
                      type="button"
                      className="multi-repo-ws-row__btn"
                      title="多仓工作区更多操作"
                      aria-label="多仓工作区更多操作"
                    >
                      <MoreIcon />
                    </button>
                  </SidebarMoreMenuDropdown>
                </Popconfirm>
              </div>
            </div>

            {isExpanded ? (
              <div className="multi-repo-ws-children">
                <div className="multi-repo-ws-members" aria-label="成员仓库范围">
                  {members.map((repo) => (
                    <span
                      key={repo.id}
                      className="multi-repo-ws-member-chip"
                      title={`${repo.path}（点击在文件树/Git 中定位）`}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (!isActive) {
                          closeRepositoryGroup();
                          onSelectMultiRepoWorkspace?.(workspace);
                        }
                        window.dispatchEvent(
                          new CustomEvent("wise:multi-repo-focus-repository", {
                            detail: { repositoryPath: repo.path },
                          }),
                        );
                      }}
                    >
                      <FolderOutlined style={{ fontSize: 10 }} />
                      <span className="multi-repo-ws-member-chip__name">
                        {repositorySidebarDisplayName(repo)}
                      </span>
                      <MultiRepoMemberGitDirtyDot repositoryPath={repo.path} />
                      <button
                        type="button"
                        className="multi-repo-ws-member-chip__remove"
                        aria-label={`从多仓移出 ${repositorySidebarDisplayName(repo)}`}
                        title="从此多仓工作区移出（不删除原仓库）"
                        onClick={(event) => {
                          event.stopPropagation();
                          removeRepositoryFromMultiRepoWorkspace(workspace.id, repo.id);
                          message.success(`已从「${workspace.name}」移出 ${repositorySidebarDisplayName(repo)}`);
                        }}
                      >
                        <CloseOutlined />
                      </button>
                    </span>
                  ))}
                  <button
                    type="button"
                    className="multi-repo-ws-member-add"
                    title="增减此多仓工作区的成员仓库"
                    onClick={(event) => {
                      event.stopPropagation();
                      openEditMultiRepoWorkspaceModal(workspace.id);
                    }}
                  >
                    <PlusOutlined style={{ fontSize: 9.5 }} />
                    <span>调整仓库</span>
                  </button>
                </div>

                {wsSessions.length > 0 ? (
                  <div className="multi-repo-ws-sessions" aria-label="多仓同步会话">
                    {wsSessions.slice(0, 8).map((session) => {
                      const sessionActive = isActive && activeSessionId === session.id;
                      const running =
                        session.status === "running" || session.status === "connecting";
                      const title = getSessionPreview(session) || "多仓同步新会话";
                      const timeLabel = formatWorkspaceSidebarRelativeTime(
                        workspaceSidebarSessionUpdatedAt(session),
                      );
                      return (
                        <div
                          key={session.id}
                          role="button"
                          tabIndex={0}
                          className={`multi-repo-ws-session-row${sessionActive ? " multi-repo-ws-session-row--active" : ""}`}
                          title={title}
                          onClick={(event) => {
                            event.stopPropagation();
                            closeRepositoryGroup();
                            onSelectSession?.(session.id);
                          }}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              closeRepositoryGroup();
                              onSelectSession?.(session.id);
                            }
                          }}
                        >
                          {running ? <span className="multi-repo-ws-session-row__dot" /> : null}
                          <span className="multi-repo-ws-session-row__title">{title}</span>
                          <span className="multi-repo-ws-session-row__time">{timeLabel}</span>
                          {onArchiveSession ? (
                            <button
                              type="button"
                              className="multi-repo-ws-session-row__archive"
                              title="归档会话"
                              aria-label="归档会话"
                              onClick={(event) => {
                                event.stopPropagation();
                                onArchiveSession(session.id);
                              }}
                            >
                              <CloseOutlined />
                            </button>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}

      <div className="multi-repo-ws-divider" />

      <Modal
        title="重命名多仓工作区"
        open={Boolean(renamingWorkspace)}
        okText="保存"
        cancelText="取消"
        width={360}
        zIndex={1060}
        onOk={submitRename}
        onCancel={() => setRenamingWorkspace(null)}
      >
        <Input
          autoFocus
          maxLength={64}
          value={renameValue}
          onChange={(event) => setRenameValue(event.target.value)}
          onPressEnter={submitRename}
          placeholder="输入多仓工作区名称"
        />
      </Modal>
    </div>
  );
}
