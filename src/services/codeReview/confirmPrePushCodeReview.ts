import { message, Modal } from "antd";
import { openCodeReviewDrawer } from "../../constants/workflowUiEvents";
import { evaluatePrePushCodeReview } from "./runPrePushCodeReview";

const dependencies = { evaluatePrePushCodeReview, openCodeReviewDrawer, message, confirm: Modal.confirm };

/** Git 顶栏的单仓推送与提交区使用相同的推送前策略；批量同步不调用此入口。 */
export async function confirmPrePushCodeReview(
  input: Parameters<typeof evaluatePrePushCodeReview>[0],
  overrides: Partial<typeof dependencies> = {},
): Promise<boolean> {
  const { evaluatePrePushCodeReview, openCodeReviewDrawer, message, confirm } = { ...dependencies, ...overrides };
  const decision = await evaluatePrePushCodeReview(input);
  if (decision.action === "continue") return true;
  if (decision.action === "confirm") {
    const accepted = await new Promise<boolean>((resolve) => {
      confirm({ title: "推送前代码审查", content: decision.reason, okText: "仍要推送", cancelText: "查看详情",
        maskClosable: true, onOk: () => resolve(true), onCancel: () => resolve(false), afterClose: () => resolve(false) });
    });
    if (accepted) return true;
  } else message.error(decision.reason);
  if (decision.run) openCodeReviewDrawer({ repositoryPath: input.repositoryPath, executionEngine: input.executionEngine,
    autoStart: false, initialScope: input.hasUncommittedChanges ? "uncommitted" : "branch", seededRun: decision.run });
  return false;
}
