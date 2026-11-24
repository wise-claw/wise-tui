import { useEffect, useState } from "react";
import {
  App,
  Button,
  Drawer,
  Form,
  Input,
  InputNumber,
  Select,
  Space,
  Switch,
  Typography,
} from "antd";
import { KeyOutlined } from "@ant-design/icons";
import type { CollabAgentSummary } from "../../types/collaboration";
import type { A2aServerAuthMode, A2aServerConfig } from "../../types/a2a";
import {
  formatA2aError,
  generateA2aSecretToken,
  saveA2aServerConfig,
} from "../../services/a2a";

export interface A2aServerConfigDrawerProps {
  open: boolean;
  config: A2aServerConfig | null;
  localAgents: CollabAgentSummary[];
  onClose: () => void;
  onSaved: (config: A2aServerConfig) => void;
}

export function A2aServerConfigDrawer({
  open,
  config,
  localAgents,
  onClose,
  onSaved,
}: A2aServerConfigDrawerProps) {
  const { message } = App.useApp();
  const [form] = Form.useForm<A2aServerConfig>();
  const [saving, setSaving] = useState(false);

  const authMode = Form.useWatch("authMode", form) ?? "none";
  const exposeAll = Form.useWatch("exposeAllEnabled", form) ?? true;

  useEffect(() => {
    if (!open || !config) return;
    form.setFieldsValue({
      ...config,
      publicBaseUrl: config.publicBaseUrl ?? "",
    });
  }, [config, form, open]);

  const enabledLocalAgents = localAgents.filter((a) => a.status === "enabled");

  const handleSave = async () => {
    try {
      const values = await form.validateFields();
      setSaving(true);
      const saved = await saveA2aServerConfig({
        enabled: config?.enabled ?? false,
        autoStart: Boolean(values.autoStart),
        host: (values.host || "127.0.0.1").trim(),
        port: Number(values.port) || 9321,
        authMode: (values.authMode || "none") as A2aServerAuthMode,
        authToken: (values.authToken || "").trim(),
        exposeAllEnabled: Boolean(values.exposeAllEnabled),
        exposedAgentIds: values.exposedAgentIds ?? [],
        defaultAgentId: values.defaultAgentId || null,
        publicBaseUrl: values.publicBaseUrl?.trim() ? values.publicBaseUrl.trim() : null,
        updatedAt: Date.now(),
      });
      message.success("已保存本地 A2A 服务配置");
      onSaved(saved);
    } catch (e) {
      if (e && typeof e === "object" && "errorFields" in e) return;
      message.error(formatA2aError(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      open={open}
      title="本地 A2A 服务端配置"
      styles={{ wrapper: { width: 480 } }}
      onClose={onClose}
      destroyOnHidden
      extra={
        <Space>
          <Button onClick={onClose}>取消</Button>
          <Button type="primary" loading={saving} onClick={() => void handleSave()}>
            保存配置
          </Button>
        </Space>
      }
    >
      <Form form={form} layout="vertical">
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 0 }}>
          开启后，Wise 将按标准 Agent2Agent (A2A) 协议暴露 Agent Card（<code>/.well-known/agent-card.json</code>）与 JSON-RPC 2.0 / SSE 接口，供外部框架（如 ADK、LangGraph、CrewAI 或其他 Wise 实例）直接发现并委派任务。
        </Typography.Paragraph>

        <Space style={{ display: "flex", width: "100%" }} align="start">
          <Form.Item
            label="监听地址"
            name="host"
            rules={[{ required: true, message: "请填写监听地址" }]}
            style={{ flex: 1 }}
          >
            <Input placeholder="127.0.0.1" />
          </Form.Item>
          <Form.Item
            label="端口"
            name="port"
            rules={[{ required: true, message: "请填写端口" }]}
            style={{ width: 130 }}
          >
            <InputNumber min={1024} max={65535} style={{ width: "100%" }} />
          </Form.Item>
        </Space>

        <Form.Item
          label="对外广播基址（可选）"
          name="publicBaseUrl"
          extra="若通过内网穿透 / 反向代理暴露，可填写外部可访问 URL，将写入 Agent Card 的 url 字段"
        >
          <Input placeholder="留空则默认使用 http://<host>:<port>" />
        </Form.Item>

        <Form.Item label="入站鉴权方式" name="authMode">
          <Select
            options={[
              { value: "none", label: "无鉴权（仅建议本机 127.0.0.1 使用）" },
              { value: "bearer", label: "Bearer Token (Authorization: Bearer ...)" },
              { value: "api_key", label: "API Key (X-API-Key Header)" },
            ]}
          />
        </Form.Item>

        {authMode !== "none" ? (
          <Form.Item
            label="访问密钥"
            name="authToken"
            rules={[{ required: true, message: "开启鉴权后需要设置密钥" }]}
          >
            <Space.Compact style={{ width: "100%" }}>
              <Input.Password placeholder="输入或生成随机密钥" />
              <Button
                icon={<KeyOutlined />}
                onClick={() => form.setFieldValue("authToken", generateA2aSecretToken())}
              >
                随机生成
              </Button>
            </Space.Compact>
          </Form.Item>
        ) : null}

        <Form.Item
          label="暴露全部已启用的本地智能体"
          name="exposeAllEnabled"
          valuePropName="checked"
        >
          <Switch checkedChildren="全部暴露" unCheckedChildren="手动指定" />
        </Form.Item>

        {!exposeAll ? (
          <Form.Item label="指定暴露的本地智能体" name="exposedAgentIds">
            <Select
              mode="multiple"
              allowClear
              placeholder="选择要对外开放 A2A 访问的智能体"
              options={enabledLocalAgents.map((a) => ({
                value: a.id,
                label: `${a.name} (${a.scope === "global" ? "全局" : "仓库"})`,
              }))}
            />
          </Form.Item>
        ) : null}

        <Form.Item
          label="默认目标智能体"
          name="defaultAgentId"
          extra="当外部客户端直接调用根路径 /a2a 且未指定 agentId 时，自动路由到该智能体"
        >
          <Select
            allowClear
            placeholder="自动选择首个已暴露的智能体"
            options={enabledLocalAgents.map((a) => ({
              value: a.id,
              label: a.name,
            }))}
          />
        </Form.Item>

        <Form.Item
          label="启动 Wise 时自动开启 A2A 服务"
          name="autoStart"
          valuePropName="checked"
        >
          <Switch />
        </Form.Item>
      </Form>
    </Drawer>
  );
}
