import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Button,
  Checkbox,
  Dropdown,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Spin,
  Tag,
  Tooltip,
  message,
} from "antd";
import type { MenuProps } from "antd";
import {
  AimOutlined,
  ArrowLeftOutlined,
  ArrowRightOutlined,
  BulbOutlined,
  CheckCircleOutlined,
  CodeOutlined,
  CopyOutlined,
  DeleteOutlined,
  DownOutlined,
  DownloadOutlined,
  EditOutlined,
  ExportOutlined,
  EyeOutlined,
  FolderAddOutlined,
  GatewayOutlined,
  HistoryOutlined,
  OrderedListOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  RollbackOutlined,
  SendOutlined,
  SettingOutlined,
  StopOutlined,
  ThunderboltOutlined,
  UpOutlined,
  WarningOutlined,
} from "@ant-design/icons";
import { Markdown } from "../ClaudeSessions/Markdown";
import {
  SESSION_EXECUTION_ENGINE_LABELS,
  type SessionExecutionEngine,
} from "../../constants/sessionExecutionEngine";
import {
  getClaudeSessionSnapshot,
  subscribeClaudeSessionStatusChanges,
  useClaudeSessionLiveSnapshot,
} from "../../stores/claudeSessionsLiveStore";
import type { ClaudeSession } from "../../types";
import type {
  ArticleGenre,
  DraftVersionSnapshot,
  WritingAiStepId,
  WritingArticle,
  WritingRunKind,
  WritingStepId,
  WritingStyleConfig,
} from "./writingStudioTypes";
import {
  ARTICLE_GENRE_LIST,
  ARTICLE_GENRE_MAP,
  DEFAULT_STYLE_CONFIG,
  WRITING_STEPS,
  analyzeDraftQuality,
  buildFullDraftPrompt,
  buildMicroEditPrompt,
  buildStepPrompt,
  parseOutlineSections,
  parseStep2Output,
  parseStep4Output,
  resolveStepEngine,
} from "./writingStudioTemplates";
import {
  createBlankArticle,
  loadActiveArticleId,
  loadWritingArticles,
  loadWritingStyleConfig,
  saveActiveArticleId,
  saveWritingArticles,
  saveWritingStyleConfig,
} from "./writingStudioStorage";
import type { WorkflowNotifyChannel } from "../../types/workflowNodes";
import {
  executeWorkflowChannelNotify,
  WORKFLOW_NOTIFY_CHANNEL_LABELS,
} from "../../services/workflowChannelNotify";
import { writeTextFileAbsolute } from "../../services/sessionLink";
import { navigateWiseAuthor, navigateWiseWorkbench } from "../../services/wiseUiNavigation";
import {
  consumeWorkbenchNavigationIntent,
  peekWorkbenchNavigationIntent,
  subscribeWorkbenchNavigationIntent,
} from "../../stores/workbenchNavigationIntentStore";
import "./WritingStudio.css";

export interface WritingStudioProps {
  /** 是否已有可用仓库以直接运行 Wise AI 后台会话 */
  canDispatchToAi: boolean;
  /** 当前活动仓库绝对路径（用于一键保存为仓库文档产物） */
  activeRepositoryPath?: string | null;
  /** 当前活动仓库显示名称 */
  activeRepositoryName?: string | null;
  /** 当前 Wise 可用的执行引擎列表 */
  availableEngines: readonly SessionExecutionEngine[];
  /** 默认执行引擎 */
  defaultEngine?: SessionExecutionEngine;
  /** 在工坊内静默创建后台会话并执行指令，返回会话 ID（不离开写作工坊） */
  onRunWritingTask: (input: {
    prompt: string;
    title: string;
    stepTitle: string;
    engine?: SessionExecutionEngine;
  }) => Promise<string | null>;
  /** 停止正在运行中的后台会话 */
  onCancelWritingTask: (sessionId: string) => void;
  /** 跳转到对应 Wise 对话会话查看完整上下文 */
  onOpenSessionInChat: (sessionId: string) => void;
}

interface ActiveRunState {
  sessionId: string;
  articleId: string;
  kind: WritingRunKind;
  label: string;
  engine: SessionExecutionEngine;
  autoApplied: boolean;
}

interface PipelineState {
  articleId: string;
  title: string;
  stageIndex: number;
  totalStages: number;
  stageLabel: string;
  engine: SessionExecutionEngine;
  sessionId: string | null;
}

type AntdTextAreaHandle = {
  resizableTextArea?: {
    textArea?: HTMLTextAreaElement;
  };
};

const MAX_DRAFT_HISTORY = 10;

function formatRelativeTime(ts: number): string {
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 1) return "刚刚";
  if (diffMin < 60) return `${diffMin}m`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h`;
  return `${Math.floor(diffHour / 24)}d`;
}

function formatClockTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function engineShortLabel(engine: SessionExecutionEngine): string {
  return SESSION_EXECUTION_ENGINE_LABELS[engine]?.short ?? engine;
}

function extractLatestAssistantText(session: ClaudeSession | null): string {
  if (!session) return "";
  for (let i = session.messages.length - 1; i >= 0; i -= 1) {
    const msg = session.messages[i]!;
    if (msg.role !== "assistant") continue;
    const partTexts = msg.parts
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("");
    const text = (partTexts || msg.content || "").trim();
    if (text) return text;
  }
  return "";
}

function extractLatestErrorText(session: ClaudeSession | null): string {
  if (!session) return "";
  for (let i = session.messages.length - 1; i >= 0; i -= 1) {
    const msg = session.messages[i]!;
    if (msg.role === "system" && msg.content.trim()) {
      return msg.content.trim();
    }
  }
  return "";
}

function waitForSessionCompletion(
  sessionId: string,
  signal: AbortSignal,
): Promise<{ ok: boolean; text: string; error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let unsubscribe: (() => void) | null = null;

    const finish = (result: { ok: boolean; text: string; error?: string }) => {
      if (settled) return;
      settled = true;
      unsubscribe?.();
      signal.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const onAbort = () => {
      finish({ ok: false, text: "", error: "已手动停止流水线" });
    };

    const inspect = (session: ClaudeSession | null) => {
      if (!session) return;
      if (session.status === "completed") {
        finish({ ok: true, text: extractLatestAssistantText(session) });
      } else if (session.status === "error") {
        finish({
          ok: false,
          text: extractLatestAssistantText(session),
          error: extractLatestErrorText(session) || "AI 执行失败",
        });
      } else if (session.status === "cancelled") {
        finish({ ok: false, text: extractLatestAssistantText(session), error: "任务已取消" });
      }
    };

    if (signal.aborted) {
      onAbort();
      return;
    }

    signal.addEventListener("abort", onAbort, { once: true });
    unsubscribe = subscribeClaudeSessionStatusChanges((_prev, next) => {
      const matched =
        next.find((s) => s.id === sessionId || s.claudeSessionId === sessionId) ?? null;
      inspect(matched);
    });
    inspect(getClaudeSessionSnapshot(sessionId));
  });
}

function stepToRunKind(step: WritingStepId): WritingRunKind {
  if (step === 1) return "step1";
  if (step === 2) return "step2";
  if (step === 3) return "step3_section";
  return "step4";
}

function runKindTargetHint(kind: WritingRunKind): string {
  switch (kind) {
    case "step1":
      return "AI 提炼结果";
    case "step2":
      return "二级大纲与反方压测";
    case "step3_section":
      return "追加到正文草稿";
    case "step3_full":
      return "正文草稿";
    case "step4":
      return "审校意见与修订正文";
    case "micro_remove_banned":
      return "去禁用词修订稿";
    case "micro_sharpen_hook":
      return "升级开头修订稿";
  }
}

function pushDraftHistory(
  prev: WritingArticle,
  snapshotLabel: string,
): { previousDraftMarkdown: string; draftHistory: DraftVersionSnapshot[] } {
  const currentContent = prev.draftMarkdown;
  const existing = prev.draftHistory ?? [];
  if (!currentContent.trim()) {
    return {
      previousDraftMarkdown: currentContent,
      draftHistory: existing,
    };
  }
  if (existing[0]?.content === currentContent) {
    return {
      previousDraftMarkdown: currentContent,
      draftHistory: existing,
    };
  }
  const snap: DraftVersionSnapshot = {
    id: `snap_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    label: snapshotLabel,
    content: currentContent,
    createdAt: Date.now(),
  };
  return {
    previousDraftMarkdown: currentContent,
    draftHistory: [snap, ...existing].slice(0, MAX_DRAFT_HISTORY),
  };
}

export const WritingStudio = memo(function WritingStudio({
  canDispatchToAi,
  activeRepositoryPath,
  activeRepositoryName,
  availableEngines,
  defaultEngine,
  onRunWritingTask,
  onCancelWritingTask,
  onOpenSessionInChat,
}: WritingStudioProps) {
  const [articles, setArticles] = useState<WritingArticle[]>(() => loadWritingArticles());
  const [activeId, setActiveId] = useState<string>(() => {
    const saved = loadActiveArticleId();
    const initial = loadWritingArticles();
    if (saved && initial.some((a) => a.id === saved)) return saved;
    return initial[0]!.id;
  });
  const [styleConfig, setStyleConfig] = useState<WritingStyleConfig>(() => loadWritingStyleConfig());
  const [searchText, setSearchText] = useState("");
  const [styleModalOpen, setStyleModalOpen] = useState(false);
  const [historyModalOpen, setHistoryModalOpen] = useState(false);
  const [publishModalOpen, setPublishModalOpen] = useState(false);
  const [publishChannel, setPublishChannel] = useState<WorkflowNotifyChannel>("all");
  const [publishSending, setPublishSending] = useState(false);
  const [savingToRepo, setSavingToRepo] = useState(false);
  const [newBannedWord, setNewBannedWord] = useState("");
  const [finalViewMode, setFinalViewMode] = useState<"edit" | "preview">("edit");
  const [extraInstruction, setExtraInstruction] = useState("");
  const [guideOpen, setGuideOpen] = useState(false);
  const [promptDrawerOpen, setPromptDrawerOpen] = useState(false);
  const [customPromptOverride, setCustomPromptOverride] = useState<string | null>(null);
  const [activeRun, setActiveRun] = useState<ActiveRunState | null>(null);
  const [pipeline, setPipeline] = useState<PipelineState | null>(null);
  const pipelineAbortRef = useRef<AbortController | null>(null);
  const draftTextAreaRef = useRef<AntdTextAreaHandle | null>(null);
  const lastLocateRef = useRef<{ term: string; index: number }>({ term: "", index: -1 });

  const articlesRef = useRef(articles);
  articlesRef.current = articles;

  useEffect(() => {
    return () => {
      pipelineAbortRef.current?.abort();
      pipelineAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    saveWritingArticles(articles);
  }, [articles]);

  useEffect(() => {
    saveActiveArticleId(activeId);
  }, [activeId]);

  useEffect(() => {
    const applyPendingIntent = () => {
      const peeked = peekWorkbenchNavigationIntent("writing");
      if (!peeked) return;
      const intent = consumeWorkbenchNavigationIntent("writing", peeked.id);
      if (!intent) return;
      if (intent.action === "new-article") {
        const blank = createBlankArticle();
        if (intent.query?.topic?.trim()) {
          blank.title = intent.query.topic.trim();
          blank.coreThesis = intent.query.topic.trim();
        }
        setArticles((prev) => [blank, ...prev]);
        setActiveId(blank.id);
      }
    };
    applyPendingIntent();
    return subscribeWorkbenchNavigationIntent(applyPendingIntent);
  }, []);

  useEffect(() => {
    saveWritingStyleConfig(styleConfig);
  }, [styleConfig]);

  const activeArticle = useMemo(
    () => articles.find((item) => item.id === activeId) ?? articles[0]!,
    [articles, activeId],
  );

  useEffect(() => {
    setCustomPromptOverride(null);
  }, [activeArticle.id, activeArticle.currentStep]);

  const currentStep = activeArticle.currentStep;
  const currentAiStep: WritingAiStepId = currentStep === 5 ? 4 : currentStep;

  const resolvedStepEngines = useMemo<Record<WritingAiStepId, SessionExecutionEngine>>(
    () => ({
      1: resolveStepEngine(1, styleConfig, availableEngines, defaultEngine),
      2: resolveStepEngine(2, styleConfig, availableEngines, defaultEngine),
      3: resolveStepEngine(3, styleConfig, availableEngines, defaultEngine),
      4: resolveStepEngine(4, styleConfig, availableEngines, defaultEngine),
    }),
    [availableEngines, defaultEngine, styleConfig],
  );

  const selectedEngine = resolvedStepEngines[currentAiStep];

  const handleSetStepEngine = useCallback(
    (step: WritingAiStepId, engine: SessionExecutionEngine) => {
      setStyleConfig((prev) => ({
        ...prev,
        stepEngines: {
          ...(prev.stepEngines ?? {}),
          [step]: engine,
        },
      }));
    },
    [],
  );

  const filteredArticles = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    const sorted = [...articles].sort((a, b) => b.updatedAt - a.updatedAt);
    if (!q) return sorted;
    return sorted.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.coreThesis.toLowerCase().includes(q) ||
        ARTICLE_GENRE_MAP[item.genre].label.includes(q),
    );
  }, [articles, searchText]);

  const updateArticleById = useCallback(
    (targetId: string, updater: (prev: WritingArticle) => Partial<WritingArticle>) => {
      setArticles((prev) =>
        prev.map((item) => {
          if (item.id !== targetId) return item;
          return { ...item, ...updater(item), updatedAt: Date.now() };
        }),
      );
    },
    [],
  );

  const updateActiveArticle = useCallback(
    (patch: Partial<WritingArticle>) => {
      updateArticleById(activeArticle.id, () => patch);
    },
    [activeArticle.id, updateArticleById],
  );

  const applyOutputToArticle = useCallback(
    (
      articleId: string,
      kind: WritingRunKind,
      rawText: string,
      mode: "default" | "replace_draft" | "append_draft" = "default",
    ): boolean => {
      const text = rawText.trim();
      if (!text) return false;

      if (mode === "replace_draft") {
        updateArticleById(articleId, (prev) => ({
          ...pushDraftHistory(prev, "覆盖正文前"),
          draftMarkdown: text,
        }));
        return true;
      }

      if (mode === "append_draft") {
        updateArticleById(articleId, (prev) => ({
          ...pushDraftHistory(prev, "追加章节前"),
          draftMarkdown: prev.draftMarkdown.trim()
            ? `${prev.draftMarkdown.trim()}\n\n${text}`
            : text,
        }));
        return true;
      }

      if (kind === "step1") {
        updateArticleById(articleId, () => ({ materialInsights: text }));
        return true;
      }

      if (kind === "step2") {
        const parsed = parseStep2Output(text);
        updateArticleById(articleId, (prev) => ({
          outline: parsed.outline || prev.outline,
          critiqueNotes: parsed.critique || prev.critiqueNotes,
        }));
        return true;
      }

      if (kind === "step3_section") {
        updateArticleById(articleId, (prev) => ({
          ...pushDraftHistory(prev, `扩写「${prev.draftSectionLabel || "章节"}」前`),
          draftMarkdown: prev.draftMarkdown.trim()
            ? `${prev.draftMarkdown.trim()}\n\n${text}`
            : text,
        }));
        return true;
      }

      if (kind === "step3_full" || kind === "micro_remove_banned" || kind === "micro_sharpen_hook") {
        const label =
          kind === "step3_full"
            ? "生成全文初稿前"
            : kind === "micro_remove_banned"
              ? "消除禁用词前"
              : "优化开头钩子前";
        updateArticleById(articleId, (prev) => ({
          ...pushDraftHistory(prev, label),
          draftMarkdown: text,
        }));
        return true;
      }

      if (kind === "step4") {
        const parsed = parseStep4Output(text);
        updateArticleById(articleId, (prev) => ({
          reviewNotes: parsed.review || prev.reviewNotes,
          ...(parsed.revised
            ? {
                ...pushDraftHistory(prev, "独立审校修订前"),
                draftMarkdown: parsed.revised,
              }
            : {}),
        }));
        return true;
      }

      return false;
    },
    [updateArticleById],
  );

  // 实时订阅当前工坊内执行中的后台会话
  const liveSession = useClaudeSessionLiveSnapshot(
    activeRun?.sessionId ?? null,
    Boolean(activeRun?.sessionId),
  );
  const liveAssistantText = useMemo(() => extractLatestAssistantText(liveSession), [liveSession]);
  const liveErrorText = useMemo(() => extractLatestErrorText(liveSession), [liveSession]);
  const isSingleRunning =
    Boolean(activeRun) &&
    (liveSession?.status === "running" || liveSession?.status === "connecting");
  const isBusy = isSingleRunning || pipeline !== null;

  // 单步任务完成后自动回填结果
  useEffect(() => {
    if (!activeRun || activeRun.autoApplied || pipeline !== null) return;
    if (!liveSession || liveSession.status !== "completed") return;
    const output = extractLatestAssistantText(liveSession);
    if (!output) return;
    const applied = applyOutputToArticle(activeRun.articleId, activeRun.kind, output);
    if (applied) {
      setActiveRun((prev) => (prev ? { ...prev, autoApplied: true } : prev));
      message.success(`已自动回填至「${runKindTargetHint(activeRun.kind)}」`);
    }
  }, [activeRun, applyOutputToArticle, liveSession, pipeline]);

  const handleCreateArticle = useCallback(() => {
    const created = createBlankArticle(activeArticle.genre, "");
    setArticles((prev) => [created, ...prev]);
    setActiveId(created.id);
    message.success("已新建文章草稿");
  }, [activeArticle.genre]);

  const handleDeleteArticle = useCallback(
    (id: string) => {
      setArticles((prev) => {
        const remaining = prev.filter((item) => item.id !== id);
        if (remaining.length === 0) {
          const fallback = createBlankArticle("tech_deep");
          setActiveId(fallback.id);
          return [fallback];
        }
        if (activeId === id) {
          setActiveId(remaining[0]!.id);
        }
        return remaining;
      });
    },
    [activeId],
  );

  const currentStepMeta = WRITING_STEPS[currentStep - 1]!;
  const genreMeta = ARTICLE_GENRE_MAP[activeArticle.genre];

  const assembledPrompt = useMemo(
    () => buildStepPrompt(activeArticle, currentStep, styleConfig, extraInstruction),
    [activeArticle, currentStep, extraInstruction, styleConfig],
  );
  const effectivePrompt = customPromptOverride ?? assembledPrompt;

  const outlineSections = useMemo(
    () => parseOutlineSections(activeArticle.outline),
    [activeArticle.outline],
  );

  const undraftedOutlineSections = useMemo(
    () => outlineSections.filter((sec) => !activeArticle.draftMarkdown.includes(sec)),
    [activeArticle.draftMarkdown, outlineSections],
  );

  const qualityReport = useMemo(
    () => analyzeDraftQuality(activeArticle.draftMarkdown, styleConfig.bannedWords),
    [activeArticle.draftMarkdown, styleConfig.bannedWords],
  );

  const handleCopyText = useCallback(async (text: string, label: string) => {
    if (!text.trim()) {
      message.warning(`${label}为空`);
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      message.success(`已复制${label}`);
    } catch {
      message.error("复制失败，请手动选中复制");
    }
  }, []);

  const handleExportMarkdown = useCallback(() => {
    const content = activeArticle.draftMarkdown.trim();
    if (!content) {
      message.warning("当前还没有正文草稿可导出");
      return;
    }
    const safeTitle = (activeArticle.title.trim() || "article").replace(/[\\/:*?"<>|]/g, "_");
    const blob = new Blob([`# ${activeArticle.title.trim() || "未命名文章"}\n\n${content}\n`], {
      type: "text/markdown;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${safeTitle}.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    message.success(`已导出 ${safeTitle}.md`);
  }, [activeArticle.draftMarkdown, activeArticle.title]);

  const startSingleRun = useCallback(
    async (
      kind: WritingRunKind,
      prompt: string,
      label: string,
      engineOverride?: SessionExecutionEngine,
    ) => {
      if (!prompt.trim()) {
        message.warning("提示词为空，请先补充内容");
        return;
      }
      if (!canDispatchToAi) {
        message.warning("请先在工作台左侧关联或选择一个仓库，或点击「复制提示词」");
        return;
      }
      const engine = engineOverride ?? selectedEngine;
      const sessionId = await onRunWritingTask({
        prompt,
        title: activeArticle.title.trim() || "未命名文章",
        stepTitle: label,
        engine,
      });
      if (!sessionId) {
        message.warning("启动 AI 任务失败，可能已达到并发上限，请稍后重试");
        return;
      }
      setActiveRun({
        sessionId,
        articleId: activeArticle.id,
        kind,
        label,
        engine,
        autoApplied: false,
      });
    },
    [activeArticle.id, activeArticle.title, canDispatchToAi, onRunWritingTask, selectedEngine],
  );

  const handleRunCurrentStep = useCallback(() => {
    if (currentStep === 5 || isBusy) return;
    void startSingleRun(
      stepToRunKind(currentStep),
      effectivePrompt,
      currentStepMeta.title,
      resolvedStepEngines[currentStep],
    );
  }, [
    currentStep,
    currentStepMeta.title,
    effectivePrompt,
    isBusy,
    resolvedStepEngines,
    startSingleRun,
  ]);

  const handleRunMicroEdit = useCallback(
    (kind: "remove_banned" | "sharpen_hook") => {
      if (isBusy) return;
      if (!activeArticle.draftMarkdown.trim()) {
        message.warning("当前还没有正文草稿");
        return;
      }
      const prompt = buildMicroEditPrompt(kind, activeArticle, styleConfig, qualityReport);
      const label = kind === "remove_banned" ? "一键消除禁用词" : "一键优化开头钩子";
      const runKind: WritingRunKind =
        kind === "remove_banned" ? "micro_remove_banned" : "micro_sharpen_hook";
      void startSingleRun(runKind, prompt, label, resolvedStepEngines[4]);
    },
    [activeArticle, isBusy, qualityReport, resolvedStepEngines, startSingleRun, styleConfig],
  );

  const handleStopCurrentRun = useCallback(() => {
    if (pipeline) {
      pipelineAbortRef.current?.abort();
      if (pipeline.sessionId) {
        onCancelWritingTask(pipeline.sessionId);
      }
      setPipeline(null);
      message.info("已停止自动生成流水线");
      return;
    }
    if (activeRun?.sessionId) {
      onCancelWritingTask(activeRun.sessionId);
      message.info("已停止当前生成");
    }
  }, [activeRun?.sessionId, onCancelWritingTask, pipeline]);

  /** 第 3 步：按大纲逐节自动起草所有未写章节 */
  const handleAutoDraftRemainingSections = useCallback(async () => {
    if (isBusy) return;
    if (!canDispatchToAi) {
      message.warning("请先在工作台左侧关联一个仓库后再启用逐节自动起草");
      return;
    }
    const articleId = activeArticle.id;
    const targets = [...undraftedOutlineSections];
    if (targets.length === 0) {
      message.info("大纲中的所有章节都已起草完成");
      return;
    }

    const abortController = new AbortController();
    pipelineAbortRef.current = abortController;
    const engine = resolvedStepEngines[3];
    const title = activeArticle.title.trim() || "未命名文章";

    try {
      for (let i = 0; i < targets.length; i += 1) {
        if (abortController.signal.aborted) return;
        const sectionTitle = targets[i]!;
        const currentArt = articlesRef.current.find((a) => a.id === articleId);
        if (!currentArt) return;

        updateArticleById(articleId, () => ({ draftSectionLabel: sectionTitle }));
        setPipeline({
          articleId,
          title: "大纲逐节起草",
          stageIndex: i + 1,
          totalStages: targets.length,
          stageLabel: sectionTitle,
          engine,
          sessionId: null,
        });

        const sectionArticle: WritingArticle = {
          ...currentArt,
          draftSectionLabel: sectionTitle,
        };
        const prompt = buildStepPrompt(sectionArticle, 3, styleConfig, extraInstruction);
        const sessionId = await onRunWritingTask({
          prompt,
          title,
          stepTitle: `逐节起草·${sectionTitle}`,
          engine,
        });
        if (!sessionId) {
          message.error(`章节「${sectionTitle}」启动失败，请稍后重试`);
          return;
        }

        setPipeline({
          articleId,
          title: "大纲逐节起草",
          stageIndex: i + 1,
          totalStages: targets.length,
          stageLabel: sectionTitle,
          engine,
          sessionId,
        });
        setActiveRun({
          sessionId,
          articleId,
          kind: "step3_section",
          label: `逐节起草 · ${sectionTitle}`,
          engine,
          autoApplied: true,
        });

        const result = await waitForSessionCompletion(sessionId, abortController.signal);
        if (abortController.signal.aborted) return;
        if (!result.ok || !result.text.trim()) {
          message.error(`章节「${sectionTitle}」未完成：${result.error || "无有效输出"}`);
          return;
        }

        applyOutputToArticle(articleId, "step3_section", result.text);
        await new Promise((r) => window.setTimeout(r, 60));
      }

      message.success(`已完成 ${targets.length} 个大纲章节的逐节起草！`);
    } finally {
      if (pipelineAbortRef.current === abortController) {
        pipelineAbortRef.current = null;
      }
      setPipeline(null);
    }
  }, [
    activeArticle.id,
    activeArticle.title,
    applyOutputToArticle,
    canDispatchToAi,
    extraInstruction,
    isBusy,
    onRunWritingTask,
    resolvedStepEngines,
    styleConfig,
    undraftedOutlineSections,
    updateArticleById,
  ]);

  /** 顶栏一键生成 1→4 步全自动流水线（每步自动调用各自绑定的多模型引擎） */
  const handleRunAutoPilot = useCallback(async () => {
    if (isBusy) return;
    if (!canDispatchToAi) {
      message.warning("请先在工作台左侧关联一个仓库后再启用自动生成");
      return;
    }
    const articleId = activeArticle.id;
    const latestInit = articlesRef.current.find((a) => a.id === articleId);
    if (!latestInit || (!latestInit.rawMaterials.trim() && !latestInit.outline.trim())) {
      message.warning("请先在第 1 步填入原始素材（或在第 2 步填入大纲）再启动一键自动生成");
      return;
    }

    const abortController = new AbortController();
    pipelineAbortRef.current = abortController;
    const title = latestInit.title.trim() || "未命名文章";

    const stages: Array<{
      step: WritingAiStepId;
      kind: WritingRunKind;
      label: string;
      buildPrompt: (art: WritingArticle) => string;
    }> = [
      {
        step: 1,
        kind: "step1",
        label: "提炼论点与缺口",
        buildPrompt: (art) => buildStepPrompt(art, 1, styleConfig),
      },
      {
        step: 2,
        kind: "step2",
        label: "生成大纲与反方压测",
        buildPrompt: (art) => buildStepPrompt(art, 2, styleConfig),
      },
      {
        step: 3,
        kind: "step3_full",
        label: "撰写全文初稿",
        buildPrompt: (art) => buildFullDraftPrompt(art, styleConfig),
      },
      {
        step: 4,
        kind: "step4",
        label: "独立干净会话去 AI 味审校",
        buildPrompt: (art) => buildStepPrompt(art, 4, styleConfig),
      },
    ];

    try {
      for (let i = 0; i < stages.length; i += 1) {
        if (abortController.signal.aborted) return;
        const stage = stages[i]!;
        const currentArt = articlesRef.current.find((a) => a.id === articleId);
        if (!currentArt) return;

        const stageEngine = resolveStepEngine(
          stage.step,
          styleConfig,
          availableEngines,
          defaultEngine,
        );

        updateArticleById(articleId, () => ({ currentStep: stage.step }));
        setPipeline({
          articleId,
          title: "全自动流水线",
          stageIndex: i + 1,
          totalStages: stages.length,
          stageLabel: stage.label,
          engine: stageEngine,
          sessionId: null,
        });

        const prompt = stage.buildPrompt(currentArt);
        const sessionId = await onRunWritingTask({
          prompt,
          title,
          stepTitle: `自动流水线·${stage.label}`,
          engine: stageEngine,
        });
        if (!sessionId) {
          message.error(`流水线在第 ${i + 1} 步启动失败，请检查并发上限或网络后重试`);
          return;
        }

        setPipeline({
          articleId,
          title: "全自动流水线",
          stageIndex: i + 1,
          totalStages: stages.length,
          stageLabel: stage.label,
          engine: stageEngine,
          sessionId,
        });
        setActiveRun({
          sessionId,
          articleId,
          kind: stage.kind,
          label: `自动流水线 · ${stage.label}`,
          engine: stageEngine,
          autoApplied: true,
        });

        const result = await waitForSessionCompletion(sessionId, abortController.signal);
        if (abortController.signal.aborted) return;
        if (!result.ok || !result.text.trim()) {
          message.error(`第 ${i + 1} 步「${stage.label}」未完成：${result.error || "无有效输出"}`);
          return;
        }

        applyOutputToArticle(articleId, stage.kind, result.text);
        await new Promise((r) => window.setTimeout(r, 60));
      }

      updateArticleById(articleId, () => ({ currentStep: 5 }));
      message.success("1→4 步自动流水线全部完成，已进入第 5 步终审定稿！");
    } finally {
      if (pipelineAbortRef.current === abortController) {
        pipelineAbortRef.current = null;
      }
      setPipeline(null);
    }
  }, [
    activeArticle.id,
    applyOutputToArticle,
    availableEngines,
    canDispatchToAi,
    defaultEngine,
    isBusy,
    onRunWritingTask,
    styleConfig,
    updateArticleById,
  ]);

  const handleLocateTermInDraft = useCallback(
    (term: string) => {
      const content = activeArticle.draftMarkdown;
      if (!content.trim()) {
        message.info("当前还没有正文草稿");
        return;
      }
      const lowerContent = content.toLowerCase();
      const lowerTerm = term.toLowerCase();
      const startFrom =
        lastLocateRef.current.term === lowerTerm ? lastLocateRef.current.index + lowerTerm.length : 0;
      let matchIndex = lowerContent.indexOf(lowerTerm, startFrom);
      if (matchIndex === -1) {
        matchIndex = lowerContent.indexOf(lowerTerm, 0);
      }
      if (matchIndex === -1) {
        message.info(`正文中未找到「${term}」`);
        return;
      }
      lastLocateRef.current = { term: lowerTerm, index: matchIndex };

      const needsStepSwitch = currentStep < 3;
      const needsEditSwitch = currentStep === 5 && finalViewMode === "preview";
      if (needsStepSwitch) {
        updateActiveArticle({ currentStep: 4 });
      }
      if (needsEditSwitch) {
        setFinalViewMode("edit");
      }

      const selectInEditor = () => {
        const el = draftTextAreaRef.current?.resizableTextArea?.textArea;
        if (!el) return;
        el.focus();
        el.setSelectionRange(matchIndex, matchIndex + term.length);
        const linesBefore = content.slice(0, matchIndex).split("\n").length - 1;
        const lineHeight = 22;
        el.scrollTop = Math.max(0, linesBefore * lineHeight - el.clientHeight / 3);
      };

      if (needsStepSwitch || needsEditSwitch) {
        window.setTimeout(selectInEditor, 40);
      } else {
        selectInEditor();
      }
    },
    [activeArticle.draftMarkdown, currentStep, finalViewMode, updateActiveArticle],
  );

  const handleUndoDraft = useCallback(() => {
    if (activeArticle.previousDraftMarkdown === undefined) return;
    const prevSnapshot = activeArticle.previousDraftMarkdown;
    updateActiveArticle({
      draftMarkdown: prevSnapshot,
      previousDraftMarkdown: undefined,
    });
    message.success("已撤销上一次正文改写");
  }, [activeArticle.previousDraftMarkdown, updateActiveArticle]);

  const handleRestoreSnapshot = useCallback(
    (snap: DraftVersionSnapshot) => {
      updateArticleById(activeArticle.id, (prev) => ({
        ...pushDraftHistory(prev, "恢复历史版本前"),
        draftMarkdown: snap.content,
      }));
      setHistoryModalOpen(false);
      message.success(`已恢复快照「${snap.label}」`);
    },
    [activeArticle.id, updateArticleById],
  );

  const handleAddBannedWord = useCallback(() => {
    const word = newBannedWord.trim();
    if (!word) return;
    setStyleConfig((prev) =>
      prev.bannedWords.includes(word)
        ? prev
        : { ...prev, bannedWords: [...prev.bannedWords, word] },
    );
    setNewBannedWord("");
  }, [newBannedWord]);

  const handleRemoveBannedWord = useCallback((word: string) => {
    setStyleConfig((prev) => ({
      ...prev,
      bannedWords: prev.bannedWords.filter((item) => item !== word),
    }));
  }, []);

  const totalBannedCount = qualityReport.bannedHits.reduce((acc, item) => acc + item.count, 0);
  const draftHistory = activeArticle.draftHistory ?? [];
  const hasDraft = activeArticle.draftMarkdown.trim().length > 0;
  const stepHasOutput =
    currentStep === 1
      ? activeArticle.materialInsights.trim().length > 0
      : currentStep === 2
        ? activeArticle.outline.trim().length > 0
        : currentStep === 3
          ? hasDraft
          : currentStep === 4
            ? activeArticle.reviewNotes.trim().length > 0
            : hasDraft;

  const handleSaveToRepo = useCallback(() => {
    const repoPath = activeRepositoryPath?.trim();
    const markdown = activeArticle.draftMarkdown.trim();
    if (!repoPath || !markdown) return;
    const safeName =
      (activeArticle.title || activeArticle.coreThesis || "article")
        .replace(/[\\/:*?"<>|]/g, "-")
        .replace(/\s+/g, "-")
        .slice(0, 60) || "article";
    const normalizedRoot = repoPath.replace(/[\\/]+$/, "");
    const targetPath = `${normalizedRoot}/docs/articles/${safeName}.md`;
    setSavingToRepo(true);
    void writeTextFileAbsolute(targetPath, markdown)
      .then(() => {
        message.success({
          content: (
            <span>
              已保存到仓库产物 <code>docs/articles/{safeName}.md</code>{" "}
              <Button
                size="small"
                type="link"
                style={{ padding: 0, height: "auto" }}
                onClick={() => navigateWiseAuthor("artifacts")}
              >
                在产物检查台打开
              </Button>
            </span>
          ),
          duration: 5,
        });
      })
      .catch((err) => {
        message.error(`保存失败：${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => setSavingToRepo(false));
  }, [activeArticle.coreThesis, activeArticle.draftMarkdown, activeArticle.title, activeRepositoryPath]);

  const exportMenu = useMemo<MenuProps>(
    () => ({
      items: [
        {
          key: "copy",
          icon: <CopyOutlined />,
          label: "复制正文 Markdown",
          disabled: !hasDraft,
        },
        {
          key: "download",
          icon: <DownloadOutlined />,
          label: "导出 .md 文件",
          disabled: !hasDraft,
        },
        { type: "divider" },
        {
          key: "save-repo",
          icon: <FolderAddOutlined />,
          label: activeRepositoryName ? `存为产物（${activeRepositoryName}）` : "存为仓库产物",
          disabled: !activeRepositoryPath?.trim() || !hasDraft || savingToRepo,
        },
        {
          key: "publish",
          icon: <GatewayOutlined />,
          label: "推送到远程通道",
          disabled: !hasDraft,
        },
      ],
      onClick: ({ key }) => {
        if (key === "copy") void handleCopyText(activeArticle.draftMarkdown, "正文 Markdown");
        else if (key === "download") handleExportMarkdown();
        else if (key === "save-repo") handleSaveToRepo();
        else if (key === "publish") setPublishModalOpen(true);
      },
    }),
    [
      activeArticle.draftMarkdown,
      activeRepositoryName,
      activeRepositoryPath,
      handleCopyText,
      handleExportMarkdown,
      handleSaveToRepo,
      hasDraft,
      savingToRepo,
    ],
  );

  const engineOptions = useMemo(
    () =>
      availableEngines.map((eng) => ({
        value: eng,
        label: engineShortLabel(eng),
      })),
    [availableEngines],
  );

  const handleStudioKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === "Enter") {
        if (currentStep < 5 && !isBusy && canDispatchToAi) {
          e.preventDefault();
          e.stopPropagation();
          handleRunCurrentStep();
        }
      }
    },
    [canDispatchToAi, currentStep, handleRunCurrentStep, isBusy],
  );

  return (
    <div className="writing-studio" onKeyDown={handleStudioKeyDown}>
      {/* 左侧文章列表 */}
      <aside className="writing-studio__sidebar">
        <div className="writing-studio__sidebar-top">
          <span className="writing-studio__sidebar-title">写作工坊</span>
          <div className="writing-studio__sidebar-top-actions">
            <Tooltip title="新建文章">
              <Button
                type="text"
                size="small"
                icon={<PlusOutlined />}
                onClick={handleCreateArticle}
              />
            </Tooltip>
          </div>
        </div>

        {articles.length > 3 || Boolean(searchText) ? (
          <div className="writing-studio__sidebar-search">
            <Input
              size="small"
              allowClear
              placeholder="搜索文章或核心观点..."
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
            />
          </div>
        ) : null}

        <div className="writing-studio__article-list">
          {filteredArticles.map((article) => {
            const g = ARTICLE_GENRE_MAP[article.genre];
            const isActive = article.id === activeArticle.id;
            return (
              <div
                key={article.id}
                role="button"
                tabIndex={0}
                className={`writing-studio__article-item${
                  isActive ? " writing-studio__article-item--active" : ""
                }`}
                onClick={() => setActiveId(article.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setActiveId(article.id);
                  }
                }}
              >
                <div className="writing-studio__article-item-head">
                  <span className="writing-studio__article-item-title">
                    {article.title.trim() || "未命名文章"}
                  </span>
                  <Popconfirm
                    title="删除这篇文章草稿？"
                    okText="删除"
                    cancelText="取消"
                    okButtonProps={{ danger: true }}
                    onConfirm={(e) => {
                      e?.stopPropagation();
                      handleDeleteArticle(article.id);
                    }}
                    onCancel={(e) => e?.stopPropagation()}
                  >
                    <Button
                      type="text"
                      size="small"
                      danger
                      className="writing-studio__article-item-delete"
                      icon={<DeleteOutlined />}
                      onClick={(e) => e.stopPropagation()}
                    />
                  </Popconfirm>
                </div>
                <div className="writing-studio__article-item-meta">
                  <Tag color={g.tagColor} bordered={false}>
                    {g.shortLabel}
                  </Tag>
                  <span>
                    第 {article.currentStep}/5 步 · {formatRelativeTime(article.updatedAt)}
                  </span>
                </div>
              </div>
            );
          })}
        </div>

        <div className="writing-studio__sidebar-footer">
          <Button
            block
            size="small"
            icon={<SettingOutlined />}
            onClick={() => setStyleModalOpen(true)}
          >
            风格与模型设置
          </Button>
        </div>
      </aside>

      {/* 右侧主写作工作区 */}
      <main className="writing-studio__main">
        <header className="writing-studio__topbar">
          <Input
            variant="borderless"
            className="writing-studio__title-input"
            placeholder="输入文章标题..."
            value={activeArticle.title}
            onChange={(e) => updateActiveArticle({ title: e.target.value })}
          />
          <div className="writing-studio__topbar-controls">
            <Select<ArticleGenre>
              size="small"
              value={activeArticle.genre}
              style={{ width: 112 }}
              onChange={(genre) => updateActiveArticle({ genre })}
              options={ARTICLE_GENRE_LIST.map((g) => ({
                label: g.label,
                value: g.id,
              }))}
            />
            {pipeline ? (
              <Button
                size="small"
                danger
                icon={<StopOutlined />}
                onClick={handleStopCurrentRun}
              >
                停止流水线
              </Button>
            ) : (
              <Tooltip title="按 1→4 步自动串行执行：素材提炼 → 大纲压测 → 全文初稿 → 独立审校">
                <Button
                  size="small"
                  type="primary"
                  ghost
                  icon={<ThunderboltOutlined />}
                  disabled={isBusy || !canDispatchToAi}
                  onClick={() => void handleRunAutoPilot()}
                >
                  一键生成 1→4 步
                </Button>
              </Tooltip>
            )}
            {qualityReport.charCount > 0 ? (
              <span className="writing-studio__stats-pill">
                <span>{qualityReport.charCount} 字</span>
                {qualityReport.checkMarkerCount > 0 ? (
                  <button
                    type="button"
                    className="writing-studio__stats-warn-btn"
                    title="点击定位下一个 [CHECK]"
                    onClick={() => handleLocateTermInDraft("[CHECK]")}
                  >
                    [CHECK] {qualityReport.checkMarkerCount}
                  </button>
                ) : null}
                {totalBannedCount > 0 ? (
                  <span className="writing-studio__stats-warn">禁用词 {totalBannedCount}</span>
                ) : null}
              </span>
            ) : null}
            <Dropdown trigger={["click"]} menu={exportMenu} placement="bottomRight">
              <Button
                size="small"
                icon={<ExportOutlined />}
                loading={savingToRepo}
                disabled={!hasDraft}
              >
                导出
              </Button>
            </Dropdown>
          </div>
        </header>

        {/* 全自动流水线进度条 */}
        {pipeline ? (
          <div className="writing-studio__pipeline-banner">
            <div className="writing-studio__pipeline-banner-left">
              <Spin size="small" />
              <span>
                {pipeline.title}（第 {pipeline.stageIndex}/{pipeline.totalStages} 步 ·{" "}
                <Tag color="blue" bordered={false} style={{ marginInline: 2 }}>
                  {engineShortLabel(pipeline.engine)}
                </Tag>
                ）：<strong>{pipeline.stageLabel}</strong>
              </span>
            </div>
            <Button size="small" danger type="link" onClick={handleStopCurrentRun}>
              停止
            </Button>
          </div>
        ) : null}

        {/* 五步横向流程条 */}
        <section className="writing-studio__stepper" aria-label="五步写作流程">
          {WRITING_STEPS.map((step) => {
            const isActive = step.id === currentStep;
            const isDone = step.id < currentStep;
            const stepEngineLabel =
              step.id < 5 ? engineShortLabel(resolvedStepEngines[step.id as WritingAiStepId]) : null;
            return (
              <Tooltip key={step.id} title={stepEngineLabel ? `${step.title} · 当前模型 ${stepEngineLabel}` : step.modelHint}>
                <button
                  type="button"
                  className={`writing-studio__step-card${
                    isActive ? " writing-studio__step-card--active" : ""
                  }${isDone ? " writing-studio__step-card--done" : ""}`}
                  onClick={() => updateActiveArticle({ currentStep: step.id })}
                >
                  <span className="writing-studio__step-num">
                    {isDone ? <CheckCircleOutlined /> : step.id}
                  </span>
                  <span className="writing-studio__step-title">{step.title}</span>
                </button>
              </Tooltip>
            );
          })}
        </section>

        {/* 步骤工作区 + 右侧 AI 闭环执行与体检 */}
        <div className="writing-studio__body">
          <div className="writing-studio__editor-pane">
            {/* 可折叠文体写作要点 */}
            <div className="writing-studio__genre-guide">
              <button
                type="button"
                className="writing-studio__genre-guide-toggle"
                onClick={() => setGuideOpen((v) => !v)}
              >
                <BulbOutlined />
                <span>「{genreMeta.label}」写作要点（开头抓手 · 核心硬通货 · 避坑重点）</span>
                {guideOpen ? <UpOutlined /> : <DownOutlined />}
              </button>
              {guideOpen ? (
                <div className="writing-studio__genre-banner">
                  <div className="writing-studio__genre-banner-item">
                    <span className="writing-studio__genre-banner-label">开头抓手</span>
                    <span className="writing-studio__genre-banner-value">{genreMeta.openingHook}</span>
                  </div>
                  <div className="writing-studio__genre-banner-item">
                    <span className="writing-studio__genre-banner-label">核心硬通货</span>
                    <span className="writing-studio__genre-banner-value">{genreMeta.hardEvidence}</span>
                  </div>
                  <div className="writing-studio__genre-banner-item">
                    <span className="writing-studio__genre-banner-label">避坑重点</span>
                    <span className="writing-studio__genre-banner-value">{genreMeta.aiPitfall}</span>
                  </div>
                </div>
              ) : null}
            </div>

            {currentStep === 1 ? (
              <>
                <div className="writing-studio__field">
                  <div className="writing-studio__field-head">
                    <span className="writing-studio__field-label">
                      1. 原始素材倾倒（碎片笔记 / 语音转写 / 案例 / 数据）
                    </span>
                    <span className="writing-studio__field-hint">⌘Enter 执行本步</span>
                  </div>
                  <Input.TextArea
                    className="writing-studio__textarea"
                    rows={9}
                    placeholder="把你的原始思考、踩坑经历、关键数据、参考链接直接贴到这里..."
                    value={activeArticle.rawMaterials}
                    onChange={(e) => updateActiveArticle({ rawMaterials: e.target.value })}
                  />
                </div>
                <div className="writing-studio__field">
                  <div className="writing-studio__field-head">
                    <span className="writing-studio__field-label">
                      AI 提炼结果（核心论点 / 强证据 / 缺口清单）
                    </span>
                    <span className="writing-studio__field-hint">
                      执行后自动回填，可直接二次编辑
                    </span>
                  </div>
                  <Input.TextArea
                    className="writing-studio__textarea"
                    rows={7}
                    placeholder="点击右侧执行后，AI 提炼的 3 个核心论点和待补充缺口会自动填入这里..."
                    value={activeArticle.materialInsights}
                    onChange={(e) => updateActiveArticle({ materialInsights: e.target.value })}
                  />
                </div>
              </>
            ) : null}

            {currentStep === 2 ? (
              <>
                <div className="writing-studio__field-row">
                  <div className="writing-studio__field">
                    <span className="writing-studio__field-label">目标读者</span>
                    <Input
                      placeholder="例如：一线后端工程师 / 独立产品开发者"
                      value={activeArticle.audience}
                      onChange={(e) => updateActiveArticle({ audience: e.target.value })}
                    />
                  </div>
                  <div className="writing-studio__field">
                    <span className="writing-studio__field-label">一句话核心结论</span>
                    <Input
                      placeholder="希望读者看完记住的唯一核心判断"
                      value={activeArticle.coreThesis}
                      onChange={(e) => updateActiveArticle({ coreThesis: e.target.value })}
                    />
                  </div>
                </div>
                <div className="writing-studio__field">
                  <div className="writing-studio__field-head">
                    <span className="writing-studio__field-label">二级大纲（每节带核心结论）</span>
                    <span className="writing-studio__field-hint">
                      用 ## 标题分节，第 3 步会自动提取为章节标签并支持逐节自动起草
                    </span>
                  </div>
                  <Input.TextArea
                    className="writing-studio__textarea"
                    rows={9}
                    placeholder="## 一、...\n核心结论：...\n\n## 二、..."
                    value={activeArticle.outline}
                    onChange={(e) => updateActiveArticle({ outline: e.target.value })}
                  />
                </div>
                <div className="writing-studio__field">
                  <div className="writing-studio__field-head">
                    <span className="writing-studio__field-label">反方压测记录（逻辑漏洞与修正）</span>
                    <span className="writing-studio__field-hint">执行第 2 步后自动拆分回填</span>
                  </div>
                  <Input.TextArea
                    className="writing-studio__textarea"
                    rows={5}
                    placeholder="AI 扮演资深同行挑出的 3 个最弱论点与修正建议会自动回填到这里..."
                    value={activeArticle.critiqueNotes}
                    onChange={(e) => updateActiveArticle({ critiqueNotes: e.target.value })}
                  />
                </div>
              </>
            ) : null}

            {currentStep === 3 ? (
              <>
                {outlineSections.length > 0 ? (
                  <div className="writing-studio__outline-pills-wrap">
                    <div className="writing-studio__field-head">
                      <span className="writing-studio__field-hint">
                        大纲章节联动（点击切节，已写 {outlineSections.length - undraftedOutlineSections.length}/{outlineSections.length}）：
                      </span>
                      {undraftedOutlineSections.length > 0 ? (
                        <Button
                          size="small"
                          type="primary"
                          ghost
                          icon={<OrderedListOutlined />}
                          disabled={isBusy || !canDispatchToAi}
                          onClick={() => void handleAutoDraftRemainingSections()}
                        >
                          逐节自动起草剩余 ({undraftedOutlineSections.length} 节)
                        </Button>
                      ) : null}
                    </div>
                    <div className="writing-studio__outline-pills">
                      {outlineSections.map((sec) => {
                        const isSelected = activeArticle.draftSectionLabel.trim() === sec;
                        const isDrafted = activeArticle.draftMarkdown.includes(sec);
                        return (
                          <button
                            key={sec}
                            type="button"
                            className={`writing-studio__outline-pill${
                              isSelected ? " writing-studio__outline-pill--active" : ""
                            }${isDrafted ? " writing-studio__outline-pill--done" : ""}`}
                            onClick={() => updateActiveArticle({ draftSectionLabel: sec })}
                          >
                            {isDrafted ? <CheckCircleOutlined /> : null}
                            <span>{sec}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                <div className="writing-studio__field-row">
                  <div className="writing-studio__field">
                    <span className="writing-studio__field-label">当前扩写章节</span>
                    <Input
                      placeholder="例如：第 2 节：为什么常规缓存方案在这里失效"
                      value={activeArticle.draftSectionLabel}
                      onChange={(e) => updateActiveArticle({ draftSectionLabel: e.target.value })}
                    />
                  </div>
                  <div className="writing-studio__field">
                    <span className="writing-studio__field-label">本节目标字数</span>
                    <InputNumber
                      min={150}
                      max={4000}
                      step={100}
                      style={{ width: "100%" }}
                      value={activeArticle.draftTargetWords}
                      onChange={(val) =>
                        updateActiveArticle({
                          draftTargetWords: typeof val === "number" ? val : 600,
                        })
                      }
                    />
                  </div>
                </div>
                <div className="writing-studio__field">
                  <div className="writing-studio__field-head">
                    <span className="writing-studio__field-label">
                      本节种子句与原始案例（你亲手写的 1–3 句）
                    </span>
                    <span className="writing-studio__field-hint">
                      执行后新章节会自动追加到下方正文草稿
                    </span>
                  </div>
                  <Input.TextArea
                    className="writing-studio__textarea"
                    rows={4}
                    placeholder="写下你这一节最想表达的真实判断、数据或亲历细节..."
                    value={activeArticle.seedNotes}
                    onChange={(e) => updateActiveArticle({ seedNotes: e.target.value })}
                  />
                </div>
                <div className="writing-studio__field">
                  <div className="writing-studio__field-head">
                    <span className="writing-studio__field-label">正文草稿（Markdown）</span>
                    <div className="writing-studio__field-head-actions">
                      {draftHistory.length > 0 ? (
                        <Button
                          size="small"
                          type="link"
                          icon={<HistoryOutlined />}
                          onClick={() => setHistoryModalOpen(true)}
                        >
                          版本历史 ({draftHistory.length})
                        </Button>
                      ) : null}
                      {activeArticle.previousDraftMarkdown !== undefined ? (
                        <Button
                          size="small"
                          type="link"
                          icon={<RollbackOutlined />}
                          onClick={handleUndoDraft}
                        >
                          撤销上次改写
                        </Button>
                      ) : null}
                      <span className="writing-studio__field-hint">
                        {qualityReport.charCount} 字 · 约 {qualityReport.readingMinutes} 分钟阅读
                      </span>
                    </div>
                  </div>
                  <Input.TextArea
                    ref={(node) => {
                      draftTextAreaRef.current = node as AntdTextAreaHandle | null;
                    }}
                    className="writing-studio__textarea"
                    rows={12}
                    placeholder="AI 扩写后的章节会自动追加到这里，你也可以随时手动修改..."
                    value={activeArticle.draftMarkdown}
                    onChange={(e) => updateActiveArticle({ draftMarkdown: e.target.value })}
                  />
                </div>
              </>
            ) : null}

            {currentStep === 4 ? (
              <>
                <Alert
                  type="info"
                  showIcon
                  message="独立审校会自动新建干净的后台会话（不携带前文生成历史），审校完成后自动拆分「审校意见」与「修订正文」，并保留版本快照。"
                />
                <div className="writing-studio__field">
                  <div className="writing-studio__field-head">
                    <span className="writing-studio__field-label">待审校正文草稿</span>
                    <div className="writing-studio__field-head-actions">
                      {draftHistory.length > 0 ? (
                        <Button
                          size="small"
                          type="link"
                          icon={<HistoryOutlined />}
                          onClick={() => setHistoryModalOpen(true)}
                        >
                          版本历史 ({draftHistory.length})
                        </Button>
                      ) : null}
                      {activeArticle.previousDraftMarkdown !== undefined ? (
                        <Button
                          size="small"
                          type="link"
                          icon={<RollbackOutlined />}
                          onClick={handleUndoDraft}
                        >
                          撤销上次改写
                        </Button>
                      ) : null}
                      <span className="writing-studio__field-hint">
                        [CHECK] {qualityReport.checkMarkerCount} · 禁用词 {totalBannedCount}
                      </span>
                    </div>
                  </div>
                  <Input.TextArea
                    ref={(node) => {
                      draftTextAreaRef.current = node as AntdTextAreaHandle | null;
                    }}
                    className="writing-studio__textarea"
                    rows={12}
                    placeholder="执行独立审校后，修订后的完整正文会自动回填到这里..."
                    value={activeArticle.draftMarkdown}
                    onChange={(e) => updateActiveArticle({ draftMarkdown: e.target.value })}
                  />
                </div>
                <div className="writing-studio__field">
                  <div className="writing-studio__field-head">
                    <span className="writing-studio__field-label">主编审校意见 & 开头钩子备选</span>
                  </div>
                  <Input.TextArea
                    className="writing-studio__textarea"
                    rows={5}
                    placeholder="审校指出的问题与 2 个更犀利的开头版本会自动回填到这里..."
                    value={activeArticle.reviewNotes}
                    onChange={(e) => updateActiveArticle({ reviewNotes: e.target.value })}
                  />
                </div>
              </>
            ) : null}

            {currentStep === 5 ? (
              <div className="writing-studio__field">
                <div className="writing-studio__field-head">
                  <span className="writing-studio__field-label">终稿正文</span>
                  <div className="writing-studio__field-head-actions">
                    {draftHistory.length > 0 ? (
                      <Button
                        size="small"
                        type="link"
                        icon={<HistoryOutlined />}
                        onClick={() => setHistoryModalOpen(true)}
                      >
                        版本历史 ({draftHistory.length})
                      </Button>
                    ) : null}
                    {activeArticle.previousDraftMarkdown !== undefined ? (
                      <Button
                        size="small"
                        type="link"
                        icon={<RollbackOutlined />}
                        onClick={handleUndoDraft}
                      >
                        撤销上次改写
                      </Button>
                    ) : null}
                    <Segmented
                      size="small"
                      value={finalViewMode}
                      onChange={(val) => setFinalViewMode(val as "edit" | "preview")}
                      options={[
                        { label: "编辑", value: "edit", icon: <EditOutlined /> },
                        { label: "预览", value: "preview", icon: <EyeOutlined /> },
                      ]}
                    />
                  </div>
                </div>
                {finalViewMode === "edit" ? (
                  <Input.TextArea
                    ref={(node) => {
                      draftTextAreaRef.current = node as AntdTextAreaHandle | null;
                    }}
                    className="writing-studio__textarea"
                    rows={18}
                    placeholder="在这里做最后 5 分钟的人工润色、重写开头钩子和结尾落点..."
                    value={activeArticle.draftMarkdown}
                    onChange={(e) => updateActiveArticle({ draftMarkdown: e.target.value })}
                  />
                ) : (
                  <div className="writing-studio__markdown-preview">
                    {activeArticle.draftMarkdown.trim() ? (
                      <Markdown
                        text={`# ${activeArticle.title.trim() || "未命名文章"}\n\n${activeArticle.draftMarkdown}`}
                      />
                    ) : (
                      <span className="writing-studio__field-hint">暂无正文内容</span>
                    )}
                  </div>
                )}
              </div>
            ) : null}

            {/* 底部上下步导航（内置本步一键执行） */}
            <div className="writing-studio__step-nav-bar">
              <Button
                disabled={currentStep === 1}
                icon={<ArrowLeftOutlined />}
                onClick={() =>
                  updateActiveArticle({
                    currentStep: Math.max(1, currentStep - 1) as WritingStepId,
                  })
                }
              >
                上一步
              </Button>
              {currentStep < 5 ? (
                <div className="writing-studio__step-nav-right">
                  {isSingleRunning ? (
                    <Button danger icon={<StopOutlined />} onClick={handleStopCurrentRun}>
                      停止生成
                    </Button>
                  ) : (
                    <Button
                      type={stepHasOutput ? "default" : "primary"}
                      icon={<PlayCircleOutlined />}
                      disabled={isBusy || !canDispatchToAi}
                      onClick={handleRunCurrentStep}
                    >
                      {currentStepMeta.actionLabel}
                    </Button>
                  )}
                  <Button
                    type={stepHasOutput ? "primary" : "default"}
                    onClick={() =>
                      updateActiveArticle({
                        currentStep: Math.min(5, currentStep + 1) as WritingStepId,
                      })
                    }
                  >
                    下一步：{WRITING_STEPS[currentStep]!.title} <ArrowRightOutlined />
                  </Button>
                </div>
              ) : (
                <Button
                  type="primary"
                  icon={<CopyOutlined />}
                  onClick={() => void handleCopyText(activeArticle.draftMarkdown, "终稿 Markdown")}
                >
                  复制终稿 Markdown
                </Button>
              )}
            </div>
          </div>

          {/* 右侧：AI 原地执行与按需体检面板 */}
          <aside className="writing-studio__assist-pane">
            {currentStep < 5 ? (
              <div className="writing-studio__assist-card">
                <div className="writing-studio__assist-card-head">
                  <span className="writing-studio__assist-card-title">
                    第 {currentStep} 步 · AI 执行
                  </span>
                  <Select<SessionExecutionEngine>
                    size="small"
                    value={selectedEngine}
                    style={{ width: 96 }}
                    onChange={(eng) => handleSetStepEngine(currentAiStep, eng)}
                    options={engineOptions}
                    disabled={isBusy}
                  />
                </div>

                <Input
                  size="small"
                  allowClear
                  placeholder="可选：补充额外要求，回车直接执行"
                  value={extraInstruction}
                  onChange={(e) => setExtraInstruction(e.target.value)}
                  onPressEnter={handleRunCurrentStep}
                />

                <div className="writing-studio__assist-actions">
                  {isSingleRunning ? (
                    <Button danger block icon={<StopOutlined />} onClick={handleStopCurrentRun}>
                      停止生成
                    </Button>
                  ) : (
                    <Tooltip title="快捷键：⌘Enter">
                      <Button
                        type="primary"
                        style={{ flex: 1 }}
                        icon={<PlayCircleOutlined />}
                        disabled={isBusy || !canDispatchToAi}
                        onClick={handleRunCurrentStep}
                      >
                        {currentStepMeta.actionLabel}
                      </Button>
                    </Tooltip>
                  )}
                  <Tooltip title="查看或微调完整提示词">
                    <Button
                      type={promptDrawerOpen ? "primary" : "default"}
                      ghost={promptDrawerOpen}
                      icon={<CodeOutlined />}
                      onClick={() => setPromptDrawerOpen((v) => !v)}
                    >
                      提示词
                    </Button>
                  </Tooltip>
                </div>

                {promptDrawerOpen ? (
                  <div className="writing-studio__prompt-drawer">
                    <Input.TextArea
                      className="writing-studio__prompt-preview"
                      rows={8}
                      value={effectivePrompt}
                      onChange={(e) => setCustomPromptOverride(e.target.value)}
                    />
                    <div className="writing-studio__prompt-drawer-actions">
                      <Button
                        size="small"
                        icon={<CopyOutlined />}
                        onClick={() => void handleCopyText(effectivePrompt, "当前步骤提示词")}
                      >
                        复制提示词
                      </Button>
                      {customPromptOverride !== null ? (
                        <Button
                          size="small"
                          type="link"
                          onClick={() => setCustomPromptOverride(null)}
                        >
                          恢复默认
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="writing-studio__assist-card">
                <div className="writing-studio__assist-card-head">
                  <span className="writing-studio__assist-card-title">
                    人工终审清单（5 分钟收尾）
                  </span>
                </div>
                <div className="writing-studio__checklist">
                  <Checkbox
                    checked={activeArticle.checklist.checkedFacts}
                    onChange={(e) =>
                      updateActiveArticle({
                        checklist: { ...activeArticle.checklist, checkedFacts: e.target.checked },
                      })
                    }
                  >
                    已逐一核实并替换所有 [CHECK] 标记与数据来源
                  </Checkbox>
                  <Checkbox
                    checked={activeArticle.checklist.readAloud}
                    onChange={(e) =>
                      updateActiveArticle({
                        checklist: { ...activeArticle.checklist, readAloud: e.target.checked },
                      })
                    }
                  >
                    已朗读开头和每节首句，拆短发闷的长定语句
                  </Checkbox>
                  <Checkbox
                    checked={activeArticle.checklist.personalVoice}
                    onChange={(e) =>
                      updateActiveArticle({
                        checklist: {
                          ...activeArticle.checklist,
                          personalVoice: e.target.checked,
                        },
                      })
                    }
                  >
                    已亲手补进 1–2 句只有我会说的一手体验与判断
                  </Checkbox>
                </div>
              </div>
            )}

            {/* 实时流式输出卡片 */}
            {activeRun ? (
              <div className="writing-studio__assist-card writing-studio__stream-card">
                <div className="writing-studio__assist-card-head">
                  <span className="writing-studio__assist-card-title">{activeRun.label}</span>
                  <div className="writing-studio__stream-status">
                    <Tag bordered={false}>{engineShortLabel(activeRun.engine)}</Tag>
                    {isSingleRunning ? (
                      <Tag color="processing" bordered={false}>
                        <Spin size="small" style={{ marginRight: 5 }} />
                        生成中
                      </Tag>
                    ) : liveSession?.status === "error" ? (
                      <Tag color="error" bordered={false}>
                        失败
                      </Tag>
                    ) : liveSession?.status === "cancelled" ? (
                      <Tag color="default" bordered={false}>
                        已停止
                      </Tag>
                    ) : (
                      <Tag color="success" bordered={false}>
                        {activeRun.autoApplied ? "已自动回填" : "已完成"}
                      </Tag>
                    )}
                    <Tooltip title="在 Wise 对话中打开该会话继续追问">
                      <Button
                        type="text"
                        size="small"
                        icon={<ExportOutlined />}
                        onClick={() => onOpenSessionInChat(activeRun.sessionId)}
                      />
                    </Tooltip>
                  </div>
                </div>

                <div className="writing-studio__stream-body">
                  {liveAssistantText ? (
                    <Markdown text={liveAssistantText} />
                  ) : liveErrorText ? (
                    <span className="writing-studio__stats-warn">{liveErrorText}</span>
                  ) : isSingleRunning ? (
                    <span className="writing-studio__field-hint">
                      正在调用 {engineShortLabel(activeRun.engine)} 生成中，结果将实时流式展示...
                    </span>
                  ) : (
                    <span className="writing-studio__field-hint">暂无输出内容</span>
                  )}
                </div>

                {!isSingleRunning && liveAssistantText ? (
                  <div className="writing-studio__assist-actions">
                    <Button
                      size="small"
                      type="primary"
                      ghost
                      icon={<SendOutlined />}
                      onClick={() => {
                        const ok = applyOutputToArticle(
                          activeArticle.id,
                          activeRun.kind,
                          liveAssistantText,
                        );
                        if (ok) {
                          message.success(`已回填至「${runKindTargetHint(activeRun.kind)}」`);
                        }
                      }}
                    >
                      智能回填
                    </Button>
                    <Button
                      size="small"
                      onClick={() => {
                        applyOutputToArticle(
                          activeArticle.id,
                          activeRun.kind,
                          liveAssistantText,
                          "append_draft",
                        );
                        message.success("已追加到正文草稿末尾");
                      }}
                    >
                      追加到正文
                    </Button>
                    <Button
                      size="small"
                      icon={<CopyOutlined />}
                      onClick={() => void handleCopyText(liveAssistantText, "AI 输出")}
                    >
                      复制
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* 实时去 AI 味与事实体检（仅在存在正文草稿时展示） */}
            {hasDraft ? (
              <div className="writing-studio__assist-card">
                <div className="writing-studio__assist-card-head">
                  <span className="writing-studio__assist-card-title">正文去 AI 味实时体检</span>
                  {qualityReport.checkMarkerCount === 0 && totalBannedCount === 0 ? (
                    <Tag color="success" bordered={false}>
                      通过
                    </Tag>
                  ) : (
                    <Tag color="warning" bordered={false} icon={<WarningOutlined />}>
                      需处理
                    </Tag>
                  )}
                </div>
                <div className="writing-studio__quality-list">
                  <div className="writing-studio__quality-row">
                    <span>正文字数 / 段落</span>
                    <strong>
                      {qualityReport.charCount} 字 · {qualityReport.paragraphCount} 段
                    </strong>
                  </div>
                  <div className="writing-studio__quality-row">
                    <span>预计阅读时长</span>
                    <strong>{qualityReport.readingMinutes} 分钟</strong>
                  </div>
                  <div className="writing-studio__quality-row">
                    <span>未核验 [CHECK] 标记</span>
                    {qualityReport.checkMarkerCount > 0 ? (
                      <button
                        type="button"
                        className="writing-studio__locate-btn"
                        title="点击逐个定位正文中的 [CHECK]"
                        onClick={() => handleLocateTermInDraft("[CHECK]")}
                      >
                        <AimOutlined /> {qualityReport.checkMarkerCount} 处（定位）
                      </button>
                    ) : (
                      <strong>0 处</strong>
                    )}
                  </div>
                  <div className="writing-studio__quality-row">
                    <span>AI 禁用词命中</span>
                    <strong className={totalBannedCount > 0 ? "writing-studio__stats-warn" : undefined}>
                      {totalBannedCount} 处
                    </strong>
                  </div>
                  {qualityReport.bannedHits.length > 0 ? (
                    <div className="writing-studio__banned-tags">
                      {qualityReport.bannedHits.map((hit) => (
                        <Tooltip key={hit.word} title={`点击在正文中定位「${hit.word}」`}>
                          <Tag
                            color="warning"
                            bordered={false}
                            className="writing-studio__banned-tag-clickable"
                            onClick={() => handleLocateTermInDraft(hit.word)}
                          >
                            {hit.word} ×{hit.count}
                          </Tag>
                        </Tooltip>
                      ))}
                    </div>
                  ) : null}
                </div>

                <div className="writing-studio__micro-actions">
                  {totalBannedCount > 0 ? (
                    <Button
                      size="small"
                      type="primary"
                      ghost
                      disabled={isBusy || !canDispatchToAi}
                      onClick={() => handleRunMicroEdit("remove_banned")}
                    >
                      一键消除禁用词
                    </Button>
                  ) : null}
                  <Button
                    size="small"
                    disabled={isBusy || !canDispatchToAi}
                    onClick={() => handleRunMicroEdit("sharpen_hook")}
                  >
                    一键优化开头钩子
                  </Button>
                </div>
              </div>
            ) : null}
          </aside>
        </div>
      </main>

      {/* 个人风格规范、禁用词库与分步模型路由弹窗 */}
      <Modal
        title="个人风格规范 · 分步多模型路由"
        open={styleModalOpen}
        width={700}
        onCancel={() => setStyleModalOpen(false)}
        footer={[
          <Button
            key="reset"
            onClick={() => {
              setStyleConfig({
                ...DEFAULT_STYLE_CONFIG,
                bannedWords: [...DEFAULT_STYLE_CONFIG.bannedWords],
                stepEngines: undefined,
              });
              message.success("已恢复默认风格规范、禁用词与推荐模型路由");
            }}
          >
            恢复默认
          </Button>,
          <Button key="ok" type="primary" onClick={() => setStyleModalOpen(false)}>
            完成
          </Button>,
        ]}
      >
        <div className="writing-studio__field" style={{ marginBottom: 14 }}>
          <span className="writing-studio__field-label">
            分步多模型路由（单步执行与「一键生成 1→4 步」自动按此切换模型）
          </span>
          <div className="writing-studio__route-grid">
            {([1, 2, 3, 4] as WritingAiStepId[]).map((step) => {
              const meta = WRITING_STEPS[step - 1]!;
              return (
                <div key={step} className="writing-studio__route-item">
                  <span className="writing-studio__route-label">
                    第 {step} 步 · {meta.title}
                  </span>
                  <Select<SessionExecutionEngine>
                    size="small"
                    style={{ width: "100%" }}
                    value={resolvedStepEngines[step]}
                    options={engineOptions}
                    onChange={(eng) => handleSetStepEngine(step, eng)}
                  />
                </div>
              );
            })}
          </div>
        </div>

        <div className="writing-studio__field" style={{ marginBottom: 14 }}>
          <span className="writing-studio__field-label">
            常驻风格规范（自动注入第 3 步起草与全自动流水线）
          </span>
          <Input.TextArea
            rows={5}
            value={styleConfig.styleRules}
            onChange={(e) => setStyleConfig((prev) => ({ ...prev, styleRules: e.target.value }))}
          />
        </div>

        <div className="writing-studio__field" style={{ marginBottom: 14 }}>
          <span className="writing-studio__field-label">
            禁用词清单（实时扫描、支持点击定位与一键 AI 消除）
          </span>
          <div className="writing-studio__style-modal-tags">
            {styleConfig.bannedWords.map((word) => (
              <Tag key={word} closable onClose={() => handleRemoveBannedWord(word)}>
                {word}
              </Tag>
            ))}
          </div>
          <Input.Search
            size="small"
            placeholder="输入想拦截的 AI 套话，回车添加"
            enterButton="添加"
            value={newBannedWord}
            onChange={(e) => setNewBannedWord(e.target.value)}
            onSearch={handleAddBannedWord}
          />
        </div>

        <div className="writing-studio__field">
          <span className="writing-studio__field-label">
            个人代表作片段（Few-shot 风格参考，可选）
          </span>
          <Input.TextArea
            rows={4}
            placeholder="粘贴 1–3 段你最满意的个人文章片段，让 AI 学习你的语气和句式节奏..."
            value={styleConfig.referenceSamples}
            onChange={(e) =>
              setStyleConfig((prev) => ({ ...prev, referenceSamples: e.target.value }))
            }
          />
        </div>
      </Modal>

      {/* 推送文章到 Wise 远程通道弹窗 */}
      <Modal
        title="推送文章到 Wise 远程通道"
        open={publishModalOpen}
        width={520}
        onCancel={() => setPublishModalOpen(false)}
        okText="立即推送"
        cancelText="取消"
        confirmLoading={publishSending}
        onOk={() => {
          const markdown = activeArticle.draftMarkdown.trim();
          if (!markdown) {
            message.warning("当前正文为空，无法推送");
            return;
          }
          const title = (activeArticle.title || activeArticle.coreThesis || "Wise 写作工坊文章").trim();
          const excerpt = markdown.length > 3500 ? `${markdown.slice(0, 3500)}\n\n…（正文过长已截断）` : markdown;
          setPublishSending(true);
          void executeWorkflowChannelNotify(
            {
              channel: publishChannel,
              title,
              message: excerpt,
              continueOnError: true,
            },
            {},
          )
            .then((res) => {
              if (res.ok) {
                message.success(res.summary || "文章已推送到远程通道");
                setPublishModalOpen(false);
              } else {
                message.warning(res.summary || "推送未成功，请先配置远程入口");
              }
            })
            .finally(() => setPublishSending(false));
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ fontSize: 12.5, fontWeight: 500 }}>目标通道</span>
            <Button
              size="small"
              type="link"
              onClick={() => {
                setPublishModalOpen(false);
                navigateWiseWorkbench("channels");
              }}
            >
              前往配置远程入口
            </Button>
          </div>
          <Select<WorkflowNotifyChannel>
            value={publishChannel}
            onChange={setPublishChannel}
            options={(Object.keys(WORKFLOW_NOTIFY_CHANNEL_LABELS) as WorkflowNotifyChannel[]).map((ch) => ({
              value: ch,
              label: WORKFLOW_NOTIFY_CHANNEL_LABELS[ch],
            }))}
          />
          <Alert
            type="info"
            showIcon
            message={`将推送文章「${activeArticle.title || activeArticle.coreThesis || "未命名文章"}」（${activeArticle.draftMarkdown.length} 字符）`}
          />
        </div>
      </Modal>

      {/* 正文版本快照历史弹窗 */}
      <Modal
        title={`正文版本历史（最近 ${draftHistory.length} 次 AI 改写前快照）`}
        open={historyModalOpen}
        width={640}
        onCancel={() => setHistoryModalOpen(false)}
        footer={[
          <Button key="close" onClick={() => setHistoryModalOpen(false)}>
            关闭
          </Button>,
        ]}
      >
        {draftHistory.length === 0 ? (
          <span className="writing-studio__field-hint">暂无历史版本快照</span>
        ) : (
          <div className="writing-studio__history-list">
            {draftHistory.map((snap) => (
              <div key={snap.id} className="writing-studio__history-item">
                <div className="writing-studio__history-item-head">
                  <div>
                    <strong>{snap.label}</strong>
                    <span className="writing-studio__field-hint" style={{ marginLeft: 8 }}>
                      {formatClockTime(snap.createdAt)} · {snap.content.replace(/\s+/g, "").length}{" "}
                      字
                    </span>
                  </div>
                  <Button
                    size="small"
                    type="primary"
                    ghost
                    icon={<RollbackOutlined />}
                    onClick={() => handleRestoreSnapshot(snap)}
                  >
                    恢复此版本
                  </Button>
                </div>
                <div className="writing-studio__history-preview">
                  {snap.content.slice(0, 180)}
                  {snap.content.length > 180 ? "..." : ""}
                </div>
              </div>
            ))}
          </div>
        )}
      </Modal>
    </div>
  );
});
