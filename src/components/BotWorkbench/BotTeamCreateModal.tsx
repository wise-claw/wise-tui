import { useEffect, useMemo, useState } from "react";
import { App as AntApp, Input, Modal, Radio, Select, Space, Tag, Typography } from "antd";
import {
  CheckOutlined,
  CrownOutlined,
  FolderOutlined,
  GlobalOutlined,
  PlusOutlined,
  TeamOutlined,
} from "@ant-design/icons";
import type { Repository } from "../../types";
import type {
  BotRosterItem,
  CollabAgentGroup,
  CollabAgentSummary,
  CollabGroupOrgMode,
} from "../../types/collaboration";
import {
  BOT_TEAM_PRESETS,
  buildGlobalBotAgentConfig,
  createCollabAgent,
  createCollabGroup,
  ensureRepositoryProject,
  formatCollabError,
  GLOBAL_BOT_TEMPLATES,
  newCollabRequestId,
  setCollabAgentStatus,
  updateBotRosterPrefs,
  type BotTeamPreset,
  type GlobalBotTemplate,
} from "../../services/collaboration";
import { listProjects } from "../../services/projectState";
import { saveAgentAutomation } from "../../services/collaboration/agentAutomations";
import { BotAvatar } from "./BotAvatar";
import { BOT_TEAM_ACCENT_COLORS, engineDisplayBadge } from "./botWorkbenchHelpers";

export interface BotTeamCreateModalProps {
  open: boolean;
  roster: BotRosterItem[];
  allAgents: CollabAgentSummary[];
  repositories: Repository[];
  initialAgentIds?: string[];
  onClose: () => void;
  onCreated: (group: CollabAgentGroup) => void;
  onProvisionTeamPreset?: (presetId: BotTeamPreset["id"]) => Promise<void>;
}

export function BotTeamCreateModal({
  open,
  roster,
  allAgents,
  repositories,
  initialAgentIds,
  onClose,
  onCreated,
  onProvisionTeamPreset,
}: BotTeamCreateModalProps) {
  const { message } = AntApp.useApp();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [avatarColor, setAvatarColor] = useState<string>(BOT_TEAM_ACCENT_COLORS[0]);
  const [workspaceMode, setWorkspaceMode] = useState<"global" | "repository">("global");
  const [repositoryId, setRepositoryId] = useState<number | null>(null);
  const [orgMode, setOrgMode] = useState<CollabGroupOrgMode>("lead");
  const [leadChoiceKey, setLeadChoiceKey] = useState<string | null>(null);
  const [selectedAgentIds, setSelectedAgentIds] = useState<string[]>([]);
  const [selectedTemplateIds, setSelectedTemplateIds] = useState<string[]>([]);
  const [sharedRules, setSharedRules] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [presetBusyId, setPresetBusyId] = useState<BotTeamPreset["id"] | null>(null);

  useEffect(() => {
    if (!open) return;
    setName("");
    setDescription("");
    setAvatarColor(BOT_TEAM_ACCENT_COLORS[0]);
    setWorkspaceMode("global");
    setRepositoryId(repositories[0]?.id ?? null);
    setOrgMode("lead");
    setLeadChoiceKey(null);
    setSelectedAgentIds(initialAgentIds ?? []);
    setSelectedTemplateIds([]);
    setSharedRules("");
  }, [initialAgentIds, open, repositories]);

  const rosterById = useMemo(() => new Map(roster.map((item) => [item.agent.id, item])), [roster]);

  const eligibleAgents = useMemo(() => {
    return allAgents.filter((agent) => {
      if (agent.activeRevision <= 0 || agent.status === "disabled" || agent.status === "archived") {
        return false;
      }
      if (workspaceMode === "global") {
        return agent.scope === "global" || (agent.bindings?.length ?? 0) > 0;
      }
      return true;
    });
  }, [allAgents, workspaceMode]);

  useEffect(() => {
    const eligibleSet = new Set(eligibleAgents.map((a) => a.id));
    setSelectedAgentIds((prev) => prev.filter((id) => eligibleSet.has(id)));
  }, [eligibleAgents]);

  const toggleAgent = (agentId: string) => {
    setSelectedAgentIds((prev) =>
      prev.includes(agentId) ? prev.filter((id) => id !== agentId) : [...prev, agentId],
    );
  };

  const toggleTemplate = (templateId: string) => {
    setSelectedTemplateIds((prev) =>
      prev.includes(templateId) ? prev.filter((id) => id !== templateId) : [...prev, templateId],
    );
  };

  const leadCandidates = useMemo(() => {
    const options: { key: string; label: string; isCoordinator: boolean }[] = [];
    for (const id of selectedAgentIds) {
      const a = eligibleAgents.find((item) => item.id === id);
      if (a) {
        options.push({
          key: `agent:${a.id}`,
          label: a.name,
          isCoordinator: a.name.includes("总管") || a.name.includes("协调") || a.name.includes("统领"),
        });
      }
    }
    for (const tplId of selectedTemplateIds) {
      const tpl = GLOBAL_BOT_TEMPLATES.find((t) => t.id === tplId);
      if (tpl) {
        options.push({
          key: `tpl:${tpl.id}`,
          label: `${tpl.label}（新建）`,
          isCoordinator: tpl.id === "chief-of-staff",
        });
      }
    }
    return options;
  }, [eligibleAgents, selectedAgentIds, selectedTemplateIds]);

  const effectiveLeadKey = useMemo(() => {
    if (leadChoiceKey && leadCandidates.some((c) => c.key === leadChoiceKey)) {
      return leadChoiceKey;
    }
    return (
      leadCandidates.find((c) => c.isCoordinator)?.key ??
      leadCandidates[0]?.key ??
      null
    );
  }, [leadCandidates, leadChoiceKey]);

  const totalMembers = selectedAgentIds.length + selectedTemplateIds.length;
  const canSubmit =
    name.trim().length > 0 &&
    totalMembers > 0 &&
    (workspaceMode === "global" || repositoryId != null);

  const handleSubmit = async () => {
    if (!canSubmit || submitting) return;
    setSubmitting(true);
    try {
      let projectId: string | null = null;
      let boundRepoId: number | null = null;
      if (workspaceMode === "repository") {
        const repo = repositories.find((r) => r.id === repositoryId);
        if (!repo) {
          message.warning("请选择要绑定的本地项目仓库");
          return;
        }
        const projects = await listProjects();
        const ensured = await ensureRepositoryProject(projects, repo);
        projectId = ensured.projectId;
        boundRepoId = repo.id;
      }

      const memberIds = [...selectedAgentIds];
      const createdByTemplateId = new Map<string, string>();
      const usedNames = new Set(allAgents.map((a) => a.name));
      const templatesToCreate: GlobalBotTemplate[] = selectedTemplateIds
        .map((id) => GLOBAL_BOT_TEMPLATES.find((t) => t.id === id))
        .filter((t): t is GlobalBotTemplate => Boolean(t));

      for (const tpl of templatesToCreate) {
        let botName = tpl.label;
        let suffix = 2;
        while (usedNames.has(botName)) {
          botName = `${tpl.label} ${suffix}`;
          suffix += 1;
        }
        usedNames.add(botName);

        const created = await createCollabAgent({
          name: botName,
          description: tpl.description,
          avatarColor: tpl.avatarColor,
          config: buildGlobalBotAgentConfig(tpl),
        });
        if (created.status !== "enabled") {
          await setCollabAgentStatus(created.id, "enable", created.rowVersion).catch(() => {});
        }
        await updateBotRosterPrefs({
          agentId: created.id,
          pinned: false,
          avatarStyle: tpl.avatarStyle ?? "pixel",
          roleBadge: tpl.roleBadge ?? tpl.label,
          boundRepositoryId: boundRepoId,
        }).catch(() => {});
        if (tpl.suggestedRoutine) {
          await saveAgentAutomation({
            id: "",
            name: tpl.suggestedRoutine.name,
            agentId: created.id,
            prompt: tpl.suggestedRoutine.prompt,
            triggerKind: tpl.suggestedRoutine.triggerKind,
            intervalMinutes: tpl.suggestedRoutine.intervalMinutes ?? 60,
            scheduleExpr: tpl.suggestedRoutine.scheduleExpr ?? "",
            eventName: tpl.suggestedRoutine.eventName ?? "",
            webhookToken: null,
            skillId: null,
            isolateThread: true,
            enabled: false,
            nextRunAt: 0,
            revision: 0,
            lastRun: null,
          }).catch(() => {});
        }
        createdByTemplateId.set(tpl.id, created.id);
        memberIds.push(created.id);
      }

      let resolvedLeadAgentId: string | null = null;
      if (orgMode === "lead") {
        if (effectiveLeadKey?.startsWith("agent:")) {
          resolvedLeadAgentId = effectiveLeadKey.slice("agent:".length);
        } else if (effectiveLeadKey?.startsWith("tpl:")) {
          resolvedLeadAgentId = createdByTemplateId.get(effectiveLeadKey.slice("tpl:".length)) ?? null;
        }
        if (!resolvedLeadAgentId) {
          resolvedLeadAgentId = memberIds[0] ?? null;
        }
      }

      const group = await createCollabGroup({
        name: name.trim(),
        description: description.trim(),
        avatarColor,
        orgMode,
        leadAgentId: resolvedLeadAgentId,
        pinned: true,
        projectId,
        repositoryId: boundRepoId,
        agentIds: memberIds,
        scope: {
          agentsMd: sharedRules.trim() || null,
          knowledgeRefs: [],
          skillsEnable: [],
          skillsDisable: [],
          mcpsEnable: [],
          mcpsDisable: [],
        },
        requestId: newCollabRequestId("create-bot-team"),
      });

      message.success(`已组建团队 Bot「${group.name}」（${group.members.length} 位成员）`);
      onCreated(group);
    } catch (error) {
      message.error(formatCollabError(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onCancel={onClose}
      onOk={() => void handleSubmit()}
      confirmLoading={submitting}
      okText="创建团队 Bot"
      cancelText="取消"
      okButtonProps={{ disabled: !canSubmit || presetBusyId != null }}
      width={680}
      title={
        <Space size={8}>
          <TeamOutlined />
          <span>组建团队 Bot</span>
        </Space>
      }
    >
      <div className="bot-team-modal">
        {onProvisionTeamPreset && (
          <div className="bot-team-modal__presets">
            <div className="bot-team-modal__label-row">
              <Typography.Text strong style={{ fontSize: 12 }}>
                一键套用预设团队套件
              </Typography.Text>
              <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                自动创建角色并编组为共享协作团队
              </Typography.Text>
            </div>
            <div className="bot-team-modal__preset-row">
              {BOT_TEAM_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="bot-team-modal__preset-card"
                  disabled={submitting || presetBusyId != null}
                  onClick={async () => {
                    setPresetBusyId(preset.id);
                    try {
                      await onProvisionTeamPreset(preset.id);
                      onClose();
                    } finally {
                      setPresetBusyId(null);
                    }
                  }}
                >
                  <div className="bot-team-modal__preset-head">
                    <span className="bot-team-modal__preset-title">{preset.label}</span>
                    <Tag color="blue" style={{ marginInlineEnd: 0 }}>
                      {presetBusyId === preset.id ? "组建中…" : `${preset.templateIds.length} 位成员`}
                    </Tag>
                  </div>
                  <div className="bot-team-modal__preset-desc">{preset.description}</div>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="bot-team-modal__field">
          <label className="bot-team-modal__label">团队名称 *</label>
          <div className="bot-team-modal__name-row">
            <Input
              maxLength={100}
              placeholder="例如：前端研发小队、产品发布专项组、深度调研团队"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <div className="bot-team-modal__colors" role="radiogroup" aria-label="团队主题色">
              {BOT_TEAM_ACCENT_COLORS.map((color) => (
                <button
                  key={color}
                  type="button"
                  className={`bot-team-modal__color-dot${avatarColor === color ? " is-active" : ""}`}
                  style={{ background: color }}
                  aria-label={`选择颜色 ${color}`}
                  aria-checked={avatarColor === color}
                  role="radio"
                  onClick={() => setAvatarColor(color)}
                />
              ))}
            </div>
          </div>
        </div>

        <div className="bot-team-modal__field">
          <label className="bot-team-modal__label">团队简介（选填）</label>
          <Input
            maxLength={200}
            placeholder="简述团队目标、职责边界或常用场景"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>

        <div className="bot-team-modal__field">
          <label className="bot-team-modal__label">工作空间模式</label>
          <Radio.Group
            value={workspaceMode}
            onChange={(e) => setWorkspaceMode(e.target.value)}
            optionType="button"
            size="small"
            options={[
              {
                value: "global",
                label: (
                  <Space size={4}>
                    <GlobalOutlined />
                    <span>全局协作空间（推荐）</span>
                  </Space>
                ),
              },
              {
                value: "repository",
                label: (
                  <Space size={4}>
                    <FolderOutlined />
                    <span>绑定项目仓库</span>
                  </Space>
                ),
                disabled: repositories.length === 0,
              },
            ]}
          />
          {workspaceMode === "global" ? (
            <Typography.Text type="secondary" style={{ fontSize: 11, display: "block", marginTop: 4 }}>
              无需绑定仓库；每位成员在各自独立工作区中并行推进，并在团队共享对话里互相 @ 协作。
            </Typography.Text>
          ) : (
            <Select
              style={{ width: "100%", marginTop: 8 }}
              placeholder="选择团队共同工作的本地项目仓库"
              value={repositoryId}
              onChange={setRepositoryId}
              options={repositories.map((repo) => ({
                value: repo.id,
                label: `${repo.name}（${repo.path}）`,
              }))}
            />
          )}
        </div>

        <div className="bot-team-modal__field">
          <div className="bot-team-modal__label-row">
            <label className="bot-team-modal__label">
              选择已有 Bot 加入团队（{selectedAgentIds.length} 已选）
            </label>
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
              Bot 灵活复用，加入团队后仍可独立 1v1 对话
            </Typography.Text>
          </div>
          {eligibleAgents.length === 0 ? (
            <div className="bot-team-modal__empty-hint">
              暂无可用的已有 Bot，可直接从下方预设角色一键新建并加入。
            </div>
          ) : (
            <div className="bot-team-modal__picker-grid">
              {eligibleAgents.map((agent) => {
                const selected = selectedAgentIds.includes(agent.id);
                const rosterEntry = rosterById.get(agent.id);
                const engine = engineDisplayBadge(agent.engineId);
                return (
                  <button
                    key={agent.id}
                    type="button"
                    className={`bot-team-modal__member-chip${selected ? " is-selected" : ""}`}
                    onClick={() => toggleAgent(agent.id)}
                  >
                    <BotAvatar
                      style={rosterEntry?.avatarStyle ?? "mascot"}
                      color={agent.avatarColor}
                      size={22}
                    />
                    <span className="bot-team-modal__member-name">{agent.name}</span>
                    <span className="bot-team-modal__member-meta">
                      {rosterEntry?.roleBadge || engine.short}
                    </span>
                    {selected && <CheckOutlined className="bot-team-modal__member-check" />}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="bot-team-modal__field">
          <div className="bot-team-modal__label-row">
            <label className="bot-team-modal__label">
              或从预设角色新建并一起加入（{selectedTemplateIds.length} 待新建）
            </label>
          </div>
          <div className="bot-team-modal__picker-grid">
            {GLOBAL_BOT_TEMPLATES.map((tpl) => {
              const selected = selectedTemplateIds.includes(tpl.id);
              return (
                <button
                  key={tpl.id}
                  type="button"
                  className={`bot-team-modal__member-chip bot-team-modal__member-chip--tpl${selected ? " is-selected" : ""}`}
                  onClick={() => toggleTemplate(tpl.id)}
                >
                  <BotAvatar style={tpl.avatarStyle ?? "mascot"} color={tpl.avatarColor} size={20} />
                  <span className="bot-team-modal__member-name">{tpl.label}</span>
                  {selected ? (
                    <CheckOutlined className="bot-team-modal__member-check" />
                  ) : (
                    <PlusOutlined className="bot-team-modal__member-plus" />
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <div className="bot-team-modal__field">
          <label className="bot-team-modal__label">团队协作模式</label>
          <Radio.Group
            value={orgMode}
            onChange={(e) => setOrgMode(e.target.value as CollabGroupOrgMode)}
            optionType="button"
            size="small"
            options={[
              {
                value: "lead",
                label: (
                  <Space size={4}>
                    <CrownOutlined />
                    <span>统领主持（推荐）</span>
                  </Space>
                ),
              },
              {
                value: "group",
                label: (
                  <Space size={4}>
                    <TeamOutlined />
                    <span>全员直发</span>
                  </Space>
                ),
              },
            ]}
          />
          <Typography.Text type="secondary" style={{ fontSize: 11, display: "block", marginTop: 4 }}>
            {orgMode === "lead"
              ? "由团队统领统一接收需求、梳理分工并按需 @ 派发给相关成员，避免全员无序齐发并汇总最终结论。"
              : "未 @ 指定成员的消息将同时唤醒全部成员并行响应。"}
          </Typography.Text>
          {orgMode === "lead" && (
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
              <Select
                size="small"
                style={{ flex: 1, minWidth: 220 }}
                placeholder="选择团队统领与主持（将优先接收消息并统筹分工）"
                value={effectiveLeadKey ?? undefined}
                onChange={setLeadChoiceKey}
                disabled={leadCandidates.length === 0}
                options={leadCandidates.map((c) => ({ value: c.key, label: c.label }))}
              />
              {!selectedTemplateIds.includes("chief-of-staff") &&
                !leadCandidates.some((c) => c.isCoordinator) && (
                  <button
                    type="button"
                    className="bot-team-modal__member-chip bot-team-modal__member-chip--tpl"
                    onClick={() => {
                      setSelectedTemplateIds((prev) =>
                        prev.includes("chief-of-staff") ? prev : ["chief-of-staff", ...prev],
                      );
                      setLeadChoiceKey("tpl:chief-of-staff");
                    }}
                  >
                    <CrownOutlined />
                    <span>+ 加入「总管协调员」担任统领</span>
                  </button>
                )}
            </div>
          )}
        </div>

        <div className="bot-team-modal__field">
          <label className="bot-team-modal__label">团队共享协作规则（选填）</label>
          <Input.TextArea
            rows={2}
            placeholder="例如：遇到复杂任务先由架构搭档拆解方案，再 @对应成员并行推进，关键改动前先汇总请我确认。"
            value={sharedRules}
            onChange={(e) => setSharedRules(e.target.value)}
          />
        </div>
      </div>
    </Modal>
  );
}
