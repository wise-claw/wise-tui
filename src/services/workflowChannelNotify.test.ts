import { describe, expect, test } from "bun:test";
import type { WorkflowGraphNode } from "../types";
import {
  formatNotifyPassthroughBlockFromNode,
  normalizeWorkflowNotifyChannel,
  notifyConfigFromNodeData,
  renderNotifyPayload,
  serializeNotifyConfigToNodeData,
  summarizeNotifyConfig,
} from "./workflowChannelNotify";

describe("workflowChannelNotify", () => {
  test("normalizes channel and falls back to defaults", () => {
    expect(normalizeWorkflowNotifyChannel("dingtalk")).toBe("dingtalk");
    expect(normalizeWorkflowNotifyChannel("feishu")).toBe("feishu");
    expect(normalizeWorkflowNotifyChannel("wecom")).toBe("wecom");
    expect(normalizeWorkflowNotifyChannel("telegram")).toBe("telegram");
    expect(normalizeWorkflowNotifyChannel("unknown")).toBe("all");

    const cfg = notifyConfigFromNodeData({});
    expect(cfg.channel).toBe("all");
    expect(cfg.title).toBe("Wise 工作流通知");
    expect(cfg.continueOnError).toBe(true);
  });

  test("serializes and round-trips notify config", () => {
    const serialized = serializeNotifyConfigToNodeData({
      channel: "feishu",
      title: "发布通知",
      message: "版本 {{version}} 已完成：{{last_output}}",
      continueOnError: false,
    });
    const parsed = notifyConfigFromNodeData(serialized);
    expect(parsed).toEqual({
      channel: "feishu",
      title: "发布通知",
      message: "版本 {{version}} 已完成：{{last_output}}",
      continueOnError: false,
    });
  });

  test("renders variables in title and message and summarizes", () => {
    const rendered = renderNotifyPayload(
      {
        channel: "wecom",
        title: "[{{env}}] 发布完成",
        message: "结果：{{last_output}}",
        continueOnError: true,
      },
      { env: "prod", last_output: "全部测试通过" },
    );
    expect(rendered).toEqual({
      channel: "wecom",
      title: "[prod] 发布完成",
      message: "结果：全部测试通过",
    });

    expect(summarizeNotifyConfig({ channel: "telegram", title: "告警通知", message: "ok", continueOnError: true })).toContain(
      "Telegram Bot",
    );
    expect(summarizeNotifyConfig({ channel: "dingtalk", title: "发版播报", message: "ok", continueOnError: true })).toContain(
      "钉钉企业机器人",
    );
  });

  test("formats notify block for runtime and dry-run previews", () => {
    const node: WorkflowGraphNode = {
      id: "notify-1",
      type: "notify",
      position: { x: 0, y: 0 },
      data: {
        label: "群推送",
        notifyChannel: "feishu",
        notifyTitle: "任务 {{task_id}}",
        notifyMessage: "产出：{{last_output}}",
      },
    };
    const block = formatNotifyPassthroughBlockFromNode(node, {
      task_id: "T-42",
      last_output: "PR #12 已合入",
    });
    expect(block).toContain("飞书机器人");
    expect(block).toContain("任务 T-42");
    expect(block).toContain("PR #12 已合入");
  });
});
