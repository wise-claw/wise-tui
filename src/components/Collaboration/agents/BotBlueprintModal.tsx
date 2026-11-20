import { useEffect, useState } from "react";
import { Alert, App as AntApp, Button, Checkbox, Form, Input, Modal, Space, Switch, Typography } from "antd";
import { CopyOutlined, DownloadOutlined, UploadOutlined } from "@ant-design/icons";
import {
  exportBotBlueprint,
  formatCollabError,
  importBotBlueprint,
} from "../../../services/collaboration";

export function BotBlueprintExportModal({
  open,
  agentId,
  agentName,
  onClose,
}: {
  open: boolean;
  agentId: string;
  agentName?: string;
  onClose: () => void;
}) {
  const { message } = AntApp.useApp();
  const [includeMemories, setIncludeMemories] = useState(false);
  const [jsonText, setJsonText] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open || !agentId) return;
    setLoading(true);
    void exportBotBlueprint(agentId, includeMemories)
      .then((bp) => setJsonText(JSON.stringify(bp, null, 2)))
      .catch((e) => message.error(formatCollabError(e)))
      .finally(() => setLoading(false));
  }, [agentId, includeMemories, message, open]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(jsonText);
      message.success("已复制智能体蓝图 JSON");
    } catch {
      message.error("复制失败");
    }
  };

  const handleDownload = () => {
    const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(agentName || "wise-bot").replace(/[^\w\u4e00-\u9fa5-]+/g, "-")}.blueprint.json`;
    a.click();
    URL.revokeObjectURL(url);
    message.success("已导出蓝图文件");
  };

  return (
    <Modal
      width={720}
      open={open}
      onCancel={onClose}
      title={`分享 / 导出蓝图 · ${agentName ?? "智能体"}`}
      footer={
        <Space>
          <Button onClick={onClose}>关闭</Button>
          <Button icon={<CopyOutlined />} disabled={!jsonText} onClick={() => void handleCopy()}>
            复制 JSON
          </Button>
          <Button type="primary" icon={<DownloadOutlined />} disabled={!jsonText} onClick={handleDownload}>
            下载 .json 文件
          </Button>
        </Space>
      }
    >
      <Alert
        type="success"
        showIcon
        style={{ marginBottom: 12 }}
        message="安全脱敏导出：自动剥离所有 MCP 凭据引用、本机绝对路径与 Webhook 密钥，可安全分享给团队成员或跨设备复用。"
      />
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
        <Typography.Text>附带已验证的长期偏好记忆（默认关闭，保护隐私）</Typography.Text>
        <Switch size="small" checked={includeMemories} onChange={setIncludeMemories} />
      </div>
      <Input.TextArea
        readOnly
        rows={14}
        value={loading ? "正在生成脱敏蓝图…" : jsonText}
        style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 11 }}
      />
    </Modal>
  );
}

export function BotBlueprintImportModal({
  open,
  onClose,
  onImported,
}: {
  open: boolean;
  onClose: () => void;
  onImported: (agentId: string) => void;
}) {
  const { message } = AntApp.useApp();
  const [jsonText, setJsonText] = useState("");
  const [nameOverride, setNameOverride] = useState("");
  const [importRoutines, setImportRoutines] = useState(true);
  const [importMemories, setImportMemories] = useState(false);
  const [busy, setBusy] = useState(false);

  const handleFileChange = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    setJsonText(text);
  };

  const handleImport = async () => {
    if (!jsonText.trim()) {
      message.warning("请粘贴或选择智能体蓝图 JSON");
      return;
    }
    setBusy(true);
    try {
      const res = await importBotBlueprint({
        blueprintJson: jsonText,
        nameOverride: nameOverride.trim() || undefined,
        importRoutines,
        importMemories,
      });
      message.success(
        `已导入「${res.profile.name}」（技能 ${res.importedSkills} 个，Routine ${res.importedRoutines} 条）`,
      );
      setJsonText("");
      setNameOverride("");
      onImported(res.profile.id);
      onClose();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      width={720}
      open={open}
      onCancel={onClose}
      title="从蓝图导入智能体"
      okText="导入并创建"
      cancelText="取消"
      confirmLoading={busy}
      onOk={() => void handleImport()}
    >
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 12 }}
        message="导入的 Routine 默认处于暂停状态，待你检查并确认后再手动启用。"
      />
      <Form layout="vertical" size="small">
        <Form.Item label="选择本地 .json 文件（或直接粘贴到下方）">
          <label className="ant-btn ant-btn-default ant-btn-sm" style={{ cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 6 }}>
            <UploadOutlined />
            <span>选择蓝图文件</span>
            <input
              type="file"
              accept=".json,application/json"
              style={{ display: "none" }}
              onChange={(e) => void handleFileChange(e.target.files?.[0])}
            />
          </label>
        </Form.Item>
        <Form.Item label="自定义智能体名称（留空则沿用蓝图原名）">
          <Input
            maxLength={60}
            placeholder="例如：我的竞品调研助手"
            value={nameOverride}
            onChange={(e) => setNameOverride(e.target.value)}
          />
        </Form.Item>
        <Form.Item label="导入选项">
          <Space size={16} wrap>
            <Checkbox checked={importRoutines} onChange={(e) => setImportRoutines(e.target.checked)}>
              导入自动化 Routines（默认暂停）
            </Checkbox>
            <Checkbox checked={importMemories} onChange={(e) => setImportMemories(e.target.checked)}>
              导入蓝图附带的偏好记忆
            </Checkbox>
          </Space>
        </Form.Item>
        <Form.Item label="蓝图 JSON" required>
          <Input.TextArea
            rows={10}
            placeholder='粘贴 "kind": "wise-bot-blueprint" JSON 内容…'
            value={jsonText}
            onChange={(e) => setJsonText(e.target.value)}
            style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 11 }}
          />
        </Form.Item>
      </Form>
    </Modal>
  );
}
