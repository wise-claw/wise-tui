import {
  Alert,
  Button,
  Collapse,
  Drawer,
  Dropdown,
  Empty,
  Input,
  Popconfirm,
  Progress,
  Segmented,
  Select,
  Space,
  Tag,
  Typography,
  message,
} from "antd";
import type { MenuProps } from "antd";
import {
  AuditOutlined,
  CheckOutlined,
  ClearOutlined,
  CloseOutlined,
  CopyOutlined,
  DeleteOutlined,
  DownOutlined,
  ExportOutlined,
  EyeInvisibleOutlined,
  FileTextOutlined,
  HistoryOutlined,
  LoadingOutlined,
  MoreOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  SearchOutlined,
  SettingOutlined,
  SlidersOutlined,
  StopOutlined,
  SwapOutlined,
  ToolOutlined,
  UndoOutlined,
  UpOutlined,
} from "@ant-design/icons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import type { CodeReviewFocusFinding } from "../../constants/workflowUiEvents";
import { requestCodeReviewFix } from "../../constants/workflowUiEvents";
import { cancelClaudeInvocation } from "../../services/claude";
import { cancelOpenCodeReview } from "../../services/codeReview/openCodeReview";
import {
  WISE_CODE_REVIEW_SETTINGS_CHANGED,
  saveCodeReviewSettings,
  type CodeReviewSettingsChangeDetail,
} from "../../services/codeReview/codeReviewSettings";
import { gitListBranches, gitLog } from "../../services/git";
import { normalizeRepositoryPathKey } from "../../utils/repositoryMainSessionBinding";
import {
  CODE_REVIEW_FOCUS_PRESETS,
  buildCodeReviewBatchFixPrompt,
  buildCodeReviewFixPrompt,
  buildCodeReviewFindingEntries,
  buildCodeReviewJsonReport,
  buildCodeReviewMarkdownReport,
  codeReviewReportBasename,
  copyTextToClipboard,
  countCodeReviewFindingStatuses,
  deleteCodeReviewRun,
  describeCodeReviewIncremental,
  downloadTextFile,
  filterCodeReviewFindingEntries,
  findCodeReviewEntryIndex,
  groupCodeReviewFindingsByFile,
  ingestCodeReviewNotification,
  listCodeReviewRuns,
  loadCodeReviewSettings,
  normalizeCodeReviewFindingStatus,
  runCodeReview,
  saveCodeReviewRun,
  type CodeReviewExportFilter,
  type CodeReviewFileSetDelta,
  type CodeReviewSettingsV1,
  type CodeReviewSeverityFilter,
  type CodeReviewStatusFilter,
} from "../../services/codeReview";
import { CodeReviewSettingsModal } from "../CodeReviewSettingsPanel/CodeReviewSettingsModal";
import { useCodeReviewFindingsSnapshot } from "../../hooks/useCodeReviewFindingsSnapshot";
import {
  clearCodeReviewFindings,
  publishCodeReviewFindings,
} from "../../stores/codeReviewFindingsStore";
import type {
  CodeReviewFinding,
  CodeReviewFindingStatus,
  CodeReviewFocusArea,
  CodeReviewRecommendation,
  CodeReviewRun,
  CodeReviewScope,
} from "../../types/codeReview";
import {
  codeReviewFindingListKey,
  findingMatchesCodeReviewFocus,
} from "../../utils/monacoCodeReviewFindingDecorations";
import type { GitPanelOpenFileOptions } from "../GitPanel/types";
import "./codeReviewDrawer.css";

const { Text } = Typography;

const SEVERITY_COLOR: Record<string, string> = {
  CRITICAL: "magenta",
  HIGH: "red",
  MEDIUM: "orange",
  LOW: "default",
};

function recommendationLabel(value: CodeReviewRecommendation | string): string {
  switch (value) {
    case "APPROVE":
      return "建议通过";
    case "REQUEST_CHANGES":
      return "需要修改";
    default:
      return "仅评论";
  }
}

function recommendationColor(value: CodeReviewRecommendation | string): string {
  switch (value) {
    case "APPROVE":
      return "success";
    case "REQUEST_CHANGES":
      return "error";
    default:
      return "processing";
  }
}

function scopeLabel(scope: CodeReviewScope | string, baseRef?: string | null): string {
  switch (scope) {
    case "staged":
      return "暂存区";
    case "branch":
      return baseRef ? `相对 ${baseRef}` : "相对分支";
    case "commit":
      return baseRef ? `提交 ${baseRef.slice(0, 8)}` : "指定提交";
    default:
      return "未提交";
  }
}

function formatRunTime(ms: number): string {
  if (!ms) return "";
  return new Date(ms).toLocaleString("zh-CN", {
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function isHighSeverityFinding(finding: CodeReviewFinding): boolean {
  return finding.severity === "CRITICAL" || finding.severity === "HIGH";
}

function isOcrSetupError(errorText: string): boolean {
  const lower = errorText.toLowerCase();
  return (
    lower.includes("open code review") ||
    lower.includes("ocr") ||
    errorText.includes("未安装")
  );
}

export interface CodeReviewDrawerProps {
  open: boolean;
  onClose: () => void;
  repositoryPath: string;
  repositoryName?: string;
  executionEngine?: SessionExecutionEngine;
  onOpenFile?: (path: string, options?: GitPanelOpenFileOptions) => void;
  autoStart?: boolean;
  initialScope?: CodeReviewScope;
  /** 初始基准分支或提交 SHA */
  initialBaseRef?: string | null;
  /** 外部注入的审查结果（例如推送门闸刚跑完） */
  seededRun?: CodeReviewRun | null;
  /** 打开后滚动并高亮对应 finding */
  focusFinding?: CodeReviewFocusFinding | null;
  focusNonce?: number;
  onRunCompleted?: (run: CodeReviewRun) => void;
}

export function CodeReviewDrawer({
  open,
  onClose,
  repositoryPath,
  repositoryName,
  executionEngine,
  onOpenFile,
  autoStart = false,
  initialScope = "uncommitted",
  initialBaseRef = null,
  seededRun = null,
  focusFinding = null,
  focusNonce = 0,
  onRunCompleted,
}: CodeReviewDrawerProps) {
  const [pane, setPane] = useState<"review" | "history">("review");
  const [scope, setScope] = useState<CodeReviewScope>(initialScope);
  const [selectedBaseRef, setSelectedBaseRef] = useState<string>(initialBaseRef?.trim() ?? "");
  const [branchOptions, setBranchOptions] = useState<Array<{ label: string; value: string }>>([]);
  const [commitOptions, setCommitOptions] = useState<Array<{ label: string; value: string }>>([]);
  const [focusAreas, setFocusAreas] = useState<CodeReviewFocusArea[]>([]);
  const [customInstructions, setCustomInstructions] = useState("");
  const [optionsExpanded, setOptionsExpanded] = useState(false);
  const [filesExpanded, setFilesExpanded] = useState(false);

  const [loading, setLoading] = useState(false);
  const [run, setRun] = useState<CodeReviewRun | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [history, setHistory] = useState<CodeReviewRun[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [settings, setSettings] = useState<CodeReviewSettingsV1 | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [reused, setReused] = useState(false);
  const [incremental, setIncremental] = useState<CodeReviewFileSetDelta | null>(null);
  const [activeFocusKey, setActiveFocusKey] = useState<string | null>(null);
  const [severityFilter, setSeverityFilter] = useState<CodeReviewSeverityFilter>("ALL");
  const [statusFilter, setStatusFilter] = useState<CodeReviewStatusFilter>("ALL");
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedFiles, setExpandedFiles] = useState<string[]>([]);

  const invocationKeyRef = useRef<string | null>(null);
  const cancelledRef = useRef(false);
  const autoStartedRef = useRef(false);
  const findingItemRefs = useRef(new Map<string, HTMLLIElement>());
  const findingsSnapshot = useCodeReviewFindingsSnapshot(repositoryPath);
  const findingsStale = Boolean(findingsSnapshot?.stale && findingsSnapshot.runId === run?.id);

  useEffect(() => {
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<CodeReviewSettingsChangeDetail>).detail;
      if (detail?.repositoryPath === normalizeRepositoryPathKey(repositoryPath)) {
        setSettings(detail.settings);
      }
    };
    window.addEventListener(WISE_CODE_REVIEW_SETTINGS_CHANGED, changed);
    return () => window.removeEventListener(WISE_CODE_REVIEW_SETTINGS_CHANGED, changed);
  }, [repositoryPath]);

  const refreshHistory = useCallback(async () => {
    const path = repositoryPath.trim();
    if (!path) {
      setHistory([]);
      return;
    }
    setHistoryLoading(true);
    try {
      const runs = await listCodeReviewRuns(path, 30);
      setHistory(runs);
    } catch {
      setHistory([]);
    } finally {
      setHistoryLoading(false);
    }
  }, [repositoryPath]);

  useEffect(() => {
    if (!open || !repositoryPath.trim()) return;
    let cancelled = false;
    if (scope === "branch") {
      void gitListBranches(repositoryPath)
        .then((branches) => {
          if (cancelled) return;
          setBranchOptions(
            branches.map((b) => ({
              value: b.name,
              label: b.isCurrent ? `${b.name}（当前）` : b.name,
            })),
          );
        })
        .catch(() => {
          if (!cancelled) setBranchOptions([]);
        });
    } else if (scope === "commit") {
      void gitLog(repositoryPath, 30)
        .then((log) => {
          if (cancelled) return;
          const items = log.entries.map((entry) => ({
            value: entry.sha,
            label: `${entry.sha.slice(0, 8)} · ${entry.summary || "无提交说明"}`,
          }));
          setCommitOptions(items);
          setSelectedBaseRef((prev) => prev.trim() || items[0]?.value || "");
        })
        .catch(() => {
          if (!cancelled) setCommitOptions([]);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [open, repositoryPath, scope]);

  useEffect(() => {
    if (!open) return;
    let disposed = false;
    void loadCodeReviewSettings(repositoryPath).then((loaded) => {
      if (!disposed) setSettings(loaded);
    });
    return () => {
      disposed = true;
    };
  }, [open, repositoryPath]);

  useEffect(() => {
    if (!open) return;
    void refreshHistory();
    if (seededRun) {
      setRun(seededRun);
      setError(null);
      setReused(false);
      setIncremental(null);
      publishCodeReviewFindings(seededRun);
      onRunCompleted?.(seededRun);
      return;
    }
    if (loading) return;
    if (initialBaseRef?.trim()) {
      setScope(initialScope);
      setSelectedBaseRef(initialBaseRef.trim());
      setPane("review");
      if (autoStart) {
        autoStartedRef.current = false;
      }
      return;
    }
    if (run) return;
    setScope(initialScope);
    setSelectedBaseRef("");
    setPane("review");
    setReused(false);
    setIncremental(null);
    setSeverityFilter("ALL");
    setStatusFilter("ALL");
    setSearchQuery("");
    setActiveFocusKey(null);
  }, [autoStart, initialBaseRef, initialScope, loading, onRunCompleted, open, refreshHistory, run, seededRun]);

  const cancelReview = useCallback(() => {
    cancelledRef.current = true;
    const key = invocationKeyRef.current;
    if (key) {
      void (key.startsWith("ocr-") ? cancelOpenCodeReview(key) : cancelClaudeInvocation(key)).catch(() => {});
    }
    invocationKeyRef.current = null;
    setLoading(false);
  }, []);

  /** 遮罩 / Esc / 标题栏 X：仅收起抽屉，评审继续在后台跑。 */
  const handleDismiss = useCallback(() => {
    if (loading) {
      message.info("代码评审继续在后台运行");
    }
    onClose();
  }, [loading, onClose]);

  /** 显式结束并关闭：取消进行中的评审并清空状态。 */
  const handleHardClose = useCallback(() => {
    cancelReview();
    setRun(null);
    setError(null);
    setTruncated(false);
    setReused(false);
    setIncremental(null);
    setActiveFocusKey(null);
    setSeverityFilter("ALL");
    setStatusFilter("ALL");
    setSearchQuery("");
    autoStartedRef.current = false;
    onClose();
  }, [cancelReview, onClose]);

  const prevRepositoryPathRef = useRef(repositoryPath);
  useEffect(() => {
    const prev = prevRepositoryPathRef.current;
    if (prev === repositoryPath) return;
    prevRepositoryPathRef.current = repositoryPath;
    if (!prev.trim()) return;
    cancelReview();
    setRun(null);
    setError(null);
    setTruncated(false);
    setReused(false);
    setIncremental(null);
    setActiveFocusKey(null);
    setSelectedBaseRef("");
    autoStartedRef.current = false;
  }, [cancelReview, repositoryPath]);

  const handleProviderChange = useCallback(
    async (provider: "open-code-review" | "agent") => {
      if (!repositoryPath.trim()) return;
      try {
        const next = await saveCodeReviewSettings({ provider }, repositoryPath);
        setSettings(next);
        message.success(
          provider === "agent" ? "已切换为 Agent 评审" : "已切换为 Open Code Review",
        );
      } catch (err) {
        message.error(err instanceof Error ? err.message : "切换引擎失败");
      }
    },
    [repositoryPath],
  );

  const startReview = useCallback(
    async (opts?: {
      force?: boolean;
      providerOverride?: "open-code-review" | "agent";
      scopeOverride?: CodeReviewScope;
    }) => {
      const path = repositoryPath.trim();
      if (!path || loading) return;
      const effectiveScope = opts?.scopeOverride ?? scope;
      if (opts?.scopeOverride && opts.scopeOverride !== scope) {
        setScope(opts.scopeOverride);
        if (opts.scopeOverride !== "branch" && opts.scopeOverride !== "commit") {
          setSelectedBaseRef("");
        }
      }
      cancelledRef.current = false;
      invocationKeyRef.current = null;
      setLoading(true);
      setError(null);
      setReused(false);
      setIncremental(null);
      setActiveFocusKey(null);
      setFilesExpanded(false);
      setPane("review");
      const baseRefForRun =
        effectiveScope === "branch" || effectiveScope === "commit"
          ? selectedBaseRef.trim() || null
          : null;
      try {
        const result = await runCodeReview({
          repositoryPath: path,
          scope: effectiveScope,
          baseRef: baseRefForRun,
          executionEngine,
          force: opts?.force,
          providerOverride: opts?.providerOverride,
          focusAreas,
          customInstructions: customInstructions.trim() || null,
          onInvocationKey: (key) => {
            invocationKeyRef.current = key;
          },
        });
        if (cancelledRef.current) return;
        if (!result.ok) {
          setRun(null);
          setError(result.error);
          if (!result.empty) {
            message.error(result.error);
          }
          return;
        }
        setRun(result.run);
        setTruncated(result.truncated);
        setReused(result.reused);
        setIncremental(result.incremental);
        setStatusFilter("ALL");
        publishCodeReviewFindings(result.run);
        onRunCompleted?.(result.run);
        void refreshHistory();
        void ingestCodeReviewNotification(result.run, { reused: result.reused });
        if (result.reused) {
          message.info(
            result.run.findings.length === 0
              ? "变更未变，已复用上次结果（无问题）"
              : `变更未变，已复用上次结果（${result.run.findings.length} 项）`,
          );
        } else if (result.run.findings.length === 0) {
          message.success(result.run.summary || "未发现问题");
        } else {
          const incr = result.incremental
            ? describeCodeReviewIncremental(result.incremental)
            : "";
          message.info(
            incr
              ? `增量评审完成：${result.run.findings.length} 项（${incr}）`
              : `评审完成：发现 ${result.run.findings.length} 项问题`,
          );
        }
      } finally {
        if (!cancelledRef.current) {
          setLoading(false);
        }
        invocationKeyRef.current = null;
      }
    },
    [
      customInstructions,
      executionEngine,
      focusAreas,
      loading,
      onRunCompleted,
      refreshHistory,
      repositoryPath,
      scope,
      selectedBaseRef,
    ],
  );

  const handleFallbackToAgentAndRetry = useCallback(async () => {
    await handleProviderChange("agent");
    void startReview({ force: true, providerOverride: "agent" });
  }, [handleProviderChange, startReview]);

  useEffect(() => {
    if (!open || !autoStart || autoStartedRef.current || seededRun) return;
    if (scope === "commit" && !selectedBaseRef.trim()) return;
    autoStartedRef.current = true;
    void startReview();
  }, [autoStart, open, scope, seededRun, selectedBaseRef, startReview]);

  useEffect(() => {
    if (!open || !run || !focusFinding?.path?.trim()) return;
    const matchIndex = run.findings.findIndex((finding) =>
      findingMatchesCodeReviewFocus(finding, focusFinding),
    );
    if (matchIndex < 0) return;
    const key = codeReviewFindingListKey(run.findings[matchIndex]!, matchIndex);
    const path = (run.findings[matchIndex]!.path || "(unknown)").replace(/\\/g, "/");
    setPane("review");
    setSeverityFilter("ALL");
    setStatusFilter("ALL");
    setSearchQuery("");
    setActiveFocusKey(key);
    setExpandedFiles((prev) => (prev.includes(path) ? prev : [...prev, path]));
    const frame = window.requestAnimationFrame(() => {
      findingItemRefs.current.get(key)?.scrollIntoView({
        block: "nearest",
        behavior: "smooth",
      });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusFinding, focusNonce, open, run]);

  const findings = run?.findings ?? [];
  const findingEntries = useMemo(() => buildCodeReviewFindingEntries(findings), [findings]);
  const statusCounts = useMemo(() => countCodeReviewFindingStatuses(findings), [findings]);
  const filteredEntries = useMemo(
    () =>
      filterCodeReviewFindingEntries(findingEntries, severityFilter, {
        statusFilter,
        searchQuery,
      }),
    [findingEntries, searchQuery, severityFilter, statusFilter],
  );
  const fileGroups = useMemo(
    () => groupCodeReviewFindingsByFile(filteredEntries),
    [filteredEntries],
  );
  const openFindings = useMemo(
    () => findings.filter((f) => normalizeCodeReviewFindingStatus(f.status) === "open"),
    [findings],
  );
  const openHighFindings = useMemo(
    () => openFindings.filter(isHighSeverityFinding),
    [openFindings],
  );
  const incrementalHint = useMemo(
    () => (incremental ? describeCodeReviewIncremental(incremental) : ""),
    [incremental],
  );

  useEffect(() => {
    if (!run) {
      setExpandedFiles([]);
      return;
    }
    const paths = [
      ...new Set(
        run.findings
          .map((finding) => finding.path.trim().replace(/\\/g, "/") || "(unknown)")
          .filter(Boolean),
      ),
    ];
    setExpandedFiles(paths);
  }, [run?.id]);

  const counts = useMemo(() => {
    const map = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 };
    for (const finding of findings) {
      const key = finding.severity in map ? (finding.severity as keyof typeof map) : "LOW";
      map[key] += 1;
    }
    return map;
  }, [findings]);

  const activeFilteredIndex = useMemo(
    () => findCodeReviewEntryIndex(filteredEntries, activeFocusKey),
    [activeFocusKey, filteredEntries],
  );

  const handleOpenFinding = useCallback(
    (finding: CodeReviewFinding) => {
      if (!onOpenFile || !finding.path.trim()) return;
      onOpenFile(finding.path, {
        fromGitChanges: run?.scope === "commit" ? undefined : "unstaged",
        fromCommit: run?.scope === "commit" && run.baseRef ? { sha: run.baseRef } : undefined,
        line: finding.line,
      });
    },
    [onOpenFile, run?.baseRef, run?.scope],
  );

  const focusEntry = useCallback(
    (key: string, finding: CodeReviewFinding, openFile: boolean) => {
      const path = (finding.path || "(unknown)").replace(/\\/g, "/");
      setActiveFocusKey(key);
      setExpandedFiles((prev) => (prev.includes(path) ? prev : [...prev, path]));
      if (openFile) {
        handleOpenFinding(finding);
      }
      window.requestAnimationFrame(() => {
        findingItemRefs.current.get(key)?.scrollIntoView({
          block: "nearest",
          behavior: "smooth",
        });
      });
    },
    [handleOpenFinding],
  );

  const goAdjacentFinding = useCallback(
    (delta: -1 | 1) => {
      if (filteredEntries.length === 0) return;
      const current = activeFilteredIndex >= 0 ? activeFilteredIndex : delta > 0 ? -1 : 0;
      const nextIndex =
        (current + delta + filteredEntries.length * 10) % filteredEntries.length;
      const entry = filteredEntries[nextIndex];
      if (!entry) return;
      focusEntry(entry.key, entry.finding, true);
    },
    [activeFilteredIndex, filteredEntries, focusEntry],
  );

  const handleUpdateFindingStatus = useCallback(
    async (index: number, nextStatus: CodeReviewFindingStatus) => {
      if (!run) return;
      const nextFindings = run.findings.map((finding, idx) =>
        idx === index
          ? { ...finding, status: nextStatus === "open" ? undefined : nextStatus }
          : finding,
      );
      const updatedRun: CodeReviewRun = { ...run, findings: nextFindings };
      setRun(updatedRun);
      setHistory((prev) => prev.map((item) => (item.id === updatedRun.id ? updatedRun : item)));
      publishCodeReviewFindings(updatedRun);
      try {
        await saveCodeReviewRun(updatedRun);
      } catch {
        // 本地状态已更新，持久化失败不打断流程
      }
    },
    [run],
  );

  const handleDeleteHistoryRun = useCallback(
    async (runId: string) => {
      const path = repositoryPath.trim();
      if (!path) return;
      try {
        await deleteCodeReviewRun(path, runId);
        setHistory((prev) => prev.filter((item) => item.id !== runId));
        if (run?.id === runId) {
          setRun(null);
          clearCodeReviewFindings(path);
        }
        message.success("已删除评审记录");
      } catch (err) {
        message.error(err instanceof Error ? err.message : "删除失败");
      }
    },
    [repositoryPath, run?.id],
  );

  const handleFixFinding = useCallback(
    (finding: CodeReviewFinding) => {
      const path = repositoryPath.trim();
      if (!path) return;
      requestCodeReviewFix({
        repositoryPath: path,
        repositoryName,
        prompt: buildCodeReviewFixPrompt({
          repositoryPath: path,
          finding: {
            path: finding.path,
            line: finding.line,
            title: finding.title,
            detail: finding.detail,
            fix: finding.fix,
            severity: String(finding.severity),
          },
        }),
      });
    },
    [repositoryName, repositoryPath],
  );

  const handleFixBatch = useCallback(
    (targets: CodeReviewFinding[], label: string) => {
      const path = repositoryPath.trim();
      if (!path || targets.length === 0) return;
      requestCodeReviewFix({
        repositoryPath: path,
        repositoryName,
        prompt: buildCodeReviewBatchFixPrompt({
          repositoryPath: path,
          findings: targets,
          scopeLabel: label,
        }),
      });
    },
    [repositoryName, repositoryPath],
  );

  const handleCopyFix = useCallback(async (fixText: string) => {
    try {
      await copyTextToClipboard(fixText);
      message.success("已复制修复建议");
    } catch {
      message.error("复制失败");
    }
  }, []);

  const handleClearFindings = useCallback(() => {
    const path = repositoryPath.trim();
    if (!path) return;
    clearCodeReviewFindings(path);
    message.success("已清除编辑器标注");
  }, [repositoryPath]);

  const handleExport = useCallback(
    async (
      kind: "copy-md" | "copy-json" | "download-md" | "download-json",
      filter: CodeReviewExportFilter = "all",
    ) => {
      if (!run) return;
      const options = { filter };
      const highOnly = filter === "highOrCritical";
      try {
        if (kind === "copy-md") {
          await copyTextToClipboard(buildCodeReviewMarkdownReport(run, options));
          message.success(highOnly ? "已复制高危 Markdown" : "已复制 Markdown");
          return;
        }
        if (kind === "copy-json") {
          await copyTextToClipboard(buildCodeReviewJsonReport(run, options));
          message.success(highOnly ? "已复制高危 JSON" : "已复制 JSON");
          return;
        }
        if (kind === "download-md") {
          downloadTextFile(
            codeReviewReportBasename(run, "md", options),
            buildCodeReviewMarkdownReport(run, options),
            "text/markdown;charset=utf-8",
          );
          message.success(highOnly ? "已下载高危 Markdown" : "已下载 Markdown");
          return;
        }
        downloadTextFile(
          codeReviewReportBasename(run, "json", options),
          buildCodeReviewJsonReport(run, options),
          "application/json;charset=utf-8",
        );
        message.success(highOnly ? "已下载高危 JSON" : "已下载 JSON");
      } catch (err) {
        message.error(err instanceof Error ? err.message : "导出失败");
      }
    },
    [run],
  );

  const activeProvider = settings?.provider ?? "open-code-review";
  const customOptionCount = focusAreas.length + (customInstructions.trim() ? 1 : 0);
  const handledCount = statusCounts.resolved + statusCounts.dismissed;
  const handledPercent =
    statusCounts.total > 0 ? Math.round((handledCount / statusCounts.total) * 100) : 0;

  const moreMenuItems = useMemo((): MenuProps["items"] => {
    const items: MenuProps["items"] = [];
    if (run && !loading) {
      items.push(
        {
          key: "force-rerun",
          label: "强制重新评审（忽略缓存）",
          icon: <ReloadOutlined />,
          onClick: () => void startReview({ force: true }),
        },
        {
          key: "export",
          label: "导出报告",
          icon: <ExportOutlined />,
          children: [
            { key: "copy-md", label: "复制 Markdown", onClick: () => void handleExport("copy-md") },
            { key: "copy-json", label: "复制 JSON", onClick: () => void handleExport("copy-json") },
            { key: "copy-md-high", label: "复制仅高危 Markdown", onClick: () => void handleExport("copy-md", "highOrCritical") },
            { type: "divider" },
            { key: "download-md", label: "下载 Markdown", onClick: () => void handleExport("download-md") },
            { key: "download-json", label: "下载 JSON", onClick: () => void handleExport("download-json") },
          ],
        },
        {
          key: "clear-markers",
          label: "清除编辑器标注",
          icon: <ClearOutlined />,
          onClick: handleClearFindings,
        },
        { type: "divider" },
      );
    }
    items.push(
      {
        key: "settings",
        label: "评审设置",
        icon: <SettingOutlined />,
        onClick: () => setSettingsOpen(true),
      },
      {
        key: "hard-close",
        label: "结束并清空面板",
        icon: <CloseOutlined />,
        onClick: handleHardClose,
      },
    );
    return items;
  }, [handleClearFindings, handleExport, handleHardClose, loading, run, startReview]);

  return (
    <Drawer
      title={
        <Space size={6} wrap>
          <AuditOutlined />
          <span>代码评审</span>
          {loading ? <Tag color="processing">评审中</Tag> : null}
          {run ? (
            <Tag color={recommendationColor(run.recommendation)}>
              {recommendationLabel(run.recommendation)}
            </Tag>
          ) : null}
          {findingsStale ? <Tag color="warning">已过期</Tag> : null}
        </Space>
      }
      placement="right"
      size="large"
      styles={{ wrapper: { width: "min(600px, 92vw)" } }}
      open={open}
      onClose={handleDismiss}
      destroyOnHidden
      className="code-review-drawer"
      extra={
        <Space size={6}>
          {loading ? (
            <Button size="small" icon={<StopOutlined />} onClick={cancelReview}>
              取消
            </Button>
          ) : (
            <Button
              size="small"
              type="primary"
              icon={run ? <ReloadOutlined /> : <PlayCircleOutlined />}
              onClick={() => void startReview()}
              disabled={!repositoryPath.trim()}
            >
              {run ? "重新评审" : "开始评审"}
            </Button>
          )}
          <Dropdown menu={{ items: moreMenuItems }} trigger={["click"]} placement="bottomRight">
            <Button
              size="small"
              type="text"
              icon={<MoreOutlined />}
              title="更多操作（导出、设置、强制重审等）"
              aria-label="更多操作"
            />
          </Dropdown>
        </Space>
      }
    >
      <div className="code-review-drawer__toolbar">
        <div className="code-review-drawer__top-bar">
          <Segmented
            size="small"
            value={pane}
            onChange={(value) => setPane(value as "review" | "history")}
            options={[
              { label: "评审", value: "review" },
              {
                label: (
                  <span>
                    <HistoryOutlined /> 历史{history.length > 0 ? ` (${history.length})` : ""}
                  </span>
                ),
                value: "history",
              },
            ]}
          />
          {pane === "review" ? (
            <Space size={4}>
              <Button
                size="small"
                type={optionsExpanded || customOptionCount > 0 ? "default" : "text"}
                icon={<SlidersOutlined />}
                onClick={() => setOptionsExpanded((prev) => !prev)}
              >
                选项{customOptionCount > 0 ? ` (${customOptionCount})` : ""}
              </Button>
              <Button
                size="small"
                type="text"
                icon={<SettingOutlined />}
                title="评审设置"
                aria-label="评审设置"
                onClick={() => setSettingsOpen(true)}
              />
            </Space>
          ) : null}
        </div>

        {pane === "review" ? (
          <>
            <Segmented
              size="small"
              block
              value={scope}
              disabled={loading}
              onChange={(value) => {
                const next = value as CodeReviewScope;
                setScope(next);
                if (next !== "branch" && next !== "commit") {
                  setSelectedBaseRef("");
                }
              }}
              options={[
                { label: "未提交", value: "uncommitted" },
                { label: "暂存区", value: "staged" },
                { label: "相对分支", value: "branch" },
                { label: "指定提交", value: "commit" },
              ]}
            />

            {scope === "branch" ? (
              <Select
                size="small"
                showSearch
                allowClear
                disabled={loading}
                value={selectedBaseRef || undefined}
                onChange={(value) => setSelectedBaseRef(value ?? "")}
                placeholder="对比分支（留空自动检测 main / master）"
                options={branchOptions}
                className="code-review-drawer__ref-select"
              />
            ) : null}

            {scope === "commit" ? (
              <Select
                size="small"
                showSearch
                disabled={loading}
                value={selectedBaseRef || undefined}
                onChange={(value) => setSelectedBaseRef(value ?? "")}
                placeholder="选择提交（默认最新提交 HEAD）"
                options={commitOptions}
                optionFilterProp="label"
                className="code-review-drawer__ref-select"
              />
            ) : null}

            {optionsExpanded ? (
              <div className="code-review-drawer__options-panel">
                <div className="code-review-drawer__option-row">
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    评审引擎
                  </Text>
                  <Segmented
                    size="small"
                    disabled={loading || !settings}
                    value={activeProvider}
                    onChange={(value) =>
                      void handleProviderChange(value as "open-code-review" | "agent")
                    }
                    options={[
                      { label: "Agent（免配置）", value: "agent" },
                      { label: "Open Code Review", value: "open-code-review" },
                    ]}
                  />
                </div>
                <div className="code-review-drawer__focus-tags">
                  {CODE_REVIEW_FOCUS_PRESETS.map((preset) => {
                    const checked = focusAreas.includes(preset.id);
                    return (
                      <Tag.CheckableTag
                        key={preset.id}
                        checked={checked}
                        onChange={(nextChecked) => {
                          setFocusAreas((prev) =>
                            nextChecked
                              ? [...prev, preset.id]
                              : prev.filter((item) => item !== preset.id),
                          );
                        }}
                      >
                        {preset.label}
                      </Tag.CheckableTag>
                    );
                  })}
                </div>
                <Input
                  size="small"
                  disabled={loading}
                  allowClear
                  value={customInstructions}
                  onChange={(e) => setCustomInstructions(e.target.value)}
                  placeholder="补充评审要求（可选），例如：重点检查空指针或并发取消"
                />
              </div>
            ) : null}
          </>
        ) : null}
      </div>

      {pane === "history" ? (
        <div className="code-review-drawer__history">
          {historyLoading ? (
            <div className="code-review-drawer__loading" role="status">
              <LoadingOutlined />
              <span>加载历史…</span>
            </div>
          ) : history.length === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无评审历史" />
          ) : (
            <ul className="code-review-drawer__history-list">
              {history.map((item) => {
                const itemStatus = countCodeReviewFindingStatuses(item.findings);
                const itemHandled = itemStatus.resolved + itemStatus.dismissed;
                return (
                  <li key={item.id} className="code-review-drawer__history-row">
                    <button
                      type="button"
                      className={`code-review-drawer__history-item${
                        run?.id === item.id ? " code-review-drawer__history-item--active" : ""
                      }`}
                      onClick={() => {
                        setRun(item);
                        setError(null);
                        setReused(false);
                        setIncremental(null);
                        setActiveFocusKey(null);
                        setSeverityFilter("ALL");
                        setStatusFilter("ALL");
                        setSearchQuery("");
                        setPane("review");
                        publishCodeReviewFindings(item);
                      }}
                    >
                      <span className="code-review-drawer__history-meta">
                        <Tag color={recommendationColor(item.recommendation)}>
                          {recommendationLabel(item.recommendation)}
                        </Tag>
                        <span>{formatRunTime(item.createdAtMs)}</span>
                        <span>{scopeLabel(item.scope, item.baseRef)}</span>
                        <span>
                          {item.findings.length > 0
                            ? `${item.findings.length} 项${itemHandled > 0 ? ` · 已处理 ${itemHandled}` : ""}`
                            : "无问题"}
                        </span>
                      </span>
                      <span className="code-review-drawer__history-summary">
                        {item.summary || `${item.findings.length} 项发现`}
                      </span>
                    </button>
                    <Popconfirm
                      title="删除此条记录？"
                      okText="删除"
                      cancelText="取消"
                      okButtonProps={{ danger: true, size: "small" }}
                      cancelButtonProps={{ size: "small" }}
                      onConfirm={() => void handleDeleteHistoryRun(item.id)}
                    >
                      <Button
                        type="text"
                        size="small"
                        danger
                        className="code-review-drawer__history-delete"
                        icon={<DeleteOutlined />}
                        title="删除"
                        aria-label="删除历史记录"
                      />
                    </Popconfirm>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : (
        <>
          {loading ? (
            <div className="code-review-drawer__loading-card" role="status">
              <LoadingOutlined />
              <div>
                <div className="code-review-drawer__loading-title">正在评审代码…</div>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {scopeLabel(scope, selectedBaseRef || null)} ·{" "}
                  {activeProvider === "open-code-review" ? "Open Code Review" : "Agent 审查"}
                </Text>
              </div>
            </div>
          ) : null}

          {!loading && error ? (
            <Alert
              type="error"
              showIcon
              message="评审未完成"
              description={
                <div className="code-review-drawer__error-body">
                  <div>{error}</div>
                  {isOcrSetupError(error) ? (
                    <Space size={8} wrap>
                      <Button
                        size="small"
                        type="primary"
                        icon={<SwapOutlined />}
                        onClick={() => void handleFallbackToAgentAndRetry()}
                      >
                        改用 Agent 评审并重试
                      </Button>
                      <Button
                        size="small"
                        icon={<SettingOutlined />}
                        onClick={() => setSettingsOpen(true)}
                      >
                        配置 OCR
                      </Button>
                    </Space>
                  ) : null}
                </div>
              }
            />
          ) : null}

          {!loading && run ? (
            <div className="code-review-drawer__summary">
              <div className="code-review-drawer__summary-card">
                <div className="code-review-drawer__summary-text">{run.summary}</div>
                <div className="code-review-drawer__meta-strip">
                  <Tag>{scopeLabel(run.scope, run.baseRef)}</Tag>
                  {counts.CRITICAL + counts.HIGH > 0 ? (
                    <Tag color="red">高危 {counts.CRITICAL + counts.HIGH}</Tag>
                  ) : null}
                  {reused ? <Tag>复用缓存</Tag> : null}
                  {run.filePaths?.length ? (
                    <Button
                      size="small"
                      type="link"
                      icon={<FileTextOutlined />}
                      className="code-review-drawer__files-btn"
                      onClick={() => setFilesExpanded((prev) => !prev)}
                    >
                      {run.filePaths.length} 个文件
                    </Button>
                  ) : null}
                </div>
                {filesExpanded && run.filePaths?.length ? (
                  <ul className="code-review-drawer__reviewed-files">
                    {run.filePaths.map((filePath) => (
                      <li key={filePath}>
                        <button
                          type="button"
                          className="code-review-drawer__loc"
                          onClick={() =>
                            onOpenFile?.(filePath, {
                              fromGitChanges: run.scope === "commit" ? undefined : "unstaged",
                              fromCommit:
                                run.scope === "commit" && run.baseRef
                                  ? { sha: run.baseRef }
                                  : undefined,
                            })
                          }
                        >
                          {filePath}
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {statusCounts.total > 0 ? (
                  <div className="code-review-drawer__progress-row">
                    <Progress
                      percent={handledPercent}
                      size="small"
                      showInfo={false}
                      strokeColor="#52c41a"
                      style={{ flex: 1, margin: 0 }}
                    />
                    <Text type="secondary" style={{ fontSize: 12, whiteSpace: "nowrap" }}>
                      已处理 {handledCount}/{statusCounts.total}
                    </Text>
                    {openHighFindings.length > 0 ? (
                      <Button
                        size="small"
                        type="primary"
                        icon={<ToolOutlined />}
                        onClick={() => handleFixBatch(openHighFindings, "高危")}
                      >
                        修复高危 ({openHighFindings.length})
                      </Button>
                    ) : openFindings.length > 0 ? (
                      <Button
                        size="small"
                        type="primary"
                        icon={<ToolOutlined />}
                        onClick={() => handleFixBatch(openFindings, "待处理")}
                      >
                        全部修复 ({openFindings.length})
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {findingsStale ? (
                <div className="code-review-drawer__stale">
                  <Text type="warning" style={{ fontSize: 12 }}>
                    代码已有新改动，结果可能过期
                  </Text>
                  <Button
                    size="small"
                    type="primary"
                    onClick={() => void startReview({ force: true })}
                    disabled={!repositoryPath.trim()}
                  >
                    重新评审
                  </Button>
                </div>
              ) : null}
              {!reused && incrementalHint ? (
                <Text type="secondary" className="code-review-drawer__hint">
                  增量：{incrementalHint}
                </Text>
              ) : null}

              {findings.length > 0 ? (
                <div className="code-review-drawer__compact-filter">
                  <Input
                    size="small"
                    allowClear
                    prefix={<SearchOutlined />}
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="筛选文件或问题…"
                    className="code-review-drawer__search"
                  />
                  <Select
                    size="small"
                    value={severityFilter}
                    onChange={(value) => setSeverityFilter(value)}
                    className="code-review-drawer__filter-select"
                    options={[
                      { label: `全部级别 (${findings.length})`, value: "ALL" },
                      { label: `仅高危 (${counts.CRITICAL + counts.HIGH})`, value: "HIGH_PLUS" },
                      { label: `严重 (${counts.CRITICAL})`, value: "CRITICAL" },
                      { label: `高 (${counts.HIGH})`, value: "HIGH" },
                      { label: `中 (${counts.MEDIUM})`, value: "MEDIUM" },
                      { label: `低 (${counts.LOW})`, value: "LOW" },
                    ]}
                  />
                  <Select
                    size="small"
                    value={statusFilter}
                    onChange={(value) => setStatusFilter(value)}
                    className="code-review-drawer__filter-select"
                    options={[
                      { label: "全部状态", value: "ALL" },
                      { label: `待处理 (${statusCounts.open})`, value: "OPEN" },
                      { label: `已解决 (${statusCounts.resolved})`, value: "RESOLVED" },
                      { label: `已忽略 (${statusCounts.dismissed})`, value: "DISMISSED" },
                    ]}
                  />
                  <div className="code-review-drawer__nav">
                    <Button
                      size="small"
                      icon={<UpOutlined />}
                      disabled={filteredEntries.length === 0}
                      onClick={() => goAdjacentFinding(-1)}
                      title="上一条"
                    />
                    <Button
                      size="small"
                      icon={<DownOutlined />}
                      disabled={filteredEntries.length === 0}
                      onClick={() => goAdjacentFinding(1)}
                      title="下一条"
                    />
                  </div>
                </div>
              ) : null}

              {truncated ? (
                <Text type="warning" className="code-review-drawer__truncated">
                  Diff 较长已截断，结果仅覆盖可见部分。
                </Text>
              ) : null}
            </div>
          ) : null}

          {!loading && run && findings.length === 0 && !error ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="未发现需要修改的问题" />
          ) : null}

          {!loading && findings.length > 0 && filteredEntries.length === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配当前筛选条件的问题" />
          ) : null}

          {!loading && filteredEntries.length > 0 ? (
            <Collapse
              size="small"
              className="code-review-drawer__file-collapse"
              activeKey={expandedFiles}
              onChange={(keys) =>
                setExpandedFiles(Array.isArray(keys) ? keys.map(String) : [String(keys)])
              }
              items={fileGroups.map((group) => ({
                key: group.path,
                label: (
                  <span className="code-review-drawer__file-label">
                    <span className="code-review-drawer__file-path" title={group.path}>
                      {group.path}
                    </span>
                    <Tag>{group.entries.length}</Tag>
                    {group.highOrCritical > 0 ? (
                      <Tag color="red">高危 {group.highOrCritical}</Tag>
                    ) : null}
                    {group.openCount === 0 ? <Tag color="success">已处理</Tag> : null}
                  </span>
                ),
                children: (
                  <ul className="code-review-drawer__list">
                    {group.entries.map((entry) => {
                      const { finding, index: findingIndex, key: itemKey } = entry;
                      const loc =
                        finding.line != null
                          ? `${finding.path}:${finding.line}`
                          : finding.path || "unknown";
                      const focused = activeFocusKey === itemKey;
                      const findingStatus = normalizeCodeReviewFindingStatus(finding.status);
                      const isDone = findingStatus !== "open";
                      return (
                        <li
                          key={itemKey}
                          ref={(node) => {
                            if (node) findingItemRefs.current.set(itemKey, node);
                            else findingItemRefs.current.delete(itemKey);
                          }}
                          className={`code-review-drawer__item${
                            focused ? " code-review-drawer__item--focused" : ""
                          }${isDone ? " code-review-drawer__item--done" : ""}`}
                        >
                          <div className="code-review-drawer__item-head">
                            <Tag color={SEVERITY_COLOR[finding.severity] ?? "default"}>
                              {finding.severity}
                            </Tag>
                            {findingStatus === "resolved" ? <Tag color="success">已解决</Tag> : null}
                            {findingStatus === "dismissed" ? <Tag>已忽略</Tag> : null}
                            <button
                              type="button"
                              className="code-review-drawer__loc"
                              onClick={() => focusEntry(itemKey, finding, true)}
                              title="在编辑器中打开"
                            >
                              {loc}
                            </button>
                          </div>
                          <div className="code-review-drawer__title">{finding.title}</div>
                          {finding.detail && finding.detail !== finding.title ? (
                            <div className="code-review-drawer__detail">{finding.detail}</div>
                          ) : null}
                          {finding.fix ? (
                            <div className="code-review-drawer__fix-box">
                              <div className="code-review-drawer__fix">{finding.fix}</div>
                              <Button
                                type="text"
                                size="small"
                                className="code-review-drawer__copy-btn"
                                icon={<CopyOutlined />}
                                onClick={() => void handleCopyFix(finding.fix)}
                                title="复制修复建议"
                              />
                            </div>
                          ) : null}
                          <div className="code-review-drawer__actions">
                            <Button
                              size="small"
                              onClick={() => focusEntry(itemKey, finding, true)}
                            >
                              定位
                            </Button>
                            <Button
                              size="small"
                              type={isDone ? "default" : "primary"}
                              icon={<ToolOutlined />}
                              onClick={() => handleFixFinding(finding)}
                            >
                              AI 修复
                            </Button>
                            {findingStatus === "open" ? (
                              <>
                                <Button
                                  size="small"
                                  icon={<CheckOutlined />}
                                  onClick={() =>
                                    void handleUpdateFindingStatus(findingIndex, "resolved")
                                  }
                                  title="标记已解决"
                                >
                                  已解决
                                </Button>
                                <Button
                                  size="small"
                                  type="text"
                                  icon={<EyeInvisibleOutlined />}
                                  onClick={() =>
                                    void handleUpdateFindingStatus(findingIndex, "dismissed")
                                  }
                                  title="忽略误报"
                                />
                              </>
                            ) : (
                              <Button
                                size="small"
                                type="text"
                                icon={<UndoOutlined />}
                                onClick={() => void handleUpdateFindingStatus(findingIndex, "open")}
                                title="恢复待处理"
                              >
                                恢复
                              </Button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                ),
              }))}
            />
          ) : null}

          {!loading && run?.openQuestions?.length ? (
            <div className="code-review-drawer__questions">
              <Text type="secondary">待确认</Text>
              <ul>
                {run.openQuestions.map((question) => (
                  <li key={question}>{question}</li>
                ))}
              </ul>
            </div>
          ) : null}

          {!loading && !run && !error ? (
            <div className="code-review-drawer__quick-start">
              <AuditOutlined className="code-review-drawer__quick-start-icon" />
              <div className="code-review-drawer__quick-start-title">一键代码评审</div>
              <Text type="secondary" style={{ fontSize: 12, textAlign: "center" }}>
                自动检查缺陷、安全隐患与边界问题，并在编辑器中直接标注与修复
              </Text>
              <Button
                type="primary"
                icon={<PlayCircleOutlined />}
                onClick={() => void startReview()}
                disabled={!repositoryPath.trim()}
              >
                立即评审（{scopeLabel(scope, selectedBaseRef || null)}）
              </Button>
              <Space size={6} wrap>
                <Button
                  size="small"
                  type="link"
                  onClick={() => void startReview({ scopeOverride: "uncommitted" })}
                >
                  未提交改动
                </Button>
                <Button
                  size="small"
                  type="link"
                  onClick={() => void startReview({ scopeOverride: "staged" })}
                >
                  暂存区改动
                </Button>
                <Button
                  size="small"
                  type="link"
                  onClick={() => void startReview({ scopeOverride: "branch" })}
                >
                  相对主干
                </Button>
              </Space>
            </div>
          ) : null}
        </>
      )}
      <CodeReviewSettingsModal
        open={settingsOpen}
        repositoryPath={repositoryPath}
        onClose={() => setSettingsOpen(false)}
      />
    </Drawer>
  );
}
