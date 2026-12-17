import { memo } from "react";
import { WISE_THEME_SKIN_META, type WiseThemeSkin } from "../../constants/appTheme";

/**
 * Hermes Desktop 风格的输入栏顶部星轨与季节微饰（Composer Crown）：
 * 紧贴输入卡上缘，以 1px 精致星轨线条 + 菱形锚点 + 季节微图形勾勒高级电影仪式感。
 */
export const SeasonalComposerCrown = memo(function SeasonalComposerCrown({
  skin,
}: {
  skin: WiseThemeSkin;
}) {
  if (skin === "default") return null;
  const meta = WISE_THEME_SKIN_META[skin];

  return (
    <div className={`wise-composer-crown wise-composer-crown--${skin}`} aria-hidden="true">
      <div className="wise-composer-crown__left">
        <span className="wise-composer-crown__diamond" />
        <span className="wise-composer-crown__badge">{meta.label}</span>
        <span className="wise-composer-crown__film">{meta.filmStock}</span>
      </div>
      <div className="wise-composer-crown__constellation">
        <span className="wise-composer-crown__line" />
        <svg
          className="wise-composer-crown__ornament"
          viewBox="0 0 120 22"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
        >
          {skin === "spring" ? (
            <>
              <path d="M6 16C28 15 52 10 82 14C96 16 108 13 116 10" stroke="currentColor" strokeWidth="1" opacity="0.5" />
              <path d="M36 12C33 8 36 4 40 6C41 9 39 12 36 12Z" fill="currentColor" opacity="0.88" />
              <path d="M58 9C56 5 60 2 63 5C64 8 61 10 58 9Z" fill="currentColor" opacity="0.72" />
              <path d="M84 14C81 10 85 7 89 9C90 12 87 14 84 14Z" fill="currentColor" opacity="0.82" />
              <circle cx="102" cy="11" r="1.5" fill="currentColor" />
            </>
          ) : skin === "summer" ? (
            <>
              <path d="M4 15C22 9 38 19 58 13C78 7 96 17 116 11" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" opacity="0.65" />
              <path d="M46 6L47.2 9L50 10L47.2 11L46 14L44.8 11L42 10L44.8 9Z" fill="currentColor" opacity="0.92" />
              <circle cx="78" cy="8" r="2.2" stroke="currentColor" strokeWidth="1" opacity="0.78" />
              <circle cx="96" cy="12" r="1.4" fill="currentColor" opacity="0.85" />
            </>
          ) : skin === "autumn" ? (
            <>
              <path d="M6 15C30 16 56 9 86 14C98 16 108 12 116 9" stroke="currentColor" strokeWidth="1" opacity="0.52" />
              <path d="M38 13L35 7L40 9L43 5L44 10L48 11L42 14Z" fill="currentColor" opacity="0.9" />
              <path d="M68 11L66 5L71 8L74 4L75 9L79 10L73 12Z" fill="currentColor" opacity="0.78" />
              <circle cx="96" cy="12" r="1.6" fill="currentColor" opacity="0.88" />
            </>
          ) : (
            <>
              <path d="M8 14L38 8L68 13L96 6L114 11" stroke="currentColor" strokeWidth="0.9" strokeDasharray="2 2" opacity="0.55" />
              <path d="M38 4V12M34 8H42M35.5 5.5L40.5 10.5M40.5 5.5L35.5 10.5" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
              <circle cx="68" cy="13" r="1.8" fill="currentColor" />
              <path d="M96 2.5V9.5M92.5 6H99.5" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />
            </>
          )}
        </svg>
        <span className="wise-composer-crown__diamond" />
      </div>
    </div>
  );
});
