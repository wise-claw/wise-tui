import { WISE_THEME_SKINS, WISE_THEME_SKIN_META, type WiseThemeSkin } from "../../constants/appTheme";
import { appThemePalette } from "../../constants/appThemeTokens";
import springSceneUrl from "../../assets/themes/cinema/spring.jpg";
import summerSceneUrl from "../../assets/themes/cinema/summer.jpg";
import autumnSceneUrl from "../../assets/themes/cinema/autumn.jpg";
import winterSceneUrl from "../../assets/themes/cinema/winter.jpg";

type ActiveSeasonSkin = Exclude<WiseThemeSkin, "default">;

const SEASONAL_SCENE_IMAGES: Readonly<Record<ActiveSeasonSkin, string>> = {
  spring: springSceneUrl,
  summer: summerSceneUrl,
  autumn: autumnSceneUrl,
  winter: winterSceneUrl,
};

interface SeasonalSkinPickerProps {
  value: WiseThemeSkin;
  dark: boolean;
  onChange: (skin: WiseThemeSkin) => void;
}

function SeasonEmblem({ skin, color }: { skin: WiseThemeSkin; color: string }) {
  if (skin === "spring") {
    return (
      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
        <path
          d="M8 13.5C5.2 11.2 4.2 8.2 5.4 5.2C6.1 3.6 7.1 2.8 8 4.4C8.9 2.8 9.9 3.6 10.6 5.2C11.8 8.2 10.8 11.2 8 13.5Z"
          stroke={color}
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (skin === "summer") {
    return (
      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
        <path
          d="M2.2 10.2C4.2 8.4 6.2 11.8 8.2 10C10.2 8.2 12 11.4 13.8 9.8"
          stroke={color}
          strokeWidth="1.4"
          strokeLinecap="round"
        />
        <circle cx="11.2" cy="4.6" r="2.1" stroke={color} strokeWidth="1.4" />
      </svg>
    );
  }
  if (skin === "autumn") {
    return (
      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
        <path
          d="M8 13.2V9.8M8 9.8C4.4 9.6 2.8 6.8 3.6 3.8C5.4 4.4 6.8 5.2 8 3.2C9.2 5.2 10.6 4.4 12.4 3.8C13.2 6.8 11.6 9.6 8 9.8Z"
          stroke={color}
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (skin === "winter") {
    return (
      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
        <path
          d="M8 2.2V13.8M3 5.1L13 10.9M13 5.1L3 10.9"
          stroke={color}
          strokeWidth="1.35"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
      <rect x="3" y="3" width="10" height="10" rx="2.5" stroke={color} strokeWidth="1.4" />
    </svg>
  );
}

export function SeasonalSkinPicker({ value, dark, onChange }: SeasonalSkinPickerProps) {
  return (
    <div className="wise-skin-picker-grid" role="radiogroup" aria-label="电影皮肤选择">
      {WISE_THEME_SKINS.map((skinId) => {
        const meta = WISE_THEME_SKIN_META[skinId];
        const palette = appThemePalette(dark, skinId);
        const swatches = dark ? meta.darkSwatches : meta.swatches;
        const active = value === skinId;
        const sceneUrl = skinId === "default" ? null : SEASONAL_SCENE_IMAGES[skinId];

        return (
          <button
            key={skinId}
            type="button"
            role="radio"
            aria-checked={active}
            className={`wise-skin-card${active ? " wise-skin-card--active" : ""}`}
            onClick={() => onChange(skinId)}
          >
            <div className="wise-skin-card__preview wise-skin-card__preview--cinema" aria-hidden="true">
              {sceneUrl ? (
                <>
                  <img
                    src={sceneUrl}
                    alt=""
                    className="wise-skin-card__scene-img"
                    loading="lazy"
                    draggable={false}
                  />
                  <div className="wise-skin-card__scene-scrim" />
                  <span className="wise-skin-card__scene-badge">{meta.filmStock}</span>
                </>
              ) : (
                <>
                  <div
                    className="wise-skin-card__preview-rail"
                    style={{ backgroundColor: palette.siderBg }}
                  />
                  <div
                    className="wise-skin-card__preview-canvas"
                    style={{ backgroundColor: palette.bgContainer }}
                  >
                    <div
                      className="wise-skin-card__preview-line"
                      style={{ width: "74%", backgroundColor: palette.textSecondary }}
                    />
                    <div
                      className="wise-skin-card__preview-line"
                      style={{ width: "52%", backgroundColor: palette.textTertiary }}
                    />
                    <div
                      className="wise-skin-card__preview-pill"
                      style={{ backgroundColor: palette.primary }}
                    />
                  </div>
                </>
              )}
            </div>
            <div className="wise-skin-card__header">
              <span className="wise-theme-skin-menu-item">
                <span className="wise-skin-card__emblem">
                  <SeasonEmblem skin={skinId} color={palette.primary} />
                </span>
                <span className="wise-skin-card__title">{meta.label}</span>
              </span>
              <span className="wise-theme-skin-dots" aria-hidden="true">
                {swatches.map((color, idx) => (
                  <span
                    key={`${skinId}-dot-${idx}`}
                    className="wise-theme-skin-dot"
                    style={{ backgroundColor: color }}
                  />
                ))}
              </span>
            </div>
            <span className="wise-skin-card__desc">{meta.description}</span>
          </button>
        );
      })}
    </div>
  );
}
