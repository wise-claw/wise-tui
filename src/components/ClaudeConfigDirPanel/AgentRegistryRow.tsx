import { CodeOutlined, DeleteOutlined, DownOutlined, EditOutlined, MoreOutlined, SyncOutlined } from "@ant-design/icons";
import { App, Button, Dropdown, Switch, Tooltip } from "antd";
import { useCallback, useId, useState } from "react";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { isAgentKind, type DetectedAgent, type LatestVersionInfo } from "../../types/detectedAgent";
import { CopyFeedbackIcon } from "../shared/CopyFeedbackIcon";
import {
  canInstallBuiltinAgent, canUninstallBuiltinAgent, canUpdateBuiltinAgent,
  describeAgentRuntime, describeVersionStatus, formatDetectedAt, getAgentPathLabel,
  getBuiltinInstallCommand, getBuiltinUninstallCommand, getBuiltinUpdateCommand,
  isBuiltinInstallableAgent, isBuiltinUninstallableAgent, isDispatchableAgent,
  isUpToDateBuiltinAgent, type BuiltinInstallableKind, type BuiltinUninstallableKind,
} from "./agentRegistryPresentation";

export interface AgentRegistryRowProps {
  agent: DetectedAgent;
  latest?: LatestVersionInfo;
  busy: boolean;
  installing: boolean;
  updating: boolean;
  uninstalling: boolean;
  autoUpdateEnabled?: boolean;
  autoUpdateSaving?: boolean;
  onToggleAutoUpdate?: (agent: DetectedAgent<BuiltinInstallableKind>, enabled: boolean) => void;
  onEdit: (agent: DetectedAgent<"custom">) => void;
  onDelete: (id: string) => void | Promise<void>;
  onInstall: (agent: DetectedAgent<BuiltinInstallableKind>) => void;
  onUpdate: (agent: DetectedAgent<BuiltinInstallableKind>) => void;
  onUninstall: (agent: DetectedAgent<BuiltinUninstallableKind>) => void | Promise<void>;
  onConfigureCursor: () => void;
}

function versionLabel(version: string) {
  return version.match(/\d+\.\d+\.\d+(?:-[\w.-]+)?/)?.[0] ?? version;
}

/** One scan-friendly row; diagnostic information is revealed only on demand. */
export function AgentRegistryRow({ agent, latest, busy, installing, updating, uninstalling,
  autoUpdateEnabled = false, autoUpdateSaving = false, onToggleAutoUpdate,
  onEdit, onDelete, onInstall, onUpdate, onUninstall, onConfigureCursor }: AgentRegistryRowProps) {
  const { modal } = App.useApp();
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const { copied, copy } = useCopyToClipboard();
  const path = getAgentPathLabel(agent);
  const version = describeVersionStatus(agent.installedVersion, latest);
  const disabled = busy || installing || updating || uninstalling;
  const ready = isDispatchableAgent(agent);
  const status = ready ? "就绪" : agent.available ? "仅探测" : "未就绪";

  const confirmRemoval = useCallback(() => {
    if (isAgentKind(agent, "custom")) {
      modal.confirm({
        title: `删除 ${agent.name}？`, content: "将移除这条已保存的运行入口配置。",
        okText: "删除", cancelText: "取消", okButtonProps: { danger: true },
        onOk: () => onDelete(agent.id),
      });
    } else if (isBuiltinUninstallableAgent(agent) && canUninstallBuiltinAgent(agent)) {
      modal.confirm({
        title: `卸载 ${agent.name}？`,
        content: agent.kind === "cursor"
          ? "将清除本地保存的 Cursor API Key，卸载后该入口会回到待就绪状态。"
          : agent.kind === "antigravity"
            ? "将移除本机 Antigravity CLI 可执行文件（agy），卸载后该入口会回到待就绪状态。"
            : `将执行 ${getBuiltinUninstallCommand(agent.kind)}，卸载后该入口会回到待就绪状态。`,
        okText: "确认卸载", cancelText: "取消", okButtonProps: { danger: true },
        onOk: () => onUninstall(agent),
      });
    }
  }, [agent, modal, onDelete, onUninstall]);

  const menuItems = isAgentKind(agent, "custom") ? [
    { key: "edit", label: "编辑入口", icon: <EditOutlined />, disabled },
    { key: "delete", label: "删除入口", icon: <DeleteOutlined />, danger: true, disabled },
  ] : isBuiltinUninstallableAgent(agent) && canUninstallBuiltinAgent(agent) ? [
    { key: "uninstall", label: "卸载", icon: <DeleteOutlined />, danger: true, disabled },
  ] : [];

  return (
    <article className="app-agent-runtime" role="listitem" aria-label={agent.name} aria-busy={disabled}>
      <div className="app-agent-runtime__row">
        <div className="app-agent-runtime__identity">
          <span className="app-agent-runtime__icon" aria-hidden><CodeOutlined /></span>
          <div className="app-agent-runtime__name">
            <strong title={agent.name}>{agent.name}</strong>
            <code title={agent.command}>{agent.command}</code>
          </div>
        </div>
        <span className={`app-agent-runtime__status app-agent-runtime__status--${ready ? "ready" : agent.available ? "reserved" : "unavailable"}`}
          title={ready ? "已接入会话派发" : agent.available ? "命令已探测，暂不支持会话派发" : agent.failureReason ?? "当前环境尚未配置就绪"}>
          <span aria-hidden />{status}
        </span>
        <div className="app-agent-runtime__version" title={version?.text}>
          <span>{agent.installedVersion ? versionLabel(agent.installedVersion) : agent.available ? "版本未探测" : "—"}</span>
          {version?.tone === "upgradable" && latest?.latest ? (
            <span className="app-agent-runtime__update">→ {versionLabel(latest.latest)}</span>
          ) : version?.tone === "current" ? <small>已是最新</small>
            : version?.tone === "manual" ? <small>手动更新</small>
              : version?.tone === "unknown" ? <small>检查失败</small> : null}
        </div>
        <div className="app-agent-runtime__auto-update">
          {isBuiltinInstallableAgent(agent) ? (
            <>
              <span className="app-agent-runtime__auto-update-label">启动自动更新</span>
              <Tooltip
                title={
                  !agent.available
                    ? "安装并就绪后可开启启动自动更新"
                    : autoUpdateEnabled
                      ? "已开启：每次启动 Wise 自动检测并更新"
                      : "开启后，每次启动 Wise 自动检测并更新"
                }
              >
                <Switch
                  size="small"
                  checked={autoUpdateEnabled}
                  loading={autoUpdateSaving}
                  disabled={!agent.available || disabled || autoUpdateSaving}
                  aria-label={`${agent.name} 启动 Wise 自动更新`}
                  onChange={(checked) => onToggleAutoUpdate?.(agent, checked)}
                />
              </Tooltip>
            </>
          ) : (
            <Tooltip title="该执行环境暂不支持自动更新">
              <span className="app-agent-runtime__auto-update-na">—</span>
            </Tooltip>
          )}
        </div>
        <div className="app-agent-runtime__actions">
          {isAgentKind(agent, "custom") ? (
            <Button size="small" disabled={disabled} onClick={() => onEdit(agent)}>编辑</Button>
          ) : isAgentKind(agent, "cursor") ? (
            <Button size="small" disabled={disabled} onClick={onConfigureCursor}>配置</Button>
          ) : isBuiltinInstallableAgent(agent) && canInstallBuiltinAgent(agent) ? (
            <Button size="small" type="primary" ghost title={getBuiltinInstallCommand(agent.kind)}
              disabled={disabled} loading={installing} onClick={() => onInstall(agent)}>安装</Button>
          ) : isBuiltinInstallableAgent(agent) && canUpdateBuiltinAgent(agent) && !isUpToDateBuiltinAgent(latest) ? (
            <Button size="small" title={getBuiltinUpdateCommand(agent.kind)}
              icon={<SyncOutlined />} disabled={disabled} loading={updating} onClick={() => onUpdate(agent)}>更新</Button>
          ) : null}
          <Button size="small" type="text" aria-label={`${agent.name} 详情`} aria-expanded={expanded} aria-controls={detailsId}
            onClick={() => setExpanded(value => !value)}>
            详情 <DownOutlined rotate={expanded ? 180 : 0} />
          </Button>
          {menuItems.length > 0 ? (
            <Dropdown trigger={["click"]} placement="bottomRight" menu={{ items: menuItems, onClick: ({ key }) => {
              if (key === "edit" && isAgentKind(agent, "custom")) onEdit(agent);
              if (key === "delete" || key === "uninstall") confirmRemoval();
            } }}>
              <Button type="text" size="small" icon={<MoreOutlined />} disabled={disabled} aria-label={`${agent.name} 更多操作`} />
            </Dropdown>
          ) : <span className="app-agent-runtime__more-placeholder" />}
        </div>
      </div>
      {expanded ? (
        <div className="app-agent-runtime__details" id={detailsId} role="region" aria-label={`${agent.name} 运行详情`}>
          {!agent.available && agent.failureReason ? <p className="app-agent-runtime__error">{agent.failureReason}</p> : null}
          <dl>
            <div><dt>命令路径</dt><dd><code>{path}</code>
              <Button type="text" size="small" title={copied ? "已复制" : "复制路径"} aria-label={`复制 ${agent.name} 路径`}
                icon={<CopyFeedbackIcon copied={copied} />} onClick={() => void copy(path)} />
            </dd></div>
            <div><dt>运行方式</dt><dd>{describeAgentRuntime(agent)}</dd></div>
            <div><dt>执行后端</dt><dd>{agent.backend}</dd></div>
            {version ? <div><dt>版本信息</dt><dd>{version.text}</dd></div> : null}
            <div><dt>最近探测</dt><dd>{formatDetectedAt(agent.detectedAt)}</dd></div>
          </dl>
        </div>
      ) : null}
    </article>
  );
}
