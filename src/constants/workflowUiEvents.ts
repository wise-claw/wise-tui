export const WORKFLOW_UI_EVENT_FOCUS_TASK_TOOL = "wise:focus-task-tool";

/** 仓库定时任务列表变更或叠层关闭后，请求侧栏刷新角标汇总 */
export const WISE_UI_EVENT_SCHEDULED_TASKS_CHANGED = "wise:scheduled-tasks-changed";

/** 全局或仓库级自动化暂停开关变更后，请求面板刷新。 */
export const WISE_UI_EVENT_AUTOMATION_PAUSE_CHANGED = "wise:automation-pause-changed";

export const WORKFLOW_UI_EVENT_APPLY_STARTER_PROMPT = "wise:apply-starter-prompt";

export type ApplyStarterPromptInsertMode = "replace" | "append";

export interface ApplyStarterPromptDetail {
  sessionId: string;
  /** 完整纯文本（兼容旧调用方；与 `composerMain` 相同时可只传此项） */
  prompt: string;
  /** 填入编辑器的正文；有附图时应为去掉 `附图：@` 尾缀后的文本 */
  composerMain?: string;
  /** `~/.wise/composer-images/` 下已落盘绝对路径，与消息气泡 `附图：@` 一致 */
  attachmentPaths?: string[];
  /** 默认 `replace`；`append` 时在现有草稿末尾追加 */
  insertMode?: ApplyStarterPromptInsertMode;
}

/** 将文本（及可选附图路径）写入指定会话 composer 并聚焦输入框（由 `ComposerRegion` 监听）。 */
export function applyStarterPromptToComposer(detail: ApplyStarterPromptDetail): void {
  const sessionId = detail.sessionId.trim();
  const prompt = detail.prompt ?? "";
  const composerMain = detail.composerMain?.trim() ?? prompt.trim();
  const attachmentPaths = detail.attachmentPaths ?? [];
  if (!sessionId || (!composerMain && attachmentPaths.length === 0 && !prompt.trim())) return;
  window.dispatchEvent(
    new CustomEvent<ApplyStarterPromptDetail>(WORKFLOW_UI_EVENT_APPLY_STARTER_PROMPT, {
      detail: {
        sessionId,
        prompt,
        composerMain: composerMain || prompt.trim(),
        attachmentPaths,
        insertMode: detail.insertMode,
      },
    }),
  );
}

export const WORKFLOW_UI_EVENT_APPEND_MONACO_SELECTION_TO_COMPOSER =
  "wise:append-monaco-selection-to-composer";

export interface ApplyMonacoSelectionToComposerDetail {
  sessionId: string;
  relativePath: string;
  language?: string | null;
  selectedText: string;
  startLine: number;
  endLine: number;
  startChar?: number;
  endChar?: number;
}

/** 将 Monaco 选区以折叠 pill 形式插入指定会话 composer 并聚焦输入框。 */
export function applyMonacoSelectionToComposer(detail: ApplyMonacoSelectionToComposerDetail): void {
  const sessionId = detail.sessionId.trim();
  const relativePath = detail.relativePath.trim();
  const selectedText = detail.selectedText ?? "";
  if (!sessionId || !relativePath || !selectedText.trim()) return;
  window.dispatchEvent(
    new CustomEvent<ApplyMonacoSelectionToComposerDetail>(
      WORKFLOW_UI_EVENT_APPEND_MONACO_SELECTION_TO_COMPOSER,
      {
        detail: {
          sessionId,
          relativePath,
          language: detail.language,
          selectedText,
          startLine: detail.startLine,
          endLine: detail.endLine,
          startChar: detail.startChar,
          endChar: detail.endChar,
        },
      },
    ),
  );
}

/** 打开助手 Cockpit；宿主按当前工作区/仓库解析上下文。 */
export function requestOpenAssistant(detail: OpenAssistantDetail = {}): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<OpenAssistantDetail>(WORKFLOW_UI_EVENT_OPEN_ASSISTANT, { detail }),
  );
}

/** @deprecated 使用 `requestOpenAssistant` */
export const requestOpenRequirementAssistant = requestOpenAssistant;

/**
 * 助手宿主统一入口。
 * detail 可携带 `assistantId`（缺省时由 cockpit 决定默认助手），以及
 * 可选的 `projectId` / `repositoryId` 作为运行上下文。
 */
export const WORKFLOW_UI_EVENT_OPEN_ASSISTANT = "wise:open-assistant";
export const WORKFLOW_UI_EVENT_OPEN_WORKFLOW_CONFIG = "wise:open-workflow-config";
export const WORKFLOW_UI_EVENT_WORKFLOW_GRAPH_CHANGED = "wise:workflow-graph-changed";
export const WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE = "wise:open-repository-file";
/** 仓库文件编辑面板完全关闭（所有标签关闭） */
export const WORKFLOW_UI_EVENT_REPOSITORY_FILE_EDITOR_CLOSED = "wise:repository-file-editor-closed";
export const WORKFLOW_UI_EVENT_RUN_ASSISTANT_BRIEF = "wise:run-assistant-brief";

export type AssistantOpenScope = "workspace" | "repository";

export interface OpenAssistantDetail {
  assistantId?: string | null;
  projectId?: string | null;
  repositoryId?: number | null;
  requirementScope?: AssistantOpenScope | null;
}

export interface OpenWorkflowConfigDetail {
  workflowId?: string;
  projectId?: string;
}

export interface WorkflowGraphChangedDetail {
  workflowId: string;
  status?: string;
  projectId?: string;
}

export interface OpenRepositoryFileDetail {
  repositoryId?: number | null;
  repositoryPath?: string | null;
  relativePath: string;
  line?: number | null;
  /** 可选结束行号（1-based），用于区间高亮定位（如 `#L10-L20`）。 */
  endLine?: number | null;
  /** 每次显式跳转传入唯一序号/时间戳，确保重复点击同一行也能重新触发定位与高亮。 */
  focusNonce?: number;
  /** 传入时直接以右侧 Diff 模式打开（如从变更卡/编辑卡查看差异）。 */
  fromGitChanges?: "staged" | "unstaged";
  /** 为 true 时以应用内只读预览打开仓库外 / 主目录文件（不要求命中已注册仓库）。 */
  externalReadOnly?: boolean;
  /** 为 true 时仅打开文件树并定位目录，不打开编辑器。 */
  isDirectory?: boolean;
}

export function dispatchOpenRepositoryFile(detail: OpenRepositoryFileDetail): void {
  window.dispatchEvent(
    new CustomEvent(WORKFLOW_UI_EVENT_OPEN_REPOSITORY_FILE, { detail }),
  );
}

export function dispatchRepositoryFileEditorClosed(): void {
  window.dispatchEvent(new CustomEvent(WORKFLOW_UI_EVENT_REPOSITORY_FILE_EDITOR_CLOSED));
}

export interface RunAssistantBriefDetail {
  assistantId: string;
  assistantName: string;
  prompt: string;
  projectId?: string | null;
  projectName?: string | null;
  repositoryPath?: string | null;
  repositoryName?: string | null;
}

export const WORKFLOW_UI_EVENT_OMC_BATCH_RUNTIME_CHANGED = "wise:omc-batch-runtime-changed";

/** OMC 批量等在宿主侧新增/变更 worktree 后广播，供会话快捷面板等按仓库刷新 worktree 列表。 */
export const WORKFLOW_UI_EVENT_REPO_WORKTREES_MAY_HAVE_CHANGED = "wise:repo-worktrees-may-have-changed";

export interface RepoWorktreesMayHaveChangedDetail {
  repositoryPath: string;
}

export interface WorkflowOmcBatchRuntimeDetail {
  active: boolean;
  sessionId?: string;
  runningCount?: number;
  updatedAt: number;
  /** 侧栏 OMC 员工「结束」触发：用于主会话将本批摘要按失败/终止计，而非自然跑完 */
  abortedByUser?: boolean;
  /**
   * 直连批量进度心跳：为 false 时仅更新计数，不清空 `omcDirectBatchInvocationRef`（避免每任务触发一次全量 reset）。
   * 省略或 true 时保持原行为（批开始时清空）。
   */
  resetInvocationUi?: boolean;
  /** 直连批量：任务总数 */
  directBatchTaskTotal?: number;
  /** 直连批量：已结束任务数（成功+失败累计） */
  directBatchTaskFinished?: number;
  /** 直连批量：当前配置的 Claude Code oneshot 并发路数（与 Rust 侧子进程槽一致） */
  directBatchClaudeCodeSessions?: number;
}

/** 通知入库成功后，请求当前主窗口内「对应该会话」展开底部消息通知面板（见 `wiseNotificationIngest` 可选参数） */
export const SESSION_NOTIFICATION_UI_EVENT_OPEN_PANEL = "wise:open-session-notification-panel";

/** 后台 oneshot + invocation 执行：用于右下角摘要条（不经过主消息列表） */
export const WORKFLOW_UI_EVENT_INVOCATION_STREAM = "wise:invocation-stream";

export interface WorkflowInvocationStreamDetail {
  phase: "started" | "progress" | "complete";
  invocationKey: string;
  sessionId: string;
  repositoryPath: string;
  /** 编排 OMC 与「可执行任务」直连批量 OMC 分流侧栏展示 */
  omcInvocationSource?: "workflow" | "direct_batch";
  taskId?: string;
  /** 可执行任务标题等，供侧栏直连批量列表展示（避免仅显示 task- 前缀 id） */
  taskTitle?: string;
  templateId?: string;
  /** 团队编排 / 后台任务第几轮执行（重试时递增） */
  attempt?: number;
  ownerKind?: "repository";
  ownerRepositoryId?: number;
  ownerRepositoryName?: string;
  ownerRepositoryPath?: string;
  repositoryType?: "frontend" | "backend" | "document";
  stage?: string;
  subagentType?: string;
  lineCount?: number;
  errCount?: number;
  /** 最近一行 stdout 截断预览 */
  previewLine?: string;
  success?: boolean;
  /** 子进程 stdin 侧完整提示词（`executeClaudeCode` 的 prompt）；在 started/complete 上携带，供后台执行详情展示 */
  dispatchPrompt?: string;
  /**
   * 直连批量子进程 stream-json 中的 Claude Code `session_id`（与上方锚点 `sessionId` 即 Wise 标签 id 不同）。
   * 在首行 `system/init`（或带 `session_id` 的流式行）解析到后由 `executeClaudeCodeAndWait` 派发，避免详情抽屉晚于子进程启动订阅事件时拿不到 id。
   */
  subprocessSessionId?: string;
}

/** 请求与 `BackgroundInvocationDock` 绑定的锚点会话打开「后台执行详情」抽屉（与点击「点击查看完整输出」一致） */
export const WORKFLOW_UI_EVENT_OPEN_BACKGROUND_INVOCATION_DRAWER = "wise:open-background-invocation-drawer";

/** `mergeInvocationSnapshotIntoBundle` 写入新快照后广播，便于当前停留的锚点会话标签热更新列表（如直连批量 OMC 不落流式事件） */
export const WORKFLOW_UI_EVENT_BACKGROUND_INVOCATION_BUNDLE_CHANGED = "wise:background-invocation-bundle-changed";

export interface BackgroundInvocationBundleChangedDetail {
  sessionId: string;
  repositoryPath: string;
}

export interface OpenBackgroundInvocationDrawerDetail {
  sessionId: string;
  repositoryPath: string;
  /** 打开后默认选中的后台 invocation */
  preferredInvocationKey?: string;
}

/** Code Review「在会话中修复」：创建/激活会话并执行修复提示词 */
export const WISE_UI_EVENT_CODE_REVIEW_FIX = "wise:code-review-fix";

export interface CodeReviewFixDetail {
  repositoryPath: string;
  repositoryName?: string;
  prompt: string;
}

export function requestCodeReviewFix(detail: CodeReviewFixDetail): void {
  const repositoryPath = detail.repositoryPath.trim();
  const prompt = detail.prompt.trim();
  if (!repositoryPath || !prompt) return;
  window.dispatchEvent(
    new CustomEvent<CodeReviewFixDetail>(WISE_UI_EVENT_CODE_REVIEW_FIX, {
      detail: {
        repositoryPath,
        repositoryName: detail.repositoryName?.trim() || undefined,
        prompt,
      },
    }),
  );
}

/** 打开全局代码审查抽屉（Git / Automation / 推送门闸共用） */
export const WISE_UI_EVENT_OPEN_CODE_REVIEW = "wise:open-code-review";

export type CodeReviewFocusFinding = {
  path: string;
  line?: number | null;
};

export interface OpenCodeReviewDetail {
  repositoryPath: string;
  repositoryName?: string;
  executionEngine?: string | null;
  autoStart?: boolean;
  initialScope?: import("../types/codeReview").CodeReviewScope;
  /** 初始基准分支或提交 SHA（用于相对分支或指定提交评审） */
  initialBaseRef?: string | null;
  /** 已有审查结果（例如推送门闸刚跑完） */
  seededRun?: import("../types/codeReview").CodeReviewRun | null;
  /** 打开后滚动并高亮对应 finding（编辑器 glyph 点击） */
  focusFinding?: CodeReviewFocusFinding | null;
}

export function openCodeReviewDrawer(detail: OpenCodeReviewDetail): void {
  const repositoryPath = detail.repositoryPath.trim();
  if (!repositoryPath) return;
  const focusPath = detail.focusFinding?.path?.trim() ?? "";
  window.dispatchEvent(
    new CustomEvent<OpenCodeReviewDetail>(WISE_UI_EVENT_OPEN_CODE_REVIEW, {
      detail: {
        repositoryPath,
        repositoryName: detail.repositoryName?.trim() || undefined,
        executionEngine: detail.executionEngine,
        autoStart: detail.autoStart,
        initialScope: detail.initialScope,
        initialBaseRef: detail.initialBaseRef?.trim() || null,
        seededRun: detail.seededRun ?? null,
        focusFinding: focusPath
          ? {
              path: focusPath,
              line: detail.focusFinding?.line ?? null,
            }
          : null,
      },
    }),
  );
}
