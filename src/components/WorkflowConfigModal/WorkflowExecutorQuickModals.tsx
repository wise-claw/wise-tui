import { DeleteOutlined, PlusOutlined } from "@ant-design/icons";
import { Button, Form, Input, Modal, Popconfirm, Select, Space, Spin, Switch, Table, Tag, Typography, message } from "antd";
import { Suspense, useState } from "react";
import type { EmployeeItem } from "../../types";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import {
  SESSION_EXECUTION_ENGINES_OFFERED,
  executionEngineDisplayName,
  executionEngineSelectOptions,
} from "../../constants/sessionExecutionEngine";
import { listAssistants, saveCustomAssistant } from "../../services/assistants";
import { createEmployee, deleteEmployee, listEmployees, updateEmployee } from "../../services/employees";
import { setAssistantsCache } from "../../stores/assistantsStore";
import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { makeAssistantExecutorId, makeCollabAgentExecutorId } from "../../utils/workflowExecutorRef";
import type { WorkflowExecutorQuickAction } from "./WorkflowExecutorSelector";

const CollabAgentCreateModal = lazyWithRetry(() =>
  import("../Collaboration/agents/CollabAgentCreateModal").then((m) => ({ default: m.CollabAgentCreateModal })),
);
const AssistantsPanel = lazyWithRetry(() =>
  import("../AssistantsPanel").then((m) => ({ default: m.AssistantsPanel })),
);

const TERMINAL_ROLE_PRESETS = ["前端", "后端", "架构", "测试", "评审", "文档", "运维", "通用"];

export interface WorkflowExecutorQuickModalsProps {
  activeAction: WorkflowExecutorQuickAction | null;
  employees: EmployeeItem[];
  repositoryPath?: string | null;
  onClose: () => void;
  onEmployeesUpdated: (nextEmployees: EmployeeItem[]) => void;
  onCollabAgentsRefresh: () => void;
  onExecutorCreated?: (executorId: string) => void;
}

export function WorkflowExecutorQuickModals({
  activeAction,
  employees,
  repositoryPath,
  onClose,
  onEmployeesUpdated,
  onCollabAgentsRefresh,
  onExecutorCreated,
}: WorkflowExecutorQuickModalsProps) {
  const [assistantForm] = Form.useForm<{
    name: string;
    description?: string;
    engineId: string;
    systemPrompt?: string;
  }>();
  const [terminalForm] = Form.useForm<{
    name: string;
    agentType: string;
    executionEngine: SessionExecutionEngine;
    defaultInstruction?: string;
  }>();
  const [submitting, setSubmitting] = useState(false);
  const [terminalBusyId, setTerminalBusyId] = useState<string | null>(null);
  const [creatingTerminalInline, setCreatingTerminalInline] = useState(false);

  const engineOptions = executionEngineSelectOptions(SESSION_EXECUTION_ENGINES_OFFERED);

  async function refreshEmployees() {
    try {
      const latest = await listEmployees();
      onEmployeesUpdated(latest);
    } catch {
      // ignore refresh failures
    }
  }

  async function handleSubmitCreateAssistant() {
    const values = await assistantForm.validateFields();
    setSubmitting(true);
    try {
      const created = await saveCustomAssistant({
        name: values.name.trim(),
        description: values.description?.trim() ?? "",
        engineId: values.engineId || "claude",
        systemPrompt: values.systemPrompt?.trim() ?? "",
        entryKind: "dispatch_direct",
      });
      try {
        const latest = await listAssistants();
        setAssistantsCache(latest);
      } catch {
        // ignore cache refresh failures
      }
      const executorId = makeAssistantExecutorId(created.id);
      message.success(`已新建助手「${created.name}」`);
      assistantForm.resetFields();
      onExecutorCreated?.(executorId);
      onClose();
    } catch (err) {
      message.error(`新建助手失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmitCreateTerminal() {
    const values = await terminalForm.validateFields();
    setSubmitting(true);
    try {
      const created = await createEmployee({
        name: values.name.trim(),
        agentType: values.agentType.trim() || "通用",
        enabled: true,
        executionEngine: values.executionEngine || "claude",
        defaultInstruction: values.defaultInstruction?.trim() ?? "",
      });
      await refreshEmployees();
      message.success(`已新建执行终端「${created.name}」`);
      terminalForm.resetFields();
      setCreatingTerminalInline(false);
      onExecutorCreated?.(created.id);
      if (activeAction === "create-terminal") {
        onClose();
      }
    } catch (err) {
      message.error(`新建执行终端失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleToggleEmployee(emp: EmployeeItem, enabled: boolean) {
    setTerminalBusyId(emp.id);
    try {
      await updateEmployee({
        employeeId: emp.id,
        name: emp.name,
        agentType: emp.agentType || "通用",
        enabled,
        repositoryIds: emp.repositoryIds,
        projectIds: emp.projectIds,
        executionEngine: emp.executionEngine,
        defaultInstruction: emp.defaultInstruction,
      });
      await refreshEmployees();
    } catch (err) {
      message.error(`更新终端状态失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTerminalBusyId(null);
    }
  }

  async function handleDeleteEmployee(employeeId: string) {
    setTerminalBusyId(employeeId);
    try {
      await deleteEmployee(employeeId);
      await refreshEmployees();
      message.success("已删除执行终端");
    } catch (err) {
      message.error(`删除终端失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTerminalBusyId(null);
    }
  }

  return (
    <>
      {/* 1. 新增智能体 */}
      {activeAction === "create-agent" ? (
        <Suspense fallback={null}>
          <CollabAgentCreateModal
            open
            zIndex={1260}
            onClose={onClose}
            onCreated={(agentId) => {
              onCollabAgentsRefresh();
              onExecutorCreated?.(makeCollabAgentExecutorId(agentId));
              onClose();
            }}
          />
        </Suspense>
      ) : null}

      {/* 2. 新增助手 */}
      <Modal
        title="新增助手"
        open={activeAction === "create-assistant"}
        zIndex={1260}
        onCancel={() => {
          assistantForm.resetFields();
          onClose();
        }}
        onOk={() => void handleSubmitCreateAssistant()}
        confirmLoading={submitting}
        okText="创建并选用"
        cancelText="取消"
        width={520}
        destroyOnHidden
      >
        <Form
          form={assistantForm}
          layout="vertical"
          initialValues={{ name: "", description: "", engineId: "claude", systemPrompt: "" }}
        >
          <Form.Item label="助手名称" name="name" rules={[{ required: true, message: "请输入助手名称" }]}>
            <Input size="small" placeholder="例如：需求评审助手" />
          </Form.Item>
          <Form.Item label="执行引擎" name="engineId" rules={[{ required: true, message: "请选择执行引擎" }]}>
            <Select size="small" options={engineOptions} />
          </Form.Item>
          <Form.Item label="简介（可选）" name="description">
            <Input size="small" placeholder="一句话描述该助手的擅长领域" />
          </Form.Item>
          <Form.Item label="系统提示词（可选）" name="systemPrompt">
            <Input.TextArea rows={4} size="small" placeholder="定义该助手的角色定位、输出规范与约束…" />
          </Form.Item>
        </Form>
      </Modal>

      {/* 3. 新增执行终端 */}
      <Modal
        title="新增执行终端"
        open={activeAction === "create-terminal"}
        zIndex={1260}
        onCancel={() => {
          terminalForm.resetFields();
          onClose();
        }}
        onOk={() => void handleSubmitCreateTerminal()}
        confirmLoading={submitting}
        okText="创建并选用"
        cancelText="取消"
        width={520}
        destroyOnHidden
      >
        <Form
          form={terminalForm}
          layout="vertical"
          initialValues={{ name: "", agentType: "通用", executionEngine: "claude", defaultInstruction: "" }}
        >
          <Form.Item label="终端名称" name="name" rules={[{ required: true, message: "请输入终端名称" }]}>
            <Input size="small" placeholder="例如：主研发终端" />
          </Form.Item>
          <Space size={10} style={{ width: "100%" }}>
            <Form.Item label="角色类型" name="agentType" style={{ flex: 1 }}>
              <Select
                size="small"
                options={TERMINAL_ROLE_PRESETS.map((r) => ({ value: r, label: r }))}
              />
            </Form.Item>
            <Form.Item label="执行引擎" name="executionEngine" style={{ flex: 1 }}>
              <Select size="small" options={engineOptions} />
            </Form.Item>
          </Space>
          <Form.Item label="默认指令（可选）" name="defaultInstruction">
            <Input.TextArea rows={3} size="small" placeholder="该终端每次执行任务时的默认附加约束…" />
          </Form.Item>
        </Form>
      </Modal>

      {/* 4. 助手管理弹窗 */}
      <Modal
        title="助手管理"
        open={activeAction === "manage-assistants"}
        zIndex={1260}
        onCancel={onClose}
        footer={null}
        width={960}
        destroyOnHidden
      >
        <div style={{ maxHeight: "72vh", overflowY: "auto" }}>
          <Suspense
            fallback={
              <div style={{ padding: 36, textAlign: "center" }}>
                <Spin />
              </div>
            }
          >
            <AssistantsPanel activeRepositoryPath={repositoryPath} />
          </Suspense>
        </div>
      </Modal>

      {/* 5. 终端管理弹窗 */}
      <Modal
        title="执行终端管理"
        open={activeAction === "manage-terminals"}
        zIndex={1260}
        onCancel={() => {
          setCreatingTerminalInline(false);
          onClose();
        }}
        footer={null}
        width={760}
        destroyOnHidden
      >
        <Space orientation="vertical" size={12} style={{ width: "100%" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              管理可用于工作流阶段派发的执行终端，创建后可直接绑定到当前节点。
            </Typography.Text>
            <Button
              size="small"
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => setCreatingTerminalInline((prev) => !prev)}
            >
              {creatingTerminalInline ? "收起表单" : "新增终端"}
            </Button>
          </div>

          {creatingTerminalInline ? (
            <div className="app-workflow-inspector__card">
              <Form
                form={terminalForm}
                layout="vertical"
                initialValues={{ name: "", agentType: "通用", executionEngine: "claude", defaultInstruction: "" }}
              >
                <Space wrap size={8} style={{ width: "100%" }}>
                  <Form.Item
                    label="终端名称"
                    name="name"
                    rules={[{ required: true, message: "请输入终端名称" }]}
                    style={{ flex: 1, minWidth: 160, marginBottom: 8 }}
                  >
                    <Input size="small" placeholder="例如：后端执行终端" />
                  </Form.Item>
                  <Form.Item label="角色类型" name="agentType" style={{ width: 120, marginBottom: 8 }}>
                    <Select
                      size="small"
                      options={TERMINAL_ROLE_PRESETS.map((r) => ({ value: r, label: r }))}
                    />
                  </Form.Item>
                  <Form.Item label="执行引擎" name="executionEngine" style={{ width: 150, marginBottom: 8 }}>
                    <Select size="small" options={engineOptions} />
                  </Form.Item>
                </Space>
                <Form.Item label="默认指令（可选）" name="defaultInstruction" style={{ marginBottom: 8 }}>
                  <Input.TextArea rows={2} size="small" placeholder="可选附加约束…" />
                </Form.Item>
                <Space>
                  <Button
                    size="small"
                    type="primary"
                    loading={submitting}
                    onClick={() => void handleSubmitCreateTerminal()}
                  >
                    确认创建
                  </Button>
                  <Button size="small" onClick={() => setCreatingTerminalInline(false)}>
                    取消
                  </Button>
                </Space>
              </Form>
            </div>
          ) : null}

          <Table<EmployeeItem>
            rowKey="id"
            size="small"
            pagination={false}
            dataSource={employees}
            locale={{ emptyText: "暂无执行终端，点击右上角「新增终端」创建" }}
            columns={[
              {
                title: "名称",
                dataIndex: "name",
                key: "name",
                render: (name: string) => <Typography.Text strong>{name}</Typography.Text>,
              },
              {
                title: "角色类型",
                dataIndex: "agentType",
                key: "agentType",
                width: 100,
                render: (val?: string) => <Tag>{val || "通用"}</Tag>,
              },
              {
                title: "执行引擎",
                dataIndex: "executionEngine",
                key: "executionEngine",
                width: 120,
                render: (val?: string) => executionEngineDisplayName(val || "claude"),
              },
              {
                title: "启用",
                key: "enabled",
                width: 84,
                render: (_, emp) => (
                  <Switch
                    size="small"
                    checked={emp.enabled}
                    loading={terminalBusyId === emp.id}
                    onChange={(checked) => void handleToggleEmployee(emp, checked)}
                  />
                ),
              },
              {
                title: "操作",
                key: "actions",
                width: 140,
                render: (_, emp) => (
                  <Space size={6}>
                    {onExecutorCreated ? (
                      <Button
                        size="small"
                        type="link"
                        style={{ padding: 0 }}
                        onClick={() => {
                          onExecutorCreated(emp.id);
                          onClose();
                        }}
                      >
                        选用
                      </Button>
                    ) : null}
                    <Popconfirm
                      title={`确认删除终端「${emp.name}」？`}
                      onConfirm={() => void handleDeleteEmployee(emp.id)}
                      okText="删除"
                      cancelText="取消"
                    >
                      <Button
                        size="small"
                        type="link"
                        danger
                        icon={<DeleteOutlined />}
                        loading={terminalBusyId === emp.id}
                        style={{ padding: 0 }}
                      >
                        删除
                      </Button>
                    </Popconfirm>
                  </Space>
                ),
              },
            ]}
          />
        </Space>
      </Modal>
    </>
  );
}
