import {
  CheckOutlined,
  CloseOutlined,
  EditOutlined,
  ExperimentOutlined,
  HistoryOutlined,
  ReloadOutlined,
  RocketOutlined,
  RollbackOutlined,
  RiseOutlined,
  SafetyCertificateOutlined,
  SyncOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import {
  Alert,
  Badge,
  Button,
  Empty,
  Input,
  Segmented,
  Spin,
  Switch,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  message,
} from "antd";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ClaudeSession } from "../../types";
import {
  applyRuleProposal,
  deleteExperience,
  getCachedHarnessEvolutionSettings,
  getRepoHarnessHealth,
  installSkillDraft,
  listDistillationRuns,
  listExperiences,
  listHarnessAuditLogs,
  listRuleProposals,
  listSkillDrafts,
  loadHarnessEvolutionSettings,
  previewRuleProposal,
  previewSkillDraft,
  promoteExperienceToRule,
  rejectRuleProposal,
  rejectSkillDraft,
  resolveEffectiveRepoHarnessSettings,
  rollbackRuleProposal,
  rollbackSkillDraft,
  subscribeHarnessEvolutionChanged,
  subscribeHarnessEvolutionSettings,
  updateExperience,
  updateRepoHarnessEvolutionOverride,
  type DistillationRunRecord,
  type ExperienceKind,
  type ExperienceMemory,
  type ExperienceTrust,
  type HarnessAuditLogEntry,
  type HarnessEvolutionSettings,
  type HarnessRuleProposal,
  type HarnessSkillDraft,
  type RepoHarnessHealthSummary,
  type RuleProposalPreview,
  type SkillDraftPreview,
} from "../../services/harnessEvolution";
import { triggerManualSessionDistillation } from "../../services/harnessEvolutionScheduler";
import {
  setRepoPendingReviewCount,
  useIsRepoDistillationRunning,
  useSessionHarvestBadge,
} from "../../stores/harnessEvolutionStore";
import { HarnessArenaTab } from "./HarnessArenaTab";
import { HarnessCompilerAndSkillsTab } from "./HarnessCompilerAndSkillsTab";
import { HarnessEvalGateTab } from "./HarnessEvalGateTab";
import { HarnessVerificationGateTab } from "./HarnessVerificationGateTab";
import "./HarnessEvolutionReviewPanel.css";

export interface HarnessEvolutionReviewPanelProps {
  repositoryPath: string;
  activeSession?: ClaudeSession | null;
  searchQuery?: string;
}

const KIND_META: Record<ExperienceKind, { label: string; color: string }> = {
  pitfall: { label: "避坑", color: "volcano" },
  strategy: { label: "策略", color: "blue" },
  verification_cmd: { label: "验证", color: "cyan" },
  fact: { label: "事实", color: "default" },
};

const TRUST_META: Record<ExperienceTrust, { label: string; color: string }> = {
  candidate: { label: "待审阅", color: "gold" },
  approved: { label: "已生效", color: "green" },
  verified: { label: "已验证", color: "purple" },
  archived: { label: "已归档", color: "default" },
};

function formatTime(ms: number): string {
  try {
    return new Date(ms).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export function HarnessEvolutionReviewPanel({
  repositoryPath,
  activeSession,
  searchQuery = "",
}: HarnessEvolutionReviewPanelProps) {
  const [loading, setLoading] = useState(false);
  const [settings, setSettings] = useState<HarnessEvolutionSettings>(() =>
    getCachedHarnessEvolutionSettings(),
  );
  const [health, setHealth] = useState<RepoHarnessHealthSummary | null>(null);
  const [experiences, setExperiences] = useState<ExperienceMemory[]>([]);
  const [skillDrafts, setSkillDrafts] = useState<HarnessSkillDraft[]>([]);
  const [ruleProposals, setRuleProposals] = useState<HarnessRuleProposal[]>([]);
  const [runs, setRuns] = useState<DistillationRunRecord[]>([]);
  const [audits, setAudits] = useState<HarnessAuditLogEntry[]>([]);

  const [expFilter, setExpFilter] = useState<string>("candidate");
  const [editingExpId, setEditingExpId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editContent, setEditContent] = useState("");

  const [skillPreviews, setSkillPreviews] = useState<Record<string, SkillDraftPreview>>({});
  const [rulePreviews, setRulePreviews] = useState<Record<string, RuleProposalPreview>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [manualRunning, setManualRunning] = useState(false);

  const isRepoRunning = useIsRepoDistillationRunning(repositoryPath);
  const sessionBadge = useSessionHarvestBadge(activeSession?.id);

  const effectiveSettings = useMemo(
    () => resolveEffectiveRepoHarnessSettings(settings, repositoryPath),
    [settings, repositoryPath],
  );

  const refresh = useCallback(async () => {
    const repo = repositoryPath.trim();
    if (!repo) {
      setHealth(null);
      setExperiences([]);
      setSkillDrafts([]);
      setRuleProposals([]);
      setRuns([]);
      setAudits([]);
      return;
    }
    setLoading(true);
    try {
      const [h, exps, skills, rules, runList, auditList] = await Promise.all([
        getRepoHarnessHealth(repo),
        listExperiences(repo, { limit: 150 }),
        listSkillDrafts(repo, { limit: 80 }),
        listRuleProposals(repo, { limit: 80 }),
        listDistillationRuns(repo, 30),
        listHarnessAuditLogs(repo, 50),
      ]);
      setHealth(h);
      if (h) setRepoPendingReviewCount(repo, h.totalPendingReviewCount);
      setExperiences(exps);
      setSkillDrafts(skills);
      setRuleProposals(rules);
      setRuns(runList);
      setAudits(auditList);
    } catch (err) {
      message.error(`加载 Harness 进化数据失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [repositoryPath]);

  useEffect(() => {
    void loadHarnessEvolutionSettings().then(setSettings).catch(() => {});
    return subscribeHarnessEvolutionSettings(setSettings);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void subscribeHarnessEvolutionChanged((payload) => {
      if (!repositoryPath.trim() || payload.repositoryPath === repositoryPath.trim().replace(/[\\/]+$/, "")) {
        void refresh();
      }
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, [repositoryPath, refresh]);

  const handleToggleRepoSetting = useCallback(
    async (field: "autoDistillEnabled" | "autoInjectEnabled", checked: boolean) => {
      try {
        const next = await updateRepoHarnessEvolutionOverride(repositoryPath, { [field]: checked });
        setSettings(next);
        message.success(
          field === "autoDistillEnabled"
            ? checked
              ? "已为当前仓库开启会话自动静默沉淀"
              : "已关闭当前仓库自动静默沉淀"
            : checked
              ? "已为当前仓库开启会话 Harness 自动注入"
              : "已关闭当前仓库会话自动注入",
        );
      } catch (err) {
        message.error(`保存设置失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [repositoryPath],
  );

  const handleManualDistill = useCallback(async () => {
    if (!activeSession) return;
    setManualRunning(true);
    try {
      const res = await triggerManualSessionDistillation(activeSession, { ignoreCursor: true });
      if (res.status === "completed") {
        message.success(
          `沉淀完成：新增 ${res.experiencesCreated} 条经验、${res.skillsCreated} 个技能草稿、${res.rulesCreated} 条规则提案`,
        );
      } else if (res.status === "skipped") {
        message.info(res.reason || "本会话暂无新增可沉淀条目");
      } else {
        message.error(`沉淀失败：${res.reason || "未知错误"}`);
      }
      await refresh();
    } finally {
      setManualRunning(false);
    }
  }, [activeSession, refresh]);

  const handleApproveExperience = useCallback(
    async (exp: ExperienceMemory) => {
      setBusyId(exp.id);
      try {
        await updateExperience({
          id: exp.id,
          expectedRevision: exp.revision,
          trust: "approved",
          changeNote: "人工审阅批准生效",
        });
        message.success(`已批准经验「${exp.title}」`);
        await refresh();
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    [refresh],
  );

  const handleSaveExperienceEdit = useCallback(
    async (exp: ExperienceMemory) => {
      setBusyId(exp.id);
      try {
        await updateExperience({
          id: exp.id,
          expectedRevision: exp.revision,
          title: editTitle.trim(),
          content: editContent.trim(),
          changeNote: "人工修订内容",
        });
        setEditingExpId(null);
        message.success("已更新经验内容");
        await refresh();
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    [editTitle, editContent, refresh],
  );

  const handleArchiveExperience = useCallback(
    async (exp: ExperienceMemory) => {
      setBusyId(exp.id);
      try {
        await deleteExperience(exp.id, exp.revision);
        message.success("已忽略/归档该经验");
        await refresh();
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    [refresh],
  );

  const handlePromoteExperience = useCallback(
    async (exp: ExperienceMemory) => {
      setBusyId(exp.id);
      try {
        const prop = await promoteExperienceToRule(exp.id, ".claude/rules/harness-learned.md");
        message.success(`已生成静态规则提案（${prop.targetRelPath}），请到「仓库规则补丁」页签审阅应用`);
        await refresh();
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    [refresh],
  );

  const handlePreviewSkill = useCallback(async (draft: HarnessSkillDraft) => {
    setBusyId(draft.id);
    try {
      const prev = await previewSkillDraft(draft.id);
      setSkillPreviews((curr) => ({ ...curr, [draft.id]: prev }));
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }, []);

  const handleInstallSkill = useCallback(
    async (draft: HarnessSkillDraft) => {
      setBusyId(draft.id);
      try {
        await installSkillDraft(draft.id);
        message.success(`已安装技能到 ${draft.targetRelPath}`);
        await refresh();
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    [refresh],
  );

  const handleRejectSkill = useCallback(
    async (draft: HarnessSkillDraft) => {
      setBusyId(draft.id);
      try {
        await rejectSkillDraft(draft.id);
        message.success("已忽略技能草稿");
        await refresh();
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    [refresh],
  );

  const handleRollbackSkill = useCallback(
    async (draft: HarnessSkillDraft) => {
      setBusyId(draft.id);
      try {
        await rollbackSkillDraft(draft.id);
        message.success(`已回滚技能「${draft.skillId}」`);
        await refresh();
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    [refresh],
  );

  const handlePreviewRule = useCallback(async (prop: HarnessRuleProposal) => {
    setBusyId(prop.id);
    try {
      const prev = await previewRuleProposal(prop.id);
      setRulePreviews((curr) => ({ ...curr, [prop.id]: prev }));
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }, []);

  const handleApplyRule = useCallback(
    async (prop: HarnessRuleProposal, force = false) => {
      setBusyId(prop.id);
      try {
        await applyRuleProposal(prop.id, force);
        message.success(`已将规则补丁写入 ${prop.targetRelPath}（已自动备份）`);
        await refresh();
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    [refresh],
  );

  const handleRejectRule = useCallback(
    async (prop: HarnessRuleProposal) => {
      setBusyId(prop.id);
      try {
        await rejectRuleProposal(prop.id);
        message.success("已忽略规则补丁提案");
        await refresh();
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    [refresh],
  );

  const handleRollbackRule = useCallback(
    async (prop: HarnessRuleProposal) => {
      setBusyId(prop.id);
      try {
        await rollbackRuleProposal(prop.id);
        message.success(`已回滚 ${prop.targetRelPath}`);
        await refresh();
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    [refresh],
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredExperiences = useMemo(() => {
    return experiences.filter((exp) => {
      if (expFilter === "active" && exp.trust !== "approved" && exp.trust !== "verified") {
        return false;
      }
      if (expFilter === "candidate" && exp.trust !== "candidate") return false;
      if (expFilter === "archived" && exp.trust !== "archived") return false;
      if (!normalizedQuery) return true;
      return (
        exp.title.toLowerCase().includes(normalizedQuery) ||
        exp.content.toLowerCase().includes(normalizedQuery) ||
        exp.relatedPaths.some((p) => p.toLowerCase().includes(normalizedQuery))
      );
    });
  }, [experiences, expFilter, normalizedQuery]);

  if (!repositoryPath.trim()) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="请先选择一个仓库" />;
  }

  return (
    <div className="harness-evo-panel">
      <div className="harness-evo-panel__header">
        <div className="harness-evo-panel__toggles">
          <Tooltip title="会话完成或空闲 15 秒后，后台只读提取可复用经验/技能/规则候选（需审阅后生效）">
            <span className="harness-evo-panel__toggle-item">
              <Switch
                size="small"
                checked={effectiveSettings.autoDistillEnabled}
                onChange={(v) => void handleToggleRepoSetting("autoDistillEnabled", v)}
              />
              <span>自动静默沉淀</span>
            </span>
          </Tooltip>
          <Tooltip title="新会话执行时，按任务与路径动态注入 Top-3 已批准经验（非 Claude 引擎同时注入技能目录）">
            <span className="harness-evo-panel__toggle-item">
              <Switch
                size="small"
                checked={effectiveSettings.autoInjectEnabled}
                onChange={(v) => void handleToggleRepoSetting("autoInjectEnabled", v)}
              />
              <span>会话自动注入</span>
            </span>
          </Tooltip>
        </div>

        <div className="harness-evo-panel__actions">
          {activeSession ? (
            <Button
              size="small"
              type="primary"
              icon={<ThunderboltOutlined />}
              loading={manualRunning || isRepoRunning}
              onClick={() => void handleManualDistill()}
            >
              立即沉淀本会话
            </Button>
          ) : null}
          <Button
            size="small"
            icon={<ReloadOutlined />}
            loading={loading}
            onClick={() => void refresh()}
          >
            刷新
          </Button>
        </div>
      </div>

      {sessionBadge && sessionBadge.status !== "skipped" ? (
        <Alert
          type={
            sessionBadge.status === "failed"
              ? "error"
              : sessionBadge.status === "running"
                ? "info"
                : "success"
          }
          showIcon
          message={sessionBadge.message || "沉淀状态已更新"}
        />
      ) : null}

      {health ? (
        <>
          <div className="harness-evo-panel__metrics">
            <span className="harness-evo-panel__metric-chip">
              待审阅 <Badge count={health.totalPendingReviewCount} showZero color="#faad14" />
            </span>
            <span className="harness-evo-panel__metric-chip">
              已生效经验 <strong>{health.experienceApprovedCount + health.experienceVerifiedCount}</strong>
              <Typography.Text type="secondary">（验证 {health.experienceVerifiedCount}）</Typography.Text>
            </span>
            <span className="harness-evo-panel__metric-chip">
              仓库技能 <strong>{health.skillInstalledCount}</strong>
            </span>
            <span className="harness-evo-panel__metric-chip">
              归因命中 <Typography.Text type="success">+{health.totalHelpfulHits}</Typography.Text>
              {" / "}
              <Typography.Text type="danger">-{health.totalHarmfulHits}</Typography.Text>
            </span>
            <Tooltip title={`硬验证结算 ${health.hardVerifiedAttributionCount} 次 / 软结算 ${health.softAttributionCount} 次`}>
              <span className="harness-evo-panel__metric-chip">
                硬验证覆盖 <strong>{Math.round((health.hardVerifiedAttributionRatio || 0) * 100)}%</strong>
              </span>
            </Tooltip>
          </div>

          {health.staticRuleBudgets.some((b) => b.exists) ? (
            <div className="harness-evo-panel__budget-row">
              <Typography.Text type="secondary">静态规则预算：</Typography.Text>
              {health.staticRuleBudgets
                .filter((b) => b.exists)
                .map((b) => (
                  <Tag key={b.relativePath} color={b.overBudget ? "warning" : "default"}>
                    {b.relativePath} · {b.lineCount} 行 / ~{b.estimatedTokens} tok
                  </Tag>
                ))}
            </div>
          ) : null}
        </>
      ) : null}

      <Spin spinning={loading && !health}>
        <Tabs
          size="small"
          items={[
            {
              key: "experiences",
              label: `经验记忆 (${health?.experienceCandidateCount ?? 0} 待审)`,
              children: (
                <div>
                  <div className="harness-evo-panel__filter-bar">
                    <Segmented
                      size="small"
                      value={expFilter}
                      onChange={(val) => setExpFilter(String(val))}
                      options={[
                        { label: `待审阅 (${health?.experienceCandidateCount ?? 0})`, value: "candidate" },
                        {
                          label: `已生效 (${(health?.experienceApprovedCount ?? 0) + (health?.experienceVerifiedCount ?? 0)})`,
                          value: "active",
                        },
                        { label: `已归档 (${health?.experienceArchivedCount ?? 0})`, value: "archived" },
                        { label: "全部", value: "all" },
                      ]}
                    />
                  </div>

                  {filteredExperiences.length === 0 ? (
                    <Empty
                      image={Empty.PRESENTED_IMAGE_SIMPLE}
                      description="暂无符合条件的经验记忆"
                    />
                  ) : (
                    <div className="harness-evo-panel__list">
                      {filteredExperiences.map((exp) => {
                        const kindMeta = KIND_META[exp.kind] ?? KIND_META.strategy;
                        const trustMeta = TRUST_META[exp.trust] ?? TRUST_META.candidate;
                        const isEditing = editingExpId === exp.id;
                        return (
                          <div key={exp.id} className="harness-evo-panel__card">
                            <div className="harness-evo-panel__card-head">
                              <div className="harness-evo-panel__card-title">
                                <Tag color={kindMeta.color}>{kindMeta.label}</Tag>
                                <Tag color={trustMeta.color}>{trustMeta.label}</Tag>
                                {isEditing ? (
                                  <Input
                                    size="small"
                                    value={editTitle}
                                    onChange={(e) => setEditTitle(e.target.value)}
                                    style={{ width: 320 }}
                                  />
                                ) : (
                                  <span>{exp.title}</span>
                                )}
                              </div>
                              <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                                rev {exp.revision} · {formatTime(exp.updatedAt)}
                              </Typography.Text>
                            </div>

                            {isEditing ? (
                              <Input.TextArea
                                autoSize={{ minRows: 2, maxRows: 6 }}
                                value={editContent}
                                onChange={(e) => setEditContent(e.target.value)}
                              />
                            ) : (
                              <div className="harness-evo-panel__card-body">{exp.content}</div>
                            )}

                            <div className="harness-evo-panel__card-meta">
                              {exp.relatedPaths.length > 0 ? (
                                <span>路径：{exp.relatedPaths.slice(0, 3).join(", ")}</span>
                              ) : null}
                              <span>
                                命中 {exp.hitCount} · 有效 {exp.helpfulCount} · 失败 {exp.harmfulCount}
                              </span>
                              {exp.sourceEngine ? <span>引擎：{exp.sourceEngine}</span> : null}
                            </div>

                            <div className="harness-evo-panel__card-actions">
                              {isEditing ? (
                                <>
                                  <Button
                                    size="small"
                                    type="primary"
                                    loading={busyId === exp.id}
                                    onClick={() => void handleSaveExperienceEdit(exp)}
                                  >
                                    保存
                                  </Button>
                                  <Button size="small" onClick={() => setEditingExpId(null)}>
                                    取消
                                  </Button>
                                </>
                              ) : (
                                <>
                                  {exp.trust === "candidate" || exp.trust === "archived" ? (
                                    <Button
                                      size="small"
                                      type="primary"
                                      icon={<CheckOutlined />}
                                      loading={busyId === exp.id}
                                      onClick={() => void handleApproveExperience(exp)}
                                    >
                                      {exp.trust === "archived" ? "恢复生效" : "批准生效"}
                                    </Button>
                                  ) : null}
                                  <Button
                                    size="small"
                                    icon={<EditOutlined />}
                                    onClick={() => {
                                      setEditingExpId(exp.id);
                                      setEditTitle(exp.title);
                                      setEditContent(exp.content);
                                    }}
                                  >
                                    编辑
                                  </Button>
                                  {exp.trust === "approved" || exp.trust === "verified" ? (
                                    <Button
                                      size="small"
                                      icon={<RiseOutlined />}
                                      loading={busyId === exp.id}
                                      onClick={() => void handlePromoteExperience(exp)}
                                    >
                                      晋升为静态规则
                                    </Button>
                                  ) : null}
                                  {exp.trust !== "archived" ? (
                                    <Button
                                      size="small"
                                      danger
                                      icon={<CloseOutlined />}
                                      loading={busyId === exp.id}
                                      onClick={() => void handleArchiveExperience(exp)}
                                    >
                                      忽略
                                    </Button>
                                  ) : null}
                                </>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ),
            },
            {
              key: "skills",
              label: `技能草稿 (${health?.skillDraftPendingCount ?? 0} 待审)`,
              children:
                skillDrafts.length === 0 ? (
                  <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description="暂无技能草稿。重复成功的复杂流程会自动蒸馏为 SKILL.md 草稿。"
                  />
                ) : (
                  <div className="harness-evo-panel__list">
                    {skillDrafts.map((draft) => {
                      const preview = skillPreviews[draft.id];
                      return (
                        <div key={draft.id} className="harness-evo-panel__card">
                          <div className="harness-evo-panel__card-head">
                            <div className="harness-evo-panel__card-title">
                              <Tag color={draft.status === "pending" ? "gold" : draft.status === "installed" ? "green" : "default"}>
                                {draft.status === "pending"
                                  ? "待审阅"
                                  : draft.status === "installed"
                                    ? "已安装"
                                    : draft.status === "rolled_back"
                                      ? "已回滚"
                                      : "已忽略"}
                              </Tag>
                              <Tag color="blue">{draft.action}</Tag>
                              <span>{draft.skillId}</span>
                            </div>
                            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                              {draft.targetRelPath}
                            </Typography.Text>
                          </div>

                          <div className="harness-evo-panel__card-body">{draft.description}</div>
                          {draft.rationale ? (
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              理由：{draft.rationale}
                            </Typography.Text>
                          ) : null}

                          {preview ? (
                            <div className="harness-evo-panel__preview-box">
                              {preview.installedContent ? (
                                <div>
                                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                                    当前已安装版本
                                  </Typography.Text>
                                  <pre className="harness-evo-panel__code-pre">
                                    {preview.installedContent}
                                  </pre>
                                </div>
                              ) : null}
                              <div>
                                <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                                  草稿内容（~{preview.estimatedTokens} tokens）
                                </Typography.Text>
                                <pre className="harness-evo-panel__code-pre">
                                  {preview.draftContent}
                                </pre>
                              </div>
                            </div>
                          ) : null}

                          <div className="harness-evo-panel__card-actions">
                            <Button
                              size="small"
                              icon={<ExperimentOutlined />}
                              loading={busyId === draft.id}
                              onClick={() => void handlePreviewSkill(draft)}
                            >
                              {preview ? "刷新预览" : "预览内容"}
                            </Button>
                            {draft.status === "pending" ? (
                              <>
                                <Button
                                  size="small"
                                  type="primary"
                                  icon={<CheckOutlined />}
                                  loading={busyId === draft.id}
                                  onClick={() => void handleInstallSkill(draft)}
                                >
                                  批准安装到仓库
                                </Button>
                                <Button
                                  size="small"
                                  danger
                                  icon={<CloseOutlined />}
                                  loading={busyId === draft.id}
                                  onClick={() => void handleRejectSkill(draft)}
                                >
                                  忽略
                                </Button>
                              </>
                            ) : null}
                            {draft.status === "installed" ? (
                              <Button
                                size="small"
                                icon={<RollbackOutlined />}
                                loading={busyId === draft.id}
                                onClick={() => void handleRollbackSkill(draft)}
                              >
                                回滚安装
                              </Button>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ),
            },
            {
              key: "rules",
              label: `仓库规则补丁 (${health?.ruleProposalPendingCount ?? 0} 待审)`,
              children:
                ruleProposals.length === 0 ? (
                  <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description="暂无静态规则补丁提案（可在「经验记忆」中将高频经验晋升为静态规则）"
                  />
                ) : (
                  <div className="harness-evo-panel__list">
                    {ruleProposals.map((prop) => {
                      const preview = rulePreviews[prop.id];
                      return (
                        <div key={prop.id} className="harness-evo-panel__card">
                          <div className="harness-evo-panel__card-head">
                            <div className="harness-evo-panel__card-title">
                              <Tag color={prop.status === "pending" ? "gold" : prop.status === "applied" ? "green" : "default"}>
                                {prop.status === "pending"
                                  ? "待审阅"
                                  : prop.status === "applied"
                                    ? "已落盘"
                                    : prop.status === "rolled_back"
                                      ? "已回滚"
                                      : "已忽略"}
                              </Tag>
                              <span>{prop.targetRelPath}</span>
                              <Tag>
                                {prop.estimatedTokenDelta >= 0
                                  ? `+${prop.estimatedTokenDelta}`
                                  : prop.estimatedTokenDelta}{" "}
                                tok
                              </Tag>
                            </div>
                            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                              {prop.operation} · {formatTime(prop.updatedAt)}
                            </Typography.Text>
                          </div>

                          {prop.rationale ? (
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              理由：{prop.rationale}
                            </Typography.Text>
                          ) : null}

                          <pre className="harness-evo-panel__code-pre">{prop.proposedContent}</pre>

                          {preview?.hasConflict ? (
                            <Alert
                              type="warning"
                              showIcon
                              message="目标文件在提案生成后已被外部修改，请核对下方合并后预览再决定是否应用。"
                            />
                          ) : null}
                          {preview?.budgetWarning ? (
                            <Alert type="warning" showIcon message={preview.budgetWarning} />
                          ) : null}

                          {preview ? (
                            <div className="harness-evo-panel__preview-box">
                              <div>
                                <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                                  当前文件（{preview.currentLineCount} 行）
                                </Typography.Text>
                                <pre className="harness-evo-panel__code-pre">
                                  {preview.currentContent ?? "（文件尚未创建）"}
                                </pre>
                              </div>
                              <div>
                                <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                                  应用后预览（{preview.proposedLineCount} 行）
                                </Typography.Text>
                                <pre className="harness-evo-panel__code-pre">
                                  {preview.proposedFileContent}
                                </pre>
                              </div>
                            </div>
                          ) : null}

                          <div className="harness-evo-panel__card-actions">
                            <Button
                              size="small"
                              icon={<ExperimentOutlined />}
                              loading={busyId === prop.id}
                              onClick={() => void handlePreviewRule(prop)}
                            >
                              {preview ? "刷新合并预览" : "预览合并结果"}
                            </Button>
                            {prop.status === "pending" ? (
                              <>
                                <Button
                                  size="small"
                                  type="primary"
                                  icon={<CheckOutlined />}
                                  loading={busyId === prop.id}
                                  onClick={() => void handleApplyRule(prop, Boolean(preview?.hasConflict))}
                                >
                                  {preview?.hasConflict ? "确认无误并应用" : "批准落盘"}
                                </Button>
                                <Button
                                  size="small"
                                  danger
                                  icon={<CloseOutlined />}
                                  loading={busyId === prop.id}
                                  onClick={() => void handleRejectRule(prop)}
                                >
                                  忽略
                                </Button>
                              </>
                            ) : null}
                            {prop.status === "applied" ? (
                              <Button
                                size="small"
                                icon={<RollbackOutlined />}
                                loading={busyId === prop.id}
                                onClick={() => void handleRollbackRule(prop)}
                              >
                                一键回滚
                              </Button>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ),
            },
            {
              key: "verification",
              label: (
                <span>
                  <SafetyCertificateOutlined /> 硬验证门闸
                </span>
              ),
              children: (
                <HarnessVerificationGateTab
                  repositoryPath={repositoryPath}
                  activeSessionId={activeSession?.id ?? null}
                  onGateCompleted={() => void refresh()}
                />
              ),
            },
            {
              key: "compiler",
              label: (
                <span>
                  <SyncOutlined /> 跨引擎同步与技能遥测
                </span>
              ),
              children: (
                <HarnessCompilerAndSkillsTab
                  repositoryPath={repositoryPath}
                  onChanged={() => void refresh()}
                />
              ),
            },
            {
              key: "eval",
              label: (
                <span>
                  <ExperimentOutlined /> 留出集回归门禁
                </span>
              ),
              children: (
                <HarnessEvalGateTab
                  repositoryPath={repositoryPath}
                  activeSession={activeSession}
                  onChanged={() => void refresh()}
                />
              ),
            },
            {
              key: "arena",
              label: (
                <span>
                  <RocketOutlined /> 多引擎 Arena
                </span>
              ),
              children: (
                <HarnessArenaTab
                  repositoryPath={repositoryPath}
                  onChanged={() => void refresh()}
                />
              ),
            },
            {
              key: "audit",
              label: (
                <span>
                  <HistoryOutlined /> 蒸馏与审计
                </span>
              ),
              children: (
                <div className="harness-evo-panel__list">
                  {runs.length > 0 ? (
                    <div className="harness-evo-panel__card">
                      <Typography.Text strong style={{ fontSize: 12 }}>
                        最近蒸馏运行（{runs.length}）
                      </Typography.Text>
                      {runs.slice(0, 12).map((run) => (
                        <div key={run.id} className="harness-evo-panel__card-meta">
                          <Tag color={run.status === "completed" ? "green" : run.status === "failed" ? "red" : "default"}>
                            {run.status}
                          </Tag>
                          <span>{run.triggerKind === "manual" ? "手动" : "自动"}</span>
                          <span>{run.engine || "-"}</span>
                          <span>
                            +{run.experiencesCreated} 经验 / +{run.skillsCreated} 技能 / +{run.rulesCreated} 规则
                          </span>
                          <span>{run.durationMs}ms</span>
                          <span>{formatTime(run.createdAt)}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}

                  {audits.length === 0 ? (
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无审计日志" />
                  ) : (
                    <div className="harness-evo-panel__card">
                      <Typography.Text strong style={{ fontSize: 12 }}>
                        审计轨迹
                      </Typography.Text>
                      {audits.slice(0, 25).map((entry) => (
                        <div key={entry.id} className="harness-evo-panel__card-meta">
                          <Typography.Text type="secondary">{formatTime(entry.createdAt)}</Typography.Text>
                          <Tag>{entry.eventType}</Tag>
                          <span>{entry.summary}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ),
            },
          ]}
        />
      </Spin>
    </div>
  );
}
