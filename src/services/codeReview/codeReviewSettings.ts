import { getAppSettingJson, setAppSettingJson } from "../appSettingsStore";
import { normalizeRepositoryPathKey } from "../../utils/repositoryMainSessionBinding";

export const WISE_CODE_REVIEW_SETTINGS_KEY = "wise.codeReview.v1";

export const WISE_CODE_REVIEW_SETTINGS_CHANGED = "wise:code-review-settings-changed";

/** 推送前审查策略（对标 Cursor 本地 pre-push review）。 */
export type CodeReviewPrePushMode = "off" | "warn" | "block";

/** 代码变化导致审查结果过期后，编辑器标注的处理方式。 */
export type CodeReviewStaleFindingsPolicy = "dim" | "clear";

export type CodeReviewSettingsV1 = {
  version: 1;
  provider: "open-code-review" | "agent";
  /** 推送前自动跑审查：关闭 / 有高危时确认 / 有高危时阻断 */
  prePushMode: CodeReviewPrePushMode;
  /** 默认审查范围 */
  defaultScope: "uncommitted" | "branch";
  /** 与上次审查 diff 完全相同则复用结果（对标 Cursor patch sync） */
  reuseIdenticalDiff: boolean;
  /** 本地提交成功后自动打开并审查「相对主干」 */
  autoReviewAfterCommit: boolean;
  /** 审查结果过期后：淡化标注 / 直接清除标注 */
  staleFindingsPolicy: CodeReviewStaleFindingsPolicy;
};

export const DEFAULT_CODE_REVIEW_SETTINGS: CodeReviewSettingsV1 = {
  version: 1,
  provider: "open-code-review",
  prePushMode: "off",
  defaultScope: "uncommitted",
  reuseIdenticalDiff: true,
  autoReviewAfterCommit: false,
  staleFindingsPolicy: "dim",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeCodeReviewSettings(raw: unknown): CodeReviewSettingsV1 {
  if (!isRecord(raw)) return { ...DEFAULT_CODE_REVIEW_SETTINGS };
  const prePushMode =
    raw.prePushMode === "warn" || raw.prePushMode === "block" || raw.prePushMode === "off"
      ? raw.prePushMode
      : DEFAULT_CODE_REVIEW_SETTINGS.prePushMode;
  const defaultScope =
    raw.defaultScope === "branch" || raw.defaultScope === "uncommitted"
      ? raw.defaultScope
      : DEFAULT_CODE_REVIEW_SETTINGS.defaultScope;
  const reuseIdenticalDiff =
    typeof raw.reuseIdenticalDiff === "boolean"
      ? raw.reuseIdenticalDiff
      : DEFAULT_CODE_REVIEW_SETTINGS.reuseIdenticalDiff;
  const autoReviewAfterCommit =
    typeof raw.autoReviewAfterCommit === "boolean"
      ? raw.autoReviewAfterCommit
      : DEFAULT_CODE_REVIEW_SETTINGS.autoReviewAfterCommit;
  const staleFindingsPolicy =
    raw.staleFindingsPolicy === "clear" || raw.staleFindingsPolicy === "dim"
      ? raw.staleFindingsPolicy
      : DEFAULT_CODE_REVIEW_SETTINGS.staleFindingsPolicy;
  return {
    version: 1,
    provider: raw.provider === "agent" ? "agent" : DEFAULT_CODE_REVIEW_SETTINGS.provider,
    prePushMode,
    defaultScope,
    reuseIdenticalDiff,
    autoReviewAfterCommit,
    staleFindingsPolicy,
  };
}

export interface CodeReviewSettingsChangeDetail {
  repositoryPath: string;
  settings: CodeReviewSettingsV1;
}

/** 旧全局值保留在原 key 中；仓库策略不继承全局值，避免一个仓库的开关作用到其他仓库。 */
export function codeReviewSettingsKey(repositoryPath?: string | null): string | null {
  const path = normalizeRepositoryPathKey(repositoryPath ?? "");
  return path ? `${WISE_CODE_REVIEW_SETTINGS_KEY}.repository:${encodeURIComponent(path)}` : null;
}

export async function loadCodeReviewSettings(repositoryPath?: string | null): Promise<CodeReviewSettingsV1> {
  const key = codeReviewSettingsKey(repositoryPath);
  if (!key) return { ...DEFAULT_CODE_REVIEW_SETTINGS };
  const raw = await getAppSettingJson<unknown>(key);
  return normalizeCodeReviewSettings(raw);
}

export async function saveCodeReviewSettings(
  patch: Partial<Omit<CodeReviewSettingsV1, "version">>,
  repositoryPath?: string | null,
): Promise<CodeReviewSettingsV1> {
  const path = normalizeRepositoryPathKey(repositoryPath ?? "");
  const key = codeReviewSettingsKey(path);
  if (!key) throw new Error("请先选择要配置代码审查的仓库");
  const current = await loadCodeReviewSettings(path);
  const next = normalizeCodeReviewSettings({ ...current, ...patch, version: 1 });
  await setAppSettingJson(key, next);
  window.dispatchEvent(
    new CustomEvent<CodeReviewSettingsChangeDetail>(WISE_CODE_REVIEW_SETTINGS_CHANGED, { detail: { repositoryPath: path, settings: next } }),
  );
  return next;
}

/** 抽屉里的一行摘要，便于用户判断是否需要去配置中心调整。 */
export function describeCodeReviewSettingsSummary(settings: CodeReviewSettingsV1): string {
  const prePush =
    settings.prePushMode === "block"
      ? "推送前阻断"
      : settings.prePushMode === "warn"
        ? "推送前确认"
        : "推送前不审查";
  const parts = [prePush];
  if (settings.reuseIdenticalDiff) parts.push("复用相同 diff");
  if (settings.autoReviewAfterCommit) parts.push("提交后自动审查");
  if (settings.staleFindingsPolicy === "clear") parts.push("过期即清除标注");
  return parts.join(" · ");
}

export function isBlockingCodeReviewRecommendation(
  recommendation: string,
  findings: ReadonlyArray<{ severity: string; confidence: string }>,
): boolean {
  if (recommendation === "REQUEST_CHANGES") {
    return findings.some(
      (f) =>
        (f.severity === "CRITICAL" || f.severity === "HIGH") &&
        (f.confidence === "HIGH" || f.confidence === "MEDIUM"),
    );
  }
  return findings.some(
    (f) => f.severity === "CRITICAL" && f.confidence === "HIGH",
  );
}
