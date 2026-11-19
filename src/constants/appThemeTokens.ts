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
  // 克制的工作台钴蓝：比默认高饱和系统蓝更沉稳耐看，仅用于焦点、链接与主操作
  primary: "#2563eb",
  info: "#2563eb",
  success: "#15803d",
  warning: "#b45309",
  error: "#dc2626",
  // 三层中性灰白阶梯：侧栏/铺底 #f6f6f8 → 画布纯白 #ffffff → 浮层纯白配微阴影，零蓝味
  bgLayout: "#f6f6f8",
  bgContainer: "#ffffff",
  bgElevated: "#ffffff",
  siderBg: "#f6f6f8",
  // 精密发丝描边：外框与内分隔逐级退让，轮廓利落不发虚
  border: "#dcdce2",
  borderSecondary: "#eaeaef",
  split: "#eaeaef",
  // Zinc 墨色层级：正文深炭黑不刺眼，次级文字清晰可读
  text: "#18181b",
  textSecondary: "#52525b",
  textTertiary: "#71717a",
  textQuaternary: "#a1a1aa",
  // 中性微填充：hover 与按压反馈克制自然，不染脏底色
  fillSecondary: "rgba(24, 24, 27, 0.08)",
  fillTertiary: "rgba(24, 24, 27, 0.048)",
  fillQuaternary: "rgba(24, 24, 27, 0.028)",
};

const DARK_PALETTE: ThemePalette = {
  // 深色底上的通透钴蓝，保证 AA 对比度且不刺眼
  primary: "#5b9bff",
  info: "#5b9bff",
  success: "#3fb950",
  warning: "#d29922",
  error: "#f85149",
  // 精密深炭层级：铺底 #111114 → 侧栏 #151518 → 主画布 #1a1a1e → 浮层 #242429
  bgLayout: "#111114",
  bgContainer: "#1a1a1e",
  bgElevated: "#242429",
  siderBg: "#151518",
  border: "#32323a",
  borderSecondary: "#26262c",
  split: "#26262c",
  text: "rgba(244, 244, 245, 0.94)",
  textSecondary: "rgba(228, 228, 231, 0.72)",
  textTertiary: "rgba(161, 161, 170, 0.74)",
  textQuaternary: "rgba(161, 161, 170, 0.48)",
  fillSecondary: "rgba(255, 255, 255, 0.09)",
  fillTertiary: "rgba(255, 255, 255, 0.055)",
  fillQuaternary: "rgba(255, 255, 255, 0.03)",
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
      // 深色下用「微描边贴地 + 柔和环境」两层，保留浮层边缘清晰度
      boxShadow: "0 1px 2px rgba(0, 0, 0, 0.45), 0 8px 24px -8px rgba(0, 0, 0, 0.65)",
      boxShadowSecondary: "0 2px 8px rgba(0, 0, 0, 0.48), 0 18px 44px -14px rgba(0, 0, 0, 0.78)",
      boxShadowTertiary: "0 1px 2px rgba(0, 0, 0, 0.42)",
    } as const;
  }
  return {
    // 浅色下用极轻 1px 接触阴影定形，再叠克制弥散阴影，呈现精致桌面端悬浮质感
    boxShadow: "0 1px 2px rgba(24, 24, 27, 0.04), 0 6px 20px -8px rgba(24, 24, 27, 0.10)",
    boxShadowSecondary: "0 2px 6px rgba(24, 24, 27, 0.05), 0 16px 40px -14px rgba(24, 24, 27, 0.14)",
    boxShadowTertiary: "0 1px 2px rgba(24, 24, 27, 0.04)",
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
