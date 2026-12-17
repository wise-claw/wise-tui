import { describe, expect, it } from "bun:test";
import { WISE_THEME_SKINS } from "./appTheme";
import {
  APP_BASE_FONT_SIZE,
  APP_FONT_FAMILY,
  APP_FONT_FAMILY_CODE,
  appThemePalette,
  buildAppThemeConfig,
} from "./appThemeTokens";

describe("appThemeTokens", () => {
  it("provides distinct light and dark palettes with explicit text and neutral rail tokens", () => {
    const light = appThemePalette(false);
    const dark = appThemePalette(true);

    expect(light.text).toBeTruthy();
    expect(dark.text).toBeTruthy();
    expect(light.bgLayout).not.toBe(dark.bgLayout);
    expect(light.bgContainer).not.toBe(dark.bgContainer);
    expect(light.siderBg).toBe(light.bgLayout);
    expect(light.primary).not.toBe(dark.primary);
  });

  it("keeps layout and shape tokens identical across light and dark modes to prevent layout shift", () => {
    const lightConfig = buildAppThemeConfig(false);
    const darkConfig = buildAppThemeConfig(true);

    expect(lightConfig.token?.fontFamily).toBe(APP_FONT_FAMILY);
    expect(darkConfig.token?.fontFamily).toBe(APP_FONT_FAMILY);
    expect(lightConfig.token?.fontFamilyCode).toBe(APP_FONT_FAMILY_CODE);
    expect(darkConfig.token?.fontFamilyCode).toBe(APP_FONT_FAMILY_CODE);
    expect(lightConfig.token?.fontSize).toBe(APP_BASE_FONT_SIZE);
    expect(darkConfig.token?.fontSize).toBe(APP_BASE_FONT_SIZE);
    expect(lightConfig.token?.borderRadius).toBe(darkConfig.token?.borderRadius);
    expect(lightConfig.token?.borderRadiusLG).toBe(darkConfig.token?.borderRadiusLG);
    expect(lightConfig.token?.borderRadiusSM).toBe(darkConfig.token?.borderRadiusSM);
    expect(lightConfig.token?.lineHeight).toBe(darkConfig.token?.lineHeight);
  });

  it("injects explicit colorText and keeps overlay feedback above modals/hubs", () => {
    const lightConfig = buildAppThemeConfig(false);
    const darkConfig = buildAppThemeConfig(true);

    expect(lightConfig.token?.colorText).toBe(appThemePalette(false).text);
    expect(darkConfig.token?.colorText).toBe(appThemePalette(true).text);
    expect(lightConfig.components?.Message?.zIndexPopup).toBeGreaterThanOrEqual(20000);
    expect(darkConfig.components?.Notification?.zIndexPopup).toBeGreaterThanOrEqual(20000);
    expect(lightConfig.components?.Button?.defaultShadow).toBe("none");
    expect(darkConfig.components?.Button?.primaryShadow).toBe("none");
  });

  it("keeps clean white canvas with soft non-black ink in light mode and stepped surfaces in dark mode", () => {
    const light = appThemePalette(false);
    const dark = appThemePalette(true);

    expect(light.bgContainer.toLowerCase()).toBe("#ffffff");
    expect(light.text.toLowerCase()).not.toBe("#000000");
    // 浅色区分淡灰侧栏与洁净白阅读主区；深色区分三层深炭表面
    expect(light.bgLayout).not.toBe(light.bgContainer);
    expect(dark.bgLayout).not.toBe(dark.bgContainer);
    expect(dark.bgContainer).not.toBe(dark.bgElevated);
  });

  it("provides four distinct cinematic seasonal palettes in both light and dark modes with zero layout shift", () => {
    const baseLight = buildAppThemeConfig(false, "default");
    const seasonalSkins = WISE_THEME_SKINS.filter((s) => s !== "default");
    const lightPrimaries = new Set<string>();
    const darkPrimaries = new Set<string>();

    for (const skin of seasonalSkins) {
      const lightPalette = appThemePalette(false, skin);
      const darkPalette = appThemePalette(true, skin);
      const lightConfig = buildAppThemeConfig(false, skin);
      const darkConfig = buildAppThemeConfig(true, skin);

      lightPrimaries.add(lightPalette.primary);
      darkPrimaries.add(darkPalette.primary);

      expect(lightPalette.bgLayout).not.toBe(lightPalette.bgContainer);
      expect(darkPalette.bgLayout).not.toBe(darkPalette.bgContainer);
      expect(darkPalette.bgContainer).not.toBe(darkPalette.bgElevated);
      expect(lightConfig.token?.fontSize).toBe(baseLight.token?.fontSize);
      expect(lightConfig.token?.borderRadius).toBe(baseLight.token?.borderRadius);
      expect(darkConfig.token?.borderRadius).toBe(baseLight.token?.borderRadius);
      expect(lightConfig.token?.colorPrimary).toBe(lightPalette.primary);
      expect(darkConfig.token?.colorPrimary).toBe(darkPalette.primary);
    }

    expect(lightPrimaries.size).toBe(4);
    expect(darkPrimaries.size).toBe(4);
  });
});
