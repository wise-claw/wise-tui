import { message } from "antd";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_SESSION_QUICK_ACTIONS_LAYOUT,
  mergeSessionQuickActionsLayout,
  type SessionQuickActionsLayoutV1,
} from "../constants/sessionQuickActionsLayout";
import { listAssistants } from "../services/assistants";
import {
  flushSaveSessionQuickActionsLayout,
  invalidateSessionQuickActionsLayoutLoad,
  loadSessionQuickActionsLayout,
  scheduleSaveSessionQuickActionsLayout,
  subscribeSessionQuickActionsLayout,
} from "../services/sessionQuickActionsLayoutStore";
import {
  getAssistantsSnapshot,
  setAssistantsCache,
  subscribeAssistants,
} from "../stores/assistantsStore";
import type { AssistantEntry } from "../types/assistant";
import {
  buildSessionQuickActionCatalog,
  type SessionQuickActionCatalog,
} from "../utils/sessionQuickAssistantCatalog";

function persistErrorText(error: unknown): string {
  return error instanceof Error ? error.message : "快捷操作布局保存失败";
}

export function useSessionQuickActionsLayout() {
  const [assistants, setAssistants] = useState<AssistantEntry[]>(() => getAssistantsSnapshot());
  const [layout, setLayoutState] = useState<SessionQuickActionsLayoutV1>(() =>
    mergeSessionQuickActionsLayout(DEFAULT_SESSION_QUICK_ACTIONS_LAYOUT),
  );
  const [hydrated, setHydrated] = useState(false);
  const catalog = useMemo(
    () => buildSessionQuickActionCatalog(assistants),
    [assistants],
  );
  const layoutRef = useRef(layout);
  const rawLayoutRef = useRef<SessionQuickActionsLayoutV1 | null>(null);
  const catalogRef = useRef(catalog);
  const userEditedRef = useRef(false);
  const mountedRef = useRef(true);
  const selfBroadcastingRef = useRef(false);

  layoutRef.current = layout;
  catalogRef.current = catalog;

  const mergeLayout = useCallback(
    (input: SessionQuickActionsLayoutV1 | null | undefined) =>
      mergeSessionQuickActionsLayout(input, catalog),
    [catalog],
  );

  /**
   * 助手模板数据由共享 store 同步：
   * - 第一次订阅时 store 立即推一次当前缓存（初始空）。
   * - 组件首次挂载自己拉一次 `listAssistants` 写回 store。
   * - 保存/删除后 `AssistantsPanel` 自己拉 `listAssistants` 写回 store。
   * 改用 store 替代之前 `useEffect + window event` 的写法，避免多屏下
   * 各自缓存、事件闭包 stale 等问题。
   */
  useEffect(() => {
    const unsubscribe = subscribeAssistants((rows) => {
      setAssistants(rows);
    });
    let cancelled = false;
    void listAssistants()
      .then((rows) => {
        if (!cancelled) setAssistantsCache(rows);
      })
      .catch(() => {
        if (!cancelled) setAssistantsCache([]);
      });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    const unsubscribeLayout = subscribeSessionQuickActionsLayout((incoming) => {
      if (cancelled || selfBroadcastingRef.current) return;
      rawLayoutRef.current = incoming;
      setLayoutState(mergeSessionQuickActionsLayout(incoming, catalogRef.current));
    });
    void loadSessionQuickActionsLayout()
      .then((loaded) => {
        if (cancelled || userEditedRef.current) return;
        // 保留未按不完整 catalog 裁剪的原始布局：新开窗口中 loadSessionQuickActionsLayout()
        // 常先于 listAssistants() 完成，若直接裁剪并丢弃原始布局，后续助手目录到达时已钉选的
        // 自定义/脚本快捷操作会退回默认 overflow。
        rawLayoutRef.current = loaded;
        setLayoutState(mergeSessionQuickActionsLayout(loaded, catalogRef.current));
        setHydrated(true);
      })
      .catch(() => {
        if (!cancelled) setHydrated(true);
      });
    return () => {
      cancelled = true;
      mountedRef.current = false;
      unsubscribeLayout();
      // 最后一个消费者卸载时 flush 模块级 pending，避免 debounce 窗口内丢布局。
      void flushSaveSessionQuickActionsLayout();
    };
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    setLayoutState((prev) =>
      mergeSessionQuickActionsLayout(rawLayoutRef.current ?? prev, catalog),
    );
  }, [catalog, hydrated]);

  const flushPersist = useCallback(
    async (target: SessionQuickActionsLayoutV1): Promise<boolean> => {
      const normalized = mergeLayout(target);
      selfBroadcastingRef.current = true;
      try {
        const ok = await flushSaveSessionQuickActionsLayout(normalized);
        if (!ok && mountedRef.current) {
          message.error(persistErrorText(new Error("快捷操作布局保存失败")));
        }
        return ok;
      } finally {
        selfBroadcastingRef.current = false;
      }
    },
    [mergeLayout],
  );

  const setLayout = useCallback(
    (next: SessionQuickActionsLayoutV1) => {
      userEditedRef.current = true;
      invalidateSessionQuickActionsLayoutLoad();
      const normalized = mergeLayout(next);
      rawLayoutRef.current = normalized;
      setLayoutState(normalized);
      selfBroadcastingRef.current = true;
      try {
        scheduleSaveSessionQuickActionsLayout(normalized);
      } finally {
        selfBroadcastingRef.current = false;
      }
    },
    [mergeLayout],
  );

  const persistLayout = useCallback(async (): Promise<boolean> => {
    userEditedRef.current = true;
    invalidateSessionQuickActionsLayoutLoad();
    return flushPersist(rawLayoutRef.current ?? layoutRef.current);
  }, [flushPersist]);

  const resetLayout = useCallback(() => {
    setLayout(mergeLayout(DEFAULT_SESSION_QUICK_ACTIONS_LAYOUT));
  }, [mergeLayout, setLayout]);

  const assistantsById = useMemo(
    () => new Map(assistants.map((assistant) => [assistant.id, assistant])),
    [assistants],
  );

  return {
    layout,
    setLayout,
    resetLayout,
    persistLayout,
    hydrated,
    catalog,
    assistants,
    assistantsById,
  };
}

export type { SessionQuickActionCatalog };
