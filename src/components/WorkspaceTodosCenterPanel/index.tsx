import {
  CheckCircleFilled,
  CheckCircleOutlined,
  ClockCircleOutlined,
  DeleteOutlined,
  EditOutlined,
  PictureOutlined,
  PlusOutlined,
} from "@ant-design/icons";
import { App, Button, Checkbox, Empty, Segmented, Spin, Tag, Tooltip } from "antd";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type DragEvent,
  type MouseEvent,
} from "react";
import { defaultUrlTransform, type UrlTransform } from "react-markdown";
import rehypeRaw from "rehype-raw";
import { useWorkspaceTodos } from "../../hooks/useWorkspaceTodos";
import { closeWorkspaceTodosPanel } from "../../stores/workspaceTodosPanelStore";
import {
  createWorkspaceTodoItem,
  formatWorkspaceTodoDueLabel,
  isWorkspaceTodoOverdue,
  resolveWorkspaceTodoQuadrant,
  sortWorkspaceTodoItems,
  WORKSPACE_TODO_QUADRANTS,
  workspaceTodoQuadrantFlags,
  type WorkspaceTodoItem,
  type WorkspaceTodoQuadrant,
  type WorkspaceTodoQuadrantMeta,
} from "../../types/workspaceTodos";
import { countMarkdownImages } from "../../utils/markdownImages";
import { MarkdownBody } from "../ClaudeSessions/MarkdownElements";
import {
  WorkspaceTodoEditModal,
  type WorkspaceTodoEditInput,
} from "./WorkspaceTodoEditModal";
import "./index.css";

type EditState =
  | { mode: "create"; quadrant: WorkspaceTodoQuadrant }
  | { mode: "edit"; item: WorkspaceTodoItem };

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

interface TodoCardProps {
  item: WorkspaceTodoItem;
  dragging: boolean;
  onToggleComplete: (item: WorkspaceTodoItem) => void;
  onEdit: (item: WorkspaceTodoItem) => void;
  onDelete: (item: WorkspaceTodoItem) => void;
  onDragStart: (item: WorkspaceTodoItem, event: DragEvent<HTMLElement>) => void;
  onDragEnd: () => void;
}

const TodoCard = memo(function TodoCard({
  item,
  dragging,
  onToggleComplete,
  onEdit,
  onDelete,
  onDragStart,
  onDragEnd,
}: TodoCardProps) {
  const overdue = isWorkspaceTodoOverdue(item);
  const imageCount = countMarkdownImages(item.notes);
  const detailMarkdown = useMemo(
    () => (item.notes ? hydrateTodoImageSources(item.notes) : ""),
    [item.notes],
  );
  const stop = useCallback((event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
  }, []);

  return (
    <li
      className={[
        "app-workspace-todos-panel__card",
        item.completed ? "app-workspace-todos-panel__card--done" : "",
        dragging ? "app-workspace-todos-panel__card--dragging" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      draggable
      onDragStart={(event) => onDragStart(item, event)}
      onDragEnd={onDragEnd}
    >
      <div className="app-workspace-todos-panel__card-head">
        <Checkbox
          checked={item.completed}
          onChange={() => onToggleComplete(item)}
          aria-label={item.completed ? "标记为未完成" : "标记为已完成"}
          className="app-workspace-todos-panel__card-check"
        />
        <span className="app-workspace-todos-panel__card-title" title={item.title}>
          {item.title}
        </span>
        <span className="app-workspace-todos-panel__card-actions">
          <Button
            type="text"
            size="small"
            icon={<EditOutlined />}
            aria-label="编辑待办"
            title="编辑"
            onClick={(event) => {
              stop(event);
              onEdit(item);
            }}
          />
          <Button
            type="text"
            size="small"
            danger
            icon={<DeleteOutlined />}
            aria-label="删除待办"
            title="删除"
            onClick={(event) => {
              stop(event);
              onDelete(item);
            }}
          />
        </span>
      </div>
      {item.dueAt != null || imageCount > 0 ? (
        <div className="app-workspace-todos-panel__card-meta">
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
        </div>
      ) : null}
      {detailMarkdown ? (
        <div className="app-workspace-todos-panel__card-notes app-markdown">
          <MarkdownBody
            source={detailMarkdown}
            rehypePlugins={[rehypeRaw]}
            urlTransform={allowTodoImageUrl}
          />
        </div>
      ) : null}
    </li>
  );
});

interface QuadrantCellProps {
  meta: WorkspaceTodoQuadrantMeta;
  items: WorkspaceTodoItem[];
  layout: "list" | "board";
  dragId: string | null;
  dropActive: boolean;
  onAdd: (quadrant: WorkspaceTodoQuadrant) => void;
  onToggleComplete: (item: WorkspaceTodoItem) => void;
  onEdit: (item: WorkspaceTodoItem) => void;
  onDelete: (item: WorkspaceTodoItem) => void;
  onDragStart: (item: WorkspaceTodoItem, event: DragEvent<HTMLElement>) => void;
  onDragEnd: () => void;
  onDragOver: (quadrant: WorkspaceTodoQuadrant, event: DragEvent<HTMLElement>) => void;
  onDragLeave: (quadrant: WorkspaceTodoQuadrant) => void;
  onDrop: (quadrant: WorkspaceTodoQuadrant, event: DragEvent<HTMLElement>) => void;
}

const QuadrantCell = memo(function QuadrantCell({
  meta,
  items,
  layout,
  dragId,
  dropActive,
  onAdd,
  onToggleComplete,
  onEdit,
  onDelete,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
  onDrop,
}: QuadrantCellProps) {
  const incomplete = items.reduce((n, item) => (item.completed ? n : n + 1), 0);
  return (
    <section
      className={[
        "app-workspace-todos-panel__quadrant",
        `app-workspace-todos-panel__quadrant--${meta.key}`,
        layout === "list" ? "app-workspace-todos-panel__quadrant--list" : "",
        dropActive ? "app-workspace-todos-panel__quadrant--drop" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      aria-label={`${meta.label}（${meta.action}）`}
      onDragOver={(event) => onDragOver(meta.key, event)}
      onDragLeave={() => onDragLeave(meta.key)}
      onDrop={(event) => onDrop(meta.key, event)}
    >
      <header className="app-workspace-todos-panel__quadrant-header">
        <span className="app-workspace-todos-panel__quadrant-dot" aria-hidden />
        <span className="app-workspace-todos-panel__quadrant-label" title={meta.hint}>
          {meta.label}
        </span>
        <span className="app-workspace-todos-panel__quadrant-action">{meta.action}</span>
        <span className="app-workspace-todos-panel__quadrant-count">{incomplete}</span>
        <Button
          type="text"
          size="small"
          icon={<PlusOutlined />}
          className="app-workspace-todos-panel__quadrant-add"
          aria-label={`在「${meta.label}」新增待办`}
          title={`新增到「${meta.label}」`}
          onClick={() => onAdd(meta.key)}
        />
      </header>
      {items.length === 0 ? (
        <button
          type="button"
          className={
            layout === "list"
              ? "app-workspace-todos-panel__quadrant-empty app-workspace-todos-panel__quadrant-empty--list"
              : "app-workspace-todos-panel__quadrant-empty"
          }
          onClick={() => onAdd(meta.key)}
        >
          <PlusOutlined /> 添加待办
        </button>
      ) : (
        <ul className="app-workspace-todos-panel__list">
          {items.map((item) => (
            <TodoCard
              key={item.id}
              item={item}
              dragging={dragId === item.id}
              onToggleComplete={onToggleComplete}
              onEdit={onEdit}
              onDelete={onDelete}
              onDragStart={onDragStart}
              onDragEnd={onDragEnd}
            />
          ))}
        </ul>
      )}
    </section>
  );
});

/**
 * 右栏待办事项：艾森豪威尔四象限看板（2×2）。
 * 卡片支持完成勾选、编辑、删除，并可在象限间拖拽调整重要/紧急归属；正文为富文本图文。
 */
export function WorkspaceTodosCenterPanel() {
  const { message, modal } = App.useApp();
  const { loading, items, setItems } = useWorkspaceTodos();
  const [viewMode, setViewMode] = useState<"list" | "board">("list");
  const [showCompleted, setShowCompleted] = useState(false);
  const [editState, setEditState] = useState<EditState | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropQuadrant, setDropQuadrant] = useState<WorkspaceTodoQuadrant | null>(null);

  const handleClose = useCallback(() => {
    closeWorkspaceTodosPanel();
  }, []);

  useEffect(() => {
    function handleCloseShortcut(event: KeyboardEvent) {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || event.shiftKey || event.altKey) return;
      if (event.key !== "w" && event.key !== "W" && event.code !== "KeyW") return;
      if (editState != null) return;
      const target = event.target;
      if (target instanceof Element && target.closest(".app-terminal-panel")) return;
      event.preventDefault();
      event.stopPropagation();
      handleClose();
    }
    window.addEventListener("keydown", handleCloseShortcut, { capture: true });
    return () => window.removeEventListener("keydown", handleCloseShortcut, { capture: true });
  }, [handleClose, editState]);

  const grouped = useMemo(() => {
    const map: Record<WorkspaceTodoQuadrant, WorkspaceTodoItem[]> = {
      do: [],
      schedule: [],
      delegate: [],
      eliminate: [],
    };
    for (const item of sortWorkspaceTodoItems(items)) {
      if (item.completed && !showCompleted) continue;
      map[resolveWorkspaceTodoQuadrant(item)].push(item);
    }
    return map;
  }, [items, showCompleted]);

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

  const moveItem = useCallback(
    (itemId: string, quadrant: WorkspaceTodoQuadrant) => {
      const flags = workspaceTodoQuadrantFlags(quadrant);
      const now = Date.now();
      setItems(
        items.map((row) =>
          row.id === itemId
            ? { ...row, important: flags.important, urgent: flags.urgent, updatedAt: now }
            : row,
        ),
      );
    },
    [items, setItems],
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
        message.success("待办已更新");
        return;
      }
      const created = createWorkspaceTodoItem(input.title, now, input.quadrant);
      created.notes = input.notes;
      created.dueAt = input.dueAt;
      setItems([...items, created]);
      message.success("待办已新增");
    },
    [editState, items, message, setItems],
  );

  const handleDragStart = useCallback(
    (item: WorkspaceTodoItem, event: DragEvent<HTMLElement>) => {
      setDragId(item.id);
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", item.id);
    },
    [],
  );
  const handleDragEnd = useCallback(() => {
    setDragId(null);
    setDropQuadrant(null);
  }, []);
  const handleDragOver = useCallback(
    (quadrant: WorkspaceTodoQuadrant, event: DragEvent<HTMLElement>) => {
      if (!dragId) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      setDropQuadrant(quadrant);
    },
    [dragId],
  );
  const handleDragLeave = useCallback((quadrant: WorkspaceTodoQuadrant) => {
    setDropQuadrant((current) => (current === quadrant ? null : current));
  }, []);
  const handleDrop = useCallback(
    (quadrant: WorkspaceTodoQuadrant, event: DragEvent<HTMLElement>) => {
      event.preventDefault();
      const itemId = dragId || event.dataTransfer.getData("text/plain");
      setDropQuadrant(null);
      setDragId(null);
      if (!itemId) return;
      const item = items.find((row) => row.id === itemId);
      if (!item || resolveWorkspaceTodoQuadrant(item) === quadrant) return;
      moveItem(itemId, quadrant);
    },
    [dragId, items, moveItem],
  );

  const openCreate = useCallback((quadrant: WorkspaceTodoQuadrant) => {
    setEditState({ mode: "create", quadrant });
  }, []);
  const openEdit = useCallback((item: WorkspaceTodoItem) => {
    setEditState({ mode: "edit", item });
  }, []);

  const closeShortcutLabel =
    typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform)
      ? "⌘W"
      : "Ctrl+W";

  return (
    <div className="app-file-editor-panel app-workspace-todos-panel" aria-label="待办事项">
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
            <Segmented
              size="small"
              value={viewMode}
              onChange={(value) => setViewMode(value as "list" | "board")}
              options={[
                { label: "列表", value: "list" },
                { label: "四象限", value: "board" },
              ]}
              aria-label="待办展示方式"
            />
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
            <Button
              title="新增待办"
              type="primary"
              size="small"
              icon={<PlusOutlined />}
              aria-label="新增待办"
              onClick={() => openCreate("schedule")}
            >
              新增
            </Button>
            <Button
              type="text"
              size="small"
              onClick={handleClose}
              title={`关闭（${closeShortcutLabel}）`}
              aria-label={`关闭待办事项（${closeShortcutLabel}）`}
            >
              关闭
            </Button>
          </div>
        </div>
      </div>

      <div className="app-file-editor-body app-workspace-todos-panel__body">
        {loading ? (
          <div className="app-file-editor-loading">
            <Spin size="small" />
          </div>
        ) : items.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="暂无待办，按重要 / 紧急程度归类到四象限"
          >
            <Button
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => openCreate("schedule")}
            >
              新增待办
            </Button>
          </Empty>
        ) : (
          <div
            className={
              viewMode === "board"
                ? "app-workspace-todos-panel__grid"
                : "app-workspace-todos-panel__list-view"
            }
          >
            {WORKSPACE_TODO_QUADRANTS.map((meta) => (
              <QuadrantCell
                key={meta.key}
                meta={meta}
                items={grouped[meta.key]}
                layout={viewMode}
                dragId={dragId}
                dropActive={dropQuadrant === meta.key && dragId != null}
                onAdd={openCreate}
                onToggleComplete={toggleComplete}
                onEdit={openEdit}
                onDelete={deleteItem}
                onDragStart={handleDragStart}
                onDragEnd={handleDragEnd}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
              />
            ))}
          </div>
        )}
      </div>

      <WorkspaceTodoEditModal
        open={editState != null}
        mode={editState?.mode === "edit" ? "edit" : "create"}
        initialItem={editState?.mode === "edit" ? editState.item : null}
        defaultQuadrant={editState?.mode === "create" ? editState.quadrant : "schedule"}
        onClose={() => setEditState(null)}
        onSubmit={handleSubmit}
      />
    </div>
  );
}