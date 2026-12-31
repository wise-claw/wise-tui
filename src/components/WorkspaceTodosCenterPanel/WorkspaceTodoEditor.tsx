import {
  ClockCircleOutlined,
  CloseOutlined,
  FullscreenExitOutlined,
  FullscreenOutlined,
  InfoCircleOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
} from "@ant-design/icons";
import { App, Button, Popover, Spin, Tooltip } from "antd";
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import { readComposerImageAsDataUrl } from "../../services/readComposerImage";
import {
  countMarkdownImages,
  materializeRequirementBodyImages,
} from "../../services/workspaceRequirementDispatch";
import {
  WORKSPACE_TODO_QUADRANTS,
  formatWorkspaceTodoDueLabel,
  resolveWorkspaceTodoQuadrant,
  type WorkspaceTodoItem,
  type WorkspaceTodoQuadrant,
} from "../../types/workspaceTodos";
import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { ErrorBoundary } from "../ErrorBoundary";
import {
  buildDueDatePresets,
  countEditorCharacters,
  deriveFallbackTitleFromMarkdown,
  dueAtToLocalInput,
  localInputToDueAt,
  type WorkspaceTodoEditorDraftSnapshot,
} from "./editorUtils";
import "./index.css";

const TiptapEditor = lazyWithRetry(() =>
  import("../TiptapEditor").then((module) => ({ default: module.TiptapEditor })),
);

export type { WorkspaceTodoEditorDraftSnapshot } from "./editorUtils";

export interface WorkspaceTodoEditInput {
  title: string;
  /** 已落盘图片的富文本 Markdown 正文。 */
  notes: string;
  quadrant: WorkspaceTodoQuadrant;
  dueAt: number | null;
}

export interface WorkspaceTodoEditorProps {
  mode: "create" | "edit";
  initialItem: WorkspaceTodoItem | null;
  defaultQuadrant: WorkspaceTodoQuadrant;
  onCancel: () => void;
  onSubmit: (input: WorkspaceTodoEditInput) => Promise<void>;
  hasSidebar?: boolean;
  sidebarVisible?: boolean;
  onToggleSidebar?: () => void;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  draftSnapshotRef?: MutableRefObject<WorkspaceTodoEditorDraftSnapshot | null>;
  onDirtyChange?: (dirty: boolean) => void;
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

function hasOpenOverlay(): boolean {
  if (typeof document === "undefined") return false;
  const modalWraps = document.querySelectorAll(".ant-modal-wrap");
  for (const el of modalWraps) {
    if (el instanceof HTMLElement && el.style.display !== "none") {
      return true;
    }
  }
  return document.querySelector(".ant-popover:not(.ant-popover-hidden)") != null;
}

/**
 * 待办「新增 / 编辑」文档式内联面板：
 * 紧凑顶栏 + 大号无边框标题 + 四象限胶囊 & 截止时间快捷预设 + 全宽固定工具栏富文本画布。
 * 保存时把 data URL 图片落盘到 `~/.wise/composer-images/`。
 */
export function WorkspaceTodoEditor({
  mode,
  initialItem,
  defaultQuadrant,
  onCancel,
  onSubmit,
  hasSidebar = false,
  sidebarVisible = false,
  onToggleSidebar,
  fullscreen = false,
  onToggleFullscreen,
  draftSnapshotRef,
  onDirtyChange,
}: WorkspaceTodoEditorProps) {
  const { modal } = App.useApp();

  const defaultTitle = mode === "edit" && initialItem ? initialItem.title : "";
  const defaultQuad: WorkspaceTodoQuadrant =
    mode === "edit" && initialItem
      ? resolveWorkspaceTodoQuadrant(initialItem)
      : defaultQuadrant;
  const defaultDueLocal =
    mode === "edit" && initialItem ? dueAtToLocalInput(initialItem.dueAt) : "";
  const defaultBody = mode === "edit" && initialItem ? initialItem.notes || "" : "";

  const initialSnapshot = draftSnapshotRef?.current ?? null;
  const needsHydration =
    initialSnapshot != null ? !initialSnapshot.hydrated : mode === "edit" && !!defaultBody;

  const [title, setTitle] = useState(() => initialSnapshot?.title ?? defaultTitle);
  const [quadrant, setQuadrant] = useState<WorkspaceTodoQuadrant>(
    () => initialSnapshot?.quadrant ?? defaultQuad,
  );
  const [dueLocal, setDueLocal] = useState(() => initialSnapshot?.dueLocal ?? defaultDueLocal);
  const [draftBody, setDraftBody] = useState(() => initialSnapshot?.body ?? defaultBody);

  const [baselineTitle] = useState(() => initialSnapshot?.baselineTitle ?? defaultTitle);
  const [baselineQuadrant] = useState<WorkspaceTodoQuadrant>(
    () => initialSnapshot?.baselineQuadrant ?? defaultQuad,
  );
  const [baselineDueLocal] = useState(() => initialSnapshot?.baselineDueLocal ?? defaultDueLocal);
  const [baselineBody, setBaselineBody] = useState(
    () => initialSnapshot?.baselineBody ?? defaultBody,
  );

  const [saving, setSaving] = useState(false);
  const [loadingItem, setLoadingItem] = useState(needsHydration);
  const [duePopoverOpen, setDuePopoverOpen] = useState(false);

  const draftBodyRef = useRef(initialSnapshot?.body ?? defaultBody);
  const hydratedRef = useRef(!needsHydration);
  const loadGenRef = useRef(0);
  const editorWrapRef = useRef<HTMLDivElement | null>(null);
  const duePopoverOpenRef = useRef(false);
  duePopoverOpenRef.current = duePopoverOpen;

  useEffect(() => {
    if (hydratedRef.current) return;
    if (mode !== "edit" || !initialItem) {
      hydratedRef.current = true;
      setLoadingItem(false);
      return;
    }
    const body = initialItem.notes || "";
    if (!body) {
      hydratedRef.current = true;
      setLoadingItem(false);
      return;
    }
    const gen = ++loadGenRef.current;
    setLoadingItem(true);
    void hydrateMarkdownImagesForEditor(body)
      .then((hydrated) => {
        if (loadGenRef.current !== gen) return;
        if (draftBodyRef.current !== body) return;
        draftBodyRef.current = hydrated;
        setDraftBody(hydrated);
        setBaselineBody(hydrated);
      })
      .finally(() => {
        if (loadGenRef.current === gen) {
          hydratedRef.current = true;
          setLoadingItem(false);
        }
      });
  }, [mode, initialItem]);

  useEffect(() => {
    if (!draftSnapshotRef) return;
    draftSnapshotRef.current = {
      title,
      quadrant,
      dueLocal,
      body: draftBody,
      hydrated: !loadingItem,
      baselineTitle,
      baselineQuadrant,
      baselineDueLocal,
      baselineBody,
    };
  }, [
    draftSnapshotRef,
    title,
    quadrant,
    dueLocal,
    draftBody,
    loadingItem,
    baselineTitle,
    baselineQuadrant,
    baselineDueLocal,
    baselineBody,
  ]);

  const isDirty =
    title !== baselineTitle ||
    quadrant !== baselineQuadrant ||
    dueLocal !== baselineDueLocal ||
    draftBody !== baselineBody;

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  const canSave = title.trim().length > 0 || draftBody.trim().length > 0;

  const handleSave = useCallback(async () => {
    if (saving || loadingItem) return;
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
      const finalTitle = trimmedTitle || deriveFallbackTitleFromMarkdown(rawBody);
      await onSubmit({
        title: finalTitle,
        notes: materialized.bodyMarkdown,
        quadrant,
        dueAt: localInputToDueAt(dueLocal),
      });
    } catch (err) {
      console.error("[WorkspaceTodos] save failed", err);
    } finally {
      setSaving(false);
    }
  }, [saving, loadingItem, title, quadrant, dueLocal, onSubmit]);

  const handleRequestCancel = useCallback(() => {
    if (saving) return;
    if (!isDirty) {
      onCancel();
      return;
    }
    modal.confirm({
      title: "放弃未保存的修改？",
      content: "当前改动尚未保存，放弃后将丢失。",
      okText: "放弃修改",
      okType: "danger",
      cancelText: "继续编辑",
      onOk: () => onCancel(),
    });
  }, [saving, isDirty, modal, onCancel]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      const mod = event.metaKey || event.ctrlKey;
      const lowerKey = event.key.toLowerCase();
      if (mod && !event.shiftKey && !event.altKey && (lowerKey === "s" || event.key === "Enter")) {
        const target = event.target;
        if (target instanceof Element && target.closest(".ant-modal-root")) return;
        event.preventDefault();
        event.stopPropagation();
        void handleSave();
        return;
      }
      if (event.key === "Escape") {
        if (duePopoverOpenRef.current) {
          event.preventDefault();
          event.stopPropagation();
          setDuePopoverOpen(false);
          return;
        }
        if (!event.defaultPrevented && !hasOpenOverlay()) {
          event.preventDefault();
          handleRequestCancel();
        }
      }
    }
    window.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", handleKeyDown, { capture: true });
  }, [handleSave, handleRequestCancel]);

  const handleTitleKeyDown = useCallback((event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    if (event.metaKey || event.ctrlKey) return;
    event.preventDefault();
    const editorEl = editorWrapRef.current?.querySelector<HTMLElement>(".tiptap");
    editorEl?.focus();
  }, []);

  const draftImageCount = useMemo(() => countMarkdownImages(draftBody), [draftBody]);
  const charCount = useMemo(() => countEditorCharacters(draftBody), [draftBody]);
  const dueMs = useMemo(() => localInputToDueAt(dueLocal), [dueLocal]);
  const dueOverdue = dueMs != null && dueMs < Date.now();
  const duePresets = useMemo(
    () => (duePopoverOpen ? buildDueDatePresets() : []),
    [duePopoverOpen],
  );

  const isMacShortcut =
    typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform);
  const saveShortcutLabel = isMacShortcut ? "⌘S / ⌘Enter" : "Ctrl+S / Ctrl+Enter";

  const duePopoverContent = (
    <div className="app-workspace-todos-editor__due-popover">
      <div className="app-workspace-todos-editor__due-presets">
        {duePresets.map((preset) => (
          <button
            key={preset.value}
            type="button"
            className={[
              "app-workspace-todos-editor__due-preset-btn",
              dueLocal === preset.value ? "app-workspace-todos-editor__due-preset-btn--active" : "",
            ]
              .filter(Boolean)
              .join(" ")}
            onClick={() => {
              setDueLocal(preset.value);
              setDuePopoverOpen(false);
            }}
          >
            {preset.label}
          </button>
        ))}
      </div>
      <div className="app-workspace-todos-editor__due-custom">
        <span className="app-workspace-todos-editor__due-custom-label">自定义时间</span>
        <input
          type="datetime-local"
          className="app-workspace-todos-editor__due-input"
          value={dueLocal}
          onChange={(event) => setDueLocal(event.target.value)}
          disabled={saving}
          aria-label="截止时间"
        />
      </div>
      {dueLocal ? (
        <div className="app-workspace-todos-editor__due-popover-footer">
          <Button
            type="text"
            size="small"
            danger
            onClick={() => {
              setDueLocal("");
              setDuePopoverOpen(false);
            }}
          >
            清除截止时间
          </Button>
        </div>
      ) : null}
    </div>
  );

  return (
    <div
      className="app-workspace-todos-editor"
      aria-label={mode === "edit" ? "编辑待办" : "新增待办"}
    >
      <div className="app-workspace-todos-editor__topbar">
        <div className="app-workspace-todos-editor__topbar-left">
          {hasSidebar && onToggleSidebar ? (
            <Tooltip title={sidebarVisible ? "收起待办列表" : "显示待办列表"}>
              <Button
                type="text"
                size="small"
                icon={sidebarVisible ? <MenuFoldOutlined /> : <MenuUnfoldOutlined />}
                aria-label={sidebarVisible ? "收起待办列表" : "显示待办列表"}
                aria-pressed={sidebarVisible}
                onClick={onToggleSidebar}
              />
            </Tooltip>
          ) : null}
          <span className="app-workspace-todos-editor__heading">
            {mode === "edit" ? "编辑待办" : "新建待办"}
          </span>
          <span className="app-workspace-todos-editor__stats">
            {isDirty ? (
              <span className="app-workspace-todos-editor__dirty-dot">
                <i aria-hidden />
                未保存
              </span>
            ) : null}
            {charCount > 0 ? <span>{charCount} 字</span> : null}
            {draftImageCount > 0 ? <span>{draftImageCount} 张图</span> : null}
          </span>
        </div>
        <div className="app-workspace-todos-editor__actions">
          <Tooltip title="正文支持粘贴或拖入图片，选中图片拖动右下角控制点可缩放；保存后图片自动落盘至 ~/.wise/composer-images/">
            <Button
              type="text"
              size="small"
              icon={<InfoCircleOutlined />}
              aria-label="编辑器说明"
              className="app-workspace-todos-editor__info-btn"
            />
          </Tooltip>
          {onToggleFullscreen ? (
            <Tooltip title={fullscreen ? "还原大小" : "放大编辑（覆盖底部输入栏）"}>
              <Button
                type="text"
                size="small"
                icon={fullscreen ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
                aria-label={fullscreen ? "还原大小" : "放大编辑"}
                aria-pressed={fullscreen}
                onClick={onToggleFullscreen}
              />
            </Tooltip>
          ) : null}
          <Button size="small" onClick={handleRequestCancel} disabled={saving}>
            取消
          </Button>
          <Tooltip title={`保存（${saveShortcutLabel}）`}>
            <Button
              type="primary"
              size="small"
              loading={saving}
              disabled={!canSave || loadingItem}
              onClick={() => void handleSave()}
            >
              保存
            </Button>
          </Tooltip>
        </div>
      </div>

      <div className="app-workspace-todos-editor__doc-head">
        <div className="app-workspace-todos-editor__doc-head-inner">
          <input
            type="text"
            className="app-workspace-todos-editor__title-input"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={handleTitleKeyDown}
            placeholder="输入待办标题（留空将自动取正文首行）…"
            maxLength={200}
            disabled={saving}
            aria-label="待办标题"
            autoFocus={mode === "create" && initialSnapshot == null}
          />
          <div className="app-workspace-todos-editor__meta-bar">
            <div
              className="app-workspace-todos-editor__quadrant-group"
              role="radiogroup"
              aria-label="四象限归属"
            >
              {WORKSPACE_TODO_QUADRANTS.map((meta) => {
                const active = quadrant === meta.key;
                return (
                  <Tooltip key={meta.key} title={`${meta.label} · ${meta.hint}`}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-quadrant={meta.key}
                      disabled={saving}
                      className={[
                        "app-workspace-todos-editor__quadrant-pill",
                        active ? "app-workspace-todos-editor__quadrant-pill--active" : "",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                      onClick={() => setQuadrant(meta.key)}
                    >
                      <span className="app-workspace-todos-editor__quadrant-dot" aria-hidden />
                      {meta.action}
                    </button>
                  </Tooltip>
                );
              })}
            </div>
            <span className="app-workspace-todos-editor__meta-sep" aria-hidden />
            <div
              className={[
                "app-workspace-todos-editor__due-pill",
                dueMs != null ? "app-workspace-todos-editor__due-pill--set" : "",
                dueOverdue ? "app-workspace-todos-editor__due-pill--overdue" : "",
              ]
                .filter(Boolean)
                .join(" ")}
            >
              <Popover
                open={duePopoverOpen}
                onOpenChange={setDuePopoverOpen}
                trigger="click"
                placement="bottomLeft"
                content={duePopoverContent}
                arrow={false}
              >
                <button
                  type="button"
                  className="app-workspace-todos-editor__due-trigger"
                  disabled={saving}
                  aria-label="设置截止时间"
                >
                  <ClockCircleOutlined />
                  <span>{dueMs != null ? formatWorkspaceTodoDueLabel(dueMs) : "设置截止时间"}</span>
                </button>
              </Popover>
              {dueMs != null ? (
                <button
                  type="button"
                  className="app-workspace-todos-editor__due-clear"
                  disabled={saving}
                  aria-label="清除截止时间"
                  title="清除截止时间"
                  onClick={(event) => {
                    event.stopPropagation();
                    setDueLocal("");
                  }}
                >
                  <CloseOutlined />
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      <ErrorBoundary type="local" fallbackTitle="待办编辑器加载失败">
        <Suspense
          fallback={
            <div className="app-file-editor-loading">
              <Spin size="small" />
            </div>
          }
        >
          {!loadingItem ? (
            <div ref={editorWrapRef} className="app-workspace-todos-editor__editor-wrap">
              <TiptapEditor
                text={draftBody}
                onChange={(md) => {
                  draftBodyRef.current = md;
                  setDraftBody(md);
                }}
                floatingToolbar
                placeholder="开始记录待办详情，支持 Markdown 快捷键、粘贴或拖入图片…"
              />
            </div>
          ) : (
            <div className="app-file-editor-loading">
              <Spin size="small" />
            </div>
          )}
        </Suspense>
      </ErrorBoundary>
    </div>
  );
}
