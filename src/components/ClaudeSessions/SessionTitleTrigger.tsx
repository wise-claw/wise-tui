import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Input, Modal, message } from "antd";
import { EditOutlined } from "@ant-design/icons";
import type { ClaudeSession } from "../../types";
import {
  resolveSidebarSessionTitle,
  sidebarSessionPreferenceKey,
  updateSidebarSessionPreference,
  useSidebarSessionPreferences,
} from "../../stores/sidebarSessionPreferencesStore";
import {
  endOverlayWindowDrag,
  setOverlayDragCursor,
  startOverlayWindowDrag,
} from "../../services/windowChromeDrag";
import { suppressTextSelectionUntilMouseUp } from "../../utils/suppressTextSelectionUntilMouseUp";
import { shouldStartWindowChromeDrag } from "../../utils/windowChromeDragGesture";
import { getSessionPreview } from "./claudeChatHelpers";

/** 第一屏标题与侧栏共享别名，编辑时固定目标，避免切会话后误改；按住拖动时允许移动窗口。 */
export function SessionTitleTrigger({ session }: { session: ClaudeSession }) {
  const preferences = useSidebarSessionPreferences();
  const key = sidebarSessionPreferenceKey(session.repositoryPath, session);
  const title = resolveSidebarSessionTitle(preferences[key], getSessionPreview(session));
  const [editing, setEditing] = useState<{ key: string; title: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const stopSelectionRef = useRef<(() => void) | null>(null);
  const stopDragWatchRef = useRef<(() => void) | null>(null);
  const suppressNextClickRef = useRef(false);
  const clearSuppressTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      stopSelectionRef.current?.();
      stopSelectionRef.current = null;
      stopDragWatchRef.current?.();
      stopDragWatchRef.current = null;
      if (clearSuppressTimerRef.current !== null) {
        window.clearTimeout(clearSuppressTimerRef.current);
        clearSuppressTimerRef.current = null;
      }
    },
    [],
  );

  const handleMouseDown = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || event.detail >= 2) return;
    const origin = { x: event.clientX, y: event.clientY };
    let dragStarted = false;
    suppressNextClickRef.current = false;
    if (clearSuppressTimerRef.current !== null) {
      window.clearTimeout(clearSuppressTimerRef.current);
      clearSuppressTimerRef.current = null;
    }
    stopDragWatchRef.current?.();

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (
        !shouldStartWindowChromeDrag(
          origin,
          { x: moveEvent.clientX, y: moveEvent.clientY },
          dragStarted,
        )
      ) {
        return;
      }
      dragStarted = true;
      suppressNextClickRef.current = true;
      stopSelectionRef.current?.();
      stopSelectionRef.current = suppressTextSelectionUntilMouseUp();
      void startOverlayWindowDrag();
      void setOverlayDragCursor("grabbing");
    };

    const finishWatch = () => {
      stopDragWatchRef.current?.();
      stopDragWatchRef.current = null;
      if (dragStarted) {
        stopSelectionRef.current?.();
        stopSelectionRef.current = null;
        void endOverlayWindowDrag();
        void setOverlayDragCursor("reset");
        clearSuppressTimerRef.current = window.setTimeout(() => {
          suppressNextClickRef.current = false;
          clearSuppressTimerRef.current = null;
        }, 0);
      }
    };

    window.addEventListener("mousemove", onMouseMove, true);
    window.addEventListener("mouseup", finishWatch, true);
    window.addEventListener("blur", finishWatch);
    stopDragWatchRef.current = () => {
      window.removeEventListener("mousemove", onMouseMove, true);
      window.removeEventListener("mouseup", finishWatch, true);
      window.removeEventListener("blur", finishWatch);
    };
  }, []);

  const handleClick = useCallback(() => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    setEditing({ key, title });
  }, [key, title]);

  const save = async () => {
    if (!editing?.title.trim() || saving) return;
    setSaving(true);
    try {
      await updateSidebarSessionPreference(editing.key, { title: editing.title.trim() });
      setEditing(null);
    } catch { message.error("保存会话名称失败"); }
    finally { setSaving(false); }
  };
  return <>
    <button
      type="button"
      className="app-topbar-session-title"
      title={`${title}（点击重命名，拖动移动窗口）`}
      aria-label={`重命名会话：${title}`}
      onMouseDown={handleMouseDown}
      onClick={handleClick}
    >
      <span className="app-topbar-session-title__text">{title}</span>
      <EditOutlined className="app-topbar-session-title__edit-icon" aria-hidden />
    </button>
    <Modal title="重命名会话" open={Boolean(editing)} destroyOnHidden okText="保存" cancelText="取消"
      confirmLoading={saving} okButtonProps={{ disabled: !editing?.title.trim() }}
      onOk={save} onCancel={() => { if (!saving) setEditing(null); }}>
      <Input autoFocus aria-label="会话名称" maxLength={200} placeholder="输入会话名称"
        value={editing?.title ?? ""} disabled={saving} onPressEnter={() => { void save(); }}
        onChange={(event) => setEditing((current) => current ? { ...current, title: event.target.value } : null)} />
    </Modal>
  </>;
}
