import { memo, useEffect, useRef, useState } from "react";
import type { WiseThemeSkin } from "../../constants/appTheme";

interface SeasonalCinemaBackdropProps {
  skin: WiseThemeSkin;
  dark: boolean;
}

/**
 * 皮肤切换时的轻盈胶片转场光幕（不遮挡正文，不干扰左侧栏清晰度）。
 */
export const SeasonalCinemaBackdrop = memo(function SeasonalCinemaBackdrop({
  skin,
}: SeasonalCinemaBackdropProps) {
  const prevSkinRef = useRef<WiseThemeSkin>(skin);
  const [transitionKey, setTransitionKey] = useState(0);

  useEffect(() => {
    if (prevSkinRef.current !== skin && skin !== "default") {
      setTransitionKey((k) => k + 1);
    }
    prevSkinRef.current = skin;
  }, [skin]);

  if (skin === "default" || transitionKey === 0) return null;

  return <div key={transitionKey} className="wise-cinema-transition-sweep" aria-hidden="true" />;
});
