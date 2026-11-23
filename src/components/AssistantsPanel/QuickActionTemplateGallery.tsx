import {
  BranchesOutlined,
  CheckCircleOutlined,
  CodeOutlined,
  EditOutlined,
  LinkOutlined,
  PlusOutlined,
  RocketOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import { Button, Tag } from "antd";
import { useMemo, useState } from "react";
import type { AssistantEntryKind } from "../../types/assistant";
import {
  QUICK_ACTION_PRESETS,
  type QuickActionEntryKindFilter,
  type QuickActionPreset,
} from "./quickActionPresets";

export interface QuickActionTemplateGalleryProps {
  variant: "empty" | "drawer";
  existingNames: ReadonlySet<string>;
  installingKey: string | null;
  importingStarter: boolean;
  onQuickInstall: (preset: QuickActionPreset) => void;
  onCustomizePreset: (preset: QuickActionPreset) => void;
  onImportStarterPack: () => void;
  onCreateBlank?: () => void;
}

function renderPresetKindIcon(kind: AssistantEntryKind) {
  switch (kind) {
    case "dispatch_direct":
      return <ThunderboltOutlined />;
    case "run_workflow":
      return <BranchesOutlined />;
    case "run_script":
      return <CodeOutlined />;
    case "open_link":
      return <LinkOutlined />;
  }
}

function presetBadgeColor(kind: AssistantEntryKind): string {
  switch (kind) {
    case "dispatch_direct":
      return "blue";
    case "run_workflow":
      return "cyan";
    case "run_script":
      return "orange";
    case "open_link":
      return "magenta";
  }
}

function presetPreviewText(preset: QuickActionPreset): string {
  if (preset.entryKind === "run_script" && preset.entryScript) {
    return `$ ${preset.entryScript.split("\n")[0] ?? preset.entryScript}`;
  }
  if (preset.entryKind === "open_link") {
    return "支持自定义项目文档、看板、监控或 PR 地址";
  }
  if (preset.systemPrompt) {
    return preset.systemPrompt.replace(/\s+/g, " ").trim();
  }
  return preset.description;
}

const KIND_FILTERS: { value: QuickActionEntryKindFilter; label: string }[] = [
  { value: "all", label: "全部场景" },
  { value: "dispatch_direct", label: "立即执行" },
  { value: "run_workflow", label: "后台派发" },
  { value: "run_script", label: "执行脚本" },
  { value: "open_link", label: "打开链接" },
];

export function QuickActionTemplateGallery({
  variant,
  existingNames,
  installingKey,
  importingStarter,
  onQuickInstall,
  onCustomizePreset,
  onImportStarterPack,
  onCreateBlank,
}: QuickActionTemplateGalleryProps) {
  const [kindFilter, setKindFilter] = useState<QuickActionEntryKindFilter>("all");

  const starterPresets = useMemo(
    () => QUICK_ACTION_PRESETS.filter((preset) => preset.starter && !preset.needsCustomization),
    [],
  );
  const remainingStarterCount = useMemo(
    () => starterPresets.filter((preset) => !existingNames.has(preset.name)).length,
    [starterPresets, existingNames],
  );

  const visiblePresets = useMemo(
    () =>
      kindFilter === "all"
        ? QUICK_ACTION_PRESETS
        : QUICK_ACTION_PRESETS.filter((preset) => preset.entryKind === kindFilter),
    [kindFilter],
  );

  const busy = importingStarter || installingKey !== null;

  return (
    <div
      className={`quick-action-gallery quick-action-gallery--${variant}`}
      aria-label="推荐快捷操作模板"
    >
      <div className="quick-action-gallery__hero">
        <div className="quick-action-gallery__hero-copy">
          <div className="quick-action-gallery__hero-title">
            <RocketOutlined className="quick-action-gallery__hero-icon" />
            <span>
              {variant === "empty"
                ? "从高频研发场景一键开启快捷操作"
                : "挑选常用研发模板，一键添加到工作台"}
            </span>
          </div>
          <p className="quick-action-gallery__hero-desc">
            支持 AI 指令、后台工作流、仓库脚本与常用网页四种形态，添加后会自动同步到会话快捷栏与 HUD 浮窗。
          </p>
        </div>
        <div className="quick-action-gallery__hero-actions">
          <Button
            type="primary"
            size="small"
            icon={<RocketOutlined />}
            loading={importingStarter}
            disabled={busy || remainingStarterCount === 0}
            onClick={onImportStarterPack}
          >
            {remainingStarterCount > 0
              ? `一键导入常用套件（${remainingStarterCount} 个）`
              : "常用套件已全部导入"}
          </Button>
          {variant === "empty" && onCreateBlank ? (
            <Button
              size="small"
              icon={<PlusOutlined />}
              disabled={busy}
              onClick={onCreateBlank}
            >
              从空白创建
            </Button>
          ) : null}
        </div>
      </div>

      <div className="quick-action-gallery__filters" role="tablist" aria-label="模板类型筛选">
        {KIND_FILTERS.map((item) => (
          <button
            key={item.value}
            type="button"
            role="tab"
            aria-selected={kindFilter === item.value}
            className={`quick-action-gallery__filter-chip${
              kindFilter === item.value ? " quick-action-gallery__filter-chip--active" : ""
            }`}
            onClick={() => setKindFilter(item.value)}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="quick-action-gallery__grid">
        {visiblePresets.map((preset) => {
          const alreadyAdded = existingNames.has(preset.name);
          const isInstalling = installingKey === preset.key;
          return (
            <article key={preset.key} className="quick-action-gallery__card">
              <div className="quick-action-gallery__card-head">
                <span
                  className="quick-action-gallery__card-icon"
                  style={{
                    background: `${preset.avatarColor}18`,
                    color: preset.avatarColor,
                  }}
                  aria-hidden
                >
                  {renderPresetKindIcon(preset.entryKind)}
                </span>
                <div className="quick-action-gallery__card-title-wrap">
                  <div className="quick-action-gallery__card-title-row">
                    <h4>{preset.name}</h4>
                    <Tag color={presetBadgeColor(preset.entryKind)}>{preset.badge}</Tag>
                  </div>
                  <p className="quick-action-gallery__card-desc">{preset.description}</p>
                </div>
              </div>

              <div
                className={`quick-action-gallery__card-preview${
                  preset.entryKind === "run_script" ? " quick-action-gallery__card-preview--code" : ""
                }`}
                title={presetPreviewText(preset)}
              >
                {presetPreviewText(preset)}
              </div>

              <div className="quick-action-gallery__card-foot">
                {alreadyAdded ? (
                  <span className="quick-action-gallery__added-badge">
                    <CheckCircleOutlined /> 已添加
                  </span>
                ) : (
                  <span className="quick-action-gallery__starter-hint">
                    {preset.needsCustomization ? "需填写链接地址" : preset.starter ? "推荐入门" : "可选模板"}
                  </span>
                )}
                <div className="quick-action-gallery__card-actions">
                  <Button
                    size="small"
                    type="text"
                    icon={<EditOutlined />}
                    disabled={busy}
                    onClick={() => onCustomizePreset(preset)}
                  >
                    {alreadyAdded ? "再建一份" : "自定义"}
                  </Button>
                  {!alreadyAdded ? (
                    <Button
                      size="small"
                      type="primary"
                      ghost
                      icon={<PlusOutlined />}
                      loading={isInstalling}
                      disabled={busy && !isInstalling}
                      onClick={() =>
                        preset.needsCustomization
                          ? onCustomizePreset(preset)
                          : onQuickInstall(preset)
                      }
                    >
                      {preset.needsCustomization ? "配置并添加" : "一键添加"}
                    </Button>
                  ) : null}
                </div>
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}
