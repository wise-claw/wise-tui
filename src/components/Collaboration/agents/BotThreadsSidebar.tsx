import { useMemo, useState } from "react";
import { App as AntApp, Badge, Button, Dropdown, Empty, Input, Modal, Segmented, Tooltip } from "antd";
import {
  ApiOutlined,
  CalendarOutlined,
  DeleteOutlined,
  EditOutlined,
  InboxOutlined,
  MessageOutlined,
  MoreOutlined,
  PlusOutlined,
  PushpinFilled,
  PushpinOutlined,
  SearchOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import type { BotThread } from "../../../types/collaboration";
import { deleteBotThread, formatCollabError, updateBotThread } from "../../../services/collaboration";

export type BotThreadSelection = string | "__legacy__" | "__new__";

interface Props {
  threads: BotThread[];
  activeSelection: BotThreadSelection;
  legacyRunCount: number;
  activeThreadIds: Set<string>;
  onSelect: (selection: BotThreadSelection) => void;
  onCreateNew: () => void;
  onChanged: () => void;
  onTeachThread?: (threadId: string) => void;
}

function threadKindIcon(kind: BotThread["kind"]) {
  switch (kind) {
    case "routine":
      return <CalendarOutlined />;
    case "event":
      return <ThunderboltOutlined />;
    case "webhook":
      return <ApiOutlined />;
    default:
      return <MessageOutlined />;
  }
}

function formatShortTime(ts: number): string {
  if (!ts) return "";
  const now = new Date();
  const d = new Date(ts);
  const sameDay =
    now.getFullYear() === d.getFullYear() &&
    now.getMonth() === d.getMonth() &&
    now.getDate() === d.getDate();
  if (sameDay) {
    return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

export function BotThreadsSidebar({
  threads,
  activeSelection,
  legacyRunCount,
  activeThreadIds,
  onSelect,
  onCreateNew,
  onChanged,
  onTeachThread,
}: Props) {
  const { message, modal } = AntApp.useApp();
  const [filter, setFilter] = useState<"all" | "chat" | "auto" | "pinned">("all");
  const [query, setQuery] = useState("");
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const visibleThreads = useMemo(() => {
    const q = query.trim().toLowerCase();
    return threads.filter((t) => {
      if (filter === "chat" && t.kind !== "chat" && t.kind !== "handoff") return false;
      if (filter === "auto" && t.kind !== "routine" && t.kind !== "event" && t.kind !== "webhook") return false;
      if (filter === "pinned" && !t.pinned) return false;
      if (q) {
        return (
          t.title.toLowerCase().includes(q) ||
          t.lastMessagePreview.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [filter, query, threads]);

  const mutate = async (id: string, fn: () => Promise<unknown>, okText?: string) => {
    setBusyId(id);
    try {
      await fn();
      if (okText) message.success(okText);
      onChanged();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <aside className="bot-threads-sidebar" aria-label="智能体会话线程">
      <div className="bot-threads-sidebar__top">
        <Button type="primary" size="small" block icon={<PlusOutlined />} onClick={onCreateNew}>
          新建会话线程
        </Button>
        <Input
          size="small"
          allowClear
          prefix={<SearchOutlined />}
          placeholder="搜索线程…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <Segmented
          size="small"
          block
          value={filter}
          onChange={(v) => setFilter(v as typeof filter)}
          options={[
            { value: "all", label: "全部" },
            { value: "chat", label: "对话" },
            { value: "auto", label: "触发" },
            { value: "pinned", label: "置顶" },
          ]}
        />
      </div>

      <div className="bot-threads-sidebar__list">
        {visibleThreads.length === 0 && legacyRunCount === 0 ? (
          <div className="bot-threads-sidebar__empty">
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无会话线程" />
          </div>
        ) : (
          <>
            {visibleThreads.map((t) => {
              const isSelected = activeSelection === t.id;
              const isRunning = activeThreadIds.has(t.id);
              return (
                <div
                  key={t.id}
                  className={`bot-thread-item${isSelected ? " bot-thread-item--active" : ""}`}
                  onClick={() => onSelect(t.id)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelect(t.id);
                    }
                  }}
                >
                  <div className="bot-thread-item__head">
                    <span className="bot-thread-item__icon" aria-hidden>
                      {threadKindIcon(t.kind)}
                    </span>
                    <span
                      className="bot-thread-item__title"
                      title={`${t.title}（双击重命名）`}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        setRenaming({ id: t.id, title: t.title });
                      }}
                    >
                      {t.title}
                    </span>
                    {t.pinned && <PushpinFilled className="bot-thread-item__pin" />}
                    {isRunning && <span className="global-agent-workspace__live-dot" title="执行中" />}
                    {t.pendingApprovals > 0 && (
                      <Tooltip title={`${t.pendingApprovals} 项待审批`}>
                        <Badge count={t.pendingApprovals} size="small" />
                      </Tooltip>
                    )}
                    <Dropdown
                      trigger={["click"]}
                      menu={{
                        items: [
                          {
                            key: "pin",
                            label: t.pinned ? "取消置顶" : "置顶线程",
                            icon: t.pinned ? <PushpinFilled /> : <PushpinOutlined />,
                          },
                          { key: "rename", label: "重命名", icon: <EditOutlined /> },
                          ...(onTeachThread && t.runCount > 0
                            ? [{ key: "teach", label: "从该线程沉淀为技能" }]
                            : []),
                          { key: "archive", label: "归档线程", icon: <InboxOutlined /> },
                          { type: "divider" },
                          { key: "delete", label: "删除线程", icon: <DeleteOutlined />, danger: true },
                        ],
                        onClick: ({ key, domEvent }) => {
                          domEvent.stopPropagation();
                          if (key === "pin") {
                            void mutate(t.id, () => updateBotThread({ threadId: t.id, pinned: !t.pinned }));
                          } else if (key === "rename") {
                            setRenaming({ id: t.id, title: t.title });
                          } else if (key === "teach" && onTeachThread) {
                            onSelect(t.id);
                            onTeachThread(t.id);
                          } else if (key === "archive") {
                            void mutate(
                              t.id,
                              () => updateBotThread({ threadId: t.id, archived: true }),
                              "已归档线程",
                            );
                          } else if (key === "delete") {
                            modal.confirm({
                              title: `删除会话线程「${t.title}」？`,
                              content: "仅移除线程分组，原有执行记录与工作区文件仍会保留。",
                              okText: "删除",
                              cancelText: "取消",
                              okButtonProps: { danger: true },
                              onOk: () =>
                                mutate(t.id, async () => {
                                  await deleteBotThread(t.id);
                                  if (activeSelection === t.id) onCreateNew();
                                }, "已删除线程"),
                            });
                          }
                        },
                      }}
                    >
                      <Button
                        type="text"
                        size="small"
                        className="bot-thread-item__more"
                        loading={busyId === t.id}
                        icon={<MoreOutlined />}
                        aria-label={`${t.title}更多操作`}
                        onClick={(e) => e.stopPropagation()}
                      />
                    </Dropdown>
                  </div>
                  <div className="bot-thread-item__meta">
                    <span className="bot-thread-item__preview">
                      {t.lastMessagePreview || (t.kind === "routine" ? "自动化例行执行" : "点击继续对话")}
                    </span>
                    <span className="bot-thread-item__time">{formatShortTime(t.updatedAt)}</span>
                  </div>
                </div>
              );
            })}

            {legacyRunCount > 0 && filter === "all" && !query.trim() && (
              <div
                className={`bot-thread-item${activeSelection === "__legacy__" ? " bot-thread-item--active" : ""}`}
                onClick={() => onSelect("__legacy__")}
                role="button"
                tabIndex={0}
              >
                <div className="bot-thread-item__head">
                  <span className="bot-thread-item__icon" aria-hidden>
                    <InboxOutlined />
                  </span>
                  <span className="bot-thread-item__title">历史记录（未分线程）</span>
                </div>
                <div className="bot-thread-item__meta">
                  <span className="bot-thread-item__preview">包含 {legacyRunCount} 条历史执行</span>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      <Modal
        title="重命名会话线程"
        open={renaming != null}
        okText="保存"
        cancelText="取消"
        onCancel={() => setRenaming(null)}
        onOk={() => {
          if (!renaming || !renaming.title.trim()) return;
          const target = renaming;
          setRenaming(null);
          void mutate(target.id, () => updateBotThread({ threadId: target.id, title: target.title.trim() }), "已重命名");
        }}
      >
        <Input
          autoFocus
          maxLength={120}
          value={renaming?.title ?? ""}
          onChange={(e) => renaming && setRenaming({ ...renaming, title: e.target.value })}
          onPressEnter={() => {
            if (!renaming || !renaming.title.trim()) return;
            const target = renaming;
            setRenaming(null);
            void mutate(target.id, () => updateBotThread({ threadId: target.id, title: target.title.trim() }), "已重命名");
          }}
        />
      </Modal>
    </aside>
  );
}
