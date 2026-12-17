import { memo, useCallback, useEffect, useRef } from "react";
import { WISE_THEME_SKIN_META, type WiseThemeSkin } from "../../constants/appTheme";
import springSceneUrl from "../../assets/themes/cinema/spring.jpg";
import summerSceneUrl from "../../assets/themes/cinema/summer.jpg";
import autumnSceneUrl from "../../assets/themes/cinema/autumn.jpg";
import winterSceneUrl from "../../assets/themes/cinema/winter.jpg";

type ActiveSeasonSkin = Exclude<WiseThemeSkin, "default">;

export const SEASONAL_SCENE_IMAGES: Readonly<Record<ActiveSeasonSkin, string>> = {
  spring: springSceneUrl,
  summer: summerSceneUrl,
  autumn: autumnSceneUrl,
  winter: winterSceneUrl,
};

interface ShootingStar {
  x: number;
  y: number;
  vx: number;
  vy: number;
  length: number;
  life: number;
  maxLife: number;
  color: string;
}

interface BurstSpark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  life: number;
  maxLife: number;
  color: string;
}

interface TwinkleStar {
  x: number;
  y: number;
  r: number;
  phase: number;
  speed: number;
}

const SEASON_STAR_COLORS: Readonly<Record<ActiveSeasonSkin, readonly string[]>> = {
  spring: ["#ffd6e7", "#ffe8b8", "#ffffff"],
  summer: ["#9ef4ff", "#ffd494", "#ffffff"],
  autumn: ["#ffd280", "#ff9d6e", "#fff4dc"],
  winter: ["#b8e4ff", "#9cf2ea", "#ffffff"],
};

interface SeasonalChatStageProps {
  skin: WiseThemeSkin;
  isEmpty: boolean;
}

/**
 * Hermes Desktop 风格的交互式电影场景层：
 * - 空会话（新建会话）时：在主画布呈现完整高清新海诚风四季全景插画 + 星空闪烁 + 点击天空触发流星/星火。
 * - 有消息对话时：阅读区保持 100% 纯净锐利实底，仅在底部输入框下方柔和透出地平线风景剪影。
 */
export const SeasonalChatStage = memo(function SeasonalChatStage({
  skin,
  isEmpty,
}: SeasonalChatStageProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const starsRef = useRef<ShootingStar[]>([]);
  const sparksRef = useRef<BurstSpark[]>([]);

  const launchSkyEvent = useCallback(
    (clientX: number, clientY: number) => {
      if (skin === "default") return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const x = clientX - rect.left;
      const y = clientY - rect.top;
      const palette = SEASON_STAR_COLORS[skin];

      // Launch a crisp shooting star starting near the clicked sky point
      const angle = (skin === "summer" ? 0.28 : 0.34) + (Math.random() - 0.5) * 0.16;
      const speed = 9.5 + Math.random() * 4.5;
      starsRef.current.push({
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        length: 75 + Math.random() * 55,
        life: 0,
        maxLife: 34 + Math.random() * 16,
        color: palette[Math.floor(Math.random() * palette.length)],
      });

      // Delicate pinpoint sparkle burst at tap location
      for (let i = 0; i < 14; i++) {
        const a = (Math.PI * 2 * i) / 14 + (Math.random() - 0.5) * 0.28;
        const sp = 0.8 + Math.random() * 2.4;
        sparksRef.current.push({
          x,
          y,
          vx: Math.cos(a) * sp,
          vy: Math.sin(a) * sp,
          size: 1.2 + Math.random() * 1.8,
          life: 0,
          maxLife: 28 + Math.random() * 18,
          color: palette[i % palette.length],
        });
      }
    },
    [skin],
  );

  useEffect(() => {
    if (skin === "default" || !isEmpty) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    let width = canvas.clientWidth || window.innerWidth;
    let height = canvas.clientHeight || window.innerHeight;
    let rafId = 0;
    let hidden = document.hidden;
    let autoMeteorCountdown = 150;

    const resize = () => {
      const parent = canvas.parentElement;
      width = parent?.clientWidth || window.innerWidth;
      height = parent?.clientHeight || window.innerHeight;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();

    const twinkles: TwinkleStar[] = Array.from({ length: 34 }, () => ({
      x: Math.random() * width,
      y: Math.random() * height * 0.52,
      r: 0.7 + Math.random() * 1.35,
      phase: Math.random() * Math.PI * 2,
      speed: 0.02 + Math.random() * 0.03,
    }));

    const drawFrame = (animate: boolean) => {
      ctx.clearRect(0, 0, width, height);

      // 1. Crisp pinpoint twinkling sky stars
      for (let i = 0; i < twinkles.length; i++) {
        const st = twinkles[i];
        if (animate) st.phase += st.speed;
        const alpha = 0.25 + 0.65 * Math.abs(Math.sin(st.phase));
        ctx.fillStyle = `rgba(255, 255, 255, ${alpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(st.x, st.y, st.r, 0, Math.PI * 2);
        ctx.fill();
      }

      if (!animate) return;

      // Occasional serene ambient shooting star
      autoMeteorCountdown -= 1;
      if (autoMeteorCountdown <= 0) {
        autoMeteorCountdown = 260 + Math.floor(Math.random() * 240);
        const palette = SEASON_STAR_COLORS[skin];
        starsRef.current.push({
          x: width * (0.2 + Math.random() * 0.55),
          y: height * (0.06 + Math.random() * 0.2),
          vx: 8.5 + Math.random() * 3.5,
          vy: 2.8 + Math.random() * 1.8,
          length: 70 + Math.random() * 50,
          life: 0,
          maxLife: 38,
          color: palette[0],
        });
      }

      // 2. Active shooting stars
      const nextStars: ShootingStar[] = [];
      for (let i = 0; i < starsRef.current.length; i++) {
        const s = starsRef.current[i];
        s.x += s.vx;
        s.y += s.vy;
        s.life += 1;
        if (s.life >= s.maxLife) continue;
        nextStars.push(s);

        const progress = s.life / s.maxLife;
        const alpha = Math.sin(progress * Math.PI);
        const norm = Math.hypot(s.vx, s.vy) || 1;
        const tx = s.x - (s.vx / norm) * s.length;
        const ty = s.y - (s.vy / norm) * s.length;

        const grad = ctx.createLinearGradient(s.x, s.y, tx, ty);
        grad.addColorStop(0, `rgba(255, 255, 255, ${(alpha * 0.95).toFixed(3)})`);
        grad.addColorStop(0.35, s.color);
        grad.addColorStop(1, "rgba(255, 255, 255, 0)");

        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.strokeStyle = grad;
        ctx.lineWidth = 1.8;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(s.x, s.y);
        ctx.lineTo(tx, ty);
        ctx.stroke();

        // Crisp diamond star head
        ctx.fillStyle = "#ffffff";
        ctx.beginPath();
        ctx.arc(s.x, s.y, 1.8, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
      starsRef.current = nextStars;

      // 3. Tap burst sparks
      const nextSparks: BurstSpark[] = [];
      for (let i = 0; i < sparksRef.current.length; i++) {
        const sp = sparksRef.current[i];
        sp.x += sp.vx;
        sp.y += sp.vy;
        sp.vx *= 0.96;
        sp.vy *= 0.96;
        sp.life += 1;
        if (sp.life >= sp.maxLife) continue;
        nextSparks.push(sp);

        const alpha = 1 - sp.life / sp.maxLife;
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.fillStyle = sp.color;
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, sp.size * alpha, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
      sparksRef.current = nextSparks;
    };

    if (reducedMotion) {
      drawFrame(false);
    } else {
      const tick = () => {
        if (!hidden) drawFrame(true);
        rafId = window.requestAnimationFrame(tick);
      };
      rafId = window.requestAnimationFrame(tick);
    }

    const onVisibility = () => {
      hidden = document.hidden;
    };
    const resizeObserver =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
    if (canvas.parentElement && resizeObserver) {
      resizeObserver.observe(canvas.parentElement);
    }
    window.addEventListener("resize", resize, { passive: true });
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      window.removeEventListener("resize", resize);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [skin, isEmpty]);

  if (skin === "default" || !isEmpty) return null;

  const sceneUrl = SEASONAL_SCENE_IMAGES[skin];

  return (
    <div
      className={`wise-cinema-stage wise-cinema-stage--${skin} wise-cinema-stage--empty`}
      onClick={(event) => {
        launchSkyEvent(event.clientX, event.clientY);
      }}
      aria-hidden="true"
    >
      <div
        className="wise-cinema-stage__art"
        style={{ backgroundImage: `url(${sceneUrl})` }}
      />
      <div className="wise-cinema-stage__scrim" />
      <canvas ref={canvasRef} className="wise-cinema-stage__sky-canvas" />
    </div>
  );
});

/**
 * 进行中对话底部输入区的高协调度电影地平线层：
 * 严格收束在 `.app-claude-chat-bottom` 内，绝不向上侵占或裁切消息列表/表格行；
 * 浅色模式下自动调成高调清透水彩画幅与纯白界面同明度融合，深色模式下呈现深邃夜景光影。
 */
export const SeasonalComposerHorizon = memo(function SeasonalComposerHorizon({
  skin,
  active,
}: {
  skin: WiseThemeSkin;
  active: boolean;
}) {
  if (skin === "default" || !active) return null;
  const sceneUrl = SEASONAL_SCENE_IMAGES[skin];
  return (
    <div
      className={`wise-composer-horizon wise-composer-horizon--${skin}`}
      aria-hidden="true"
    >
      <div
        className="wise-composer-horizon__art"
        style={{ backgroundImage: `url(${sceneUrl})` }}
      />
      <div className="wise-composer-horizon__veil" />
    </div>
  );
});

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
