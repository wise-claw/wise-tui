import { CopyOutlined, FileTextOutlined, UploadOutlined } from "@ant-design/icons";
import { Alert, Button, Input, Modal, Space, Tag, Typography, message } from "antd";
import { useMemo, useRef, useState } from "react";
import { parseWorkflowDslJson, type WorkflowDslImportResult } from "../../services/workflowDsl";

interface WorkflowDslImportModalProps {
  open: boolean;
  onCancel: () => void;
  onImport: (result: WorkflowDslImportResult) => void;
}

const SAMPLE_WORKFLOW_DSL = JSON.stringify(
  {
    schemaVersion: 1,
    workflow: {
      name: "示例研发交付流",
      isDefault: false,
      graph: {
        nodes: [
          { id: "start-demo", type: "start", position: { x: 80, y: 160 }, data: { label: "开始" } },
          {
            id: "task-demo",
            type: "task",
            position: { x: 300, y: 140 },
            data: { label: "分析与实现", stageTask: "围绕任务要求完成方案设计与代码实现。" },
          },
          { id: "end-demo", type: "end", position: { x: 580, y: 160 }, data: { label: "结束" } },
        ],
        edges: [
          { id: "edge-1", source: "start-demo", target: "task-demo", sourceHandle: "right", targetHandle: "left" },
          { id: "edge-2", source: "task-demo", target: "end-demo", sourceHandle: "right", targetHandle: "left" },
        ],
      },
    },
  },
  null,
  2,
);

export function WorkflowDslImportModal({ open, onCancel, onImport }: WorkflowDslImportModalProps) {
  const [rawJson, setRawJson] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const parsed = useMemo(() => {
    if (!rawJson.trim()) return null;
    return parseWorkflowDslJson(rawJson);
  }, [rawJson]);

  function loadJsonFile(file: File | undefined) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setRawJson(reader.result);
      }
    };
    reader.readAsText(file);
  }

  function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    loadJsonFile(event.target.files?.[0]);
    event.target.value = "";
  }

  async function handlePasteClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        message.warning("剪贴板内容为空");
        return;
      }
      setRawJson(text);
      message.success("已从剪贴板粘贴内容");
    } catch {
      message.warning("无法读取剪贴板，请直接在下方文本框按 ⌘V 粘贴");
    }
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
        setDragOver(false);
        onCancel();
      }}
      onOk={handleConfirm}
      okText="确认导入"
      cancelText="取消"
      okButtonProps={{ disabled: !parsed?.ok }}
      width={640}
      zIndex={1200}
      destroyOnHidden
    >
      <Space orientation="vertical" size={10} style={{ width: "100%" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            支持拖入 .json 文件、粘贴剪贴板或编辑 Wise 标准 DSL / 原始 nodes+edges 画布 JSON。
          </Typography.Text>
          <Space size={6} wrap>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              style={{ display: "none" }}
              onChange={handleFileChange}
            />
            <Button size="small" icon={<CopyOutlined />} onClick={() => void handlePasteClipboard()}>
              粘贴剪贴板
            </Button>
            <Button size="small" icon={<FileTextOutlined />} onClick={() => setRawJson(SAMPLE_WORKFLOW_DSL)}>
              载入示例
            </Button>
            <Button size="small" icon={<UploadOutlined />} onClick={() => fileInputRef.current?.click()}>
              选择文件
            </Button>
          </Space>
        </div>

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            loadJsonFile(e.dataTransfer.files?.[0]);
          }}
          style={{
            borderRadius: 8,
            border: dragOver ? "1px dashed var(--ant-color-primary)" : "1px solid transparent",
            transition: "border-color 0.15s ease",
          }}
        >
          <Input.TextArea
            rows={11}
            value={rawJson}
            onChange={(e) => setRawJson(e.target.value)}
            placeholder='拖拽 JSON 文件到此处，或粘贴工作流 JSON 内容，例如：{"schemaVersion": 1, "workflow": { "name": "...", "graph": { "nodes": [...], "edges": [...] } }}'
            style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12 }}
          />
        </div>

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
