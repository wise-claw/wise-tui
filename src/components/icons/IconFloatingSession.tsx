/** 浮窗会话：主框内右下角独立悬浮窗，与顶部 HUD 图标保持同一描边规范。 */
export function IconFloatingSession() {
  return (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="2.5" stroke="currentColor" strokeWidth="1.8" />
      <rect
        x="11"
        y="11"
        width="8"
        height="6.5"
        rx="1.5"
        stroke="currentColor"
        strokeWidth="1.7"
        fill="currentColor"
        fillOpacity="0.14"
      />
    </svg>
  );
}
