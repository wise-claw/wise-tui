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
  textSecondary: string;
  textTertiary: string;
  textQuaternary: string;
  fillSecondary: string;
  fillTertiary: string;
  fillQuaternary: string;
}

const LIGHT_PALETTE: ThemePalette = {
  // macOS 系统蓝：比 AntD 默认 #1677ff 更纯净，选中态/链接的辨识度更高
  primary: "#007aff",
  info: "#007aff",
  success: "#248a3d",
  warning: "#c96a00",
  error: "#e0342c",
  // macOS 窗口底：中性灰 #f5f5f7，不带蓝味，白卡片浮得干净、久看不腻
  bgLayout: "#f5f5f7",
  bgContainer: "#ffffff",
  bgElevated: "#ffffff",
  siderBg: "#f2f2f5",
  // 发丝描边统一中性灰（对齐 macOS separator），冷暖一致、轮廓不发虚
  border: "#d9d9de",
  borderSecondary: "#e8e8ed",
  split: "#e8e8ed",
  // 对齐 macOS label 层级：secondary/tertiary/quaternary 逐级变浅但小字号仍可读
  textSecondary: "#48484d",
  textTertiary: "#6e6e73",
  textQuaternary: "#8e8e93",
  // macOS 系统填充基色 rgba(120,120,128,*)：hover/按压反馈是中性灰而非蓝黑
  fillSecondary: "rgba(120, 120, 128, 0.14)",
  fillTertiary: "rgba(120, 120, 128, 0.09)",
  fillQuaternary: "rgba(120, 120, 128, 0.05)",
};

const DARK_PALETTE: ThemePalette = {
  // macOS 深色系统蓝，深色底上保证 AA 对比度
  primary: "#0a84ff",
  info: "#0a84ff",
  success: "#34c759",
  warning: "#e8a33d",
  error: "#f0655c",
  // macOS 深色窗口层级：#1c1c1e 容器 + 更深的铺底，中性灰长时间阅读不压眼
  bgLayout: "#141416",
  bgContainer: "#1c1c1e",
  bgElevated: "#2a2a2c",
  siderBg: "#18181a",
  border: "#3a3a3c",
  borderSecondary: "#2c2c2e",
  split: "#2c2c2e",
  textSecondary: "rgba(255, 255, 255, 0.76)",
  textTertiary: "rgba(255, 255, 255, 0.58)",
  textQuaternary: "rgba(255, 255, 255, 0.42)",
  fillSecondary: "rgba(255, 255, 255, 0.08)",
  fillTertiary: "rgba(255, 255, 255, 0.05)",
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
    motionDurationMid: "0.18s",
    motionDurationSlow: "0.28s",
    motionEaseInOut: "cubic-bezier(0.33, 1, 0.68, 1)",
  } as const;
}

function shadowTokens(dark: boolean) {
  if (dark) {
    return {
      // 深色下纯黑大阴影会糊成一块；用「贴地 + 环境」两层，保留边缘可读性
      boxShadow: "0 1px 2px rgba(0, 0, 0, 0.4), 0 8px 20px -8px rgba(0, 0, 0, 0.6)",
      boxShadowSecondary: "0 2px 6px rgba(0, 0, 0, 0.4), 0 20px 48px -16px rgba(0, 0, 0, 0.72)",
      boxShadowTertiary: "0 1px 2px rgba(0, 0, 0, 0.4)",
    } as const;
  }
  return {
    // 浅色下先用 1px 接触阴影定住轮廓，再用大半径负扩散做柔和环境光（中性黑，不带蓝味）
    boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04), 0 8px 20px -10px rgba(0, 0, 0, 0.12)",
    boxShadowSecondary: "0 2px 6px rgba(0, 0, 0, 0.04), 0 20px 48px -18px rgba(0, 0, 0, 0.18)",
    boxShadowTertiary: "0 1px 2px rgba(0, 0, 0, 0.05)",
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
      // 侧栏/配置导航：胶囊选中态 + 更紧的行高，贴合 13px 基准
      Menu: {
        itemHeight: 32,
        itemBorderRadius: 8,
        itemMarginInline: 6,
        itemMarginBlock: 2,
        subMenuItemBorderRadius: 8,
        iconMarginInlineEnd: 8,
      },
      Tooltip: { borderRadius: 8 },
      Segmented: { itemSelectedBg: palette.bgElevated, trackPadding: 3, borderRadius: 8 },
      Tabs: { horizontalItemGutter: 20, titleFontSize: APP_BASE_FONT_SIZE },
      Card: { borderRadiusLG: 14 },
      Modal: { borderRadiusLG: 16, titleFontSize: 15 },
      Drawer: { footerPaddingBlock: 10 },
      Collapse: { borderRadiusLG: 12 },
      Table: { borderRadius: 12, headerBorderRadius: 12 },
      Tag: { borderRadiusSM: 6 },
      Popover: { borderRadiusLG: 12 },
      Dropdown: { borderRadiusLG: 12, controlPaddingHorizontal: 10 },
      Input: { borderRadius: 8 },
      Button: { borderRadius: 8, paddingInline: 13, fontWeight: 500 },
      Switch: { trackMinWidth: 38 },
      Tree: { titleHeight: 24, nodeSelectedBg: `${palette.primary}1f` },
      Empty: { controlHeightLG: 40 },
    },
  };
}
