import { BranchesOutlined, FolderOutlined, InboxOutlined } from "@ant-design/icons";
import { Drawer } from "antd";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import {
  getWorktreeInboxSummary,
  subscribeWorktreeInboxChanged,
  type WorktreeInboxSummary,
} from "../../services/worktreeInbox";
import type { Repository } from "../../types";
import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { HoverHint } from "../shared/HoverHint";
import "./ComposerWorktreeModeToggle.css";

const LazyWorktreeInboxPanel = lazyWithRetry(() =>
  import("../WorktreeInboxPanel/WorktreeInboxPanel").then((m) => ({
    default: m.WorktreeInboxPanel,
  })),
);

export interface ComposerWorktreeModeToggleProps {
  enabled: boolean;
  onToggle: (next: boolean) => void;
  repositoryPath?: string | null;
  repositoryName?: string | null;
  disabled?: boolean;
  iconOnly?: boolean;
}

function repoBasename(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export function ComposerWorktreeModeToggle({
  enabled,
  onToggle,
  repositoryPath,
  repositoryName,
  disabled = false,
  iconOnly = false,
}: ComposerWorktreeModeToggleProps) {
  const [summary, setSummary] = useState<WorktreeInboxSummary | null>(null);
  const [inboxDrawerOpen, setInboxDrawerOpen] = useState(false);

  const normalizedRepo = repositoryPath?.trim() || "";

  const refreshSummary = useCallback(async () => {
    if (!normalizedRepo) {
      setSummary(null);
      return;
    }
    try {
      const s = await getWorktreeInboxSummary(normalizedRepo);
      setSummary(s);
    } catch {
      // 静默忽略非 Tauri 环境
    }
  }, [normalizedRepo]);

  useEffect(() => {
    void refreshSummary();
  }, [refreshSummary]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void subscribeWorktreeInboxChanged(() => {
      void refreshSummary();
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, [refreshSummary]);

  const drawerRepositories = useMemo<Repository[]>(() => {
    if (!normalizedRepo) return [];
    return [
      {
        id: 0,
        name: repositoryName?.trim() || repoBasename(normalizedRepo),
        path: normalizedRepo,
        repositoryType: "frontend",
        createdAt: "",
        updatedAt: "",
      },
    ];
  }, [normalizedRepo, repositoryName]);

  const pendingReview = summary?.readyForReview ?? 0;
  const runningCount = summary?.running ?? 0;

  const tooltip = enabled
    ? "隔离 Worktree 模式（已开启）：发送后自动在独立分支后台并行执行并过硬验证门闸，可连续派发多条任务；点击切回本地目录"
    : "当前在主仓库本地目录执行；点击切换为隔离 Worktree 并行模式（完成后进入异步验收收件箱）";

  return (
    <span className="app-composer-worktree-wrap">
      <HoverHint title={tooltip} placement="top">
        <button
          type="button"
          className={[
            "app-composer-worktree-pill",
            enabled ? "app-composer-worktree-pill--active" : "",
            iconOnly ? "app-composer-worktree-pill--icon-only" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          disabled={disabled || !normalizedRepo}
          aria-pressed={enabled}
          aria-label={enabled ? "隔离 Worktree 模式（已开启）" : "本地目录模式（点击切换 Worktree）"}
          onClick={() => onToggle(!enabled)}
        >
          {enabled ? <BranchesOutlined /> : <FolderOutlined />}
          {iconOnly ? null : (
            <span className="app-composer-worktree-pill__label">{enabled ? "Worktree" : "本地"}</span>
          )}
        </button>
      </HoverHint>

      {pendingReview > 0 || runningCount > 0 ? (
        <HoverHint
          title={
            pendingReview > 0
              ? `当前仓库有 ${pendingReview} 条 Worktree 产出待验收（运行中 ${runningCount} 条），点击打开验收收件箱`
              : `当前仓库有 ${runningCount} 条隔离 Worktree 任务运行中，点击查看进度`
          }
          placement="top"
        >
          <button
            type="button"
            className="app-composer-worktree-inbox-badge"
            onClick={() => setInboxDrawerOpen(true)}
            aria-label="打开异步验收收件箱"
          >
            <InboxOutlined />
            <span>
              <span className="app-composer-worktree-inbox-badge__label">
                {pendingReview > 0 ? "待验收 " : "运行 "}
              </span>
              {pendingReview > 0 ? pendingReview : runningCount}
            </span>
          </button>
        </HoverHint>
      ) : null}

      <Drawer
        title="并行编排与异步验收收件箱"
        placement="right"
        width={960}
        open={inboxDrawerOpen}
        destroyOnClose
        onClose={() => setInboxDrawerOpen(false)}
      >
        <Suspense fallback={null}>
          <LazyWorktreeInboxPanel
            repositories={drawerRepositories}
            activeRepositoryId={drawerRepositories.length > 0 ? 0 : null}
          />
        </Suspense>
      </Drawer>
    </span>
  );
}
