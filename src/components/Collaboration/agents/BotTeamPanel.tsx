import { useCallback, useEffect, useState } from "react";
import { App as AntApp, Button, Divider, Empty, Space, Tag, Typography } from "antd";
import { ArrowRightOutlined, ReloadOutlined, SendOutlined, SwapOutlined } from "@ant-design/icons";
import { IconAgent } from "../../icons/IconAgent";
import type { BotHandoffEntry, CollabAgentSummary } from "../../../types/collaboration";
import type { A2aRemoteAgent } from "../../../types/a2a";
import { listA2aRemoteAgents } from "../../../services/a2a";
import { navigateWiseWorkbench } from "../../../services/wiseUiNavigation";
import {
  agentStatusLabel,
  formatCollabError,
  listBotHandoffs,
  listCollabAgents,
} from "../../../services/collaboration";
import { openCollabRequirementDetail } from "../../../stores/collabUiStore";
import { openGlobalAgent } from "../../../stores/collabGroupNavigationStore";

export function BotTeamPanel({
  agentId,
  refreshKey = 0,
  onDelegateToPeer,
  onOpenPeerBot,
}: {
  agentId: string;
  refreshKey?: number;
  onDelegateToPeer: (peer: CollabAgentSummary) => void;
  onOpenPeerBot?: (peerAgentId: string) => void;
}) {
  const { message } = AntApp.useApp();
  const [peers, setPeers] = useState<CollabAgentSummary[]>([]);
  const [remoteA2aAgents, setRemoteA2aAgents] = useState<A2aRemoteAgent[]>([]);
  const [handoffs, setHandoffs] = useState<BotHandoffEntry[]>([]);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [allAgents, recentHandoffs, remotes] = await Promise.all([
        listCollabAgents(false),
        listBotHandoffs(agentId, 30),
        listA2aRemoteAgents(true).catch(() => [] as A2aRemoteAgent[]),
      ]);
      setPeers(allAgents.filter((a) => a.id !== agentId));
      setHandoffs(recentHandoffs);
      setRemoteA2aAgents(remotes);
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setLoading(false);
    }
  }, [agentId, message]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  return (
    <div className="bot-inspector-section">
      <div className="bot-inspector-toolbar" style={{ justifyContent: "space-between" }}>
        <Typography.Text strong>团队智能体目录（{peers.length}）</Typography.Text>
        <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => void load()} />
      </div>

      <Typography.Text type="secondary" style={{ display: "block", fontSize: 12, marginBottom: 10 }}>
        当前智能体可在执行中通过 <code>wise-collab a2a-send</code>（标准 A2A 全局联通）或 <code>agent-send</code> 自主委派任务，也可直接点击下方按钮发起交接。
      </Typography.Text>

      {peers.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无其他智能体，创建更多专业 Bot 组成团队" />
      ) : (
        <div className="bot-team-list">
          {peers.map((peer) => {
            const st = agentStatusLabel(peer.status);
            return (
              <div key={peer.id} className="bot-team-card">
                <div className="bot-team-card__head">
                  <Space size={6}>
                    <span
                      className="bot-avatar-dot"
                      style={{ background: peer.avatarColor ?? "var(--ant-color-primary, #1677ff)" }}
                    />
                    <strong>{peer.name}</strong>
                    <Tag color={st.tone}>{st.label}</Tag>
                    <Tag>{peer.scope === "global" ? "全局" : "仓库"}</Tag>
                    {peer.status === "enabled" ? <Tag color="geekblue">A2A 联通</Tag> : null}
                  </Space>
                </div>
                {peer.description && (
                  <div className="bot-team-card__desc">{peer.description}</div>
                )}
                <div className="bot-team-card__actions">
                  <Button
                    size="small"
                    type="link"
                    icon={<SendOutlined />}
                    disabled={peer.status !== "enabled"}
                    onClick={() => onDelegateToPeer(peer)}
                  >
                    @ 交接任务
                  </Button>
                  {peer.scope === "global" && (
                    <Button
                      size="small"
                      type="link"
                      icon={<IconAgent />}
                      onClick={() => (onOpenPeerBot ? onOpenPeerBot(peer.id) : openGlobalAgent(peer.id))}
                    >
                      打开工作台
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {remoteA2aAgents.length > 0 ? (
        <>
          <Divider style={{ margin: "14px 0 10px" }} />
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
            <Typography.Text strong>外部 A2A 互联节点（{remoteA2aAgents.length}）</Typography.Text>
            <Button
              size="small"
              type="link"
              onClick={() => navigateWiseWorkbench("agents", { tab: "a2a" })}
            >
              管理 A2A
            </Button>
          </div>
          <div className="bot-team-list">
            {remoteA2aAgents.map((remote) => (
              <div key={remote.id} className="bot-team-card">
                <div className="bot-team-card__head">
                  <Space size={6}>
                    <strong>{remote.name}</strong>
                    <Tag color="blue">外部 A2A</Tag>
                    {remote.agentCard?.capabilities?.streaming ? <Tag color="cyan">SSE</Tag> : null}
                  </Space>
                </div>
                {remote.description ? (
                  <div className="bot-team-card__desc">{remote.description}</div>
                ) : null}
              </div>
            ))}
          </div>
        </>
      ) : null}

      <Divider style={{ margin: "16px 0 12px" }} />

      <Typography.Text strong style={{ display: "block", marginBottom: 8 }}>
        <SwapOutlined style={{ marginRight: 6 }} />
        最近跨智能体交接（{handoffs.length}）
      </Typography.Text>
      {handoffs.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无跨智能体交接记录" />
      ) : (
        <div className="bot-handoff-list">
          {handoffs.map((h) => (
            <div key={h.requestId} className="bot-handoff-card">
              <div className="bot-handoff-card__head">
                <Space size={6} wrap>
                  <Tag color={h.direction === "outgoing" ? "blue" : "purple"}>
                    {h.direction === "outgoing" ? "发出" : "收到"}
                  </Tag>
                  <ArrowRightOutlined style={{ fontSize: 10, opacity: 0.6 }} />
                  <strong>{h.peerAgentName}</strong>
                  <Tag>{h.status}</Tag>
                </Space>
                <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                  {new Date(h.createdAt).toLocaleString("zh-CN", {
                    month: "2-digit",
                    day: "2-digit",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </Typography.Text>
              </div>
              <div className="bot-handoff-card__body">{h.content}</div>
              {h.requirementId && (
                <Button
                  size="small"
                  type="link"
                  style={{ paddingInline: 0 }}
                  onClick={() => openCollabRequirementDetail(h.requirementId!)}
                >
                  查看执行详情
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
