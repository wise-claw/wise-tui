/**
 * Wise 个性化桌面萌宠 —— 「云鸮 / Wisp」（透明底纯 SVG 动效精灵）。
 *
 * 动效编排（可爱 × 专业）：
 * - 分层结构：独立投影层、云朵主体呼吸层（挤压拉伸）、左右耳羽次级微动、双翅飞翔/挥动层、
 *   深藏蓝面罩与视线微巡视层、头顶悬浮 `i`-dot 光点（相位延迟跟随）。
 * - 6 种业务状态：idle（待命呼吸+微巡视）/ working（算力光环+镜片流光+腹灯脉冲）/
 *   permission（双翅提醒+琥珀雷达波+感叹号弹跳）/ done（欢呼弹跳+咖啡热气+星光）/
 *   error（珊瑚红警戒光环+警示眼神+错号徽章）/ sleep（深呼吸蜷缩+低功耗光点+zZ 飘浮）。
 * - 互动反馈：悬停微抬耳迎宾、拖拽侧倾飞翔（banking glide）、摸摸头 Q 弹彩蛋（patting）。
 */

export type WisePetState = "idle" | "working" | "permission" | "done" | "error" | "sleep";

/**
 * 拖动方向：-1 向左滑翔 / 0 静止 / +1 向右滑翔。
 */
export type WisePetDirection = -1 | 0 | 1;

export type WisePetSkin = "royal" | "midnight" | "mint" | "outline";

export type WisePetAccessory = "none" | "glasses" | "coffee" | "headset" | "monocle";

export interface WisePetPrefs {
  skin: WisePetSkin;
  accessory: WisePetAccessory;
  roaming: boolean;
}

export const DEFAULT_WISE_PET_PREFS: WisePetPrefs = {
  skin: "royal",
  accessory: "none",
  roaming: true,
};

export const WISE_PET_SKINS: ReadonlyArray<{
  id: WisePetSkin;
  label: string;
  swatch: string;
}> = [
  { id: "royal", label: "皇家蓝云", swatch: "#2f5ef5" },
  { id: "midnight", label: "午夜墨云", swatch: "#334155" },
  { id: "mint", label: "晴空薄荷", swatch: "#0ea5e9" },
  { id: "outline", label: "极简线稿", swatch: "#e2e8f0" },
];

export const WISE_PET_ACCESSORIES: ReadonlyArray<{
  id: WisePetAccessory;
  label: string;
  shortLabel: string;
}> = [
  { id: "none", label: "无配饰", shortLabel: "无" },
  { id: "glasses", label: "研发眼镜", shortLabel: "镜" },
  { id: "coffee", label: "深夜咖啡", shortLabel: "咖" },
  { id: "headset", label: "监听耳机", shortLabel: "耳" },
  { id: "monocle", label: "审查单片镜", shortLabel: "审" },
];

const VALID_SKINS = new Set<WisePetSkin>(["royal", "midnight", "mint", "outline"]);
const VALID_ACCESSORIES = new Set<WisePetAccessory>(["none", "glasses", "coffee", "headset", "monocle"]);

export function normalizeWisePetPrefs(raw: unknown): WisePetPrefs {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_WISE_PET_PREFS };
  }
  const obj = raw as Record<string, unknown>;
  const skin =
    typeof obj.skin === "string" && VALID_SKINS.has(obj.skin as WisePetSkin)
      ? (obj.skin as WisePetSkin)
      : DEFAULT_WISE_PET_PREFS.skin;
  const accessory =
    typeof obj.accessory === "string" && VALID_ACCESSORIES.has(obj.accessory as WisePetAccessory)
      ? (obj.accessory as WisePetAccessory)
      : DEFAULT_WISE_PET_PREFS.accessory;
  const roaming =
    typeof obj.roaming === "boolean" ? obj.roaming : DEFAULT_WISE_PET_PREFS.roaming;
  return { skin, accessory, roaming };
}

interface SkinPalette {
  bodyTop: string;
  bodyMid: string;
  bodyBottom: string;
  bodyStroke: string;
  bodyStrokeWidth: number;
  wingFill: string;
  wingStroke: string;
  bellyTop: string;
  bellyBottom: string;
  footFill: string;
  maskTop: string;
  maskBottom: string;
  beakFill: string;
  orbIdle: string;
  orbHalo: string;
  blush: string;
  blushHappy: string;
}

const SKIN_PALETTES: Record<WisePetSkin, SkinPalette> = {
  royal: {
    bodyTop: "#6c92ff",
    bodyMid: "#3b6df7",
    bodyBottom: "#254de0",
    bodyStroke: "#1e40af",
    bodyStrokeWidth: 0.9,
    wingFill: "#527eff",
    wingStroke: "#2349d1",
    bellyTop: "#ebf3ff",
    bellyBottom: "#bfd7ff",
    footFill: "#2b57e8",
    maskTop: "#1a2b4c",
    maskBottom: "#0e1930",
    beakFill: "#93c5fd",
    orbIdle: "#e0fff4",
    orbHalo: "#5eead4",
    blush: "#93c5fd",
    blushHappy: "#fda4af",
  },
  midnight: {
    bodyTop: "#475569",
    bodyMid: "#2b3648",
    bodyBottom: "#18202c",
    bodyStroke: "#64748b",
    bodyStrokeWidth: 1,
    wingFill: "#374357",
    wingStroke: "#64748b",
    bellyTop: "#cbd5e1",
    bellyBottom: "#94a3b8",
    footFill: "#1e293b",
    maskTop: "#0f172a",
    maskBottom: "#070b14",
    beakFill: "#7dd3fc",
    orbIdle: "#e2e8f0",
    orbHalo: "#6c92ff",
    blush: "#64748b",
    blushHappy: "#f9a8d4",
  },
  mint: {
    bodyTop: "#7dd3fc",
    bodyMid: "#38bdf8",
    bodyBottom: "#0284c7",
    bodyStroke: "#0369a1",
    bodyStrokeWidth: 0.9,
    wingFill: "#56ccf2",
    wingStroke: "#0284c7",
    bellyTop: "#f0fdf9",
    bellyBottom: "#ccfbf1",
    footFill: "#0284c7",
    maskTop: "#13304a",
    maskBottom: "#0b1d30",
    beakFill: "#a7f3d0",
    orbIdle: "#ecfdf5",
    orbHalo: "#34d399",
    blush: "#a5f3fc",
    blushHappy: "#fda4af",
  },
  outline: {
    bodyTop: "#ffffff",
    bodyMid: "#f8fafc",
    bodyBottom: "#eef2f6",
    bodyStroke: "#2f5ef5",
    bodyStrokeWidth: 2,
    wingFill: "#ffffff",
    wingStroke: "#2f5ef5",
    bellyTop: "#eff6ff",
    bellyBottom: "#dbeafe",
    footFill: "#2f5ef5",
    maskTop: "#1e293b",
    maskBottom: "#0f172a",
    beakFill: "#60a5fa",
    orbIdle: "#ffffff",
    orbHalo: "#2f5ef5",
    blush: "#bfdbfe",
    blushHappy: "#fda4af",
  },
};

export function WisePetSprite({
  className,
  state = "idle",
  direction = 0,
  skin = "royal",
  accessory = "none",
  patting = false,
  dragging = false,
  roaming = false,
}: {
  className?: string;
  state?: WisePetState;
  direction?: WisePetDirection;
  skin?: WisePetSkin;
  accessory?: WisePetAccessory;
  /** 摸摸头 Q 弹庆祝彩蛋态 */
  patting?: boolean;
  /** 拖动移动中（持续悬浮振翅与气流尾迹） */
  dragging?: boolean;
  /** 桌面空闲自主漫步/巡游中 */
  roaming?: boolean;
}) {
  const palette = SKIN_PALETTES[skin] ?? SKIN_PALETTES.royal;
  const isWorking = state === "working";
  const isPermission = state === "permission";
  const isDone = state === "done";
  const isError = state === "error";
  const isSleep = state === "sleep";
  const isHappyEyes = isDone || patting;
  const isMoving = dragging || roaming || direction !== 0;

  const showGlasses = accessory === "glasses" || (isWorking && accessory === "none");
  const showCoffee = accessory === "coffee" || (isDone && accessory === "none");
  const showHeadset = accessory === "headset";
  const showMonocle = accessory === "monocle";

  const orbCoreColor = isError
    ? "#fee2e2"
    : isPermission
      ? "#fef3c7"
      : isWorking || isDone || patting
        ? "#d1fae5"
        : palette.orbIdle;
  const orbHaloColor = isError
    ? "#f87171"
    : isPermission
      ? "#fbbf24"
      : isWorking || isDone || patting
        ? "#34d399"
        : palette.orbHalo;

  const dirClass =
    direction < 0 ? "wise-pet-dir-left" : direction > 0 ? "wise-pet-dir-right" : "";
  const stateClass = `wise-pet-state-${state}`;
  const patClass = patting ? "wise-pet-is-patting" : "";
  const dragClass = dragging ? "wise-pet-is-dragging" : "";
  const roamClass = roaming ? "wise-pet-is-roaming" : "";

  return (
    <svg
      className={`wise-pet-svg ${className ?? ""} ${stateClass} ${dirClass} ${patClass} ${dragClass} ${roamClass}`.trim()}
      viewBox="0 0 88 96"
      width="88"
      height="96"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id="wise-owl-body" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={palette.bodyTop} />
          <stop offset="56%" stopColor={palette.bodyMid} />
          <stop offset="100%" stopColor={palette.bodyBottom} />
        </linearGradient>
        <linearGradient id="wise-owl-belly" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={palette.bellyTop} />
          <stop offset="100%" stopColor={palette.bellyBottom} />
        </linearGradient>
        <linearGradient id="wise-owl-mask" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={palette.maskTop} />
          <stop offset="100%" stopColor={palette.maskBottom} />
        </linearGradient>
        <radialGradient id="wise-owl-orb-glow" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor={orbCoreColor} stopOpacity="1" />
          <stop offset="55%" stopColor={orbHaloColor} stopOpacity="0.6" />
          <stop offset="100%" stopColor={orbHaloColor} stopOpacity="0" />
        </radialGradient>
        <clipPath id="wise-owl-glasses-clip">
          <rect x="27.5" y="35" width="14.5" height="10.2" rx="3.2" />
          <rect x="46" y="35" width="14.5" height="10.2" rx="3.2" />
        </clipPath>
      </defs>

      {/* 独立贴地投影：与主体呼吸反向微缩，拖动离地时轻盈缩小淡出 */}
      <ellipse className="wise-pet-shadow" cx="44" cy="91.5" rx="19" ry="2.6" fill="#0f172a" />

      {/* 移动气流尾迹：拖动/滑翔时浮现轻盈速度线 */}
      {isMoving ? (
        <g className="wise-pet-wind-trails" fill="none" stroke={palette.orbHalo} strokeLinecap="round">
          {direction <= 0 ? (
            <>
              <path className="wise-pet-wind-line wise-pet-wind-line-1" d="M74 37 Q79 37 83 35" strokeWidth="1.5" />
              <path className="wise-pet-wind-line wise-pet-wind-line-2" d="M76 49 Q81 49 85 48" strokeWidth="1.3" />
              <path className="wise-pet-wind-line wise-pet-wind-line-3" d="M73 61 Q78 61 81 60" strokeWidth="1.2" />
            </>
          ) : null}
          {direction >= 0 ? (
            <>
              <path className="wise-pet-wind-line wise-pet-wind-line-1" d="M14 37 Q9 37 5 35" strokeWidth="1.5" />
              <path className="wise-pet-wind-line wise-pet-wind-line-2" d="M12 49 Q7 49 3 48" strokeWidth="1.3" />
              <path className="wise-pet-wind-line wise-pet-wind-line-3" d="M15 61 Q10 61 7 60" strokeWidth="1.2" />
            </>
          ) : null}
        </g>
      ) : null}

      {/* 整体姿态层（承担拖拽侧倾滑翔 banking 与摸摸头 Q 弹挤压） */}
      <g className="wise-pet-rig">
        {/* 头顶悬浮 i-dot 光点：独立相位延迟起伏，permission/error 时发散雷达微环 */}
        <g className="wise-pet-orb">
          {isPermission || isError ? (
            <circle
              className={isError ? "wise-pet-error-ripple" : "wise-pet-alert-ripple"}
              cx="44"
              cy="11"
              r="5"
              fill="none"
              stroke={isError ? "#f87171" : "#fbbf24"}
              strokeWidth="1.4"
            />
          ) : null}
          <circle
            className="wise-pet-orb-halo"
            cx="44"
            cy="11"
            r={isPermission || isError ? 8.2 : 6.8}
            fill="url(#wise-owl-orb-glow)"
            opacity={isSleep ? 0.35 : 0.92}
          />
          <circle
            cx="44"
            cy="11"
            r="2.7"
            fill={orbCoreColor}
            stroke={orbHaloColor}
            strokeWidth="1"
            opacity={isSleep ? 0.55 : 1}
          />
        </g>

        {/* 小脚：待命时稳稳贴地，拖拽时随云鸮滑翔微摆 */}
        <g className="wise-pet-feet">
          <rect className="wise-pet-foot-l" x="30.5" y="81.5" width="9.5" height="9" rx="4.5" fill={palette.footFill} />
          <rect className="wise-pet-foot-r" x="48" y="81.5" width="9.5" height="9" rx="4.5" fill={palette.footFill} />
        </g>

        {/* 呼吸主容器（挤压拉伸 squash & stretch） */}
        <g className="wise-pet-body-group">
          {/* 左/右云朵小翅膀 */}
          <g className="wise-pet-arm-l">
            <path
              d="M19 52 C10 53, 6 61, 10 68 C13 73, 21 71, 22 64 Z"
              fill={palette.wingFill}
              stroke={palette.wingStroke}
              strokeWidth={palette.bodyStrokeWidth}
              strokeLinejoin="round"
            />
          </g>
          <g className="wise-pet-arm-r">
            <path
              d="M69 52 C78 53, 82 61, 78 68 C75 73, 67 71, 66 64 Z"
              fill={palette.wingFill}
              stroke={palette.wingStroke}
              strokeWidth={palette.bodyStrokeWidth}
              strokeLinejoin="round"
            />
          </g>

          {/* 独立猫头鹰左/右耳羽：次级微动（错峰抖耳/悬停竖耳） */}
          <path
            className="wise-pet-ear-l"
            d="M24 31 C21 21, 28 16, 35 23 L33 32 Z"
            fill={palette.bodyTop}
            stroke={palette.bodyStroke}
            strokeWidth={palette.bodyStrokeWidth}
            strokeLinejoin="round"
          />
          <path
            className="wise-pet-ear-r"
            d="M64 31 C67 21, 60 16, 53 23 L55 32 Z"
            fill={palette.bodyTop}
            stroke={palette.bodyStroke}
            strokeWidth={palette.bodyStrokeWidth}
            strokeLinejoin="round"
          />

          {/* 主体云鸮身躯（皇家蓝云朵廓形） */}
          <path
            d="M27 27
               C33 23, 55 23, 61 27
               C68 30.5, 73 39, 71 47
               C76 53, 75 64, 68 71
               C65 81, 56 85, 44 85
               C32 85, 23 81, 20 71
               C13 64, 12 53, 17 47
               C15 39, 20 30.5, 27 27 Z"
            fill="url(#wise-owl-body)"
            stroke={palette.bodyStroke}
            strokeWidth={palette.bodyStrokeWidth}
            strokeLinejoin="round"
          />

          {/* 顶部微高光（柔和体积感，克制不油腻） */}
          <ellipse cx="44" cy="27.5" rx="13" ry="2.2" fill="#ffffff" opacity={skin === "outline" ? 0 : 0.16} />

          {/* 蓬松浅蓝云朵肚皮 */}
          <path
            d="M29 66 C29 57, 36 53, 44 53 C52 53, 59 57, 59 66 C59 76, 52 82, 44 82 C36 82, 29 76, 29 66 Z"
            fill="url(#wise-owl-belly)"
            opacity="0.95"
          />

          {/* Working 腹部极简算力脉冲三点（专业状态指示，未拿咖啡时展示） */}
          {isWorking && !showCoffee ? (
            <g className="wise-pet-belly-dots">
              <circle className="wise-pet-dot wise-pet-dot-1" cx="38.5" cy="70.5" r="1.6" fill="#10b981" />
              <circle className="wise-pet-dot wise-pet-dot-2" cx="44" cy="70.5" r="1.6" fill="#10b981" />
              <circle className="wise-pet-dot wise-pet-dot-3" cx="49.5" cy="70.5" r="1.6" fill="#10b981" />
            </g>
          ) : null}

          {/* 监听耳机配饰 */}
          {showHeadset ? (
            <g className="wise-pet-accessory-headset">
              <path
                d="M17 44 C17 24, 30 18, 44 18 C58 18, 71 24, 71 44"
                fill="none"
                stroke="#1e293b"
                strokeWidth="3.2"
                strokeLinecap="round"
              />
              <rect x="12.5" y="39" width="6.5" height="13" rx="3.2" fill="#0f172a" stroke="#6c92ff" strokeWidth="1" />
              <rect x="69" y="39" width="6.5" height="13" rx="3.2" fill="#0f172a" stroke="#6c92ff" strokeWidth="1" />
              <circle className="wise-pet-headset-led" cx="15.75" cy="45.5" r="1.4" fill="#34d399" />
              <circle className="wise-pet-headset-led" cx="72.25" cy="45.5" r="1.4" fill="#34d399" />
            </g>
          ) : null}

          {/* 头部表情区 */}
          <g className="wise-pet-head-group">
            {/* 深藏蓝猫头鹰眼罩面具 */}
            <path
              d="M24 38
                 C24 31, 31 28, 38 30
                 C41 31, 43 32.8, 44 32.8
                 C45 32.8, 47 31, 50 30
                 C57 28, 64 31, 64 38
                 C64 46.5, 56 50.5, 44 50.5
                 C32 50.5, 24 46.5, 24 38 Z"
              fill="url(#wise-owl-mask)"
            />

            {/* 腮红微光（开心/摸头时更暖亮） */}
            <ellipse
              className="wise-pet-blush"
              cx="28.5"
              cy="44.2"
              rx="3"
              ry="1.6"
              fill={isHappyEyes ? palette.blushHappy : palette.blush}
              opacity={isHappyEyes ? 0.58 : 0.28}
            />
            <ellipse
              className="wise-pet-blush"
              cx="59.5"
              cy="44.2"
              rx="3"
              ry="1.6"
              fill={isHappyEyes ? palette.blushHappy : palette.blush}
              opacity={isHappyEyes ? 0.58 : 0.28}
            />

            {/* 眼睛组（承担自然双眨眼与视线微巡视） */}
            <g className="wise-pet-eyes">
              {isHappyEyes ? (
                <>
                  {/* Done / Patting：弯月笑眼 ^ ^ */}
                  <path
                    d="M30.5 41.2 Q35 35.4 39.5 41.2"
                    fill="none"
                    stroke="#93c5fd"
                    strokeWidth="2.3"
                    strokeLinecap="round"
                  />
                  <path
                    d="M48.5 41.2 Q53 35.4 57.5 41.2"
                    fill="none"
                    stroke="#93c5fd"
                    strokeWidth="2.3"
                    strokeLinecap="round"
                  />
                </>
              ) : isWorking ? (
                <>
                  {/* Working：青绿双反向 HUD 算力环 + 专注瞳孔 */}
                  <circle
                    cx="35"
                    cy="40"
                    r="5.6"
                    fill="none"
                    stroke="#34d399"
                    strokeOpacity="0.88"
                    strokeWidth="1.35"
                    strokeDasharray="3.2 2.4"
                  >
                    <animateTransform
                      attributeName="transform"
                      type="rotate"
                      from="0 35 40"
                      to="360 35 40"
                      dur="2s"
                      repeatCount="indefinite"
                    />
                  </circle>
                  <circle
                    cx="53"
                    cy="40"
                    r="5.6"
                    fill="none"
                    stroke="#34d399"
                    strokeOpacity="0.88"
                    strokeWidth="1.35"
                    strokeDasharray="3.2 2.4"
                  >
                    <animateTransform
                      attributeName="transform"
                      type="rotate"
                      from="360 53 40"
                      to="0 53 40"
                      dur="2s"
                      repeatCount="indefinite"
                    />
                  </circle>
                  <g className="wise-pet-pupils">
                    <circle cx="35" cy="40" r="3.1" fill="#0b1528" />
                    <circle cx="53" cy="40" r="3.1" fill="#0b1528" />
                    <circle cx="35.9" cy="39" r="1.25" fill="#7ef0c3" />
                    <circle cx="53.9" cy="39" r="1.25" fill="#7ef0c3" />
                  </g>
                </>
              ) : isPermission ? (
                <>
                  {/* Permission：琥珀金高亮大眼 */}
                  <circle cx="35" cy="40" r="5.5" fill="#451a03" stroke="#fbbf24" strokeWidth="1.3" />
                  <circle cx="53" cy="40" r="5.5" fill="#451a03" stroke="#fbbf24" strokeWidth="1.3" />
                  <g className="wise-pet-pupils">
                    <circle cx="35" cy="40" r="3.1" fill="#fbbf24" />
                    <circle cx="53" cy="40" r="3.1" fill="#fbbf24" />
                    <circle cx="36.4" cy="38.4" r="1.25" fill="#ffffff" />
                    <circle cx="54.4" cy="38.4" r="1.25" fill="#ffffff" />
                  </g>
                </>
              ) : isError ? (
                <>
                  {/* Error：珊瑚红警示叉眼 × × */}
                  <circle cx="35" cy="40" r="5.4" fill="#450a0a" stroke="#f87171" strokeWidth="1.25" />
                  <circle cx="53" cy="40" r="5.4" fill="#450a0a" stroke="#f87171" strokeWidth="1.25" />
                  <path
                    d="M32.3 37.3 L37.7 42.7 M37.7 37.3 L32.3 42.7"
                    fill="none"
                    stroke="#fca5a5"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                  />
                  <path
                    d="M50.3 37.3 L55.7 42.7 M55.7 37.3 L50.3 42.7"
                    fill="none"
                    stroke="#fca5a5"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                  />
                </>
              ) : isSleep ? (
                <>
                  {/* Sleep：安睡弯闭眼 u u */}
                  <path
                    d="M30.5 40.5 Q35 44.2 39.5 40.5"
                    fill="none"
                    stroke="#94a3b8"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                  />
                  <path
                    d="M48.5 40.5 Q53 44.2 57.5 40.5"
                    fill="none"
                    stroke="#94a3b8"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                  />
                </>
              ) : (
                <>
                  {/* Idle：清澈大眼 + 独立瞳孔微巡视 + 双高光 */}
                  <circle cx="35" cy="40" r="5.2" fill="#091224" stroke="#60a5fa" strokeWidth="0.9" strokeOpacity="0.6" />
                  <circle cx="53" cy="40" r="5.2" fill="#091224" stroke="#60a5fa" strokeWidth="0.9" strokeOpacity="0.6" />
                  <g className="wise-pet-pupils wise-pet-pupils-glance">
                    <circle cx="36.6" cy="38.2" r="1.75" fill="#ffffff" />
                    <circle cx="54.6" cy="38.2" r="1.75" fill="#ffffff" />
                    <circle cx="33.5" cy="41.8" r="0.85" fill="#bfdbfe" opacity="0.85" />
                    <circle cx="51.5" cy="41.8" r="0.85" fill="#bfdbfe" opacity="0.85" />
                  </g>
                </>
              )}
            </g>

            {/* 小猫头鹰喙 */}
            <path
              className="wise-pet-beak"
              d="M42 43.2 L46 43.2 L44 46.8 Z"
              fill={isError ? "#f87171" : isPermission ? "#fbbf24" : palette.beakFill}
              stroke={isError ? "#ef4444" : isPermission ? "#f59e0b" : palette.beakFill}
              strokeWidth="0.8"
              strokeLinejoin="round"
            />

            {/* 研发眼镜配饰（带专业斜向镜片流光扫过） */}
            {showGlasses ? (
              <g className="wise-pet-accessory-glasses">
                <rect
                  x="27.5"
                  y="35"
                  width="14.5"
                  height="10.2"
                  rx="3.2"
                  fill="#34d399"
                  fillOpacity="0.11"
                  stroke="#0f172a"
                  strokeWidth="1.9"
                />
                <rect
                  x="46"
                  y="35"
                  width="14.5"
                  height="10.2"
                  rx="3.2"
                  fill="#34d399"
                  fillOpacity="0.11"
                  stroke="#0f172a"
                  strokeWidth="1.9"
                />
                <line x1="42" y1="39.5" x2="46" y2="39.5" stroke="#0f172a" strokeWidth="1.8" />
                <g clipPath="url(#wise-owl-glasses-clip)">
                  <rect
                    className="wise-pet-glasses-sheen"
                    x="18"
                    y="32"
                    width="5.5"
                    height="18"
                    fill="#ffffff"
                    opacity="0.45"
                    transform="skewX(-22)"
                  />
                </g>
              </g>
            ) : null}

            {/* Code Review 单片放大镜配饰 */}
            {showMonocle ? (
              <g className="wise-pet-accessory-monocle">
                <circle
                  cx="53"
                  cy="40"
                  r="6.6"
                  fill="#fef08a"
                  fillOpacity="0.14"
                  stroke="#fbbf24"
                  strokeWidth="1.6"
                />
                <path d="M59.5 41.5 Q62 47 59 53" fill="none" stroke="#fbbf24" strokeWidth="1.1" strokeLinecap="round" />
              </g>
            ) : null}
          </g>

          {/* 深夜咖啡杯配饰（带袅袅热气动效） */}
          {showCoffee ? (
            <g className="wise-pet-accessory-coffee" transform="translate(36.5 60)">
              <path
                className="wise-pet-coffee-steam wise-pet-coffee-steam-1"
                d="M5.2 -0.5 C4.2 -2.8, 6.4 -4.4, 5.4 -6.8"
                fill="none"
                stroke="#ffffff"
                strokeWidth="1.15"
                strokeLinecap="round"
              />
              <path
                className="wise-pet-coffee-steam wise-pet-coffee-steam-2"
                d="M9.6 -0.8 C8.6 -3.2, 10.8 -4.8, 9.8 -7.2"
                fill="none"
                stroke="#ffffff"
                strokeWidth="1.15"
                strokeLinecap="round"
              />
              <rect x="1.5" y="2.5" width="12" height="14" rx="2.5" fill="#f8fafc" stroke="#cbd5e1" strokeWidth="0.9" />
              <rect x="1.5" y="6.8" width="12" height="5.4" rx="1" fill="#b45309" />
              <rect x="0.5" y="0.6" width="14" height="2.8" rx="1.2" fill="#475569" />
              <circle cx="7.5" cy="9.5" r="1.4" fill="#fef3c7" opacity="0.92" />
            </g>
          ) : null}

          {/* Working 专业遥测环绕轨迹 */}
          {isWorking ? (
            <ellipse
              className="wise-pet-work-orbit"
              cx="44"
              cy="40"
              rx="35"
              ry="6.8"
              fill="none"
              stroke="#34d399"
              strokeWidth="1.35"
              strokeDasharray="18 10 6 10"
              opacity="0.78"
              transform="rotate(-8 44 40)"
            >
              <animate attributeName="stroke-dashoffset" from="0" to="44" dur="1.6s" repeatCount="indefinite" />
            </ellipse>
          ) : null}

          {/* Permission 顶部琥珀感叹号弹跳气泡 */}
          {isPermission ? (
            <g className="wise-pet-alert-badge" transform="translate(71 14)">
              <circle r="7.5" fill="#fbbf24" stroke="#ffffff" strokeWidth="1.5" />
              <text
                x="0"
                y="3.3"
                textAnchor="middle"
                fontFamily="system-ui, sans-serif"
                fontSize="9.5"
                fontWeight="800"
                fill="#ffffff"
              >
                !
              </text>
            </g>
          ) : null}

          {/* Error 顶部珊瑚红异常徽章 */}
          {isError ? (
            <g className="wise-pet-error-badge" transform="translate(71 14)">
              <circle r="7.5" fill="#ef4444" stroke="#ffffff" strokeWidth="1.5" />
              <path
                d="M-2.7 -2.7 L2.7 2.7 M2.7 -2.7 L-2.7 2.7"
                fill="none"
                stroke="#ffffff"
                strokeWidth="1.8"
                strokeLinecap="round"
              />
            </g>
          ) : null}

          {/* Done 错峰青绿星光 */}
          {isDone ? (
            <g className="wise-pet-sparkles">
              <path
                className="wise-pet-star wise-pet-star-1"
                d="M12 29 L13.4 25.5 L14.8 29 L18.3 30.4 L14.8 31.8 L13.4 35.3 L12 31.8 L8.5 30.4 Z"
                fill="#34d399"
              />
              <path
                className="wise-pet-star wise-pet-star-2"
                d="M74 26 L75.1 23.2 L76.2 26 L79 27.1 L76.2 28.2 L75.1 31 L74 28.2 L71.2 27.1 Z"
                fill="#34d399"
              />
              <circle className="wise-pet-star wise-pet-star-3" cx="77" cy="39" r="1.7" fill="#7ef0c3" />
            </g>
          ) : null}

          {/* Patting 摸摸头喜悦火花彩蛋 */}
          {patting ? (
            <g className="wise-pet-pat-burst">
              <path
                className="wise-pet-pat-heart"
                d="M44 19.8 C44 18.2, 41.6 17.6, 41.6 19.3 C41.6 20.6, 44 22.1, 44 22.1 C44 22.1, 46.4 20.6, 46.4 19.3 C46.4 17.6, 44 18.2, 44 19.8 Z"
                fill="#fb7185"
              />
              <circle className="wise-pet-pat-spark-l" cx="20" cy="24" r="1.8" fill="#34d399" />
              <circle className="wise-pet-pat-spark-r" cx="68" cy="24" r="1.8" fill="#60a5fa" />
            </g>
          ) : null}

          {/* Sleep 错峰飘浮 zZ */}
          {isSleep ? (
            <g className="wise-pet-sleep-z">
              <text className="wise-pet-z-small" x="63" y="26" fontFamily="system-ui, sans-serif" fontSize="8" fontWeight="700" fill="#94a3b8">
                z
              </text>
              <text className="wise-pet-z-large" x="70.5" y="18" fontFamily="system-ui, sans-serif" fontSize="10.5" fontWeight="700" fill="#64748b">
                Z
              </text>
            </g>
          ) : null}
        </g>
      </g>
    </svg>
  );
}
