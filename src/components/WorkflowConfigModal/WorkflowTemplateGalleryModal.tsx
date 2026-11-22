import { ArrowRightOutlined, ThunderboltOutlined } from "@ant-design/icons";
import { Button, Modal, Segmented, Space, Tag, Typography } from "antd";
import { useMemo, useState } from "react";
import { WORKFLOW_PRESET_TEMPLATES, type WorkflowPresetTemplate } from "../../services/workflowPresets";

interface WorkflowTemplateGalleryModalProps {
  open: boolean;
  mode?: "create" | "apply";
  onCancel: () => void;
  onSelectPreset: (preset: WorkflowPresetTemplate) => void;
}

type PresetCategoryFilter = "全部" | WorkflowPresetTemplate["category"];

export function WorkflowTemplateGalleryModal({
  open,
  mode = "create",
  onCancel,
  onSelectPreset,
}: WorkflowTemplateGalleryModalProps) {
  const [category, setCategory] = useState<PresetCategoryFilter>("全部");

  const filtered = useMemo(
    () =>
      category === "全部"
        ? WORKFLOW_PRESET_TEMPLATES
        : WORKFLOW_PRESET_TEMPLATES.filter((item) => item.category === category),
    [category],
  );

  return (
    <Modal
      title={mode === "apply" ? "套用预设工作流模板" : "从预设模板新建工作流"}
      open={open}
      onCancel={onCancel}
      footer={null}
      width={780}
      zIndex={1200}
      destroyOnHidden
    >
      <div className="app-workflow-preset-gallery">
        <div className="app-workflow-preset-gallery__bar">
          <Segmented<PresetCategoryFilter>
            size="small"
            value={category}
            onChange={setCategory}
            options={["全部", "研发交付", "质量验收", "智能分析", "自动化集成"]}
          />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {mode === "apply" ? "套用后会替换当前画布内容（支持撤销）" : "选择一个主流编排模板快速起步"}
          </Typography.Text>
        </div>

        <div className="app-workflow-preset-gallery__grid">
          {filtered.map((preset) => (
            <div key={preset.id} className="app-workflow-preset-card">
              <div className="app-workflow-preset-card__head">
                <Space size={6} wrap>
                  <Typography.Text strong className="app-workflow-preset-card__title">
                    {preset.name}
                  </Typography.Text>
                  <Tag color="blue">{preset.category}</Tag>
                </Space>
                <Space size={4} wrap>
                  {preset.badges.map((badge) => (
                    <Tag key={badge} bordered={false}>
                      {badge}
                    </Tag>
                  ))}
                </Space>
              </div>
              <Typography.Paragraph type="secondary" className="app-workflow-preset-card__desc">
                {preset.description}
              </Typography.Paragraph>
              <div className="app-workflow-preset-card__flow">
                {preset.nodePreview.map((step, idx) => (
                  <span key={`${preset.id}-${idx}`} className="app-workflow-preset-card__flow-item">
                    <span className="app-workflow-preset-card__flow-pill">{step}</span>
                    {idx < preset.nodePreview.length - 1 ? (
                      <ArrowRightOutlined className="app-workflow-preset-card__flow-arrow" />
                    ) : null}
                  </span>
                ))}
              </div>
              <div className="app-workflow-preset-card__footer">
                <Button
                  type="primary"
                  size="small"
                  icon={<ThunderboltOutlined />}
                  onClick={() => onSelectPreset(preset)}
                >
                  {mode === "apply" ? "套用到画布" : "使用此模板"}
                </Button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </Modal>
  );
}
