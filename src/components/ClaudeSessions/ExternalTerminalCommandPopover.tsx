import { Input, message } from "antd";
import { useEffect, useState } from "react";
import {
  normalizePreExecCommandText,
  splitPreExecCommandLines,
  type ExternalTerminalPreExecSource,
} from "../../services/externalTerminalPreExecCommand";
import "./index.css";

export type ExternalTerminalCommandPopoverProps = {
  /** 当前工作区路径，用于提示展示 */
  workspacePath: string;
  /** 本工作区单独配置的预执行命令（可能为空） */
  initialCommand: string;
  /** 全局默认预执行命令（未单独配置时生效） */
  globalDefaultCommand?: string;
  /** 保存本工作区预执行命令 */
  onSave: (command: string) => void;
  /** 清空本工作区单独配置（若有全局默认则回退全局默认） */
  onClear: () => void;
  /** 关闭 popover */
  onClose: () => void;
  /** 自动检测到的运行指令（用于占位提示），可为 null */
  detectedCommand?: string | null;
  /** 保存后是否自动关闭 popover，默认 true */
  closeOnSave?: boolean;
};

/**
 * 外部终端打开预执行命令配置弹窗（多行命令，每行一条候选命令，点击终端按钮时可选择执行）。
 *
 * 按工作区独立存储在 `wise.topbar.terminal-run-command:<cwd>`，
 * 优先于「默认配置 → 终端」中的全局默认预执行命令；清空后自动回退全局默认。
 */
export function ExternalTerminalCommandPopover({
  workspacePath,
  initialCommand,
  globalDefaultCommand = "",
  onSave,
  onClear,
  onClose,
  detectedCommand = null,
  closeOnSave = true,
}: ExternalTerminalCommandPopoverProps) {
  const [draft, setDraft] = useState(initialCommand);

  // 每次打开 popover 时同步一次初值（避免父组件异步水合时旧值残留）
  useEffect(() => {
    setDraft(initialCommand);
  }, [initialCommand]);

  const normalizedDraft = normalizePreExecCommandText(draft);
  const normalizedInitial = normalizePreExecCommandText(initialCommand);
  const normalizedGlobal = normalizePreExecCommandText(globalDefaultCommand);
  const hasWorkspaceOverride = normalizedInitial.length > 0;
  const hasGlobalDefault = normalizedGlobal.length > 0;
  const placeholder = detectedCommand?.trim()
    ? `每行一条命令，点击终端按钮后可选择执行\n例如：${detectedCommand.trim()}`
    : "每行一条命令，点击终端按钮后可选择执行\n例如：\nbun run dev\nbun run build";

  const handleSave = () => {
    if (!normalizedDraft) {
      if (hasWorkspaceOverride) {
        setDraft("");
        onClear();
        message.success(hasGlobalDefault ? "已清除工作区覆盖，恢复全局默认" : "已清空预执行命令");
        if (closeOnSave) onClose();
        return;
      }
      message.warning("请输入预执行命令");
      return;
    }
    onSave(normalizedDraft);
    message.success("已保存预执行命令");
    if (closeOnSave) onClose();
  };

  const handleClear = () => {
    setDraft("");
    onClear();
    message.success(hasGlobalDefault ? "已清除工作区覆盖，恢复全局默认" : "已清空预执行命令");
  };

  return (
    <div
      className="app-run-command-popover__content app-external-terminal-popover__content"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <header className="app-run-command-popover__header">
        <span className="app-run-command-popover__title">终端打开预执行命令</span>
        {hasWorkspaceOverride && hasGlobalDefault ? (
          <span className="app-external-terminal-popover__badge">已覆盖全局</span>
        ) : !hasWorkspaceOverride && hasGlobalDefault ? (
          <span className="app-external-terminal-popover__badge app-external-terminal-popover__badge--global">
            沿用全局默认
          </span>
        ) : null}
      </header>

      <section className="app-run-command-popover__section app-run-command-popover__section--form">
        <label className="app-external-terminal-popover__field">
          <span className="app-external-terminal-popover__field-head">
            <span className="app-external-terminal-popover__field-label">预执行命令</span>
            <span className="app-external-terminal-popover__shortcut-hint">
              每行一条可选命令 · ⌘/Ctrl+Enter 保存
            </span>
          </span>
          <Input.TextArea
            size="small"
            className="app-external-terminal-popover__textarea"
            autoSize={{ minRows: 2, maxRows: 6 }}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={placeholder}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                handleSave();
              }
            }}
          />
        </label>

        {hasGlobalDefault && !hasWorkspaceOverride ? (
          <div className="app-external-terminal-popover__global-banner">
            <span className="app-external-terminal-popover__global-label">当前全局默认</span>
            <pre className="app-external-terminal-popover__global-code">{normalizedGlobal}</pre>
          </div>
        ) : null}

        <div className="app-run-command-popover__detect-meta">
          工作目录：{workspacePath || "未选择仓库"}
        </div>
        <div className="app-run-command-popover__detect-meta">
          左键点击终端按钮可选择其中一条命令执行，多条时也可选择依次执行全部；留空时
          {hasGlobalDefault ? "沿用全局默认" : "仅打开终端"}。
        </div>
      </section>

      <footer className="app-run-command-popover__footer">
        <button
          type="button"
          className="app-run-command-popover__btn app-run-command-popover__btn--ghost"
          onClick={onClose}
        >
          关闭
        </button>
        <div className="app-run-command-popover__footer-actions">
          {hasWorkspaceOverride ? (
            <button
              type="button"
              className="app-run-command-popover__btn app-run-command-popover__btn--ghost"
              onClick={handleClear}
            >
              {hasGlobalDefault ? "恢复默认" : "清空"}
            </button>
          ) : null}
          <button
            type="button"
            className="app-run-command-popover__btn app-run-command-popover__btn--primary app-run-command-popover__btn--footer-main"
            onClick={handleSave}
            disabled={!normalizedDraft && !hasWorkspaceOverride}
          >
            保存
          </button>
        </div>
      </footer>
    </div>
  );
}

export type ExternalTerminalCommandPickerProps = {
  /** 当前工作区路径 */
  workspacePath: string;
  /** 当前生效的预执行命令文本（每行一条候选命令） */
  command: string;
  /** 当前命令来源，用于标识工作区覆盖或全局默认 */
  source?: ExternalTerminalPreExecSource;
  /** 选择执行某条命令；传空字符串表示仅打开终端 */
  onRun: (command: string) => void;
  /** 切换到命令配置弹窗 */
  onConfigure: () => void;
  /** 关闭选择弹窗 */
  onClose: () => void;
};

/**
 * 点击终端按钮时的预执行命令选择弹窗：列出用户配置的每个命令供选择执行，
 * 并支持多条时依次执行全部或仅打开终端。
 */
export function ExternalTerminalCommandPicker({
  workspacePath,
  command,
  source = "workspace",
  onRun,
  onConfigure,
  onClose,
}: ExternalTerminalCommandPickerProps) {
  const commands = splitPreExecCommandLines(command);
  const normalized = normalizePreExecCommandText(command);

  return (
    <div
      className="app-run-command-popover__content app-external-terminal-popover__content"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <header className="app-run-command-popover__header">
        <span className="app-run-command-popover__title">选择预执行命令</span>
        {source === "global" ? (
          <span className="app-external-terminal-popover__badge app-external-terminal-popover__badge--global">
            全局默认
          </span>
        ) : source === "workspace" ? (
          <span className="app-external-terminal-popover__badge">工作区命令</span>
        ) : null}
      </header>

      <section className="app-run-command-popover__section app-external-terminal-popover__choice-section">
        <div className="app-run-command-popover__detect-meta">
          工作目录：{workspacePath || "未选择仓库"}
        </div>
        {commands.length > 0 ? (
          <ul className="app-external-terminal-popover__choice-list">
            {commands.map((item, index) => (
              <li key={`${index}:${item}`}>
                <button
                  type="button"
                  className="app-external-terminal-popover__choice-item"
                  title={item}
                  onClick={() => onRun(item)}
                >
                  <span className="app-external-terminal-popover__choice-index">{index + 1}</span>
                  <code className="app-external-terminal-popover__choice-cmd">{item}</code>
                  <span className="app-external-terminal-popover__choice-go">执行</span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <div className="app-run-command-popover__detect-meta">暂无可选命令</div>
        )}
        {commands.length > 1 ? (
          <button
            type="button"
            className="app-external-terminal-popover__choice-all"
            onClick={() => onRun(normalized)}
          >
            依次执行全部（{commands.length} 条）
          </button>
        ) : null}
      </section>

      <footer className="app-run-command-popover__footer">
        <button
          type="button"
          className="app-run-command-popover__btn app-run-command-popover__btn--ghost"
          onClick={() => onRun("")}
        >
          仅打开终端
        </button>
        <div className="app-run-command-popover__footer-actions">
          <button
            type="button"
            className="app-run-command-popover__btn app-run-command-popover__btn--ghost"
            onClick={onConfigure}
          >
            配置命令
          </button>
          <button
            type="button"
            className="app-run-command-popover__btn app-run-command-popover__btn--ghost"
            onClick={onClose}
          >
            关闭
          </button>
        </div>
      </footer>
    </div>
  );
}
