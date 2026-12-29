import { memo } from "react";
import { DeferredHoverTooltip } from "../shared/DeferredHoverTooltip";
import {
  useMultiRepoGitDirty,
  useWorkspaceGitDirty,
  type WorkspaceGitDirtyState,
} from "../../stores/workspaceGitDirtyStore";

export function formatGitDirtyTooltip(state: WorkspaceGitDirtyState): string {
  const { changedCount, stagedCount, unstagedCount } = state;
  if (stagedCount > 0 && unstagedCount > 0) {
    return `有 ${changedCount} 个文件变更（已暂存 ${stagedCount} · 未暂存 ${unstagedCount}）`;
  }
  if (stagedCount > 0) {
    return `有 ${changedCount} 个文件变更（已暂存 ${stagedCount}）`;
  }
  if (unstagedCount > 0) {
    return `有 ${changedCount} 个文件变更（未暂存 ${unstagedCount}）`;
  }
  return `有 ${changedCount} 个文件变更`;
}

function GitDirtyBadge({
  state,
  className = "",
}: {
  state: WorkspaceGitDirtyState;
  className?: string;
}) {
  if (state.changedCount <= 0) {
    return null;
  }
  const tooltip = formatGitDirtyTooltip(state);
  return (
    <DeferredHoverTooltip title={tooltip}>
      <span
        className={`app-repository-git-dirty-badge${className ? ` ${className}` : ""}`}
        aria-label={tooltip}
        data-changed-count={state.changedCount}
      >
        <span className="app-repository-git-dirty-badge__dot" aria-hidden="true" />
      </span>
    </DeferredHoverTooltip>
  );
}

export const RepositoryGitDirtyIndicator = memo(function RepositoryGitDirtyIndicator({
  repositoryPath,
}: {
  repositoryPath: string;
}) {
  const dirty = useWorkspaceGitDirty(repositoryPath);
  return <GitDirtyBadge state={dirty} />;
});

export const MultiRepoGitDirtyIndicator = memo(function MultiRepoGitDirtyIndicator({
  repositoryPaths,
}: {
  repositoryPaths: readonly string[];
}) {
  const dirty = useMultiRepoGitDirty(repositoryPaths);
  return <GitDirtyBadge state={dirty} className="app-repository-git-dirty-badge--multi" />;
});

export const MultiRepoMemberGitDirtyDot = memo(function MultiRepoMemberGitDirtyDot({
  repositoryPath,
}: {
  repositoryPath: string;
}) {
  const dirty = useWorkspaceGitDirty(repositoryPath);
  if (dirty.changedCount <= 0) {
    return null;
  }
  const tooltip = formatGitDirtyTooltip(dirty);
  return (
    <span
      className="multi-repo-ws-member-chip__dirty-dot"
      title={tooltip}
      aria-label={tooltip}
    />
  );
});
