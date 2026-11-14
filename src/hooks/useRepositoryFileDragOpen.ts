import { useCallback, useEffect, useRef, useState, type DragEvent as ReactDragEvent } from "react";
import {
  getWiseRepositoryFileDragPayload,
  isWiseRepositoryFileDrag,
  peekWiseRepositoryFileDrag,
} from "../utils/repositoryFileDrag";

/**
 * 主区内已自行处理「仓库文件拖拽」的容器标记。
 * 输入框落点插入 `@路径`、文件树落点做移动，两者都会 stopPropagation；
 * 这里再加一层显式标记，让外层落点（整屏打开文件）在指针进入这些容器时让开，
 * 避免同一次拖拽同时点亮「打开」蒙层与容器自己的高亮。
 */
export const REPOSITORY_FILE_DROP_OWN_ATTR = "data-wise-repo-file-drop-own";

export interface RepositoryFileDragOpenHandlers {
  /** 当前悬停可打开的文件（仓库相对路径），null 表示没有高亮。 */
  dropTargetPath: string | null;
  onDragOver: (event: ReactDragEvent<HTMLElement>) => void;
  onDragLeave: (event: ReactDragEvent<HTMLElement>) => void;
  onDrop: (event: ReactDragEvent<HTMLElement>) => void;
}

function isInsideOwnDropContainer(event: { target: EventTarget | null }): boolean {
  const target = event.target as HTMLElement | null;
  if (!target || typeof target.closest !== "function") {
    return false;
  }
  return target.closest(`[${REPOSITORY_FILE_DROP_OWN_ATTR}]`) != null;
}

/**
 * 把「开发文件」树里的文件拖到主区即可打开（与点击文件树同一条打开通路）。
 * 只接管文件，目录不处理（拖目录到主区没有可打开的实体，交给默认行为）。
 */
export function useRepositoryFileDragOpen(input: {
  enabled: boolean;
  onOpenFile: (relativePath: string) => void;
}): RepositoryFileDragOpenHandlers {
  const [dropTargetPath, setDropTargetPath] = useState<string | null>(null);
  const enabledRef = useRef(input.enabled);
  enabledRef.current = input.enabled;
  const onOpenFileRef = useRef(input.onOpenFile);
  onOpenFileRef.current = input.onOpenFile;

  const clear = useCallback(() => {
    setDropTargetPath((prev) => (prev === null ? prev : null));
  }, []);

  // 拖拽在别处结束 / 被 Esc 取消时不会派发 dragleave，靠这两个全局事件兜底收掉蒙层。
  useEffect(() => {
    if (dropTargetPath === null || typeof window === "undefined") {
      return;
    }
    const reset = () => setDropTargetPath(null);
    window.addEventListener("dragend", reset);
    window.addEventListener("drop", reset);
    return () => {
      window.removeEventListener("dragend", reset);
      window.removeEventListener("drop", reset);
    };
  }, [dropTargetPath]);

  useEffect(() => {
    if (!input.enabled) {
      clear();
    }
  }, [clear, input.enabled]);

  const onDragOver = useCallback((event: ReactDragEvent<HTMLElement>) => {
    if (!enabledRef.current || !isWiseRepositoryFileDrag(event)) {
      return;
    }
    if (isInsideOwnDropContainer(event)) {
      setDropTargetPath((prev) => (prev === null ? prev : null));
      return;
    }
    const payload = peekWiseRepositoryFileDrag();
    if (!payload || payload.isDir) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setDropTargetPath((prev) => (prev === payload.relativePath ? prev : payload.relativePath));
  }, []);

  const onDragLeave = useCallback(
    (event: ReactDragEvent<HTMLElement>) => {
      const related = event.relatedTarget as Node | null;
      if (related && event.currentTarget.contains(related)) {
        return;
      }
      clear();
    },
    [clear],
  );

  const onDrop = useCallback(
    (event: ReactDragEvent<HTMLElement>) => {
      clear();
      if (!enabledRef.current || !isWiseRepositoryFileDrag(event)) {
        return;
      }
      if (isInsideOwnDropContainer(event)) {
        return;
      }
      const payload = getWiseRepositoryFileDragPayload(event);
      if (!payload || payload.isDir) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onOpenFileRef.current(payload.relativePath);
    },
    [clear],
  );

  return { dropTargetPath, onDragOver, onDragLeave, onDrop };
}
