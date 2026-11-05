import { useEffect, useRef, useState } from "react";

/** Reveal a bounded slice per frame without splitting UTF-16 surrogate pairs. */
export function nextStreamingText(current: string, target: string): string {
  if (!target.startsWith(current)) return target;
  const remaining = target.length - current.length;
  if (remaining <= 0) return target;
  // Catch up quickly after large bursts, while keeping short bursts visible over a few frames.
  let end = Math.min(target.length, current.length + Math.max(2, Math.ceil(remaining / 5)));
  const previous = target.charCodeAt(end - 1);
  const next = target.charCodeAt(end);
  if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end++;
  return target.slice(0, end);
}

/** Smooth only updates to the active stream; history and completed output remain immediate. */
export function useSmoothStreamingText(text: string, streaming: boolean): string {
  const [shown, setShown] = useState(text);
  const shownRef = useRef(text);
  const targetRef = useRef(text);
  const rafRef = useRef<number | null>(null);
  const lastFrameRef = useRef(0);
  const motionRef = useRef(false);

  useEffect(() => {
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const update = () => { motionRef.current = Boolean(media?.matches); };
    update();
    media?.addEventListener?.("change", update);
    return () => media?.removeEventListener?.("change", update);
  }, []);

  useEffect(() => {
    targetRef.current = text;
    if (!streaming || motionRef.current || !text.startsWith(shownRef.current)) {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      shownRef.current = text;
      setShown(text);
      return;
    }
    if (text === shownRef.current || rafRef.current !== null) return;
    const tick = (now: number) => {
      rafRef.current = null;
      if (motionRef.current) {
        shownRef.current = targetRef.current;
      } else if (now - lastFrameRef.current >= 30) {
        shownRef.current = nextStreamingText(shownRef.current, targetRef.current);
        lastFrameRef.current = now;
      }
      setShown(shownRef.current);
      if (shownRef.current !== targetRef.current) rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [text, streaming]);

  useEffect(() => () => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
  }, []);

  // Never show text from an earlier replacement or hold back a completed response.
  return !streaming || motionRef.current || !text.startsWith(shown) ? text : shown;
}
