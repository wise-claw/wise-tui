import { theme } from "antd";
import type { ThemeConfig } from "antd";

/**
 * 全局 AntD 主题配置的唯一生成点。
 *
 * 视觉基线：13px 正文、1.55 行高、圆角 8。浅/深两套只在语义色与容器色上分叉，
 * 尺寸与圆角共用，保证切换主题时布局不跳动。
 *
 * 自定义面板不要再各写一套颜色：这里注入的 `--ant-color-*` 是 `App.css` 中
 * `--mission-*` / `--wise-*` 的上游，组件 CSS 应消费后者。
 */

export const APP_FONT_FAMILY =
  '-apple-system, BlinkMacSystemFont, "SF Pro SC", "SF Pro Text", "PingFang SC", "Helvetica Neue", "Microsoft YaHei", "Segoe UI", Arial, sans-serif';

export const APP_FONT_FAMILY_CODE =
  'ui-monospace, SFMono-Regular, "SF Mono", "JetBrains Mono", Menlo, Consolas, "Liberation Mono", monospace';

/** 基准字号：与 `--wise-font-size-base` 保持一致。 */
export const APP_BASE_FONT_SIZE = 13;

/** MCP/技能等叠层 z-index 较高，消息与通知必须压在其上，否则用户看不到反馈。 */
const OVERLAY_FEEDBACK_Z_INDEX = 20000;

interface ThemePalette {
  primary: string;
  info: string;
  success: string;
  warning: string;
  error: string;
  bgLayout: string;
  bgContainer: string;
  bgElevated: string;
  siderBg: string;
  border: string;
  borderSecondary: string;
  split: string;
  text: string;
  textSecondary: string;
  textTertiary: string;
  textQuaternary: string;
  fillSecondary: string;
  fillTertiary: string;
  fillQuaternary: string;
}

const LIGHT_PALETTE: ThemePalette = {
  // 明快利落的皇家蓝：焦点清晰、高对比，避免灰蒙感
  primary: "#2f5ef5",
  info: "#2563eb",
  success: "#16a34a",
  warning: "#d97706",
  error: "#dc2626",
  // 极简通透中性浅灰阶梯：侧栏干净浅灰 #f6f7f9 → 右侧主阅读区纯白 #ffffff，无泛蓝发糊感
  bgLayout: "#f6f7f9",
  bgContainer: "#ffffff",
  bgElevated: "#ffffff",
  siderBg: "#f6f7f9",
  // 利落发丝描边：边界清晰锐利
  border: "#d8dde6",
  borderSecondary: "#e6e9ef",
  split: "#e6e9ef",
  // 高清晰度深墨文字层级：正文与次级信息均扎实锐利，保障专注阅读
  text: "#111827",
  textSecondary: "#374151",
  textTertiary: "#5b6472",
  textQuaternary: "#8b94a3",
  // 干净利落的交互微填充
  fillSecondary: "rgba(17, 24, 39, 0.07)",
  fillTertiary: "rgba(17, 24, 39, 0.04)",
  fillQuaternary: "rgba(17, 24, 39, 0.022)",
};

const DARK_PALETTE: ThemePalette = {
  // 深色底上的利落皇家蓝：高辨识度不发虚
  primary: "#6c92ff",
  info: "#6c92ff",
  success: "#34d399",
  warning: "#f59e0b",
  error: "#f87171",
  // 干净深炭层级：铺底 #111318 → 侧栏 #15181f → 主画布 #1a1d24 → 浮层 #222630
  bgLayout: "#111318",
  bgContainer: "#1a1d24",
  bgElevated: "#222630",
  siderBg: "#15181f",
  border: "#303644",
  borderSecondary: "#242934",
  split: "#242934",
  // 高清晰度浅白文字
  text: "rgba(245, 247, 250, 0.96)",
  textSecondary: "rgba(220, 225, 235, 0.82)",
  textTertiary: "rgba(168, 176, 190, 0.78)",
  textQuaternary: "rgba(136, 145, 160, 0.54)",
  fillSecondary: "rgba(255, 255, 255, 0.085)",
  fillTertiary: "rgba(255, 255, 255, 0.05)",
  fillQuaternary: "rgba(255, 255, 255, 0.028)",
};

export function appThemePalette(dark: boolean): ThemePalette {
  return dark ? DARK_PALETTE : LIGHT_PALETTE;
}

function sharedShapeTokens() {
  return {
    fontFamily: APP_FONT_FAMILY,
    fontFamilyCode: APP_FONT_FAMILY_CODE,
    fontSize: APP_BASE_FONT_SIZE,
    lineHeight: 1.55,
    borderRadius: 8,
    borderRadiusLG: 12,
    borderRadiusSM: 6,
    borderRadiusXS: 4,
    wireframe: false,
    motionDurationMid: "0.16s",
    motionDurationSlow: "0.24s",
    motionEaseInOut: "cubic-bezier(0.22, 1, 0.36, 1)",
  } as const;
}

function shadowTokens(dark: boolean) {
  if (dark) {
    return {
      boxShadow: "0 1px 2px rgba(0, 0, 0, 0.45), 0 6px 18px -6px rgba(0, 0, 0, 0.62)",
      boxShadowSecondary: "0 2px 6px rgba(0, 0, 0, 0.48), 0 14px 36px -12px rgba(0, 0, 0, 0.75)",
      boxShadowTertiary: "0 1px 2px rgba(0, 0, 0, 0.42)",
    } as const;
  }
  return {
    // 收紧扩散半径：利落贴地阴影，杜绝发糊发脏
    boxShadow: "0 1px 2px rgba(17, 24, 39, 0.05), 0 4px 12px -4px rgba(17, 24, 39, 0.07)",
    boxShadowSecondary: "0 2px 6px rgba(17, 24, 39, 0.06), 0 12px 28px -10px rgba(17, 24, 39, 0.10)",
    boxShadowTertiary: "0 1px 2px rgba(17, 24, 39, 0.04)",
  } as const;
}

export function buildAppThemeConfig(dark: boolean): ThemeConfig {
  const palette = appThemePalette(dark);
  return {
    algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: {
      ...sharedShapeTokens(),
      ...shadowTokens(dark),
      colorPrimary: palette.primary,
      colorInfo: palette.info,
      colorSuccess: palette.success,
      colorWarning: palette.warning,
      colorError: palette.error,
      colorBgLayout: palette.bgLayout,
      colorBgContainer: palette.bgContainer,
      colorBgElevated: palette.bgElevated,
      colorBorder: palette.border,
      colorBorderSecondary: palette.borderSecondary,
      colorSplit: palette.split,
      colorText: palette.text,
      colorTextSecondary: palette.textSecondary,
      colorTextTertiary: palette.textTertiary,
      colorTextQuaternary: palette.textQuaternary,
      colorFillSecondary: palette.fillSecondary,
      colorFillTertiary: palette.fillTertiary,
      colorFillQuaternary: palette.fillQuaternary,
      fontWeightStrong: 600,
    },
    components: {
      Message: { zIndexPopup: OVERLAY_FEEDBACK_Z_INDEX },
      Notification: { zIndexPopup: OVERLAY_FEEDBACK_Z_INDEX },
      Layout: {
        bodyBg: palette.bgLayout,
        siderBg: palette.siderBg,
        headerBg: palette.bgContainer,
        footerBg: palette.bgLayout,
      },
      // 侧栏/配置导航：克制圆角胶囊与紧凑行高
      Menu: {
        itemHeight: 32,
        itemBorderRadius: 8,
        itemMarginInline: 6,
        itemMarginBlock: 2,
        subMenuItemBorderRadius: 8,
        iconMarginInlineEnd: 8,
      },
      Tooltip: { borderRadius: 8 },
      Segmented: {
        itemSelectedBg: palette.bgElevated,
        trackBg: palette.fillTertiary,
        trackPadding: 2,
        borderRadius: 8,
      },
      Tabs: { horizontalItemGutter: 20, titleFontSize: APP_BASE_FONT_SIZE },
      Card: { borderRadiusLG: 12 },
      Modal: { borderRadiusLG: 14, titleFontSize: 15 },
      Drawer: { footerPaddingBlock: 10 },
      Collapse: { borderRadiusLG: 10 },
      Table: { borderRadius: 10, headerBorderRadius: 10 },
      Tag: { borderRadiusSM: 6 },
      Popover: { borderRadiusLG: 12 },
      Dropdown: { borderRadiusLG: 10, controlPaddingHorizontal: 10 },
      Input: { borderRadius: 8 },
      Button: { borderRadius: 8, paddingInline: 12, fontWeight: 500, defaultShadow: "none", primaryShadow: "none" },
      Switch: { trackMinWidth: 36 },
      Tree: { titleHeight: 26, nodeSelectedBg: palette.fillSecondary },
      Empty: { controlHeightLG: 40 },
    },
  };
}
