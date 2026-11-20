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
  // 护眼克制钴蓝：略降饱和度，焦点清晰且长时间看不刺眼
  primary: "#2b64c9",
  info: "#2b64c9",
  success: "#1f7a4c",
  warning: "#b35c0e",
  error: "#c93b3b",
  // 清透中性白灰阶梯：侧栏淡灰 #f5f6f7 → 右侧主阅读区洁净白 #ffffff → 浮层白 #ffffff，干净利落不发黄发脏
  bgLayout: "#f5f6f7",
  bgContainer: "#ffffff",
  bgElevated: "#ffffff",
  siderBg: "#f5f6f7",
  // 干净发丝描边：边界规整清晰，无杂色干扰
  border: "#dfe2e6",
  borderSecondary: "#eceef1",
  split: "#eceef1",
  // 扎实清晰的墨色层级：正文深墨不发灰，次级与辅助文字同样利落易读
  text: "#0f1115",
  textSecondary: "#383d45",
  textTertiary: "#5a616c",
  textQuaternary: "#828994",
  // 清透中性微填充：hover 与按压反馈克制干净
  fillSecondary: "rgba(15, 17, 21, 0.075)",
  fillTertiary: "rgba(15, 17, 21, 0.045)",
  fillQuaternary: "rgba(15, 17, 21, 0.025)",
};

const DARK_PALETTE: ThemePalette = {
  // 深炭底上的柔和钴蓝，保证可读性且避免荧光刺眼
  primary: "#6c9ef0",
  info: "#6c9ef0",
  success: "#4cad68",
  warning: "#d49b3b",
  error: "#e06c65",
  // 洁净深炭层级：铺底 #121315 → 侧栏 #16171a → 主画布 #1b1c20 → 浮层 #23252a
  bgLayout: "#121315",
  bgContainer: "#1b1c20",
  bgElevated: "#23252a",
  siderBg: "#16171a",
  border: "#32353d",
  borderSecondary: "#262930",
  split: "#262930",
  // 清晰浅白文字：高辨识度且不刺眼
  text: "rgba(244, 245, 247, 0.95)",
  textSecondary: "rgba(222, 226, 232, 0.78)",
  textTertiary: "rgba(176, 182, 192, 0.76)",
  textQuaternary: "rgba(148, 155, 166, 0.52)",
  fillSecondary: "rgba(255, 255, 255, 0.085)",
  fillTertiary: "rgba(255, 255, 255, 0.052)",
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
      // 深色下用「微描边贴地 + 柔和环境」两层，保留浮层边缘清晰度
      boxShadow: "0 1px 2px rgba(0, 0, 0, 0.45), 0 8px 24px -8px rgba(0, 0, 0, 0.65)",
      boxShadowSecondary: "0 2px 8px rgba(0, 0, 0, 0.48), 0 18px 44px -14px rgba(0, 0, 0, 0.78)",
      boxShadowTertiary: "0 1px 2px rgba(0, 0, 0, 0.42)",
    } as const;
  }
  return {
    // 浅色下用极轻 1px 接触阴影定形，再叠克制弥散阴影，呈现清透悬浮层次
    boxShadow: "0 1px 2px rgba(31, 35, 40, 0.04), 0 6px 20px -8px rgba(31, 35, 40, 0.09)",
    boxShadowSecondary: "0 2px 6px rgba(31, 35, 40, 0.05), 0 16px 40px -14px rgba(31, 35, 40, 0.13)",
    boxShadowTertiary: "0 1px 2px rgba(31, 35, 40, 0.035)",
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
