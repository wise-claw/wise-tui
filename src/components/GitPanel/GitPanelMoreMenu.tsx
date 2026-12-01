import { useCallback, useMemo } from "react";
import { Button, message } from "antd";
import { AuditOutlined, BranchesOutlined, GlobalOutlined, HistoryOutlined } from "@ant-design/icons";
import { GIT_REVIEW_SHORTCUT_LABEL } from "../../constants/gitUiEvents";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import { openCodeReviewDrawer } from "../../constants/workflowUiEvents";
import { useCodeReviewFindingsSnapshot } from "../../hooks/useCodeReviewFindingsSnapshot";
import { loadCodeReviewSettings } from "../../services/codeReview/codeReviewSettings";
import {
  countCodeReviewFindingSeverities,
  getActiveCodeReviewFindings,
} from "../../stores/codeReviewFindingsStore";

interface GitPanelMoreMenuProps {
  repositoryPath?: string;
  repositoryName?: string;
  executionEngine?: SessionExecutionEngine | string | null;
  historyActive?: boolean;
  onOpenHistory?: () => void;
  onOpenBranchCompare?: () => void;
  onOpenInBrowser?: () => void;
  openingBrowser?: boolean;
  onFlowOperationDone?: () => void;
  /** 覆盖默认的代码评审入口（默认打开全局 CodeReviewHost） */
  onOpenCodeReview?: () => void;
}

/** Git 工具栏中的提交历史、远程仓库与代码评审入口。 */
export function GitPanelMoreMenu({
  repositoryPath,
  repositoryName,
  executionEngine,
  historyActive = false,
  onOpenHistory,
  onOpenBranchCompare,
  onOpenInBrowser,
  openingBrowser = false,
  onOpenCodeReview,
}: GitPanelMoreMenuProps) {
  const trimmedPath = repositoryPath?.trim() ?? "";
  const findingsSnapshot = useCodeReviewFindingsSnapshot(trimmedPath || null);

  const activeCounts = useMemo(() => {
    if (!findingsSnapshot) return null;
    const active = getActiveCodeReviewFindings(findingsSnapshot.findings);
    if (active.length === 0) return null;
    return countCodeReviewFindingSeverities(active);
  }, [findingsSnapshot]);

  const handleOpenCodeReview = useCallback(() => {
    if (onOpenCodeReview) {
      onOpenCodeReview();
      return;
    }
    if (!trimmedPath) return;
    void loadCodeReviewSettings(trimmedPath)
      .then((settings) => {
        openCodeReviewDrawer({
          repositoryPath: trimmedPath,
          repositoryName,
          executionEngine,
          autoStart: false,
          initialScope: settings.defaultScope,
        });
      })
      .catch((error) => {
        message.error(`读取代码评审设置失败：${String(error)}`);
      });
  }, [executionEngine, onOpenCodeReview, repositoryName, trimmedPath]);

  const reviewTitle = activeCounts
    ? `代码评审（${activeCounts.total} 项待处理${activeCounts.highOrCritical > 0 ? `，含 ${activeCounts.highOrCritical} 项高危` : ""} · ${GIT_REVIEW_SHORTCUT_LABEL}）`
    : `代码评审（${GIT_REVIEW_SHORTCUT_LABEL}）`;

  return (
    <>
      {onOpenHistory ? (
        <Button
          type="text"
          size="small"
          title="提交历史"
          aria-label="提交历史"
          className={`git-panel-more-btn${historyActive ? " git-panel-more-btn--active" : ""}`}
          icon={<HistoryOutlined />}
          onClick={onOpenHistory}
        />
      ) : null}
      {onOpenBranchCompare ? (
        <Button
          type="text"
          size="small"
          title="分支代码对比"
          aria-label="分支对比"
          className="git-panel-more-btn"
          icon={<BranchesOutlined />}
          onClick={onOpenBranchCompare}
        />
      ) : null}
      {onOpenInBrowser ? (
        <Button
          type="text"
          size="small"
          title="在浏览器中打开仓库"
          aria-label="在浏览器中打开仓库"
          className="git-panel-more-btn"
          icon={<GlobalOutlined />}
          loading={openingBrowser}
          onClick={onOpenInBrowser}
        />
      ) : null}
      {trimmedPath ? (
        <span className="git-sync-count-btn-wrap">
          <Button
            type="text"
            size="small"
            title={reviewTitle}
            aria-label="代码评审"
            className={`git-panel-more-btn${activeCounts ? " git-panel-more-btn--active" : ""}`}
            icon={<AuditOutlined />}
            onClick={handleOpenCodeReview}
          />
          {activeCounts ? (
            <span
              className={`sync-count ${
                activeCounts.highOrCritical > 0 ? "sync-count--behind" : "sync-count--ahead"
              }`}
              title={`${activeCounts.total} 项待处理问题`}
            >
              {activeCounts.total > 99 ? "99+" : activeCounts.total}
            </span>
          ) : null}
        </span>
      ) : null}
    </>
  );
}
