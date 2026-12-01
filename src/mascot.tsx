import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createRoot } from "react-dom/client";
import { LogicalPosition } from "@tauri-apps/api/dpi";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { currentMonitor, getCurrentWindow, primaryMonitor } from "@tauri-apps/api/window";
import {
  DEFAULT_WISE_PET_PREFS,
  WISE_PET_ACCESSORIES,
  WISE_PET_SKINS,
  WisePetSprite,
  normalizeWisePetPrefs,
  type WisePetAccessory,
  type WisePetDirection,
  type WisePetPrefs,
  type WisePetSkin,
  type WisePetState,
} from "./components/MascotPet/WisePetSprite";
import {
  wiseMainWindowFocus,
  wiseMascotCancelSession,
  wiseMascotHide,
  wiseMascotNewSession,
  wiseMascotOpenNotifications,
  wiseMascotOpenSession,
  wiseMascotRequestSessionState,
  wiseMascotRespondPermission,
  wiseMascotRespondQuestion,
  wiseMascotSavePosition,
  wiseMascotSetWindowSize,
  wiseMascotSubmitPrompt,
  wiseNotificationMarkAllRead,
  wiseNotificationUnreadTotal,
} from "./services/wiseMascot";
import {
  WISE_MASCOT_SESSION_STATE_EVENT,
  WISE_MASCOT_SUBMIT_RESULT_EVENT,
  formatMascotDuration,
  parseWiseMascotSessionSnapshot,
  parseWiseMascotSubmitResultPayload,
  type WiseMascotPermissionResponse,
  type WiseMascotSessionItem,
  type WiseMascotSessionSnapshot,
} from "./utils/wiseMascotSessionSnapshot";
import { safeUnlisten, ensureTauriEventUnlistenPatched } from "./utils/safeTauriUnlisten";
import "./mascot.css";

ensureTauriEventUnlistenPatched();

const MASCOT_PREFS_STORAGE_KEY = "wise-mascot-prefs-v1";
const MASCOT_COMPACT_WIDTH = 196;
const MASCOT_COMPACT_HEIGHT = 148;
const MASCOT_MENU_WIDTH = 212;
const MASCOT_MENU_MIN_HEIGHT = 306;
const MASCOT_PANEL_WIDTH = 288;
const MASCOT_PANEL_MIN_HEIGHT = 232;
const MASCOT_MAX_HEIGHT = 516;
const TRANSIENT_OVERRIDE_RESET_MS = 4500;
const IDLE_AUTO_SLEEP_MS = 10 * 60 * 1000;
const PAT_DURATION_MS = 860;
const DRAG_THRESHOLD_PX = 4;
const HOP_DURATION_MS = 280;
const LAND_DURATION_MS = 380;
const DIR_RESET_MS = 220;
const SUBMIT_FEEDBACK_MS = 2600;

const ROAM_INITIAL_DELAY_MIN_MS = 10_000;
const ROAM_INITIAL_DELAY_MAX_MS = 16_000;
const ROAM_INTERVAL_MIN_MS = 18_000;
const ROAM_INTERVAL_MAX_MS = 34_000;
const ROAM_DURATION_MIN_MS = 1_900;
const ROAM_DURATION_MAX_MS = 3_100;
const ROAM_MIN_STEP_X = 95;
const ROAM_MAX_STEP_X = 240;
const ROAM_MAX_STEP_Y = 72;
const ROAM_EDGE_MARGIN_PX = 20;
const ROAM_ARC_HEIGHT_PX = 12;

interface DragSession {
  pointerId: number;
  target: HTMLElement | null;
  startScreenX: number;
  startScreenY: number;
  lastScreenX: number;
  lastScreenY: number;
  startLogicalX: number;
  startLogicalY: number;
  moved: boolean;
  rafId: number | null;
  pendingLogicalX: number | null;
  pendingLogicalY: number | null;
}

interface RoamWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

type PillTone = "idle" | "working" | "permission" | "done" | "error";

interface PillDisplay {
  tone: PillTone;
  text: string;
  title: string;
}

interface SubmitFeedback {
  tone: "ok" | "error";
  text: string;
}

function randRange(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

async function resolveLogicalWorkArea(fallbackScaleFactor: number): Promise<RoamWorkArea> {
  try {
    const mon = (await currentMonitor()) ?? (await primaryMonitor());
    if (mon) {
      const factor = mon.scaleFactor > 0 ? mon.scaleFactor : fallbackScaleFactor;
      const area = mon.workArea ?? { position: mon.position, size: mon.size };
      return {
        x: area.position.x / factor,
        y: area.position.y / factor,
        width: area.size.width / factor,
        height: area.size.height / factor,
      };
    }
  } catch {
    /* 回退到浏览器 screen 可用区域 */
  }
  const scr = window.screen as Screen & { availLeft?: number; availTop?: number };
  return {
    x: typeof scr.availLeft === "number" ? scr.availLeft : 0,
    y: typeof scr.availTop === "number" ? scr.availTop : 0,
    width: scr.availWidth || window.innerWidth || 1280,
    height: scr.availHeight || window.innerHeight || 800,
  };
}

function pickNextRoamTarget(
  curX: number,
  curY: number,
  winW: number,
  winH: number,
  area: RoamWorkArea,
): { x: number; y: number; dir: WisePetDirection } | null {
  const minX = area.x + ROAM_EDGE_MARGIN_PX;
  const maxX = Math.max(minX, area.x + area.width - winW - ROAM_EDGE_MARGIN_PX);
  const minY = area.y + ROAM_EDGE_MARGIN_PX;
  const maxY = Math.max(minY, area.y + area.height - winH - ROAM_EDGE_MARGIN_PX);

  if (maxX - minX < 60 && maxY - minY < 60) return null;

  let dir: WisePetDirection;
  if (curX <= minX + 48) dir = 1;
  else if (curX >= maxX - 48) dir = -1;
  else dir = Math.random() < 0.5 ? -1 : 1;

  const computeTarget = (d: WisePetDirection) => {
    const stepX = randRange(ROAM_MIN_STEP_X, ROAM_MAX_STEP_X) * d;
    const stepY = randRange(-ROAM_MAX_STEP_Y, ROAM_MAX_STEP_Y);
    return {
      x: Math.round(Math.min(maxX, Math.max(minX, curX + stepX))),
      y: Math.round(Math.min(maxY, Math.max(minY, curY + stepY))),
      dir: d,
    };
  };

  let target = computeTarget(dir);
  if (Math.hypot(target.x - curX, target.y - curY) < 42) {
    target = computeTarget((dir * -1) as WisePetDirection);
  }
  if (Math.hypot(target.x - curX, target.y - curY) < 28) {
    return null;
  }

  const actualDx = target.x - curX;
  const finalDir: WisePetDirection = actualDx > 2 ? 1 : actualDx < -2 ? -1 : dir;
  return { x: target.x, y: target.y, dir: finalDir };
}

function loadMascotPrefs(): WisePetPrefs {
  try {
    const raw = window.localStorage.getItem(MASCOT_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_WISE_PET_PREFS };
    return normalizeWisePetPrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_WISE_PET_PREFS };
  }
}

function saveMascotPrefs(prefs: WisePetPrefs): void {
  try {
    window.localStorage.setItem(MASCOT_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    /* 忽略隐私模式或存储受限错误 */
  }
}

function isValidPetState(value: unknown): value is WisePetState {
  return (
    value === "idle" ||
    value === "working" ||
    value === "permission" ||
    value === "done" ||
    value === "error" ||
    value === "sleep"
  );
}

function resolvePillDisplay(
  snapshot: WiseMascotSessionSnapshot | null,
  nowTick: number,
  unreadTotal: number,
  petState: WisePetState,
): PillDisplay {
  if (snapshot) {
    if (snapshot.pendingPermissionCount > 0) {
      const text =
        snapshot.pendingPermissionCount > 1
          ? `${snapshot.pendingPermissionCount} 项权限待确认`
          : "权限待确认";
      return {
        tone: "permission",
        text,
        title: snapshot.primarySession?.permission?.description || text,
      };
    }

    if (snapshot.pendingQuestionCount > 0) {
      const text =
        snapshot.pendingQuestionCount > 1
          ? `${snapshot.pendingQuestionCount} 个问题待回答`
          : "等待回答";
      return {
        tone: "permission",
        text,
        title: snapshot.primarySession?.question?.text || text,
      };
    }

    if (snapshot.runningCount > 0) {
      if (snapshot.runningCount > 1) {
        return {
          tone: "working",
          text: `${snapshot.runningCount} 个会话运行中`,
          title: "点击展开运行中的会话列表",
        };
      }
      const primary = snapshot.primarySession;
      const dur = primary ? formatMascotDuration(primary.startedAt, null, nowTick) : "";
      const base = primary?.activityLabel || "执行中…";
      return {
        tone: "working",
        text: dur ? `${base} · ${dur}` : base,
        title: primary ? `${primary.title} · ${base}` : base,
      };
    }

    if (snapshot.recentEvent?.kind === "error") {
      return {
        tone: "error",
        text: "执行出错",
        title: snapshot.recentEvent.summary,
      };
    }

    if (snapshot.recentEvent?.kind === "completed") {
      return {
        tone: "done",
        text: snapshot.primarySession?.activityLabel || "已完成",
        title: snapshot.recentEvent.summary,
      };
    }

    if (snapshot.recentEvent?.kind === "cancelled") {
      return {
        tone: "idle",
        text: "已停止",
        title: snapshot.recentEvent.summary,
      };
    }
  }

  if (petState === "error") {
    return { tone: "error", text: "执行出错", title: "点击查看主窗口" };
  }
  if (petState === "done") {
    return { tone: "done", text: "已完成", title: "任务已完成" };
  }
  if (unreadTotal > 0) {
    return {
      tone: "working",
      text: `${unreadTotal} 条未读`,
      title: `有 ${unreadTotal} 条未读消息`,
    };
  }
  if (petState === "sleep") {
    return { tone: "idle", text: "休眠中", title: "云鸮正在打盹，点击唤醒" };
  }
  return {
    tone: "idle",
    text: "待命中",
    title: "点击展开会话联动卡片",
  };
}

function isRunningSessionItem(item: WiseMascotSessionItem): boolean {
  return item.status === "running" || item.status === "connecting";
}

/**
 * Mascot 窗口入口：与主窗口会话执行状态完整双向联动。
 * - 实时接收 `wise-mascot-session-state` 快照驱动云鸮 6 态表情、徽章与状态胶囊；
 * - 点击云鸮直达最高优先级会话；点击状态胶囊展开联动控制卡片：
 *   - 权限一键放行 / 始终允许 / 拒绝 / 查看；
 *   - AskUserQuestion 选项直接点选回答（单选即刻提交，多选勾选提交）；
 *   - 多会话实时阶段/耗时/预览展示、一键跳转或停止；
 *   - 底部快捷指令输入框（直接发消息给当前/活跃会话，运行中自动入队）与一键新建会话。
 */
function MascotApp() {
  const [total, setTotal] = useState(0);
  const [overrideState, setOverrideState] = useState<WisePetState | null>(null);
  const [sleeping, setSleeping] = useState(false);
  const [sessionSnapshot, setSessionSnapshot] = useState<WiseMascotSessionSnapshot | null>(null);
  const [prefs, setPrefs] = useState<WisePetPrefs>(loadMascotPrefs);
  const [menuOpen, setMenuOpen] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [dragDir, setDragDir] = useState<WisePetDirection>(0);
  const [dragging, setDragging] = useState(false);
  const [roamingActive, setRoamingActive] = useState(false);
  const [hovering, setHovering] = useState(false);
  const [hopping, setHopping] = useState(false);
  const [landing, setLanding] = useState(false);
  const [patting, setPatting] = useState(false);
  const [activityTick, setActivityTick] = useState(0);

  // 卡片交互局部状态
  const [submittingPermId, setSubmittingPermId] = useState<string | null>(null);
  const [submittingQuestionId, setSubmittingQuestionId] = useState<string | null>(null);
  const [selectedQuestionValues, setSelectedQuestionValues] = useState<string[]>([]);
  const [promptDraft, setPromptDraft] = useState("");
  const [submittingPrompt, setSubmittingPrompt] = useState(false);
  const [submitFeedback, setSubmitFeedback] = useState<SubmitFeedback | null>(null);
  const [measuredContentHeight, setMeasuredContentHeight] = useState(0);

  const moveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const stackRef = useRef<HTMLDivElement | null>(null);
  const promptInputRef = useRef<HTMLInputElement | null>(null);
  const lastPosRef = useRef<{ x: number; y: number } | null>(null);
  const hopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const landTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dirTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const overrideResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const patTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragSessionRef = useRef<DragSession | null>(null);
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ignoreMoveUntilRef = useRef(0);
  const hasRoamedOnceRef = useRef(false);
  const lastAutoOpenedControlKeyRef = useRef<string | null>(null);
  const autoOpenedPanelRef = useRef(false);
  const lastWindowSizeRef = useRef<{ width: number; height: number }>({
    width: MASCOT_COMPACT_WIDTH,
    height: MASCOT_COMPACT_HEIGHT,
  });
  const roamStateRef = useRef<{
    active: boolean;
    rafId: number | null;
    timerId: ReturnType<typeof setTimeout> | null;
    token: number;
  }>({
    active: false,
    rafId: null,
    timerId: null,
    token: 0,
  });

  const pendingPermissionItem = useMemo(
    () => sessionSnapshot?.sessions.find((item) => item.permission !== null) ?? null,
    [sessionSnapshot],
  );
  const pendingQuestionItem = useMemo(
    () => sessionSnapshot?.sessions.find((item) => item.question !== null) ?? null,
    [sessionSnapshot],
  );
  const panelSessions = useMemo(
    () => sessionSnapshot?.sessions ?? [],
    [sessionSnapshot],
  );
  const runningCount = sessionSnapshot?.runningCount ?? 0;
  const pendingAlertCount =
    (sessionSnapshot?.pendingPermissionCount ?? 0) + (sessionSnapshot?.pendingQuestionCount ?? 0);

  // 快捷发指令的目标会话：优先主窗口当前活跃会话，其次最高优先级会话
  const promptTargetSession = useMemo(() => {
    if (!sessionSnapshot) return null;
    if (sessionSnapshot.activeSessionId) {
      const active = sessionSnapshot.sessions.find((s) => s.sessionId === sessionSnapshot.activeSessionId);
      if (active) return active;
    }
    return sessionSnapshot.primarySession;
  }, [sessionSnapshot]);

  // 统一状态真相：会话实时快照优先于零散事件，杜绝状态互踩
  const petState: WisePetState = useMemo(() => {
    if (sessionSnapshot && sessionSnapshot.petState !== "idle" && sessionSnapshot.petState !== "sleep") {
      return sessionSnapshot.petState;
    }
    if (overrideState && overrideState !== "idle" && overrideState !== "sleep") {
      return overrideState;
    }
    if (total > 0) return "working";
    if (sleeping) return "sleep";
    return "idle";
  }, [sessionSnapshot, overrideState, total, sleeping]);

  const touchActivity = useCallback(() => {
    setSleeping(false);
    setActivityTick((n) => n + 1);
  }, []);

  const flashSubmitFeedback = useCallback((feedback: SubmitFeedback) => {
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    setSubmitFeedback(feedback);
    feedbackTimerRef.current = setTimeout(() => {
      feedbackTimerRef.current = null;
      setSubmitFeedback(null);
    }, SUBMIT_FEEDBACK_MS);
  }, []);

  const triggerHop = useCallback(() => {
    if (hopTimerRef.current) clearTimeout(hopTimerRef.current);
    setHopping(false);
    requestAnimationFrame(() => {
      setHopping(true);
    });
    hopTimerRef.current = setTimeout(() => {
      setHopping(false);
      hopTimerRef.current = null;
    }, HOP_DURATION_MS);
  }, []);

  const triggerLand = useCallback(() => {
    if (landTimerRef.current) clearTimeout(landTimerRef.current);
    setLanding(false);
    requestAnimationFrame(() => {
      setLanding(true);
    });
    landTimerRef.current = setTimeout(() => {
      setLanding(false);
      landTimerRef.current = null;
    }, LAND_DURATION_MS);
  }, []);

  const stopRoam = useCallback(
    (options?: { savePosition?: boolean; land?: boolean }) => {
      const st = roamStateRef.current;
      st.token += 1;
      if (st.timerId !== null) {
        clearTimeout(st.timerId);
        st.timerId = null;
      }
      if (st.rafId !== null) {
        cancelAnimationFrame(st.rafId);
        st.rafId = null;
      }
      if (st.active) {
        st.active = false;
        setRoamingActive(false);
        setDragDir(0);
        if (options?.land) {
          triggerLand();
        }
        if (options?.savePosition) {
          void getCurrentWindow()
            .outerPosition()
            .then((pos) => wiseMascotSavePosition(pos.x, pos.y))
            .catch(() => {
              /* 忽略持久化失败 */
            });
        }
      }
    },
    [triggerLand],
  );

  const flushSessionPosition = useCallback((session: DragSession) => {
    if (session.pendingLogicalX === null || session.pendingLogicalY === null) return;
    const x = session.pendingLogicalX;
    const y = session.pendingLogicalY;
    session.pendingLogicalX = null;
    session.pendingLogicalY = null;
    void getCurrentWindow()
      .setPosition(new LogicalPosition(x, y))
      .catch(() => {
        /* 窗口关闭或非桌面环境时忽略 */
      });
  }, []);

  const finishPointerDrag = useCallback(
    (pointerId?: number) => {
      const session = dragSessionRef.current;
      if (!session) return;
      if (pointerId !== undefined && session.pointerId !== pointerId) return;

      dragSessionRef.current = null;
      if (session.target) {
        try {
          if (session.target.hasPointerCapture(session.pointerId)) {
            session.target.releasePointerCapture(session.pointerId);
          }
        } catch {
          /* 忽略已释放的 pointer capture */
        }
      }
      if (session.rafId !== null) {
        cancelAnimationFrame(session.rafId);
        session.rafId = null;
      }

      if (session.moved) {
        flushSessionPosition(session);
        if (dirTimerRef.current) {
          clearTimeout(dirTimerRef.current);
          dirTimerRef.current = null;
        }
        setDragDir(0);
        setDragging(false);
        triggerLand();

        void getCurrentWindow()
          .outerPosition()
          .then((pos) => wiseMascotSavePosition(pos.x, pos.y))
          .catch(() => {
            /* 忽略持久化失败 */
          });

        if (suppressClickTimerRef.current) clearTimeout(suppressClickTimerRef.current);
        suppressClickTimerRef.current = setTimeout(() => {
          suppressClickRef.current = false;
          suppressClickTimerRef.current = null;
        }, 120);
      }
    },
    [flushSessionPosition, triggerLand],
  );

  const triggerPat = useCallback(() => {
    stopRoam({ savePosition: true });
    setMenuOpen(false);
    touchActivity();
    if (patTimerRef.current) clearTimeout(patTimerRef.current);
    setPatting(false);
    requestAnimationFrame(() => {
      setPatting(true);
    });
    patTimerRef.current = setTimeout(() => {
      setPatting(false);
      patTimerRef.current = null;
    }, PAT_DURATION_MS);
  }, [stopRoam, touchActivity]);

  const updatePrefs = useCallback(
    (patch: Partial<WisePetPrefs>) => {
      touchActivity();
      setPrefs((prev) => {
        const next = normalizeWisePetPrefs({ ...prev, ...patch });
        saveMascotPrefs(next);
        return next;
      });
    },
    [touchActivity],
  );

  const refreshTotal = useCallback(async () => {
    try {
      const n = await wiseNotificationUnreadTotal();
      setTotal(Number(n));
    } catch {
      setTotal(0);
    }
  }, []);

  // 监测内容容器高度，保证展开卡片与右键菜单自适应窗口高度且不裁切
  useEffect(() => {
    const el = stackRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const nextH = Math.ceil(el.getBoundingClientRect().height);
      if (nextH > 0) setMeasuredContentHeight(nextH);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // 权限 / 问题变化时重置提交锁定与多选状态
  useEffect(() => {
    const permId = pendingPermissionItem?.permission?.id ?? null;
    if (!permId || permId !== submittingPermId) {
      setSubmittingPermId(null);
    }
  }, [pendingPermissionItem, submittingPermId]);

  useEffect(() => {
    const qId = pendingQuestionItem?.question?.id ?? null;
    setSelectedQuestionValues([]);
    if (!qId || qId !== submittingQuestionId) {
      setSubmittingQuestionId(null);
    }
  }, [pendingQuestionItem?.question?.id, submittingQuestionId]);

  // 运行中每秒刷新一次耗时显示
  useEffect(() => {
    if (runningCount <= 0) return;
    setNowTick(Date.now());
    const id = setInterval(() => {
      setNowTick(Date.now());
    }, 1000);
    return () => clearInterval(id);
  }, [runningCount]);

  // 有新的待确认权限或待回答问题时自动向下展开联动卡片，处理完后若为自动展开则平滑收起
  useEffect(() => {
    const controlKey = pendingPermissionItem?.permission
      ? `perm:${pendingPermissionItem.permission.id}`
      : pendingQuestionItem?.question
        ? `q:${pendingQuestionItem.question.id}`
        : null;

    if (controlKey) {
      if (lastAutoOpenedControlKeyRef.current !== controlKey) {
        lastAutoOpenedControlKeyRef.current = controlKey;
        autoOpenedPanelRef.current = true;
        setMenuOpen(false);
        setPanelOpen(true);
      }
      return;
    }

    lastAutoOpenedControlKeyRef.current = null;
    if (autoOpenedPanelRef.current && !promptDraft.trim()) {
      autoOpenedPanelRef.current = false;
      setPanelOpen(false);
    }
  }, [pendingPermissionItem, pendingQuestionItem, promptDraft]);

  // 动态调整窗口尺寸：顶部中心锚定（macOS 原子 setFrame），展开/收起云鸮本体零跳动
  useEffect(() => {
    let targetWidth = MASCOT_COMPACT_WIDTH;
    let targetHeight = MASCOT_COMPACT_HEIGHT;

    if (menuOpen) {
      targetWidth = MASCOT_MENU_WIDTH;
      targetHeight = Math.min(
        390,
        Math.max(MASCOT_MENU_MIN_HEIGHT, measuredContentHeight > 0 ? measuredContentHeight + 24 : 320),
      );
    } else if (panelOpen) {
      targetWidth = MASCOT_PANEL_WIDTH;
      const estimatedHeight =
        MASCOT_COMPACT_HEIGHT +
        (pendingPermissionItem ? 116 : pendingQuestionItem ? 132 : sessionSnapshot?.recentEvent ? 74 : 0) +
        Math.max(1, panelSessions.length) * 48 +
        68;
      const desired = measuredContentHeight > 140 ? measuredContentHeight + 24 : estimatedHeight;
      targetHeight = Math.min(MASCOT_MAX_HEIGHT, Math.max(MASCOT_PANEL_MIN_HEIGHT, desired));
    }

    const prev = lastWindowSizeRef.current;
    if (prev.width === targetWidth && Math.abs(prev.height - targetHeight) < 2) return;
    lastWindowSizeRef.current = { width: targetWidth, height: targetHeight };
    // 窗口自适应缩放会触发系统 onMoved，短时忽略以免误触发拖拽起飞动画
    ignoreMoveUntilRef.current = Date.now() + 320;
    void wiseMascotSetWindowSize(targetWidth, targetHeight).catch(() => {
      /* 忽略非桌面环境或窗口关闭异常 */
    });
  }, [
    menuOpen,
    panelOpen,
    measuredContentHeight,
    pendingPermissionItem,
    pendingQuestionItem,
    panelSessions.length,
    sessionSnapshot?.recentEvent,
  ]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const n = await wiseNotificationUnreadTotal();
        if (!cancelled) setTotal(Number(n));
      } catch {
        if (!cancelled) setTotal(0);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // 瞬态外部状态覆盖（如 done/error）自动衰减，避免滞留覆盖真实快照
  useEffect(() => {
    if (overrideResetTimerRef.current) {
      clearTimeout(overrideResetTimerRef.current);
      overrideResetTimerRef.current = null;
    }
    if (!overrideState) return;
    if (overrideState === "sleep") {
      setSleeping(true);
      setOverrideState(null);
      return;
    }
    overrideResetTimerRef.current = setTimeout(() => {
      overrideResetTimerRef.current = null;
      setOverrideState(null);
    }, TRANSIENT_OVERRIDE_RESET_MS);
    return () => {
      if (overrideResetTimerRef.current) {
        clearTimeout(overrideResetTimerRef.current);
        overrideResetTimerRef.current = null;
      }
    };
  }, [overrideState]);

  // 长时间空闲自动进入安睡态，悬停/点击/拖拽/新消息或会话活动立刻唤醒
  useEffect(() => {
    if (petState !== "idle" || total > 0 || runningCount > 0 || menuOpen || panelOpen || dragging) {
      return;
    }
    const timer = setTimeout(() => {
      setSleeping(true);
    }, IDLE_AUTO_SLEEP_MS);
    return () => clearTimeout(timer);
  }, [petState, total, runningCount, menuOpen, panelOpen, dragging, activityTick]);

  // 桌面空闲自主漫步/巡游：在当前屏幕工作区内轻柔滑翔溜达，遇用户交互或卡片展开立即让位
  useEffect(() => {
    const canRoam =
      prefs.roaming &&
      petState === "idle" &&
      runningCount === 0 &&
      pendingAlertCount === 0 &&
      !dragging &&
      !menuOpen &&
      !panelOpen &&
      !hovering &&
      !patting &&
      !prefersReducedMotion();

    if (!canRoam) {
      stopRoam({ savePosition: true });
      return;
    }

    let disposed = false;

    const scheduleNextStroll = () => {
      if (disposed) return;
      const st = roamStateRef.current;
      if (st.timerId !== null) clearTimeout(st.timerId);
      const delay = hasRoamedOnceRef.current
        ? randRange(ROAM_INTERVAL_MIN_MS, ROAM_INTERVAL_MAX_MS)
        : randRange(ROAM_INITIAL_DELAY_MIN_MS, ROAM_INITIAL_DELAY_MAX_MS);

      const myToken = st.token;
      st.timerId = setTimeout(() => {
        st.timerId = null;
        if (disposed || roamStateRef.current.token !== myToken) return;
        void runOneStroll(myToken);
      }, delay);
    };

    const runOneStroll = async (myToken: number) => {
      const win = getCurrentWindow();
      try {
        const [outerPos, outerSize, factor] = await Promise.all([
          win.outerPosition(),
          win.outerSize(),
          win.scaleFactor(),
        ]);
        if (disposed || roamStateRef.current.token !== myToken) return;

        const safeFactor = factor > 0 ? factor : window.devicePixelRatio || 1;
        const curX = outerPos.x / safeFactor;
        const curY = outerPos.y / safeFactor;
        const winW = outerSize.width > 0 ? outerSize.width / safeFactor : MASCOT_COMPACT_WIDTH;
        const winH = outerSize.height > 0 ? outerSize.height / safeFactor : MASCOT_COMPACT_HEIGHT;

        const area = await resolveLogicalWorkArea(safeFactor);
        if (disposed || roamStateRef.current.token !== myToken) return;

        const target = pickNextRoamTarget(curX, curY, winW, winH, area);
        if (!target) {
          scheduleNextStroll();
          return;
        }

        hasRoamedOnceRef.current = true;
        roamStateRef.current.active = true;
        setRoamingActive(true);
        setDragDir(target.dir);
        triggerHop();

        const duration = randRange(ROAM_DURATION_MIN_MS, ROAM_DURATION_MAX_MS);
        const startTime = performance.now();
        let lastSentX = Math.round(curX);
        let lastSentY = Math.round(curY);

        const step = (now: number) => {
          if (disposed || roamStateRef.current.token !== myToken) return;
          const progress = Math.min(1, (now - startTime) / duration);
          const eased = easeInOutCubic(progress);
          const arcOffsetY = -Math.sin(progress * Math.PI) * ROAM_ARC_HEIGHT_PX;
          const nextX = Math.round(curX + (target.x - curX) * eased);
          const nextY = Math.round(curY + (target.y - curY) * eased + arcOffsetY);

          if (nextX !== lastSentX || nextY !== lastSentY) {
            lastSentX = nextX;
            lastSentY = nextY;
            void win.setPosition(new LogicalPosition(nextX, nextY)).catch(() => {
              /* 忽略窗口销毁时的定位异常 */
            });
          }

          if (progress < 1) {
            roamStateRef.current.rafId = requestAnimationFrame(step);
            return;
          }

          roamStateRef.current.rafId = null;
          roamStateRef.current.active = false;
          setRoamingActive(false);
          setDragDir(0);
          triggerLand();

          void win
            .outerPosition()
            .then((pos) => wiseMascotSavePosition(pos.x, pos.y))
            .catch(() => {
              /* 忽略持久化失败 */
            });

          scheduleNextStroll();
        };

        roamStateRef.current.rafId = requestAnimationFrame(step);
      } catch {
        if (!disposed && roamStateRef.current.token === myToken) {
          scheduleNextStroll();
        }
      }
    };

    scheduleNextStroll();

    return () => {
      disposed = true;
      stopRoam({ savePosition: false });
    };
  }, [
    prefs.roaming,
    petState,
    runningCount,
    pendingAlertCount,
    dragging,
    menuOpen,
    panelOpen,
    hovering,
    patting,
    stopRoam,
    triggerHop,
    triggerLand,
  ]);

  // 失焦时收尾拖拽并收起右键菜单，防止卡在飞行态或滞留菜单
  useEffect(() => {
    const onBlur = () => {
      finishPointerDrag();
      setMenuOpen(false);
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [finishPointerDrag]);

  useEffect(() => {
    let cancelled = false;
    const unsubs: UnlistenFn[] = [];
    void (async () => {
      const u0 = await listen<unknown>(WISE_MASCOT_SESSION_STATE_EVENT, (e) => {
        const snapshot = parseWiseMascotSessionSnapshot(e.payload);
        if (!snapshot) return;
        setSessionSnapshot(snapshot);
        setNowTick(Date.now());
        if (snapshot.petState !== "idle" && snapshot.petState !== "sleep") {
          touchActivity();
        }
      });
      if (cancelled) {
        safeUnlisten(u0);
        return;
      }
      unsubs.push(u0);

      // 窗口打开后主动向主窗口请求一次当前会话快照，避免中途打开错过状态
      void wiseMascotRequestSessionState();

      const u1 = await listen<{ total: number }>("wise-unread-changed", (e) => {
        const n = Number(e.payload.total ?? 0);
        setTotal(n);
        if (n > 0) touchActivity();
      });
      if (cancelled) {
        safeUnlisten(u1);
        return;
      }
      unsubs.push(u1);

      const u2 = await listen<{ state?: WisePetState }>("wise-mascot-state", (e) => {
        const next = e.payload.state;
        if (isValidPetState(next)) {
          if (next !== "sleep") touchActivity();
          setOverrideState(next);
        }
      });
      if (cancelled) {
        safeUnlisten(u2);
        return;
      }
      unsubs.push(u2);

      const uSubmit = await listen<unknown>(WISE_MASCOT_SUBMIT_RESULT_EVENT, (e) => {
        const res = parseWiseMascotSubmitResultPayload(e.payload);
        if (!res) return;
        setSubmittingPrompt(false);
        if (res.ok) {
          setPromptDraft("");
          flashSubmitFeedback({
            tone: "ok",
            text: res.queued ? "会话执行中，已加入待执行队列" : "已发送给会话执行",
          });
        } else {
          flashSubmitFeedback({
            tone: "error",
            text: res.error || "发送失败，请在主窗口查看",
          });
        }
      });
      if (cancelled) {
        safeUnlisten(uSubmit);
        return;
      }
      unsubs.push(uSubmit);

      const win = getCurrentWindow();
      const u3 = await win.onMoved(({ payload: pos }) => {
        const last = lastPosRef.current;
        lastPosRef.current = { x: pos.x, y: pos.y };
        if (
          dragSessionRef.current?.moved ||
          roamStateRef.current.active ||
          Date.now() < ignoreMoveUntilRef.current
        ) {
          return;
        }

        touchActivity();
        if (last) {
          const dx = pos.x - last.x;
          if (dx > 3) setDragDir(1);
          else if (dx < -3) setDragDir(-1);
        }

        if (!moveTimer.current) {
          triggerHop();
        }
        setDragging(true);

        if (dirTimerRef.current) clearTimeout(dirTimerRef.current);
        dirTimerRef.current = setTimeout(() => {
          setDragDir(0);
          dirTimerRef.current = null;
        }, 280);

        if (moveTimer.current) clearTimeout(moveTimer.current);
        moveTimer.current = setTimeout(() => {
          moveTimer.current = null;
          setDragging(false);
          triggerLand();
          void wiseMascotSavePosition(pos.x, pos.y);
        }, 280);
      });
      if (cancelled) {
        safeUnlisten(u3);
        return;
      }
      unsubs.push(u3);
    })();

    return () => {
      cancelled = true;
      if (moveTimer.current) clearTimeout(moveTimer.current);
      if (hopTimerRef.current) clearTimeout(hopTimerRef.current);
      if (landTimerRef.current) clearTimeout(landTimerRef.current);
      if (dirTimerRef.current) clearTimeout(dirTimerRef.current);
      if (overrideResetTimerRef.current) clearTimeout(overrideResetTimerRef.current);
      if (patTimerRef.current) clearTimeout(patTimerRef.current);
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
      if (suppressClickTimerRef.current) clearTimeout(suppressClickTimerRef.current);
      if (dragSessionRef.current?.rafId != null) {
        cancelAnimationFrame(dragSessionRef.current.rafId);
      }
      stopRoam({ savePosition: false });
      for (const u of unsubs) {
        safeUnlisten(u);
      }
    };
  }, [flashSubmitFeedback, stopRoam, touchActivity, triggerHop, triggerLand]);

  // Esc 收起菜单或联动卡片
  useEffect(() => {
    if (!menuOpen && !panelOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuOpen(false);
        autoOpenedPanelRef.current = false;
        setPanelOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [menuOpen, panelOpen]);

  const handlePetPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    stopRoam({ savePosition: false });
    const target = event.currentTarget;
    try {
      target.setPointerCapture(event.pointerId);
    } catch {
      /* 忽略不支持 pointer capture 的环境 */
    }

    const session: DragSession = {
      pointerId: event.pointerId,
      target,
      startScreenX: event.screenX,
      startScreenY: event.screenY,
      lastScreenX: event.screenX,
      lastScreenY: event.screenY,
      startLogicalX: window.screenX,
      startLogicalY: window.screenY,
      moved: false,
      rafId: null,
      pendingLogicalX: null,
      pendingLogicalY: null,
    };
    dragSessionRef.current = session;

    const win = getCurrentWindow();
    void Promise.all([win.outerPosition(), win.scaleFactor()])
      .then(([outerPos, factor]) => {
        if (dragSessionRef.current !== session || session.moved) return;
        const safeFactor = factor > 0 ? factor : 1;
        session.startLogicalX = outerPos.x / safeFactor;
        session.startLogicalY = outerPos.y / safeFactor;
      })
      .catch(() => {
        /* 保持 window.screenX / screenY 兜底值 */
      });
  };

  const handlePetPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const session = dragSessionRef.current;
    if (!session || session.pointerId !== event.pointerId) return;

    const totalDx = event.screenX - session.startScreenX;
    const totalDy = event.screenY - session.startScreenY;

    if (!session.moved) {
      if (Math.hypot(totalDx, totalDy) < DRAG_THRESHOLD_PX) return;
      session.moved = true;
      suppressClickRef.current = true;
      setMenuOpen(false);
      touchActivity();
      setLanding(false);
      setDragging(true);
      triggerHop();
    }

    const stepDx = event.screenX - session.lastScreenX;
    session.lastScreenX = event.screenX;
    session.lastScreenY = event.screenY;

    if (stepDx > 1.2) {
      setDragDir(1);
    } else if (stepDx < -1.2) {
      setDragDir(-1);
    }

    if (dirTimerRef.current) clearTimeout(dirTimerRef.current);
    dirTimerRef.current = setTimeout(() => {
      setDragDir(0);
      dirTimerRef.current = null;
    }, DIR_RESET_MS);

    session.pendingLogicalX = Math.round(session.startLogicalX + totalDx);
    session.pendingLogicalY = Math.round(session.startLogicalY + totalDy);

    if (session.rafId === null) {
      session.rafId = requestAnimationFrame(() => {
        session.rafId = null;
        if (dragSessionRef.current !== session) return;
        flushSessionPosition(session);
      });
    }
  };

  const handlePetPointerUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
    finishPointerDrag(event.pointerId);
  };

  const handlePetPointerCancel = (event: ReactPointerEvent<HTMLButtonElement>) => {
    finishPointerDrag(event.pointerId);
  };

  const handlePetPointerEnter = () => {
    setHovering(true);
    stopRoam({ savePosition: true });
    touchActivity();
  };

  const handlePetPointerLeave = () => {
    setHovering(false);
  };

  const handleOpenSessionOrMain = useCallback(
    (sessionId?: string | null) => {
      setMenuOpen(false);
      autoOpenedPanelRef.current = false;
      setPanelOpen(false);
      touchActivity();
      if (sessionId && sessionId.trim()) {
        void wiseMascotOpenSession(sessionId.trim());
      } else {
        void wiseMainWindowFocus();
      }
    },
    [touchActivity],
  );

  const handlePetClick = () => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    // 有待处理权限或问题时点击萌宠优先展开卡片让用户即时处理；否则直达最高优先级会话或主窗口
    if (pendingAlertCount > 0 && !panelOpen) {
      setMenuOpen(false);
      autoOpenedPanelRef.current = false;
      setPanelOpen(true);
      touchActivity();
      return;
    }
    handleOpenSessionOrMain(sessionSnapshot?.primarySession?.sessionId ?? null);
  };

  const handleBadgeClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    event.preventDefault();
    setMenuOpen(false);
    touchActivity();
    if (pendingAlertCount > 0 || runningCount > 0) {
      autoOpenedPanelRef.current = false;
      setPanelOpen((open) => !open);
      return;
    }
    void wiseMascotOpenNotifications();
  };

  const handleTogglePanel = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    stopRoam({ savePosition: true });
    touchActivity();
    setMenuOpen(false);
    autoOpenedPanelRef.current = false;
    setPanelOpen((open) => !open);
  };

  const handleRespondPermission = (
    sessionId: string,
    permissionId: string,
    response: WiseMascotPermissionResponse,
  ) => {
    if (submittingPermId === permissionId) return;
    setSubmittingPermId(permissionId);
    touchActivity();
    void wiseMascotRespondPermission(sessionId, response);
  };

  const handleAnswerSingleQuestion = (sessionId: string, questionId: string, value: string) => {
    if (submittingQuestionId === questionId) return;
    setSubmittingQuestionId(questionId);
    touchActivity();
    void wiseMascotRespondQuestion(sessionId, [value]);
  };

  const handleToggleQuestionOption = (value: string) => {
    setSelectedQuestionValues((prev) =>
      prev.includes(value) ? prev.filter((item) => item !== value) : [...prev, value],
    );
  };

  const handleSubmitMultiQuestion = (sessionId: string, questionId: string) => {
    if (submittingQuestionId === questionId || selectedQuestionValues.length === 0) return;
    setSubmittingQuestionId(questionId);
    touchActivity();
    void wiseMascotRespondQuestion(sessionId, selectedQuestionValues);
  };

  const handleCancelSession = (event: ReactMouseEvent<HTMLButtonElement>, sessionId: string) => {
    event.stopPropagation();
    touchActivity();
    void wiseMascotCancelSession(sessionId);
  };

  const handleSubmitPrompt = (event?: FormEvent) => {
    event?.preventDefault();
    const text = promptDraft.trim();
    if (!text || submittingPrompt) return;
    touchActivity();
    autoOpenedPanelRef.current = false;
    setSubmittingPrompt(true);
    void wiseMascotSubmitPrompt(text, promptTargetSession?.sessionId ?? sessionSnapshot?.activeSessionId);
  };

  const handlePromptKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      handleSubmitPrompt();
    }
  };

  const handleCreateNewSession = () => {
    setMenuOpen(false);
    autoOpenedPanelRef.current = false;
    setPanelOpen(false);
    touchActivity();
    void wiseMascotNewSession();
  };

  const handlePetContextMenu = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    stopRoam({ savePosition: true });
    touchActivity();
    setPanelOpen(false);
    setMenuOpen((open) => !open);
  };

  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => {
      const root = rootRef.current;
      if (!root) return;
      const target = event.target;
      if (!(target instanceof Node) || !root.contains(target)) return;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
      event.preventDefault();
      event.stopPropagation();
      stopRoam({ savePosition: true });
      touchActivity();
      setPanelOpen(false);
      setMenuOpen((open) => !open);
    };
    window.addEventListener("contextmenu", onContextMenu);
    return () => window.removeEventListener("contextmenu", onContextMenu);
  }, [stopRoam, touchActivity]);

  const handleMarkRead = () => {
    setMenuOpen(false);
    touchActivity();
    void wiseNotificationMarkAllRead().then(() => {
      refreshTotal();
      if (runningCount === 0 && pendingAlertCount === 0) {
        setOverrideState("done");
      }
    });
  };

  const handleHide = () => {
    setMenuOpen(false);
    setPanelOpen(false);
    stopRoam({ savePosition: false });
    void wiseMascotHide();
  };

  const handleToggleRoaming = () => {
    const next = !prefs.roaming;
    if (!next) {
      stopRoam({ savePosition: true });
    }
    updatePrefs({ roaming: next });
  };

  const handleSelectSkin = (skin: WisePetSkin) => {
    updatePrefs({ skin });
  };

  const handleSelectAccessory = (accessory: WisePetAccessory) => {
    updatePrefs({ accessory });
  };

  const pill = useMemo(
    () => resolvePillDisplay(sessionSnapshot, nowTick, total, petState),
    [sessionSnapshot, nowTick, total, petState],
  );

  const badgeInfo = useMemo(() => {
    if (pendingAlertCount > 0) {
      return {
        label: pendingAlertCount > 99 ? "99+" : String(pendingAlertCount),
        className: "app-mascot-badge is-alert",
        title: `${pendingAlertCount} 项待确认，点击展开`,
      };
    }
    if (runningCount > 0) {
      return {
        label: runningCount > 99 ? "99+" : String(runningCount),
        className: "app-mascot-badge is-running",
        title: `${runningCount} 个会话正在执行，点击展开`,
      };
    }
    if (total > 0) {
      return {
        label: total > 99 ? "99+" : String(total),
        className: "app-mascot-badge",
        title: `${total} 条未读，点击展开通知面板`,
      };
    }
    return null;
  }, [pendingAlertCount, runningCount, total]);

  const petButtonClassName = [
    "app-mascot-pet",
    dragging ? "is-dragging" : "",
    roamingActive ? "is-roaming" : "",
    hopping ? "is-hopping" : "",
    landing ? "is-landing" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const primaryRunningSession =
    sessionSnapshot?.primarySession && isRunningSessionItem(sessionSnapshot.primarySession)
      ? sessionSnapshot.primarySession
      : null;

  const recentOutcome =
    !pendingPermissionItem && !pendingQuestionItem ? sessionSnapshot?.recentEvent ?? null : null;

  const promptPlaceholder = promptTargetSession
    ? isRunningSessionItem(promptTargetSession)
      ? `追加到「${promptTargetSession.title}」队列…`
      : `给「${promptTargetSession.title}」发指令…`
    : sessionSnapshot?.activeRepositoryName
      ? `在「${sessionSnapshot.activeRepositoryName}」开始对话…`
      : "发送快捷指令…";

  return (
    <div className="app-mascot-root" ref={rootRef}>
      <div className="app-mascot-stack" ref={stackRef}>
        <div className="app-mascot-pet-wrap">
          <button
            type="button"
            className={petButtonClassName}
            title={
              pendingAlertCount > 0
                ? "云鸮 · 有待确认请求，点击展开处理 · 按住拖动 · 右键设置"
                : sessionSnapshot?.primarySession
                  ? `云鸮 · 点击直达「${sessionSnapshot.primarySession.title}」 · 按住拖动 · 右键设置`
                  : "云鸮 · 按住拖动移动 · 空闲自主巡游 · 点击回主窗口 · 右键设置"
            }
            aria-label={
              badgeInfo ? `Wise 云鸮萌宠，${badgeInfo.title}` : `Wise 云鸮萌宠，${pill.text}`
            }
            onPointerDown={handlePetPointerDown}
            onPointerMove={handlePetPointerMove}
            onPointerUp={handlePetPointerUp}
            onPointerCancel={handlePetPointerCancel}
            onPointerEnter={handlePetPointerEnter}
            onPointerLeave={handlePetPointerLeave}
            onClick={handlePetClick}
            onContextMenu={handlePetContextMenu}
          >
            <span className="app-mascot-pet-sprite">
              <WisePetSprite
                state={petState}
                direction={dragDir}
                skin={prefs.skin}
                accessory={prefs.accessory}
                patting={patting}
                dragging={dragging}
                roaming={roamingActive}
              />
            </span>
          </button>

          {badgeInfo ? (
            <button
              type="button"
              className={badgeInfo.className}
              title={badgeInfo.title}
              aria-label={badgeInfo.title}
              onClick={handleBadgeClick}
            >
              {badgeInfo.label}
            </button>
          ) : null}
        </div>

        {/* 实时会话状态胶囊：居中贴合在云鸮下方，点击向下展开/收起联动卡片 */}
        <button
          type="button"
          className={`app-mascot-status-pill is-${pill.tone}${panelOpen ? " is-open" : ""}`}
          title={pill.title}
          aria-expanded={panelOpen}
          onClick={handleTogglePanel}
        >
          <span className="app-mascot-status-dot" aria-hidden="true" />
          <span className="app-mascot-status-text">{pill.text}</span>
          <span className="app-mascot-status-caret" aria-hidden="true">
            {panelOpen ? "▴" : "▾"}
          </span>
        </button>

        {/* 向下展开的完整会话执行联动卡片 */}
        {panelOpen && !menuOpen ? (
          <div className="app-mascot-panel" role="region" aria-label="会话执行联动">
            {pendingPermissionItem?.permission ? (
              <div className="app-mascot-perm-box">
                <div className="app-mascot-perm-head">
                  <span className="app-mascot-perm-tag">权限确认</span>
                  <span className="app-mascot-perm-tool" title={pendingPermissionItem.permission.tool}>
                    {pendingPermissionItem.permission.tool}
                  </span>
                  <span className="app-mascot-perm-session" title={pendingPermissionItem.title}>
                    {pendingPermissionItem.title}
                  </span>
                </div>
                <div className="app-mascot-perm-desc" title={pendingPermissionItem.permission.description}>
                  {pendingPermissionItem.permission.description}
                </div>
                <div className="app-mascot-perm-actions">
                  <button
                    type="button"
                    className="app-mascot-perm-btn is-allow"
                    disabled={submittingPermId === pendingPermissionItem.permission.id}
                    onClick={() =>
                      handleRespondPermission(
                        pendingPermissionItem.sessionId,
                        pendingPermissionItem.permission!.id,
                        "allow_once",
                      )
                    }
                  >
                    放行
                  </button>
                  <button
                    type="button"
                    className="app-mascot-perm-btn is-always"
                    title="始终允许此类工具权限"
                    disabled={submittingPermId === pendingPermissionItem.permission.id}
                    onClick={() =>
                      handleRespondPermission(
                        pendingPermissionItem.sessionId,
                        pendingPermissionItem.permission!.id,
                        "allow_always",
                      )
                    }
                  >
                    始终
                  </button>
                  <button
                    type="button"
                    className="app-mascot-perm-btn is-deny"
                    disabled={submittingPermId === pendingPermissionItem.permission.id}
                    onClick={() =>
                      handleRespondPermission(
                        pendingPermissionItem.sessionId,
                        pendingPermissionItem.permission!.id,
                        "deny",
                      )
                    }
                  >
                    拒绝
                  </button>
                  <button
                    type="button"
                    className="app-mascot-perm-btn is-view"
                    onClick={() => handleOpenSessionOrMain(pendingPermissionItem.sessionId)}
                  >
                    查看
                  </button>
                </div>
              </div>
            ) : pendingQuestionItem?.question ? (
              <div className="app-mascot-perm-box is-question">
                <div className="app-mascot-perm-head">
                  <span className="app-mascot-perm-tag">
                    {pendingQuestionItem.question.multiSelect ? "多选确认" : "等待回答"}
                  </span>
                  <span className="app-mascot-perm-tool">{pendingQuestionItem.title}</span>
                </div>
                <div className="app-mascot-perm-desc" title={pendingQuestionItem.question.text}>
                  {pendingQuestionItem.question.text}
                </div>
                {pendingQuestionItem.question.options.length > 0 ? (
                  <div className="app-mascot-question-options">
                    {pendingQuestionItem.question.options.map((opt) => {
                      const selected = selectedQuestionValues.includes(opt.value);
                      const disabled = submittingQuestionId === pendingQuestionItem.question?.id;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          className={`app-mascot-question-opt${selected ? " is-selected" : ""}`}
                          disabled={disabled}
                          title={opt.label}
                          onClick={() => {
                            if (pendingQuestionItem.question?.multiSelect) {
                              handleToggleQuestionOption(opt.value);
                            } else {
                              handleAnswerSingleQuestion(
                                pendingQuestionItem.sessionId,
                                pendingQuestionItem.question!.id,
                                opt.value,
                              );
                            }
                          }}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
                <div className="app-mascot-perm-actions">
                  {pendingQuestionItem.question.multiSelect &&
                  pendingQuestionItem.question.options.length > 0 ? (
                    <button
                      type="button"
                      className="app-mascot-perm-btn is-allow"
                      disabled={
                        selectedQuestionValues.length === 0 ||
                        submittingQuestionId === pendingQuestionItem.question.id
                      }
                      onClick={() =>
                        handleSubmitMultiQuestion(
                          pendingQuestionItem.sessionId,
                          pendingQuestionItem.question!.id,
                        )
                      }
                    >
                      提交 ({selectedQuestionValues.length})
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="app-mascot-perm-btn is-view"
                    onClick={() => handleOpenSessionOrMain(pendingQuestionItem.sessionId)}
                  >
                    前往会话
                  </button>
                </div>
              </div>
            ) : recentOutcome ? (
              <div
                className={`app-mascot-outcome-banner is-${recentOutcome.kind}`}
                role="button"
                tabIndex={0}
                onClick={() => handleOpenSessionOrMain(recentOutcome.sessionId)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    handleOpenSessionOrMain(recentOutcome.sessionId);
                  }
                }}
              >
                <div className="app-mascot-outcome-head">
                  <span className="app-mascot-outcome-title">{recentOutcome.summary}</span>
                  <span className="app-mascot-outcome-link">查看 →</span>
                </div>
                {recentOutcome.previewText ? (
                  <div className="app-mascot-outcome-preview" title={recentOutcome.previewText}>
                    {recentOutcome.previewText}
                  </div>
                ) : null}
              </div>
            ) : null}

            {panelSessions.length > 0 ? (
              <div className="app-mascot-session-list">
                {panelSessions.map((item) => {
                  const running = isRunningSessionItem(item);
                  const dur = running ? formatMascotDuration(item.startedAt, null, nowTick) : "";
                  const subText = dur ? `${item.activityLabel} · ${dur}` : item.activityLabel;
                  const showRepoTag =
                    Boolean(item.repositoryName) &&
                    item.repositoryName.toLowerCase() !== item.title.toLowerCase();
                  const showPreview =
                    Boolean(item.previewText) &&
                    item.phase !== "permission" &&
                    item.phase !== "question" &&
                    (running || item.phase === "error" || item.isActive);

                  return (
                    <div
                      key={item.sessionId}
                      className={`app-mascot-session-row is-${item.phase}${item.isActive ? " is-active" : ""}`}
                      role="button"
                      tabIndex={0}
                      title={`点击跳转到会话：${item.title}`}
                      onClick={() => handleOpenSessionOrMain(item.sessionId)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          handleOpenSessionOrMain(item.sessionId);
                        }
                      }}
                    >
                      <span className={`app-mascot-session-dot is-${item.phase}`} aria-hidden="true" />
                      <span className="app-mascot-session-meta">
                        <span className="app-mascot-session-head">
                          <span className="app-mascot-session-title">{item.title}</span>
                          {showRepoTag ? (
                            <span className="app-mascot-session-repo">{item.repositoryName}</span>
                          ) : null}
                          {item.isActive ? <span className="app-mascot-session-current">当前</span> : null}
                        </span>
                        <span className="app-mascot-session-sub">{subText}</span>
                        {showPreview ? (
                          <span className="app-mascot-session-preview" title={item.previewText}>
                            {item.previewText}
                          </span>
                        ) : null}
                      </span>
                      {running ? (
                        <button
                          type="button"
                          className="app-mascot-session-stop"
                          title="停止此会话"
                          aria-label={`停止会话 ${item.title}`}
                          onClick={(e) => handleCancelSession(e, item.sessionId)}
                        >
                          <span className="app-mascot-stop-square" aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : (
              <button
                type="button"
                className="app-mascot-empty-btn"
                onClick={() => handleOpenSessionOrMain(null)}
              >
                当前无运行中会话 · 打开主窗口
              </button>
            )}

            {/* 快捷指令输入栏：不离开当前桌面即可直接向会话派发指令或新建会话 */}
            <form className="app-mascot-composer" onSubmit={handleSubmitPrompt}>
              <input
                ref={promptInputRef}
                type="text"
                className="app-mascot-composer-input"
                value={promptDraft}
                disabled={submittingPrompt}
                placeholder={promptPlaceholder}
                aria-label="向会话发送快捷指令"
                onChange={(e) => setPromptDraft(e.target.value)}
                onKeyDown={handlePromptKeyDown}
              />
              <button
                type="submit"
                className="app-mascot-composer-send"
                disabled={!promptDraft.trim() || submittingPrompt}
                title={
                  promptTargetSession && isRunningSessionItem(promptTargetSession)
                    ? "加入会话待执行队列"
                    : "发送指令到会话"
                }
                aria-label="发送指令"
              >
                ↑
              </button>
              <button
                type="button"
                className="app-mascot-composer-new"
                title="在主窗口新建会话"
                aria-label="新建会话"
                onClick={handleCreateNewSession}
              >
                +
              </button>
            </form>

            {submitFeedback ? (
              <div className={`app-mascot-feedback is-${submitFeedback.tone}`} role="status">
                {submitFeedback.text}
              </div>
            ) : null}
          </div>
        ) : null}

        {menuOpen ? (
          <div className="app-mascot-menu" role="menu">
            <div className="app-mascot-menu-section" aria-label="皮肤与配饰">
              <div className="app-mascot-swatch-row">
                {WISE_PET_SKINS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`app-mascot-swatch${prefs.skin === item.id ? " is-active" : ""}`}
                    style={{ backgroundColor: item.swatch }}
                    title={`皮肤：${item.label}`}
                    aria-label={`皮肤：${item.label}`}
                    aria-pressed={prefs.skin === item.id}
                    onClick={() => handleSelectSkin(item.id)}
                  />
                ))}
              </div>
              <div className="app-mascot-pill-row">
                {WISE_PET_ACCESSORIES.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`app-mascot-pill${prefs.accessory === item.id ? " is-active" : ""}`}
                    title={`配饰：${item.label}`}
                    aria-label={`配饰：${item.label}`}
                    aria-pressed={prefs.accessory === item.id}
                    onClick={() => handleSelectAccessory(item.id)}
                  >
                    {item.shortLabel}
                  </button>
                ))}
              </div>
            </div>
            <div className="app-mascot-menu-divider" />
            {primaryRunningSession ? (
              <button
                type="button"
                className="app-mascot-menu-item is-danger"
                role="menuitem"
                onClick={(e) => {
                  setMenuOpen(false);
                  handleCancelSession(e, primaryRunningSession.sessionId);
                }}
              >
                停止：{primaryRunningSession.title}
              </button>
            ) : null}
            <button
              type="button"
              className="app-mascot-menu-item"
              role="menuitem"
              onClick={() => handleOpenSessionOrMain(sessionSnapshot?.primarySession?.sessionId ?? null)}
            >
              {sessionSnapshot?.primarySession ? "跳转到活跃会话" : "打开主窗口"}
            </button>
            <button
              type="button"
              className="app-mascot-menu-item"
              role="menuitem"
              onClick={handleCreateNewSession}
            >
              新建会话
            </button>
            <button type="button" className="app-mascot-menu-item" role="menuitem" onClick={triggerPat}>
              摸摸头
            </button>
            <button
              type="button"
              className="app-mascot-menu-item"
              role="menuitemcheckbox"
              aria-checked={prefs.roaming}
              onClick={handleToggleRoaming}
            >
              {prefs.roaming ? "漫步：开" : "漫步：关"}
            </button>
            <button type="button" className="app-mascot-menu-item" role="menuitem" onClick={handleMarkRead}>
              全部已读
            </button>
            <button type="button" className="app-mascot-menu-item" role="menuitem" onClick={handleHide}>
              隐藏宠物
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(<MascotApp />);
