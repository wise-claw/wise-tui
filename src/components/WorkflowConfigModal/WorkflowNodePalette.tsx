import { AppstoreAddOutlined, MenuFoldOutlined, MenuUnfoldOutlined, SearchOutlined } from "@ant-design/icons";
import { Button, Input, Tooltip, Typography } from "antd";
import { useMemo, useState } from "react";
import { WORKFLOW_MATERIAL_CATEGORIES } from "../workflowGraph/workflowMaterialsCatalog";
import { MATERIALS, type MaterialItem } from "../workflowGraph/workflowX6CanvasShared";

interface WorkflowNodePaletteProps {
  collapsed: boolean;
  onToggleCollapse: () => void;
  onDragStartMaterial: (materialKey: string) => void;
  onDragEndMaterial: () => void;
  onClickMaterial: (material: MaterialItem) => void;
  onOpenTemplateGallery?: () => void;
}

export function WorkflowNodePalette({
  collapsed,
  onToggleCollapse,
  onDragStartMaterial,
  onDragEndMaterial,
  onClickMaterial,
  onOpenTemplateGallery,
}: WorkflowNodePaletteProps) {
  const [keyword, setKeyword] = useState("");

  const filteredCategories = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return WORKFLOW_MATERIAL_CATEGORIES.map((category) => {
      const items = category.materialKeys
        .map((key) => MATERIALS[key])
        .filter((item): item is MaterialItem => {
          if (!item) return false;
          if (!q) return true;
          return (
            item.title.toLowerCase().includes(q) ||
            item.desc.toLowerCase().includes(q) ||
            item.key.toLowerCase().includes(q) ||
            item.iconText.toLowerCase().includes(q)
          );
        });
      return { ...category, items };
    }).filter((cat) => cat.items.length > 0);
  }, [keyword]);

  if (collapsed) {
    return (
      <div className="app-workflow-x6__materials app-workflow-x6__materials--collapsed">
        <Tooltip title="展开节点库" placement="right">
          <Button
            type="text"
            size="small"
            icon={<MenuUnfoldOutlined />}
            onClick={onToggleCollapse}
            aria-label="展开节点库"
          />
        </Tooltip>
        <div className="app-workflow-x6__materials-rail">
          {WORKFLOW_MATERIAL_CATEGORIES.flatMap((cat) => cat.materialKeys).map((key) => {
            const item = MATERIALS[key];
            if (!item) return null;
            return (
              <Tooltip key={item.key} title={`${item.title}：${item.desc}`} placement="right">
                <button
                  type="button"
                  draggable
                  className="app-workflow-x6__material-rail-btn"
                  onDragStart={(event) => {
                    onDragStartMaterial(item.key);
                    event.dataTransfer.setData("application/x-wise-material", item.key);
                    event.dataTransfer.effectAllowed = "copy";
                  }}
                  onDragEnd={onDragEndMaterial}
                  onClick={() => onClickMaterial(item)}
                >
                  <span className={`app-workflow-x6__material-icon app-workflow-x6__material-icon--${item.theme}`}>
                    {item.iconText}
                  </span>
                </button>
              </Tooltip>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="app-workflow-x6__materials">
      <div className="app-workflow-x6__materials-header">
        <Typography.Text strong className="app-workflow-x6__materials-title">
          节点库
        </Typography.Text>
        <Tooltip title="收起节点库">
          <Button
            type="text"
            size="small"
            icon={<MenuFoldOutlined />}
            onClick={onToggleCollapse}
            aria-label="收起节点库"
          />
        </Tooltip>
      </div>
      <Input
        allowClear
        size="small"
        prefix={<SearchOutlined />}
        placeholder="搜索节点…"
        value={keyword}
        onChange={(e) => setKeyword(e.target.value)}
        className="app-workflow-x6__materials-search"
      />
      <div className="app-workflow-x6__materials-scroll">
        {filteredCategories.length === 0 ? (
          <Typography.Text type="secondary" className="app-workflow-x6__materials-empty">
            未找到匹配节点
          </Typography.Text>
        ) : (
          filteredCategories.map((category) => (
            <div key={category.key} className="app-workflow-x6__material-category">
              <Typography.Text type="secondary" className="app-workflow-x6__material-category-title">
                {category.title}
              </Typography.Text>
              <div className="app-workflow-x6__materials-list">
                {category.items.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    draggable
                    className="app-workflow-x6__material-item"
                    onDragStart={(event) => {
                      onDragStartMaterial(item.key);
                      event.dataTransfer.setData("application/x-wise-material", item.key);
                      event.dataTransfer.effectAllowed = "copy";
                    }}
                    onDragEnd={onDragEndMaterial}
                    onClick={() => onClickMaterial(item)}
                  >
                    <span className={`app-workflow-x6__material-icon app-workflow-x6__material-icon--${item.theme}`}>
                      {item.iconText}
                    </span>
                    <span className="app-workflow-x6__material-body">
                      <span className="app-workflow-x6__material-title">{item.title}</span>
                      <span className="app-workflow-x6__material-desc">{item.desc}</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ))
        )}
      </div>
      {onOpenTemplateGallery ? (
        <div className="app-workflow-x6__materials-footer">
          <Button
            size="small"
            block
            icon={<AppstoreAddOutlined />}
            onClick={onOpenTemplateGallery}
          >
            从预设模板套用
          </Button>
        </div>
      ) : null}
    </div>
  );
}
