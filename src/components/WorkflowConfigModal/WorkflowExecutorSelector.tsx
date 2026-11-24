import {
  CodeOutlined,
  CompassOutlined,
  PlusOutlined,
  SettingOutlined,
  UserOutlined,
} from "@ant-design/icons";
import { Button, Divider, Dropdown, Segmented, Select, Space, Typography } from "antd";
import { useEffect, useMemo, useState } from "react";
import type { EmployeeItem } from "../../types";
import type { A2aRemoteAgent } from "../../types/a2a";
import type { AssistantEntry } from "../../types/assistant";
import type { CollabAgentSummary } from "../../types/collaboration";
import { listA2aRemoteAgents } from "../../services/a2a";
import { navigateWiseWorkbench } from "../../services/wiseUiNavigation";
import {
  buildWorkflowExecutorCatalog,
  type WorkflowExecutorCategoryFilter,
} from "../../utils/workflowExecutorRef";

export type WorkflowExecutorQuickAction =
  | "create-agent"
  | "create-assistant"
  | "create-terminal"
  | "manage-assistants"
  | "manage-terminals";

export interface WorkflowExecutorSelectorProps {
  value?: string;
  onChange?: (nextValue: string | undefined) => void;
  employees: EmployeeItem[];
  selectableEmployeeIds?: string[];
  collabAgents?: CollabAgentSummary[];
  assistants?: AssistantEntry[];
  a2aAgents?: A2aRemoteAgent[];
  onQuickAction?: (action: WorkflowExecutorQuickAction) => void;
  hideLabel?: boolean;
}

export function WorkflowExecutorSelector({
  value,
  onChange,
  employees,
  selectableEmployeeIds = [],
  collabAgents = [],
  assistants = [],
  a2aAgents,
  onQuickAction,
  hideLabel = false,
}: WorkflowExecutorSelectorProps) {
  const [categoryFilter, setCategoryFilter] = useState<WorkflowExecutorCategoryFilter>("all");
  const [loadedA2aAgents, setLoadedA2aAgents] = useState<A2aRemoteAgent[]>([]);

  useEffect(() => {
    if (a2aAgents !== undefined) return;
    let cancelled = false;
    void listA2aRemoteAgents(false)
      .then((rows) => {
        if (!cancelled && Array.isArray(rows)) setLoadedA2aAgents(rows);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [a2aAgents]);

  const effectiveA2aAgents = a2aAgents ?? loadedA2aAgents;

  const catalog = useMemo(
    () =>
      buildWorkflowExecutorCatalog({
        employees,
        selectableEmployeeIds,
        collabAgents,
        assistants,
        a2aAgents: effectiveA2aAgents,
        selectedId: value,
        categoryFilter,
      }),
    [employees, selectableEmployeeIds, collabAgents, assistants, effectiveA2aAgents, value, categoryFilter],
  );

  const emptyActionForFilter: { label: string; action: WorkflowExecutorQuickAction; emptyText: string } =
    categoryFilter === "collab_agent"
      ? { label: "新增智能体", action: "create-agent", emptyText: "暂无可用智能体" }
      : categoryFilter === "assistant"
        ? { label: "新增助手", action: "create-assistant", emptyText: "暂无可用助手" }
        : categoryFilter === "employee"
          ? { label: "新增终端", action: "create-terminal", emptyText: "暂无可用执行终端" }
          : { label: "新增智能体", action: "create-agent", emptyText: "暂无可用执行角色" };

  return (
    <div className="app-workflow-executor-selector">
      {!hideLabel ? (
        <div className="app-workflow-inspector__section-head">
          <label className="app-workflow-inspector__label" style={{ marginBottom: 0 }}>
            执行角色（智能体 / 助手 / 终端）
          </label>
          {onQuickAction ? (
            <Space size={4}>
              <Dropdown
                trigger={["click"]}
                menu={{
                  items: [
                    {
                      key: "create-agent",
                      icon: <CompassOutlined />,
                      label: "新增智能体",
                      onClick: () => onQuickAction("create-agent"),
                    },
                    {
                      key: "create-assistant",
                      icon: <UserOutlined />,
                      label: "新增助手",
                      onClick: () => onQuickAction("create-assistant"),
                    },
                    {
                      key: "create-terminal",
                      icon: <CodeOutlined />,
                      label: "新增终端",
                      onClick: () => onQuickAction("create-terminal"),
                    },
                    { type: "divider" },
                    {
                      key: "manage-assistants",
                      icon: <SettingOutlined />,
                      label: "管理助手列表",
                      onClick: () => onQuickAction("manage-assistants"),
                    },
                    {
                      key: "manage-terminals",
                      icon: <SettingOutlined />,
                      label: "管理终端列表",
                      onClick: () => onQuickAction("manage-terminals"),
                    },
                    {
                      key: "manage-a2a",
                      icon: <SettingOutlined />,
                      label: "管理外部 A2A 智能体",
                      onClick: () => navigateWiseWorkbench("agents", { tab: "a2a" }),
                    },
                  ],
                }}
              >
                <Button size="small" type="link" icon={<PlusOutlined />} style={{ paddingInline: 4 }}>
                  新增
                </Button>
              </Dropdown>
            </Space>
          ) : null}
        </div>
      ) : null}

      <div className="app-workflow-executor-selector__tabs">
        <Segmented<WorkflowExecutorCategoryFilter>
          size="small"
          block
          value={categoryFilter}
          onChange={setCategoryFilter}
          options={[
            { value: "all", label: "全部" },
            { value: "collab_agent", label: `智能体(${catalog.counts.collabAgent})` },
            { value: "assistant", label: `助手(${catalog.counts.assistant})` },
            { value: "employee", label: `终端(${catalog.counts.employee})` },
            ...(catalog.counts.a2aAgent > 0 || categoryFilter === "a2a_agent"
              ? [{ value: "a2a_agent" as const, label: `A2A(${catalog.counts.a2aAgent})` }]
              : []),
          ]}
        />
      </div>

      <Select
        size="small"
        allowClear
        showSearch
        optionFilterProp="label"
        style={{ width: "100%" }}
        value={value}
        options={catalog.options}
        placeholder={
          categoryFilter === "collab_agent"
            ? "选择智能体…"
            : categoryFilter === "assistant"
              ? "选择助手…"
              : categoryFilter === "employee"
                ? "选择执行终端…"
                : "选择智能体、助手或执行终端…"
        }
        onChange={(nextVal) => onChange?.(nextVal)}
        notFoundContent={
          <div className="app-workflow-executor-selector__empty">
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {emptyActionForFilter.emptyText}
            </Typography.Text>
            {onQuickAction ? (
              <Button
                size="small"
                type="primary"
                ghost
                icon={<PlusOutlined />}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onQuickAction(emptyActionForFilter.action)}
              >
                {emptyActionForFilter.label}
              </Button>
            ) : null}
          </div>
        }
        popupRender={(menu) => (
          <>
            {menu}
            {onQuickAction ? (
              <>
                <Divider style={{ margin: "6px 0" }} />
                <div
                  className="app-workflow-executor-selector__footer"
                  onMouseDown={(e) => e.preventDefault()}
                >
                  <Space size={4} wrap>
                    <Button
                      size="small"
                      type="text"
                      icon={<PlusOutlined />}
                      onClick={() => onQuickAction("create-agent")}
                    >
                      新增智能体
                    </Button>
                    <Button
                      size="small"
                      type="text"
                      icon={<PlusOutlined />}
                      onClick={() => onQuickAction("create-assistant")}
                    >
                      新增助手
                    </Button>
                    <Button
                      size="small"
                      type="text"
                      icon={<PlusOutlined />}
                      onClick={() => onQuickAction("create-terminal")}
                    >
                      新增终端
                    </Button>
                  </Space>
                  <Space size={4}>
                    <Button
                      size="small"
                      type="link"
                      style={{ paddingInline: 4, fontSize: 11 }}
                      onClick={() => onQuickAction("manage-assistants")}
                    >
                      助手入口
                    </Button>
                    <Button
                      size="small"
                      type="link"
                      style={{ paddingInline: 4, fontSize: 11 }}
                      onClick={() => onQuickAction("manage-terminals")}
                    >
                      终端入口
                    </Button>
                  </Space>
                </div>
              </>
            ) : null}
          </>
        )}
      />

      {onQuickAction ? (
        <div className="app-workflow-executor-selector__entry-links">
          <Button
            size="small"
            type="text"
            icon={<UserOutlined />}
            onClick={() => onQuickAction("manage-assistants")}
          >
            助手管理 ({catalog.counts.assistant})
          </Button>
          <Button
            size="small"
            type="text"
            icon={<CodeOutlined />}
            onClick={() => onQuickAction("manage-terminals")}
          >
            终端管理 ({catalog.counts.employee})
          </Button>
          <Button
            size="small"
            type="text"
            icon={<PlusOutlined />}
            onClick={() =>
              onQuickAction(
                categoryFilter === "assistant"
                  ? "create-assistant"
                  : categoryFilter === "employee"
                    ? "create-terminal"
                    : "create-agent",
              )
            }
          >
            新增
          </Button>
        </div>
      ) : null}
    </div>
  );
}
