import { BugOutlined, CloseOutlined, FieldTimeOutlined, MoreOutlined, PlusOutlined, ReloadOutlined } from "@ant-design/icons";
import { App, Alert, Button, Dropdown, Empty, Input, Modal, Select, Space, Switch, Table, Tag, message } from "antd";
import { CronExpressionParser } from "cron-parser";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openCodeReviewDrawer, WISE_UI_EVENT_SCHEDULED_TASKS_CHANGED } from "../../constants/workflowUiEvents";
import type { Repository, WorkflowTemplateItem } from "../../types";
import { hydrateAutomationPause, setGlobalAutomationPause, setRepositoryAutomationPause, useAutomationPause } from "../../services/automationPauseStore";
import { deleteUnifiedScheduledTask, loadUnifiedScheduledTasks, setUnifiedScheduledTaskEnabled, type UnifiedScheduledTask } from "../../services/unifiedScheduledTasks";
import { formatScheduledTaskExecutionKindLabel } from "../../utils/scheduledTaskExecution";
import { formatScheduledTaskResultLabel, resolveScheduledTaskLastKind } from "../../utils/scheduledTaskReliability";
import { AuthorPanelPageShell } from "../AuthorPanel/AuthorPanelPageShell";
import { RepositoryScheduledTasksModal } from "../RepositoryScheduledTasksModal";
import { CollabAutomationSection } from "../Collaboration/automation/CollabAutomationSection";
import "./index.css";
import { GlobalAgentAutomations } from "../Collaboration/automation/GlobalAgentAutomations";

interface AutomationPanelProps {
  repositories: Repository[];
  activeRepositoryId: number | null;
  workflowTemplates?: WorkflowTemplateItem[];
  onClose?: () => void;
}

function nextRun(entry: UnifiedScheduledTask, paused: boolean) {
  if (!entry.task.enabled || paused) return "已暂停";
  try {
    return CronExpressionParser.parse(entry.task.cronExpression, { currentDate: new Date() }).next().toDate()
      .toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  } catch { return "周期无效"; }
}

export function AutomationPanel({ repositories, activeRepositoryId, workflowTemplates = [], onClose }: AutomationPanelProps) {
  const { modal } = App.useApp();
  const [tasks, setTasks] = useState<UnifiedScheduledTask[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [failures, setFailures] = useState<string[]>([]);
  const [editor, setEditor] = useState<{ path: string; entry: UnifiedScheduledTask | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const sequenceRef = useRef(0);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewPath, setReviewPath] = useState<string>();
  const automationPause = useAutomationPause();
  const directories = useMemo(() => [...new Map(repositories.filter(repository => repository.path.trim())
    .map(repository => [repository.path.trim(), { path: repository.path.trim(), name: repository.name || repository.path }])).values()], [repositories]);
  const defaultPath = repositories.find(repository => repository.id === activeRepositoryId)?.path.trim() || directories[0]?.path;

  const refresh = useCallback(async () => {
    const sequence = ++sequenceRef.current;
    setLoading(true);
    try {
      const result = await loadUnifiedScheduledTasks(repositories);
      if (sequence === sequenceRef.current) { setTasks(result.tasks); setFailures(result.failures); }
    } finally { if (sequence === sequenceRef.current) setLoading(false); }
  }, [repositories]);

  useEffect(() => { void hydrateAutomationPause(); }, []);
  useEffect(() => {
    void refresh();
    const onChanged = () => { void refresh(); };
    window.addEventListener(WISE_UI_EVENT_SCHEDULED_TASKS_CHANGED, onChanged);
    return () => { sequenceRef.current++; window.removeEventListener(WISE_UI_EVENT_SCHEDULED_TASKS_CHANGED, onChanged); };
  }, [refresh]);
  useEffect(() => {
    if (!onClose) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || editor || reviewOpen) return;
      if (event.target instanceof Element && event.target.closest(".ant-modal-wrap, .ant-drawer-open, .ant-select-dropdown, .ant-dropdown, .ant-popover")) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, editor, reviewOpen]);

  const mutate = async (action: () => Promise<unknown>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await action();
      window.dispatchEvent(new CustomEvent(WISE_UI_EVENT_SCHEDULED_TASKS_CHANGED));
    } catch (error) { message.error(error instanceof Error ? error.message : "操作失败，请重试"); }
    finally { busyRef.current = false; setBusy(false); }
  };
  const visibleTasks = useMemo(() => {
    const text = query.trim().toLowerCase();
    return text ? tasks.filter(entry => [entry.task.title, entry.task.cronExpression, entry.task.contentMarkdown, entry.repositoryPath]
      .some(value => value.toLowerCase().includes(text))) : tasks;
  }, [tasks, query]);

  const panel = (
    <AuthorPanelPageShell className="app-automation-panel" icon={<FieldTimeOutlined />} title="自动化"
      subtitle="通过事件或时间触发智能体，统一查看任务与运行记录" actions={(
        <>
          <label className="app-automation-panel__pause">
            <Switch size="small" aria-label="全局暂停" checked={automationPause.global}
              onChange={checked => void mutate(() => setGlobalAutomationPause(checked))} disabled={busy} />
            <span>全局暂停</span>
          </label>
          <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => void refresh()}>刷新</Button>
          <Dropdown trigger={["click"]} menu={{ items: [{ key: "review", label: "代码审查", icon: <BugOutlined /> }],
            onClick: () => { setReviewPath(defaultPath); setReviewOpen(true); } }}>
            <Button size="small" type="text" aria-label="更多自动化操作" icon={<MoreOutlined />} />
          </Dropdown>
          <Button size="small" type="primary" icon={<PlusOutlined />} disabled={!defaultPath}
            onClick={() => defaultPath && setEditor({ path: defaultPath, entry: null })}>新建任务</Button>
          {onClose ? <Button size="small" type="text" aria-label="关闭" icon={<CloseOutlined />} onClick={onClose} /> : null}
        </>
      )}>
      <GlobalAgentAutomations />
      <div className="collab-section-title">目录定时任务</div>
      <div className="app-automation-global-toolbar">
        <span>共 {tasks.length} 个任务 · {tasks.filter(entry => entry.task.enabled).length} 个已启用</span>
        <Input size="small" allowClear aria-label="搜索定时任务" placeholder="搜索任务名称或执行内容" value={query} onChange={event => setQuery(event.target.value)} />
      </div>
      {failures.length ? <Alert type="warning" showIcon title="部分任务读取失败" description={`${failures.join("、")}：请刷新后重试，现有任务不会被修改。`} /> : null}
      {tasks.length === 0 && !loading ? (
        <div className="app-automation-global-empty">
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={failures.length ? "任务未能完整加载" : "还没有定时任务"} />
          <p>{directories.length ? "新建任务，设置执行计划，按时自动运行。" : "添加执行目录后即可创建定时任务。"}</p>
        </div>
      ) : (
        <Table<UnifiedScheduledTask> className="app-automation-global-table" size="small" rowKey="key" pagination={false}
          loading={loading} dataSource={visibleTasks} scroll={{ x: 800 }} locale={{ emptyText: "没有匹配的任务" }} columns={[
            { title: "启用", width: 64, render: (_, entry) => <Switch size="small" checked={entry.task.enabled} disabled={busy || loading}
              aria-label={`${entry.task.title} 启用状态`} onChange={enabled => void mutate(() => setUnifiedScheduledTaskEnabled(entry, enabled))} /> },
            { title: "任务", dataIndex: ["task", "title"], render: (title, entry) => <button type="button" className="app-automation-task-name"
              title={`执行目录：${entry.repositoryPath}`} onClick={() => setEditor({ path: entry.repositoryPath, entry })}>{title || "未命名任务"}</button> },
            { title: "执行方式", width: 100, render: (_, entry) => formatScheduledTaskExecutionKindLabel(entry.task) },
            { title: "执行周期", width: 130, render: (_, entry) => <code>{entry.task.cronExpression}</code> },
            { title: "下次执行", width: 140, render: (_, entry) => nextRun(entry, automationPause.global || automationPause.repositoryPaths.includes(entry.repositoryPath)) },
            { title: "最近执行", width: 145, render: (_, entry) => {
              if (!entry.task.lastExecutedAt) return "尚未执行";
              const kind = resolveScheduledTaskLastKind(entry.task);
              return <div className="app-automation-last-run" title={entry.task.lastExecuteMessage ?? undefined}>
                <Tag color={kind === "failed" ? "error" : kind === "ok" ? "success" : "default"}>{formatScheduledTaskResultLabel(entry.task)}</Tag>
                <small>{new Date(entry.task.lastExecutedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })}</small>
              </div>;
            } },
            { title: "操作", width: 100, render: (_, entry) => <Space size={0}>
              <Button type="text" size="small" onClick={() => setEditor({ path: entry.repositoryPath, entry })}>编辑</Button>
              <Dropdown trigger={["click"]} menu={{ items: [
                ...(automationPause.repositoryPaths.includes(entry.repositoryPath) ? [{ key: "resume", label: "恢复执行目录调度", disabled: busy }] : []),
                { key: "delete", label: "删除任务", danger: true, disabled: busy },
              ], onClick: ({ key }) => {
                if (key === "resume") void mutate(() => setRepositoryAutomationPause(entry.repositoryPath, false));
                if (key === "delete") modal.confirm({ title: `删除任务「${entry.task.title}」？`, okText: "删除", cancelText: "取消", okButtonProps: { danger: true },
                  onOk: () => mutate(() => deleteUnifiedScheduledTask(entry)) });
              } }}><Button type="text" size="small" aria-label={`${entry.task.title} 更多操作`} disabled={busy} icon={<MoreOutlined />} /></Dropdown>
            </Space> },
          ]} />
      )}
      <p className="app-automation-global-hint">任务统一展示，执行目录在任务配置中指定。应用保持运行时按计划触发。</p>
      <details className="app-automation-global-advanced"><summary>协作调度与运行控制</summary><CollabAutomationSection repositories={repositories} /></details>
      {editor ? <RepositoryScheduledTasksModal key={`${editor.path}:${editor.entry?.key ?? "new"}`} open editorOnly initialTask={editor.entry?.task}
        repositoryPath={editor.path} repositoryDisplayName={editor.entry?.repositoryName ?? ""} executionDirectories={directories}
        workflowTemplates={workflowTemplates} onClose={() => { setEditor(null); void refresh(); }} /> : null}
      <Modal title="代码审查" open={reviewOpen} onCancel={() => setReviewOpen(false)} okText="开始审查" cancelText="取消" okButtonProps={{ disabled: !reviewPath }}
        onOk={() => {
          const repository = repositories.find(item => item.path.trim() === reviewPath);
          if (!repository || !reviewPath) return;
          openCodeReviewDrawer({ repositoryPath: reviewPath, repositoryName: repository.name, executionEngine: repository.executionEngine, autoStart: true, initialScope: "uncommitted" });
          setReviewOpen(false);
        }}>
        <label>执行目录<Select aria-label="代码审查执行目录" value={reviewPath} onChange={setReviewPath} options={directories.map(directory => ({ value: directory.path, label: directory.name }))} style={{ width: "100%", marginTop: 8 }} /></label>
      </Modal>
    </AuthorPanelPageShell>
  );
  return onClose ? <div className="app-automation-panel-root app-automation-panel-root--closable">{panel}</div> : panel;
}
