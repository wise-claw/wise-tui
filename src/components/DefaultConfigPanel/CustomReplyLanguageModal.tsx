import { Button, Input, Modal, message } from "antd";
import { useEffect, useState } from "react";
import {
  buildDefaultCustomReplyLanguageInstruction,
  MAX_CUSTOM_REPLY_LANGUAGE_LABEL_LENGTH,
  MAX_CUSTOM_REPLY_LANGUAGE_INSTRUCTION_LENGTH,
  MAX_CUSTOM_REPLY_LANGUAGES,
  type CustomReplyLanguage,
} from "../../constants/customReplyLanguages";
import {
  blankCustomReplyLanguageDraft,
  buildCustomReplyLanguagePayload,
  toCustomReplyLanguageDrafts,
  type CustomReplyLanguageDraft,
} from "./customReplyLanguageDraft";
import "./CustomReplyLanguageModal.css";

/**
 * 自定义回复语言编辑：新增 / 改写 / 移除条目。
 *
 * 只负责收集草稿；收敛规则在 `customReplyLanguageDraft`，持久化与选中态由调用方的
 * hook 处理，因此这里不需要知道 app_settings 的存在。
 */
export function CustomReplyLanguageModal({
  open,
  saving,
  languages,
  onCancel,
  onSubmit,
}: {
  open: boolean;
  saving: boolean;
  languages: readonly CustomReplyLanguage[];
  onCancel: () => void;
  /** `select` 为新增条目的值：新增后立即选中，省一次下拉操作。 */
  onSubmit: (next: CustomReplyLanguage[], select?: string) => void | Promise<void>;
}) {
  const [drafts, setDrafts] = useState<CustomReplyLanguageDraft[]>([]);

  useEffect(() => {
    if (!open) return;
    setDrafts(toCustomReplyLanguageDrafts(languages));
  }, [open, languages]);

  const patch = (key: string, next: Partial<Pick<CustomReplyLanguage, "label" | "instruction">>) => {
    setDrafts((prev) => prev.map((row) => (row.key === key ? { ...row, ...next } : row)));
  };

  const addRow = () => {
    setDrafts((prev) => [...prev, blankCustomReplyLanguageDraft(`draft-${crypto.randomUUID()}`)]);
  };

  const removeRow = (key: string) => {
    setDrafts((prev) => prev.filter((row) => row.key !== key));
  };

  const handleSave = async () => {
    const payload = buildCustomReplyLanguagePayload(drafts, languages);
    if (!payload.ok) {
      message.warning("请先填写语言名称，再保存");
      return;
    }
    await onSubmit(payload.next, payload.select);
  };

  const atLimit = drafts.length >= MAX_CUSTOM_REPLY_LANGUAGES;

  return (
    <Modal
      open={open}
      title="自定义回复语言"
      width={520}
      centered
      destroyOnHidden
      maskClosable={!saving}
      onCancel={onCancel}
      footer={
        <div className="app-custom-reply-language-modal__footer">
          <Button size="small" type="dashed" disabled={saving || atLimit} onClick={addRow}>
            新增语言
          </Button>
          <div className="app-custom-reply-language-modal__footer-actions">
            <Button disabled={saving} onClick={onCancel}>
              取消
            </Button>
            <Button type="primary" loading={saving} onClick={() => void handleSave()}>
              保存
            </Button>
          </div>
        </div>
      }
    >
      <p className="app-custom-reply-language-modal__hint">
        语言要求会拼进会话提示词；写成该语言本身（如 “Always reply in Korean.”）模型遵循度更高。
        留空则用默认措辞。
      </p>
      <div className="app-custom-reply-language-modal__list">
        {drafts.length === 0 ? (
          <p className="app-custom-reply-language-modal__empty">
            还没有自定义语言。点「新增语言」加一个，保存后即可在回复语言下拉里选到。
          </p>
        ) : (
          drafts.map((row) => (
            <div key={row.key} className="app-custom-reply-language-modal__row">
              <div className="app-custom-reply-language-modal__row-head">
                <Input
                  size="small"
                  placeholder="语言名称，如 한국어 / 繁體中文"
                  maxLength={MAX_CUSTOM_REPLY_LANGUAGE_LABEL_LENGTH}
                  disabled={saving}
                  value={row.label}
                  onChange={(event) => patch(row.key, { label: event.target.value })}
                />
                <Button
                  size="small"
                  type="text"
                  danger
                  disabled={saving}
                  onClick={() => removeRow(row.key)}
                >
                  移除
                </Button>
              </div>
              <Input.TextArea
                size="small"
                autoSize={{ minRows: 1, maxRows: 3 }}
                placeholder={
                  row.label.trim()
                    ? `默认：${buildDefaultCustomReplyLanguageInstruction(row.label)}`
                    : "注入给模型的回复要求（留空用默认措辞）"
                }
                maxLength={MAX_CUSTOM_REPLY_LANGUAGE_INSTRUCTION_LENGTH}
                disabled={saving}
                value={row.instruction}
                onChange={(event) => patch(row.key, { instruction: event.target.value })}
              />
            </div>
          ))
        )}
      </div>
    </Modal>
  );
}
