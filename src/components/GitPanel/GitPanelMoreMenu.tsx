import { Button } from "antd";
import { GlobalOutlined, HistoryOutlined } from "@ant-design/icons";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";

interface GitPanelMoreMenuProps {
  repositoryPath?: string;
  repositoryName?: string;
  executionEngine?: SessionExecutionEngine | string | null;
  historyActive?: boolean;
  onOpenHistory?: () => void;
  onOpenInBrowser?: () => void;
  openingBrowser?: boolean;
  onFlowOperationDone?: () => void;
}

/** Git 工具栏中的提交历史与远程仓库入口。 */
export function GitPanelMoreMenu({
  historyActive = false,
  onOpenHistory,
  onOpenInBrowser,
  openingBrowser = false,
}: GitPanelMoreMenuProps) {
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
    </>
  );
}
