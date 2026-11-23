import { memo } from "react";
import type { BotAvatarStyle } from "../../types/collaboration";

export interface BotAvatarProps {
  style?: BotAvatarStyle | string | null;
  color?: string | null;
  size?: number;
  className?: string;
}

const DEFAULT_COLOR = "#f59e0b";

export const BotAvatar = memo(function BotAvatar({
  style = "mascot",
  color,
  size = 32,
  className = "",
}: BotAvatarProps) {
  const baseColor = color?.trim() || DEFAULT_COLOR;

  if (style === "blob") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 48 48"
        fill="none"
        className={`bot-avatar-svg ${className}`.trim()}
        aria-hidden="true"
      >
        <circle cx="24" cy="24" r="21" fill={baseColor} />
        <ellipse
          cx="18"
          cy="14"
          rx="10"
          ry="5"
          transform="rotate(-18 18 14)"
          fill="#ffffff"
          fillOpacity="0.22"
        />
        <rect
          x="17"
          y="19"
          width="4.4"
          height="9.5"
          rx="2.2"
          transform="rotate(-8 19.2 23.75)"
          fill="#ffffff"
        />
        <rect
          x="26.5"
          y="18.5"
          width="4.4"
          height="9.5"
          rx="2.2"
          transform="rotate(-8 28.7 23.25)"
          fill="#ffffff"
        />
      </svg>
    );
  }

  if (style === "pixel") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 48 48"
        fill="none"
        className={`bot-avatar-svg ${className}`.trim()}
        aria-hidden="true"
      >
        <rect x="9" y="13" width="30" height="24" rx="7" fill={baseColor} />
        <rect x="6" y="21" width="4" height="10" rx="2" fill={baseColor} fillOpacity="0.82" />
        <rect x="38" y="21" width="4" height="10" rx="2" fill={baseColor} fillOpacity="0.82" />
        <rect x="15" y="36" width="6" height="5" rx="2" fill={baseColor} fillOpacity="0.88" />
        <rect x="27" y="36" width="6" height="5" rx="2" fill={baseColor} fillOpacity="0.88" />
        <rect x="19" y="7" width="10" height="5" rx="2.5" fill={baseColor} fillOpacity="0.72" />
        <rect x="17" y="21" width="3.8" height="5.5" rx="1.5" fill="#1f2328" />
        <rect x="27.2" y="21" width="3.8" height="5.5" rx="1.5" fill="#1f2328" />
        <rect x="18" y="22" width="1.3" height="1.6" rx="0.5" fill="#ffffff" />
        <rect x="28.2" y="22" width="1.3" height="1.6" rx="0.5" fill="#ffffff" />
        <rect x="21.5" y="28.5" width="5" height="2" rx="1" fill="#1f2328" fillOpacity="0.5" />
      </svg>
    );
  }

  if (style === "spark") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 48 48"
        fill="none"
        className={`bot-avatar-svg ${className}`.trim()}
        aria-hidden="true"
      >
        <rect x="5" y="5" width="38" height="38" rx="13" fill={baseColor} />
        <path
          d="M24 10L27.8 20.2L38 24L27.8 27.8L24 38L20.2 27.8L10 24L20.2 20.2L24 10Z"
          fill="#ffffff"
          fillOpacity="0.92"
        />
        <circle cx="24" cy="24" r="3.5" fill={baseColor} />
      </svg>
    );
  }

  if (style === "orb") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 48 48"
        fill="none"
        className={`bot-avatar-svg ${className}`.trim()}
        aria-hidden="true"
      >
        <circle cx="24" cy="24" r="20" fill={baseColor} />
        <circle cx="24" cy="24" r="14" fill="#ffffff" fillOpacity="0.16" />
        <circle cx="19" cy="22" r="3" fill="#ffffff" />
        <circle cx="29" cy="22" r="3" fill="#ffffff" />
        <path
          d="M19.5 30.2C21 31.8 27 31.8 28.5 30.2"
          stroke="#ffffff"
          strokeWidth="2.4"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  // Default: "mascot"
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      fill="none"
      className={`bot-avatar-svg ${className}`.trim()}
      aria-hidden="true"
    >
      <rect x="7" y="11" width="34" height="29" rx="11" fill={baseColor} />
      <circle cx="24" cy="8" r="3" fill={baseColor} />
      <rect x="13" y="18" width="22" height="13" rx="6.5" fill="#18181b" fillOpacity="0.78" />
      <circle cx="19.5" cy="24.5" r="2.4" fill="#ffffff" />
      <circle cx="28.5" cy="24.5" r="2.4" fill="#ffffff" />
      <path
        d="M21 34.5C22.4 35.8 25.6 35.8 27 34.5"
        stroke="#ffffff"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeOpacity="0.88"
      />
    </svg>
  );
});
