import type { ITheme } from "@xterm/xterm";

export const TERMINAL_FONT_FAMILY =
  '"JetBrainsMono Nerd Font Mono", "JetBrainsMono Nerd Font", "MesloLGS NF", "Hack Nerd Font Mono", "SF Mono", Menlo, Monaco, "Courier New", monospace';
export const TERMINAL_FONT_SIZE = 13;
export const TERMINAL_LINE_HEIGHT = 1.35;

/** 深色：Catppuccin Mocha，与 Rust `DARK_PALETTE` 逐项对齐。 */
const MOCHA: ITheme = {
  background: "#1e1e2e",
  foreground: "#cdd6f4",
  cursor: "#f5e0dc",
  cursorAccent: "#1e1e2e",
  selectionBackground: "rgba(137, 180, 250, 0.35)",
  black: "#45475a",
  red: "#f38ba8",
  green: "#a6e3a1",
  yellow: "#f9e2af",
  blue: "#89b4fa",
  magenta: "#cba6f7",
  cyan: "#94e2d5",
  white: "#bac2de",
  brightBlack: "#585b70",
  brightRed: "#f38ba8",
  brightGreen: "#a6e3a1",
  brightYellow: "#f9e2af",
  brightBlue: "#89b4fa",
  brightMagenta: "#f5c2e7",
  brightCyan: "#94e2d5",
  brightWhite: "#a6adc8",
};

/** 浅色：Catppuccin Latte，与 Rust `LIGHT_PALETTE` 逐项对齐。 */
const LATTE: ITheme = {
  background: "#eff1f5",
  foreground: "#4c4f69",
  cursor: "#dc8a78",
  cursorAccent: "#eff1f5",
  selectionBackground: "rgba(30, 102, 245, 0.22)",
  black: "#5c5f77",
  red: "#d20f39",
  green: "#40a02b",
  yellow: "#df8e1d",
  blue: "#1e66f5",
  magenta: "#8839ef",
  cyan: "#179299",
  white: "#acb0be",
  brightBlack: "#6c6f85",
  brightRed: "#d20f39",
  brightGreen: "#40a02b",
  brightYellow: "#df8e1d",
  brightBlue: "#1e66f5",
  brightMagenta: "#ea76cb",
  brightCyan: "#179299",
  brightWhite: "#bcc0cc",
};

export function terminalBaseTheme(dark: boolean): ITheme {
  return dark ? MOCHA : LATTE;
}

/**
 * `--terminal-*` 是外观权威来源（`TerminalPanel/index.css`），ANSI 16 色由上面的
 * Catppuccin 调色板提供。变量缺失时（测试环境、样式未加载）回落到同色系常量。
 */
export function readTerminalXtermTheme(
  container: HTMLElement | null,
  dark: boolean,
): ITheme {
  const base = terminalBaseTheme(dark);
  if (!container || typeof getComputedStyle !== "function") return base;

  const style = getComputedStyle(container);
  const readVar = (name: string): string =>
    style.getPropertyValue(name).trim();

  const background = readVar("--terminal-background") || base.background;
  return {
    ...base,
    background,
    foreground: readVar("--terminal-foreground") || base.foreground,
    cursor: readVar("--terminal-cursor") || base.cursor,
    cursorAccent: background,
    selectionBackground:
      readVar("--terminal-selection") || base.selectionBackground,
  };
}