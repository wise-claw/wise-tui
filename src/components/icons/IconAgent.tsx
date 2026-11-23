import type { HTMLAttributes } from "react";

export interface IconAgentProps extends HTMLAttributes<HTMLSpanElement> {
  spin?: boolean;
}

/** 全局智能体 / Bot 图标：圆润天线机器人轮廓 + 胶囊双眼，兼容 Ant Design `.anticon` 尺寸与颜色继承。 */
export function IconAgent({ spin = false, className, ...rest }: IconAgentProps) {
  const mergedClassName = [
    "anticon",
    "anticon-agent",
    spin ? "anticon-spin" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <span role="img" aria-label="agent" className={mergedClassName} {...rest}>
      <svg
        viewBox="0 0 24 24"
        width="1em"
        height="1em"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
        focusable="false"
      >
        <circle cx="12" cy="3.8" r="1.5" fill="currentColor" />
        <path
          d="M12 5.3V8.2"
          stroke="currentColor"
          strokeWidth="1.85"
          strokeLinecap="round"
        />
        <rect
          x="4"
          y="8.2"
          width="16"
          height="12.6"
          rx="4.6"
          stroke="currentColor"
          strokeWidth="1.85"
          strokeLinejoin="round"
        />
        <path
          d="M1.85 14.5H4M20 14.5H22.15"
          stroke="currentColor"
          strokeWidth="1.85"
          strokeLinecap="round"
        />
        <rect x="8.2" y="12.5" width="2.1" height="4" rx="1.05" fill="currentColor" />
        <rect x="13.7" y="12.5" width="2.1" height="4" rx="1.05" fill="currentColor" />
      </svg>
    </span>
  );
}
