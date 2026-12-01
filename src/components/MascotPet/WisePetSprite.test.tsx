import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_WISE_PET_PREFS,
  WISE_PET_ACCESSORIES,
  WISE_PET_SKINS,
  WisePetSprite,
  normalizeWisePetPrefs,
  type WisePetState,
} from "./WisePetSprite";

describe("WisePetSprite", () => {
  test("normalizeWisePetPrefs falls back safely for invalid inputs", () => {
    expect(normalizeWisePetPrefs(null)).toEqual(DEFAULT_WISE_PET_PREFS);
    expect(normalizeWisePetPrefs("bad")).toEqual(DEFAULT_WISE_PET_PREFS);
    expect(normalizeWisePetPrefs({ skin: "unknown", accessory: "laser" })).toEqual(DEFAULT_WISE_PET_PREFS);
    expect(normalizeWisePetPrefs({ skin: "midnight", accessory: "monocle" })).toEqual({
      skin: "midnight",
      accessory: "monocle",
      roaming: true,
    });
    expect(normalizeWisePetPrefs({ skin: "mint", accessory: "coffee", roaming: false })).toEqual({
      skin: "mint",
      accessory: "coffee",
      roaming: false,
    });
  });

  test("renders all 6 states with layered professional and cute animation hooks", () => {
    const states: WisePetState[] = ["idle", "working", "permission", "done", "error", "sleep"];
    for (const state of states) {
      const html = renderToStaticMarkup(<WisePetSprite state={state} />);
      expect(html).toContain(`wise-pet-state-${state}`);
      expect(html).toContain("wise-pet-ear-l");
      expect(html).toContain("wise-pet-ear-r");
    }

    const workingHtml = renderToStaticMarkup(<WisePetSprite state="working" />);
    expect(workingHtml).toContain("wise-pet-accessory-glasses");
    expect(workingHtml).toContain("wise-pet-glasses-sheen");
    expect(workingHtml).toContain("wise-pet-belly-dots");

    const permissionHtml = renderToStaticMarkup(<WisePetSprite state="permission" />);
    expect(permissionHtml).toContain(">!<");
    expect(permissionHtml).toContain("wise-pet-alert-ripple");

    const errorHtml = renderToStaticMarkup(<WisePetSprite state="error" />);
    expect(errorHtml).toContain("wise-pet-error-badge");
    expect(errorHtml).toContain("wise-pet-error-ripple");

    const doneHtml = renderToStaticMarkup(<WisePetSprite state="done" />);
    expect(doneHtml).toContain("wise-pet-sparkles");
    expect(doneHtml).toContain("wise-pet-accessory-coffee");
    expect(doneHtml).toContain("wise-pet-coffee-steam");

    const sleepHtml = renderToStaticMarkup(<WisePetSprite state="sleep" />);
    expect(sleepHtml).toContain("wise-pet-sleep-z");
  });

  test("renders skins, accessories, drag glide direction, and patting burst", () => {
    for (const skin of WISE_PET_SKINS) {
      const html = renderToStaticMarkup(<WisePetSprite skin={skin.id} />);
      expect(html).toContain("<svg");
    }

    for (const acc of WISE_PET_ACCESSORIES) {
      const html = renderToStaticMarkup(<WisePetSprite state="idle" accessory={acc.id} />);
      if (acc.id !== "none") {
        expect(html).toContain(`wise-pet-accessory-${acc.id}`);
      }
    }

    expect(renderToStaticMarkup(<WisePetSprite direction={-1} />)).toContain("wise-pet-dir-left");
    expect(renderToStaticMarkup(<WisePetSprite direction={1} />)).toContain("wise-pet-dir-right");
    expect(renderToStaticMarkup(<WisePetSprite direction={1} />)).toContain("wise-pet-wind-trails");

    const dragHtml = renderToStaticMarkup(<WisePetSprite dragging />);
    expect(dragHtml).toContain("wise-pet-is-dragging");
    expect(dragHtml).toContain("wise-pet-wind-trails");

    const roamHtml = renderToStaticMarkup(<WisePetSprite roaming direction={-1} />);
    expect(roamHtml).toContain("wise-pet-is-roaming");
    expect(roamHtml).toContain("wise-pet-dir-left");
    expect(roamHtml).toContain("wise-pet-wind-trails");

    const patHtml = renderToStaticMarkup(<WisePetSprite patting />);
    expect(patHtml).toContain("wise-pet-is-patting");
    expect(patHtml).toContain("wise-pet-pat-burst");
  });
});
