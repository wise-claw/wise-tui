import { useEffect, useRef, useState } from "react";

/** Reveal a bounded slice per frame without splitting UTF-16 surrogate pairs. */
export function nextStreamingText(current: string, target: string): string {
  if (!target.startsWith(current)) return target;
  const remaining = target.length - current.length;
  if (remaining <= 0) return target;
  // 大 burst（整条投递的引擎 / 首挂全文）按打字机节奏揭示；小股 delta 积压快速追平，避免附加延迟。
  const pace = remaining > 480 ? 72 : remaining > 96 ? 24 : 5;
  let end = Math.min(target.length, current.length + Math.max(2, Math.ceil(remaining / pace)));
  const previous = target.charCodeAt(end - 1);
  const next = target.charCodeAt(end);
  if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end++;
  return target.slice(0, end);
}

const REVEAL_CACHE_LIMIT = 128;
const REVEAL_HEAD_CHARS = 32;
/** 已揭示进度（按流 key）：虚拟列表滚出/切标签 remount 时续播，不重播已读正文。 */
const revealProgressByKey = new Map<string, { len: number; head: string }>();

function rememberReveal(key: string | undefined, shown: string): void {
  if (!key) return;
  revealProgressByKey.delete(key);
  revealProgressByKey.set(key, { len: shown.length, head: shown.slice(0, REVEAL_HEAD_CHARS) });
  if (revealProgressByKey.size > REVEAL_CACHE_LIMIT) {
    const oldest = revealProgressByKey.keys().next().value;
    if (oldest !== undefined) revealProgressByKey.delete(oldest);
  }
}

function prefersReducedMotion(): boolean {
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
}

function initialShownText(text: string, streaming: boolean, key: string | undefined): string {
  if (!streaming || prefersReducedMotion()) return text;
  const cached = key ? revealProgressByKey.get(key) : undefined;
  if (!cached) return "";
  if (!text.startsWith(cached.head)) return text;
  return text.slice(0, Math.min(cached.len, text.length));
}

/** Smooth only updates to the active stream; history and completed output remain immediate. */
export function useSmoothStreamingText(text: string, streaming: boolean, streamKey?: string): string {
  const [shown, setShown] = useState(() => initialShownText(text, streaming, streamKey));
  const shownRef = useRef(shown);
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
      rememberReveal(streamKey, text);
      setShown(text);
      return;
    }
    if (text === shownRef.current || rafRef.current !== null) return;
    const tick = (now: number) => {
      rafRef.current = null;
      let changed = false;
      if (motionRef.current) {
        if (shownRef.current !== targetRef.current) {
          shownRef.current = targetRef.current;
          changed = true;
        }
      } else if (now - lastFrameRef.current >= 30) {
        const nextText = nextStreamingText(shownRef.current, targetRef.current);
        lastFrameRef.current = now;
        if (nextText !== shownRef.current) {
          shownRef.current = nextText;
          changed = true;
        }
      }
      if (changed) {
        rememberReveal(streamKey, shownRef.current);
        setShown(shownRef.current);
      }
      if (shownRef.current !== targetRef.current) rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [text, streaming, streamKey]);

  useEffect(() => () => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
  }, []);

  // Never show text from an earlier replacement or hold back a completed response.
  return !streaming || motionRef.current || !text.startsWith(shown) ? text : shown;
}