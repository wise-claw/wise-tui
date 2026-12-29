import { memo, useLayoutEffect, useRef } from "react";
import { HoverHint } from "../shared/HoverHint";
import type { MouseEvent } from "react";
import { Button, Space } from "antd";
import { ArrowDownOutlined, ArrowUpOutlined, CheckOutlined, ReloadOutlined } from "@ant-design/icons";
import { needsPublishBranch } from "../../services/gitCommitPullPush";
import { GIT_PUSH_SHORTCUT_LABEL, GIT_PULL_SHORTCUT_LABEL } from "../../constants/gitUiEvents";
import type { GitStatusResponse } from "../../types";

interface GitSyncActionsProps {
  status: GitStatusResponse;
  loading: Record<string, boolean>;
  onFetch: () => void;
  onPull: () => void;
  onPush: () => void;
  /** 多仓区块头部等窄区域：隐藏「待提交」角标（左侧已有变更数）。 */
  hideStagedCount?: boolean;
  /** 多仓行内：仅图标、无 ahead/behind 数字，计数写入 HoverHint。 */
  compact?: boolean;
}

function invokeSyncAction(
  event: MouseEvent<HTMLElement>,
  kind: "fetch" | "pull" | "push",
  loading: Record<string, boolean>,
  invoke: () => void,
) {
  event.preventDefault();
  event.stopPropagation();
  if (loading[kind]) return;
  const busyKind = loading.fetch ? "fetch" : loading.pull ? "pull" : loading.push ? "push" : null;
  if (busyKind && busyKind !== kind) return;
  invoke();
}

export const GitSyncActions = memo(function GitSyncActions({
  status,
  loading,
  onFetch,
  onPull,
  onPush,
  hideStagedCount = false,
  compact = false,
}: GitSyncActionsProps) {
  const ahead = status.ahead ?? 0;
  const behind = status.behind ?? 0;
  const needsPublish = needsPublishBranch(status);
  const pullTitle = behind > 0 ? `拉取 · 落后 ${behind}` : "拉取";
  const pushTitle = needsPublish
    ? ahead > 0
      ? `本地分支尚未同步到远端 · 领先 ${ahead} · 点击发布`
      : "本地分支尚未同步到远端 · 点击发布"
    : ahead > 0
      ? `AI 生成提交信息并提交、拉取、推送 · 领先 ${ahead}`
      : "AI 生成提交信息并提交、拉取、推送；失败时可手填";
  const pushAriaLabel = needsPublish
    ? ahead > 0
      ? `发布分支到远端，领先 ${ahead} 个提交`
      : "发布分支到远端"
    : ahead > 0
      ? `推送，领先 ${ahead} 个提交`
      : "推送";
  const hasPullBadge = !compact && behind > 0;
  const showPullBadge = hasPullBadge && !loading.pull;
  const hasPushBadge = !compact && (ahead > 0 || needsPublish);
  const showPushBadge = hasPushBadge && !loading.push;
  const actionsHostRef = useRef<HTMLSpanElement | null>(null);
  const didMountRef = useRef(false);

  // macOS WKWebView 在 spin 图标切入 GPU 合成层时，父级透明容器偶发保留旧帧 ↑ / 角标残影；
  // 状态切换后强制触发一次 backing store 重绘。
  useLayoutEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    const el = actionsHostRef.current;
    if (!el || typeof window === "undefined") return;
    el.style.transform = "translateZ(0)";
    void el.offsetHeight;
    const rafId = window.requestAnimationFrame(() => {
      el.style.transform = "";
    });
    return () => {
      window.cancelAnimationFrame(rafId);
      el.style.transform = "";
    };
  }, [loading.fetch, loading.pull, loading.push]);

  return (
    <span ref={actionsHostRef} className="git-header-sync-actions-host">
      <Space size={compact ? 0 : 1} className="git-header-sync-actions">
      <HoverHint title="获取远程" placement="top">
        <span
          className={`git-sync-count-btn-wrap${loading.fetch ? " git-sync-count-btn-wrap--busy" : ""}`}
        >
          <Button
            key={loading.fetch ? "fetch-busy" : "fetch-idle"}
            type="text"
            size="small"
            className={`git-sync-count-btn${loading.fetch ? " git-sync-count-btn--busy" : ""}`}
            icon={<ReloadOutlined spin={loading.fetch} />}
            aria-label="获取远程"
            aria-busy={loading.fetch}
            onMouseDown={(event) => invokeSyncAction(event, "fetch", loading, onFetch)}
          />
        </span>
      </HoverHint>
      <HoverHint
        title={
          needsPublish
            ? "本地分支尚未同步到远端，请先发布后再拉取"
            : compact
              ? `${pullTitle}（${GIT_PULL_SHORTCUT_LABEL}）`
              : `拉取（${GIT_PULL_SHORTCUT_LABEL}）`
        }
        placement="top"
      >
        <span
          className={`git-sync-count-btn-wrap${loading.pull ? " git-sync-count-btn-wrap--busy" : ""}`}
        >
          <Button
            key={loading.pull ? "pull-busy" : "pull-idle"}
            type="text"
            size="small"
            className={`git-sync-count-btn${loading.pull ? " git-sync-count-btn--busy" : ""}`}
            icon={loading.pull ? <ReloadOutlined spin /> : <ArrowDownOutlined />}
            aria-label={
              needsPublish
                ? "本地分支尚未同步到远端，无法拉取"
                : behind > 0
                  ? `拉取，落后 ${behind} 个提交`
                  : "拉取"
            }
            aria-busy={loading.pull}
            disabled={needsPublish}
            onMouseDown={(event) => {
              if (needsPublish) {
                event.preventDefault();
                event.stopPropagation();
                return;
              }
              invokeSyncAction(event, "pull", loading, onPull);
            }}
          />
          {hasPullBadge ? (
            <span
              key={showPullBadge ? "pull-badge-show" : "pull-badge-hide"}
              className={`sync-count sync-count--behind${showPullBadge ? "" : " sync-count--placeholder"}`}
              aria-hidden={!showPullBadge || undefined}
              onMouseDown={
                showPullBadge
                  ? (event) => {
                      if (needsPublish) {
                        event.preventDefault();
                        event.stopPropagation();
                        return;
                      }
                      invokeSyncAction(event, "pull", loading, onPull);
                    }
                  : undefined
              }
            >
              {behind}
            </span>
          ) : null}
        </span>
      </HoverHint>
      <HoverHint title={`${pushTitle}（${GIT_PUSH_SHORTCUT_LABEL}）`} placement="top">
        <span
          className={`git-sync-count-btn-wrap${loading.push ? " git-sync-count-btn-wrap--busy" : ""}`}
        >
          <Button
            key={loading.push ? "push-busy" : "push-idle"}
            type="text"
            size="small"
            className={`git-sync-count-btn${loading.push ? " git-sync-count-btn--busy" : ""}${
              needsPublish && !loading.push ? " git-sync-count-btn--publish" : ""
            }`}
            icon={loading.push ? <ReloadOutlined spin /> : <ArrowUpOutlined />}
            aria-label={pushAriaLabel}
            aria-busy={loading.push}
            onMouseDown={(event) => invokeSyncAction(event, "push", loading, onPush)}
          />
          {hasPushBadge ? (
            <span
              key={showPushBadge ? "push-badge-show" : "push-badge-hide"}
              className={`sync-count ${
                needsPublish && ahead <= 0 ? "sync-count--publish" : "sync-count--ahead"
              }${showPushBadge ? "" : " sync-count--placeholder"}`}
              aria-hidden={!showPushBadge || undefined}
              onMouseDown={
                showPushBadge
                  ? (event) => invokeSyncAction(event, "push", loading, onPush)
                  : undefined
              }
            >
              {needsPublish && ahead <= 0 ? "新" : ahead}
            </span>
          ) : null}
        </span>
      </HoverHint>
      {status.staged.length > 0 && !hideStagedCount ? (
        <HoverHint title="待提交" placement="top">
          <span className="git-sync-count-btn-wrap">
            <Button
              type="text"
              size="small"
              className="git-sync-count-btn"
              icon={<CheckOutlined />}
              disabled
              aria-label={`待提交 ${status.staged.length} 个文件`}
            />
            <span className="sync-count sync-count--staged">{status.staged.length}</span>
          </span>
        </HoverHint>
      ) : null}
      </Space>
    </span>
  );
}, (left, right) =>
  left.hideStagedCount === right.hideStagedCount
  && left.compact === right.compact
  && left.status.ahead === right.status.ahead
  && left.status.behind === right.status.behind
  && left.status.branch === right.status.branch
  && left.status.upstream === right.status.upstream
  && left.status.staged.length === right.status.staged.length
  && left.loading.fetch === right.loading.fetch
  && left.loading.pull === right.loading.pull
  && left.loading.push === right.loading.push
  && left.onFetch === right.onFetch
  && left.onPull === right.onPull
  && left.onPush === right.onPush);
