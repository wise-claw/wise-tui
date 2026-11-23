import { memo, useMemo } from "react";
import { BranchesOutlined, ClusterOutlined, FolderOutlined, SlidersOutlined } from "@ant-design/icons";
import { WISE_GIT_PANEL_FOCUS_REQUESTED } from "../../constants/gitPanelEvents";
import {
  openEditMultiRepoWorkspaceModal,
  useMultiRepoWorkspaceStore,
} from "../../stores/multiRepoWorkspaceStore";
import type { Repository } from "../../types";
import { resolveMultiRepoWorkspaceMembers } from "../../utils/multiRepoWorkspace";
import { repositorySidebarDisplayName } from "../../utils/repositoryType";
import "./MultiRepoSessionScopeBar.css";

interface Props {
  multiRepoWorkspaceId: string;
  repositories: readonly Repository[];
}

export const MultiRepoSessionScopeBar = memo(function MultiRepoSessionScopeBar({
  multiRepoWorkspaceId,
  repositories,
}: Props) {
  const { workspaces } = useMultiRepoWorkspaceStore();
  const workspace = useMemo(
    () => workspaces.find((ws) => ws.id === multiRepoWorkspaceId) ?? null,
    [multiRepoWorkspaceId, workspaces],
  );
  const members = useMemo(
    () => resolveMultiRepoWorkspaceMembers(workspace, repositories),
    [workspace, repositories],
  );

  if (!workspace) {
    return (
      <div className="multi-repo-scope-bar" role="region" aria-label="多仓同步开发范围">
        <div className="multi-repo-scope-bar__left">
          <span className="multi-repo-scope-bar__badge">
            <ClusterOutlined />
            <span>多仓同步</span>
          </span>
          <span className="multi-repo-scope-bar__muted">该多仓工作区已解散（历史会话只读参考）</span>
        </div>
      </div>
    );
  }

  return (
    <div className="multi-repo-scope-bar" role="region" aria-label="多仓同步开发范围">
      <div className="multi-repo-scope-bar__left">
        <span className="multi-repo-scope-bar__badge">
          <ClusterOutlined />
          <span>多仓同步 · {members.length} 仓</span>
        </span>
        <span className="multi-repo-scope-bar__name" title={workspace.name}>
          {workspace.name}
        </span>
        <div className="multi-repo-scope-bar__repos">
          {members.length === 0 ? (
            <span className="multi-repo-scope-bar__muted">尚未添加仓库</span>
          ) : (
            members.map((repo) => (
              <button
                key={repo.id}
                type="button"
                className="multi-repo-scope-bar__repo-pill"
                title={`${repo.path}（点击定位到文件树）`}
                onClick={() => {
                  window.dispatchEvent(
                    new CustomEvent("wise:multi-repo-focus-repository", {
                      detail: { repositoryPath: repo.path },
                    }),
                  );
                }}
              >
                <FolderOutlined style={{ fontSize: 10 }} />
                <span>{repositorySidebarDisplayName(repo)}</span>
              </button>
            ))
          )}
        </div>
      </div>
      <div className="multi-repo-scope-bar__actions">
        <button
          type="button"
          className="multi-repo-scope-bar__btn"
          title="查看该多仓工作区内所有仓库的 Git 变更"
          onClick={() => {
            window.dispatchEvent(
              new CustomEvent(WISE_GIT_PANEL_FOCUS_REQUESTED, {
                detail: { multiRepoWorkspaceId: workspace.id },
              }),
            );
          }}
        >
          <BranchesOutlined />
          <span>Git 变更</span>
        </button>
        <button
          type="button"
          className="multi-repo-scope-bar__btn"
          title="随时增减多仓工作区包含的仓库"
          onClick={() => openEditMultiRepoWorkspaceModal(workspace.id)}
        >
          <SlidersOutlined />
          <span>调整仓库</span>
        </button>
      </div>
    </div>
  );
});
