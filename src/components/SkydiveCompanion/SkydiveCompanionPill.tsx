import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Button, Input, Segmented, Select, Tooltip } from "antd";
import {
  AimOutlined,
  AudioMutedOutlined,
  AudioOutlined,
  CloseOutlined,
  EyeOutlined,
  LockOutlined,
  PauseOutlined,
  PlayCircleOutlined,
  SendOutlined,
  StopOutlined,
  ThunderboltOutlined,
  UnorderedListOutlined,
} from "@ant-design/icons";
import {
  clearSkydiveAnnotations,
  clearSkydiveEvents,
  hideSkydiveCompanion,
  listSkydiveRunningApps,
  pingSkydiveScreenPoint,
  resetSkydiveCompanionPosition,
  resolveSkydiveConfirmation,
  runSkydiveVisualDemo,
  setComputerUsePaused,
  triggerSkydiveEmergencyStop,
  type ComputerUseConfig,
  type RunningDesktopApp,
  type SkydiveActionSpeed,
  type SkydiveExecutionMode,
  type SkydivePhase,
  type SkydiveRuntimeSnapshot,
} from "../../services/computerUse";
import { wiseHudSubmit } from "../../services/wiseHud";
import {
  parseWiseHudSubmitResultPayload,
  WISE_HUD_SUBMIT_RESULT_EVENT,
} from "../../utils/wiseHudSnapshot";
import { safeUnlisten } from "../../utils/safeTauriUnlisten";
import { useComposerSpeechDictation } from "../../hooks/useComposerSpeechDictation";
import { useComposerSpeechPreferences } from "../../hooks/useComposerSpeechPreferences";
import "./SkydiveCompanionPill.css";

export interface SkydiveCompanionPillProps {
  snapshot: SkydiveRuntimeSnapshot;
  config: ComputerUseConfig;
  onUpdateConfig: (patch: Partial<ComputerUseConfig>) => Promise<void>;
  onDesiredHeightChange?: (height: number) => void;
}

const COMPACT_HEIGHT = 64;
const QUICK_COMMAND_EXTRA = 56;
const SAFETY_CARD_EXTRA = 158;
const DRAWER_EXTRA = 316;

export function skydivePhaseLabel(phase: SkydivePhase): string {
  switch (phase) {
    case "observing":
      return "正在观察窗口";
    case "acting":
      return "桌面操控中";
    case "dry_run":
      return "预演演示中";
    case "awaiting_confirmation":
      return "等待安全确认";
    case "paused":
      return "已暂停操控";
    case "emergency_stopped":
      return "已紧急急停";
    case "idle":
    default:
      return "Skydive 就绪";
  }
}

export function skydiveModeShortLabel(mode: SkydiveExecutionMode): string {
  switch (mode) {
    case "drive":
      return "协同";
    case "dry_run":
      return "预演";
    case "background":
    default:
      return "后台";
  }
}

export function computeSkydiveWindowHeight(
  hasConfirmation: boolean,
  drawerOpen: boolean,
  commandOpen: boolean,
): number {
  let h = COMPACT_HEIGHT;
  if (hasConfirmation) h += SAFETY_CARD_EXTRA;
  if (drawerOpen) h += DRAWER_EXTRA;
  if (commandOpen) h += QUICK_COMMAND_EXTRA;
  return Math.min(480, h);
}

export function SkydiveCompanionPill({
  snapshot,
  config,
  onUpdateConfig,
  onDesiredHeightChange,
}: SkydiveCompanionPillProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const [commandText, setCommandText] = useState("");
  const [interimTranscript, setInterimTranscript] = useState("");
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [sendingCommand, setSendingCommand] = useState(false);
  const [commandFeedback, setCommandFeedback] = useState<string | null>(null);
  const [runningApps, setRunningApps] = useState<RunningDesktopApp[]>([]);
  const [demoRunning, setDemoRunning] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const waveRef = useRef<HTMLDivElement | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { prefs: speechPrefs } = useComposerSpeechPreferences();

  const pendingConfirm = snapshot.pendingConfirmation;

  const speech = useComposerSpeechDictation({
    enabled: true,
    speechEngineMode: speechPrefs.speechEngineMode,
    senseVoiceLang: speechPrefs.senseVoiceLang,
    onSegmentInterim: (text) => {
      setInterimTranscript(text);
    },
    onSegmentFinal: (text) => {
      const cleaned = text.trim();
      setInterimTranscript("");
      if (cleaned) {
        setCommandText((prev) => (prev.trim() ? `${prev.trim()} ${cleaned}` : cleaned));
      }
    },
    onListeningEnd: () => {
      setInterimTranscript("");
    },
    onError: (err) => {
      setSpeechError(err);
    },
  });

  useEffect(() => {
    speech.setAudioLevelSink((level) => {
      if (waveRef.current) {
        waveRef.current.style.setProperty("--skydive-audio-level", String(Math.min(1, Math.max(0.08, level))));
      }
    });
    return () => speech.setAudioLevelSink(null);
  }, [speech]);

  useEffect(() => {
    if (!drawerOpen) return;
    void listSkydiveRunningApps()
      .then(setRunningApps)
      .catch(() => undefined);
  }, [drawerOpen]);

  useEffect(() => {
    if (!pendingConfirm) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 250);
    return () => clearInterval(timer);
  }, [pendingConfirm]);

  const desiredHeight = useMemo(
    () => computeSkydiveWindowHeight(Boolean(pendingConfirm), drawerOpen, commandOpen),
    [pendingConfirm, drawerOpen, commandOpen],
  );

  useEffect(() => {
    onDesiredHeightChange?.(desiredHeight);
  }, [desiredHeight, onDesiredHeightChange]);

  const handleConfirmDecision = useCallback(
    async (approved: boolean) => {
      if (!pendingConfirm) return;
      await resolveSkydiveConfirmation(pendingConfirm.id, approved).catch(() => undefined);
    },
    [pendingConfirm],
  );

  const handleToggleVoice = useCallback(() => {
    setSpeechError(null);
    if (!speech.listening && !commandOpen) {
      setCommandOpen(true);
    }
    speech.toggle();
  }, [commandOpen, speech]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (pendingConfirm) {
        if (e.key === "Enter") {
          e.preventDefault();
          void handleConfirmDecision(true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          void handleConfirmDecision(false);
        }
        return;
      }
      // Cmd+D toggles voice/text command mode (matching OpenAI Skydive shortcut)
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "d") {
        e.preventDefault();
        handleToggleVoice();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pendingConfirm, handleConfirmDecision, handleToggleVoice]);

  const handleDragStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, input, textarea, .ant-segmented, .ant-select")) return;
    void getCurrentWindow().startDragging().catch(() => undefined);
  };

  const handleTogglePause = async () => {
    if (snapshot.paused) {
      await setComputerUsePaused(false).catch(() => undefined);
    } else {
      await triggerSkydiveEmergencyStop("已从 Skydive 浮窗暂停").catch(() => undefined);
    }
  };

  const effectiveInputText = interimTranscript
    ? (commandText.trim() ? `${commandText.trim()} ${interimTranscript}` : interimTranscript)
    : commandText;

  const showTransientFeedback = useCallback((text: string, ms = 2600) => {
    setCommandFeedback(text);
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = setTimeout(() => setCommandFeedback(null), ms);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void listen<unknown>(WISE_HUD_SUBMIT_RESULT_EVENT, (event) => {
      const res = parseWiseHudSubmitResultPayload(event.payload);
      if (!res) return;
      if (res.queued) {
        showTransientFeedback("会话执行中，指令已加入待执行队列", 3200);
      } else {
        showTransientFeedback("当前会话正忙或无活动会话，指令未投递", 3200);
      }
    })
      .then((fn) => {
        if (cancelled) safeUnlisten(fn);
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      if (unlisten) safeUnlisten(unlisten);
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    };
  }, [showTransientFeedback]);

  const handleSendCommand = async () => {
    if (speech.listening) {
      speech.stop();
    }
    const trimmed = effectiveInputText.trim();
    if (!trimmed || sendingCommand) return;
    setSendingCommand(true);
    try {
      await wiseHudSubmit(trimmed);
      setCommandText("");
      setInterimTranscript("");
      setCommandOpen(false);
      showTransientFeedback("已下发指令至当前会话");
    } catch (err) {
      showTransientFeedback(err instanceof Error ? err.message : "发送指令失败", 3200);
    } finally {
      setSendingCommand(false);
    }
  };

  const handleRunDemo = async () => {
    if (demoRunning) return;
    setDemoRunning(true);
    try {
      await runSkydiveVisualDemo();
    } finally {
      setDemoRunning(false);
    }
  };

  const phaseClass = `skydive-pill--${snapshot.phase}`;
  const modeClass = `skydive-mode--${snapshot.executionMode}`;

  const confirmRemainingMs = pendingConfirm ? Math.max(0, pendingConfirm.expiresAtMs - nowMs) : 0;
  const confirmTotalMs = pendingConfirm
    ? Math.max(1000, pendingConfirm.expiresAtMs - pendingConfirm.createdAtMs)
    : 60000;
  const confirmPercent = Math.min(100, Math.max(0, (confirmRemainingMs / confirmTotalMs) * 100));

  const primaryTitle = speech.listening
    ? "正在聆听语音指令…"
    : snapshot.activeApp
      ? `${snapshot.activeApp}${snapshot.stepTotal > 0 ? ` · ${snapshot.stepIndex}/${snapshot.stepTotal}` : ""}`
      : skydivePhaseLabel(snapshot.phase);

  const secondarySubtitle = speechError
    ? speechError
    : commandFeedback
      ? commandFeedback
      : speech.listening
        ? interimTranscript || "说完后点击麦克风或按 Enter 立即下发"
        : snapshot.currentActionLabel ||
          (snapshot.paused
            ? "已暂停 · 点击右侧恢复或继续下发指令"
            : config.skydiveDoubleEscStop
              ? "双击 Esc 随时急停 · ⌘D 语音指令"
              : "实时视觉协同已就绪");

  const runningAppOptions = useMemo(() => {
    const seen = new Set<string>();
    const opts: Array<{ label: string; value: string }> = [];
    for (const app of runningApps) {
      if (seen.has(app.name)) continue;
      seen.add(app.name);
      opts.push({ label: app.name, value: app.name });
    }
    if (config.skydivePrivateScopeApp && !seen.has(config.skydivePrivateScopeApp)) {
      opts.unshift({
        label: config.skydivePrivateScopeApp,
        value: config.skydivePrivateScopeApp,
      });
    }
    return opts;
  }, [runningApps, config.skydivePrivateScopeApp]);

  return (
    <div className={`skydive-root ${phaseClass} ${modeClass}${speech.listening ? " is-listening" : ""}`}>
      <div className="skydive-stack">
        {/* Interactive High-Risk Safety Confirmation Card */}
        {pendingConfirm ? (
          <section className="skydive-safety-card" role="alertdialog" aria-label="高风险操作安全确认">
            <div className="skydive-safety-card__header">
              <span className="skydive-safety-card__badge">安全拦截 · 需确认</span>
              <span className="skydive-safety-card__timer">
                {Math.ceil(confirmRemainingMs / 1000)}s
              </span>
            </div>
            <div className="skydive-safety-card__title">
              {pendingConfirm.app ? `${pendingConfirm.app} · ` : ""}
              {pendingConfirm.actionSummary}
            </div>
            <div className="skydive-safety-card__reason">{pendingConfirm.reason}</div>
            <div className="skydive-safety-card__progress">
              <div
                className="skydive-safety-card__progress-bar"
                style={{ width: `${confirmPercent}%` }}
              />
            </div>
            <div className="skydive-safety-card__actions">
              <Button
                size="small"
                danger
                icon={<StopOutlined />}
                onClick={() => void handleConfirmDecision(false)}
              >
                拦截中止 (Esc)
              </Button>
              <Button
                size="small"
                type="primary"
                onClick={() => void handleConfirmDecision(true)}
              >
                允许本次执行 (Enter)
              </Button>
            </div>
          </section>
        ) : null}

        {/* Expandable Controls & Live Action Feed Drawer */}
        {drawerOpen ? (
          <section className="skydive-drawer" aria-label="Skydive 实时控制与动作流">
            <div className="skydive-drawer__controls">
              <div className="skydive-drawer__row">
                <span className="skydive-drawer__label">执行模式</span>
                <Segmented
                  size="small"
                  value={config.skydiveExecutionMode}
                  options={[
                    { label: "后台无感", value: "background" },
                    { label: "前台协同", value: "drive" },
                    { label: "预演模式", value: "dry_run" },
                  ]}
                  onChange={(val) =>
                    void onUpdateConfig({ skydiveExecutionMode: val as SkydiveExecutionMode })
                  }
                />
              </div>
              <div className="skydive-drawer__row">
                <span className="skydive-drawer__label">动作节奏</span>
                <Segmented
                  size="small"
                  value={config.skydiveActionSpeed}
                  options={[
                    { label: "极速", value: "instant" },
                    { label: "标准", value: "normal" },
                    { label: "演示", value: "deliberate" },
                  ]}
                  onChange={(val) =>
                    void onUpdateConfig({ skydiveActionSpeed: val as SkydiveActionSpeed })
                  }
                />
              </div>
              <div className="skydive-drawer__row">
                <span className="skydive-drawer__label">隐私锁窗</span>
                <div className="skydive-drawer__scope">
                  <Select
                    size="small"
                    showSearch
                    allowClear
                    placement="topLeft"
                    listHeight={128}
                    style={{ width: "100%" }}
                    placeholder="选择运行中的应用（留空则不限）"
                    value={config.skydivePrivateScopeApp ?? undefined}
                    options={runningAppOptions}
                    onChange={(val) =>
                      void onUpdateConfig({ skydivePrivateScopeApp: val ? String(val) : null })
                    }
                    onOpenChange={(open) => {
                      if (open) {
                        void listSkydiveRunningApps()
                          .then(setRunningApps)
                          .catch(() => undefined);
                      }
                    }}
                  />
                </div>
              </div>
            </div>

            <div className="skydive-drawer__feed-header">
              <span>实时动作流（{snapshot.recentEvents.length}）</span>
              <div className="skydive-drawer__feed-tools">
                <Button
                  size="small"
                  type="text"
                  loading={demoRunning}
                  icon={<EyeOutlined />}
                  onClick={() => void handleRunDemo()}
                >
                  预演效果
                </Button>
                <Button
                  size="small"
                  type="text"
                  onClick={() => void clearSkydiveAnnotations().catch(() => undefined)}
                >
                  清标注
                </Button>
                <Button
                  size="small"
                  type="text"
                  disabled={snapshot.recentEvents.length === 0}
                  onClick={() => void clearSkydiveEvents().catch(() => undefined)}
                >
                  清空
                </Button>
              </div>
            </div>

            <div className="skydive-drawer__feed">
              {snapshot.recentEvents.length === 0 ? (
                <div className="skydive-drawer__empty">
                  暂无桌面动作。点击上方「预演效果」可立即体验 Skydive 光晕、光标、按键 HUD 与聚光灯圈选。
                </div>
              ) : (
                snapshot.recentEvents.map((ev) => {
                  const hasPoint = typeof ev.x === "number" && typeof ev.y === "number";
                  return (
                    <div
                      key={ev.id}
                      className={`skydive-event skydive-event--${ev.status}${hasPoint ? " skydive-event--clickable" : ""}`}
                      role={hasPoint ? "button" : undefined}
                      tabIndex={hasPoint ? 0 : undefined}
                      title={hasPoint ? `${ev.label}（点击在屏幕上重新定位高亮）` : ev.label}
                      onClick={() => {
                        if (hasPoint) {
                          void pingSkydiveScreenPoint(ev.x!, ev.y!, ev.label).catch(() => undefined);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (hasPoint && (e.key === "Enter" || e.key === " ")) {
                          e.preventDefault();
                          void pingSkydiveScreenPoint(ev.x!, ev.y!, ev.label).catch(() => undefined);
                        }
                      }}
                    >
                      <span className="skydive-event__dot" />
                      <span className="skydive-event__tier">{ev.routeTier}</span>
                      <span className="skydive-event__label">{ev.label}</span>
                      {hasPoint ? <AimOutlined className="skydive-event__aim" aria-hidden="true" /> : null}
                      {ev.durationMs != null ? (
                        <span className="skydive-event__ms">{ev.durationMs}ms</span>
                      ) : null}
                    </div>
                  );
                })
              )}
            </div>
          </section>
        ) : null}

        {/* Quick Voice / Text Command Input Bar */}
        {commandOpen ? (
          <div className="skydive-command-bar">
            {speech.listening ? (
              <div ref={waveRef} className="skydive-voice-wave" aria-hidden="true">
                <span />
                <span />
                <span />
                <span />
              </div>
            ) : null}
            <Input
              size="small"
              autoFocus
              value={effectiveInputText}
              placeholder={
                speech.listening
                  ? "正在实时转写语音…"
                  : "输入或说出指令发送至 Wise 当前会话（⌘D 切换语音）"
              }
              onChange={(e) => {
                setInterimTranscript("");
                setCommandText(e.target.value);
              }}
              onPressEnter={() => void handleSendCommand()}
            />
            <Button
              size="small"
              type="primary"
              loading={sendingCommand}
              disabled={!effectiveInputText.trim()}
              icon={<SendOutlined />}
              onClick={() => void handleSendCommand()}
            >
              发送
            </Button>
          </div>
        ) : null}

        {/* Compact Bottom Companion Capsule */}
        <div
          className="skydive-capsule"
          onPointerDown={handleDragStart}
          onDoubleClick={(e) => {
            const target = e.target as HTMLElement | null;
            if (target?.closest("button, input, textarea")) return;
            void resetSkydiveCompanionPosition().catch(() => undefined);
            showTransientFeedback("已重置 Skydive 浮窗至底部居中", 1600);
          }}
          role="region"
          aria-label="Wise Skydive 陪伴胶囊"
        >
          {snapshot.phase === "acting" || snapshot.phase === "dry_run" || snapshot.phase === "observing" ? (
            <div className="skydive-capsule__rail" aria-hidden="true">
              <div
                className={`skydive-capsule__rail-fill${snapshot.stepTotal <= 0 ? " is-indeterminate" : ""}`}
                style={
                  snapshot.stepTotal > 0
                    ? { width: `${Math.min(100, Math.max(8, (snapshot.stepIndex / snapshot.stepTotal) * 100))}%` }
                    : undefined
                }
              />
            </div>
          ) : null}
          <div className="skydive-orb" aria-hidden="true">
            <span className="skydive-orb__ring" />
            <span className="skydive-orb__core" />
          </div>

          <div className="skydive-status">
            <div className="skydive-status__top">
              <span className="skydive-status__title">{primaryTitle}</span>
              <span className="skydive-chip">{skydiveModeShortLabel(snapshot.executionMode)}</span>
              {snapshot.privateScopeApp ? (
                <span
                  className="skydive-chip skydive-chip--lock"
                  title={`隐私锁窗：仅允许 ${snapshot.privateScopeApp}`}
                >
                  <LockOutlined /> {snapshot.privateScopeApp}
                </span>
              ) : null}
            </div>
            <div className="skydive-status__sub" title={secondarySubtitle}>
              {secondarySubtitle}
            </div>
          </div>

          <div className="skydive-actions">
            {speech.supported ? (
              <Tooltip title={speech.listening ? "停止语音听写" : "语音下发指令 (⌘D)"}>
                <button
                  type="button"
                  className={`skydive-icon-btn${speech.listening ? " skydive-icon-btn--voice-live" : ""}`}
                  aria-label={speech.listening ? "停止语音听写" : "语音下发指令"}
                  onClick={handleToggleVoice}
                >
                  {speech.listening ? <AudioMutedOutlined /> : <AudioOutlined />}
                </button>
              </Tooltip>
            ) : null}

            <Tooltip title="快捷文本指令">
              <button
                type="button"
                className={`skydive-icon-btn${commandOpen ? " is-active" : ""}`}
                aria-label="快捷文本指令"
                onClick={() => setCommandOpen((v) => !v)}
              >
                <ThunderboltOutlined />
              </button>
            </Tooltip>

            <Tooltip title="展开控制与实时动作流">
              <button
                type="button"
                className={`skydive-icon-btn${drawerOpen ? " is-active" : ""}`}
                aria-label="展开控制与实时动作流"
                onClick={() => setDrawerOpen((v) => !v)}
              >
                <UnorderedListOutlined />
              </button>
            </Tooltip>

            <Tooltip title={snapshot.paused ? "恢复桌面操控" : "立即暂停（或双击 Esc）"}>
              <button
                type="button"
                className={`skydive-icon-btn ${snapshot.paused ? "skydive-icon-btn--resume" : "skydive-icon-btn--pause"}`}
                aria-label={snapshot.paused ? "恢复桌面操控" : "立即暂停"}
                onClick={() => void handleTogglePause()}
              >
                {snapshot.paused ? <PlayCircleOutlined /> : <PauseOutlined />}
              </button>
            </Tooltip>

            <Tooltip title="隐藏 Skydive 浮窗">
              <button
                type="button"
                className="skydive-icon-btn"
                aria-label="隐藏 Skydive 浮窗"
                onClick={() => void hideSkydiveCompanion().catch(() => undefined)}
              >
                <CloseOutlined />
              </button>
            </Tooltip>
          </div>
        </div>
      </div>
    </div>
  );
}
