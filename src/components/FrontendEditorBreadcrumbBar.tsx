import { useSyncExternalStore } from "react";
import { ArrowLeftOutlined, ArrowRightOutlined, SearchOutlined, UnorderedListOutlined } from "@ant-design/icons";
import {
  getEditorNavHistorySnapshot,
  subscribeEditorNavHistory,
} from "../stores/editorNavigationHistoryStore";
import type { FrontendDeclaration, VueSfcBlock } from "../utils/frontendCodeAnalysis";

interface FrontendEditorBreadcrumbBarProps {
  paneIndex: number;
  relativePath: string;
  enclosingBlock: VueSfcBlock | null;
  enclosingDecl: FrontendDeclaration | null;
  onNavigateBack: () => void;
  onNavigateForward: () => void;
  onOpenStructure: () => void;
  onOpenGoToFile: () => void;
}

function fileBasename(path: string | undefined): string {
  if (!path) return "";
  const norm = path.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function shortDirPath(relativePath: string): string {
  const norm = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = norm.split("/").slice(0, -1).filter(Boolean);
  if (parts.length === 0) return "";
  if (parts.length <= 3) return parts.join("/");
  return `…/${parts.slice(-3).join("/")}`;
}

function declBadgeMeta(kind: FrontendDeclaration["kind"]): { letter: string; cls: string } {
  switch (kind) {
    case "interface":
      return { letter: "I", cls: "interface" };
    case "type":
      return { letter: "T", cls: "interface" };
    case "enum":
      return { letter: "E", cls: "enum" };
    case "class":
    case "abstract-class":
      return { letter: "C", cls: "class" };
    case "component":
      return { letter: "C", cls: "interface" };
    case "hook":
      return { letter: "H", cls: "annotation" };
    case "function":
    case "method":
      return { letter: "f", cls: "method" };
    case "prop":
      return { letter: "P", cls: "record" };
    case "emit":
      return { letter: "@", cls: "annotation" };
    case "ref":
    case "computed":
      return { letter: "R", cls: "field" };
    case "style-class":
      return { letter: ".", cls: "enum" };
    default:
      return { letter: "v", cls: "field" };
  }
}

export function FrontendEditorBreadcrumbBar({
  paneIndex,
  relativePath,
  enclosingBlock,
  enclosingDecl,
  onNavigateBack,
  onNavigateForward,
  onOpenStructure,
  onOpenGoToFile,
}: FrontendEditorBreadcrumbBarProps) {
  const history = useSyncExternalStore(
    subscribeEditorNavHistory,
    () => getEditorNavHistorySnapshot(paneIndex),
    () => getEditorNavHistorySnapshot(paneIndex),
  );

  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform);
  const backTitle = history.backTarget
    ? `后退到 ${fileBasename(history.backTarget.relativePath)}:${history.backTarget.line}（${isMac ? "⌘[ / ⌘⌥←" : "Alt+←"}）`
    : `后退（${isMac ? "⌘[ / ⌘⌥←" : "Alt+←"}）`;
  const forwardTitle = history.forwardTarget
    ? `前进到 ${fileBasename(history.forwardTarget.relativePath)}:${history.forwardTarget.line}（${isMac ? "⌘] / ⌘⌥→" : "Alt+→"}）`
    : `前进（${isMac ? "⌘] / ⌘⌥→" : "Alt+→"}）`;

  const dirShort = shortDirPath(relativePath);
  const fileName = fileBasename(relativePath);
  const declBadge = enclosingDecl ? declBadgeMeta(enclosingDecl.kind) : null;

  return (
    <div className="wise-java-breadcrumb-bar" role="navigation" aria-label="前端代码导航栏">
      <div className="wise-java-breadcrumb-bar__nav">
        <button
          type="button"
          className="wise-java-breadcrumb-bar__icon-btn"
          disabled={!history.canBack}
          title={backTitle}
          aria-label="导航后退"
          onClick={onNavigateBack}
        >
          <ArrowLeftOutlined />
        </button>
        <button
          type="button"
          className="wise-java-breadcrumb-bar__icon-btn"
          disabled={!history.canForward}
          title={forwardTitle}
          aria-label="导航前进"
          onClick={onNavigateForward}
        >
          <ArrowRightOutlined />
        </button>
      </div>

      <div className="wise-java-breadcrumb-bar__trail">
        {dirShort ? (
          <>
            <span
              className="wise-java-breadcrumb-bar__seg wise-java-breadcrumb-bar__seg--muted"
              title={relativePath}
            >
              {dirShort}
            </span>
            <span className="wise-java-breadcrumb-bar__sep">›</span>
          </>
        ) : null}
        <button
          type="button"
          className="wise-java-breadcrumb-bar__crumb"
          title="点击打开文件结构大纲（⌘F12）"
          onClick={onOpenStructure}
        >
          <span>{fileName}</span>
        </button>
        {enclosingBlock ? (
          <>
            <span className="wise-java-breadcrumb-bar__sep">›</span>
            <button
              type="button"
              className="wise-java-breadcrumb-bar__crumb"
              title="点击切换 SFC 区块 / 大纲（⌘F12）"
              onClick={onOpenStructure}
            >
              <span>
                &lt;{enclosingBlock.tag}
                {enclosingBlock.isSetup ? " setup" : ""}
                &gt;
              </span>
            </button>
          </>
        ) : null}
        {enclosingDecl && declBadge ? (
          <>
            <span className="wise-java-breadcrumb-bar__sep">›</span>
            <button
              type="button"
              className="wise-java-breadcrumb-bar__crumb wise-java-breadcrumb-bar__crumb--method"
              title="点击打开文件结构大纲（⌘F12）"
              onClick={onOpenStructure}
            >
              <span className={`wise-java-sym-badge wise-java-sym-badge--${declBadge.cls}`}>
                {declBadge.letter}
              </span>
              <span>
                {enclosingDecl.containerName && !enclosingDecl.containerName.startsWith("$")
                  ? `${enclosingDecl.containerName}.${enclosingDecl.name}`
                  : enclosingDecl.name}
              </span>
            </button>
          </>
        ) : null}
      </div>

      <div className="wise-java-breadcrumb-bar__actions">
        <button
          type="button"
          className="wise-java-breadcrumb-bar__action-btn"
          title={`文件结构大纲（${isMac ? "⌘F12" : "Ctrl+F12"}）`}
          onClick={onOpenStructure}
        >
          <UnorderedListOutlined />
          <span>大纲</span>
        </button>
        <button
          type="button"
          className="wise-java-breadcrumb-bar__action-btn"
          title={`转到组件 / 模块文件（${isMac ? "⌘O" : "Ctrl+N"}）`}
          onClick={onOpenGoToFile}
        >
          <SearchOutlined />
          <span>转到文件</span>
        </button>
      </div>
    </div>
  );
}
