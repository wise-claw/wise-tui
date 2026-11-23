import { ArrowRightOutlined, EditOutlined, SearchOutlined, ThunderboltOutlined } from "@ant-design/icons";
import { Button, Empty, Input, Modal, Segmented, Space, Tag, Typography } from "antd";
import { useMemo, useState } from "react";
import { WORKFLOW_PRESET_TEMPLATES, type WorkflowPresetTemplate } from "../../services/workflowPresets";

interface WorkflowTemplateGalleryModalProps {
  open: boolean;
  mode?: "create" | "apply";
  publishingPresetId?: string | null;
  onCancel: () => void;
  onSelectPreset: (preset: WorkflowPresetTemplate) => void;
  onQuickPublishPreset?: (preset: WorkflowPresetTemplate) => void;
}

type PresetCategoryFilter = "全部" | WorkflowPresetTemplate["category"];

export function WorkflowTemplateGalleryModal({
  open,
  mode = "create",
  publishingPresetId = null,
  onCancel,
  onSelectPreset,
  onQuickPublishPreset,
}: WorkflowTemplateGalleryModalProps) {
  const [category, setCategory] = useState<PresetCategoryFilter>("全部");
  const [keyword, setKeyword] = useState("");

  const filtered = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return WORKFLOW_PRESET_TEMPLATES.filter((item) => {
      const catMatch = category === "全部" || item.category === category;
      if (!catMatch) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.category.toLowerCase().includes(q) ||
        item.badges.some((b) => b.toLowerCase().includes(q)) ||
        item.nodePreview.some((n) => n.toLowerCase().includes(q))
      );
    });
  }, [category, keyword]);

  return (
    <Modal
      title={mode === "apply" ? "套用预设工作流模板" : "从预设模板新建工作流"}
      open={open}
      onCancel={onCancel}
      footer={null}
      width={820}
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
          <Input
            allowClear
            size="small"
            prefix={<SearchOutlined />}
            placeholder="搜索模板名称、场景或节点…"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            style={{ width: 220 }}
          />
        </div>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {mode === "apply"
            ? "套用后会替换当前画布内容（支持 ⌘Z 撤销）"
            : "点击「一键启用」可直接创建并发布即可运行；点击「编排定制」进入画布自由调整"}
        </Typography.Text>

        {filtered.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="未找到匹配的预设模板" />
        ) : (
          <div className="app-workflow-preset-gallery__grid">
            {filtered.map((preset) => {
              const isPublishing = publishingPresetId === preset.id;
              return (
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
                    <Space size={6}>
                      {mode === "create" && onQuickPublishPreset ? (
                        <>
                          <Button
                            size="small"
                            icon={<EditOutlined />}
                            disabled={Boolean(publishingPresetId)}
                            onClick={() => onSelectPreset(preset)}
                          >
                            编排定制
                          </Button>
                          <Button
                            type="primary"
                            size="small"
                            icon={<ThunderboltOutlined />}
                            loading={isPublishing}
                            disabled={Boolean(publishingPresetId) && !isPublishing}
                            onClick={() => onQuickPublishPreset(preset)}
                          >
                            一键启用
                          </Button>
                        </>
                      ) : (
                        <Button
                          type="primary"
                          size="small"
                          icon={<ThunderboltOutlined />}
                          onClick={() => onSelectPreset(preset)}
                        >
                          {mode === "apply" ? "套用到画布" : "使用此模板"}
                        </Button>
                      )}
                    </Space>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
}
