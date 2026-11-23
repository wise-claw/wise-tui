import {
  ArrowDownOutlined,
  ArrowUpOutlined,
  PushpinFilled,
  PushpinOutlined,
} from "@ant-design/icons";
import { Button, Modal, Switch, Tag } from "antd";
import {
  isSessionQuickActionAvailable,
  moveLayoutItem,
  updateLayoutItem,
  type SessionQuickActionId,
  type SessionQuickActionLayoutItem,
  type SessionQuickActionsAvailability,
  type SessionQuickActionsLayoutV1,
} from "../../constants/sessionQuickActionsLayout";
import {
  isAssistantTemplateQuickActionId,
  resolveSessionQuickActionMeta,
  type SessionQuickActionCatalog,
} from "../../utils/sessionQuickAssistantCatalog";

export interface SessionQuickActionsCustomizeModalProps {
  open: boolean;
  onClose: () => void;
  layout: SessionQuickActionsLayoutV1;
  catalog: SessionQuickActionCatalog;
  onLayoutChange: (next: SessionQuickActionsLayoutV1) => void;
  onReset: () => void;
  availability: SessionQuickActionsAvailability;
  onOpenAssistantsHub?: () => void;
}

export function SessionQuickActionsCustomizeModal({
  open,
  onClose,
  layout,
  catalog,
  onLayoutChange,
  onReset,
  availability,
  onOpenAssistantsHub,
}: SessionQuickActionsCustomizeModalProps) {
  const items = layout.items.filter((item) => item.id !== "compact-context");

  const patchItem = (id: SessionQuickActionId, patch: Partial<Pick<SessionQuickActionLayoutItem, "visible" | "zone">>) => {
    onLayoutChange(updateLayoutItem(layout, id, patch, catalog));
  };

  const moveItem = (id: SessionQuickActionId, direction: "up" | "down") => {
    let next = moveLayoutItem(layout, id, direction, catalog);
    // 已迁出的旧条目仍保存在布局中；排序时跳过它。
    const index = next.items.findIndex((item) => item.id === id);
    const crossedIndex = direction === "up" ? index + 1 : index - 1;
    if (next.items[crossedIndex]?.id === "compact-context") {
      next = moveLayoutItem(next, id, direction, catalog);
    }
    onLayoutChange(next);
  };

  return (
    <Modal
      title="管理快捷操作"
      open={open}
      onCancel={onClose}
      onOk={onClose}
      okText="完成"
      cancelButtonProps={{ style: { display: "none" } }}
      width={440}
      destroyOnHidden
      className="app-session-quick-customize-modal"
      footer={
        <div className="app-session-quick-customize-modal__footer">
          {onOpenAssistantsHub ? (
            <Button type="link" onClick={onOpenAssistantsHub}>
              编辑快捷操作
            </Button>
          ) : (
            <span />
          )}
          <div className="app-session-quick-customize-modal__footer-actions">
            <Button type="link" onClick={onReset}>
              恢复默认
            </Button>
            <Button type="primary" onClick={onClose}>
              完成
            </Button>
          </div>
        </div>
      }
    >
      <p className="app-session-quick-customize-modal__hint">
        开关显示 · 固定到主栏 · ↑↓ 排序。列表包含全部快捷操作（内置 / 自定义 / 扩展），调整会自动写入本地数据库。
      </p>
      <ul className="app-session-quick-customize-modal__list">
        {items.map((item, index) => {
          const meta = resolveSessionQuickActionMeta(item.id, catalog);
          const available = isSessionQuickActionAvailable(item.id, availability);
          const isAssistant = isAssistantTemplateQuickActionId(item.id);
          const isPinned = item.zone === "primary";
          return (
            <li key={item.id} className="app-session-quick-customize-modal__row">
              <span className="app-session-quick-customize-modal__label" title={meta.label}>
                {meta.label}
                {isAssistant && item.id.startsWith("custom:") ? (
                  <Tag className="app-session-quick-customize-modal__tag" variant="filled">
                    自定义
                  </Tag>
                ) : null}
                {isAssistant && item.id.startsWith("ext-") ? (
                  <Tag className="app-session-quick-customize-modal__tag" variant="filled">
                    扩展
                  </Tag>
                ) : null}
                {!available ? (
                  <Tag className="app-session-quick-customize-modal__tag" variant="filled">
                    不可用
                  </Tag>
                ) : null}
              </span>
              <Switch
                size="small"
                className="app-session-quick-customize-modal__visible"
                checked={item.visible}
                aria-label={`${meta.label} 显示`}
                onChange={(checked) => patchItem(item.id, { visible: checked })}
              />
              <Button
                title={isPinned ? "已固定在会话主栏（点击收入「快捷」菜单）" : "固定到会话主栏（一键触发）"}
                type="text"
                size="small"
                disabled={!item.visible}
                className={`app-session-quick-customize-modal__pin${
                  isPinned ? " app-session-quick-customize-modal__pin--active" : ""
                }`}
                icon={isPinned ? <PushpinFilled /> : <PushpinOutlined />}
                aria-label={isPinned ? `${meta.label} 取消固定` : `${meta.label} 固定到主栏`}
                aria-pressed={isPinned}
                onClick={() =>
                  patchItem(item.id, { zone: isPinned ? "overflow" : "primary" })
                }
              />
              <div className="app-session-quick-customize-modal__sort">
                <Button
                  title={`${meta.label} 上移`}
                  type="text"
                  size="small"
                  icon={<ArrowUpOutlined />}
                  disabled={index === 0}
                  aria-label={`${meta.label} 上移`}
                  onClick={() => moveItem(item.id, "up")}
                />
                <Button
                  title={`${meta.label} 下移`}
                  type="text"
                  size="small"
                  icon={<ArrowDownOutlined />}
                  disabled={index === items.length - 1}
                  aria-label={`${meta.label} 下移`}
                  onClick={() => moveItem(item.id, "down")}
                />
              </div>
            </li>
          );
        })}
      </ul>
    </Modal>
  );
}
