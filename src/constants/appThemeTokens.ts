import { theme } from "antd";
import type { ThemeConfig } from "antd";
import type { WiseThemeSkin } from "./appTheme";

/**
 * 全局 AntD 主题配置的唯一生成点。
 *
 * 视觉基线：13px 正文、1.55 行高、圆角 8。浅/深与春夏秋冬四套电影皮肤只在语义色、
 * 容器色与投影色温上分叉，尺寸与圆角共用，保证切换主题或皮肤时布局不跳动。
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

export interface ThemePalette {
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
  /** 电影色温投影基色（rgb 三元组，供 boxShadow 调色） */
  shadowRgb: string;
}

const LIGHT_PALETTES: Readonly<Record<WiseThemeSkin, ThemePalette>> = {
  default: {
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
    shadowRgb: "17, 24, 39",
  },
  spring: {
    // 春 · 樱雾胶片（Kodak Portra 400）：纯净白纸主阅读区 + 极轻樱雾中性侧栏 + 暮樱玫瑰焦点
    primary: "#c44569",
    info: "#457f6c",
    success: "#169c5b",
    warning: "#d4761c",
    error: "#d4384e",
    bgLayout: "#f8f6f7",
    bgContainer: "#ffffff",
    bgElevated: "#ffffff",
    siderBg: "#f8f6f7",
    border: "#ddd7da",
    borderSecondary: "#eae5e7",
    split: "#eae5e7",
    text: "#141115",
    textSecondary: "#3d363b",
    textTertiary: "#635a60",
    textQuaternary: "#948a90",
    fillSecondary: "rgba(24, 17, 22, 0.068)",
    fillTertiary: "rgba(24, 17, 22, 0.038)",
    fillQuaternary: "rgba(24, 17, 22, 0.02)",
    shadowRgb: "24, 17, 22",
  },
  summer: {
    // 夏 · 盛夏海盐（Fuji Superia 400）：纯净白纸主阅读区 + 极轻海盐中性侧栏 + 盛夏钴青焦点
    primary: "#0b7e91",
    info: "#1774ad",
    success: "#159460",
    warning: "#d9721e",
    error: "#d43b42",
    bgLayout: "#f5f8f9",
    bgContainer: "#ffffff",
    bgElevated: "#ffffff",
    siderBg: "#f5f8f9",
    border: "#d5dfe3",
    borderSecondary: "#e5ecef",
    split: "#e5ecef",
    text: "#111820",
    textSecondary: "#35434c",
    textTertiary: "#5b6a73",
    textQuaternary: "#8b9aa3",
    fillSecondary: "rgba(17, 24, 32, 0.068)",
    fillTertiary: "rgba(17, 24, 32, 0.038)",
    fillQuaternary: "rgba(17, 24, 32, 0.02)",
    shadowRgb: "17, 24, 32",
  },
  autumn: {
    // 秋 · 琥珀黄昏（Kodak Gold 200）：纯净白纸主阅读区 + 极轻暖象牙中性侧栏 + 焦糖琥珀焦点
    primary: "#b85a14",
    info: "#8f5932",
    success: "#2d8a52",
    warning: "#cc7d14",
    error: "#c43a2b",
    bgLayout: "#f8f6f2",
    bgContainer: "#ffffff",
    bgElevated: "#ffffff",
    siderBg: "#f8f6f2",
    border: "#dfd8ce",
    borderSecondary: "#ece6de",
    split: "#ece6de",
    text: "#171411",
    textSecondary: "#403830",
    textTertiary: "#696056",
    textQuaternary: "#998f84",
    fillSecondary: "rgba(26, 20, 14, 0.068)",
    fillTertiary: "rgba(26, 20, 14, 0.038)",
    fillQuaternary: "rgba(26, 20, 14, 0.02)",
    shadowRgb: "26, 20, 14",
  },
  winter: {
    // 冬 · 雪夜蓝调（CineStill 800T）：纯净白纸主阅读区 + 极轻霜灰中性侧栏 + 冷杉钢蓝焦点
    primary: "#2d5aa0",
    info: "#3a6cb5",
    success: "#1a8868",
    warning: "#c77b22",
    error: "#c93e50",
    bgLayout: "#f5f7fa",
    bgContainer: "#ffffff",
    bgElevated: "#ffffff",
    siderBg: "#f5f7fa",
    border: "#d5dce6",
    borderSecondary: "#e5eaf2",
    split: "#e5eaf2",
    text: "#111722",
    textSecondary: "#364152",
    textTertiary: "#5c687a",
    textQuaternary: "#8c97a8",
    fillSecondary: "rgba(17, 23, 34, 0.068)",
    fillTertiary: "rgba(17, 23, 34, 0.038)",
    fillQuaternary: "rgba(17, 23, 34, 0.02)",
    shadowRgb: "17, 23, 34",
  },
};

const DARK_PALETTES: Readonly<Record<WiseThemeSkin, ThemePalette>> = {
  default: {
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
    shadowRgb: "0, 0, 0",
  },
  spring: {
    // 暮春夜樱深绛炭：低饱和绛紫黑底 + 柔绯樱高光
    primary: "#e888a6",
    info: "#76b8a0",
    success: "#52c495",
    warning: "#e8a855",
    error: "#f07484",
    bgLayout: "#151115",
    bgContainer: "#211b21",
    bgElevated: "#2a222a",
    siderBg: "#1b161b",
    border: "#3f333f",
    borderSecondary: "#312731",
    split: "#312731",
    text: "rgba(250, 241, 244, 0.95)",
    textSecondary: "rgba(229, 213, 219, 0.82)",
    textTertiary: "rgba(182, 162, 171, 0.78)",
    textQuaternary: "rgba(148, 128, 138, 0.54)",
    fillSecondary: "rgba(255, 236, 244, 0.09)",
    fillTertiary: "rgba(255, 236, 244, 0.052)",
    fillQuaternary: "rgba(255, 236, 244, 0.028)",
    shadowRgb: "10, 4, 10",
  },
  summer: {
    // 仲夏夜海深靛：通透深海靛青 + 萤光海青高光
    primary: "#3cc8d8",
    info: "#5ab2e6",
    success: "#42d19c",
    warning: "#f09958",
    error: "#f27272",
    bgLayout: "#0d151a",
    bgContainer: "#16232c",
    bgElevated: "#1e2e39",
    siderBg: "#121d24",
    border: "#2c4250",
    borderSecondary: "#20323e",
    split: "#20323e",
    text: "rgba(239, 248, 250, 0.96)",
    textSecondary: "rgba(206, 226, 232, 0.82)",
    textTertiary: "rgba(154, 182, 192, 0.78)",
    textQuaternary: "rgba(122, 150, 162, 0.54)",
    fillSecondary: "rgba(224, 248, 255, 0.088)",
    fillTertiary: "rgba(224, 248, 255, 0.05)",
    fillQuaternary: "rgba(224, 248, 255, 0.028)",
    shadowRgb: "2, 10, 14",
  },
  autumn: {
    // 胶片暗房深褐炭：暖烘焙暗房褐底 + 鎏金琥珀高光
    primary: "#e59a46",
    info: "#c89462",
    success: "#63b87a",
    warning: "#f0b354",
    error: "#e56e5c",
    bgLayout: "#15110e",
    bgContainer: "#221c16",
    bgElevated: "#2c241c",
    siderBg: "#1c1713",
    border: "#44372a",
    borderSecondary: "#332920",
    split: "#332920",
    text: "rgba(251, 244, 233, 0.95)",
    textSecondary: "rgba(229, 214, 194, 0.82)",
    textTertiary: "rgba(184, 165, 142, 0.78)",
    textQuaternary: "rgba(150, 132, 112, 0.54)",
    fillSecondary: "rgba(255, 240, 220, 0.09)",
    fillTertiary: "rgba(255, 240, 220, 0.052)",
    fillQuaternary: "rgba(255, 240, 220, 0.028)",
    shadowRgb: "10, 6, 2",
  },
  winter: {
    // 极夜蓝调深青黑：CineStill 800T 夜色钢蓝 + 月光冰蓝高光
    primary: "#7caae8",
    info: "#8ab7f0",
    success: "#4cc2a0",
    warning: "#e5a95a",
    error: "#eb7382",
    bgLayout: "#0d121a",
    bgContainer: "#17202e",
    bgElevated: "#1f2a3c",
    siderBg: "#121924",
    border: "#2e3d54",
    borderSecondary: "#222e42",
    split: "#222e42",
    text: "rgba(240, 245, 252, 0.96)",
    textSecondary: "rgba(208, 220, 236, 0.82)",
    textTertiary: "rgba(156, 174, 198, 0.78)",
    textQuaternary: "rgba(124, 142, 168, 0.54)",
    fillSecondary: "rgba(226, 238, 255, 0.088)",
    fillTertiary: "rgba(226, 238, 255, 0.05)",
    fillQuaternary: "rgba(226, 238, 255, 0.028)",
    shadowRgb: "2, 6, 14",
  },
};

export function appThemePalette(dark: boolean, skin: WiseThemeSkin = "default"): ThemePalette {
  const table = dark ? DARK_PALETTES : LIGHT_PALETTES;
  return table[skin] ?? table.default;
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

function shadowTokens(dark: boolean, shadowRgb: string) {
  if (dark) {
    return {
      boxShadow: `0 1px 2px rgba(${shadowRgb}, 0.45), 0 6px 18px -6px rgba(${shadowRgb}, 0.62)`,
      boxShadowSecondary: `0 2px 6px rgba(${shadowRgb}, 0.48), 0 14px 36px -12px rgba(${shadowRgb}, 0.75)`,
      boxShadowTertiary: `0 1px 2px rgba(${shadowRgb}, 0.42)`,
    } as const;
  }
  return {
    // 收紧扩散半径：利落贴地阴影，杜绝发糊发脏
    boxShadow: `0 1px 2px rgba(${shadowRgb}, 0.05), 0 4px 12px -4px rgba(${shadowRgb}, 0.075)`,
    boxShadowSecondary: `0 2px 6px rgba(${shadowRgb}, 0.06), 0 12px 28px -10px rgba(${shadowRgb}, 0.11)`,
    boxShadowTertiary: `0 1px 2px rgba(${shadowRgb}, 0.04)`,
  } as const;
}

export function buildAppThemeConfig(dark: boolean, skin: WiseThemeSkin = "default"): ThemeConfig {
  const palette = appThemePalette(dark, skin);
  return {
    algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: {
      ...sharedShapeTokens(),
      ...shadowTokens(dark, palette.shadowRgb),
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
