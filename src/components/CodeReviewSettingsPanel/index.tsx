import { Alert, Empty, Segmented, Spin, Switch, Typography, message } from "antd";
import { useCallback, useEffect, useState } from "react";
import {
  loadCodeReviewSettings,
  saveCodeReviewSettings,
  type CodeReviewPrePushMode,
  type CodeReviewSettingsV1,
  type CodeReviewStaleFindingsPolicy,
} from "../../services/codeReview";
import {
  WISE_CODE_REVIEW_SETTINGS_CHANGED,
  type CodeReviewSettingsChangeDetail,
} from "../../services/codeReview/codeReviewSettings";
import { normalizeRepositoryPathKey } from "../../utils/repositoryMainSessionBinding";
import { OpenCodeReviewSetup } from "./OpenCodeReviewSetup";
import "./index.css";

const { Text } = Typography;

/**
 * 工作台配置 / 代码评审 面板。每个仓库独立保存与消费设置。
 */
export function CodeReviewSettingsPanel({ repositoryPath }: { repositoryPath?: string | null }) {
  const path = normalizeRepositoryPathKey(repositoryPath ?? "");
  if (!path) {
    return (
      <Empty
        description="请选择仓库后配置代码评审，设置仅对所选仓库生效"
        image={Empty.PRESENTED_IMAGE_SIMPLE}
      />
    );
  }
  return <RepositoryCodeReviewSettingsPanel key={path} repositoryPath={path} />;
}

function RepositoryCodeReviewSettingsPanel({ repositoryPath }: { repositoryPath: string }) {
  const [settings, setSettings] = useState<CodeReviewSettingsV1 | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<CodeReviewSettingsChangeDetail>).detail;
      if (detail?.repositoryPath === repositoryPath) setSettings(detail.settings);
    };
    window.addEventListener(WISE_CODE_REVIEW_SETTINGS_CHANGED, changed);
    return () => window.removeEventListener(WISE_CODE_REVIEW_SETTINGS_CHANGED, changed);
  }, [repositoryPath]);

  useEffect(() => {
    let cancelled = false;
    void loadCodeReviewSettings(repositoryPath)
      .then((loaded) => {
        if (!cancelled) setSettings(loaded);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [repositoryPath]);

  const patchSettings = useCallback(
    async (patch: Partial<Omit<CodeReviewSettingsV1, "version">>, successText: string) => {
      setSaving(true);
      setSettings((prev) => (prev ? { ...prev, ...patch } : prev));
      try {
        const next = await saveCodeReviewSettings(patch, repositoryPath);
        setSettings(next);
        message.success(successText);
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        try {
          setSettings(await loadCodeReviewSettings(repositoryPath));
        } catch {
          /* 回滚失败时保留当前显示 */
        }
      } finally {
        setSaving(false);
      }
    },
    [repositoryPath],
  );

  if (!settings) {
    return (
      <div className="code-review-settings-panel code-review-settings-panel--loading">
        {error ? (
          <Alert type="error" showIcon message="读取代码评审设置失败" description={error} />
        ) : (
          <Spin />
        )}
      </div>
    );
  }

  return (
    <div className="code-review-settings-panel">
      <Text type="secondary" className="code-review-settings-panel__scope">
        当前仓库：<Text code>{repositoryPath}</Text>
      </Text>
      {error ? (
        <Alert
          type="error"
          showIcon
          message="保存设置失败"
          description={error}
          closable
          onClose={() => setError(null)}
        />
      ) : null}

      <section className="code-review-settings-panel__section">
        <Text strong className="code-review-settings-panel__section-title">
          常用策略
        </Text>
        <ul className="code-review-settings-panel__toggle-list">
          <li className="code-review-settings-panel__toggle-row">
            <div className="code-review-settings-panel__toggle-meta">
              <Text className="code-review-settings-panel__toggle-label">默认评审范围</Text>
              <Text type="secondary" className="code-review-settings-panel__toggle-hint">
                从工具栏打开时的默认范围
              </Text>
            </div>
            <Segmented
              size="small"
              disabled={saving}
              value={settings.defaultScope}
              onChange={(value) =>
                void patchSettings(
                  { defaultScope: value as CodeReviewSettingsV1["defaultScope"] },
                  "已更新默认评审范围",
                )
              }
              options={[
                { label: "未提交", value: "uncommitted" },
                { label: "相对主干", value: "branch" },
              ]}
            />
          </li>

          <li className="code-review-settings-panel__toggle-row">
            <div className="code-review-settings-panel__toggle-meta">
              <Text className="code-review-settings-panel__toggle-label">推送前门闸</Text>
              <Text type="secondary" className="code-review-settings-panel__toggle-hint">
                推送前自动审查高危问题
              </Text>
            </div>
            <Segmented
              size="small"
              disabled={saving}
              value={settings.prePushMode}
              onChange={(value) =>
                void patchSettings(
                  { prePushMode: value as CodeReviewPrePushMode },
                  "已更新推送前门闸",
                )
              }
              options={[
                { label: "关闭", value: "off" },
                { label: "确认", value: "warn" },
                { label: "阻断", value: "block" },
              ]}
            />
          </li>

          <li className="code-review-settings-panel__toggle-row">
            <div className="code-review-settings-panel__toggle-meta">
              <Text className="code-review-settings-panel__toggle-label">提交后自动评审</Text>
              <Text type="secondary" className="code-review-settings-panel__toggle-hint">
                本地提交成功后自动评审相对主干变更
              </Text>
            </div>
            <Switch
              disabled={saving}
              size="small"
              checked={settings.autoReviewAfterCommit}
              onChange={(checked) =>
                void patchSettings(
                  { autoReviewAfterCommit: checked },
                  checked ? "已开启提交后自动评审" : "已关闭提交后自动评审",
                )
              }
            />
          </li>

          <li className="code-review-settings-panel__toggle-row">
            <div className="code-review-settings-panel__toggle-meta">
              <Text className="code-review-settings-panel__toggle-label">复用相同变更结果</Text>
              <Text type="secondary" className="code-review-settings-panel__toggle-hint">
                Diff 未变化时直接复用上次结论，节省时间
              </Text>
            </div>
            <Switch
              disabled={saving}
              size="small"
              checked={settings.reuseIdenticalDiff}
              onChange={(checked) =>
                void patchSettings(
                  { reuseIdenticalDiff: checked },
                  checked ? "相同变更将复用上次结果" : "每次都会重新评审",
                )
              }
            />
          </li>

          <li className="code-review-settings-panel__toggle-row">
            <div className="code-review-settings-panel__toggle-meta">
              <Text className="code-review-settings-panel__toggle-label">代码修改后旧标注</Text>
              <Text type="secondary" className="code-review-settings-panel__toggle-hint">
                文件内容变化时编辑器行级高亮的处理方式
              </Text>
            </div>
            <Segmented
              size="small"
              disabled={saving}
              value={settings.staleFindingsPolicy}
              onChange={(value) =>
                void patchSettings(
                  { staleFindingsPolicy: value as CodeReviewStaleFindingsPolicy },
                  "已更新旧标注处理方式",
                )
              }
              options={[
                { label: "淡化保留", value: "dim" },
                { label: "自动清除", value: "clear" },
              ]}
            />
          </li>
        </ul>
      </section>

      <section className="code-review-settings-panel__section">
        <div className="code-review-settings-panel__engine-head">
          <Text strong className="code-review-settings-panel__section-title">
            评审引擎
          </Text>
          <Segmented
            size="small"
            disabled={saving}
            value={settings.provider}
            onChange={(value) =>
              void patchSettings(
                { provider: value as CodeReviewSettingsV1["provider"] },
                "已更新评审引擎",
              )
            }
            options={[
              { label: "Agent（免配置）", value: "agent" },
              { label: "Open Code Review", value: "open-code-review" },
            ]}
          />
        </div>
        {settings.provider === "open-code-review" ? (
          <OpenCodeReviewSetup repositoryPath={repositoryPath} />
        ) : (
          <Text type="secondary" className="code-review-settings-panel__section-desc">
            直接使用当前会话执行引擎进行代码评审，支持自定义焦点维度与增量复审，无需额外安装 CLI。
          </Text>
        )}
      </section>
    </div>
  );
}
