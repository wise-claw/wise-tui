import { useEffect, useState } from "react";
import {
  Alert,
  App,
  Button,
  Divider,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Switch,
  Tag,
  Typography,
} from "antd";
import { SearchOutlined } from "@ant-design/icons";
import type {
  A2aAuthType,
  A2aRemoteAgent,
  DiscoveredA2aAgentCard,
} from "../../types/a2a";
import {
  discoverA2aRemoteAgent,
  formatA2aError,
  saveA2aRemoteAgent,
} from "../../services/a2a";

export interface A2aRemoteAgentModalProps {
  open: boolean;
  editing: A2aRemoteAgent | null;
  onClose: () => void;
  onSaved: (agent: A2aRemoteAgent) => void;
}

interface FormValues {
  discoverUrl: string;
  name: string;
  description: string;
  endpointUrl: string;
  cardUrl: string;
  authType: A2aAuthType;
  authHeader: string;
  authToken: string;
  enabled: boolean;
}

export function A2aRemoteAgentModal({
  open,
  editing,
  onClose,
  onSaved,
}: A2aRemoteAgentModalProps) {
  const { message } = App.useApp();
  const [form] = Form.useForm<FormValues>();
  const [discovering, setDiscovering] = useState(false);
  const [saving, setSaving] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredA2aAgentCard | null>(null);
  const [discoverError, setDiscoverError] = useState<string | null>(null);

  const authType = Form.useWatch("authType", form) ?? "none";

  useEffect(() => {
    if (!open) return;
    setDiscoverError(null);
    if (editing) {
      setDiscovered({
        card: editing.agentCard,
        cardUrl: editing.cardUrl,
        endpointUrl: editing.endpointUrl,
      });
      form.setFieldsValue({
        discoverUrl: editing.cardUrl || editing.endpointUrl,
        name: editing.name,
        description: editing.description,
        endpointUrl: editing.endpointUrl,
        cardUrl: editing.cardUrl,
        authType: editing.authType,
        authHeader: editing.authHeader || "Authorization",
        authToken: editing.authToken,
        enabled: editing.enabled,
      });
    } else {
      setDiscovered(null);
      form.setFieldsValue({
        discoverUrl: "",
        name: "",
        description: "",
        endpointUrl: "",
        cardUrl: "",
        authType: "none",
        authHeader: "X-API-Key",
        authToken: "",
        enabled: true,
      });
    }
  }, [editing, form, open]);

  const handleDiscover = async () => {
    const rawUrl = (form.getFieldValue("discoverUrl") || "").trim();
    if (!rawUrl) {
      message.warning("请先输入外部 A2A 智能体的地址或 Agent Card URL");
      return;
    }
    setDiscovering(true);
    setDiscoverError(null);
    try {
      const currentAuthType = (form.getFieldValue("authType") || "none") as A2aAuthType;
      const result = await discoverA2aRemoteAgent(rawUrl, {
        authType: currentAuthType,
        authHeader: form.getFieldValue("authHeader") || "Authorization",
        authToken: form.getFieldValue("authToken") || "",
      });
      setDiscovered(result);
      form.setFieldsValue({
        name: result.card.name || form.getFieldValue("name"),
        description: result.card.description || form.getFieldValue("description"),
        endpointUrl: result.endpointUrl,
        cardUrl: result.cardUrl,
      });
      message.success(`已发现 A2A 智能体「${result.card.name}」`);
    } catch (e) {
      const errText = formatA2aError(e);
      setDiscoverError(errText);
    } finally {
      setDiscovering(false);
    }
  };

  const handleSubmit = async () => {
    try {
      const values = await form.validateFields();
      setSaving(true);
      const saved = await saveA2aRemoteAgent({
        id: editing?.id,
        name: values.name.trim(),
        description: (values.description || "").trim(),
        endpointUrl: values.endpointUrl.trim(),
        cardUrl: (values.cardUrl || values.discoverUrl || values.endpointUrl).trim(),
        protocolVersion: discovered?.card.protocolVersion || editing?.protocolVersion || "0.3.0",
        agentCard: discovered?.card || editing?.agentCard,
        authType: values.authType,
        authHeader: values.authHeader || (values.authType === "api_key" ? "X-API-Key" : "Authorization"),
        authToken: values.authToken || "",
        enabled: values.enabled,
        lastSyncedAt: discovered ? Date.now() : editing?.lastSyncedAt ?? null,
        lastStatus: discovered ? "online" : editing?.lastStatus ?? "unknown",
        lastError: discovered ? null : editing?.lastError ?? null,
      });
      message.success(editing ? `已更新外部智能体「${saved.name}」` : `已接入外部智能体「${saved.name}」`);
      onSaved(saved);
    } catch (e) {
      if (e && typeof e === "object" && "errorFields" in e) return;
      message.error(formatA2aError(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      title={editing ? "编辑外部 A2A 智能体" : "发现并接入外部 A2A 智能体"}
      width={620}
      okText={editing ? "保存修改" : "保存接入"}
      cancelText="取消"
      confirmLoading={saving}
      onOk={() => void handleSubmit()}
      onCancel={onClose}
      destroyOnHidden
    >
      <Form form={form} layout="vertical" size="middle">
        <Form.Item
          label="服务地址或 Agent Card URL"
          name="discoverUrl"
          extra="支持根地址（自动探测 /.well-known/agent-card.json 与 /.well-known/agent.json）或完整 Card URL"
        >
          <Space.Compact style={{ width: "100%" }}>
            <Input placeholder="例如：http://127.0.0.1:9321 或 https://agent.example.com" />
            <Button
              icon={<SearchOutlined />}
              loading={discovering}
              onClick={() => void handleDiscover()}
            >
              自动发现
            </Button>
          </Space.Compact>
        </Form.Item>

        {discoverError ? (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 12 }}
            message="自动发现失败（仍可手动填写端点保存）"
            description={discoverError}
          />
        ) : null}

        {discovered ? (
          <Alert
            type="success"
            showIcon
            style={{ marginBottom: 14 }}
            message={
              <Space size={6} wrap>
                <span>已解析标准 Agent Card</span>
                <Tag color="blue" variant="filled">
                  A2A v{discovered.card.protocolVersion || "0.3.0"}
                </Tag>
                {discovered.card.capabilities?.streaming ? (
                  <Tag color="green" variant="filled">
                    支持 SSE 流式
                  </Tag>
                ) : null}
                <Tag variant="filled">
                  {discovered.card.skills?.length ?? 0} 项技能
                </Tag>
              </Space>
            }
            description={
              discovered.card.skills && discovered.card.skills.length > 0 ? (
                <Space size={[4, 4]} wrap style={{ marginTop: 4 }}>
                  {discovered.card.skills.slice(0, 8).map((s) => (
                    <Tag key={s.id} variant="filled">
                      {s.name || s.id}
                    </Tag>
                  ))}
                </Space>
              ) : (
                <Typography.Text type="secondary">
                  Card URL：{discovered.cardUrl}
                </Typography.Text>
              )
            }
          />
        ) : null}

        <Form.Item
          label="智能体名称"
          name="name"
          rules={[{ required: true, message: "请输入智能体名称" }]}
        >
          <Input placeholder="例如：代码评审助手 / Calendar Agent" />
        </Form.Item>

        <Form.Item label="简介说明" name="description">
          <Input.TextArea rows={2} placeholder="描述该外部智能体擅长的能力与职责" />
        </Form.Item>

        <Form.Item
          label="JSON-RPC 2.0 端点 URL"
          name="endpointUrl"
          rules={[{ required: true, message: "请输入 JSON-RPC 端点地址" }]}
        >
          <Input placeholder="例如：http://127.0.0.1:9321/a2a" />
        </Form.Item>

        <Form.Item label="Agent Card URL" name="cardUrl">
          <Input placeholder="例如：http://127.0.0.1:9321/.well-known/agent-card.json" />
        </Form.Item>

        <Divider style={{ margin: "12px 0" }} />

        <Space align="start" style={{ display: "flex", width: "100%" }} wrap>
          <Form.Item label="鉴权方式" name="authType" style={{ minWidth: 160 }}>
            <Select
              options={[
                { value: "none", label: "无鉴权" },
                { value: "bearer", label: "Bearer Token" },
                { value: "api_key", label: "API Key (Header)" },
                { value: "custom_header", label: "自定义请求头" },
              ]}
            />
          </Form.Item>

          {authType === "api_key" || authType === "custom_header" ? (
            <Form.Item label="请求头名称" name="authHeader" style={{ minWidth: 160 }}>
              <Input placeholder="X-API-Key" />
            </Form.Item>
          ) : null}

          {authType !== "none" ? (
            <Form.Item label="凭据 / Token" name="authToken" style={{ flex: 1, minWidth: 220 }}>
              <Input.Password placeholder="输入鉴权密钥" />
            </Form.Item>
          ) : null}
        </Space>

        <Form.Item label="启用状态" name="enabled" valuePropName="checked" style={{ marginBottom: 0 }}>
          <Switch checkedChildren="已启用" unCheckedChildren="已停用" />
        </Form.Item>
      </Form>
    </Modal>
  );
}
