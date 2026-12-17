import { describe, expect, it } from "bun:test";
import { WISE_THEME_SKINS } from "../constants/appTheme";
import { appThemePalette } from "../constants/appThemeTokens";
import {
  WISE_MONACO_THEME_DARK,
  WISE_MONACO_THEME_LIGHT,
  buildWiseMonacoThemeData,
  ensureWiseMonacoThemes,
  wiseMonacoThemeName,
} from "./monacoTheme";

describe("monacoTheme", () => {
  it("aligns editor background colors with appThemePalette eye-care surfaces", () => {
    const light = buildWiseMonacoThemeData(false);
    const dark = buildWiseMonacoThemeData(true);

    expect(wiseMonacoThemeName(false)).toBe(WISE_MONACO_THEME_LIGHT);
    expect(wiseMonacoThemeName(true)).toBe(WISE_MONACO_THEME_DARK);
    expect(wiseMonacoThemeName(false, "autumn")).toBe("wise-light-autumn");
    expect(wiseMonacoThemeName(true, "winter")).toBe("wise-dark-winter");
    expect(light.base).toBe("vs");
    expect(dark.base).toBe("vs-dark");
    expect(light.colors["editor.background"]).toBe(appThemePalette(false).bgContainer);
    expect(dark.colors["editor.background"]).toBe(appThemePalette(true).bgContainer);
    expect(light.colors["editor.foreground"]).toBe(appThemePalette(false).text);
    expect(buildWiseMonacoThemeData(false, "spring").colors["editor.background"]).toBe(
      appThemePalette(false, "spring").bgContainer,
    );
  });

  it("registers default and all seasonal themes once per monaco instance", () => {
    const defined: string[] = [];
    const fakeMonaco = {
      editor: {
        defineTheme(name: string) {
          defined.push(name);
        },
      },
    };

    ensureWiseMonacoThemes(fakeMonaco);
    ensureWiseMonacoThemes(fakeMonaco);

    const expected = WISE_THEME_SKINS.flatMap((skin) => [
      wiseMonacoThemeName(false, skin),
      wiseMonacoThemeName(true, skin),
    ]);
    expect(defined).toEqual(expected);
  });
});
