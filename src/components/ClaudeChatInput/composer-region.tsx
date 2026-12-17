import { trimComposerPaste } from "./composerPaste";
import { takePendingSelections } from "../../services/messageSelectionActions";
import { isTauri } from "@tauri-apps/api/core";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { prepareComposerBrowserFile, prepareComposerFilePath, type ComposerFileAttachment } from "../../services/composerFileAttachments";
import { updateComposerFooterLayout } from "./composerFooterLayout";
import { handleComposerTabKeyDown } from "./composerSteering";
import { composerNextPrompt } from "./composerNextPrompt";
import { useCodexPersistentSession } from "../../hooks/useCodexPersistentSession";
import { resolveSessionSteeringTarget, sendSessionSteering } from "../../services/sessionSteering";
import { useComposerModelSelection } from "../../hooks/useComposerModelSelection";
import { createComposerSendScope, requireComposerDispatchAccepted } from "./composerSendScope";
import {
  useRef,
  useState,
  useCallback,
  useMemo,
  useEffect,
  useLayoutEffect,
  useSyncExternalStore,
  cloneElement,
  isValidElement,
  type CSSProperties,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { HoverHint } from "../shared/HoverHint";
import "@douyinfe/semi-ui/lib/es/_base/base.css";
import { AIChatInput, ConfigProvider as SemiConfigProvider } from "@douyinfe/semi-ui";
import semiLocaleZhCN from "@douyinfe/semi-ui/lib/es/locale/source/zh_CN";
import "./composer-semi-tokens.css";
import type { Content } from "@douyinfe/semi-ui/lib/es/aiChatInput/interface";
import type { BeforeUploadProps } from "@douyinfe/semi-ui/lib/es/upload/interface";
import type { ClaudeSessionConnectionKind } from "../../constants/claudeConnection";
import type {
  ClaudeComposerExecuteBubbleOptions,
  ClaudeSession,
  ContextItem,
  EmployeeItem,
  ImageAttachmentPart,
  TodoItem,
  QuestionRequest,
  PermissionRequest,
  PendingExecutionTask,
  Prompt,
  ProjectItem,
  Repository,
  SessionExecutionEngine,
} from "../../types";
import { PromptProvider, clearPromptContextSessionKey, usePrompt } from "./prompt-context";
import { useComposerImageDraft } from "../../stores/composerImageDraftStore";
import { createComposerTriggerStore } from "./slash-trigger";
import type { ComposerPlainSurface } from "./slash-popover";
import {
  buildComposerAtPathMentionsInsertion,
  contentsToPlain,
  detectAtSlashTrigger,
  ensureSpaceAfterAtInsert,
  isAtSlashTriggerSuppressedByPaste,
  PASTE_TRIGGER_SUPPRESS_MS,
  promptToDisplayPlain,
  normalizeComposerEditorPlain,
  singleTextPrompt,
  insertPlainAt,
} from "./composer-plain-utils";
import {
  focusComposerAtPlainOffset,
  getComposerEditorCaretRectAtPlainOffset,
  resolveComposerProseMirrorView,
  type ComposerProseMirrorEditor,
} from "./composer-trigger-anchor";
import { ContextItems } from "./context-items";
import { ComposerSlashPopover } from "./slash-popover";
import { composerTokenHighlightExtensions } from "./composerTokenHighlightExtension";
import { syncComposerHighlightMarksOnEditor } from "./composerTokenHighlight";
import { shouldSkipStaleComposerSetContent } from "./composerSetContentGuard";
import { isActiveImeCompositionEvent, isImeComposingKeyEvent } from "./composerImeGuard";
import { debounce } from "../../utils/debounce";
import { useAtMentionDefaultTarget } from "../../hooks/useAtMentionDefaultTarget";
import { useAtMentionShortcuts } from "../../hooks/useAtMentionShortcuts";
import { useHudOverlaySelectOpen } from "../../hooks/useHudOverlaySelectOpen";
import { resolveComposerCommonPhraseAction } from "../../constants/composerCommonPhrase";
import type { ComposerCommonPhrase } from "../../constants/composerCommonPhrase";
import {
  WISE_UI_EVENT_APPLY_COMPOSER_COMMON_PHRASE,
  type ApplyComposerCommonPhraseDetail,
} from "../../constants/composerCommonPhraseEvents";
import { useComposerCommonPhrases } from "../../hooks/useComposerCommonPhrases";
import { useComposerDefaultInstruction } from "../../hooks/useComposerDefaultInstruction";
import { useWiseComposerFooterChromeVisibility } from "../../hooks/useWiseComposerFooterChromeVisibility";
import { applyComposerCommonPhraseToSurface } from "../../utils/applyComposerCommonPhrase";
import { chordMatchesKeyboardEvent } from "../../utils/atMentionShortcutChord";
import { isWiseAppFocused } from "../../utils/isWiseAppFocused";
import {
  clearComposerInteraction,
  markComposerFocused,
  markComposerInteraction,
  markComposerComposing,
  isComposerInteractionActive,
  subscribeComposerInteraction,
} from "../../stores/composerInteractionGate";
import {
  requestComposerRefocus,
  consumeComposerRefocus,
  subscribeComposerRefocus,
  getComposerRefocusSnapshot,
} from "../../stores/composerRefocusStore";
import {
  isMainThreadCongested,
  subscribeMainThreadCongestion,
} from "../../stores/mainThreadCongestionStore";
import { sessionContextRefreshFingerprint } from "../../utils/sessionContextRefreshFingerprint";
import {
  collectClipboardImageFiles,
  isImageFile,
} from "../../utils/collectClipboardImageFiles";
import { ImageThumbnails } from "./attachment-manager";
import { QuestionDock } from "./dock/question-dock";
import { PermissionDock } from "./dock/permission-dock";
import { FollowupDock } from "./dock/followup-dock";

import { RevertDock } from "./dock/revert-dock";
import {
  DEFAULT_COLLAB_COMPOSER_SELECTION,
  decideCollabComposerIntent,
  dispatchComposerToCollabAgent,
  formatCollabError,
} from "../../services/collaboration";
import {
  getCachedCollabSessionRequirements,
  getCollabComposerAgents,
  refreshCollabSessionRequirements,
  loadCollabComposerAgentsForSend,
} from "../../stores/collabComposerStore";
import { composerArrowShortcut } from "./composerArrowShortcut";
import { addToHistory, promptLength, navigatePromptHistory, canNavigateHistoryAtCursor } from "./prompt-history";
import { Button, Checkbox, message, Popover, Select, Tabs, Tag } from "antd";
import { buildWorkspaceRepositoryFlatSelectOptions } from "../../utils/workspaceRepositoryTreeSelect";
import { HUD_SELECT_BUILTIN_PLACEMENTS, HUD_SELECT_POPUP_ALIGN, hudSelectPopupContainer } from "../../utils/hudSelectPopup";
import { ComposerVoiceSettingsPanel } from "./ComposerVoiceSettingsPanel";
import { ComposerRuntimeSettingsTrigger } from "./ComposerRuntimeSettingsTrigger";
import { ComposerModelPicker } from "./ComposerModelPicker";
import {
  ComposerVoiceDictationBubble,
  type ComposerVoiceBubblePhase,
} from "./ComposerVoiceDictationBubble";
import { useDefaultClaudeConnectionKind } from "../../hooks/useDefaultClaudeConnectionKind";
import { useComposerSpeechLevelMeter } from "../../hooks/useComposerSpeechLevelMeter";
import { useComposerSpeechPipeline } from "../../hooks/useComposerSpeechPipeline";
import { useComposerSpeechPreferences } from "../../hooks/useComposerSpeechPreferences";
import {
  useComposerExecutionBusy,
} from "../../hooks/useComposerExecutionBusy";
import {
  shouldShowActionStopButton,
  shouldShowStopButton,
} from "../../hooks/composerExecutionBusy";
import {
  downloadComposerSherpaModels,
  cancelComposerSherpaDownloadModels,
  getComposerSherpaSpeechCapabilities,
  isComposerSherpaSpeechPlatform,
  listenComposerSherpaModelsStatus,
  type ComposerSherpaSpeechCapabilities,
} from "../../services/composerSherpaSpeech";
import type { ComposerSpeechEngine } from "../../constants/composerSpeech";
import { formatSilenceAutoSendIdleSeconds } from "../../utils/composerSpeechSilenceIdle";
import { logClaudeDrop } from "./drop-debug";
import {
  buildClaudeComposerSendPayload,
  normalizeComposerPlainMain,
  stripComposerAttachedImageSuffix,
} from "../../services/claudeComposerPrompt";
import {
  attachDiskPathsToComposerImages,
  extractComposerAttachmentPathsFromText,
  hydrateComposerImagesForRestore,
} from "../../services/readComposerImage";
import { userMessagePlainTextForDisplay } from "../../utils/claudeChatMessageDisplay";
import { buildCursorComposerSendPayload } from "../../services/cursorComposerPrompt";
import {
  executeComposerLocalSlashCommand,
  composerLocalSlashDispatchesTurn,
  composerLocalSlashPendingMessage,
  parseComposerLocalSlashCommand,
  prepareSlashCommandOutboundForEngine,
  resolveUltracodeToggleDecision,
} from "../../services/composerLocalSlashCommand";
import type { ComposerLocalSlashCommand } from "../../utils/composerLocalSlashCommand";
import { isComposerLocalSlashEligible } from "../../utils/composerLocalSlashCommand";
import {
  resolveComposerSendDefaultInstructionApplied,
  resolveComposerSendDefaultInstructionPrefix,
  resolveTerminalDefaultInstructionForEmployee,
} from "../../utils/resolveEffectiveDefaultInstruction";
import { loadDefaultInstructionResolveContext } from "../../utils/resolveComposerDefaultInstructionOutbound";
import type { DefaultInstructionResolveContext } from "../../utils/resolveComposerDefaultInstructionOutbound";
import { loadSlashCatalog } from "../../services/slashCatalogCache";
import {
  contextPercentToneClassName,
  formatContextStatusHint,
  getContextPercentTone,
  getSessionContextMetrics,
} from "../../services/claudeSessionContext";
import { WISE_CLAUDE_USER_SETTINGS_CHANGED } from "../../services/claudeModelProfiles";
import { getCachedModelProfileStore } from "../../stores/modelProfileStoreCache";
import {
  isBackgroundContextCompactInFlight,
  useBackgroundContextCompactInFlight,
} from "../../stores/backgroundContextCompactStore";
import type { ModelProfileEngine } from "../../types/claudeModelProfile";
import { resolveActiveModelProfileComposerBarLabel } from "../../utils/modelProfileDisplay";
import { promptToLogicalPlainString } from "../../utils/serializeClaudePrompt";
import { getWiseRepositoryFileDragPaths, isWiseRepositoryFileDrag } from "../../utils/repositoryFileDrag";
import { formatClaudeModelLabel } from "../../utils/claudeModel";
import { formatCursorModelLabel } from "../../utils/cursorModel";
import { formatOpencodeModelLabel } from "../../utils/opencodeModel";
import { inferPendingQueueTargetFromPrompt } from "../../utils/pendingQueueExecutor";
import { SESSION_EXECUTION_ENGINE_LABELS } from "../../constants/sessionExecutionEngine";
import { parseExecutionEnvironmentDispatch } from "../../utils/executionEnvironmentDispatch";
import { isOmcMonitorDispatchMentionName } from "../../utils/omcMonitorEmployeeSession";
import { captureScreenshot, screenshotResultToImagePart } from "../../services/screenshot";
import {
  noteComposerScreenshotFocus,
  registerGlobalAtMentionShortcutRecipient,
  registerGlobalFocusComposerRecipient,
  registerGlobalScreenshotRecipient,
} from "../../services/globalScreenshotHotkey";
import {
  noteComposerVoiceDictationFocus,
  registerGlobalVoiceDictationRecipient,
} from "../../services/globalVoiceDictationHotkey";
import { wiseFocusActiveComposerSurface } from "../../services/wiseHud";
import type { ControlRequestStatus } from "../../notifications";
import type { QuestionDockTabSpec } from "../../hooks/useQuestionDockTabs";
import { buildClaudeSessionHoverTitle } from "../../utils/claudeSessionIdTooltip";
import {
  WORKFLOW_UI_EVENT_APPLY_STARTER_PROMPT,
  WORKFLOW_UI_EVENT_APPEND_MONACO_SELECTION_TO_COMPOSER,
  type ApplyMonacoSelectionToComposerDetail,
  type ApplyStarterPromptDetail,
} from "../../constants/workflowUiEvents";
import { extractComposerCodeSelectionRefs } from "./extractComposerCodeSelectionRefs";
import { scheduleInsertComposerCodeSelectionRef } from "./scheduleInsertComposerCodeSelectionRef";
import { AutoApproveBadge } from "./AutoApproveBadge";
import { AntigravityPermissionModeBadge } from "./AntigravityPermissionModeBadge";
import { ClaudePermissionModeBadge } from "./ClaudePermissionModeBadge";
import { CodexPermissionModeBadge } from "./CodexPermissionModeBadge";
import { ComposerWorktreeModeToggle } from "./ComposerWorktreeModeToggle";
import { launchParallelWorktreeTasks } from "../../services/worktreeInbox";
import { ComposerCodexReasoningEffortBadge } from "./ComposerCodexReasoningEffortBadge";
import {
  clearCodexGoalIntent,
  setCodexGoalIntent,
} from "../../stores/codexGoalIntentStore";
import { ComposerClaudeReasoningEffortBadge } from "./ComposerClaudeReasoningEffortBadge";
import { CodexApprovalDock } from "./dock/codex-approval-dock";
import { CodexGoalDock } from "./dock/codex-goal-dock";
import { useCodexApprovalPending } from "../../hooks/useCodexApprovalPending";
import { expandComposerCodeSelectionRefs } from "../../utils/expandComposerCodeSelectionRefs";

function composerSpeechEngineHint(engine: ComposerSpeechEngine | null): string {
  if (engine === "sensevoice") return "SenseVoice 本地听写";
  return "Web Speech 听写";
}

function composerSpeechStopHint(engine: ComposerSpeechEngine | null): string {
  if (engine === "web") return "停止语音听写";
  return "点击停止录音并转写";
}

/** 双栏右侧主会话：输入框底栏在截屏按钮旁选择目标仓库 */
export interface DualPaneComposerRepositoryPickerProps {
  repositories: Repository[];
  projects?: ProjectItem[];
  valueKey: string;
  onSelectRepositoryId: (repositoryId: number) => void;
  onSelectProjectId?: (projectId: string) => void;
}

// ── Inner component (has access to prompt context) ──

/** Shared editor with an external conversation target (e.g. an agent group).
 * File/image preparation, draft recovery, voice and history stay on the existing composer path.
 */
export interface ConversationComposerTarget {
  placeholder?: string;
  onSend: (content: string) => Promise<void>;
  disabled?: boolean;
  footer?: ReactNode;
  insertRequest?: { id: number; text: string } | null;
}

interface ComposerInnerProps {
  conversationTarget?: ConversationComposerTarget;
  session: ClaudeSession;
  gitRepositoryPath?: string;
  /** 当前会话所属仓库 id；提供时常用语走「仓库优先 + 全局兜底」。 */
  repositoryId?: number | null;
  /** 第三参：刚入队的任务（优先）或任务 id；第四参：兜底分发目标（避免 ref 未刷新时回退主会话） */
  onExecute: (
    sessionId: string,
    prompt: string,
    consumePending?: string | PendingExecutionTask,
    dispatchTarget?: {
      targetType: "main" | "employee" | "team";
      targetEmployeeName?: string;
      targetWorkflowId?: string;
      targetWorkflowName?: string;
    },
    executeOptions?: ClaudeComposerExecuteBubbleOptions,
  ) => boolean | void | Promise<boolean | void>;
  onSessionModelChange: (model: string, opts?: { persistDefault?: boolean }) => void;
  onSessionConnectionKindChange?: (kind: ClaudeSessionConnectionKind) => void;
  /**
   * Per-session ultracode setter（composer 顶层 prop）：
   * - `null` → 清除 override（回到 follow global）；
   * - `boolean` → 显式覆盖。
   * 不存在时 composer 不响应 `/ultracode` 拦截。
   */
  onUpdateSessionUltracode?: (next: boolean | null) => void;
  /**
   * Codex RPC 推理强度；写入当前会话并落盘 tabs.json。
   */
  onUpdateSessionCodexReasoningEffort?: (effort: string) => void;
  /**
   * Claude Code 推理强度；写入当前会话并落盘 tabs.json。
   */
  onUpdateSessionClaudeReasoningEffort?: (effort: string) => void;
  /**
   * 全局 ultracode 状态；由顶层注入以避免在 composer 内重复读 store。
   * 未提供时回退到 `false`。
   */
  globalUltracodeEnabled?: boolean;
  sessionExecutionEngine?: SessionExecutionEngine;
  codexAvailable?: boolean;
  cursorAvailable?: boolean;
  opencodeAvailable?: boolean;
  qoderAvailable?: boolean;
  antigravityAvailable?: boolean;
  deepseekAvailable?: boolean;
  codebuddyAvailable?: boolean;
  onSessionExecutionEngineChange?: (engine: SessionExecutionEngine) => void;
  onOpenExecutionEnvironment?: () => void;
  /** `retractLastUserTurn`：Esc 撤回刚发时从 transcript 去掉本轮 user/assistant 并杀进程 */
  onCancel: (opts?: { retractLastUserTurn?: boolean }) => void;
  /** 强制允许在会话占用中发送（跳过 busy guard 与入队分支），用于运行面板详情 drawer
   *  「继续会话」场景：worker 常处 running，发送应直落 onExecute 而非静默吞或入队。 */
  allowSendWhileBusy?: boolean;
  todos: TodoItem[];
  questionRequest: QuestionRequest | null;
  /** 同一会话内排在当前题之后的 AskUserQuestion 数量 */
  questionRequestQueueLength?: number;
  questionRequestStatus?: ControlRequestStatus | null;
  questionRequestError?: string | null;
  /** 同仓库多标签待确认题聚合（≥1 时在「待你确认」行以 Tabs 展示） */
  questionDockTabs?: QuestionDockTabSpec[];
  permissionRequest: PermissionRequest | null;
  permissionRequestStatus?: ControlRequestStatus | null;
  permissionRequestError?: string | null;
  followupItems: { id: string; text: string }[];
  revertItems: { id: string; text: string }[];
  respondQuestionAt: (ownerSessionId: string, answers: string[], customAnswer?: string) => void;
  dismissQuestionAt: (ownerSessionId: string) => void;
  onRespondToPermission: (response: "allow_once" | "allow_always" | "deny") => void;
  onToggleTodo?: (todoId: string) => void;
  onSendFollowup: (id: string) => void;
  onClearFollowups?: () => void;
  onRestoreRevert: (id: string) => void;
  onClearRevertItems?: () => void;
  /** 发送前写入待执行队列；队列为空且会话空闲时返回新任务行供 onExecute 同 tick 出队，队列非空时仅入队尾由上层按序派发 */
  onDispatchExecutionEnvironment?: (input: {
    prompt: string;
    userBubblePrompt?: string;
    defaultInstructionApplied?: string;
  }) => void | Promise<void>;
  /** `@仓库` 派发：命中时在目标仓库下新建会话。返回 true 表示已接管。 */
  onDispatchRepositoryMention?: (input: {
    prompt: string;
    userBubblePrompt?: string;
    defaultInstructionApplied?: string;
  }) => boolean;
  onEnqueueAsPendingTask?: (payload: {
    promptText: string;
    executorLabel: string;
    targetType: "main" | "employee" | "team";
    targetEmployeeName?: string;
    targetWorkflowId?: string;
    targetWorkflowName?: string;
    executeBubbleOptions?: ClaudeComposerExecuteBubbleOptions;
  }) => PendingExecutionTask;
  employeeMentions?: Array<{ id: string; name: string }>;
  teamMentions?: Array<{ id: string; name: string }>;
  projectRoleTagOptions?: ReadonlyArray<import("../../utils/projectRoleTagOptions").RoleTagOption>;
  projectRepositoryMentionOptions?: ReadonlyArray<
    import("../../utils/projectRoleTagOptions").RepositoryMentionOption
  >;
  hideEmployeesInAtMode?: boolean;
  onTrackSendFlow?: (entry: {
    sessionId: string;
    composerText: string;
    outboundText: string;
    nodes: Array<{ label: string; timestamp: number; detail?: string }>;
  }) => void;
  /** 用于跳过 OMC 绑定员工药丸（含 agentType omc 的自定义名），避免与真人 @ 派发串扰 */
  employeesForDispatchRoute?: readonly EmployeeItem[];
  /** 本次发送前待执行队列已有条数；>0 时空闲发送只入队尾，由 ClaudeChat 按序自动派发 */
  pendingExecutionTaskCount?: number;
  /** 双栏右侧：截屏按钮右侧展示仓库选择 */
  dualPaneRepositoryPicker?: DualPaneComposerRepositoryPickerProps;
  /** 本地 `/plugin` 命令结果写入会话系统消息 */
  onAppendSystemMessage?: (sessionId: string, text: string) => void;
  /** 本地斜杠命令保留用户输入气泡 */
  onAppendUserMessage?: (sessionId: string, text: string) => void;
  /** 本地斜杠：/compact */
  onCompactSessionHistory?: (sessionId: string, prompt?: string) => void | Promise<void>;
  onClearSessionHistory?: (sessionId: string) => void | Promise<void>;
  /** 本地斜杠：/new */
  onCreateNewSession?: () => void | Promise<void>;
  paneIndex?: number;
  paneCount?: import("../../constants/mainLayoutWidths").PaneCount;
  paneRuntimeOverride?: import("../../types/paneRuntimeOverride").PaneRuntimeOverride | null;
  onUpdatePaneRuntimeOverride?: (
    paneIndex: number,
    patch: Partial<import("../../types/paneRuntimeOverride").PaneRuntimeOverride>,
  ) => void;
  /** 右栏紧凑模式：隐藏常用语按钮，并把执行环境 / 模型切换压成只渲染图标。
   * 不影响 `composerFooterChrome` 的全局配置（中栏依旧按用户偏好显示）。
   * 多屏（`paneCount > 1`）同样强制仅图标，与紧凑模式一致。 */
  compactFooterChrome?: boolean;
  /** HUD 胶囊：隐藏附件/常用语；仓库与运行时在条左侧，发送/退出走 trailing。 */
  hudChrome?: boolean;
  hudLeadingActions?: ReactNode;
  /** HUD：位于发送按钮左侧的紧凑操作。 */
  hudBeforeSendActions?: ReactNode;
  hudTrailingActions?: ReactNode;
  onHudOverlayChange?: (open: boolean) => void;
  onHudImagePreviewChange?: (image: ImageAttachmentPart | null) => void;
}

interface LastSentComposerDraft {
  prompt: Prompt;
  images: ImageAttachmentPart[];
  contextItems: ContextItem[];
}

function isNativeFileDrag(e: React.DragEvent): boolean {
  if ([...e.dataTransfer.types].includes("Files")) return true;
  return Boolean(e.dataTransfer.items && [...e.dataTransfer.items].some((it) => it.kind === "file"));
}

function isComposerFileLikeDrag(e: React.DragEvent): boolean {
  return isNativeFileDrag(e) || isWiseRepositoryFileDrag(e);
}

function resolveAtSlashTriggerAnchorRect(
  aiChat: InstanceType<typeof AIChatInput> | null,
  shell: HTMLDivElement | null,
  triggerStart: number,
): DOMRect | null {
  const rawEd = aiChat?.getEditor?.();
  const view = resolveComposerProseMirrorView(rawEd);
  if (
    view &&
    rawEd &&
    typeof rawEd === "object" &&
    "state" in rawEd &&
    (rawEd as ComposerProseMirrorEditor).state?.doc
  ) {
    const caret = getComposerEditorCaretRectAtPlainOffset(
      { state: (rawEd as ComposerProseMirrorEditor).state, view },
      triggerStart,
    );
    if (caret) return caret;
  }
  return shell?.getBoundingClientRect() ?? null;
}

function dedupeComposerImages(images: ImageAttachmentPart[]): ImageAttachmentPart[] {
  const seen = new Set<string>();
  const out: ImageAttachmentPart[] = [];
  for (const img of images) {
    const key = img.id.trim() || img.dataUrl || img.diskPath?.trim() || "";
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(img);
  }
  return out;
}

/**
 * Semi AIChatInput 底层 Tiptap 的 setContent 会丢掉段落末尾的普通空格，导致 @ 补全后视觉上没有分隔。
 * 若目标纯文本应以空格结尾而编辑器当前文本末尾无空白，则在文档末尾再插入一个空格。
 */
function repairTiptapTrailingSpaceIfNeeded(
  aiChat: InstanceType<typeof AIChatInput> | null,
  plainThatShouldEndWithSpace: string,
): void {
  if (!aiChat || plainThatShouldEndWithSpace.length === 0 || !plainThatShouldEndWithSpace.endsWith(" ")) return;
  const ed = aiChat.getEditor?.() as
    | {
        getText?: (opts?: { blockSeparator?: string }) => string;
        chain?: () => {
          focus?: (pos?: string) => { insertContent?: (v: string) => { run?: () => void } };
        };
      }
    | undefined;
  if (!ed?.getText || !ed.chain) return;
  let docText = "";
  try {
    docText = ed.getText({ blockSeparator: "\n" }) ?? "";
  } catch {
    return;
  }
  if (docText.length > 0 && !/\s$/u.test(docText)) {
    ed.chain()?.focus?.("end")?.insertContent?.(" ")?.run?.();
  }
}

function isProseMirrorFocused(shell: HTMLElement | null): boolean {
  if (!shell) return false;
  const pm = shell.querySelector(".ProseMirror");
  if (!pm) return false;
  const ae = document.activeElement;
  return ae === pm || (ae instanceof Node && pm.contains(ae));
}

/** 焦点误落在底栏按钮或消息滚动区时，把空格还回编辑器。 */
function refocusComposerAndInsertSpace(aiChat: InstanceType<typeof AIChatInput> | null): void {
  const ed = aiChat?.getEditor?.() as
    | {
        chain?: () => {
          focus: (pos?: string) => { insertContent: (v: string) => { run: () => void } };
        };
      }
    | undefined;
  if (ed?.chain) {
    try {
      ed.chain().focus("end").insertContent(" ").run();
      return;
    } catch {
      /* fall through */
    }
  }
  aiChat?.focusEditor?.("end");
}

const SAFE_AI_CHAT_SET_CONTENT_MAX_FRAMES = 48;
const COMPOSER_PROMPT_SYNC_DEBOUNCE_MS = 100;

const SEMI_COMPOSER_TOKEN_HIGHLIGHT_EXTENSIONS = composerTokenHighlightExtensions;

type ScheduleSafeAiChatSetContentOptions = {
  isEditorFocused?: () => boolean;
  /** editor 在帧上限内始终未就绪时调用：让调用方释放因 onAfterSet 未触发而卡住的 ref。 */
  onGiveUp?: () => void;
  /** 会话切换等场景令在途 rAF tick 提前作废：stale 时直接 return（不调 onGiveUp / settle，
   *  会话切换 effect 已清理 ref 与 pending），不再 setContent。 */
  isStale?: () => boolean;
};

function readSemiEditorPlain(
  ed: { getText?: (opts?: { blockSeparator?: string }) => string } | null | undefined,
): string {
  if (!ed?.getText) return "";
  try {
    return normalizeComposerEditorPlain(ed.getText({ blockSeparator: "\n" }) ?? "");
  } catch {
    return "";
  }
}

/**
 * Semi `AIChatInput` 的 ref `setContent` 在 Tiptap 未挂载时会抛错：`adapter.setContent` 直接访问 `this.editor.commands`，
 * 未对 `this.editor` 做空判断（与 `focusEditor` 不同）。在 editor 就绪前用 rAF 重试，避免首帧 / 嵌入条切换时崩溃。
 */
function scheduleSafeAiChatSetContent(
  resolveAiChat: () => InstanceType<typeof AIChatInput> | null,
  content: string,
  onAfterSet?: () => void,
  options?: ScheduleSafeAiChatSetContentOptions,
): void {
  const attempt = (): boolean => {
    const ai = resolveAiChat();
    const ed = ai?.getEditor?.();
    if (!ai || !ed) return false;
    const editorPlain = readSemiEditorPlain(ed);
    if (
      shouldSkipStaleComposerSetContent(
        editorPlain,
        content,
        options?.isEditorFocused?.() ?? false,
      )
    ) {
      syncComposerHighlightMarksOnEditor(ed);
      onAfterSet?.();
      return true;
    }
    try {
      ai.setContent(content);
    } catch {
      return false;
    }
    syncComposerHighlightMarksOnEditor(ed);
    onAfterSet?.();
    return true;
  };
  if (attempt()) return;
  let frames = 0;
  const tick = (): void => {
    // 会话切换后旧 session 的在途 rAF 仍会回调：stale 时直接退出，避免把旧 prompt 写进新 session 编辑器。
    // 不调 onGiveUp / settle：会话切换 effect 已归零 pendingSetContentRef 并清理 composerResettingRef 等
    // 调用方 ref；此处 settle 反而会把新 session 刚 schedule 的 pending 计数错误归零，致新会话 canSend 提前翻 true。
    if (options?.isStale?.()) {
      return;
    }
    if (attempt()) return;
    frames += 1;
    if (frames >= SAFE_AI_CHAT_SET_CONTENT_MAX_FRAMES) {
      // editor 始终未就绪：onAfterSet 不会触发，通知调用方释放因 pending/setting 卡住的 ref。
      options?.onGiveUp?.();
      return;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/** Esc 目标：事件 target 或当前焦点在根内即视为「在输入区」——避免焦点落在 Semi 内部节点时 contains 漏判。 */
function isEscapeTargetInsideComposerRoot(root: HTMLElement | null, eventTarget: EventTarget | null): boolean {
  if (!root) return false;
  if (eventTarget instanceof Node && root.contains(eventTarget)) return true;
  const ae = document.activeElement;
  if (ae instanceof Node && root.contains(ae)) return true;
  return false;
}

/** Semi AIChatInput 底层 Tiptap 含 UndoRedo；成功时与 Ctrl+Z 共用同一撤销栈。 */
function tryComposerTiptapUndo(aiChat: InstanceType<typeof AIChatInput> | null): boolean {
  const ed = aiChat?.getEditor?.() as
    | {
        can?: () => { undo: () => boolean };
        chain?: () => { focus: () => { undo: () => { run: () => void } } };
      }
    | undefined
    | null;
  if (!ed?.can || !ed.chain) return false;
  try {
    if (ed.can().undo() !== true) return false;
    ed.chain().focus().undo().run();
    return true;
  } catch {
    /* Tiptap 未就绪或扩展未加载 */
  }
  return false;
}

function mapSessionStatus(status: ClaudeSession["status"]): string {
  if (status === "running") return "运行中";
  if (status === "connecting") return "连接中";
  if (status === "completed") return "已完成";
  if (status === "cancelled") return "已取消";
  if (status === "error") return "异常";
  return "空闲";
}

function formatSessionDuration(createdAt: number): string {
  const diff = Math.max(0, Date.now() - createdAt);
  const totalSeconds = Math.floor(diff / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

function ComposerInner({
  session,
  gitRepositoryPath,
  repositoryId,
  onExecute,
  onSessionModelChange,
  onSessionConnectionKindChange,
  onUpdateSessionUltracode,
  onUpdateSessionCodexReasoningEffort,
  onUpdateSessionClaudeReasoningEffort,
  globalUltracodeEnabled = false,
  allowSendWhileBusy,
  sessionExecutionEngine = "claude",
  codexAvailable = true,
  cursorAvailable = true,
  opencodeAvailable = false,
  qoderAvailable = false,
  antigravityAvailable = false,
  deepseekAvailable = false,
  codebuddyAvailable = false,
  onSessionExecutionEngineChange,
  onOpenExecutionEnvironment,
  onCancel: _onCancel,
  questionRequest,
  questionRequestQueueLength = 0,
  questionRequestStatus,
  questionRequestError,
  questionDockTabs = [],
  permissionRequest,
  permissionRequestStatus,
  permissionRequestError,
  followupItems,
  revertItems,
  respondQuestionAt,
  dismissQuestionAt,
  onRespondToPermission,
  onSendFollowup,
  onClearFollowups,
  onRestoreRevert,
  onClearRevertItems,
  onDispatchExecutionEnvironment,
  onDispatchRepositoryMention,
  onEnqueueAsPendingTask,
  employeeMentions = [],
  teamMentions = [],
  projectRoleTagOptions = [],
  projectRepositoryMentionOptions = [],
  hideEmployeesInAtMode = false,
  onTrackSendFlow,
  employeesForDispatchRoute,
  pendingExecutionTaskCount = 0,
  dualPaneRepositoryPicker,
  onAppendSystemMessage,
  onAppendUserMessage,
  onCompactSessionHistory,
  onClearSessionHistory,
  onCreateNewSession,
  paneIndex = 0,
  paneCount = 1,
  paneRuntimeOverride = null,
  onUpdatePaneRuntimeOverride,
  compactFooterChrome = false,
  hudChrome = false,
  hudLeadingActions,
  hudBeforeSendActions,
  hudTrailingActions,
  onHudOverlayChange,
  onHudImagePreviewChange,
  conversationTarget,
}: ComposerInnerProps) {
  const composerFooterChrome = useWiseComposerFooterChromeVisibility();
  /** 含题卡/待办/底栏等整块输入 chrome，用于 Esc 命中判定（仅 shellRef 会漏掉模型选择、停止等） */
  const composerEscapeRootRef = useRef<HTMLDivElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const aiChatRef = useRef<InstanceType<typeof AIChatInput> | null>(null);
  /** Semi Tiptap 在首帧 commit 时会 emit onContentChange；延迟挂载 AIChatInput 避免「未挂载就 setState」。 */
  const semiEditorReadyRef = useRef(false);
  const [semiEditorReady, setSemiEditorReady] = useState(false);
  useEffect(() => {
    semiEditorReadyRef.current = true;
    setSemiEditorReady(true);
    return () => {
      semiEditorReadyRef.current = false;
      setSemiEditorReady(false);
    };
  }, []);
  useLayoutEffect(() => {
    const root = composerEscapeRootRef.current;
    if (!root || hudChrome) return;
    let measureRaf: number | null = null;
    const measureNow = () => {
      measureRaf = null;
      updateComposerFooterLayout(root);
    };
    const scheduleMeasure = () => {
      if (measureRaf !== null) return;
      measureRaf = window.requestAnimationFrame(measureNow);
    };
    measureNow();
    let lastObservedWidth = Math.round(root.getBoundingClientRect().width);
    const resizeObserver = new ResizeObserver((entries) => {
      const nextWidth = Math.round(
        entries[0]?.contentRect.width ?? root.getBoundingClientRect().width,
      );
      if (nextWidth === lastObservedWidth) return;
      lastObservedWidth = nextWidth;
      scheduleMeasure();
    });
    resizeObserver.observe(root);
    // 编辑器延迟挂载、模型/环境/权限名称和工具按钮变化时也重新测量；
    // 跳过编辑器正文、语音波形气泡及底栏外面板变更，避免打字或状态动画触发同步回流。
    const mutationObserver = new MutationObserver((records) => {
      const footer = root.querySelector(".semi-aiChatInput-footer");
      for (let i = 0; i < records.length; i += 1) {
        const target = records[i]!.target;
        const el = target instanceof Element ? target : target.parentElement;
        if (el?.closest(".ProseMirror, .semi-aiChatInput-editor, .app-voice-bubble")) {
          continue;
        }
        if (footer && el && !el.closest(".semi-aiChatInput-footer") && !el.contains(footer)) {
          continue;
        }
        scheduleMeasure();
        return;
      }
    });
    mutationObserver.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      if (measureRaf !== null) {
        window.cancelAnimationFrame(measureRaf);
      }
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      root.removeAttribute("data-footer-labels-compact");
    };
  }, [hudChrome, paneCount, semiEditorReady]);
  const plainSurfaceRef = useRef<ComposerPlainSurface | null>(null);
  const lastEditorPlainRef = useRef("");
  const ignoreNextContentSyncRef = useRef(false);
  const skipContentSyncRemainingRef = useRef(0);
  /** 文件树/附件程序化插入 @路径后：吞掉当次 onContentChange 的 at-trigger，避免打开文件搜索面板。 */
  const suppressAtTriggerAfterMentionInsertRef = useRef(false);
  /** 文本粘贴后抑制 @ / 指令触发的截止时间戳（Date.now）。粘贴的邮箱/路径/单斜杠不应误开弹出面板或文件搜索。 */
  const suppressTriggerAfterPasteUntilRef = useRef(0);
  const composerSendInFlightRef = useRef(false);
  const attachmentImportsRef = useRef(0);
  /** 会话切换 generation token：每次切换 bump，在途 rAF setContent tick 据此判 stale 提前作废。 */
  const composerSessionGenerationRef = useRef(0);
  /** 正在异步写入 Tiptap 的 setContent 任务数：>0 时 React 与 Tiptap 不一致，syncCanSendComposer 必须把 canSend 钉为 false，
   *  避免 Semi Foundation.handleSend 在 Tiptap 仍空时按 props.canSend=true 静默吞 Enter。 */
  const pendingSetContentRef = useRef(0);
  /** clearComposerSurfaceSync 进行中：Tiptap 的 onContentChange 不应回流改 React 状态，否则会被 setContent("") 异步清空回调污染。 */
  const composerResettingRef = useRef(false);
  /** macOS WKWebView 输入法组合态及刚结束时间戳，用于拦截候选确认时的误发送。 */
  const imeCompositionStateRef = useRef({ composing: false, lastCompositionEndAt: 0 });
  const cursorRef = useRef(0);
  const dragOverLoggedRef = useRef(false);
  /** 权限/追问 dock 是否待处理：发送后重聚焦 effect 据此让出焦点给弹窗。值在渲染体回填。 */
  const showQuestionChromeRef = useRef(false);
  const showPermissionChromeRef = useRef(false);
  const showCodexApprovalChromeRef = useRef(false);
  const { pending: codexApprovalPending, respond: respondCodexApprovalDecision } =
    useCodexApprovalPending(session.id);
  const isCodexEngineFamily =
    sessionExecutionEngine === "codex" || sessionExecutionEngine === "codex-rpc";
  const isClaudeEngine = sessionExecutionEngine === "claude";
  const isAntigravityEngine = sessionExecutionEngine === "antigravity";
  const { target: atMentionDefaultTarget, save: saveAtMentionDefaultTarget } =
    useAtMentionDefaultTarget();
  const { bindings: atMentionShortcutBindings, saveForTarget: saveAtMentionShortcutForTarget } =
    useAtMentionShortcuts();
  const atMentionShortcutHints = useMemo(() => Object.fromEntries(
    atMentionShortcutBindings.map(binding => [binding.targetKey, binding.displayKeys]),
  ), [atMentionShortcutBindings]);
  const {
    bindings: composerCommonPhraseBindings,
  } = useComposerCommonPhrases({ repositoryId });
  const {
    text: composerDefaultInstruction,
  } = useComposerDefaultInstruction(paneIndex);
  useEffect(() => {
    void loadSlashCatalog(session.repositoryPath?.trim() || null, {
      executionEngine: sessionExecutionEngine,
    });
  }, [session.repositoryPath, composerDefaultInstruction, sessionExecutionEngine]);
  const [triggers] = useState(createComposerTriggerStore);
  const triggerMode = useSyncExternalStore(triggers.subscribe, triggers.getMode, triggers.getMode);
  const hudRepoSelect = useHudOverlaySelectOpen(hudChrome);
  const [dragOverNativeFiles, setDragOverNativeFiles] = useState(false);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [worktreeMode, setWorktreeMode] = useState(false);
  const isCursorEngine = sessionExecutionEngine === "cursor";
  const isOpencodeEngine = sessionExecutionEngine === "opencode";
  const isSelectOnlyEngine = isCursorEngine || isOpencodeEngine;
  const [model, setModel] = useComposerModelSelection(
    session.id, sessionExecutionEngine, session.model,
  );
  const [profileStoreRevision, setProfileStoreRevision] = useState(0);
  const profileEngineForPicker: ModelProfileEngine | null = isSelectOnlyEngine
    ? null
    : sessionExecutionEngine === "codex"
      ? "codex"
      : "claude";
  const defaultConnectionKind = useDefaultClaudeConnectionKind();
  const lastSentDraftRef = useRef<LastSentComposerDraft | null>(null);
  /** 发送成功后、输入区为空时按 Esc 可恢复的草稿（与占位符「Esc 撤销」一致；开始新输入后自动失效） */
  const postSendEscUndoRef = useRef<LastSentComposerDraft | null>(null);
  /** 上键浏览历史前暂存的当前草稿（下键回到 index -1 时恢复） */
  const promptHistorySavedRef = useRef<{ prompt: Prompt; images: ImageAttachmentPart[] } | null>(null);

  const dockTabs = questionDockTabs ?? [];
  const useAggregatedQuestionDock = dockTabs.length >= 1;
  const [activeQuestionTabKey, setActiveQuestionTabKey] = useState("");
  const dockTabsSig = dockTabs.map((t) => t.tabKey).join("|");
  useEffect(() => {
    if (dockTabs.length === 0) {
      setActiveQuestionTabKey("");
      return;
    }
    setActiveQuestionTabKey((k) => (k && dockTabs.some((t) => t.tabKey === k) ? k : dockTabs[0]!.tabKey));
  }, [dockTabsSig, dockTabs.length]);

  const activeQuestionDockTab = useMemo(
    () => dockTabs.find((t) => t.tabKey === activeQuestionTabKey) ?? dockTabs[0] ?? null,
    [dockTabs, activeQuestionTabKey],
  );

  const { prompt, contextItems, set, reset, contextAdd, draftBucketKey } = usePrompt();

  const displayPlain = useMemo(() => promptToDisplayPlain(prompt), [prompt]);
  const contextItemsRef = useRef(contextItems);
  contextItemsRef.current = contextItems;
  // 待发图片与正文同桶：本组件会因布局重建（1 屏 ↔ 多屏切换）整棵卸载，
  // 附件不能随实例销毁，否则用户贴好的截图会在切屏后消失。
  const [images, setImages] = useComposerImageDraft(draftBucketKey);
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const setImagesRef = useRef(setImages);
  setImagesRef.current = setImages;
  const canSendComposerRef = useRef(false);
  const [canSendComposer, setCanSendComposer] = useState(false);
  const debouncedPromptSyncRef = useRef(
    debounce((plain: string, cursorPos: number) => {
      set(singleTextPrompt(plain), cursorPos);
    }, COMPOSER_PROMPT_SYNC_DEBOUNCE_MS),
  );

  useEffect(() => {
    debouncedPromptSyncRef.current.cancel();
    debouncedPromptSyncRef.current = debounce((plain: string, cursorPos: number) => {
      set(singleTextPrompt(plain), cursorPos);
    }, COMPOSER_PROMPT_SYNC_DEBOUNCE_MS);
    return () => {
      debouncedPromptSyncRef.current.flush();
    };
  }, [set]);

  const syncCanSendComposer = useCallback((plain: string) => {
    // 打字常态（有文本/图片/上下文）下直接判可发送，跳过对整篇 Tiptap doc 的 pill 遍历，
    // 避免每次按键 O(n) 全量扫描。仅当三者皆空时才需提取 code-selection pill 判断。
    //
    // 加固：pending setContent 期间（rAF 异步把 React prompt 写进 Tiptap 之前的窗口），
    // 必须把 canSend 钉为 false。否则 Semi Foundation.handleSend 在 Tiptap 仍空时
    // 会按 props.canSend=true 调 _adapter.notifyMessageSend，而 Tiptap 拿到的 contents 为空，
    // 表现为"按了 Enter 没反应"。
    if (pendingSetContentRef.current > 0) {
      if (canSendComposerRef.current !== false) {
        canSendComposerRef.current = false;
        setCanSendComposer(false);
      }
      return;
    }
    const hasText = plain.trim().length > 0;
    const hasImages = imagesRef.current.length > 0;
    const hasContext = contextItemsRef.current.length > 0;
    const active =
      hasText ||
      hasImages ||
      hasContext ||
      extractComposerCodeSelectionRefs(aiChatRef.current?.getEditor?.()).length > 0;
    if (active === canSendComposerRef.current) return;
    canSendComposerRef.current = active;
    setCanSendComposer(active);
  }, []);

  const scheduleComposerSetContent = useCallback(
    (plain: string, onAfterSet?: () => void, onGiveUp?: () => void) => {
      const normalized = normalizeComposerEditorPlain(plain);
      pendingSetContentRef.current += 1;
      // 立刻把 canSend 钉为 false（异步写入完成前 React 与 Tiptap 不一致）
      if (canSendComposerRef.current !== false) {
        canSendComposerRef.current = false;
        setCanSendComposer(false);
      }
      // 捕获本次派发的 generation：会话切换会 bump generation，在途 rAF tick 据此判 stale 提前作废。
      const myGen = composerSessionGenerationRef.current;
      // settle：成功与放弃都必须执行（归零 pending，否则 syncCanSendComposer 永远把 canSend 钉 false）。
      // 入参 `plain` 是调用方期望写入 Tiptap 的目标文本；Tiptap 实际读出的 `actual` 可能因行尾空格
      // 修复、零宽字符规范化等丢字符（粘贴后即触发"按钮变灰"的根因），故 canSend 必须基于 plain 兜底，
      // 不能完全依赖 actual。
      const settle = () => {
        pendingSetContentRef.current = Math.max(0, pendingSetContentRef.current - 1);
        syncCanSendComposer(plain);
      };
      scheduleSafeAiChatSetContent(
        () => aiChatRef.current,
        normalized,
        () => {
          const actual = readSemiEditorPlain(aiChatRef.current?.getEditor?.());
          // lastEditorPlainRef 仍记录 Tiptap 实际 doc：键入/回车从 Tiptap 读，避免读到过期 React 值。
          // actual 为空时（清空场景）保留 plain，让下一帧 onContentChange 重新同步。
          if (actual || !normalized) lastEditorPlainRef.current = actual;
          settle();
          // 主动归零 ignoreNextContentSyncRef：setContent 完成（或 shouldSkipStaleComposerSetContent
          // 判定 skip 未实际写入）后，防回流使命已结束。正常路径下 onContentChange 已在 setContent
          // 同步栈内消耗过它；但若回流被 composerResettingRef 拦截（clearComposerSurfaceSync 清空
          // 发送），或 setContent 被 skip（setPlainAndCursor / @补全插入等，editor 已有目标内容未触发
          // onContentChange），它不会被被动消耗而残留 -> 吞掉下一次用户 paste/输入的单次
          // onContentChange -> canSend 不翻（按钮灰）或漏发 paste 内容。在此统一归零，所有调用方
          // 自动受益，无需逐个设值点处理。
          ignoreNextContentSyncRef.current = false;
          // 兜底二次 sync：粘贴 + 嵌套 schedule 后，Tiptap 的 onContentChange 可能命中
          // applySemiContentChange 的 skip 节流分支 → 主路径的 syncCanSendComposer 跳过 → canSend
          // 翻 true 失败。settle 收尾用 plain 再算一次。
          syncCanSendComposer(plain);
          onAfterSet?.();
        },
        {
          isEditorFocused: () => isProseMirrorFocused(shellRef.current),
          // editor 始终未就绪（48 帧耗尽）：onAfterSet 不会触发，必须 settle 归零 pending，
          // 并通知调用方释放其它「必须执行」的清理（如 composerResettingRef）。
          onGiveUp: () => {
            settle();
            // 与 onAfterSet 一致主动归零 ignoreNextContentSyncRef，防 editor 未就绪放弃时残留。
            ignoreNextContentSyncRef.current = false;
            onGiveUp?.();
          },
          // 会话切换 bump generation 后，旧 session 的在途 rAF tick 判定 stale 直接 return：
          // 避免把旧 prompt 写进新 session 编辑器。不调 onGiveUp / settle（会话切换 effect 已归零
          // pendingSetContentRef 并清理 composerResettingRef 等），否则会误清新 session 的 pending 计数。
          isStale: () => composerSessionGenerationRef.current !== myGen,
        },
      );
    },
    [syncCanSendComposer],
  );

  plainSurfaceRef.current = {
    anchorEl: () => shellRef.current,
    resolveTriggerAnchorRect: () => {
      const trigger = triggers.getSnapshot();
      return trigger && resolveAtSlashTriggerAnchorRect(aiChatRef.current, shellRef.current, trigger.triggerStart);
    },
    getPlain: () => {
      const live = lastEditorPlainRef.current;
      if (live) return live;
      const fromEditor = readSemiEditorPlain(aiChatRef.current?.getEditor?.());
      if (fromEditor) return fromEditor;
      return promptToDisplayPlain(prompt);
    },
    getCursor: () => {
      const ed = aiChatRef.current?.getEditor?.();
      if (ed) {
        try {
          const from = ed.state.selection.from;
          return ed.state.doc.textBetween(0, from, "\n").length;
        } catch {
          return cursorRef.current;
        }
      }
      return cursorRef.current;
    },
    setPlainAndCursor: (plain: string, c: number) => {
      const normalized = normalizeComposerEditorPlain(plain);
      ignoreNextContentSyncRef.current = true;
      cursorRef.current = c;
      lastEditorPlainRef.current = normalized;
      debouncedPromptSyncRef.current.cancel();
      set(singleTextPrompt(normalized), c);
      scheduleComposerSetContent(normalized, () => {
        repairTiptapTrailingSpaceIfNeeded(aiChatRef.current, normalized);
        const actual = readSemiEditorPlain(aiChatRef.current?.getEditor?.());
        if (actual) lastEditorPlainRef.current = actual;
        focusComposerAtPlainOffset(aiChatRef.current, c);
      });
    },
    focus: () => {
      const ed = aiChatRef.current?.getEditor?.() as
        | { state?: { selection: { from: number }; doc: { textBetween: (a: number, b: number, s?: string) => string } } }
        | undefined;
      if (ed?.state?.doc) {
        try {
          const from = ed.state.selection.from;
          const plainCursor = ed.state.doc.textBetween(0, from, "\n").length;
          focusComposerAtPlainOffset(aiChatRef.current, plainCursor);
          return;
        } catch {
          /* fall through */
        }
      }
      focusComposerAtPlainOffset(aiChatRef.current, cursorRef.current);
    },
  };

  useEffect(() => {
    lastEditorPlainRef.current = "";
    triggers.dismiss();
    // 会话切换/draftBucketKey 变化：旧会话遗留的 rAF 写入与 resetting 标记全部作废，
    // 避免新会话在 onContentChange 仍被 resetting 误吞，或被 stale pending 卡住 canSend。
    pendingSetContentRef.current = 0;
    composerResettingRef.current = false;
    // 归零 ignoreNextContentSyncRef：旧会话 clearComposerSurfaceSync 等路径可能残留它
    // （resetting 守卫拦截回流致 ignoreNext 未被消耗），不归零会吞掉新会话首次 paste/输入。
    ignoreNextContentSyncRef.current = false;
    // 释放发送在途标记：旧会话发送链路若未走完 finally（如切换发生在 onExecute await 中），
    // composerSendInFlightRef 会残留 true 致新会话 Enter 被吞；此处兜底归零。
    composerSendInFlightRef.current = false;
    // bump generation：旧会话在途的 rAF setContent tick 会判定 stale 直接 return（不调 onGiveUp /
    // settle，因上方已归零 pendingSetContentRef 并清理 composerResettingRef），不再把旧 prompt 写进新会话编辑器。
    composerSessionGenerationRef.current += 1;
    return () => { composerSessionGenerationRef.current += 1; };
  }, [session.id, draftBucketKey, triggers]);

  /**
   * 空格在「可滚动容器 / 底栏按钮」上会触发滚动或点击发送，表现为输入框失焦。
   * 捕获阶段把空格收回 ProseMirror（仅本会话 composer 可见时）。
   */
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== " " || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.isComposing || e.repeat) return;
      const shell = shellRef.current;
      const composerRoot = composerEscapeRootRef.current;
      if (!shell || !composerRoot?.isConnected) return;
      if (isProseMirrorFocused(shell)) return;

      const ae = document.activeElement;
      if (!(ae instanceof Element)) return;
      const chat = composerRoot.closest(".app-claude-chat");
      if (!chat?.contains(ae)) return;

      const inComposerChrome = ae.closest("[data-wise-composer-root]") != null;
      const onMessagesViewport = ae.closest(".app-claude-messages") != null;
      const onChatShellOnly =
        ae.classList.contains("app-claude-chat") && !ae.closest("[data-wise-composer-root]");

      if (!inComposerChrome && !onMessagesViewport && !onChatShellOnly) return;

      e.preventDefault();
      e.stopPropagation();
      refocusComposerAndInsertSpace(aiChatRef.current);
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [session.id]);

  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    const flushPromptSync = () => {
      debouncedPromptSyncRef.current.flush();
    };
    const onFocusIn = () => {
      markComposerFocused(true);
      markComposerInteraction();
    };
    const onFocusOut = (event: FocusEvent) => {
      flushPromptSync();
      const next = event.relatedTarget;
      if (next instanceof Node && shell.contains(next)) return;
      markComposerFocused(false);
      clearComposerInteraction();
    };
    const onComposerInput = () => {
      markComposerInteraction();
    };
    let composing = false;
    const onCompositionStart = () => {
      composing = true;
      imeCompositionStateRef.current.composing = true;
      markComposerComposing(true);
    };
    const onCompositionEnd = () => {
      composing = false;
      imeCompositionStateRef.current.composing = false;
      imeCompositionStateRef.current.lastCompositionEndAt = Date.now();
      markComposerComposing(false);
    };
    const onImeEnterKeyDownCapture = (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.shiftKey) return;
      if (isActiveImeCompositionEvent(event, imeCompositionStateRef.current.composing)) {
        // 组合态内只阻断传播不 preventDefault，避免破坏 macOS 原生输入法候选确认。
        event.stopPropagation();
        return;
      }
      if (isImeComposingKeyEvent(event, imeCompositionStateRef.current)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    shell.addEventListener("compositionstart", onCompositionStart);
    shell.addEventListener("compositionend", onCompositionEnd);
    shell.addEventListener("keydown", onImeEnterKeyDownCapture, true);
    shell.addEventListener("focusin", onFocusIn);
    shell.addEventListener("focusout", onFocusOut);
    shell.addEventListener("keydown", onComposerInput);
    shell.addEventListener("beforeinput", onComposerInput);
    return () => {
      shell.removeEventListener("compositionstart", onCompositionStart);
      shell.removeEventListener("compositionend", onCompositionEnd);
      shell.removeEventListener("keydown", onImeEnterKeyDownCapture, true);
      imeCompositionStateRef.current.composing = false;
      // 切仓库/会话可能在候选态卸载编辑器，不能把全局让路状态留在 composing。
      if (composing) clearComposerInteraction();
      shell.removeEventListener("focusin", onFocusIn);
      shell.removeEventListener("focusout", onFocusOut);
      shell.removeEventListener("keydown", onComposerInput);
      shell.removeEventListener("beforeinput", onComposerInput);
    };
  }, [session.id]);

  useEffect(() => {
    if (!semiEditorReady) return;
    // 聚焦时编辑器为唯一来源，禁止 React plain 回写 setContent
    if (isProseMirrorFocused(shellRef.current)) return;
    if (lastEditorPlainRef.current === displayPlain) return;
    lastEditorPlainRef.current = displayPlain;
    ignoreNextContentSyncRef.current = true;
    skipContentSyncRemainingRef.current = 3;
    scheduleComposerSetContent(displayPlain, () => {
      repairTiptapTrailingSpaceIfNeeded(aiChatRef.current, displayPlain);
    });
  }, [displayPlain, semiEditorReady, scheduleComposerSetContent]);

  const applySemiContentChange = useCallback((contents: Content[]) => {
    if (!semiEditorReadyRef.current) return;
    // 清空发送中：Tiptap 的 onContentChange 不应回流改 React 状态；
    // scheduleComposerSetContent("") 异步清空 Tiptap，期间任何回流都会被忽略，
    // 等 onAfterSet 真正把 Tiptap 清干净后才放开。
    if (composerResettingRef.current) return;
    const ed = aiChatRef.current?.getEditor?.();
    // 优先从 Tiptap editor 读取权威 plain（已 normalize），避免每键同时跑
    // contentsToPlain 遍历 + readSemiEditorPlain 两次提取。editor 无文本时回退 contentsToPlain。
    let plain: string;
    if (ed) {
      try {
        const edPlain = readSemiEditorPlain(ed);
        plain = edPlain !== "" ? edPlain : normalizeComposerEditorPlain(contentsToPlain(contents));
      } catch {
        plain = normalizeComposerEditorPlain(contentsToPlain(contents));
      }
    } else {
      plain = normalizeComposerEditorPlain(contentsToPlain(contents));
    }
    if (skipContentSyncRemainingRef.current > 0) {
      if (plain !== lastEditorPlainRef.current) {
        skipContentSyncRemainingRef.current = 0;
      } else {
        skipContentSyncRemainingRef.current -= 1;
        // 节流分支：阻止 React prompt 被回流污染，但 canSend 仍须基于 Tiptap 真实 plain 重算——
        // 否则 paste 等非键盘触发的 onContentChange 走完 skip 分支后 React 端 canSend 永远不翻转。
        // syncCanSendComposer 内部 `pending>0 → false` 护栏仍生效（嵌套 schedule 时不会把
        // pending 中的 canSend 强行翻 true）。
        syncCanSendComposer(plain);
        return;
      }
    }
    if (ignoreNextContentSyncRef.current) {
      ignoreNextContentSyncRef.current = false;
      return;
    }
    let c = plain.length;
    if (ed) {
      try {
        // 末尾连续输入时 plain 已经是光标前全文，避免再次遍历所有段落。
        const { doc, selection } = ed.state;
        if (selection.from !== doc.content.size - 1) {
          c = doc.textBetween(0, selection.from, "\n").length;
        }
      } catch {
        c = plain.length;
      }
    }
    cursorRef.current = c;
    lastEditorPlainRef.current = plain;
    syncCanSendComposer(plain);
    debouncedPromptSyncRef.current(plain, c);
    if (
      suppressAtTriggerAfterMentionInsertRef.current ||
      isAtSlashTriggerSuppressedByPaste(suppressTriggerAfterPasteUntilRef.current, Date.now())
    ) {
      triggers.dismiss();
    } else {
      suppressTriggerAfterPasteUntilRef.current = 0;
      triggers.set(detectAtSlashTrigger(plain, c));
    }
    if (plain.endsWith(" ")) {
      queueMicrotask(() => {
        repairTiptapTrailingSpaceIfNeeded(aiChatRef.current, plain);
      });
    }
  }, [syncCanSendComposer, triggers]);

  useEffect(() => {
    const onSettingsChanged = () => {
      setProfileStoreRevision((n) => n + 1);
    };
    window.addEventListener(WISE_CLAUDE_USER_SETTINGS_CHANGED, onSettingsChanged);
    return () => window.removeEventListener(WISE_CLAUDE_USER_SETTINGS_CHANGED, onSettingsChanged);
  }, []);

  const modelDisplayLabel = useMemo(() => {
    if (profileEngineForPicker) {
      const fromActive = resolveActiveModelProfileComposerBarLabel(
        profileEngineForPicker,
        getCachedModelProfileStore(),
      );
      if (fromActive) return fromActive;
    }
    if (isCursorEngine) return formatCursorModelLabel(model);
    if (isOpencodeEngine) return formatOpencodeModelLabel(model);
    return formatClaudeModelLabel(model);
  }, [isCursorEngine, isOpencodeEngine, model, profileEngineForPicker, profileStoreRevision]);

  const handleComposerModelChange = useCallback(
    (nextModel: string, opts?: { persistDefault?: boolean }) => {
      const trimmed = nextModel.trim();
      if (!trimmed && opts?.persistDefault !== false) return;
      setModel((prev) => (prev === trimmed ? prev : trimmed));
      onSessionModelChange(trimmed, opts);
    },
    [onSessionModelChange],
  );

  /** 主会话占用中：后续发送应入队，避免 Semi「生成中」拦截或重复 spawn */
  const backgroundContextCompactInFlight = useBackgroundContextCompactInFlight(session.id);
  /** 把「是否正在执行」收敛为单源信号：session.status / 后台压缩 in-flight / pending 队列。
   *  不再注入 streamingResident：claudeSessionId 一旦建立永不清空，会让 complete 后 busy 永久 true、
   *  独立「结束」按钮不消失。另：AIChatInput 的 generating 也不能绑 isSessionBusy--Semi handleSend 在
   *  generating=true 时拦截 Enter，running/pending 期间无法入队；故 generating 固定 false。
   *  详见 src/hooks/composerExecutionBusy.ts。 */
  const composerBusy = useComposerExecutionBusy({
    sessionStatus: session.status,
    backgroundContextCompactInFlight,
    pendingExecutionTaskCount,
  });
  const isSessionBusy = composerBusy.isBusy;
  const canSendAction = canSendComposer && !conversationTarget?.disabled;
  const showActionStopButton = shouldShowActionStopButton(
    composerBusy,
    Boolean(_onCancel),
    canSendAction,
  );
  const { persistent: codexPersistent, pending: codexPersistentPending, setPersistent: setCodexPersistent } =
    useCodexPersistentSession(session.id, isCodexEngineFamily);
  const steeringTarget = useMemo(
    () => resolveSessionSteeringTarget(sessionExecutionEngine, session, defaultConnectionKind),
    [sessionExecutionEngine, session.id, session.claudeSessionId, session.connectionKind, defaultConnectionKind],
  );
  const canSteerSession = steeringTarget !== null;
  const isSessionBusyRef = useRef(isSessionBusy);
  isSessionBusyRef.current = isSessionBusy;
  const onCancelRef = useRef(_onCancel);
  onCancelRef.current = _onCancel;
  const handleSendRef = useRef<(plain?: string, mode?: "steer") => void | Promise<void>>(() => undefined);

  /** 在实际渲染的输入区域捕获，避免依赖 WebView 的 activeElement 或旧 DOM 监听器。 */
  const handleComposerTabCapture = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    if (isImeComposingKeyEvent(event.nativeEvent, imeCompositionStateRef.current)) return;
    const livePlain = readSemiEditorPlain(aiChatRef.current?.getEditor?.());
    handleComposerTabKeyDown(event.nativeEvent, {
      root: event.currentTarget,
      shell: shellRef.current,
      engine: sessionExecutionEngine,
      busy: isSessionBusy,
      completing: Boolean(triggers.getMode()),
      canSteer: canSteerSession,
      canSend: Boolean(livePlain.trim()) || canSendComposerRef.current,
      acceptSuggestion: acceptNextPrompt,
      send: (mode) => { void handleSendRef.current(livePlain || undefined, mode === "steer" ? "steer" : undefined); },
      focusEditor: () => aiChatRef.current?.focusEditor?.("end"),
    });
  };

  const { prefs: speechPrefs, update: updateSpeechPrefs } = useComposerSpeechPreferences();
  const speechPolishProjectPath =
    gitRepositoryPath?.trim() || session.repositoryPath?.trim() || "";

  const clearComposerInputForSpeech = useCallback(() => {
    debouncedPromptSyncRef.current.cancel();
    lastEditorPlainRef.current = "";
    cursorRef.current = 0;
    ignoreNextContentSyncRef.current = true;
    canSendComposerRef.current = false;
    setCanSendComposer(false);
    triggers.dismiss();
    postSendEscUndoRef.current = null;
    flushSync(() => {
      reset();
      setImages([]);
    });
    scheduleComposerSetContent("");
    void clearPromptContextSessionKey(draftBucketKey);
  }, [draftBucketKey, reset, scheduleComposerSetContent, setImages, triggers]);

  const {
    speechDictation,
    speechPreviewText,
    speechPolishing,
    speechKeepAliveDuringBusy,
    flushPendingSpeechForSend,
    finalizeTranscriptBaselineAfterSend,
    rollbackTranscriptBaselineOnSendFailure,
    onComposerInputClearedForSend,
    resetStreamAnchor,
    clearSpeechIdleAutoSendTimer,
  } = useComposerSpeechPipeline({
    sessionId: session.id,
    isSessionBusy,
    speechPrefs,
    speechPolishProjectPath,
    surfaceRef: plainSurfaceRef,
    clearComposerInput: clearComposerInputForSpeech,
    onAutoSend: (plain) => {
      // 必须 fire-and-forget：onAutoSend 在整理 promise 的 .then 内被调用，而 handleSend 会
      // await flushPendingSpeechForSend()（等待同一个 promise）。改成 await 会自等死锁，勿动。
      void handleSendRef.current(plain);
    },
    onCancelSession: () => onCancelRef.current(),
  });

  const voiceLevelRef = useComposerSpeechLevelMeter(speechDictation.setAudioLevelSink ?? null);

  const voiceBubblePhase: ComposerVoiceBubblePhase = speechPolishing
    ? "polishing"
    : speechDictation.transcribing
      ? "transcribing"
      : speechDictation.listening
        ? "listening"
        : "idle";

  const [dismissedPromptKey, setDismissedPromptKey] = useState<string | null>(null);
  const suggestion = useMemo(() => composerNextPrompt(session), [session]);
  const nextPrompt = suggestion && suggestion.key !== dismissedPromptKey &&
    !isSessionBusy && !conversationTarget && !hudChrome && !worktreeMode &&
    !useAggregatedQuestionDock && !questionRequest && !permissionRequest && !codexApprovalPending &&
    !triggerMode && voiceBubblePhase === "idle" && !canSendComposer &&
    !displayPlain && !contextItems.length && !images.length ? suggestion : null;

  function acceptNextPrompt() {
    // 编辑器的即时状态可能领先于防抖后的 React 草稿。
    const surface = plainSurfaceRef.current;
    if (!nextPrompt || !surface || triggers.getMode() || pendingSetContentRef.current ||
      composerSendInFlightRef.current || canSendComposerRef.current || imeCompositionStateRef.current.composing ||
      !aiChatRef.current?.getEditor?.()?.isEmpty || surface.getPlain()) return;
    setDismissedPromptKey(nextPrompt.key);
    surface.setPlainAndCursor(nextPrompt.prompt, nextPrompt.prompt.length);
  }

  /** ⌥V 按住说话的行为表；每次渲染刷新，注册回调经 ref 取最新值避免闭包过期。 */
  const voiceHotkeyActionsRef = useRef({ start: () => {}, stop: () => {} });
  voiceHotkeyActionsRef.current = {
    start: () => {
      if (speechDictation.listening) return;
      if (speechDictation.transcribing || speechPolishing) return;
      if (isSessionBusy && !speechKeepAliveDuringBusy) return;
      void speechDictation.start();
    },
    stop: () => {
      if (!speechDictation.listening) return;
      if (speechPrefs.sendMode === "manual") {
        speechDictation.finalizeSegment({ continueListening: false });
      } else {
        speechDictation.stop();
      }
    },
  };

  const [sherpaSpeechCaps, setSherpaSpeechCaps] = useState<ComposerSherpaSpeechCapabilities | null>(
    null,
  );
  const [sherpaModelsDownloading, setSherpaModelsDownloading] = useState(false);
  const [sherpaDownloadProgress, setSherpaDownloadProgress] = useState<number | null>(null);
  const [sherpaDownloadError, setSherpaDownloadError] = useState<string | null>(null);
  const sherpaAutoDownloadAttemptedRef = useRef(false);
  const sherpaDownloadBlockedRef = useRef(false);

  useEffect(() => {
    if (!isComposerSherpaSpeechPlatform()) return;
    void getComposerSherpaSpeechCapabilities().then(setSherpaSpeechCaps);
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void listenComposerSherpaModelsStatus((payload) => {
      if (payload.phase === "downloading") {
        setSherpaModelsDownloading(true);
        setSherpaDownloadError(null);
        if (typeof payload.progressPercent === "number") {
          setSherpaDownloadProgress(payload.progressPercent);
        }
        return;
      }
      setSherpaModelsDownloading(false);
      setSherpaDownloadProgress(null);
      if (payload.phase === "ready") {
        setSherpaDownloadError(null);
        sherpaDownloadBlockedRef.current = false;
        message.success({ content: payload.message || "SenseVoice 模型已就绪", key: "composer-sherpa-download" });
        void getComposerSherpaSpeechCapabilities({ forceRefresh: true }).then(setSherpaSpeechCaps);
        return;
      }
      if (payload.phase === "cancelled") {
        setSherpaDownloadError(null);
        sherpaDownloadBlockedRef.current = true;
        return;
      }
      if (payload.phase === "error") {
        sherpaDownloadBlockedRef.current = true;
        setSherpaDownloadError(payload.message || "SenseVoice 模型下载失败");
      }
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);
  const [speechMenuOpen, setSpeechMenuOpen] = useState(false);
  const silenceIdleSecondsLabel = formatSilenceAutoSendIdleSeconds(
    speechPrefs.silenceAutoSendIdleMs,
  );

  const handleDownloadSherpaModels = useCallback(() => {
    sherpaDownloadBlockedRef.current = false;
    sherpaAutoDownloadAttemptedRef.current = true;
    setSherpaDownloadError(null);
    setSherpaModelsDownloading(true);
    setSherpaDownloadProgress(0);
    void downloadComposerSherpaModels().catch((e) => {
      setSherpaModelsDownloading(false);
      setSherpaDownloadProgress(null);
      sherpaDownloadBlockedRef.current = true;
      setSherpaDownloadError(e instanceof Error ? e.message : String(e));
    });
  }, []);

  const handleCancelSherpaDownload = useCallback(() => {
    void cancelComposerSherpaDownloadModels();
  }, []);

  useEffect(() => {
    if (!isComposerSherpaSpeechPlatform()) return;
    if (speechPrefs.speechEngineMode !== "sensevoice") return;
    if (sherpaSpeechCaps?.modelsInstalled) return;
    if (sherpaModelsDownloading || sherpaSpeechCaps?.downloading) return;
    if (sherpaAutoDownloadAttemptedRef.current) return;
    if (sherpaDownloadBlockedRef.current) return;
    sherpaAutoDownloadAttemptedRef.current = true;
    handleDownloadSherpaModels();
  }, [
    handleDownloadSherpaModels,
    sherpaModelsDownloading,
    sherpaSpeechCaps?.downloading,
    sherpaSpeechCaps?.modelsInstalled,
    speechPrefs.speechEngineMode,
  ]);

  const voiceSettingsPanel = useMemo(
    () => (
      <ComposerVoiceSettingsPanel
        speechPrefs={speechPrefs}
        updateSpeechPrefs={updateSpeechPrefs}
        activeEngine={speechDictation.engine}
        sherpaSpeechCaps={sherpaSpeechCaps}
        sherpaModelsDownloading={sherpaModelsDownloading}
        sherpaDownloadProgress={sherpaDownloadProgress}
        sherpaDownloadError={sherpaDownloadError}
        onDownloadSherpaModels={handleDownloadSherpaModels}
        onCancelSherpaDownload={handleCancelSherpaDownload}
      />
    ),
    [
      handleCancelSherpaDownload,
      handleDownloadSherpaModels,
      sherpaDownloadError,
      sherpaDownloadProgress,
      sherpaModelsDownloading,
      sherpaSpeechCaps,
      speechDictation.engine,
      speechPrefs,
      updateSpeechPrefs,
    ],
  );

  const congested = useSyncExternalStore(
    subscribeMainThreadCongestion,
    isMainThreadCongested,
    () => false,
  );
  const composerInteractionActive = useSyncExternalStore(
    subscribeComposerInteraction,
    isComposerInteractionActive,
    () => false,
  );
  /** 本会话「发送后待重新聚焦」信号：>0 表示有待聚焦请求（跨瞬时卸载/重挂存活）。 */
  const composerRefocusSignal = useSyncExternalStore(
    subscribeComposerRefocus,
    useCallback(() => getComposerRefocusSnapshot(session.id), [session.id]),
    () => 0,
  );
  const sessionMetricsFingerprint = sessionContextRefreshFingerprint(session, {
    congested: congested || composerInteractionActive,
  });

  // token 估算只由 session 身份决定，与草稿无关；session 引用不变则结果不变，
  // 避免每次打字停顿（displayPlain 变化）都重跑 O(transcript) 的逐消息扫描。
  const sessionContextMetrics = useMemo(() => getSessionContextMetrics(session), [session]);

  const bottomStatus = useMemo(() => {
    const sessionDuration = formatSessionDuration(session.createdAt);
    const metrics = sessionContextMetrics;
    const outgoing = displayPlain.trim();
    const ctxHint = formatContextStatusHint(
      metrics,
      outgoing || undefined,
      backgroundContextCompactInFlight,
    );
    const statusText = backgroundContextCompactInFlight
      ? "后台整理"
      : mapSessionStatus(session.status);
    const ctxSegment = ctxHint
      ? `ctx:${metrics.ctxPercent}% (~${metrics.estimatedTokens.toLocaleString("zh-CN")} tokens, ${ctxHint})`
      : `ctx:${metrics.ctxPercent}% (~${metrics.estimatedTokens.toLocaleString("zh-CN")} tokens)`;
    const fullLine = `session:${sessionDuration} | ${ctxSegment} | status:${statusText}`;
    return {
      sessionDuration,
      ctxSegment,
      ctxPercent: metrics.ctxPercent,
      ctxToneClass: contextPercentToneClassName(getContextPercentTone(metrics.ctxPercent)),
      statusText,
      fullLine,
    };
  }, [backgroundContextCompactInFlight, displayPlain, sessionMetricsFingerprint, sessionContextMetrics]);
  const hasComposerPayload = canSendComposer;

  useEffect(() => {
    syncCanSendComposer(lastEditorPlainRef.current || displayPlain);
  }, [displayPlain, images.length, contextItems.length, syncCanSendComposer]);

  const sessionRef = useRef(session);
  sessionRef.current = session;

  /** 将正文、附图缩略图同步回 React 与 Semi 编辑器（上键历史 / Esc 撤回共用）。 */
  const restoreComposerSurface = useCallback(
    (
      entryPrompt: Prompt,
      entryImages: ImageAttachmentPart[],
      opts?: {
        contextItems?: ContextItem[];
        rollbackSpeechBaseline?: boolean;
        fallbackPathsFromText?: string[];
      },
    ) => {
      void (async () => {
        const hydrated = await hydrateComposerImagesForRestore(
          entryImages.map((img) => ({ ...img })),
          opts?.fallbackPathsFromText,
        );
        if (opts?.rollbackSpeechBaseline) {
          rollbackTranscriptBaselineOnSendFailure();
        }
        const display = promptToDisplayPlain(entryPrompt);
        ignoreNextContentSyncRef.current = true;
        skipContentSyncRemainingRef.current = 3;
        lastEditorPlainRef.current = display;
        cursorRef.current = promptLength(entryPrompt);
        resetStreamAnchor();
        flushSync(() => {
          set(entryPrompt, promptLength(entryPrompt));
          setImages(dedupeComposerImages(hydrated));
        });
        if (opts?.contextItems?.length) {
          for (const item of opts.contextItems) {
            contextAdd(item);
          }
        }
        queueMicrotask(() => {
          scheduleComposerSetContent(display, () => {
            repairTiptapTrailingSpaceIfNeeded(aiChatRef.current, display);
            aiChatRef.current?.focusEditor?.("end");
            composerEscapeRootRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
          });
        });
      })();
    },
    [set, setImages, contextAdd, rollbackTranscriptBaselineOnSendFailure, resetStreamAnchor, scheduleComposerSetContent],
  );

  useEffect(() => {
    function handleApplyStarterPrompt(event: Event) {
      const custom = event as CustomEvent<ApplyStarterPromptDetail>;
      const targetSessionId = custom.detail?.sessionId?.trim();
      if (!targetSessionId || targetSessionId !== session.id) return;
      const attachmentPaths = custom.detail?.attachmentPaths ?? [];
      const rawMain = (custom.detail?.composerMain ?? custom.detail?.prompt ?? "").trim();
      const composerMain =
        attachmentPaths.length > 0
          ? normalizeComposerPlainMain(
              stripComposerAttachedImageSuffix(rawMain),
              true,
            )
          : rawMain;
      if (!composerMain && attachmentPaths.length === 0) return;
      if (custom.detail?.insertMode === "append" && attachmentPaths.length === 0) {
        const currentPlain = plainSurfaceRef.current?.getPlain().trim() ?? "";
        const nextPlain = currentPlain ? `${currentPlain}\n\n${composerMain}` : composerMain;
        plainSurfaceRef.current?.setPlainAndCursor(nextPlain, nextPlain.length);
        composerEscapeRootRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
        return;
      }
      const entryPrompt = singleTextPrompt(composerMain);
      if (attachmentPaths.length > 0) {
        restoreComposerSurface(entryPrompt, [], { fallbackPathsFromText: attachmentPaths });
      } else {
        ignoreNextContentSyncRef.current = true;
        lastEditorPlainRef.current = composerMain;
        cursorRef.current = composerMain.length;
        set(entryPrompt, composerMain.length);
        scheduleComposerSetContent(composerMain, () => {
          repairTiptapTrailingSpaceIfNeeded(aiChatRef.current, composerMain);
          aiChatRef.current?.focusEditor?.("end");
          composerEscapeRootRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
        });
      }
    }
    window.addEventListener(WORKFLOW_UI_EVENT_APPLY_STARTER_PROMPT, handleApplyStarterPrompt as EventListener);
    return () => {
      window.removeEventListener(WORKFLOW_UI_EVENT_APPLY_STARTER_PROMPT, handleApplyStarterPrompt as EventListener);
    };
  }, [session.id, set, restoreComposerSurface, scheduleComposerSetContent]);

  useEffect(() => {
    function handleAppendMonacoSelection(event: Event) {
      const custom = event as CustomEvent<ApplyMonacoSelectionToComposerDetail>;
      const targetSessionId = custom.detail?.sessionId?.trim();
      if (!targetSessionId || targetSessionId !== session.id) return;
      const relativePath = custom.detail?.relativePath?.trim() ?? "";
      const selectedText = custom.detail?.selectedText ?? "";
      if (!relativePath || !selectedText.trim()) return;

      const attrs = {
        path: relativePath,
        selectedText,
        language: custom.detail?.language?.trim() ?? "",
        startLine: custom.detail?.startLine ?? 1,
        endLine: custom.detail?.endLine ?? custom.detail?.startLine ?? 1,
        startChar: custom.detail?.startChar ?? 1,
        endChar: custom.detail?.endChar ?? 1,
      };
      scheduleInsertComposerCodeSelectionRef(aiChatRef.current, attrs, (result) => {
        if (result === "unavailable") {
          message.warning("输入区未就绪，请稍后再试");
          return;
        }
        if (result === "duplicate") {
          message.info("该代码选区已在输入框中");
          return;
        }
        syncCanSendComposer(lastEditorPlainRef.current || promptToDisplayPlain(promptRef.current));
        queueMicrotask(() => {
          aiChatRef.current?.focusEditor?.("end");
          composerEscapeRootRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
        });
      });
    }
    window.addEventListener(
      WORKFLOW_UI_EVENT_APPEND_MONACO_SELECTION_TO_COMPOSER,
      handleAppendMonacoSelection as EventListener,
    );
    return () => {
      window.removeEventListener(
        WORKFLOW_UI_EVENT_APPEND_MONACO_SELECTION_TO_COMPOSER,
        handleAppendMonacoSelection as EventListener,
      );
    };
  }, [session.id, syncCanSendComposer]);

  const lastUserMessageAttachmentPaths = useCallback((): string[] => {
    const messages = sessionRef.current.messages;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i]!;
      if (msg.role !== "user") continue;
      return extractComposerAttachmentPathsFromText(userMessagePlainTextForDisplay(msg));
    }
    return [];
  }, []);

  const restoreComposerDraft = useCallback(
    (draft: LastSentComposerDraft) => {
      restoreComposerSurface(draft.prompt, draft.images, {
        contextItems: draft.contextItems,
        rollbackSpeechBaseline: true,
        fallbackPathsFromText: lastUserMessageAttachmentPaths(),
      });
    },
    [restoreComposerSurface, lastUserMessageAttachmentPaths],
  );

  const historyIndexRef = useRef(historyIndex);
  historyIndexRef.current = historyIndex;
  const promptRef = useRef(prompt);
  promptRef.current = prompt;

  const tryPromptHistoryNavigationRef = useRef<(direction: "up" | "down") => boolean>(() => false);
  tryPromptHistoryNavigationRef.current = (direction: "up" | "down"): boolean => {
    if (triggers.getMode()) return false;
    if (direction === "down") {
      if (!hasComposerPayloadRef.current) return false;
      clearComposerInputForSpeech();
      promptHistorySavedRef.current = null;
      historyIndexRef.current = -1;
      setHistoryIndex(-1);
      return true;
    }
    const surface = plainSurfaceRef.current;
    const plain = (surface?.getPlain() ?? promptToLogicalPlainString(promptRef.current)).replace(
      /\u200B/g,
      "",
    );
    const cur = surface?.getCursor() ?? cursorRef.current;
    if (!canNavigateHistoryAtCursor(cur, plain)) return false;

    const attachmentFallback = lastUserMessageAttachmentPaths();

    if (direction === "up" && historyIndexRef.current === -1) {
      const snap = postSendEscUndoRef.current;
      if (snap) {
        restoreComposerSurface(snap.prompt, snap.images, {
          contextItems: snap.contextItems,
          fallbackPathsFromText: attachmentFallback,
        });
        return true;
      }
    }

    const result = navigatePromptHistory(
      direction,
      promptRef.current,
      historyIndexRef.current,
      "normal",
      imagesRef.current,
    );
    if (direction === "up") {
      if (result.savedCurrent) {
        promptHistorySavedRef.current = {
          prompt: result.savedCurrent.prompt,
          images: (result.savedCurrent.images ?? []).map((img) => ({ ...img })),
        };
      }
    }
    restoreComposerSurface(result.prompt, result.images, {
      fallbackPathsFromText: attachmentFallback,
    });
    setHistoryIndex(result.index);
    return true;
  };

  const hasComposerPayloadRef = useRef(hasComposerPayload);
  hasComposerPayloadRef.current = hasComposerPayload;
  const recordMissionMessage = useCallback(
    (_text: string) => {},
    [],
  );

  const tryComposerEscapeRef = useRef<(target: EventTarget | null) => boolean>(() => false);
  tryComposerEscapeRef.current = (target: EventTarget | null) => {
    if (!isEscapeTargetInsideComposerRoot(composerEscapeRootRef.current, target)) return false;
    if (triggers.getMode()) return false;
    if (nextPrompt && target instanceof Node && shellRef.current?.querySelector(".ProseMirror")?.contains(target)
      && aiChatRef.current?.getEditor?.()?.isEmpty) {
      setDismissedPromptKey(nextPrompt.key);
      return true;
    }
    /** 必须先于 Tiptap undo：清空编辑器会产生可撤销步骤，若先 undo 只会还原正文、不会还原 React 侧缩略图 */
    if (!hasComposerPayloadRef.current) {
      const snap = postSendEscUndoRef.current;
      if (snap) {
        postSendEscUndoRef.current = null;
        restoreComposerDraft(snap);
        if (isSessionBusyRef.current) {
          onCancelRef.current({ retractLastUserTurn: true });
        }
        setHistoryIndex(-1);
        return true;
      }
      if (tryPromptHistoryNavigationRef.current("up")) {
        return true;
      }
    }
    if (tryComposerTiptapUndo(aiChatRef.current)) {
      setHistoryIndex(-1);
      return true;
    }
    return false;
  };

  useEffect(() => {
    postSendEscUndoRef.current = null;
    promptHistorySavedRef.current = null;
  }, [session.id, draftBucketKey]);

  useEffect(() => {
    if (!postSendEscUndoRef.current) return;
    if (hasComposerPayload) {
      postSendEscUndoRef.current = null;
    }
  }, [hasComposerPayload]);

  /**
   * window + useLayoutEffect：早于 ClaudeChat 的 useEffect 注册，捕获阶段优先于同 target 上后注册的监听；
   * stopImmediatePropagation 避免「仅停止」与「撤回草稿」双触发。
   */
  useLayoutEffect(() => {
    function onWindowEscapeCapture(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      if (isImeComposingKeyEvent(e, imeCompositionStateRef.current)) return;
      if (!tryComposerEscapeRef.current(e.target)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    }
    window.addEventListener("keydown", onWindowEscapeCapture, { capture: true });
    return () => window.removeEventListener("keydown", onWindowEscapeCapture, { capture: true });
  }, []);

  /** 编辑器聚焦时优先拦截 ↑/↓，避免 Tiptap 抢走历史恢复（输入区为空时生效）。 */
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const direction = composerArrowShortcut(e);
      if (direction && tryPromptHistoryNavigationRef.current(direction)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    shell.addEventListener("keydown", onKeyDown, { capture: true });
    return () => shell.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [session.id]);

  const lastConversationInsert = useRef<number | null>(null);
  useEffect(() => {
    const request = conversationTarget?.insertRequest;
    const surface = plainSurfaceRef.current;
    if (!request || !semiEditorReady || !surface || lastConversationInsert.current === request.id) return;
    lastConversationInsert.current = request.id;
    const current = surface.getPlain();
    const next = `${current}${current && !/\s$/.test(current) ? " " : ""}${request.text}`;
    surface.setPlainAndCursor(next, next.length);
  }, [conversationTarget?.insertRequest, semiEditorReady]);

  /** `/goal` 与目标徽标共用：先登记目标意图，再走正常派发链路开启 Codex 回合。 */
  const dispatchCodexGoalTurn = useCallback(
    async (objective: string, displayPrompt?: string) => {
      const prompt = displayPrompt?.trim() || `/goal ${objective}`;
      setCodexGoalIntent(session.id, { objective });
      try {
        await requireComposerDispatchAccepted(onExecute(session.id, prompt));
      } catch (error) {
        // 未真正派发时丢弃意图，避免下一条普通消息被误当成目标回合。
        clearCodexGoalIntent(session.id);
        throw error;
      }
    },
    [session.id, onExecute],
  );

  const handleSend = useCallback(
    async (plainFromEditor?: string, mode?: "steer") => {
      if (attachmentImportsRef.current > 0) {
        message.info("文件正在添加，请稍候再发送");
        return;
      }
      if (composerSendInFlightRef.current) return;
      composerSendInFlightRef.current = true;
      const sendScope = createComposerSendScope(composerSessionGenerationRef);
      const isCurrentComposer = sendScope.isCurrent;
      const awaitForComposer = sendScope.wait;
      const dispatchExecute = (...args: Parameters<typeof onExecute>) =>
        requireComposerDispatchAccepted(onExecute(...args));
      let failedDraft: LastSentComposerDraft | null = null;
      let composerCleared = false;
      const recoverDraft = (draft: LastSentComposerDraft) => {
        // 新会话或用户正在写下一条时不能覆盖编辑器；保留到输入历史供找回。
        const currentPlain = plainSurfaceRef.current?.getPlain() ?? lastEditorPlainRef.current;
        if (isCurrentComposer() && !currentPlain.trim() &&
          imagesRef.current.length === 0 && contextItemsRef.current.length === 0) {
          restoreComposerDraft(draft);
        } else {
          const recoveryPrompt: Prompt = [...draft.prompt, ...draft.contextItems.map((item) => ({
            type: "file" as const, path: item.path, text: item.path, selection: item.selection, start: 0, end: 0,
          }))];
          addToHistory(recoveryPrompt, "normal", draft.contextItems.map((item) => ({
            path: item.path, selection: item.selection, text: item.comment ?? "",
          })), draft.images);
          message.info("未发送的内容已保留到输入历史，可通过历史记录找回。");
        }
      };
      try {
      // 语音听写：仅在确有在途「整理」时才 await，避免无语音场景因空 async 推迟清空/派发。
      const speechFlushResult = flushPendingSpeechForSend();
      const speechFlushed =
        typeof speechFlushResult === "boolean" ? speechFlushResult : await awaitForComposer(speechFlushResult);
      const postFlushPlain = speechFlushed
        ? plainSurfaceRef.current?.getPlain() ?? lastEditorPlainRef.current
        : "";
      // 兜底：rAF race 期间 lastEditorPlainRef 可能落后于 React prompt。
      // Semi Foundation.handleSend 读的是 Tiptap doc（pending 阶段仍空），
      // 用户已经显式按 Enter，强制把 React 文本刷回权威并放行 pending 计数。
      // 注意：speechFlushed 时闭包里的 prompt 是整理前的旧值，不能用它回写覆盖刚插入的整理文本。
      const hadPendingSetContent = pendingSetContentRef.current > 0;
      const reactDisplayPlain = speechFlushed ? postFlushPlain : promptToDisplayPlain(promptRef.current);
      if (speechFlushed) {
        if (postFlushPlain) lastEditorPlainRef.current = postFlushPlain;
      } else if ((hadPendingSetContent || !lastEditorPlainRef.current) && reactDisplayPlain) {
        lastEditorPlainRef.current = reactDisplayPlain;
      }
      pendingSetContentRef.current = 0;
      // 不在 resetting 期（resetting 期 clearComposerSurfaceSync 已持有锁）
      if (!composerResettingRef.current) {
        syncCanSendComposer(lastEditorPlainRef.current || reactDisplayPlain);
      }

      clearSpeechIdleAutoSendTimer();
      debouncedPromptSyncRef.current.flush();
      const effectivePlain = speechFlushed
        ? postFlushPlain || lastEditorPlainRef.current
        : plainFromEditor !== undefined
          ? plainFromEditor
          : lastEditorPlainRef.current || promptToDisplayPlain(promptRef.current);
      const codeSelectionRefs = extractComposerCodeSelectionRefs(aiChatRef.current?.getEditor?.());
      const expandedPlain = expandComposerCodeSelectionRefs(effectivePlain, codeSelectionRefs);
      const promptSnap: Prompt = singleTextPrompt(expandedPlain);
      const currentImages = imagesRef.current;
      const currentContextItems = contextItemsRef.current;
      const logicalSnap = normalizeComposerPlainMain(
        promptToLogicalPlainString(promptSnap),
        currentImages.length > 0,
      );
      const contextSnap = currentContextItems.map((c) => ({ ...c }));
      const imagesSnap = dedupeComposerImages(currentImages.map((img) => ({ ...img })));
      const hasSnapPayload =
        logicalSnap.trim().length > 0 ||
        imagesSnap.length > 0 ||
        contextSnap.length > 0 ||
        codeSelectionRefs.length > 0;
      if (!hasSnapPayload) return;

      const historyPrompt =
        imagesSnap.length > 0 ? singleTextPrompt(logicalSnap) : promptSnap;
      const rollbackDraft: LastSentComposerDraft = {
        prompt: historyPrompt.map((part) => ({ ...part })),
        images: imagesSnap.map((img) => ({ ...img })),
        contextItems: contextSnap.map((c) => ({ ...c })),
      };

      failedDraft = rollbackDraft;

      /** 先清空输入区，再 await 构建 outbound（图片落盘等），避免主线程长时间被占导致「点了没反应」 */
      const clearComposerSurfaceSync = (sentPlain?: string) => {
        composerCleared = true;
        onComposerInputClearedForSend(sentPlain);
        debouncedPromptSyncRef.current.cancel();
        canSendComposerRef.current = false;
        setCanSendComposer(false);
        triggers.dismiss();
        ignoreNextContentSyncRef.current = true;
        lastEditorPlainRef.current = "";
        cursorRef.current = 0;
        // 标记 resetting：Tiptap 异步 setContent("") 完成前的 onContentChange 全部吞掉，
        // 避免清空过程中回流把 React 状态再"复活"。
        composerResettingRef.current = true;
        flushSync(() => {
          reset();
          setImages([]);
        });
        scheduleComposerSetContent(
          "",
          () => {
            // Tiptap 真正清干净后释放 resetting 标记
            composerResettingRef.current = false;
            // ignoreNextContentSyncRef 由 scheduleComposerSetContent 的 onAfterSet 统一归零
            // （回流被 resetting 拦截致 ignoreNext 未被被动消耗，需主动归零防残留吞下次输入）。
            // setContent("") 会丢焦点：必须在清空完成后重新聚焦输入框尾端，
            // 让用户发送后可立即继续连续输入，无需再点击聚焦。
            // （microtask 里的 focus 会先于此异步回调执行，被随后的 setContent 失焦覆盖，
            //   故真正的 refocus 必须放在 setContent 完成后的 onSuccess 内，与
            //   restoreComposerSurface/applyStarterPrompt 等路径一致。）
            aiChatRef.current?.focusEditor?.("end");
          },
          () => {
            // editor 未就绪、setContent("") 放弃时也必须释放 resetting，否则
            // applySemiContentChange 会永久吞掉所有回流 -> 打字无反应（只能靠会话切换兜底）。
            composerResettingRef.current = false;
            // ignoreNextContentSyncRef 由 scheduleComposerSetContent 的 onGiveUp 统一归零。
            // 放弃路径同样尝试 refocus：editor 可能此时已就绪，聚焦后即可继续输入。
            aiChatRef.current?.focusEditor?.("end");
          },
        );
        queueMicrotask(() => aiChatRef.current?.focusEditor?.("end"));
        // 下一帧再聚焦一次兜底：setContent("") 重建 ProseMirror DOM 后，同步/microtask 阶段的
        // focus 可能未“粘”住；且紧随其后的消息追加会触发原生 scroll，而 ensureScrollContainerFocus
        // 仅在编辑器无焦点时才会抢焦点。rAF 在浏览器完成布局后再聚焦，让焦点稳定落在输入框尾端，
        // 用户发送后可立即连续输入，无需再点击聚焦。
        requestAnimationFrame(() => aiChatRef.current?.focusEditor?.("end"));
        void clearPromptContextSessionKey(draftBucketKey);
      };

      if (conversationTarget) {
        if (conversationTarget.disabled) return;
        clearComposerSurfaceSync(logicalSnap.trim());
        const payload = await awaitForComposer(buildClaudeComposerSendPayload({
          prompt: promptSnap, contextItems: contextSnap, images: imagesSnap,
          repositoryPath: session.repositoryPath, userBubbleMain: logicalSnap,
        }));
        rollbackDraft.images = attachDiskPathsToComposerImages(imagesSnap, payload.imageDiskPaths).map((img) => ({ ...img }));
        await awaitForComposer(conversationTarget.onSend(payload.outbound));
        addToHistory(historyPrompt, "normal", undefined, rollbackDraft.images);
        lastSentDraftRef.current = null;
        if (isCurrentComposer()) setHistoryIndex(-1);
        return;
      }

      if (mode === "steer") {
        if (!isSessionBusy || !steeringTarget) {
          throw new Error("当前会话没有可接收瞬时消息的运行中连接，内容已保留。");
        }
        clearComposerSurfaceSync(logicalSnap.trim());
        const payload = await awaitForComposer(buildClaudeComposerSendPayload({
          prompt: promptSnap,
          contextItems: contextSnap,
          images: imagesSnap,
          repositoryPath: session.repositoryPath,
          userBubbleMain: logicalSnap,
        }));
        rollbackDraft.images = attachDiskPathsToComposerImages(imagesSnap, payload.imageDiskPaths)
          .map((img) => ({ ...img }));
        // 原生 steering 在工具调用后的模型边界消费输入；不启动新轮次、不进入普通队列。
        await sendSessionSteering(steeringTarget, payload.outbound);
        onAppendUserMessage?.(session.id, payload.userBubblePrompt || logicalSnap);
        addToHistory(historyPrompt, "normal", undefined, rollbackDraft.images);
        if (isCurrentComposer()) {
          setHistoryIndex(-1);
          finalizeTranscriptBaselineAfterSend();
        }
        return;
      }

      const localSlashCommand = parseComposerLocalSlashCommand(
        logicalSnap,
        sessionExecutionEngine,
      );
      if (
        localSlashCommand &&
        isComposerLocalSlashEligible({
          text: logicalSnap,
          imageCount: imagesSnap.length,
          contextCount: contextSnap.length,
          codeSelectionRefCount: codeSelectionRefs.length,
          executionEngine: sessionExecutionEngine,
        })
      ) {
        // `/ultracode` 命令由本地拦截：先写 per-session override，再决定是否回投 prompt。
        // 与 connectionKind 不同的是 ultracode 不影响已 spawn 的回合，无需关子进程。
        if (localSlashCommand.kind === "ultracode" && onUpdateSessionUltracode) {
          const ultracodeCommand = localSlashCommand as ComposerLocalSlashCommand & {
            kind: "ultracode";
          };
          const decision = resolveUltracodeToggleDecision({
            command: ultracodeCommand,
            session,
            globalUltracodeEnabled,
          });
          clearComposerSurfaceSync(logicalSnap.trim());
          onUpdateSessionUltracode(decision.next);
          // 显式携带 prompt 时（`/ultracode <text>`），按正常 send 链路把 prompt 发出去；
          // 否则只是 toggle，不再 send。
          if (decision.prompt && decision.prompt.trim()) {
            // 复用底层 prompt 上下文，绕过本地清空：先 append user bubble 再走主链路。
            onAppendUserMessage?.(session.id, decision.prompt);
            // 立即滚到底，避免 toggle 后等下条 user 消息渲染才滚。
            // 与主链路一致：用 queueMicrotask + rAF 兜底聚焦。
            const followUpPrompt = decision.prompt;
            await dispatchExecute(session.id, followUpPrompt);
            return;
          }
          return;
        }
        const userText = logicalSnap.trim();
        clearComposerSurfaceSync(userText);
        if (localSlashCommand.kind === "goal") {
          addToHistory(historyPrompt, "normal", undefined, rollbackDraft.images);
        }
        // `/goal <文本>`、`/goal resume` 在空闲态会走正常回合派发，用户气泡由发送链路写入一次；
        // 回合运行中直接走 RPC 更新目标、不重开回合，此时仍需由这里写入用户气泡。
        const bubbleWrittenByTurn =
          composerLocalSlashDispatchesTurn(localSlashCommand) &&
          !(isSessionBusy && Boolean(session.claudeSessionId?.trim()));
        if (localSlashCommand.kind !== "clear" && !bubbleWrittenByTurn) {
          onAppendUserMessage?.(session.id, userText);
        }
        const pendingLabel = composerLocalSlashPendingMessage(localSlashCommand);
        if (pendingLabel) {
          onAppendSystemMessage?.(session.id, pendingLabel);
        }
        void executeComposerLocalSlashCommand(localSlashCommand, {
          sessionId: session.id,
          repositoryPath: session.repositoryPath,
          repositoryName: session.repositoryName,
          session,
          executionEngine: sessionExecutionEngine,
          compactSessionHistory: onCompactSessionHistory,
          clearSessionHistory: onClearSessionHistory,
          createNewSession: onCreateNewSession,
          startCodexGoal: dispatchCodexGoalTurn,
        })
          .then((result) => {
            if (result?.trim()) {
              onAppendSystemMessage?.(session.id, result);
            }
          })
          .catch((err: unknown) => {
            const errText = err instanceof Error ? err.message : String(err);
            onAppendSystemMessage?.(session.id, `斜杠命令失败：${errText}`);
            message.error(errText);
          });
        return;
      }

      // 普通会话仅在本条消息显式以 `@智能体名` 开头时派发，不继承已移除选择栏的接收者。
      const mentionAgents = /^[@＠]/.test(logicalSnap.trim())
        ? await awaitForComposer(loadCollabComposerAgentsForSend())
        : getCollabComposerAgents();
      const collabDecision = decideCollabComposerIntent({
        text: logicalSnap,
        selection: DEFAULT_COLLAB_COMPOSER_SELECTION,
        agents: mentionAgents,
        sessionRequirements: getCachedCollabSessionRequirements(session.id),
      });
      if (collabDecision.kind === "error") {
        message.warning(collabDecision.message);
        return;
      }
      if (collabDecision.kind === "dispatch") {
        clearComposerSurfaceSync(logicalSnap.trim());
        const agentName =
          getCollabComposerAgents().find((a) => a.id === collabDecision.agentId)?.name ?? "智能体";
        let body = collabDecision.body;
        let attachments: string[] = [];
        if (imagesSnap.length > 0 || contextSnap.length > 0) {
          const payload = await awaitForComposer(buildClaudeComposerSendPayload({
            prompt: singleTextPrompt(collabDecision.body),
            contextItems: contextSnap,
            images: imagesSnap,
            repositoryPath: session.repositoryPath,
            userBubbleMain: collabDecision.body,
          }));
          body = payload.outbound.replace(/\u200B/g, "").trim() || body;
          attachments = payload.imageDiskPaths.filter((p): p is string => typeof p === "string" && p.length > 0);
        }
        let outcome;
        try {
          outcome = await awaitForComposer(dispatchComposerToCollabAgent({
            originSessionId: session.id,
            agentId: collabDecision.agentId,
            agentName,
            mode: collabDecision.mode,
            body,
            requirementId: collabDecision.requirementId,
            attachments,
          }));
        } catch (e) {
          throw new Error(formatCollabError(e));
        }
        onAppendUserMessage?.(session.id, `@${agentName} ${collabDecision.body}`);
        onAppendSystemMessage?.(session.id, outcome.result.message);
        addToHistory(historyPrompt, "normal", undefined, rollbackDraft.images);
        lastSentDraftRef.current = null;
        if (isCurrentComposer()) setHistoryIndex(-1);
        void refreshCollabSessionRequirements(session.id);
        message.success(outcome.result.replayed ? "该发送已处理过，返回原需求" : outcome.result.message);
        return;
      }

      if (worktreeMode && !hudChrome) {
        const repoPath = gitRepositoryPath?.trim() || session.repositoryPath?.trim() || "";
        if (!repoPath) {
          message.warning("当前会话未关联 Git 仓库，无法使用隔离 Worktree 模式");
          return;
        }
        clearComposerSurfaceSync(logicalSnap.trim());
        let outbound = logicalSnap.trim();
        if (imagesSnap.length > 0 || contextSnap.length > 0) {
          const payload = await awaitForComposer(buildClaudeComposerSendPayload({
            prompt: promptSnap,
            contextItems: contextSnap,
            images: imagesSnap,
            repositoryPath: repoPath,
            userBubbleMain: logicalSnap,
          }));
          outbound = payload.outbound.replace(/\u200B/g, "").trim() || outbound;
          rollbackDraft.images = attachDiskPathsToComposerImages(
            imagesSnap,
            payload.imageDiskPaths,
          ).map((img) => ({ ...img }));
        }
        const title = logicalSnap.trim().slice(0, 48) || "隔离 Worktree 任务";
        const [created] = await launchParallelWorktreeTasks([
          {
            repositoryPath: repoPath,
            title,
            prompt: outbound,
            engine: sessionExecutionEngine,
            model: model || null,
          },
        ]);
        addToHistory(historyPrompt, "normal", undefined, rollbackDraft.images);
        lastSentDraftRef.current = null;
        if (isCurrentComposer()) {
          setHistoryIndex(-1);
          finalizeTranscriptBaselineAfterSend();
        }
        onAppendSystemMessage?.(
          session.id,
          `[Worktree 并行派发] 已在隔离分支 ${created?.branchName ?? ""} 后台启动「${title}」（引擎：${sessionExecutionEngine}），完成后将自动进入异步验收收件箱。`,
        );
        message.success("已派发到隔离 Worktree 后台执行，可继续输入下一条并行任务");
        return;
      }

      if (isSessionBusy && !onEnqueueAsPendingTask && !allowSendWhileBusy) {
        return;
      }

      if (hudChrome) {
        clearComposerSurfaceSync(logicalSnap.trim());
        const outbound = logicalSnap.trim();
        if (!outbound && imagesSnap.length === 0 && contextSnap.length === 0) {
          recoverDraft(rollbackDraft);
          return;
        }
        if (imagesSnap.length > 0 || contextSnap.length > 0) {
          try {
            const payload = await awaitForComposer(buildClaudeComposerSendPayload({
              prompt: promptSnap,
              contextItems: contextSnap,
              images: imagesSnap,
              repositoryPath: session.repositoryPath,
              userBubbleMain: logicalSnap,
            }));
            const built = payload.outbound.replace(/\u200B/g, "").trim();
            if (built) {
              if (
                onDispatchRepositoryMention?.({
                  prompt: built,
                  userBubblePrompt: logicalSnap,
                })
              ) {
                recordMissionMessage(logicalSnap);
                lastSentDraftRef.current = null;
                postSendEscUndoRef.current = rollbackDraft;
                finalizeTranscriptBaselineAfterSend();
                return;
              }
              await dispatchExecute(session.id, built);
              return;
            }
          } catch (error) {
            message.error(error instanceof Error ? error.message : "发送准备失败，请重试");
            recoverDraft(rollbackDraft);
            return;
          }
        }
        if (!outbound) {
          recoverDraft(rollbackDraft);
          return;
        }
        if (
          onDispatchRepositoryMention?.({
            prompt: outbound,
            userBubblePrompt: logicalSnap,
          })
        ) {
          recordMissionMessage(logicalSnap);
          lastSentDraftRef.current = null;
          postSendEscUndoRef.current = rollbackDraft;
          finalizeTranscriptBaselineAfterSend();
          return;
        }
        await dispatchExecute(session.id, outbound);
        return;
      }

      clearComposerSurfaceSync(logicalSnap.trim());

      // @Claude Code / @Codex 等执行环境派发：跳过完整 outbound 构建与默认指令无关等待，
      // 清空后立刻开火，缩短「输入框还停着 → 派发才开始」的体感延迟。
      const execPlanImmediate =
        onDispatchExecutionEnvironment != null
          ? parseExecutionEnvironmentDispatch(logicalSnap)
          : null;
      if (execPlanImmediate && onDispatchExecutionEnvironment) {
        const defaultInstructionPrefixForExec = resolveComposerSendDefaultInstructionPrefix(
          logicalSnap,
          composerDefaultInstruction,
          "main",
          "",
        );
        let appliedDefaultInstruction = "";
        let userBubblePrompt = logicalSnap;
        try {
          if (defaultInstructionPrefixForExec.trim() || imagesSnap.length > 0 || contextSnap.length > 0) {
            let instructionResolveContext: DefaultInstructionResolveContext | undefined;
            if (defaultInstructionPrefixForExec.trim()) {
              instructionResolveContext = await awaitForComposer(loadDefaultInstructionResolveContext(
                session.repositoryPath,
              ));
              appliedDefaultInstruction = resolveComposerSendDefaultInstructionApplied(
                logicalSnap,
                composerDefaultInstruction,
                "main",
                instructionResolveContext,
                "",
              );
            }
            if (imagesSnap.length > 0 || contextSnap.length > 0) {
              const payload = await awaitForComposer(buildClaudeComposerSendPayload({
                prompt: promptSnap,
                contextItems: contextSnap,
                images: imagesSnap,
                repositoryPath: session.repositoryPath,
                userBubbleMain: logicalSnap,
                defaultInstructionPrefix: defaultInstructionPrefixForExec,
                defaultInstructionResolveContext: instructionResolveContext,
              }));
              userBubblePrompt = payload.userBubblePrompt;
              rollbackDraft.images = attachDiskPathsToComposerImages(
                imagesSnap,
                payload.imageDiskPaths,
              ).map((img) => ({ ...img }));
            }
          }
        } catch (error) {
          message.error(error instanceof Error ? error.message : "发送准备失败，请重试");
          recoverDraft(rollbackDraft);
          return;
        }
        onTrackSendFlow?.({
          sessionId: session.id,
          composerText: logicalSnap.trim(),
          outboundText: execPlanImmediate.cleanedPrompt,
          nodes: [
            {
              label: "点击确认发送",
              timestamp: Date.now(),
              detail: "用户点击发送按钮或按下 Enter 触发发送。",
            },
            {
              label: "执行环境派发",
              timestamp: Date.now(),
              detail: `${SESSION_EXECUTION_ENGINE_LABELS[execPlanImmediate.executionEngine].short} · 并发 ${execPlanImmediate.sessionCount} 路`,
            },
          ],
        });
        recordMissionMessage(logicalSnap);
        lastSentDraftRef.current = null;
        postSendEscUndoRef.current = rollbackDraft;
        finalizeTranscriptBaselineAfterSend();
        void onDispatchExecutionEnvironment({
          prompt: logicalSnap,
          userBubblePrompt,
          ...(appliedDefaultInstruction ? { defaultInstructionApplied: appliedDefaultInstruction } : {}),
        });
        return;
      }

      if (
        imagesSnap.length === 0 &&
        contextSnap.length === 0 &&
        onDispatchRepositoryMention?.({ prompt: logicalSnap })
      ) {
        onTrackSendFlow?.({
          sessionId: session.id,
          composerText: logicalSnap.trim(),
          outboundText: logicalSnap.trim(),
          nodes: [
            {
              label: "点击确认发送",
              timestamp: Date.now(),
              detail: "用户点击发送按钮或按下 Enter 触发发送。",
            },
            {
              label: "仓库派发",
              timestamp: Date.now(),
              detail: "在目标仓库下新建会话执行",
            },
          ],
        });
        recordMissionMessage(logicalSnap);
        lastSentDraftRef.current = null;
        postSendEscUndoRef.current = rollbackDraft;
        finalizeTranscriptBaselineAfterSend();
        return;
      }

      const inferredDispatchTarget = inferPendingQueueTargetFromPrompt(
        promptSnap,
        modelDisplayLabel,
        employeesForDispatchRoute,
      );
      const fallbackDispatchTarget = resolveTextMentionTarget(
        logicalSnap,
        employeeMentions,
        teamMentions,
      );
      const resolvedDispatchTargetForDefaults =
        inferredDispatchTarget.targetType === "main" && fallbackDispatchTarget
          ? { ...inferredDispatchTarget, ...fallbackDispatchTarget }
          : inferredDispatchTarget;
      const terminalDefaultForSend =
        resolvedDispatchTargetForDefaults.targetType === "employee"
          ? resolveTerminalDefaultInstructionForEmployee(
              employeesForDispatchRoute,
              resolvedDispatchTargetForDefaults.targetEmployeeName,
            )
          : "";
      const defaultInstructionPrefixForSend = resolveComposerSendDefaultInstructionPrefix(
        logicalSnap,
        composerDefaultInstruction,
        resolvedDispatchTargetForDefaults.targetType,
        terminalDefaultForSend,
      );

      let instructionResolveContext: DefaultInstructionResolveContext | undefined;
      let appliedDefaultInstruction = "";
      if (defaultInstructionPrefixForSend.trim()) {
        instructionResolveContext = await awaitForComposer(loadDefaultInstructionResolveContext(
          session.repositoryPath,
        ));
        appliedDefaultInstruction = resolveComposerSendDefaultInstructionApplied(
          logicalSnap,
          composerDefaultInstruction,
          resolvedDispatchTargetForDefaults.targetType,
          instructionResolveContext,
          terminalDefaultForSend,
        );
      }
      const buildBubbleExecuteOptions = (
        bubble?: string,
        cursorAttachments?: ClaudeComposerExecuteBubbleOptions["cursorAttachments"],
      ): ClaudeComposerExecuteBubbleOptions | undefined => {
        const options: ClaudeComposerExecuteBubbleOptions = {};
        if (bubble?.trim()) options.userBubblePrompt = bubble;
        if (appliedDefaultInstruction) {
          options.defaultInstructionApplied = appliedDefaultInstruction;
        }
        if (cursorAttachments?.length) options.cursorAttachments = cursorAttachments;
        return Object.keys(options).length > 0 ? options : undefined;
      };

      if (isSessionBusy && !allowSendWhileBusy) {
        const enqueueAsPendingTask = onEnqueueAsPendingTask;
        if (!enqueueAsPendingTask) return;

        const sendFlowNodes: Array<{ label: string; timestamp: number; detail?: string }> = [];
        sendFlowNodes.push({
          label: "执行中入队",
          timestamp: Date.now(),
          detail: "会话占用中，本则消息仅加入待执行队列。",
        });
        let outbound: string;
        let userBubblePrompt: string;
        try {
          const payload = await awaitForComposer(buildClaudeComposerSendPayload({
            prompt: promptSnap,
            contextItems: contextSnap,
            images: imagesSnap,
            repositoryPath: session.repositoryPath,
            userBubbleMain: logicalSnap,
            defaultInstructionPrefix: defaultInstructionPrefixForSend,
            defaultInstructionResolveContext: instructionResolveContext,
          }));
          outbound = payload.outbound;
          userBubblePrompt = payload.userBubblePrompt;
          rollbackDraft.images = attachDiskPathsToComposerImages(
            imagesSnap,
            payload.imageDiskPaths,
          ).map((img) => ({ ...img }));
        } catch (error) {
          message.error(error instanceof Error ? error.message : "发送准备失败，请重试");
          recoverDraft(rollbackDraft);
          return;
        }
        sendFlowNodes.push({
          label: "构建发送消息",
          timestamp: Date.now(),
          detail: outbound.trim() || "(空)",
        });
        if (!outbound.trim()) {
          recoverDraft(rollbackDraft);
          return;
        }

        // 非 Claude 引擎：排队前同样改写或拦截斜杠命令，避免把 Claude 专用命令透传给其他引擎。
        if (!isClaudeEngine && outbound.trim().startsWith("/")) {
          const prepared = prepareSlashCommandOutboundForEngine(outbound, sessionExecutionEngine);
          if (prepared.blockMessage) {
            onAppendUserMessage?.(session.id, logicalSnap.trim());
            onAppendSystemMessage?.(session.id, prepared.blockMessage);
            return;
          }
          outbound = prepared.outbound;
        }

        const execPlanBusy = parseExecutionEnvironmentDispatch(logicalSnap);
        if (execPlanBusy && onDispatchExecutionEnvironment) {
          onTrackSendFlow?.({
            sessionId: session.id,
            composerText: logicalSnap.trim(),
            outboundText: execPlanBusy.cleanedPrompt,
            nodes: [
              ...sendFlowNodes,
              {
                label: "执行环境派发",
                timestamp: Date.now(),
                detail: `${SESSION_EXECUTION_ENGINE_LABELS[execPlanBusy.executionEngine].short} · 并发 ${execPlanBusy.sessionCount} 路`,
              },
            ],
          });
          recordMissionMessage(logicalSnap);
          postSendEscUndoRef.current = rollbackDraft;
          finalizeTranscriptBaselineAfterSend();
          void onDispatchExecutionEnvironment({
            prompt: logicalSnap,
            userBubblePrompt,
            ...(appliedDefaultInstruction ? { defaultInstructionApplied: appliedDefaultInstruction } : {}),
          });
          return;
        }

        if (
          onDispatchRepositoryMention?.({
            prompt: logicalSnap,
            userBubblePrompt,
            ...(appliedDefaultInstruction ? { defaultInstructionApplied: appliedDefaultInstruction } : {}),
          })
        ) {
          onTrackSendFlow?.({
            sessionId: session.id,
            composerText: logicalSnap.trim(),
            outboundText: outbound,
            nodes: [
              ...sendFlowNodes,
              {
                label: "仓库派发",
                timestamp: Date.now(),
                detail: "在目标仓库下新建会话执行",
              },
            ],
          });
          recordMissionMessage(logicalSnap);
          postSendEscUndoRef.current = rollbackDraft;
          finalizeTranscriptBaselineAfterSend();
          return;
        }

        addToHistory(historyPrompt, "normal", undefined, rollbackDraft.images);
        setHistoryIndex(-1);

        const inferredTarget = inferPendingQueueTargetFromPrompt(
          promptSnap,
          modelDisplayLabel,
          employeesForDispatchRoute,
        );
        const fallbackTarget = resolveTextMentionTarget(logicalSnap, employeeMentions, teamMentions);
        const target =
          inferredTarget.targetType === "main" && fallbackTarget
            ? {
                ...inferredTarget,
                ...fallbackTarget,
              }
            : inferredTarget;
        const dispatchPromptText =
          stripDispatchMentions(outbound, target.targetType, employeeMentions, teamMentions) || outbound;

        // 主会话占用时：终端/团队仍立即派发，各自独立执行体不入主会话 FIFO。
        if (target.targetType === "employee" || target.targetType === "team") {
          sendFlowNodes.push({
            label: "主会话占用中立即派发",
            timestamp: Date.now(),
            detail:
              target.targetType === "employee"
                ? `员工独立会话: ${target.targetEmployeeName?.trim() || target.executorLabel}`
                : `团队流程: ${target.targetWorkflowName?.trim() || target.executorLabel}`,
          });
          onTrackSendFlow?.({
            sessionId: session.id,
            composerText: logicalSnap.trim(),
            outboundText: dispatchPromptText,
            nodes: sendFlowNodes,
          });
          recordMissionMessage(logicalSnap);
          postSendEscUndoRef.current = rollbackDraft;
          finalizeTranscriptBaselineAfterSend();
          await dispatchExecute(
            session.id,
            dispatchPromptText,
            undefined,
            {
              targetType: target.targetType,
              targetEmployeeName: target.targetEmployeeName,
              targetWorkflowId: target.targetWorkflowId,
              targetWorkflowName: target.targetWorkflowName,
            },
            buildBubbleExecuteOptions(userBubblePrompt),
          );
          return;
        }

        const consumePending = enqueueAsPendingTask({
          promptText: dispatchPromptText,
          executeBubbleOptions: buildBubbleExecuteOptions(userBubblePrompt),
          ...target,
        });
        sendFlowNodes.push({
          label: "加入待执行队列",
          timestamp: Date.now(),
          detail: consumePending
            ? `任务ID: ${typeof consumePending === "string" ? consumePending : consumePending.id}`
            : "未返回任务ID",
        });
        sendFlowNodes.push({
          label: "分发执行目标",
          timestamp: Date.now(),
          detail: "主会话",
        });
        onTrackSendFlow?.({
          sessionId: session.id,
          composerText: logicalSnap.trim(),
          outboundText: dispatchPromptText,
          nodes: sendFlowNodes,
        });
        recordMissionMessage(logicalSnap);
        postSendEscUndoRef.current = rollbackDraft;
        finalizeTranscriptBaselineAfterSend();
        return;
      }

      const sendFlowNodes: Array<{ label: string; timestamp: number; detail?: string }> = [];
      sendFlowNodes.push({
        label: "点击确认发送",
        timestamp: Date.now(),
        detail: "用户点击发送按钮或按下 Enter 触发发送。",
      });

      let outbound: string;
      let userBubblePrompt: string | undefined;
      let cursorSendPayload: Awaited<ReturnType<typeof buildCursorComposerSendPayload>> | null = null;
      try {
        if (isCursorEngine && imagesSnap.length > 0) {
          cursorSendPayload = await awaitForComposer(buildCursorComposerSendPayload({
            prompt: promptSnap,
            contextItems: contextSnap,
            images: imagesSnap,
            repositoryPath: session.repositoryPath,
          }));
          outbound = cursorSendPayload.outbound;
          const paths = extractComposerAttachmentPathsFromText(outbound);
          rollbackDraft.images = attachDiskPathsToComposerImages(
            imagesSnap,
            imagesSnap.map((_, i) => paths[i] ?? null),
          ).map((img) => ({ ...img }));
        } else {
          const payload = await awaitForComposer(buildClaudeComposerSendPayload({
            prompt: promptSnap,
            contextItems: contextSnap,
            images: imagesSnap,
            repositoryPath: session.repositoryPath,
            userBubbleMain: logicalSnap,
            defaultInstructionPrefix: defaultInstructionPrefixForSend,
            defaultInstructionResolveContext: instructionResolveContext,
          }));
          outbound = payload.outbound;
          userBubblePrompt = payload.userBubblePrompt;
          rollbackDraft.images = attachDiskPathsToComposerImages(
            imagesSnap,
            payload.imageDiskPaths,
          ).map((img) => ({ ...img }));
        }
        lastSentDraftRef.current = rollbackDraft;
      } catch (error) {
        message.error(error instanceof Error ? error.message : "发送准备失败，请重试");
        recoverDraft(rollbackDraft);
        return;
      }
      sendFlowNodes.push({
        label: "构建发送消息",
        timestamp: Date.now(),
        detail: outbound.trim() || "(空)",
      });
      if (!outbound.trim()) {
        recoverDraft(rollbackDraft);
        return;
      }

      // 非 Claude 引擎：把斜杠命令改写为该引擎支持的形式；Claude 专用命令本地拦截提示。
      if (!isClaudeEngine && outbound.trim().startsWith("/")) {
        const prepared = prepareSlashCommandOutboundForEngine(outbound, sessionExecutionEngine);
        if (prepared.blockMessage) {
          onAppendUserMessage?.(session.id, logicalSnap.trim());
          onAppendSystemMessage?.(session.id, prepared.blockMessage);
          return;
        }
        outbound = prepared.outbound;
      }

      const execPlanIdle = parseExecutionEnvironmentDispatch(logicalSnap);
      if (execPlanIdle && onDispatchExecutionEnvironment) {
        sendFlowNodes.push({
          label: "执行环境派发",
          timestamp: Date.now(),
          detail: `${SESSION_EXECUTION_ENGINE_LABELS[execPlanIdle.executionEngine].short} · 并发 ${execPlanIdle.sessionCount} 路`,
        });
        onTrackSendFlow?.({
          sessionId: session.id,
          composerText: logicalSnap.trim(),
          outboundText: execPlanIdle.cleanedPrompt,
          nodes: sendFlowNodes,
        });
        recordMissionMessage(logicalSnap);
        lastSentDraftRef.current = null;
        postSendEscUndoRef.current = rollbackDraft;
        finalizeTranscriptBaselineAfterSend();
        void onDispatchExecutionEnvironment({
          prompt: logicalSnap,
          userBubblePrompt,
          ...(appliedDefaultInstruction ? { defaultInstructionApplied: appliedDefaultInstruction } : {}),
        });
        return;
      }

      if (
        onDispatchRepositoryMention?.({
          prompt: logicalSnap,
          userBubblePrompt,
          ...(appliedDefaultInstruction ? { defaultInstructionApplied: appliedDefaultInstruction } : {}),
        })
      ) {
        sendFlowNodes.push({
          label: "仓库派发",
          timestamp: Date.now(),
          detail: "在目标仓库下新建会话执行",
        });
        onTrackSendFlow?.({
          sessionId: session.id,
          composerText: logicalSnap.trim(),
          outboundText: outbound,
          nodes: sendFlowNodes,
        });
        recordMissionMessage(logicalSnap);
        lastSentDraftRef.current = null;
        postSendEscUndoRef.current = rollbackDraft;
        finalizeTranscriptBaselineAfterSend();
        return;
      }

      addToHistory(historyPrompt, "normal", undefined, rollbackDraft.images);
      setHistoryIndex(-1);

      let consumePending: string | PendingExecutionTask | undefined;
      let dispatchPromptText = outbound;
      let dispatchTargetForExecute: {
        targetType: "main" | "employee" | "team";
        targetEmployeeName?: string;
        targetWorkflowId?: string;
        targetWorkflowName?: string;
      } = { targetType: "main" };
      const inferredTargetEarly = inferPendingQueueTargetFromPrompt(
        promptSnap,
        modelDisplayLabel,
        employeesForDispatchRoute,
      );
      const fallbackTargetEarly = resolveTextMentionTarget(
        logicalSnap,
        employeeMentions,
        teamMentions,
      );
      const resolvedDispatchTarget =
        inferredTargetEarly.targetType === "main" && fallbackTargetEarly
          ? {
              ...inferredTargetEarly,
              ...fallbackTargetEarly,
            }
          : inferredTargetEarly;
      dispatchTargetForExecute = {
        targetType: resolvedDispatchTarget.targetType,
        targetEmployeeName: resolvedDispatchTarget.targetEmployeeName,
        targetWorkflowId: resolvedDispatchTarget.targetWorkflowId,
        targetWorkflowName: resolvedDispatchTarget.targetWorkflowName,
      };
      dispatchPromptText =
        stripDispatchMentions(
          outbound,
          resolvedDispatchTarget.targetType,
          employeeMentions,
          teamMentions,
        ) || outbound;

      let executeOptions = buildBubbleExecuteOptions(
        userBubblePrompt,
        cursorSendPayload?.cursorAttachments,
      );

      // @终端 / @团队 立即派发，不与其他执行体共用 FIFO（避免主会话排队阻塞终端/工作流）。
      const bypassPendingQueueForIndependentExecutor =
        resolvedDispatchTarget.targetType === "employee" ||
        resolvedDispatchTarget.targetType === "team";

      if (onEnqueueAsPendingTask && !bypassPendingQueueForIndependentExecutor) {
        const target = resolvedDispatchTarget;
        consumePending = onEnqueueAsPendingTask({
          promptText: dispatchPromptText,
          executeBubbleOptions: executeOptions,
          ...target,
        });
        sendFlowNodes.push({
          label: "加入待执行队列",
          timestamp: Date.now(),
          detail: consumePending
            ? `任务ID: ${typeof consumePending === "string" ? consumePending : consumePending.id}`
            : "未返回任务ID",
        });
        const dispatchTargetDetail =
          target.targetType === "employee"
            ? `员工独立会话: ${target.targetEmployeeName?.trim() || target.executorLabel}`
            : target.targetType === "team"
              ? `团队流程: ${target.targetWorkflowName?.trim() || target.executorLabel}`
              : "主会话";
        sendFlowNodes.push({
          label: "分发执行目标",
          timestamp: Date.now(),
          detail: dispatchTargetDetail,
        });
        // 后台自动压缩进行中：主会话被 /compact turn 占用。若此时直发会被压缩 turn 阻塞
        // （体感「点了没反应」）。改为入队——输入框立即释放、消息显示为排队中，压缩一结束
        //（session.status 转空闲，pendingDispatchGateKey 变化触发 flush）即自动派发本条消息。
        const queuedBehindBackgroundCompact = isBackgroundContextCompactInFlight(session.id);
        if (pendingExecutionTaskCount > 0 || queuedBehindBackgroundCompact) {
          sendFlowNodes.push({
            label: queuedBehindBackgroundCompact ? "等待后台整理完成" : "按序排队",
            timestamp: Date.now(),
            detail: queuedBehindBackgroundCompact
              ? "正在后台整理上下文，本消息已入队，整理完成后自动发送。"
              : "队列中仍有未派发任务，本消息已加入队尾，将在可派发窗口依次执行。",
          });
          onTrackSendFlow?.({
            sessionId: session.id,
            composerText: logicalSnap.trim(),
            outboundText: dispatchPromptText,
            nodes: sendFlowNodes,
          });
          recordMissionMessage(logicalSnap);
          lastSentDraftRef.current = null;
          postSendEscUndoRef.current = rollbackDraft;
          finalizeTranscriptBaselineAfterSend();
          return;
        }
      }
      sendFlowNodes.push({
        label: "提交会话执行",
        timestamp: Date.now(),
        detail: `会话ID: ${session.id}`,
      });
      onTrackSendFlow?.({
        sessionId: session.id,
        composerText: logicalSnap.trim(),
        outboundText: dispatchPromptText,
        nodes: sendFlowNodes,
      });
      recordMissionMessage(logicalSnap);
      lastSentDraftRef.current = null;
      postSendEscUndoRef.current = rollbackDraft;
      finalizeTranscriptBaselineAfterSend();
      await dispatchExecute(session.id, dispatchPromptText, consumePending, dispatchTargetForExecute, executeOptions);
      } catch (error) {
        if (composerCleared && failedDraft) recoverDraft(failedDraft);
        message.error(error instanceof Error ? error.message : "发送失败，请重试");
      } finally {
        // 旧发送的 finally 不得释放新会话的发送锁或抢走焦点。
        sendScope.finish(() => {
          composerSendInFlightRef.current = false;
          requestComposerRefocus(session.id);
        });
      }
    },
    [
      isSessionBusy,
      sessionExecutionEngine,
      steeringTarget,
      allowSendWhileBusy,
      hudChrome,
      prompt,
      contextItems,
      images,
      session,
      setImages,
      onDispatchExecutionEnvironment,
      onDispatchRepositoryMention,
      onEnqueueAsPendingTask,
      pendingExecutionTaskCount,
      isCursorEngine,
      modelDisplayLabel,
      onTrackSendFlow,
      onExecute,
      conversationTarget,
      reset,
      set,
      restoreComposerDraft,
      contextAdd,
      triggers,
      employeeMentions,
      teamMentions,
      employeesForDispatchRoute,
      draftBucketKey,
      recordMissionMessage,
      clearSpeechIdleAutoSendTimer,
      flushPendingSpeechForSend,
      onComposerInputClearedForSend,
      finalizeTranscriptBaselineAfterSend,
      onAppendSystemMessage,
      dispatchCodexGoalTurn,
      onAppendUserMessage,
      onCompactSessionHistory,
      onClearSessionHistory,
      onCreateNewSession,
      composerDefaultInstruction,
      worktreeMode,
      gitRepositoryPath,
      model,
    ],
  );

  handleSendRef.current = handleSend;

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const direction = composerArrowShortcut(e.nativeEvent);
      if (direction && tryPromptHistoryNavigationRef.current(direction)) {
        e.preventDefault();
      }
    },
    [],
  );

  const removeImage = useCallback((id: string) => {
    setImages((prev) => prev.filter((img) => img.id !== id));
  }, [setImages]);

  const replaceImage = useCallback((id: string, next: ImageAttachmentPart) => {
    setImages((prev) => prev.map((img) => (img.id === id ? next : img)));
  }, [setImages]);

  const addImageFilesFromList = useCallback((fileList: FileList | File[]) => {
    for (const file of Array.from(fileList)) {
      if (!isImageFile(file)) continue;
      const reader = new FileReader();
      reader.onerror = () => {
        console.error("[composer] FileReader.readAsDataURL failed:", file.name, reader.error);
      };
      reader.onload = () => {
        setImagesRef.current((prev) => [
          ...prev,
          {
            type: "image" as const,
            id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            filename: file.name || "pasted-image.png",
            mime: file.type || "image/png",
            dataUrl: reader.result as string,
          },
        ]);
      };
      reader.readAsDataURL(file);
    }
  }, []);

  const addImageFilesFromListRef = useRef(addImageFilesFromList);
  addImageFilesFromListRef.current = addImageFilesFromList;

  /** Semi Upload.beforeUpload：粘贴走 manualUpload→insert，必须挂载 Upload 才能进这里。 */
  const handleSemiBeforeUpload = useCallback((args: BeforeUploadProps) => {
    const raw = args.file?.fileInstance instanceof File ? args.file.fileInstance : null;
    if (raw && isImageFile(raw)) {
      addImageFilesFromListRef.current([raw]);
    }
    return false;
  }, []);

  const semiUploadProps = useMemo(
    () => ({
      // beforeUpload 恒 false：不实际上传，仅借 Upload 承接 Semi 粘贴；action 为类型必填占位
      action: "",
      showUploadList: false as const,
      beforeUpload: handleSemiBeforeUpload,
    }),
    [handleSemiBeforeUpload],
  );

  /**
   * 文件树 / 系统文件名插入 `@路径`：优先 Tiptap 增量 insertContent，避免整篇 setContent；
   * 并压制 @ 触发，防止尾随空格被 Semi 吞掉后打开全仓文件搜索面板导致卡顿。
   */
  const insertAtPathMentions = useCallback((relativePaths: readonly string[]) => {
    const surface = plainSurfaceRef.current;
    if (!surface || relativePaths.length === 0) return;

    surface.focus();
    const plain = surface.getPlain();
    const cur = surface.getCursor();
    const built = buildComposerAtPathMentionsInsertion(plain, cur, relativePaths);
    if (!built) return;

    const ed = aiChatRef.current?.getEditor?.() as
      | {
          chain?: () => {
            focus: (pos?: string) => { insertContent: (v: string) => { run: () => void } };
          };
        }
      | undefined;

    suppressAtTriggerAfterMentionInsertRef.current = true;
    triggers.dismiss();

    if (ed?.chain) {
      try {
        ed.chain().focus().insertContent(built.insertion).run();
        const actual =
          readSemiEditorPlain(aiChatRef.current?.getEditor?.()) || built.nextPlain;
        lastEditorPlainRef.current = actual;
        cursorRef.current = built.nextCursor;
        syncCanSendComposer(actual);
        // React prompt 由 insertContent → onContentChange 防抖回流；此处避免立刻 set 触发整树重渲。
        queueMicrotask(() => {
          repairTiptapTrailingSpaceIfNeeded(aiChatRef.current, built.nextPlain);
          focusComposerAtPlainOffset(aiChatRef.current, built.nextCursor);
          suppressAtTriggerAfterMentionInsertRef.current = false;
          triggers.dismiss();
        });
        return;
      } catch {
        /* fall through to setPlainAndCursor */
      }
    }

    surface.setPlainAndCursor(built.nextPlain, built.nextCursor);
    queueMicrotask(() => {
      suppressAtTriggerAfterMentionInsertRef.current = false;
      triggers.dismiss();
    });
  }, [syncCanSendComposer, triggers]);

  /** 添加结果只写回发起操作的会话，失败按文件提示并保留其它成功项。 */
  const importAttachments = useCallback(async (
    sources: Array<File | string>,
  ) => {
    const generation = composerSessionGenerationRef.current;
    attachmentImportsRef.current += 1;
    try {
      for (const source of sources) {
        if (composerSessionGenerationRef.current !== generation) return;
        try {
          const result: ComposerFileAttachment = typeof source === "string"
            ? await prepareComposerFilePath(source)
            : await prepareComposerBrowserFile(session.repositoryPath, source);
          if (composerSessionGenerationRef.current !== generation) return;
          if ("image" in result) setImagesRef.current((prev) => [...prev, result.image]);
          else contextAdd({ type: "file", path: result.path, key: `file:${result.path}` });
        } catch (error) {
          if (composerSessionGenerationRef.current === generation) {
            message.error(`添加文件失败：${typeof source === "string" ? source : source.name}（${String(error)}）`);
          }
        }
      }
    } finally {
      attachmentImportsRef.current -= 1;
    }
  }, [session.repositoryPath, contextAdd, message]);

  const handleNativeFilesDropped = useCallback((files: File[]) => {
    void importAttachments(files);
  }, [importAttachments]);

  /** 右栏「开发文件」树拖入：保留已有的 `@仓库相对路径` 插入能力。 */
  const handleRepositoryPathsDropped = useCallback(
    (paths: string[]) => {
      insertAtPathMentions(paths);
    },
    [insertAtPathMentions],
  );

  const handleInputAreaDragOver = useCallback(
    (e: React.DragEvent) => {
      if (!isComposerFileLikeDrag(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setDragOverNativeFiles((prev) => (prev ? prev : true));
      if (!dragOverLoggedRef.current) {
        dragOverLoggedRef.current = true;
        logClaudeDrop("inputArea.dragOver.first", {
          isSessionBusy: session.status === "running" || session.status === "connecting",
          dropEffect: e.dataTransfer.dropEffect,
          types: [...e.dataTransfer.types],
          itemSummary: e.dataTransfer.items
            ? [...e.dataTransfer.items].map((it) => ({ kind: it.kind, type: it.type }))
            : [],
        });
      }
    },
    [session.status],
  );

  const handleInputAreaDragLeave = useCallback((e: React.DragEvent) => {
    const next = e.relatedTarget as Node | null;
    if (!next || !e.currentTarget.contains(next)) {
      setDragOverNativeFiles(false);
      dragOverLoggedRef.current = false;
      logClaudeDrop("inputArea.dragLeave", {
        relatedIsNull: next === null,
        relatedNodeName: next && "nodeName" in next ? (next as Node).nodeName : undefined,
      });
    }
  }, []);

  /** 捕获阶段处理：先于 Tiptap/可编辑区收到 drop，避免浏览器按 `text/plain` 插入路径导致重复。 */
  const handleInputAreaDropCapture = useCallback(
    (e: React.DragEvent) => {
      if (!isWiseRepositoryFileDrag(e)) return;
      dragOverLoggedRef.current = false;
      e.preventDefault();
      e.stopPropagation();
      setDragOverNativeFiles(false);
      const paths = getWiseRepositoryFileDragPaths(e);
      logClaudeDrop("inputArea.dropCapture.repo_paths", { paths });
      if (paths.length > 0) {
        handleRepositoryPathsDropped(paths);
      }
    },
    [handleRepositoryPathsDropped],
  );

  const handleInputAreaDrop = useCallback(
    (e: React.DragEvent) => {
      dragOverLoggedRef.current = false;
      logClaudeDrop("inputArea.drop.received", {
        targetTag: (e.target as HTMLElement | null)?.tagName,
        currentClass: (e.currentTarget as HTMLElement).className?.slice?.(0, 80),
      });
      if (!isNativeFileDrag(e)) {
        logClaudeDrop("inputArea.drop.skip", {
          reason: "not_native_file_drag",
          types: [...e.dataTransfer.types],
        });
        return;
      }
      e.preventDefault();
      setDragOverNativeFiles(false);
      const dtFiles = e.dataTransfer.files;
      if (!dtFiles?.length) {
        logClaudeDrop("inputArea.drop.skip", {
          reason: "dataTransfer.files_empty",
          types: [...e.dataTransfer.types],
          items: e.dataTransfer.items
            ? [...e.dataTransfer.items].map((it) => ({ kind: it.kind, type: it.type }))
            : [],
        });
        return;
      }
      const files = Array.from(dtFiles);
      logClaudeDrop("inputArea.drop.dispatch", { count: files.length, names: files.map((f) => f.name) });
      handleNativeFilesDropped(files);
    },
    [handleNativeFilesDropped],
  );

  /**
   * Semi AIChatInput 在 showUploadButton=false 时不挂载 Upload，
   * 其内部 paste→manualUpload 会静默丢图；React 冒泡 onPaste 也不够稳（TipTap 先吃事件）。
   * 在输入区 capture 阶段拦截图片，写入 ImageThumbnails 用的 draft store。
   */
  const handleInputAreaPaste = useCallback(
    (e: ClipboardEvent | React.ClipboardEvent) => {
      const imageFiles = collectClipboardImageFiles(e.clipboardData);
      if (imageFiles.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        addImageFilesFromList(imageFiles);
        return;
      }
      trimComposerPaste(e, aiChatRef.current?.getEditor?.());
      // 纯文本粘贴：整块插入内容不应触发 @ / 指令弹出，否则粘贴的邮箱/路径/单斜杠会误开
      // 弹出面板与文件搜索查询造成卡顿。仅当用户未处于主动 @ / 指令补全中才抑制——
      // 若已在补全（如已输入 `@src/` 想粘贴补全路径），保留 trigger 让 detect 扩展 query。
      // 取舍：粘贴的合法 `/cmd` 也按字面插入、不自动弹出补全（继续输入仍会正常触发）。
      if (!triggers.getMode()) {
        suppressTriggerAfterPasteUntilRef.current = Date.now() + PASTE_TRIGGER_SUPPRESS_MS;
      }
    },
    [addImageFilesFromList, triggers],
  );

  const inputAreaRef = useRef<HTMLDivElement>(null);
  const handleInputAreaPasteRef = useRef(handleInputAreaPaste);
  handleInputAreaPasteRef.current = handleInputAreaPaste;

  useEffect(() => {
    const el = inputAreaRef.current;
    if (!el) return;
    const onPasteCapture = (e: ClipboardEvent) => {
      handleInputAreaPasteRef.current(e);
    };
    el.addEventListener("paste", onPasteCapture, true);
    return () => el.removeEventListener("paste", onPasteCapture, true);
  }, []);

  const handleFileAttach = useCallback(() => {
    if (isTauri()) {
      const generation = composerSessionGenerationRef.current;
      void openFileDialog({ multiple: true, directory: false, title: "添加文件" })
        .then((paths) => {
          if (paths && composerSessionGenerationRef.current === generation) {
            return importAttachments(Array.isArray(paths) ? paths : [paths]);
          }
        }).catch((error) => message.error(`打开文件选择器失败：${String(error)}`));
      return;
    }
    // 浏览器预览也挂载 input，避免部分 WebView 忽略游离节点的 click。
    const generation = composerSessionGenerationRef.current;
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = "*/*";
    input.style.display = "none";
    input.onchange = () => {
      if (input.files && composerSessionGenerationRef.current === generation) {
        void importAttachments(Array.from(input.files));
      }
      input.remove();
    };
    input.oncancel = () => input.remove();
    document.body.appendChild(input);
    input.click();
  }, [importAttachments, message]);

  const handleFileAttachRef = useRef(handleFileAttach);
  useEffect(() => {
    handleFileAttachRef.current = handleFileAttach;
  }, [handleFileAttach]);

  /** ⌘I / Ctrl+I：与附件按钮相同，打开系统文件选择。 */
  useEffect(() => {
    function onGlobalKey(e: KeyboardEvent) {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod || e.shiftKey || e.altKey) return;
      if (!(e.code === "KeyI" || e.key === "i" || e.key === "I")) return;
      e.preventDefault();
      handleFileAttachRef.current();
    }
    window.addEventListener("keydown", onGlobalKey, { capture: true });
    return () => window.removeEventListener("keydown", onGlobalKey, { capture: true });
  }, []);

  const composerCommonPhraseBindingsRef = useRef(composerCommonPhraseBindings);
  composerCommonPhraseBindingsRef.current = composerCommonPhraseBindings;
  const atMentionShortcutBindingsRef = useRef(atMentionShortcutBindings);
  atMentionShortcutBindingsRef.current = atMentionShortcutBindings;

  /** 可配置的 @ 提及插入 / 常用语发送快捷键（输入框聚焦时）。 */
  useEffect(() => {
    function onComposerShortcutKey(e: KeyboardEvent) {
      // 常用语和 @ 快捷键都要求修饰键。普通打字无需逐窗查询焦点和解析所有绑定。
      if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) return;
      if (isActiveImeCompositionEvent(e, imeCompositionStateRef.current.composing)) return;
      if (!isWiseAppFocused()) return;
      if (triggers.getMode()) return;
      const shell = shellRef.current;
      if (!shell || !isProseMirrorFocused(shell)) return;

      const phraseBindings = composerCommonPhraseBindingsRef.current;
      for (const binding of phraseBindings) {
        if (!chordMatchesKeyboardEvent(binding.chord, e)) continue;
        e.preventDefault();
        e.stopPropagation();
        if (binding.action === "insert") {
          const surface = plainSurfaceRef.current;
          if (surface) {
            applyComposerCommonPhraseToSurface(surface, binding);
          }
        } else {
          void handleSendRef.current(binding.text);
        }
        return;
      }

      const atBindings = atMentionShortcutBindingsRef.current;
      for (const binding of atBindings) {
        if (!chordMatchesKeyboardEvent(binding.chord, e)) continue;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    }
    window.addEventListener("keydown", onComposerShortcutKey, { capture: true });
    return () => window.removeEventListener("keydown", onComposerShortcutKey, { capture: true });
  }, [session.id, triggers]);

  const applyComposerCommonPhrase = useCallback((phrase: ComposerCommonPhrase) => {
    if (resolveComposerCommonPhraseAction(phrase) === "insert") {
      const surface = plainSurfaceRef.current;
      if (!surface) return;
      applyComposerCommonPhraseToSurface(surface, phrase);
      return;
    }
    void handleSendRef.current(phrase.text);
  }, []);

  useEffect(() => {
    function handleApplyCommonPhrase(event: Event) {
      const custom = event as CustomEvent<ApplyComposerCommonPhraseDetail>;
      const targetSessionId = custom.detail?.sessionId?.trim();
      if (!targetSessionId || targetSessionId !== session.id) return;
      const phrase = custom.detail?.phrase;
      if (!phrase?.text) return;
      applyComposerCommonPhrase(phrase);
    }
    window.addEventListener(
      WISE_UI_EVENT_APPLY_COMPOSER_COMMON_PHRASE,
      handleApplyCommonPhrase as EventListener,
    );
    return () => {
      window.removeEventListener(
        WISE_UI_EVENT_APPLY_COMPOSER_COMMON_PHRASE,
        handleApplyCommonPhrase as EventListener,
      );
    };
  }, [applyComposerCommonPhrase, session.id]);

  useEffect(() => {
    const drain = () => {
      for (const text of takePendingSelections(session.id)) {
        contextAdd({ type: "file", path: "", quoteText: text, key: `quote:${crypto.randomUUID()}` });
      }
    };
    const apply = (event: Event) => {
      if ((event as CustomEvent<string>).detail === session.id) drain();
    };
    window.addEventListener("wise:selection-composer-ready", apply);
    drain();
    return () => window.removeEventListener("wise:selection-composer-ready", apply);
  }, [session.id, contextAdd]);

  useEffect(() => {
    return registerGlobalAtMentionShortcutRecipient(session.id, (targetKey) => {
      const binding = atMentionShortcutBindingsRef.current.find((b) => b.targetKey === targetKey);
      if (!binding) return;
      const surface = plainSurfaceRef.current;
      if (!surface) return;
      let next = insertPlainAt(surface.getPlain(), surface.getCursor(), binding.insertionText);
      next = ensureSpaceAfterAtInsert(next.plain, next.cursor);
      surface.setPlainAndCursor(next.plain, next.cursor);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          surface.focus();
        });
      });
    });
  }, [session.id]);

  const handleScreenshot = useCallback(async () => {
    const result = await captureScreenshot();
    if (!result) return;
    const part = screenshotResultToImagePart(result);
    // 必须走 ref：await screencapture 期间 draftBucketKey/setImages 可能已换新
    setImagesRef.current((prev) => [...prev, part]);
    // screencapture 结束后系统焦点在别处：先聚焦当前输入面，再在下一帧聚焦编辑器（WKWebView 上更稳）
    try {
      await wiseFocusActiveComposerSurface();
    } catch {
      /* 浏览器 dev / 非 Tauri */
    }
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        aiChatRef.current?.focusEditor?.("end");
      });
    });
  }, []);

  useLayoutEffect(() => {
    if (!hudChrome) return;
    onHudOverlayChange?.(Boolean(triggerMode) || hudRepoSelect.overlayWanted);
  }, [hudChrome, hudRepoSelect.overlayWanted, onHudOverlayChange, triggerMode]);

  const repositoryPickerSelect = useMemo(() => {
    if (!dualPaneRepositoryPicker) return null;
    const select = (
      <Select
        size="small"
        variant="borderless"
        className="app-claude-dual-pane-repo-picker"
        classNames={{
          popup: {
            root: hudChrome
              ? "app-claude-dual-pane-repo-picker-dropdown app-hud-repo-picker-dropdown"
              : "app-claude-dual-pane-repo-picker-dropdown",
          },
        }}
        popupMatchSelectWidth={false}
        listHeight={280}
        placement={hudChrome ? "topRight" : undefined}
        builtinPlacements={hudChrome ? HUD_SELECT_BUILTIN_PLACEMENTS : undefined}
        popupAlign={hudChrome ? HUD_SELECT_POPUP_ALIGN : undefined}
        getPopupContainer={hudChrome ? hudSelectPopupContainer : undefined}
        showSearch
        optionFilterProp="label"
        title="切换仓库"
        aria-label="选择仓库"
        value={dualPaneRepositoryPicker.valueKey}
        open={hudChrome ? hudRepoSelect.open : undefined}
        onOpenChange={hudChrome ? hudRepoSelect.onOpenChange : undefined}
        options={(() => {
          const repositories = dualPaneRepositoryPicker.repositories ?? [];
          const projects = dualPaneRepositoryPicker.projects ?? [];
          const includeProjects = Boolean(dualPaneRepositoryPicker.onSelectProjectId);
          const flat = buildWorkspaceRepositoryFlatSelectOptions(projects, repositories, {
            includeProjects,
          });
          const valueKey = dualPaneRepositoryPicker.valueKey;
          if (
            valueKey.startsWith("project:") &&
            !flat.some((item) => item.value === valueKey)
          ) {
            const projectId = valueKey.slice("project:".length);
            const project = projects.find((item) => item.id === projectId);
            if (project) {
              flat.unshift({
                value: valueKey,
                label: project.name?.trim() || "未命名工作区",
                kind: "project",
              });
            }
          }
          return flat.map((item) => ({
            value: item.value,
            label: item.label,
          }));
        })()}
        onChange={(value) => {
          const raw = String(value ?? "");
          if (raw.startsWith("repo:")) {
            dualPaneRepositoryPicker.onSelectRepositoryId(Number(raw.slice(5)));
            return;
          }
          if (raw.startsWith("project:")) {
            dualPaneRepositoryPicker.onSelectProjectId?.(raw.slice(8));
          }
        }}
        placeholder="选择仓库"
      />
    );
    if (!hudChrome) return select;
    return (
      <div className="app-hud-repo-anchor" onMouseDown={hudRepoSelect.prepareOverlay}>
        {select}
      </div>
    );
  }, [dualPaneRepositoryPicker, hudChrome, hudRepoSelect.open, hudRepoSelect.onOpenChange, hudRepoSelect.prepareOverlay]);

  /** 与 Semi 底栏同一行：左侧附件 / 截屏 */
  // Semi 每次输入都会调用两个 render prop。复用底栏 JSX，让 React 跳过未变化的控件。
  const semiConfigureArea = useMemo(() => {
    if (hudChrome) {
      return <div className="app-claude-semi-footer-toolbar-left" />;
    }
    const hasLeftIcons =
      composerFooterChrome.showComposerFooterAttachButton ||
      composerFooterChrome.showComposerFooterScreenshotButton ||
      (composerFooterChrome.showComposerFooterVoiceButton && speechDictation.supported);
    return (
      <div
        className="app-claude-semi-footer-toolbar-left"
        /* Semi AIChatInput 根节点 onClick 会对「非富文本区」调用 focusEditor()，会抢走 Select/Dropdown 的焦点；阻止冒泡到底栏外层的 Semi 容器 */
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        {hasLeftIcons ? (
          <span className="app-claude-composer-icon-group">
            {composerFooterChrome.showComposerFooterAttachButton ? (
              <Button
                type="text"
                size="small"
                className="app-claude-composer-attach-btn"
                onClick={handleFileAttach}
                aria-label="添加文件"
                title="添加图片或文件（⌘I / Ctrl+I）"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="12" y1="5" x2="12" y2="19" />
                  <line x1="5" y1="12" x2="19" y2="12" />
                </svg>
              </Button>
            ) : null}
            {composerFooterChrome.showComposerFooterScreenshotButton ? (
              <Button
                type="text"
                size="small"
                className="app-claude-composer-screenshot-btn"
                onClick={handleScreenshot}
                title="截屏并标注（F3）：智能框选、画框、箭头、滚动截屏"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="2" y="3" width="20" height="14" rx="2" />
                  <circle cx="12" cy="10" r="3" />
                  <path d="M7 21h10" />
                  <path d="M12 17v4" />
                </svg>
              </Button>
            ) : null}
            {composerFooterChrome.showComposerFooterVoiceButton && speechDictation.supported ? (
              <Popover
                content={voiceSettingsPanel}
                trigger="contextMenu"
                placement="topLeft"
                open={speechMenuOpen}
                onOpenChange={setSpeechMenuOpen}
                arrow={false}
                overlayClassName="app-composer-voice-panel-popover"
              >
                <span className="app-claude-composer-voice-trigger-wrap">
                {voiceBubblePhase !== "idle" ? (
                  <ComposerVoiceDictationBubble
                    phase={voiceBubblePhase}
                    levelRef={voiceLevelRef}
                    previewText={speechPreviewText}
                    onCancel={() => speechDictation.cancel()}
                    onFinalizeNow={() => {
                      // manual 模式：直接停 + finalize 当前段（保留 listening=false）。
                      // silenceAutoSend 模式：等价于 toggle 的"按一下停"，不影响后续自动发送节奏。
                      if (speechPrefs.sendMode === "manual") {
                        speechDictation.finalizeSegment({ continueListening: false });
                      } else {
                        speechDictation.stop();
                      }
                    }}
                  />
                ) : null}
                <HoverHint
                  title={
                    speechDictation.transcribing
                      ? speechDictation.engine === "sensevoice"
                        ? "正在 SenseVoice 转写…"
                        : "正在本地转写…"
                      : speechPolishing
                        ? "正在整理转写…"
                        : speechDictation.listening
                          ? speechPrefs.sendMode === "silenceAutoSend"
                            ? `听写中：停顿 ${silenceIdleSecondsLabel} 秒自动发送`
                            : "听写中：点击停止，或松开 ⌥V / Alt+V 结束并整理入框"
                          : "点击开始听写；⌥V / Alt+V 按住说话（全局），松开自动整理入框"
                  }
                  placement="top"
                >
                  <Button
                    type="text"
                    size="small"
                    className={
                      speechDictation.listening
                        ? "app-claude-composer-voice-btn app-claude-composer-voice-btn--active"
                        : "app-claude-composer-voice-btn"
                    }
                    disabled={
                      (isSessionBusy && !speechKeepAliveDuringBusy) ||
                      ((speechDictation.transcribing || speechPolishing) &&
                        !speechDictation.listening)
                    }
                    loading={
                      (speechDictation.transcribing || speechPolishing) &&
                      !speechDictation.listening
                    }
                    aria-pressed={speechDictation.listening}
                    aria-label={
                      speechDictation.transcribing
                        ? "正在转写"
                        : speechPolishing
                          ? "正在整理转写"
                          : speechDictation.listening
                          ? composerSpeechStopHint(speechDictation.engine)
                          : `开始${composerSpeechEngineHint(speechDictation.engine)}`
                    }
                    onClick={() => speechDictation.toggle()}
                    style={
                      speechDictation.listening
                        ? { color: "var(--ant-color-error)" }
                        : undefined
                    }
                  >
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden
                    >
                      <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z" />
                      <path d="M19 10v1a7 7 0 0 1-14 0v-1" />
                      <line x1="12" y1="19" x2="12" y2="22" />
                      <line x1="8" y1="22" x2="16" y2="22" />
                    </svg>
                  </Button>
                </HoverHint>
                </span>
              </Popover>
            ) : null}
          </span>
        ) : null}
        {hasLeftIcons && !conversationTarget ? (
          <span className="app-claude-composer-toolbar-divider" aria-hidden="true" />
        ) : null}
        {/* 引擎权限预设：紧挨分隔线右侧（Semi 输入底栏可见工具区） */}
        {!conversationTarget && isCodexEngineFamily ? (
          <CodexPermissionModeBadge
            iconOnly={
              compactFooterChrome ||
              paneCount > 1 ||
              composerFooterChrome.composerFooterTriggerDisplayMode === "icon"
            }
          />
        ) : null}
        {!conversationTarget && isClaudeEngine ? (
          <ClaudePermissionModeBadge
            iconOnly={
              compactFooterChrome ||
              paneCount > 1 ||
              composerFooterChrome.composerFooterTriggerDisplayMode === "icon"
            }
          />
        ) : null}
        {!conversationTarget && isAntigravityEngine ? (
          <AntigravityPermissionModeBadge
            iconOnly={
              compactFooterChrome ||
              paneCount > 1 ||
              composerFooterChrome.composerFooterTriggerDisplayMode === "icon"
            }
          />
        ) : null}
        {!conversationTarget ? (
          <ComposerWorktreeModeToggle
            enabled={worktreeMode}
            onToggle={setWorktreeMode}
            repositoryPath={gitRepositoryPath?.trim() || session.repositoryPath}
            repositoryName={session.repositoryName}
            iconOnly={
              compactFooterChrome ||
              paneCount > 1 ||
              composerFooterChrome.composerFooterTriggerDisplayMode === "icon"
            }
          />
        ) : null}
        {repositoryPickerSelect}
        {shouldShowStopButton(composerBusy, Boolean(_onCancel)) && !showActionStopButton ? (
          <HoverHint title="结束当前运行（会话消息区内 Esc）" placement="top">
            <Button
              type="text"
              size="small"
              className="app-claude-semi-footer-stop-btn"
              aria-label="结束当前运行"
              onClick={() => _onCancel()}
            >
              结束
            </Button>
          </HoverHint>
        ) : null}
      </div>
    );
  }, [
    conversationTarget,
    composerFooterChrome,
    showActionStopButton,
    handleFileAttach,
    handleScreenshot,
    hudChrome,
    isAntigravityEngine,
    isClaudeEngine,
    isCodexEngineFamily,
    isSessionBusy,
    _onCancel,
    voiceBubblePhase,
    voiceLevelRef,
    silenceIdleSecondsLabel,
    speechDictation.cancel,
    speechDictation.finalizeSegment,
    speechDictation.stop,
    speechDictation.engine,
    speechDictation.listening,
    speechDictation.supported,
    speechDictation.toggle,
    speechDictation.transcribing,
    speechKeepAliveDuringBusy,
    speechMenuOpen,
    speechPolishing,
    speechPreviewText,
    speechPrefs.sendMode,
    voiceSettingsPanel,
    compactFooterChrome,
    paneCount,
    repositoryPickerSelect,
    worktreeMode,
    gitRepositoryPath,
    session.repositoryPath,
    session.repositoryName,
  ]);
  const renderSemiComposerConfigureArea = useCallback(() => semiConfigureArea, [semiConfigureArea]);
  const codexPersistentControl = useMemo(
    () => (
      <Checkbox
        checked={codexPersistent}
        disabled={codexPersistentPending}
        onChange={(event) => {
          void setCodexPersistent(event.target.checked).catch(() =>
            message.error("切换常驻模式失败，请重试"),
          );
        }}
      >
        常驻
      </Checkbox>
    ),
    [codexPersistent, codexPersistentPending, setCodexPersistent],
  );

  const reasoningIconOnly =
    compactFooterChrome || composerFooterChrome.composerFooterTriggerDisplayMode === "icon";
  const reasoningControl = useMemo(() => {
    if (sessionExecutionEngine === "codex-rpc") {
      return (
        <ComposerCodexReasoningEffortBadge
          sessionId={session.id}
          effort={session.codexReasoningEffort}
          onEffortChange={onUpdateSessionCodexReasoningEffort}
          disabled={isSessionBusy}
          iconOnly={reasoningIconOnly}
        />
      );
    }
    if (isClaudeEngine) {
      return (
        <ComposerClaudeReasoningEffortBadge
          effort={session.claudeReasoningEffort}
          onEffortChange={onUpdateSessionClaudeReasoningEffort}
          disabled={isSessionBusy}
          iconOnly={reasoningIconOnly}
        />
      );
    }
    return undefined;
  }, [
    isClaudeEngine,
    isSessionBusy,
    onUpdateSessionClaudeReasoningEffort,
    onUpdateSessionCodexReasoningEffort,
    reasoningIconOnly,
    session.claudeReasoningEffort,
    session.codexReasoningEffort,
    session.id,
    sessionExecutionEngine,
  ]);

  const semiRuntimeControls = useMemo(
    () => hudChrome ? null : (
      <>
        {conversationTarget?.footer}
        {!conversationTarget && composerFooterChrome.showComposerFooterRuntimeSettings ? (
          <ComposerRuntimeSettingsTrigger
            engine={sessionExecutionEngine}
            codexPersistentControl={codexPersistentControl}
            codexAvailable={codexAvailable}
            cursorAvailable={cursorAvailable}
            opencodeAvailable={opencodeAvailable}
            qoderAvailable={qoderAvailable}
            antigravityAvailable={antigravityAvailable}
            deepseekAvailable={deepseekAvailable}
            codebuddyAvailable={codebuddyAvailable}
            disabled={isSessionBusy}
            onEngineChange={paneCount > 1 ? undefined : onSessionExecutionEngineChange}
            onOpenExecutionEnvironment={onOpenExecutionEnvironment}
            connectionKind={session.connectionKind}
            defaultConnectionKind={defaultConnectionKind}
            onConnectionKindChange={onSessionConnectionKindChange}
            claudeProxyRoute={
              paneCount > 1 ? (paneRuntimeOverride?.claudeProxyRoute ?? "auto") : undefined
            }
            paneIndex={paneIndex}
            paneRuntimeOverride={paneRuntimeOverride}
            onUpdatePaneRuntimeOverride={paneCount > 1 ? onUpdatePaneRuntimeOverride : undefined}
            iconOnly={
              compactFooterChrome ||
              composerFooterChrome.composerFooterTriggerDisplayMode === "icon"
            }
          />
        ) : null}
        {!conversationTarget && composerFooterChrome.showComposerFooterModelPicker && reasoningControl ? (
          <div
            className={`app-composer-model-reasoning-group${
              reasoningIconOnly ? " app-composer-model-reasoning-group--icon-only" : ""
            }`}
          >
            <ComposerModelPicker
              session={session}
              sessionExecutionEngine={sessionExecutionEngine}
              // 选择器内部按会话/引擎清理显式选择；保留组件和已加载目录，避免切换时重挂载。
              model={model}
              onModelChange={handleComposerModelChange}
              disabled={isSessionBusy}
              iconOnly={
                compactFooterChrome ||
                composerFooterChrome.composerFooterTriggerDisplayMode === "icon"
              }
            />
            {reasoningControl}
          </div>
        ) : (
          <>
            {!conversationTarget && composerFooterChrome.showComposerFooterModelPicker ? (
              <ComposerModelPicker
                session={session}
                sessionExecutionEngine={sessionExecutionEngine}
                // 选择器内部按会话/引擎清理显式选择；保留组件和已加载目录，避免切换时重挂载。
                model={model}
                onModelChange={handleComposerModelChange}
                disabled={isSessionBusy}
                iconOnly={
                  compactFooterChrome ||
                  composerFooterChrome.composerFooterTriggerDisplayMode === "icon"
                }
              />
            ) : null}
            {!conversationTarget ? reasoningControl : null}
          </>
        )}
      </>
    ),
    [
      isSessionBusy,
      codexPersistentControl,
      reasoningControl,
      defaultConnectionKind,
      onSessionConnectionKindChange,
      sessionExecutionEngine,
      codexAvailable,
      cursorAvailable,
      opencodeAvailable,
      qoderAvailable,
      antigravityAvailable,
      deepseekAvailable,
      codebuddyAvailable,
      onSessionExecutionEngineChange,
      onOpenExecutionEnvironment,
      handleComposerModelChange,
      session,
      model,
      composerFooterChrome,
      paneCount,
      paneIndex,
      paneRuntimeOverride,
      onUpdatePaneRuntimeOverride,
      conversationTarget,
      compactFooterChrome,
      hudChrome,
    ],
  );

  const renderSemiComposerActionArea = useCallback(
    ({ menuItem, className }: { menuItem: React.ReactNode[]; className: string }) => (
      <div
        className={`${className} app-claude-semi-footer-toolbar-right`}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        {hudChrome ? (
          <>
            {hudLeadingActions}
            {repositoryPickerSelect}
            {hudBeforeSendActions}
            {menuItem.map(node => isValidElement<{ title?: string; "aria-label"?: string }>(node) && node.key === "send"
              ? cloneElement(node, { title: "发送（Enter）；Shift+Enter 换行", "aria-label": "发送消息（Enter）" }) : node)}
            {hudTrailingActions}
          </>
        ) : (
          <>
            {semiRuntimeControls}
            {menuItem.map((node) => {
              if (!(isValidElement<{ title?: string; "aria-label"?: string }>(node) && node.key === "send")) {
                return node;
              }
              if (showActionStopButton) {
                return (
                  <HoverHint key="stop" title="结束当前运行（会话消息区内 Esc）" placement="top">
                    <button
                      type="button"
                      className="semi-aiChatInput-footer-action-button app-claude-semi-footer-action-stop"
                      aria-label="结束当前运行"
                      onClick={() => _onCancel()}
                    >
                      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                        <rect x="4" y="4" width="16" height="16" rx="3" />
                      </svg>
                    </button>
                  </HoverHint>
                );
              }
              return cloneElement(node, {
                title: canSteerSession && isSessionBusy
                  ? "排队发送（Enter）；立即发送（Tab）；Shift+Enter 换行"
                  : sessionExecutionEngine === "codex" || sessionExecutionEngine === "codex-rpc"
                    ? "发送（Enter / Tab）；Shift+Enter 换行"
                    : "发送（Enter）；Shift+Enter 换行",
                "aria-label": "发送消息（Enter）",
              });
            })}
          </>
        )}
      </div>
    ),
    [
      semiRuntimeControls,
      hudChrome,
      hudLeadingActions,
      hudBeforeSendActions,
      hudTrailingActions,
      repositoryPickerSelect,
      showActionStopButton,
      _onCancel,
      canSteerSession,
      isSessionBusy,
      sessionExecutionEngine,
    ],
  );

  /** F3 仅注册一次全局监听；双栏时避免两次 screencapture 争用导致松手后无图 */
  useEffect(() => {
    return registerGlobalScreenshotRecipient(session.id, (part) => {
      setImagesRef.current((prev) => [...prev, part]);
      void wiseFocusActiveComposerSurface().catch(() => {});
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          aiChatRef.current?.focusEditor?.("end");
        });
      });
    });
  }, [session.id]);

  /** ⌥Z（Option+Z）：Rust 侧已聚焦当前输入面；此处仅聚焦本会话编辑器 */
  useEffect(() => {
    return registerGlobalFocusComposerRecipient(session.id, () => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          aiChatRef.current?.focusEditor?.("end");
        });
      });
    });
  }, [session.id]);

  /** ⌥V（全局按住说话）：按下开始听写，松开结束当前段并整理入框 */
  useEffect(() => {
    return registerGlobalVoiceDictationRecipient(session.id, {
      onStart: () => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            aiChatRef.current?.focusEditor?.("end");
          });
        });
        voiceHotkeyActionsRef.current.start();
      },
      onStop: () => voiceHotkeyActionsRef.current.stop(),
    });
  }, [session.id]);

  /**
   * 发送后重新聚焦输入框，支持连续输入。请求由 handleSend 的 finally 写入 store，
   * 跨越「发送导致 ClaudeChat 瞬时卸载/重挂」边界：旧编辑器 microtask 聚焦会落空，
   * 此 effect 在新编辑器 semiEditorReady 后或重渲染后 consume 并聚焦。
   * 权限/追问 dock 待处理时让出焦点；已聚焦则不重复抢。
   *
   * consume 只读不删（见 composerRefocusStore）：普通会话首次发送时本 effect 会在旧 tabId
   * 上先触发（早于 session.id 迁移约 100ms+），若 consume 删除请求，migrate 拿不到请求、
   * remount 后新编辑器失焦。故 chrome/已聚焦分支直接 return 留请求，由 migrate 移到
   * realSessionId 后供新编辑器 consume；未聚焦分支 consume 命中则聚焦。
   */
  useEffect(() => {
    if (!semiEditorReady) return;
    if (!composerRefocusSignal) return;
    if (
      showQuestionChromeRef.current ||
      showPermissionChromeRef.current ||
      showCodexApprovalChromeRef.current
    ) {
      // 权限/追问/Codex 审批待处理时让出焦点；请求留待迁移后新编辑器处理（consume 只读不删）
      return;
    }
    if (isProseMirrorFocused(shellRef.current)) {
      // 已聚焦不重复抢；请求留待迁移后新编辑器处理（consume 只读不删）
      return;
    }
    if (consumeComposerRefocus(session.id)) {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          aiChatRef.current?.focusEditor?.("end");
        });
      });
    }
  }, [semiEditorReady, composerRefocusSignal, session.id]);

  // Semi 只在编辑器初始化时注册占位符。同步 CSS 变量，忽略建议后显示本轮正确的快捷键。
  const composerPlaceholder = conversationTarget
    ? conversationTarget.placeholder ?? "输入消息，@ 成员或引用文件 · Enter 发送"
    : worktreeMode
      ? "Worktree 隔离模式：Enter 立即后台并行派发，完成后进入验收收件箱"
      : canSteerSession && isSessionBusy
        ? "Enter 排队发送 · Tab 立即插队发送 · Shift+Enter 换行"
        : isSessionBusy
          ? "Enter 排队发送 · @ 引用上下文 · / 命令"
          : sessionExecutionEngine === "codex" || sessionExecutionEngine === "codex-rpc"
            ? "输入消息开始对话…  @ 引用上下文 · / 命令 · Enter/Tab 发送"
            : hudChrome
              ? "@ 仓库/文件 · / 命令 · Enter 发送"
              : "输入消息开始对话…  @ 引用文件/终端 · / 命令 · Enter 发送";

  const showQuestionChrome = !hudChrome && Boolean(useAggregatedQuestionDock || questionRequest);
  const showPermissionChrome = !hudChrome && Boolean(permissionRequest);
  const showCodexApprovalChrome = !hudChrome && Boolean(codexApprovalPending);
  showQuestionChromeRef.current = showQuestionChrome;
  showPermissionChromeRef.current = showPermissionChrome;
  showCodexApprovalChromeRef.current = showCodexApprovalChrome;

  return (
    <div
      ref={composerEscapeRootRef}
      className={`app-claude-composer${hudChrome ? " app-claude-composer--hud" : ""}${showQuestionChrome ? " app-claude-composer--pending-question" : ""}${showPermissionChrome || showCodexApprovalChrome ? " app-claude-composer--pending-permission" : ""}`}
      onKeyDownCapture={handleComposerTabCapture}
      data-wise-composer-root=""
      data-session-id={session.id}
      onFocusCapture={() => {
        noteComposerScreenshotFocus(session.id);
        noteComposerVoiceDictationFocus(session.id);
      }}
      onPointerDownCapture={() => {
        noteComposerScreenshotFocus(session.id);
        noteComposerVoiceDictationFocus(session.id);
      }}
      onKeyDown={handleKeyDown}
    >
      {/* Docks above editor：同仓库多路 AskUserQuestion 时 Tabs 嵌在题卡顶栏（原「待你确认」行） */}
      {hudChrome ? null : useAggregatedQuestionDock && activeQuestionDockTab ? (
        <div style={{ padding: "0 6px" }}>
          <QuestionDock
            key={`${activeQuestionDockTab.ownerSessionId}:${activeQuestionDockTab.question.id}`}
            request={activeQuestionDockTab.question}
            questionQueueLength={activeQuestionDockTab.queueLength}
            requestStatus={activeQuestionDockTab.status}
            requestError={activeQuestionDockTab.error}
            headerTopSlot={
              <>
                <div className="app-claude-dock--question__header-tabs-inner">
                  <Tabs
                    size="small"
                    tabBarGutter={8}
                    activeKey={activeQuestionTabKey}
                    onChange={setActiveQuestionTabKey}
                    items={dockTabs.map((tab) => {
                      const claudeTitle = buildClaudeSessionHoverTitle({
                        id: tab.ownerSessionId,
                        claudeSessionId: tab.claudeSessionId,
                      });
                      const timePart = tab.tabSubtitle ? `\n出题时间：${tab.tabSubtitle}` : "";
                      return {
                      key: tab.tabKey,
                      label: (
                        <span
                          className="app-claude-question-tab-label"
                          title={`${tab.tabTitle}\n${claudeTitle}${timePart}`}
                        >
                          <span className="app-claude-question-tab-title">{tab.tabTitle}</span>
                        </span>
                      ),
                    };
                    })}
                  />
                </div>
                {activeQuestionDockTab.queueLength > 0 ? (
                  <Tag color="processing" className="app-claude-dock--question__queue-tag">
                    排队 {activeQuestionDockTab.queueLength}
                  </Tag>
                ) : null}
              </>
            }
            onSubmit={(answers, customAnswer) =>
              respondQuestionAt(activeQuestionDockTab.ownerSessionId, answers, customAnswer)
            }
            onDismiss={() => dismissQuestionAt(activeQuestionDockTab.ownerSessionId)}
          />
        </div>
      ) : questionRequest ? (
        <div style={{ padding: "0 6px" }}>
          <QuestionDock
            key={questionRequest.id}
            request={questionRequest}
            questionQueueLength={questionRequestQueueLength}
            requestStatus={questionRequestStatus}
            requestError={questionRequestError}
            onSubmit={(answers, customAnswer) => respondQuestionAt(session.id, answers, customAnswer)}
            onDismiss={() => dismissQuestionAt(session.id)}
          />
        </div>
      ) : null}
      {hudChrome ? null : permissionRequest ? (
        <div style={{ padding: "0 6px" }}>
          <PermissionDock
            request={permissionRequest}
            requestStatus={permissionRequestStatus}
            requestError={permissionRequestError}
            onDecide={onRespondToPermission}
          />
        </div>
      ) : null}
      {hudChrome ? null : codexApprovalPending ? (
        <div style={{ padding: "0 6px" }}>
          <CodexApprovalDock
            request={codexApprovalPending}
            onDecide={respondCodexApprovalDecision}
          />
        </div>
      ) : null}
      {!hudChrome && !conversationTarget && isCodexEngineFamily ? (
        <div style={{ padding: "0 6px" }}>
          <CodexGoalDock
            sessionId={session.id}
            threadId={session.claudeSessionId}
            repositoryPath={session.repositoryPath}
            sessionBusy={session.status === "running" || session.status === "connecting"}
            onResumeGoal={dispatchCodexGoalTurn}
          />
        </div>
      ) : null}

      {/* Input area：整区（含底栏）支持从外部拖入文件；图片粘贴见 inputAreaRef capture 监听 */}
      <div
        ref={inputAreaRef}
        className="app-claude-input-area"
        data-wise-repo-file-drop-own="attach"
        onDragOver={handleInputAreaDragOver}
        onDragLeave={handleInputAreaDragLeave}
        onDropCapture={handleInputAreaDropCapture}
        onDrop={handleInputAreaDrop}
      >
        <div
          className={`app-claude-input-container${dragOverNativeFiles ? " app-claude-input-container--drop-target" : ""}`}
        >
          {/* Followup suggestions */}
          {followupItems.length > 0 && !isSessionBusy && !hudChrome && (
            <FollowupDock
              items={followupItems}
              onSend={onSendFollowup}
              onEdit={() => {}}
              onClose={onClearFollowups}
            />
          )}

          {/* Revert dock */}
          {!hudChrome ? (
            <RevertDock items={revertItems} onRestore={onRestoreRevert} onClose={onClearRevertItems} />
          ) : null}

          {/* 附图缩略图：放在 Semi 外，避免误用 topSlot / renderTopSlot 导致永不挂载 */}
          <ImageThumbnails
            images={images}
            onRemove={removeImage}
            onReplace={replaceImage}
            onPreviewImageChange={hudChrome ? onHudImagePreviewChange : undefined}
          />

          {/* Context items (file chips) */}
          <ContextItems items={contextItems} />

          {/* Semi AIChatInput（替换原 contentEditable app-claude-editor） */}
          <SemiConfigProvider locale={semiLocaleZhCN}>
            <div
              ref={shellRef}
              className="app-claude-semi-chat-input-wrap"
              style={{ width: "100%", "--composer-placeholder": JSON.stringify(composerPlaceholder) } as CSSProperties}
            >
              <ComposerSlashPopover
                conversationMode={Boolean(conversationTarget)}
                surfaceRef={plainSurfaceRef}
                triggers={triggers}
                onSelect={() => {}}
                repositoryPath={session.repositoryPath}
                employeeOptions={employeeMentions}
                teamOptions={teamMentions}
                projectRoleTagOptions={projectRoleTagOptions}
                projectRepositoryMentionOptions={projectRepositoryMentionOptions}
                hideEmployeesInAtMode={hideEmployeesInAtMode}
                codexAvailable={codexAvailable}
                cursorAvailable={cursorAvailable}
                opencodeAvailable={opencodeAvailable}
                qoderAvailable={qoderAvailable}
                antigravityAvailable={antigravityAvailable}
                deepseekAvailable={deepseekAvailable}
                codebuddyAvailable={codebuddyAvailable}
                atMentionDefaultTarget={atMentionDefaultTarget}
                shortcutHints={atMentionShortcutHints}
                onAtMentionShortcutChange={(target, chord) =>
                  void saveAtMentionShortcutForTarget(target, chord)
                }
                onAtMentionDefaultTargetChange={(next) => void saveAtMentionDefaultTarget(next)}
                sessionExecutionEngine={sessionExecutionEngine}
                layout={hudChrome ? "inline" : "anchored"}
              />
              {semiEditorReady ? (
                <AIChatInput
                  ref={aiChatRef}
                  extensions={SEMI_COMPOSER_TOKEN_HIGHLIGHT_EXTENSIONS}
                  placeholder={composerPlaceholder}
                  keepSkillAfterSend={false}
                  // 必须挂载 Upload：Semi paste→manualUpload 依赖 uploadRef；纸夹按钮 CSS 隐藏，改走我们的 +
                  showUploadButton
                  showUploadFile={false}
                  showReference={false}
                  showTemplateButton={false}
                  uploadProps={semiUploadProps}
                  renderConfigureArea={renderSemiComposerConfigureArea}
                  renderActionArea={renderSemiComposerActionArea}
                  clearContentOnGenerating={false}
                  generating={
                    // 固定 false：Semi foundation.handleSend 在 generating=true 时直接 return，会拦截 Enter，
                    // 导致 running/pending/compact 期间无法把新消息入队（排队接力）。
                    // 运行中空输入时右侧发送位直接切换为红色结束态（showActionStopButton）；有输入时保留左侧「结束」兜底。
                    false
                  }
                  onStopGenerate={() => _onCancel()}
                  canSend={canSendAction}
                  onMessageSend={(msg) => {
                    const tiptapPlain = contentsToPlain((msg.inputContents ?? []) as Content[]);
                    // 兜底：仅在 pending setContent 期间或 Tiptap 为空时才以 React/lastEditorPlainRef 兜底；
                    // 正常编辑态下（pending===0 且 Tiptap 非空）编辑器正文是权威来源，避免被防抖前的旧 React 状态覆盖。
                    const reactPlain = lastEditorPlainRef.current || promptToDisplayPlain(promptRef.current);
                    const normalizedTiptap = normalizeComposerEditorPlain(tiptapPlain);
                    const normalizedReact = normalizeComposerEditorPlain(reactPlain);
                    const plain =
                      pendingSetContentRef.current > 0
                        ? (normalizedTiptap === normalizedReact || !normalizedReact ? tiptapPlain : reactPlain)
                        : (normalizedTiptap ? tiptapPlain : reactPlain);
                    void handleSendRef.current(plain);
                  }}
                  onContentChange={applySemiContentChange}
                  style={{ width: "100%" }}
                />
              ) : (
                <div
                  className="app-claude-semi-chat-input-mount-placeholder"
                  aria-busy="true"
                  aria-label="输入区初始化"
                />
              )}
              {nextPrompt && (
                <div className="app-composer-next-prompt">
                  <span>{nextPrompt.prompt}</span>
                  <button
                    type="button"
                    aria-label={`采纳下一步建议：${nextPrompt.prompt}`}
                    title={`${nextPrompt.prompt}\nTab 采纳 · Esc 忽略`}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={acceptNextPrompt}
                  >
                    Tab 采纳
                  </button>
                </div>
              )}
            </div>
          </SemiConfigProvider>
        </div>

        {/* Bottom bar：会话元信息（CSS 长期 display:none；可见控件已迁到 Semi 输入底栏） */}
        {!hudChrome && !conversationTarget ? (
        <div className="app-claude-input-bottom-bar">
          <span className="app-claude-input-bottom-statusline" title={bottomStatus.fullLine}>
            session:{bottomStatus.sessionDuration} |{" "}
            <span className={bottomStatus.ctxToneClass}>{bottomStatus.ctxSegment}</span> | status:
            {bottomStatus.statusText}
          </span>
          <AutoApproveBadge repositoryPath={session.repositoryPath ?? null} />
        </div>
        ) : null}
      </div>

    </div>
  );
}

// ── Outer component (provides context) ──

export interface ComposerRegionProps {
  conversationTarget?: ConversationComposerTarget;
  session: ClaudeSession;
  gitRepositoryPath?: string;
  /** 当前会话所属仓库 id；提供时常用语走「仓库优先 + 全局兜底」。 */
  repositoryId?: number | null;
  /** 第三参：刚入队的任务（优先）或任务 id；第四参：兜底分发目标（避免 ref 未刷新时回退主会话） */
  onExecute: (
    sessionId: string,
    prompt: string,
    consumePending?: string | PendingExecutionTask,
    dispatchTarget?: {
      targetType: "main" | "employee" | "team";
      targetEmployeeName?: string;
      targetWorkflowId?: string;
      targetWorkflowName?: string;
    },
    executeOptions?: ClaudeComposerExecuteBubbleOptions,
  ) => boolean | void | Promise<boolean | void>;
  onSessionModelChange: (model: string, opts?: { persistDefault?: boolean }) => void;
  onSessionConnectionKindChange?: (kind: ClaudeSessionConnectionKind) => void;
  /**
   * Per-session ultracode setter（composer-region 顶层 prop）。
   * 与 connectionKind 一致：单标签临时覆盖，per-session false beats global true。
   */
  onUpdateSessionUltracode?: (sessionId: string, next: boolean | null) => void;
  /** Codex RPC 推理强度；顶层 `(sessionId, effort)` 签名。 */
  onUpdateSessionCodexReasoningEffort?: (sessionId: string, effort: string) => void;
  /** Claude Code 推理强度；顶层 `(sessionId, effort)` 签名。 */
  onUpdateSessionClaudeReasoningEffort?: (sessionId: string, effort: string) => void;
  /**
   * 全局 ultracode 状态；由顶层 hook 读 store 注入，避免每个 composer 都自己读 app_settings。
   */
  globalUltracodeEnabled?: boolean;
  sessionExecutionEngine?: SessionExecutionEngine;
  codexAvailable?: boolean;
  cursorAvailable?: boolean;
  opencodeAvailable?: boolean;
  qoderAvailable?: boolean;
  antigravityAvailable?: boolean;
  deepseekAvailable?: boolean;
  codebuddyAvailable?: boolean;
  onSessionExecutionEngineChange?: (engine: SessionExecutionEngine) => void;
  onOpenExecutionEnvironment?: () => void;
  /** `retractLastUserTurn`：Esc 撤回刚发时从 transcript 去掉本轮 user/assistant 并杀进程 */
  onCancel: (opts?: { retractLastUserTurn?: boolean }) => void;
  /** 强制允许在会话占用中发送（跳过 busy guard 与入队分支），用于运行面板详情 drawer
   *  「继续会话」场景：worker 常处 running，发送应直落 onExecute 而非静默吞或入队。 */
  allowSendWhileBusy?: boolean;
  todos: TodoItem[];
  questionRequest: QuestionRequest | null;
  /** 同一会话内排在当前题之后的 AskUserQuestion 数量 */
  questionRequestQueueLength?: number;
  questionRequestStatus?: ControlRequestStatus | null;
  questionRequestError?: string | null;
  /** 同仓库多标签待确认题聚合（≥1 时在「待你确认」行以 Tabs 展示） */
  questionDockTabs?: QuestionDockTabSpec[];
  permissionRequest: PermissionRequest | null;
  permissionRequestStatus?: ControlRequestStatus | null;
  permissionRequestError?: string | null;
  followupItems: { id: string; text: string }[];
  revertItems: { id: string; text: string }[];
  respondQuestionAt: (ownerSessionId: string, answers: string[], customAnswer?: string) => void;
  dismissQuestionAt: (ownerSessionId: string) => void;
  onRespondToPermission: (response: "allow_once" | "allow_always" | "deny") => void;
  onToggleTodo?: (todoId: string) => void;
  onSendFollowup: (id: string) => void;
  onClearFollowups?: () => void;
  onRestoreRevert: (id: string) => void;
  onClearRevertItems?: () => void;
  /** 发送前写入待执行队列；队列为空且会话空闲时返回新任务行供 onExecute 同 tick 出队，队列非空时仅入队尾由上层按序派发 */
  onDispatchExecutionEnvironment?: (input: {
    prompt: string;
    userBubblePrompt?: string;
    defaultInstructionApplied?: string;
  }) => void | Promise<void>;
  /** `@仓库` 派发：命中时在目标仓库下新建会话。返回 true 表示已接管。 */
  onDispatchRepositoryMention?: (input: {
    prompt: string;
    userBubblePrompt?: string;
    defaultInstructionApplied?: string;
  }) => boolean;
  onEnqueueAsPendingTask?: (payload: {
    promptText: string;
    executorLabel: string;
    targetType: "main" | "employee" | "team";
    targetEmployeeName?: string;
    targetWorkflowId?: string;
    targetWorkflowName?: string;
    executeBubbleOptions?: ClaudeComposerExecuteBubbleOptions;
  }) => PendingExecutionTask;
  employeeMentions?: Array<{ id: string; name: string }>;
  teamMentions?: Array<{ id: string; name: string }>;
  projectRoleTagOptions?: ReadonlyArray<import("../../utils/projectRoleTagOptions").RoleTagOption>;
  projectRepositoryMentionOptions?: ReadonlyArray<
    import("../../utils/projectRoleTagOptions").RepositoryMentionOption
  >;
  hideEmployeesInAtMode?: boolean;
  onTrackSendFlow?: (entry: {
    sessionId: string;
    composerText: string;
    outboundText: string;
    nodes: Array<{ label: string; timestamp: number; detail?: string }>;
  }) => void;
  employeesForDispatchRoute?: readonly EmployeeItem[];
  /** 本次发送前待执行队列已有条数；>0 时空闲发送只入队尾，由 ClaudeChat 按序自动派发 */
  pendingExecutionTaskCount?: number;
  /** 草稿持久化桶（与主输入区分）；见 `PromptProvider` */
  draftBucketKey?: string;
  dualPaneRepositoryPicker?: DualPaneComposerRepositoryPickerProps;
  /** 本地 `/plugin` 命令结果写入会话系统消息 */
  onAppendSystemMessage?: (sessionId: string, text: string) => void;
  /** 本地斜杠命令保留用户输入气泡 */
  onAppendUserMessage?: (sessionId: string, text: string) => void;
  /** 本地斜杠：/compact */
  onCompactSessionHistory?: (sessionId: string, prompt?: string) => void | Promise<void>;
  onClearSessionHistory?: (sessionId: string) => void | Promise<void>;
  /** 本地斜杠：/new */
  onCreateNewSession?: () => void | Promise<void>;
  paneIndex?: number;
  paneCount?: import("../../constants/mainLayoutWidths").PaneCount;
  paneRuntimeOverride?: import("../../types/paneRuntimeOverride").PaneRuntimeOverride | null;
  onUpdatePaneRuntimeOverride?: (
    paneIndex: number,
    patch: Partial<import("../../types/paneRuntimeOverride").PaneRuntimeOverride>,
  ) => void;
  /** 右栏紧凑模式：隐藏常用语按钮，并把执行环境 / 模型切换压成只渲染图标。
   * 不影响 `composerFooterChrome` 的全局配置（中栏依旧按用户偏好显示）。
   * 多屏（`paneCount > 1`）同样强制仅图标，与紧凑模式一致。 */
  compactFooterChrome?: boolean;
  /** HUD 胶囊：隐藏附件/常用语；仓库与运行时在条左侧，发送/退出走 trailing。 */
  hudChrome?: boolean;
  hudLeadingActions?: ReactNode;
  /** HUD：位于发送按钮左侧的紧凑操作。 */
  hudBeforeSendActions?: ReactNode;
  hudTrailingActions?: ReactNode;
  onHudOverlayChange?: (open: boolean) => void;
  onHudImagePreviewChange?: (image: ImageAttachmentPart | null) => void;
}

export function ComposerRegion({
  session,
  draftBucketKey,
  onUpdateSessionUltracode,
  onUpdateSessionCodexReasoningEffort,
  onUpdateSessionClaudeReasoningEffort,
  ...rest
}: ComposerRegionProps) {
  // 将顶层 `(sessionId, next) => void` 签名的 setter 适配为 Inner 期望的 `(next) => void`；
  // Inner 通过 session.id 直接访问当前 session，因此顶层传 sessionId 的形式更对称于 connectionKind。
  const boundUpdateSessionUltracode = useCallback(
    (next: boolean | null) => {
      onUpdateSessionUltracode?.(session.id, next);
    },
    [onUpdateSessionUltracode, session.id],
  );
  const boundUpdateSessionCodexReasoningEffort = useCallback(
    (effort: string) => {
      onUpdateSessionCodexReasoningEffort?.(session.id, effort);
    },
    [onUpdateSessionCodexReasoningEffort, session.id],
  );
  const boundUpdateSessionClaudeReasoningEffort = useCallback(
    (effort: string) => {
      onUpdateSessionClaudeReasoningEffort?.(session.id, effort);
    },
    [onUpdateSessionClaudeReasoningEffort, session.id],
  );
  return (
    <PromptProvider sessionId={session.id} draftBucketKey={draftBucketKey}>
      <ComposerInner
        session={session}
        onUpdateSessionUltracode={onUpdateSessionUltracode ? boundUpdateSessionUltracode : undefined}
        onUpdateSessionCodexReasoningEffort={
          onUpdateSessionCodexReasoningEffort
            ? boundUpdateSessionCodexReasoningEffort
            : undefined
        }
        onUpdateSessionClaudeReasoningEffort={
          onUpdateSessionClaudeReasoningEffort
            ? boundUpdateSessionClaudeReasoningEffort
            : undefined
        }
        {...rest}
      />
    </PromptProvider>
  );
}

function resolveTextMentionTarget(
  text: string,
  employees: Array<{ id: string; name: string }>,
  teams: Array<{ id: string; name: string }>,
):
  | {
      executorLabel: string;
      targetType: "employee" | "team";
      targetEmployeeName?: string;
      targetWorkflowId?: string;
      targetWorkflowName?: string;
    }
  | undefined {
  const normalized = text.trim();
  if (!normalized) return undefined;
  const mentionIndex = (value: string): number => {
    const name = value.trim();
    if (!name) return -1;
    const matches: number[] = [];
    for (const prefix of ["@", "＠"]) {
      let from = 0;
      while (from < normalized.length) {
        const idx = normalized.indexOf(`${prefix}${name}`, from);
        if (idx < 0) break;
        const tail = normalized[idx + prefix.length + name.length] ?? "";
        if (!tail || !/[\p{L}\p{N}_-]/u.test(tail)) {
          matches.push(idx);
        }
        from = idx + prefix.length + name.length;
      }
    }
    if (matches.length === 0) return -1;
    return Math.min(...matches);
  };
  let employeeMatch: { name: string; index: number } | undefined;
  for (const item of employees) {
    const name = item.name.trim();
    if (!name) continue;
    if (isOmcMonitorDispatchMentionName(name)) continue;
    const idx = mentionIndex(name);
    if (idx < 0) continue;
    if (
      !employeeMatch ||
      idx < employeeMatch.index ||
      (idx === employeeMatch.index && name.length > employeeMatch.name.length)
    ) {
      employeeMatch = { name, index: idx };
    }
  }
  let teamMatch: { id: string; name: string; index: number } | undefined;
  for (const item of teams) {
    const name = item.name.trim();
    if (!name) continue;
    const idx = mentionIndex(name);
    if (idx < 0) continue;
    if (
      !teamMatch ||
      idx < teamMatch.index ||
      (idx === teamMatch.index && name.length > teamMatch.name.length)
    ) {
      teamMatch = { id: item.id, name, index: idx };
    }
  }
  const genericTeamMentionIndex = Math.max(normalized.indexOf("@团队"), normalized.indexOf("＠团队"));
  if (employeeMatch && (!teamMatch || employeeMatch.index <= teamMatch.index)) {
    return {
      executorLabel: `@${employeeMatch.name}`,
      targetType: "employee",
      targetEmployeeName: employeeMatch.name,
    };
  }
  if (teamMatch) {
    return {
      executorLabel: `团队:${teamMatch.name}`,
      targetType: "team",
      targetWorkflowId: teamMatch.id,
      targetWorkflowName: teamMatch.name,
    };
  }
  if (genericTeamMentionIndex >= 0 && teams.length > 0) {
    const fallbackTeam = teams[0];
    return {
      executorLabel: `团队:${fallbackTeam.name.trim()}`,
      targetType: "team",
      targetWorkflowId: fallbackTeam.id,
      targetWorkflowName: fallbackTeam.name.trim(),
    };
  }
  return undefined;
}

function stripDispatchMentions(
  text: string,
  targetType: "main" | "employee" | "team",
  employees: Array<{ id: string; name: string }>,
  teams: Array<{ id: string; name: string }>,
): string {
  if (targetType === "main") return text;
  let next = text;
  if (targetType === "team") {
    next = next.replace(/@团队/g, "");
  }
  const mentionNames = [
    ...employees.map((item) => item.name.trim()),
    ...teams.map((item) => item.name.trim()),
  ].filter(Boolean);
  for (const name of mentionNames) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    next = next.replace(new RegExp(`@${escaped}`, "g"), "");
  }
  return next
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
