import {
  CheckCircleFilled,
  CheckCircleOutlined,
  ClockCircleOutlined,
  CloseOutlined,
  DeleteOutlined,
  EditOutlined,
  FullscreenExitOutlined,
  FullscreenOutlined,
  PictureOutlined,
  PlusOutlined,
} from "@ant-design/icons";
import { App, Button, Checkbox, Empty, Spin, Tag, Tooltip } from "antd";
import { convertFileSrc } from "@tauri-apps/api/core";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { defaultUrlTransform, type UrlTransform } from "react-markdown";
import rehypeRaw from "rehype-raw";
import { useWorkspaceTodos } from "../../hooks/useWorkspaceTodos";
import {
  closeWorkspaceTodosPanel,
  consumeWorkspaceTodoCreateRequest,
  useWorkspaceTodoCreateRequestEpoch,
} from "../../stores/workspaceTodosPanelStore";
import {
  createWorkspaceTodoItem,
  formatWorkspaceTodoDueLabel,
  isWorkspaceTodoOverdue,
  resolveWorkspaceTodoQuadrant,
  sortWorkspaceTodoItems,
  workspaceTodoQuadrantFlags,
  workspaceTodoQuadrantMeta,
  type WorkspaceTodoItem,
} from "../../types/workspaceTodos";
import { countMarkdownImages } from "../../utils/markdownImages";
import { shouldYieldCloseShortcutToFloatingSession } from "../../utils/floatingSessionShortcut";
import { MarkdownBody } from "../ClaudeSessions/MarkdownElements";
import {
  WorkspaceTodoEditor,
  type WorkspaceTodoEditInput,
  type WorkspaceTodoEditorDraftSnapshot,
} from "./WorkspaceTodoEditor";
import "./index.css";

type EditState = { mode: "create" } | { mode: "edit"; item: WorkspaceTodoItem };

function thumbSrc(path: string): string {
  try {
    return convertFileSrc(path);
  } catch {
    return path;
  }
}

/** 把待办正文落盘后的绝对图片路径转换为 WebView 可加载地址。 */
function hydrateTodoImageSources(markdown: string): string {
  return markdown
    .replace(/!\[([^\]]*)\]\((\/[^)\s]+)\)/g, (_match, alt, path) =>
      `![${String(alt ?? "")}](${thumbSrc(String(path ?? ""))})`,
    )
    .replace(/(<img\b[^>]*?\bsrc=")(\/[^"]+)(")/gi, (_match, prefix, path, suffix) =>
      `${String(prefix)}${thumbSrc(String(path ?? ""))}${String(suffix)}`,
    );
}

const allowTodoImageUrl: UrlTransform = (url) => {
  if (url.startsWith("asset:") || /^https?:\/\/asset\./i.test(url) || url.startsWith("data:")) {
    return url;
  }
  return defaultUrlTransform(url);
};

interface TodoRowProps {
  item: WorkspaceTodoItem;
  selected: boolean;
  onSelect: (item: WorkspaceTodoItem) => void;
  onToggleComplete: (item: WorkspaceTodoItem) => void;
}

const TodoRow = memo(function TodoRow({
  item,
  selected,
  onSelect,
  onToggleComplete,
}: TodoRowProps) {
  const quadrantMeta = workspaceTodoQuadrantMeta(resolveWorkspaceTodoQuadrant(item));
  const overdue = isWorkspaceTodoOverdue(item);
  return (
    <li
      className={[
        "app-workspace-todos-panel__row",
        selected ? "app-workspace-todos-panel__row--selected" : "",
        item.completed ? "app-workspace-todos-panel__row--done" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      data-quadrant={quadrantMeta.key}
    >
      <Checkbox
        checked={item.completed}
        onChange={() => onToggleComplete(item)}
        aria-label={item.completed ? "标记为未完成" : "标记为已完成"}
        className="app-workspace-todos-panel__row-check"
      />
      <button
        type="button"
        className="app-workspace-todos-panel__row-main"
        onClick={() => onSelect(item)}
        aria-current={selected ? "true" : undefined}
      >
        <span className="app-workspace-todos-panel__row-line">
          <span
            className="app-workspace-todos-panel__card-action"
            title={`${quadrantMeta.label} · ${quadrantMeta.hint}`}
          >
            {quadrantMeta.action}
          </span>
          <span className="app-workspace-todos-panel__row-title" title={item.title}>
            {item.title}
          </span>
        </span>
        {item.dueAt != null ? (
          <span
            className={[
              "app-workspace-todos-panel__row-sub",
              overdue ? "app-workspace-todos-panel__row-sub--overdue" : "",
            ]
              .filter(Boolean)
              .join(" ")}
          >
            {formatWorkspaceTodoDueLabel(item.dueAt)}
          </span>
        ) : null}
      </button>
    </li>
  );
});

interface TodoDetailProps {
  item: WorkspaceTodoItem;
  onToggleComplete: (item: WorkspaceTodoItem) => void;
  onEdit: (item: WorkspaceTodoItem) => void;
  onDelete: (item: WorkspaceTodoItem) => void;
}

const TodoDetail = memo(function TodoDetail({
  item,
  onToggleComplete,
  onEdit,
  onDelete,
}: TodoDetailProps) {
  const quadrantMeta = workspaceTodoQuadrantMeta(resolveWorkspaceTodoQuadrant(item));
  const overdue = isWorkspaceTodoOverdue(item);
  const imageCount = countMarkdownImages(item.notes);
  const detailMarkdown = useMemo(
    () => (item.notes ? hydrateTodoImageSources(item.notes) : ""),
    [item.notes],
  );
  return (
    <article
      className={[
        "app-workspace-todos-panel__detail",
        item.completed ? "app-workspace-todos-panel__detail--done" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      data-quadrant={quadrantMeta.key}
    >
      <header className="app-workspace-todos-panel__detail-header">
        <Checkbox
          checked={item.completed}
          onChange={() => onToggleComplete(item)}
          aria-label={item.completed ? "标记为未完成" : "标记为已完成"}
        />
        <h2 className="app-workspace-todos-panel__detail-title">{item.title}</h2>
        <span
          className="app-workspace-todos-panel__card-action"
          title={`${quadrantMeta.label} · ${quadrantMeta.hint}`}
        >
          {quadrantMeta.action}
        </span>
        <span className="app-workspace-todos-panel__detail-actions">
          <Button
            type="default"
            size="small"
            icon={<EditOutlined />}
            aria-label="编辑待办"
            onClick={() => onEdit(item)}
          >
            编辑
          </Button>
          <Button
            type="text"
            size="small"
            danger
            icon={<DeleteOutlined />}
            aria-label="删除待办"
            title="删除"
            onClick={() => onDelete(item)}
          />
        </span>
      </header>
      <div className="app-workspace-todos-panel__detail-meta">
        {item.dueAt != null ? (
          <Tag
            icon={<ClockCircleOutlined />}
            color={overdue ? "error" : undefined}
            className="app-workspace-todos-panel__due-tag"
          >
            {formatWorkspaceTodoDueLabel(item.dueAt)}
          </Tag>
        ) : null}
        {imageCount > 0 ? (
          <Tag icon={<PictureOutlined />} className="app-workspace-todos-panel__image-tag">
            {imageCount}
          </Tag>
        ) : null}
        <span className="app-workspace-todos-panel__detail-quadrant" title={quadrantMeta.hint}>
          {quadrantMeta.label}
        </span>
      </div>
      {detailMarkdown ? (
        <div className="app-workspace-todos-panel__detail-notes app-markdown">
          <MarkdownBody
            source={detailMarkdown}
            rehypePlugins={[rehypeRaw]}
            urlTransform={allowTodoImageUrl}
          />
        </div>
      ) : (
        <div className="app-workspace-todos-panel__detail-empty">无正文</div>
      )}
    </article>
  );
});

/**
 * 右栏待办事项：备忘录式左右栏。左栏扁平列表（前置象限行动标签），右栏选中项详情。
 * 支持完成勾选、编辑、删除；编辑时自动收起左栏并支持放大全屏（覆盖底部输入栏）；正文为富文本图文。
 */
export function WorkspaceTodosCenterPanel() {
  const { message, modal } = App.useApp();
  const { loading, items, setItems } = useWorkspaceTodos();
  const [showCompleted, setShowCompleted] = useState(false);
  const [editState, setEditState] = useState<EditState | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [sidebarOpenWhileEditing, setSidebarOpenWhileEditing] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenHost, setFullscreenHost] = useState<HTMLElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const draftSnapshotRef = useRef<WorkspaceTodoEditorDraftSnapshot | null>(null);
  const editorDirtyRef = useRef(false);
  const createRequestEpoch = useWorkspaceTodoCreateRequestEpoch();

  const clearDraftState = useCallback(() => {
    draftSnapshotRef.current = null;
    editorDirtyRef.current = false;
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (fullscreen) {
      setFullscreen(false);
      return;
    }
    const panelEl = panelRef.current;
    const host = panelEl?.closest<HTMLElement>(".app-claude-chat-main") ?? null;
    if (host && panelEl) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && host.contains(active) && !panelEl.contains(active)) {
        active.blur();
      }
    }
    setFullscreenHost(host);
    setFullscreen(true);
  }, [fullscreen]);

  useEffect(() => {
    if (!consumeWorkspaceTodoCreateRequest()) return;
    clearDraftState();
    setSidebarOpenWhileEditing(false);
    setSelectedId(null);
    setEditState({ mode: "create" });
  }, [createRequestEpoch, clearDraftState]);

  const handleClose = useCallback(() => {
    closeWorkspaceTodosPanel();
  }, []);

  useEffect(() => {
    function handleCloseShortcut(event: KeyboardEvent) {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || event.shiftKey || event.altKey) return;
      if (event.key !== "w" && event.key !== "W" && event.code !== "KeyW") return;
      if (shouldYieldCloseShortcutToFloatingSession(event)) return;
      const target = event.target;
      if (target instanceof Element && target.closest(".app-terminal-panel")) return;
      event.preventDefault();
      event.stopPropagation();
      handleClose();
    }
    window.addEventListener("keydown", handleCloseShortcut, { capture: true });
    return () => window.removeEventListener("keydown", handleCloseShortcut, { capture: true });
  }, [handleClose]);

  const visibleItems = useMemo(
    () => sortWorkspaceTodoItems(items).filter((item) => showCompleted || !item.completed),
    [items, showCompleted],
  );

  const selected =
    editState?.mode === "create"
      ? null
      : (visibleItems.find((item) => item.id === selectedId) ??
        (editState?.mode === "edit" ? editState.item : visibleItems[0]) ??
        null);

  const incompleteCount = useMemo(
    () => items.reduce((n, item) => (item.completed ? n : n + 1), 0),
    [items],
  );
  const completedCount = items.length - incompleteCount;

  const toggleComplete = useCallback(
    (item: WorkspaceTodoItem) => {
      const now = Date.now();
      setItems(
        items.map((row) =>
          row.id === item.id ? { ...row, completed: !row.completed, updatedAt: now } : row,
        ),
      );
    },
    [items, setItems],
  );

  const deleteItem = useCallback(
    (item: WorkspaceTodoItem) => {
      modal.confirm({
        title: "删除该待办？",
        content: `「${item.title}」将被永久移除。`,
        okText: "删除",
        okType: "danger",
        cancelText: "取消",
        onOk: () => {
          setItems(items.filter((row) => row.id !== item.id));
        },
      });
    },
    [items, modal, setItems],
  );

  const handleSubmit = useCallback(
    async (input: WorkspaceTodoEditInput) => {
      const now = Date.now();
      const flags = workspaceTodoQuadrantFlags(input.quadrant);
      if (editState?.mode === "edit") {
        const target = editState.item;
        setItems(
          items.map((row) =>
            row.id === target.id
              ? {
                  ...row,
                  title: input.title,
                  notes: input.notes,
                  dueAt: input.dueAt,
                  important: flags.important,
                  urgent: flags.urgent,
                  updatedAt: now,
                }
              : row,
          ),
        );
        clearDraftState();
        setEditState(null);
        message.success("待办已更新");
        return;
      }
      const created = createWorkspaceTodoItem(input.title, now, input.quadrant);
      created.notes = input.notes;
      created.dueAt = input.dueAt;
      setItems([...items, created]);
      setSelectedId(created.id);
      clearDraftState();
      setEditState(null);
      message.success("待办已新增");
    },
    [clearDraftState, editState, items, message, setItems],
  );

  const openCreate = useCallback(() => {
    clearDraftState();
    setSidebarOpenWhileEditing(false);
    setSelectedId(null);
    setEditState({ mode: "create" });
  }, [clearDraftState]);

  const openEdit = useCallback(
    (item: WorkspaceTodoItem) => {
      clearDraftState();
      setSidebarOpenWhileEditing(false);
      setEditState({ mode: "edit", item });
    },
    [clearDraftState],
  );

  const cancelEdit = useCallback(() => {
    clearDraftState();
    setEditState(null);
  }, [clearDraftState]);

  const handleSelect = useCallback(
    (item: WorkspaceTodoItem) => {
      if (editState != null && editorDirtyRef.current) {
        modal.confirm({
          title: "放弃未保存的修改？",
          content: "切换待办将丢失当前未保存的内容。",
          okText: "放弃修改",
          okType: "danger",
          cancelText: "继续编辑",
          onOk: () => {
            clearDraftState();
            setEditState(null);
            setSelectedId(item.id);
          },
        });
        return;
      }
      clearDraftState();
      setEditState(null);
      setSelectedId(item.id);
    },
    [clearDraftState, editState, modal],
  );

  const isMacShortcut =
    typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform);
  const createShortcutLabel = isMacShortcut ? "⌘⇧T" : "Ctrl+Shift+T";
  const closeShortcutLabel = isMacShortcut ? "⌘W" : "Ctrl+W";

  const showSidebar = visibleItems.length > 0 && (editState == null || sidebarOpenWhileEditing);

  const panel = (
    <div
      ref={panelRef}
      className={[
        "app-file-editor-panel",
        "app-workspace-todos-panel",
        fullscreen ? "app-file-editor-panel--fullscreen" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      aria-label="待办事项"
    >
      <div className="app-file-editor-header">
        <div className="app-file-editor-tab-bar">
          <div className="app-file-editor-tabs-scroll" role="tablist" aria-label="待办事项">
            <div
              role="tab"
              aria-selected
              className="app-file-editor-tab app-file-editor-tab--active"
            >
              <span className="app-file-editor-tab-label">待办事项</span>
            </div>
          </div>
          <div className="app-file-editor-tab-bar-actions">
            <span className="app-workspace-todos-panel__status">
              {loading ? "加载中…" : `${incompleteCount} 项待办`}
            </span>
            {completedCount > 0 ? (
              <Tooltip title={showCompleted ? "隐藏已完成" : "显示已完成"}>
                <Button
                  type={showCompleted ? "primary" : "text"}
                  size="small"
                  icon={showCompleted ? <CheckCircleFilled /> : <CheckCircleOutlined />}
                  aria-label={showCompleted ? "隐藏已完成" : "显示已完成"}
                  aria-pressed={showCompleted}
                  onClick={() => setShowCompleted((value) => !value)}
                >
                  已完成 {completedCount}
                </Button>
              </Tooltip>
            ) : null}
            <Tooltip title={`新增待办（${createShortcutLabel}）`}>
              <Button
                type="text"
                size="small"
                icon={<PlusOutlined />}
                aria-label={`新增待办（${createShortcutLabel}）`}
                onClick={() => openCreate()}
              />
            </Tooltip>
            <Tooltip title={fullscreen ? "还原大小" : "放大窗口（覆盖底部输入栏）"}>
              <Button
                type="text"
                size="small"
                icon={fullscreen ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
                aria-label={fullscreen ? "还原待办窗口大小" : "放大待办窗口"}
                aria-pressed={fullscreen}
                onClick={toggleFullscreen}
              />
            </Tooltip>
            <Tooltip title={`关闭（${closeShortcutLabel}）`}>
              <Button
                type="text"
                size="small"
                icon={<CloseOutlined />}
                onClick={handleClose}
                aria-label={`关闭待办事项（${closeShortcutLabel}）`}
              />
            </Tooltip>
          </div>
        </div>
      </div>

      <div className="app-file-editor-body app-workspace-todos-panel__body">
        {loading ? (
          <div className="app-file-editor-loading">
            <Spin size="small" />
          </div>
        ) : editState == null && items.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={`暂无待办，点击「新增待办」或按 ${createShortcutLabel} 快速记录`}
          >
            <Button
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => openCreate()}
              title={`新增待办（${createShortcutLabel}）`}
              aria-label={`新增待办（${createShortcutLabel}）`}
            >
              新增待办
            </Button>
          </Empty>
        ) : editState == null && visibleItems.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="所有待办已完成" />
        ) : (
          <div className="app-workspace-todos-panel__split">
            {showSidebar ? (
              <aside className="app-workspace-todos-panel__sidebar" aria-label="待办列表">
                <ul className="app-workspace-todos-panel__rows">
                  {visibleItems.map((item) => (
                    <TodoRow
                      key={item.id}
                      item={item}
                      selected={selected?.id === item.id}
                      onSelect={handleSelect}
                      onToggleComplete={toggleComplete}
                    />
                  ))}
                </ul>
              </aside>
            ) : null}
            <section
              className={[
                "app-workspace-todos-panel__detail-pane",
                editState != null ? "app-workspace-todos-panel__detail-pane--editing" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              aria-label="待办详情"
            >
              {editState != null ? (
                <WorkspaceTodoEditor
                  key={editState.mode === "edit" ? `edit:${editState.item.id}` : "create"}
                  mode={editState.mode}
                  initialItem={editState.mode === "edit" ? editState.item : null}
                  defaultQuadrant="schedule"
                  onCancel={cancelEdit}
                  onSubmit={handleSubmit}
                  hasSidebar={visibleItems.length > 0}
                  sidebarVisible={sidebarOpenWhileEditing}
                  onToggleSidebar={() => setSidebarOpenWhileEditing((v) => !v)}
                  fullscreen={fullscreen}
                  onToggleFullscreen={toggleFullscreen}
                  draftSnapshotRef={draftSnapshotRef}
                  onDirtyChange={(dirty) => {
                    editorDirtyRef.current = dirty;
                  }}
                />
              ) : selected ? (
                <TodoDetail
                  item={selected}
                  onToggleComplete={toggleComplete}
                  onEdit={openEdit}
                  onDelete={deleteItem}
                />
              ) : (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="选择左侧待办查看详情" />
              )}
            </section>
          </div>
        )}
      </div>
    </div>
  );

  return fullscreen && fullscreenHost?.isConnected ? createPortal(panel, fullscreenHost) : panel;
}
