import { useSyncExternalStore } from "react";
import { ArrowLeftOutlined, ArrowRightOutlined, SearchOutlined, UnorderedListOutlined } from "@ant-design/icons";
import {
  getEditorNavHistorySnapshot,
  subscribeEditorNavHistory,
} from "../stores/editorNavigationHistoryStore";
import type { JavaMethodDeclaration, JavaTypeDeclaration } from "../utils/javaCodeAnalysis";

interface JavaEditorBreadcrumbBarProps {
  paneIndex: number;
  relativePath: string;
  packageName: string | null;
  enclosingType: JavaTypeDeclaration | null;
  enclosingMethod: JavaMethodDeclaration | null;
  onNavigateBack: () => void;
  onNavigateForward: () => void;
  onOpenStructure: () => void;
  onOpenGoToClass: () => void;
}

function shortPackage(pkg: string | null): string {
  if (!pkg) return "";
  const parts = pkg.split(".");
  if (parts.length <= 3) return pkg;
  return `…${parts.slice(-3).join(".")}`;
}

function moduleLabelOf(relativePath: string): string {
  const norm = relativePath.replace(/\\/g, "/");
  const match = norm.match(/^(.*?)\/src\/(?:main|test)\//);
  if (!match?.[1]) return "";
  return match[1].split("/").pop() ?? "";
}

function fileBasename(path: string | undefined): string {
  if (!path) return "";
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(idx + 1) : path;
}

export function JavaEditorBreadcrumbBar({
  paneIndex,
  relativePath,
  packageName,
  enclosingType,
  enclosingMethod,
  onNavigateBack,
  onNavigateForward,
  onOpenStructure,
  onOpenGoToClass,
}: JavaEditorBreadcrumbBarProps) {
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

  const moduleName = moduleLabelOf(relativePath);
  const pkgShort = shortPackage(packageName);

  return (
    <div className="wise-java-breadcrumb-bar" role="navigation" aria-label="Java 导航栏">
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
        {moduleName ? (
          <>
            <span className="wise-java-breadcrumb-bar__seg wise-java-breadcrumb-bar__seg--muted">
              {moduleName}
            </span>
            <span className="wise-java-breadcrumb-bar__sep">›</span>
          </>
        ) : null}
        {pkgShort ? (
          <>
            <span
              className="wise-java-breadcrumb-bar__seg wise-java-breadcrumb-bar__seg--muted"
              title={packageName ?? undefined}
            >
              {pkgShort}
            </span>
            <span className="wise-java-breadcrumb-bar__sep">›</span>
          </>
        ) : null}
        {enclosingType ? (
          <button
            type="button"
            className="wise-java-breadcrumb-bar__crumb"
            title="点击打开文件结构大纲（⌘F12）"
            onClick={onOpenStructure}
          >
            <span className={`wise-java-sym-badge wise-java-sym-badge--${enclosingType.kind}`}>
              {enclosingType.kind === "interface"
                ? "I"
                : enclosingType.kind === "enum"
                  ? "E"
                  : enclosingType.kind === "record"
                    ? "R"
                    : enclosingType.kind === "annotation"
                      ? "@"
                      : "C"}
            </span>
            <span>{enclosingType.name}</span>
          </button>
        ) : null}
        {enclosingMethod ? (
          <>
            <span className="wise-java-breadcrumb-bar__sep">›</span>
            <button
              type="button"
              className="wise-java-breadcrumb-bar__crumb wise-java-breadcrumb-bar__crumb--method"
              title="点击打开文件结构大纲（⌘F12）"
              onClick={onOpenStructure}
            >
              <span className="wise-java-sym-badge wise-java-sym-badge--method">m</span>
              <span>{enclosingMethod.name}()</span>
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
          title={`转到 Java 类（${isMac ? "⌘O" : "Ctrl+N"}）`}
          onClick={onOpenGoToClass}
        >
          <SearchOutlined />
          <span>转到类</span>
        </button>
      </div>
    </div>
  );
}
