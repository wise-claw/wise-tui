import { App, Button, Dropdown, Form, Input, Modal, Select, Space, Switch, Table, Typography } from "antd";
import { CodeOutlined, DeleteOutlined, MoreOutlined, PlusOutlined } from "@ant-design/icons";
import { useEffect, useMemo, useRef, useState } from "react";
import type { EmployeeItem, Repository, WorkflowGraph, WorkflowTemplateItem } from "../../types";
import {
  SESSION_EXECUTION_ENGINE_LABELS,
  SESSION_EXECUTION_ENGINES_OFFERED,
  type SessionExecutionEngine,
} from "../../constants/sessionExecutionEngine";
import { collectTeamMemberEmployeeIds } from "../../utils/collectTeamMemberEmployeeIds";
import { repositoryFolderBasename } from "../../utils/repositoryType";
import { ComposerDefaultInstructionField } from "../ClaudeChatInput/ComposerDefaultInstructionField";
import {
  isEmployeeRepositoryOwnerInScopeRelaxed,
  listRepositoryMainOwnerDisplayGaps,
  repositoryOwnerBasenamesInScopeRelaxed,
  someEmployeeDisplaysMainOwnerForRepository,
  shouldHideEmployeeAssociatedOnlyWithDefaultRepositoryIds,
} from "../../utils/projectPrdScopeDisplay";
import "./index.css";

type RepoOwnerGapTableRow = {
  rowKind: "repoOwnerGap";
  id: string;
  repositoryId: number;
  repoLabel: string;
  agentName: string;
};

type EmployeeConfigTableRow = EmployeeItem | RepoOwnerGapTableRow;

function isRepoOwnerGapRow(row: EmployeeConfigTableRow): row is RepoOwnerGapTableRow {
  return "rowKind" in row && row.rowKind === "repoOwnerGap";
}

function EmployeeDefaultInstructionInput({
  value,
  onChange,
  repositoryPath,
}: {
  value?: string;
  onChange?: (value: string) => void;
  repositoryPath?: string | null;
}) {
  return (
    <ComposerDefaultInstructionField
      value={value ?? ""}
      repositoryPath={repositoryPath}
      placeholder="选择或输入 /autopilot"
      onChange={(next) => onChange?.(next)}
      onCommit={(next) => onChange?.(next)}
    />
  );
}

interface Props {
  open: boolean;
  inline?: boolean;
  loading: boolean;
  employees: EmployeeItem[];
  workflowTemplates: WorkflowTemplateItem[];
  workflowGraphsByWorkflowId?: Record<string, WorkflowGraph>;
  repositories: Repository[];
  projects?: { id: string; name: string }[];
  agentTypeOptions: string[];
  defaultRepositoryIds?: number[];
  /**
   * 为 true 时（例如从需求面板按 Workspace 打开）：表格中隐藏「关联仓库全部属于 defaultRepositoryIds」的角色
   *（典型为各仓下创建的配置）；`alwaysShowEmployeeIds` 中的 id 仍会显示（如 Workspace 需求面板显式关联的成员）。
   */
  hideEmployeesAssociatedOnlyWithDefaultRepositories?: boolean;
  /** 在启用上一项过滤时，始终保留在表格中的角色 id（如 project_prd 关联）。 */
  alwaysShowEmployeeIds?: string[];
  /**
   * 从侧栏「仓库」打开：与需求面板相同展示 Owner 列与「仓库」表单项，但不关联 project_prd。
   * 须与 `hideEmployeesAssociatedOnlyWithDefaultRepositories` 同时为 true 以启用 Workspace 级表格过滤与 Owner UI。
   */
  repositoryOwnerScopeOnly?: boolean;
  /** 新建角色时默认「角色名称」（侧栏仓库流程下为仓库目录名）。 */
  initialCreateEmployeeName?: string | null;
  /**
   * 从 Workspace 上下文打开时传入单一 project id：自动归属该 Workspace 且隐藏「所属工作区」字段，避免用户误操作。
   */
  singleProjectScopeId?: string | null;
  onClose: () => void;
  onCreate: (input: {
    name: string;
    agentType: string;
    enabled: boolean;
    repositoryIds: number[];
    projectIds?: string[];
    executionEngine?: SessionExecutionEngine;
    defaultInstruction?: string;
    /** 创建后把该仓 `mainOwnerAgentName` 设为角色的 `agentType` */
    ownerRepositoryId?: number | null;
  }) => Promise<void>;
  onUpdate: (input: {
    employeeId: string;
    name: string;
    agentType: string;
    enabled: boolean;
    repositoryIds: number[];
    projectIds?: string[];
    executionEngine?: SessionExecutionEngine;
    defaultInstruction?: string;
  }) => Promise<void>;
  onDelete: (employeeId: string) => Promise<void>;
}

export function EmployeeConfigModal({
  open,
  inline = false,
  loading,
  employees,
  workflowTemplates,
  workflowGraphsByWorkflowId = {},
  repositories,
  defaultRepositoryIds = [],
  hideEmployeesAssociatedOnlyWithDefaultRepositories = false,
  alwaysShowEmployeeIds = [],
  repositoryOwnerScopeOnly = false,
  initialCreateEmployeeName = null,
  singleProjectScopeId = null,
  onClose,
  onCreate,
  onUpdate,
  onDelete,
}: Props) {
  const { message, modal } = App.useApp();
  const [form] = Form.useForm();
  const ownerRepositoryId = Form.useWatch("ownerRepositoryId", form);
  const watchedRepositoryIds = Form.useWatch("repositoryIds", form);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formModalOpen, setFormModalOpen] = useState(false);
  const autoOpenedCreateRef = useRef(false);

  const editingEmployee = useMemo(
    () => employees.find((item) => item.id === editingId) ?? null,
    [employees, editingId],
  );
  const defaultInstructionRepositoryPath = useMemo(() => {
    const ids =
      (Array.isArray(watchedRepositoryIds) ? watchedRepositoryIds : undefined) ??
      editingEmployee?.repositoryIds ??
      defaultRepositoryIds;
    const repositoryId = ownerRepositoryId ?? ids?.[0] ?? defaultRepositoryIds[0];
    if (repositoryId == null) return null;
    return repositories.find((repository) => repository.id === repositoryId)?.path ?? null;
  }, [
    ownerRepositoryId,
    watchedRepositoryIds,
    editingEmployee?.repositoryIds,
    defaultRepositoryIds,
    repositories,
  ]);
  const creatingEmployee = editingEmployee == null;
  /** Workspace 需求面板或侧栏仓库：展示 Owner 列与「仓库」表单项 */
  const projectOwnerPickMode =
    defaultRepositoryIds.length > 0 &&
    (hideEmployeesAssociatedOnlyWithDefaultRepositories || repositoryOwnerScopeOnly);
  const singleOwnerRepositoryId =
    repositoryOwnerScopeOnly && defaultRepositoryIds.length === 1 ? defaultRepositoryIds[0] : undefined;
  const teamEmployeeIds = useMemo(
    () => collectTeamMemberEmployeeIds(workflowTemplates, workflowGraphsByWorkflowId),
    [workflowTemplates, workflowGraphsByWorkflowId],
  );

  const alwaysShowEmployeeIdSet = useMemo(
    () => new Set((alwaysShowEmployeeIds ?? []).map((id) => id.trim()).filter(Boolean)),
    [alwaysShowEmployeeIds],
  );

  const tableEmployees = useMemo(() => {
    if (!hideEmployeesAssociatedOnlyWithDefaultRepositories || defaultRepositoryIds.length === 0) {
      return employees;
    }
    return employees.filter((e) => {
      if (alwaysShowEmployeeIdSet.has(e.id)) return true;
      if (isEmployeeRepositoryOwnerInScopeRelaxed(e, defaultRepositoryIds, repositories, employees)) return true;
      return !shouldHideEmployeeAssociatedOnlyWithDefaultRepositoryIds(e, defaultRepositoryIds);
    });
  }, [
    employees,
    defaultRepositoryIds,
    hideEmployeesAssociatedOnlyWithDefaultRepositories,
    alwaysShowEmployeeIdSet,
    repositories,
  ]);

  const repoOwnerGapRows = useMemo((): RepoOwnerGapTableRow[] => {
    if (!projectOwnerPickMode) return [];
    const gaps = listRepositoryMainOwnerDisplayGaps(repositories, employees).filter((g) =>
      defaultRepositoryIds.includes(g.repositoryId),
    );
    return gaps
      .filter(
        (g) =>
          !someEmployeeDisplaysMainOwnerForRepository(
            g.repositoryId,
            defaultRepositoryIds,
            repositories,
            employees,
          ),
      )
      .map((g) => ({
        rowKind: "repoOwnerGap" as const,
        id: `__repo_owner_gap__:${g.repositoryId}`,
        repositoryId: g.repositoryId,
        repoLabel: g.repoLabel,
        agentName: g.agentName,
      }));
  }, [projectOwnerPickMode, repositories, employees, defaultRepositoryIds]);

  const tableDataSource = useMemo(
    (): EmployeeConfigTableRow[] => [...tableEmployees, ...repoOwnerGapRows],
    [tableEmployees, repoOwnerGapRows],
  );

  const employeeFormInitialValues = useMemo(() => {
    if (editingEmployee) {
      return {
        name: editingEmployee.name,
        executionEngine: editingEmployee.executionEngine ?? "claude",
        defaultInstruction: editingEmployee.defaultInstruction ?? "",
        ownerRepositoryId: undefined,
      };
    }
    return {
      name: initialCreateEmployeeName?.trim() ?? "",
      agentType: "executor",
      executionEngine: "claude" as SessionExecutionEngine,
      defaultInstruction: "",
      repositoryIds: [...defaultRepositoryIds],
      projectIds: singleProjectScopeId ? [singleProjectScopeId] : [],
      ownerRepositoryId: singleOwnerRepositoryId ?? undefined,
    };
  }, [
    editingEmployee,
    initialCreateEmployeeName,
    defaultRepositoryIds,
    singleProjectScopeId,
    singleOwnerRepositoryId,
  ]);

  function openCreateFormModal() {
    setEditingId(null);
    setFormModalOpen(true);
  }

  function openEditFormModal(employee: EmployeeItem) {
    setEditingId(employee.id);
    setFormModalOpen(true);
  }

  useEffect(() => {
    if (!formModalOpen) return;
    form.setFieldsValue(employeeFormInitialValues);
  }, [form, formModalOpen, employeeFormInitialValues]);

  function closeFormModal() {
    setFormModalOpen(false);
    setEditingId(null);
  }

  useEffect(() => {
    if (!open) {
      autoOpenedCreateRef.current = false;
      setFormModalOpen(false);
      setEditingId(null);
      return;
    }
    if (autoOpenedCreateRef.current || editingId || formModalOpen) return;
    if (!repositoryOwnerScopeOnly || !initialCreateEmployeeName?.trim()) return;
    autoOpenedCreateRef.current = true;
    openCreateFormModal();
  }, [
    open,
    editingId,
    formModalOpen,
    repositoryOwnerScopeOnly,
    initialCreateEmployeeName,
    defaultRepositoryIds,
    singleOwnerRepositoryId,
    singleProjectScopeId,
  ]);

  const defaultCreateAgentType = "executor";

  async function handleSubmit() {
    try {
      const values = await form.validateFields(["name", "executionEngine", "defaultInstruction"]);
      const executionEngine = (values.executionEngine as SessionExecutionEngine | undefined) ?? "claude";
      const defaultInstruction =
        typeof values.defaultInstruction === "string" ? values.defaultInstruction.trim() : "";
      const agentType = editingEmployee
        ? editingEmployee.agentType
        : defaultCreateAgentType;
      if (editingEmployee) {
        await onUpdate({
          employeeId: editingEmployee.id,
          name: values.name,
          agentType,
          enabled: editingEmployee.enabled,
          repositoryIds: editingEmployee.repositoryIds,
          projectIds: editingEmployee.projectIds,
          executionEngine,
          defaultInstruction,
        });
        closeFormModal();
        return;
      }
      if (projectOwnerPickMode) {
        const ownerRid =
          (values.ownerRepositoryId as number | undefined) ??
          defaultRepositoryIds[0];
        if (ownerRid == null) {
          message.error("请先选择关联仓库");
          return;
        }
        await onCreate({
          name: values.name,
          agentType,
          enabled: true,
          repositoryIds: [ownerRid],
          ownerRepositoryId: ownerRid,
          executionEngine,
          defaultInstruction,
        });
        closeFormModal();
        return;
      }
      const selectedRepositoryIds: number[] = values.repositoryIds ?? defaultRepositoryIds;
      const mergedRepositoryIds = creatingEmployee
        ? []
        : Array.from(new Set([...defaultRepositoryIds, ...selectedRepositoryIds]));
      await onCreate({
        name: values.name,
        agentType,
        enabled: true,
        repositoryIds: mergedRepositoryIds,
        projectIds: creatingEmployee ? [] : (values.projectIds ?? []),
        executionEngine,
        defaultInstruction,
      });
      closeFormModal();
    } catch (error) {
      console.error("handleSubmit error:", error);
      if (error instanceof Error) {
        message.error(error.message);
      }
    }
  }

  async function handleToggleEnabled(row: EmployeeItem, enabled: boolean) {
    await onUpdate({
      employeeId: row.id,
      name: row.name,
      agentType: row.agentType,
      enabled,
      repositoryIds: row.repositoryIds,
      projectIds: row.projectIds,
      executionEngine: row.executionEngine ?? "claude",
      defaultInstruction: row.defaultInstruction,
    });
  }

  const employeeFormModal = (
    <Modal
      title={editingEmployee ? "编辑终端" : "新增终端"}
      open={formModalOpen}
      onCancel={closeFormModal}
      onOk={() => void handleSubmit()}
      okText={editingEmployee ? "保存" : "新增终端"}
      cancelText="取消"
      confirmLoading={loading}
      width={480}
      destroyOnHidden
      wrapClassName="app-employee-config-form-modal"
      mask={{ closable: false }}
    >
      <Form
        key={editingEmployee?.id ?? "create"}
        form={form}
        layout="vertical"
        size="small"
        colon={false}
        initialValues={employeeFormInitialValues}
        className="app-employee-config-form--modal"
      >
        <Form.Item name="name" label="终端名称" rules={[{ required: true, message: "请输入终端名称" }]}>
          <Input placeholder="终端名称" allowClear />
        </Form.Item>
        <Form.Item
          name="executionEngine"
          label="执行环境"
          tooltip="向该终端派发会话时使用的执行环境"
          initialValue="claude"
        >
          <Select
            options={SESSION_EXECUTION_ENGINES_OFFERED.map((key) => ({
              value: key,
              label: SESSION_EXECUTION_ENGINE_LABELS[key].title,
            }))}
          />
        </Form.Item>
        <Form.Item
          name="defaultInstruction"
          label="默认指令"
          tooltip="派发至该终端时自动前缀；优先于全局默认指令；正文已含 / 命令时不追加"
        >
          <EmployeeDefaultInstructionInput repositoryPath={defaultInstructionRepositoryPath} />
        </Form.Item>
        {projectOwnerPickMode && !editingEmployee && !singleOwnerRepositoryId ? (
          <Form.Item
            name="ownerRepositoryId"
            label="仓库"
            tooltip="新终端会关联所选仓库，并设为其主负责人"
          >
            <Select
              allowClear
              showSearch
              placeholder="选择仓库（每仓仅一位主负责人）"
              optionFilterProp="label"
              options={defaultRepositoryIds.map((id) => {
                const repository = repositories.find((r) => r.id === id);
                const labelBase = repository ? repositoryFolderBasename(repository) : `仓库 #${id}`;
                const taken = Boolean(repository?.mainOwnerAgentName?.trim());
                return {
                  value: id,
                  label: taken ? `${labelBase}（已有负责人）` : labelBase,
                  disabled: taken,
                };
              })}
            />
          </Form.Item>
        ) : null}
      </Form>
    </Modal>
  );

  const createButton = (
    <Button
      title="新增终端"
      size="small"
      type="primary"
      icon={<PlusOutlined />}
      className="app-employee-add-btn"
      onClick={openCreateFormModal}
    >
      新增终端
    </Button>
  );

  const content = (
    <div className="app-employee-config-modal">
      {tableDataSource.length > 0 || loading ? (
        <div className="app-employee-config-toolbar">
          <span className="app-employee-config-count">共 {tableEmployees.length} 个终端 · {tableEmployees.filter(employee => employee.enabled).length} 个已启用</span>
          {createButton}
        </div>
      ) : null}
      {tableDataSource.length === 0 && !loading ? (
        <div className="app-employee-config-empty">
          <span className="app-employee-config-empty__icon" aria-hidden><CodeOutlined /></span>
          <strong>{employees.length > 0 ? "当前范围暂无终端" : "还没有终端"}</strong>
          <p>添加终端，配置执行环境与默认指令。</p>
          {createButton}
        </div>
      ) : (
        <Table<EmployeeConfigTableRow>
          size="small"
          rowKey={(r) => r.id}
          loading={loading}
          dataSource={tableDataSource}
          pagination={false}
          scroll={{ x: projectOwnerPickMode ? 720 : 640 }}
          className="app-employee-config-table"
          columns={[
            {
              title: "终端",
              key: "name",
              render: (_, row) => {
                if (isRepoOwnerGapRow(row)) {
                  return (
                    <div className="app-employee-role-cell app-employee-role-cell--gap">
                      <div className="app-employee-avatar app-employee-avatar--gap">
                        ?
                      </div>
                      <Space size={4} wrap>
                        <Typography.Text ellipsis={{ tooltip: row.repoLabel }} className="app-employee-gap-label">{row.repoLabel}</Typography.Text>
                        <span className="app-employee-gap-tag">仅仓库</span>
                      </Space>
                    </div>
                  );
                }
                return (
                  <div className="app-employee-role-cell">
                    <div className="app-employee-avatar" aria-hidden>
                      <CodeOutlined />
                    </div>
                    <span className="app-employee-role-name">{row.name}</span>
                  </div>
                );
              },
            },
            {
              title: "执行环境",
              key: "executionEngine",
              render: (_, row) => {
                if (isRepoOwnerGapRow(row)) return "—";
                const engine: SessionExecutionEngine = row.executionEngine ?? "claude";
                return SESSION_EXECUTION_ENGINE_LABELS[engine].short;
              },
            },
            ...(projectOwnerPickMode
              ? [
                  {
                    title: "仓库职责",
                    key: "ownerScope",
                    render: (_: unknown, row: EmployeeConfigTableRow) => {
                      if (isRepoOwnerGapRow(row)) {
                        return (
                          <span className="app-employee-owner-tag app-employee-owner-tag--main">
                            主负责人
                          </span>
                        );
                      }
                      const names = repositoryOwnerBasenamesInScopeRelaxed(
                        row,
                        defaultRepositoryIds,
                        repositories,
                        employees,
                      );
                      if (names.length === 0) return "—";
                      return (
                        <span className="app-employee-owner-tag app-employee-owner-tag--regular">
                          负责人
                        </span>
                      );
                    },
                  },
                ]
              : []),
            {
              title: "工作流",
              key: "teamMember",
              render: (_, row) => {
                if (isRepoOwnerGapRow(row)) return "—";
                return teamEmployeeIds.has(row.id) ? (
                  <span className="app-orchestration-tag app-orchestration-tag--active">已关联</span>
                ) : (
                  <span className="app-orchestration-tag app-orchestration-tag--pending">未关联</span>
                );
              },
            },
            {
              title: "启用",
              key: "enabled",
              render: (_: unknown, row) => {
                if (isRepoOwnerGapRow(row)) {
                  return (
                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                      —
                    </Typography.Text>
                  );
                }
                return (
                  <Switch
                    size="small"
                    className="app-employee-status-switch"
                    checked={row.enabled}
                    aria-label={`${row.name} 启用状态`}
                    title={row.enabled ? "已启用" : "已停用"}
                    loading={loading}
                    onChange={(next) => {
                      void handleToggleEnabled(row, next);
                    }}
                  />
                );
              },
            },
            {
              title: "操作",
              key: "actions",
              render: (_, row) => {
                if (isRepoOwnerGapRow(row)) {
                  return (
                    <Typography.Text type="secondary" style={{ fontSize: 11 }} ellipsis={{ tooltip: "在侧栏进入单个仓库后打开终端，可为终端关联仓库" }}>
                      在单仓中关联仓库
                    </Typography.Text>
                  );
                }
                return (
                  <Space size={4} className="app-employee-actions-cell">
                    <Button
                      size="small"
                      type="text"
                      className="app-employee-btn app-employee-btn--edit"
                      disabled={loading}
                      onClick={() => openEditFormModal(row)}
                    >
                      编辑
                    </Button>
                    <Dropdown
                      trigger={["click"]}
                      menu={{ items: [{ key: "delete", label: "删除终端", icon: <DeleteOutlined />, danger: true, disabled: loading }],
                        onClick: () => modal.confirm({
                          title: `删除终端「${row.name}」？`,
                          content: "仅移除此终端配置，不会删除关联仓库或文件。",
                          okText: "删除", cancelText: "取消", okButtonProps: { danger: true },
                          onOk: () => onDelete(row.id),
                        }),
                      }}
                    >
                      <Button
                        size="small"
                        type="text"
                        className="app-employee-btn"
                        disabled={loading}
                        aria-label={`${row.name} 更多操作`}
                        icon={<MoreOutlined />}
                      />
                    </Dropdown>
                  </Space>
                );
              },
            },
          ]}
        />
      )}
        {hideEmployeesAssociatedOnlyWithDefaultRepositories && defaultRepositoryIds.length > 0
        && !repositoryOwnerScopeOnly ? (
          <details className="app-employee-config-footnote">
            <summary>当前列表的仓库范围</summary>
            <p>显示当前工作区显式关联或担任仓库负责人的终端。仅关联单个仓库的其他终端，可进入该仓库查看和编辑。“仅仓库”表示已设置负责人，但尚未关联终端配置。</p>
          </details>
        ) : null}
        {repositoryOwnerScopeOnly && defaultRepositoryIds.length > 0 ? (
          <p className="app-employee-config-footnote">新建终端将默认关联当前仓库，并设为仓库主负责人。</p>
        ) : null}
    </div>
  );

  if (inline) {
    if (!open) return null;
    return (
      <div className="app-employee-config-inline-root">
        {content}
        {employeeFormModal}
      </div>
    );
  }

  return (
    <>
      <Modal
        title="终端"
        open={open}
        onCancel={onClose}
        footer={null}
        width={projectOwnerPickMode ? 850 : 780}
        destroyOnHidden
        rootClassName="app-employee-config-modal-root"
      >
        {content}
      </Modal>
      {employeeFormModal}
    </>
  );
}
