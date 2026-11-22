import { UploadOutlined } from "@ant-design/icons";
import { Alert, Button, Input, Modal, Space, Tag, Typography } from "antd";
import { useMemo, useRef, useState } from "react";
import { parseWorkflowDslJson, type WorkflowDslImportResult } from "../../services/workflowDsl";

interface WorkflowDslImportModalProps {
  open: boolean;
  onCancel: () => void;
  onImport: (result: WorkflowDslImportResult) => void;
}

export function WorkflowDslImportModal({ open, onCancel, onImport }: WorkflowDslImportModalProps) {
  const [rawJson, setRawJson] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const parsed = useMemo(() => {
    if (!rawJson.trim()) return null;
    return parseWorkflowDslJson(rawJson);
  }, [rawJson]);

  function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setRawJson(reader.result);
      }
    };
    reader.readAsText(file);
    event.target.value = "";
  }

  function handleConfirm() {
    if (!parsed || !parsed.ok) return;
    onImport(parsed);
    setRawJson("");
  }

  return (
    <Modal
      title="导入工作流 JSON (DSL)"
      open={open}
      onCancel={() => {
        setRawJson("");
        onCancel();
      }}
      onOk={handleConfirm}
      okText="确认导入"
      cancelText="取消"
      okButtonProps={{ disabled: !parsed?.ok }}
      width={620}
      zIndex={1200}
      destroyOnHidden
    >
      <Space orientation="vertical" size={10} style={{ width: "100%" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            支持 Wise 导出的标准工作流 DSL JSON 或原始 nodes/edges 画布 JSON。
          </Typography.Text>
          <>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              style={{ display: "none" }}
              onChange={handleFileChange}
            />
            <Button size="small" icon={<UploadOutlined />} onClick={() => fileInputRef.current?.click()}>
              选择 JSON 文件
            </Button>
          </>
        </div>

        <Input.TextArea
          rows={11}
          value={rawJson}
          onChange={(e) => setRawJson(e.target.value)}
          placeholder='粘贴工作流 JSON 内容，例如：{"schemaVersion": 1, "workflow": { "name": "...", "graph": { "nodes": [...], "edges": [...] } }}'
          style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12 }}
        />

        {parsed && !parsed.ok ? (
          <Alert type="error" showIcon message={parsed.error} />
        ) : null}

        {parsed && parsed.ok ? (
          <Alert
            type="success"
            showIcon
            message={
              <Space size={6} wrap>
                <span>解析成功：<strong>{parsed.name}</strong></span>
                <Tag color="blue">{parsed.graph.nodes.length} 个节点</Tag>
                <Tag color="purple">{parsed.graph.edges.length} 条连线</Tag>
              </Space>
            }
          />
        ) : null}
      </Space>
    </Modal>
  );
}
