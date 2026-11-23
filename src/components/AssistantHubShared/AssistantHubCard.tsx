import {
  BranchesOutlined,
  CodeOutlined,
  CopyOutlined,
  DeleteOutlined,
  EditOutlined,
  LinkOutlined,
  PushpinFilled,
  PushpinOutlined,
  SettingOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import type { ReactNode } from "react";
import { HoverHint } from "../shared/HoverHint";
import { Button, Tag } from "antd";
import type { AssistantEntry, AssistantEntryKind } from "../../types/assistant";
import {
  assistantEntryActionLabel,
  assistantEntryKindLabel,
  resolveAssistantEntryKind,
} from "../../utils/assistantTemplateEntry";
import { resolveAssistantKind } from "../CockpitSurface/assistantKind";
import type { AssistantEngineBindingStatus } from "../AssistantsPanel/engineBinding";
import { buildQuickActionTargetSummary } from "../AssistantsPanel/quickActionPresets";
import { cardSourceLabel } from "./assistantHubLabels";

export type AssistantHubCardMode = "pick" | "manage";

export interface AssistantHubCardProps {
  assistant: AssistantEntry;
  mode: AssistantHubCardMode;
  disabled?: boolean;
  disabledHint?: string;
  engineStatus?: AssistantEngineBindingStatus;
  /** 覆盖底栏目标摘要（如工作流名称映射） */
  targetSummary?: string;
  /** 是否已固定在会话快捷主栏 */
  pinned?: boolean;
  onTogglePin?: () => void;
  onDuplicate?: () => void;
  onSelect?: () => void;
  onOpenSettings?: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
  actionLabel?: string;
}

function entryKindTagMeta(kind: AssistantEntryKind): { color: string; icon: ReactNode } {
  switch (kind) {
    case "dispatch_direct":
      return { color: "blue", icon: <ThunderboltOutlined /> };
    case "run_workflow":
      return { color: "cyan", icon: <BranchesOutlined /> };
    case "run_script":
      return { color: "orange", icon: <CodeOutlined /> };
    case "open_link":
      return { color: "magenta", icon: <LinkOutlined /> };
  }
}

export function AssistantHubCard({
  assistant,
  mode,
  disabled,
  disabledHint,
  engineStatus,
  targetSummary,
  pinned = false,
  onTogglePin,
  onDuplicate,
  onSelect,
  onOpenSettings,
  onEdit,
  onDelete,
  actionLabel,
}: AssistantHubCardProps) {
  const workflows = assistant.defaultWorkflows ?? [];
  const skills = assistant.defaultSkills ?? [];
  const mcps = assistant.defaultMcps ?? [];
  const assistantKind = resolveAssistantKind(assistant);
  const entryKind = resolveAssistantEntryKind(assistant);
  const isCustom = assistant.source === "custom";
  const primaryActionLabel = actionLabel ?? assistantEntryActionLabel(entryKind);
  const kindMeta = entryKindTagMeta(entryKind);
  const footTarget = targetSummary ?? buildQuickActionTargetSummary(assistant);

  const cardClass = [
    "cockpit-hub__card",
    disabled ? "cockpit-hub__card--disabled" : "",
    pinned ? "cockpit-hub__card--pinned" : "",
    `cockpit-hub__card--source-${assistant.source}`,
    `cockpit-hub__card--kind-${assistantKind}`,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <article
      className={cardClass}
      style={{
        ["--assistant-avatar-color" as any]: assistant.avatarColor ?? "#1677FF",
      }}
    >
      <div className="cockpit-hub__card-head">
        <span className="cockpit-hub__card-avatar" aria-hidden>
          {assistant.name.slice(0, 1)}
        </span>
        <div className="cockpit-hub__card-id">
          <h3>{assistant.name}</h3>
          <span className="cockpit-hub__card-source">
            {cardSourceLabel(assistant.source, assistantKind)}
            {pinned ? " · 已固定到会话栏" : ""}
          </span>
        </div>
      </div>
      {assistant.description ? (
        <p className="cockpit-hub__card-desc">{assistant.description}</p>
      ) : null}
      <div className="cockpit-hub__card-capabilities" aria-label={`${assistant.name} 能力标签`}>
        <Tag color={kindMeta.color} icon={kindMeta.icon}>
          {assistantEntryKindLabel(entryKind)}
        </Tag>
        {workflows.slice(0, 4).map((workflow) => (
          <Tag key={workflow.id} color="blue">
            内置编排 · {workflow.label}
          </Tag>
        ))}
        {skills.slice(0, 4).map((skill) => (
          <Tag key={skill.id} color="purple">
            内置 Skill · {skill.label}
          </Tag>
        ))}
        {mcps.slice(0, 3).map((mcp) => (
          <Tag key={mcp.id} color="green">
            MCP · {mcp.label}
          </Tag>
        ))}
      </div>
      <div className="cockpit-hub__card-foot">
        <span className="cockpit-hub__card-engine" title={footTarget}>
          {footTarget}
        </span>
        <div className="cockpit-hub__card-actions">
          {mode === "manage" && engineStatus ? (
            <EngineStatusBadge status={engineStatus} />
          ) : null}
          {mode === "manage" && onTogglePin ? (
            <HoverHint title={pinned ? "取消固定到会话快捷栏" : "固定到会话快捷栏（一键触发）"}>
              <Button
                size="small"
                type="text"
                className={`cockpit-hub__card-action-btn cockpit-hub__card-action-btn--icon${
                  pinned ? " cockpit-hub__card-action-btn--pinned" : ""
                }`}
                icon={pinned ? <PushpinFilled /> : <PushpinOutlined />}
                aria-label={pinned ? `取消固定 ${assistant.name}` : `固定 ${assistant.name} 到会话快捷栏`}
                aria-pressed={pinned}
                onClick={onTogglePin}
              />
            </HoverHint>
          ) : null}
          {mode === "manage" && onDuplicate ? (
            <HoverHint title="复制为新快捷操作">
              <Button
                size="small"
                type="text"
                className="cockpit-hub__card-action-btn cockpit-hub__card-action-btn--icon"
                icon={<CopyOutlined />}
                aria-label={`复制 ${assistant.name}`}
                onClick={onDuplicate}
              />
            </HoverHint>
          ) : null}
          {mode === "manage" && isCustom && onEdit ? (
            <HoverHint title="编辑">
              <Button
                size="small"
                type="text"
                className="cockpit-hub__card-action-btn cockpit-hub__card-action-btn--icon"
                icon={<EditOutlined />}
                aria-label={`编辑 ${assistant.name}`}
                onClick={onEdit}
              />
            </HoverHint>
          ) : null}
          {mode === "manage" && onDelete ? (
            <HoverHint title="删除">
              <Button
                size="small"
                type="text"
                danger
                className="cockpit-hub__card-action-btn cockpit-hub__card-action-btn--icon"
                icon={<DeleteOutlined />}
                aria-label={`删除 ${assistant.name}`}
                onClick={onDelete}
              />
            </HoverHint>
          ) : null}
          {onOpenSettings ? (
            <HoverHint title="技能与运行设置">
              <Button
                size="small"
                type="text"
                className="cockpit-hub__card-action-btn cockpit-hub__card-action-btn--icon"
                icon={<SettingOutlined />}
                aria-label={`${assistant.name} 设置`}
                onClick={onOpenSettings}
              />
            </HoverHint>
          ) : null}
          {onSelect ? (
            <Button
              size="small"
              type="primary"
              className="cockpit-hub__card-action-btn"
              disabled={disabled}
              title={disabled ? disabledHint : undefined}
              onClick={onSelect}
            >
              {primaryActionLabel}
            </Button>
          ) : null}
        </div>
      </div>
    </article>
  );
}

function EngineStatusBadge({ status }: { status: AssistantEngineBindingStatus }) {
  const dotClass =
    status.dotTone === "on"
      ? "app-assistants-hub__card-status-dot--ok"
      : status.dotTone === "warn"
        ? "app-assistants-hub__card-status-dot--warn"
        : "app-assistants-hub__card-status-dot--muted";

  return (
    <span
      className="app-assistants-hub__card-status cockpit-hub__card-action-btn"
      title={`执行入口：${status.detail}`}
    >
      <span className={`app-assistants-hub__card-status-dot ${dotClass}`} aria-hidden />
      {status.label}
    </span>
  );
}
