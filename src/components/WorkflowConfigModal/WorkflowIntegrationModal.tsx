import {
  ApartmentOutlined,
  ApiOutlined,
  BugOutlined,
  ClockCircleOutlined,
  CopyOutlined,
  GatewayOutlined,
  InboxOutlined,
  LinkOutlined,
  PlusOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import { IconAgent } from "../icons/IconAgent";
import { Alert, Button, Card, Divider, Empty, Modal, Space, Tag, Typography, message } from "antd";
import type { WorkflowGraph } from "../../types";
import type { UnifiedScheduledTask } from "../../services/unifiedScheduledTasks";
import {
  extractGraphCapabilities,
  type WiseChannelStatusSnapshot,
} from "../../services/wiseCapabilityGraph";
import { navigateWiseAuthor, navigateWiseWorkbench } from "../../services/wiseUiNavigation";
import { describeCronExpression } from "../../services/collaboration/cronPresets";

export interface WorkflowIntegrationModalProps {
  open: boolean;
  workflowId: string | null;
  workflowName: string;
  graph: WorkflowGraph | null;
  boundScheduledTasks: UnifiedScheduledTask[];
  channelStatus: WiseChannelStatusSnapshot | null;
  onClose: () => void;
  onQuickAddNotifyNode?: () => void;
}

export function WorkflowIntegrationModal({
  open,
  workflowId,
  workflowName,
  graph,
  boundScheduledTasks,
  channelStatus,
  onClose,
  onQuickAddNotifyNode,
}: WorkflowIntegrationModalProps) {
  const caps = extractGraphCapabilities(graph);

  const handleCopyWebhookBase = () => {
    const url = channelStatus?.webhookBaseUrl;
    if (!url) return;
    void navigator.clipboard
      .writeText(url)
      .then(() => message.success("已复制本地 Webhook 桥接地址"))
      .catch(() => message.error("复制失败"));
  };

  return (
    <Modal
      open={open}
      title={
        <Space size={8}>
          <ThunderboltOutlined />
          <span>触发器与 Wise 能力集成{workflowName ? ` · ${workflowName}` : ""}</span>
        </Space>
      }
      width={720}
      zIndex={1240}
      onCancel={onClose}
      footer={
        <Space>
          <Button onClick={onClose}>关闭</Button>
        </Space>
      }
      destroyOnHidden
    >
      <Space direction="vertical" size={14} style={{ width: "100%" }}>
        {/* 1. 定时触发 (Cron) */}
        <Card
          size="small"
          title={
            <Space size={6}>
              <ClockCircleOutlined />
              <span>定时触发（Cron 调度）</span>
              <Tag color={boundScheduledTasks.length > 0 ? "blue" : "default"} bordered={false}>
                {boundScheduledTasks.length} 条绑定
              </Tag>
            </Space>
          }
          extra={
            <Space size={6}>
              <Button
                size="small"
                onClick={() => {
                  onClose();
                  navigateWiseWorkbench("scheduled-tasks", { tab: "directory" });
                }}
              >
                全部定时任务
              </Button>
              {workflowId ? (
                <Button
                  size="small"
                  type="primary"
                  icon={<PlusOutlined />}
                  onClick={() => {
                    onClose();
                    navigateWiseWorkbench("scheduled-tasks", {
                      tab: "directory",
                      workflowId,
                      action: "create-workflow-schedule",
                    });
                  }}
                >
                  创建定时触发
                </Button>
              ) : null}
            </Space>
          }
        >
          {!workflowId ? (
            <Typography.Text type="secondary">
              请先保存或发布工作流后再绑定定时触发器。
            </Typography.Text>
          ) : boundScheduledTasks.length === 0 ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="暂未为该工作流配置定时触发任务"
              style={{ margin: "8px 0" }}
            />
          ) : (
            <Space direction="vertical" size={8} style={{ width: "100%" }}>
              {boundScheduledTasks.map((entry) => (
                <div
                  key={entry.key}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    padding: "6px 10px",
                    borderRadius: 6,
                    border: "1px solid var(--ant-color-border-secondary)",
                    gap: 8,
                  }}
                >
                  <Space size={6} wrap>
                    <Tag color={entry.task.enabled ? "success" : "default"} style={{ margin: 0 }}>
                      {entry.task.enabled ? "运行中" : "已停用"}
                    </Tag>
                    <Typography.Text strong>{entry.task.title}</Typography.Text>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {entry.repositoryName} · {describeCronExpression(entry.task.cronExpression)}
                    </Typography.Text>
                  </Space>
                  <Button
                    size="small"
                    type="link"
                    onClick={() => {
                      onClose();
                      navigateWiseWorkbench("scheduled-tasks", { tab: "directory" });
                    }}
                  >
                    管理
                  </Button>
                </div>
              ))}
            </Space>
          )}
        </Card>

        {/* 2. 远程入口与通道推送 */}
        <Card
          size="small"
          title={
            <Space size={6}>
              <GatewayOutlined />
              <span>远程入口与通道推送（飞书 / 企微 / Telegram / Webhook）</span>
            </Space>
          }
          extra={
            <Space size={6}>
              {onQuickAddNotifyNode ? (
                <Button
                  size="small"
                  icon={<PlusOutlined />}
                  onClick={() => {
                    onQuickAddNotifyNode();
                    onClose();
                  }}
                >
                  添加「通道通知」节点
                </Button>
              ) : null}
              <Button
                size="small"
                onClick={() => {
                  onClose();
                  navigateWiseWorkbench("channels");
                }}
              >
                配置远程入口
              </Button>
            </Space>
          }
        >
          <Space direction="vertical" size={8} style={{ width: "100%" }}>
            <Space size={6} wrap>
              <Tag
                color={channelStatus?.dingtalkConfigured || channelStatus?.dingtalkRunning ? "success" : "default"}
                style={{ cursor: "pointer" }}
                onClick={() => {
                  onClose();
                  navigateWiseWorkbench("channels", { tab: "dingtalk" });
                }}
              >
                钉钉：{channelStatus?.dingtalkRunning ? "网关已连接" : channelStatus?.dingtalkConfigured ? "推送已配置" : "未配置"}
              </Tag>
              <Tag
                color={channelStatus?.feishuConfigured ? "success" : "default"}
                style={{ cursor: "pointer" }}
                onClick={() => {
                  onClose();
                  navigateWiseWorkbench("channels", { tab: "feishu" });
                }}
              >
                飞书 Webhook：{channelStatus?.feishuConfigured ? "已配置" : "未配置"}
              </Tag>
              <Tag
                color={channelStatus?.wecomConfigured ? "success" : "default"}
                style={{ cursor: "pointer" }}
                onClick={() => {
                  onClose();
                  navigateWiseWorkbench("channels", { tab: "wecom" });
                }}
              >
                企业微信：{channelStatus?.wecomConfigured ? "已配置" : "未配置"}
              </Tag>
              <Tag
                color={channelStatus?.telegramConfigured ? "success" : "default"}
                style={{ cursor: "pointer" }}
                onClick={() => {
                  onClose();
                  navigateWiseWorkbench("channels", { tab: "telegram" });
                }}
              >
                Telegram：{channelStatus?.telegramConfigured ? "已配置" : "未配置"}
              </Tag>
              <Tag
                color={channelStatus?.genericWsRunning ? "success" : "default"}
                style={{ cursor: "pointer" }}
                onClick={() => {
                  onClose();
                  navigateWiseWorkbench("channels", { tab: "websocket" });
                }}
              >
                WebSocket：{channelStatus?.genericWsRunning ? "已连接" : "未运行"}
              </Tag>
            </Space>
            {channelStatus?.webhookBaseUrl ? (
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <LinkOutlined />
                <Typography.Text code style={{ fontSize: 12 }}>
                  {channelStatus.webhookBaseUrl}
                </Typography.Text>
                <Button size="small" icon={<CopyOutlined />} onClick={handleCopyWebhookBase}>
                  复制 Webhook 桥接地址
                </Button>
              </div>
            ) : (
              <Alert
                type="info"
                showIcon
                message="可在「远程入口」与「智能体自动化」中开启本地 Webhook 桥接或飞书/企微/Telegram 推送。"
              />
            )}
          </Space>
        </Card>

        {/* 3. 已串联的 Wise 能力 */}
        <Card
          size="small"
          title={
            <Space size={6}>
              <IconAgent />
              <span>工作流已串联能力与闭环入口</span>
            </Space>
          }
        >
          <Space direction="vertical" size={10} style={{ width: "100%" }}>
            <Space size={6} wrap>
              <Tag color="blue">协同智能体：{caps.agentIds.length}</Tag>
              <Tag color="cyan">快捷助手：{caps.assistantIds.length}</Tag>
              <Tag color="green">终端角色：{caps.employeeIds.length}</Tag>
              <Tag color="purple">挂载技能：{caps.skillIds.length}</Tag>
              <Tag color="geekblue">挂载 MCP：{caps.mcpServerIds.length}</Tag>
              <Tag color="orange">通道通知节点：{caps.notifyChannels.length}</Tag>
            </Space>
            <Divider style={{ margin: "4px 0" }} />
            <Space size={8} wrap>
              <Button
                size="small"
                icon={<IconAgent />}
                onClick={() => {
                  onClose();
                  navigateWiseWorkbench("agents");
                }}
              >
                智能体中心
              </Button>
              <Button
                size="small"
                icon={<ApiOutlined />}
                onClick={() => {
                  onClose();
                  navigateWiseAuthor("skills");
                }}
              >
                技能中心 (Skills)
              </Button>
              <Button
                size="small"
                icon={<ApiOutlined />}
                onClick={() => {
                  onClose();
                  navigateWiseAuthor("mcp");
                }}
              >
                MCP 中心
              </Button>
              <Button
                size="small"
                icon={<ApartmentOutlined />}
                onClick={() => {
                  onClose();
                  navigateWiseWorkbench("workflows", { tab: "hooks" });
                }}
              >
                事件钩子
              </Button>
              <Button
                size="small"
                icon={<InboxOutlined />}
                onClick={() => {
                  onClose();
                  navigateWiseWorkbench("workflows", { tab: "worktree-inbox" });
                }}
              >
                并行与验收
              </Button>
              <Button
                size="small"
                icon={<BugOutlined />}
                onClick={() => {
                  onClose();
                  navigateWiseWorkbench("workflows", { tab: "incident-pipeline" });
                }}
              >
                感知修复闭环
              </Button>
            </Space>
          </Space>
        </Card>
      </Space>
    </Modal>
  );
}
