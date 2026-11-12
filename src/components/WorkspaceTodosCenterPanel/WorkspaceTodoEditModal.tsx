import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { Input, Modal, Select, Spin, Typography } from "antd";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { readComposerImageAsDataUrl } from "../../services/readComposerImage";
import {
  countMarkdownImages,
  materializeRequirementBodyImages,
} from "../../services/workspaceRequirementDispatch";
import {
  WORKSPACE_TODO_QUADRANTS,
  resolveWorkspaceTodoQuadrant,
  type WorkspaceTodoItem,
  type WorkspaceTodoQuadrant,
} from "../../types/workspaceTodos";
import { ErrorBoundary } from "../ErrorBoundary";
import "./index.css";

const TiptapEditor = lazyWithRetry(() =>
  import("../TiptapEditor").then((module) => ({ default: module.TiptapEditor })),
);

export interface WorkspaceTodoEditInput {
  title: string;
  /** 已落盘图片的富文本 Markdown 正文。 */
  notes: string;
  quadrant: WorkspaceTodoQuadrant;
  dueAt: number | null;
}

export interface WorkspaceTodoEditModalProps {
  open: boolean;
  mode: "create" | "edit";
  initialItem: WorkspaceTodoItem | null;
  defaultQuadrant: WorkspaceTodoQuadrant;
  onClose: () => void;
  onSubmit: (input: WorkspaceTodoEditInput) => Promise<void>;
}

/** 把已落盘的 `@绝对路径` 图片读回 data URL，供编辑器展示。 */
async function hydrateMarkdownImagesForEditor(markdown: string): Promise<string> {
  let next = markdown;
  const paths = [...markdown.matchAll(/!\[[^\]]*\]\((\/[^)\s]+)\)/g)].map((m) => m[1]!.trim());
  for (const path of paths) {
    if (!path.startsWith("/")) continue;
    const dataUrl = await readComposerImageAsDataUrl(path);
    if (!dataUrl) continue;
    next = next.split(`](${path})`).join(`](${dataUrl})`);
  }
  for (const match of [...next.matchAll(/<img\b[^>]*?\bsrc="(\/[^"]+)"[^>]*>/gi)]) {
    const full = match[0]!;
    const path = match[1]!.trim();
    if (!path.startsWith("/")) continue;
    const dataUrl = await readComposerImageAsDataUrl(path);
    if (!dataUrl) continue;
    next = next.replace(full, full.replace(`src="${path}"`, `src="${dataUrl}"`));
  }
  return next;
}

function dueAtToLocalInput(dueAt: number | null): string {
  if (dueAt == null) return "";
  const date = new Date(dueAt);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function localInputToDueAt(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const ms = new Date(trimmed).getTime();
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

const QUADRANT_OPTIONS = WORKSPACE_TODO_QUADRANTS.map((meta) => ({
  value: meta.key,
  label: `${meta.label} · ${meta.action}`,
}));

/**
 * 待办「新增 / 编辑」弹窗：标题 + 四象限归属 + 截止时间 + 富文本图文正文。
 * 正文复用 TiptapEditor，保存时把 data URL 图片落盘到 `~/.wise/composer-images/`。
 */
export function WorkspaceTodoEditModal({
  open,
  mode,
  initialItem,
  defaultQuadrant,
  onClose,
  onSubmit,
}: WorkspaceTodoEditModalProps) {
  const [title, setTitle] = useState("");
  const [quadrant, setQuadrant] = useState<WorkspaceTodoQuadrant>(defaultQuadrant);
  const [dueLocal, setDueLocal] = useState("");
  const [draftBody, setDraftBody] = useState("");
  const [saving, setSaving] = useState(false);
  const [loadingItem, setLoadingItem] = useState(false);
  const [editorKey, setEditorKey] = useState(0);
  const draftBodyRef = useRef("");
  const loadGenRef = useRef(0);

  useEffect(() => {
    if (!open) return;
    const gen = ++loadGenRef.current;
    setSaving(false);
    setEditorKey((key) => key + 1);
    if (mode === "edit" && initialItem) {
      setTitle(initialItem.title);
      setQuadrant(resolveWorkspaceTodoQuadrant(initialItem));
      setDueLocal(dueAtToLocalInput(initialItem.dueAt));
      const body = initialItem.notes || "";
      setDraftBody(body);
      draftBodyRef.current = body;
      setLoadingItem(true);
      void hydrateMarkdownImagesForEditor(body)
        .then((hydrated) => {
          if (loadGenRef.current !== gen) return;
          if (draftBodyRef.current !== body) return;
          setDraftBody(hydrated);
          draftBodyRef.current = hydrated;
        })
        .finally(() => {
          if (loadGenRef.current === gen) setLoadingItem(false);
        });
    } else {
      setTitle("");
      setQuadrant(defaultQuadrant);
      setDueLocal("");
      setDraftBody("");
      draftBodyRef.current = "";
      setLoadingItem(false);
    }
  }, [open, mode, initialItem, defaultQuadrant]);

  const handleClose = useCallback(() => {
    if (saving) return;
    onClose();
  }, [saving, onClose]);

  const handleSave = useCallback(async () => {
    const rawBody = draftBodyRef.current.trim();
    const trimmedTitle = title.trim();
    if (!trimmedTitle && !rawBody) {
      return;
    }
    setSaving(true);
    try {
      const materialized = rawBody
        ? await materializeRequirementBodyImages(rawBody)
        : { bodyMarkdown: "", imagePaths: [] };
      const finalTitle = trimmedTitle || "无标题";
      await onSubmit({
        title: finalTitle,
        notes: materialized.bodyMarkdown,
        quadrant,
        dueAt: localInputToDueAt(dueLocal),
      });
      onClose();
    } catch (err) {
      console.error("[WorkspaceTodos] modal save failed", err);
    } finally {
      setSaving(false);
    }
  }, [title, quadrant, dueLocal, onSubmit, onClose]);

  const draftImageCount = countMarkdownImages(draftBody);
  const canSave = title.trim().length > 0 || draftBody.trim().length > 0;
  const quadrantHint = useMemo(
    () => WORKSPACE_TODO_QUADRANTS.find((meta) => meta.key === quadrant)?.hint ?? "",
    [quadrant],
  );

  return (
    <Modal
      title={mode === "edit" ? "编辑待办" : "新增待办"}
      open={open}
      onOk={() => void handleSave()}
      onCancel={handleClose}
      okText="保存"
      cancelText="取消"
      confirmLoading={saving}
      okButtonProps={{ disabled: !canSave || loadingItem }}
      destroyOnHidden
      width={720}
      centered
      zIndex={10000}
      getContainer={() => document.body}
      mask={{ closable: false }}
      keyboard
      className="app-workspace-todos-edit-modal"
      rootClassName="app-workspace-todos-edit-modal-root"
    >
      <div className="app-workspace-todos-edit-modal__field">
        <Typography.Text className="app-workspace-todos-edit-modal__label">标题</Typography.Text>
        <Input
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="待办标题（留空则以正文首行命名）"
          maxLength={200}
          disabled={saving}
          aria-label="待办标题"
          autoFocus={mode === "create"}
        />
      </div>
      <div className="app-workspace-todos-edit-modal__row">
        <div className="app-workspace-todos-edit-modal__field app-workspace-todos-edit-modal__field--grow">
          <Typography.Text className="app-workspace-todos-edit-modal__label">四象限</Typography.Text>
          <Select
            value={quadrant}
            options={QUADRANT_OPTIONS}
            onChange={(value: WorkspaceTodoQuadrant) => setQuadrant(value)}
            disabled={saving}
            style={{ width: "100%" }}
            aria-label="四象限归属"
          />
        </div>
        <div className="app-workspace-todos-edit-modal__field">
          <Typography.Text className="app-workspace-todos-edit-modal__label">截止时间</Typography.Text>
          <input
            type="datetime-local"
            className="app-workspace-todos-edit-modal__due-input"
            value={dueLocal}
            onChange={(event) => setDueLocal(event.target.value)}
            disabled={saving}
            aria-label="截止时间"
          />
        </div>
      </div>
      {quadrantHint ? (
        <Typography.Paragraph type="secondary" className="app-workspace-todos-edit-modal__hint">
          {quadrantHint}
        </Typography.Paragraph>
      ) : null}
      <Typography.Paragraph type="secondary" className="app-workspace-todos-edit-modal__hint">
        正文支持文字与图片（可粘贴/拖入），选中图片后拖动右下角控制点可缩放。
        保存后图片落到本地 `~/.wise/composer-images/`。
        {draftImageCount > 0 ? ` 当前草稿含 ${draftImageCount} 张图。` : null}
      </Typography.Paragraph>
      <ErrorBoundary type="local" fallbackTitle="待办编辑器加载失败">
        <Suspense
          fallback={
            <div className="app-file-editor-loading">
              <Spin size="small" />
            </div>
          }
        >
          {open && !loadingItem ? (
            <div className="app-workspace-todos-edit-modal__editor-wrap">
              <TiptapEditor
                key={editorKey}
                text={draftBody}
                onChange={(md) => {
                  draftBodyRef.current = md;
                  setDraftBody(md);
                }}
                floatingToolbar
                placeholder="补充待办的图文详情…"
              />
            </div>
          ) : (
            <div className="app-file-editor-loading">
              <Spin size="small" />
            </div>
          )}
        </Suspense>
      </ErrorBoundary>
    </Modal>
  );
}