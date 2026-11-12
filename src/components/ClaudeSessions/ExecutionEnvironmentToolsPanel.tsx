import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { Button, Input, Select } from "antd";
import { Suspense, useEffect, useState } from "react";
import {
  SESSION_EXECUTION_ENGINE_LABELS,
  type SessionExecutionEngine,
} from "../../constants/sessionExecutionEngine";
import type { AuthorPane } from "../../types/viewMode";
import type { ModelProfileEngine } from "../../types/claudeModelProfile";
import { useModelProfileSwitcher } from "../../hooks/useClaudeModelProfileStore";
import { listDeepSeekModels, type DeepseekHarnessConfig } from "../../services/deepseek";
import { saveCachedDeepseekModels } from "../../services/executionEngineModelListCache";
import { CodexToolsPanel } from "./CodexToolsPanel";
import { useOpencodeDefaultSettingsSetting } from "../DefaultConfigPanel/useOpencodeDefaultSettingsSetting";
import { ClaudeModelTopbarPanelLazy } from "./ClaudeModelTopbarPanel.lazy";
import { IconExecutionEngine } from "../icons/IconExecutionEngine";
import "./ExecutionEnvironmentToolsPanel.css";

const CursorConfig = lazyWithRetry(() =>
  import("../ClaudeConfigDirPanel/CursorSdkConfigModal").then((module) => ({
    default: module.CursorSdkConfigModal,
  })),
);
const DeepseekConfig = lazyWithRetry(() =>
  import("./DeepseekHarnessSettingsModal").then((module) => ({
    default: module.DeepseekHarnessSettingsModal,
  })),
);

interface Props {
  engine: Exclude<SessionExecutionEngine, "claude">;
  surfaceActive: boolean;
  sessionId?: string;
  repositoryPath?: string;
  onOpenAuthorConfig?: (pane: AuthorPane) => void;
  onClose: () => void;
}

function ModelConfiguration({ engine, surfaceActive, onClose }: {
  engine: ModelProfileEngine;
  surfaceActive: boolean;
  onClose: () => void;
}) {
  const { store, setStore, loading } = useModelProfileSwitcher(surfaceActive);
  return (
    <ClaudeModelTopbarPanelLazy
      store={store}
      setStore={setStore}
      loading={loading}
      preferredEngine={engine}
      onApplied={onClose}
    />
  );
}

function OpencodePermissions({ surfaceActive }: { surfaceActive: boolean }) {
  const settings = useOpencodeDefaultSettingsSetting();
  const refresh = settings.refresh;
  useEffect(() => {
    if (surfaceActive) void refresh().catch(() => undefined);
  }, [surfaceActive, refresh]);
  return (
    <>
      <div className="app-execution-tools-row">
        <span>运行权限</span>
        <Select
          aria-label="OpenCode 权限预设"
          value={settings.mode}
          disabled={settings.loading || settings.saving}
          onChange={(value) => { void settings.saveMode(value).catch(() => undefined); }}
          options={[
            { label: "自动批准", value: "auto" },
            { label: "自定义", value: "custom" },
          ]}
        />
      </div>
      {settings.mode === "custom" && (
        <Input.TextArea
          aria-label="OpenCode 自定义权限"
          value={settings.permissionDraft}
          rows={5}
          disabled={settings.loading || settings.saving}
          onChange={(event) => settings.setPermissionDraft(event.target.value)}
          onBlur={() => { void settings.commit(); }}
        />
      )}
    </>
  );
}

async function refreshDeepseekModels(config: DeepseekHarnessConfig) {
  const discovered = await listDeepSeekModels();
  await saveCachedDeepseekModels(discovered.length > 0 ? discovered : config.models.map((item) => ({
    id: JSON.stringify(["deepseek-official", item.id]),
    displayName: item.name?.trim() || item.id,
    description: item.description,
  })));
}

/** 仅展示当前环境已支持的配置入口；专属 API 由各自子面板加载。 */
export function ExecutionEnvironmentToolsPanel({ engine, sessionId, repositoryPath, surfaceActive, onOpenAuthorConfig, onClose }: Props) {
  const [modelsOpen, setModelsOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const isCodex = engine === "codex" || engine === "codex-rpc";
  const modelEngine = isCodex ? "codex" : engine === "opencode" ? "opencode" : null;
  const title = SESSION_EXECUTION_ENGINE_LABELS[engine].title;
  if (isCodex) return <CodexToolsPanel engine={engine} sessionId={sessionId} repositoryPath={repositoryPath} surfaceActive={surfaceActive} onOpenAuthorConfig={onOpenAuthorConfig} onClose={onClose} />;
  return (
    <div className="app-execution-tools-panel">
      <div className="app-execution-tools-header">
        <IconExecutionEngine engine={engine} />
        <strong>{title} 配置</strong>
      </div>
      <div className="app-execution-tools-actions">
        {modelEngine && (
          <Button size="small" onClick={() => setModelsOpen((value) => !value)} aria-expanded={modelsOpen}>
            模型与服务商
          </Button>
        )}
        {engine === "opencode" && <OpencodePermissions surfaceActive={surfaceActive} />}
        {(engine === "cursor" || engine === "deepseek") && (
          <Button size="small" onClick={() => setConfigOpen(true)}>
            {engine === "cursor" ? "API Key 与连接" : "API Key 与模型"}
          </Button>
        )}
        {onOpenAuthorConfig && (
          <Button size="small" onClick={() => onOpenAuthorConfig("engine-registry")}>执行环境管理</Button>
        )}
      </div>
      <Suspense fallback={<div className="app-claude-code-tools-topbar-popover-loading">加载中…</div>}>
        {modelsOpen && modelEngine && (
          <ModelConfiguration engine={modelEngine} surfaceActive={surfaceActive} onClose={onClose} />
        )}
        {configOpen && engine === "cursor" && (
          <CursorConfig open onClose={() => setConfigOpen(false)} />
        )}
        {configOpen && engine === "deepseek" && (
          <DeepseekConfig open onClose={() => setConfigOpen(false)} onSaved={refreshDeepseekModels} />
        )}
      </Suspense>
    </div>
  );
}
