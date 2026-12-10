import { DownloadOutlined, ExportOutlined } from "@ant-design/icons";
import { memo, useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import {
  FullscreenIcon,
  LoopIcon,
  PauseIcon,
  PipIcon,
  PlayIcon,
  SkipBackIcon,
  SkipForwardIcon,
  VolumeIcon,
} from "./MediaIcons";
import {
  PLAYBACK_RATES,
  clampNumber,
  computeBufferedFraction,
  extractMediaFormatLabel,
  formatMediaBytes,
  formatMediaTime,
} from "./mediaPlayerUtils";
import "./MediaPlayer.css";

export interface VideoPlayerProps {
  src: string;
  title?: string;
  fileName?: string;
  byteLen?: number;
  variant?: "modal" | "compact";
  downloadName?: string;
  onOpenDefaultApp?: () => void;
  onError?: () => void;
}

export const VideoPlayer = memo(function VideoPlayer({
  src,
  title,
  fileName,
  byteLen,
  variant = "modal",
  downloadName,
  onOpenDefaultApp,
  onError,
}: VideoPlayerProps) {
  const isCompact = variant === "compact";
  const stageRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const scrubberRef = useRef<HTMLDivElement | null>(null);
  const hideTimerRef = useRef<number | null>(null);

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [loop, setLoop] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [resolution, setResolution] = useState<{ width: number; height: number } | null>(null);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [hoverFraction, setHoverFraction] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [mediaError, setMediaError] = useState(false);

  const canPip =
    typeof document !== "undefined" &&
    Boolean((document as Document & { pictureInPictureEnabled?: boolean }).pictureInPictureEnabled);

  useEffect(() => {
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setBuffered(0);
    setResolution(null);
    setMediaError(false);
    setControlsVisible(true);
  }, [src]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.playbackRate = playbackRate;
  }, [playbackRate]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.loop = loop;
  }, [loop]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.volume = volume;
    video.muted = muted;
  }, [volume, muted]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const handleFsChange = () => {
      const fsEl =
        document.fullscreenElement ||
        (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement;
      setFullscreen(Boolean(fsEl && (fsEl === stageRef.current || fsEl === videoRef.current)));
    };
    document.addEventListener("fullscreenchange", handleFsChange);
    document.addEventListener("webkitfullscreenchange", handleFsChange);
    return () => {
      document.removeEventListener("fullscreenchange", handleFsChange);
      document.removeEventListener("webkitfullscreenchange", handleFsChange);
    };
  }, []);

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const scheduleHideControls = useCallback(() => {
    clearHideTimer();
    if (!playing || dragging) return;
    hideTimerRef.current = window.setTimeout(() => {
      setControlsVisible(false);
    }, 2400);
  }, [clearHideTimer, dragging, playing]);

  useEffect(() => {
    if (!playing || dragging) {
      clearHideTimer();
      setControlsVisible(true);
    } else {
      scheduleHideControls();
    }
    return clearHideTimer;
  }, [clearHideTimer, dragging, playing, scheduleHideControls]);

  const revealControls = useCallback(() => {
    setControlsVisible(true);
    scheduleHideControls();
  }, [scheduleHideControls]);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video || mediaError) return;
    if (video.paused) {
      void video.play().catch(() => {
        setPlaying(false);
      });
    } else {
      video.pause();
    }
  }, [mediaError]);

  const seekToTime = useCallback(
    (nextTime: number) => {
      const video = videoRef.current;
      if (!video) return;
      const maxDuration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : duration;
      const clamped = clampNumber(nextTime, 0, maxDuration > 0 ? maxDuration : 0);
      video.currentTime = clamped;
      setCurrentTime(clamped);
    },
    [duration],
  );

  const skipBy = useCallback(
    (deltaSeconds: number) => {
      const video = videoRef.current;
      const base = video ? video.currentTime : currentTime;
      seekToTime(base + deltaSeconds);
      revealControls();
    },
    [currentTime, revealControls, seekToTime],
  );

  const cyclePlaybackRate = useCallback(() => {
    setPlaybackRate((prev) => {
      const idx = PLAYBACK_RATES.indexOf(prev as (typeof PLAYBACK_RATES)[number]);
      return PLAYBACK_RATES[(idx + 1) % PLAYBACK_RATES.length] ?? 1;
    });
  }, []);

  const toggleFullscreen = useCallback(() => {
    const stage = stageRef.current as (HTMLDivElement & { webkitRequestFullscreen?: () => Promise<void> | void }) | null;
    const video = videoRef.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };
    const isFs = Boolean(document.fullscreenElement || doc.webkitFullscreenElement);
    if (isFs) {
      if (document.exitFullscreen) {
        void document.exitFullscreen().catch(() => {});
      } else if (doc.webkitExitFullscreen) {
        void doc.webkitExitFullscreen();
      }
      return;
    }
    if (stage?.requestFullscreen) {
      void stage.requestFullscreen().catch(() => {});
    } else if (stage?.webkitRequestFullscreen) {
      void stage.webkitRequestFullscreen();
    } else if (video?.webkitEnterFullscreen) {
      video.webkitEnterFullscreen();
    }
  }, []);

  const togglePip = useCallback(() => {
    const video = videoRef.current as (HTMLVideoElement & { requestPictureInPicture?: () => Promise<void> }) | null;
    const doc = document as Document & {
      pictureInPictureElement?: Element | null;
      exitPictureInPicture?: () => Promise<void>;
    };
    if (!video || !canPip) return;
    if (doc.pictureInPictureElement) {
      void doc.exitPictureInPicture?.().catch(() => {});
    } else if (video.requestPictureInPicture) {
      void video.requestPictureInPicture().catch(() => {});
    }
  }, [canPip]);

  const fractionFromPointer = useCallback((clientX: number): number => {
    const rect = scrubberRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return clampNumber((clientX - rect.left) / rect.width, 0, 1);
  }, []);

  const handleScrubberPointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
      const frac = fractionFromPointer(event.clientX);
      setHoverFraction(frac);
      if (duration > 0) {
        seekToTime(frac * duration);
      }
    },
    [duration, fractionFromPointer, seekToTime],
  );

  const handleScrubberPointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const frac = fractionFromPointer(event.clientX);
      setHoverFraction(frac);
      if (dragging && duration > 0) {
        seekToTime(frac * duration);
      }
    },
    [dragging, duration, fractionFromPointer, seekToTime],
  );

  const handleScrubberPointerUp = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setDragging(false);
  }, []);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) {
        return;
      }
      if (event.key === " " || event.key === "k" || event.key === "K") {
        event.preventDefault();
        togglePlay();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        skipBy(-5);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        skipBy(5);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setMuted(false);
        setVolume((v) => clampNumber(Number((v + 0.1).toFixed(2)), 0, 1));
        revealControls();
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        setVolume((v) => clampNumber(Number((v - 0.1).toFixed(2)), 0, 1));
        revealControls();
      } else if (event.key === "m" || event.key === "M") {
        event.preventDefault();
        setMuted((prev) => !prev);
        revealControls();
      } else if (event.key === "l" || event.key === "L") {
        event.preventDefault();
        setLoop((prev) => !prev);
        revealControls();
      } else if (event.key === "f" || event.key === "F") {
        event.preventDefault();
        toggleFullscreen();
      }
    },
    [revealControls, skipBy, toggleFullscreen, togglePlay],
  );

  const progress = duration > 0 ? clampNumber(currentTime / duration, 0, 1) : 0;
  const displayName = title || fileName || "视频文件";
  const formatBadge = extractMediaFormatLabel(fileName || title || src);
  const sizeBadge = formatMediaBytes(byteLen);
  const resolutionBadge = resolution ? `${resolution.width}×${resolution.height}` : null;
  const showControls = controlsVisible || !playing || dragging;

  return (
    <div
      className={`wise-media-player wise-video-player${isCompact ? " wise-video-player--compact" : ""}`}
      tabIndex={0}
      role="region"
      aria-label={`视频播放器：${displayName}`}
      onKeyDown={handleKeyDown}
    >
      {mediaError ? (
        <div className="wise-media-error" role="status">
          <span>当前视频编码暂不受内置播放器支持或文件无法读取。</span>
          {onOpenDefaultApp ? (
            <button
              type="button"
              className="wise-media-icon-btn wise-media-icon-btn--pill"
              onClick={onOpenDefaultApp}
            >
              <ExportOutlined />
              <span>用默认应用打开</span>
            </button>
          ) : null}
        </div>
      ) : (
        <div
          ref={stageRef}
          className="wise-video-stage"
          onMouseMove={revealControls}
          onMouseLeave={() => {
            if (playing && !dragging) setControlsVisible(false);
          }}
        >
          <video
            ref={videoRef}
            className="wise-video-stage__video"
            src={src}
            preload="metadata"
            playsInline
            aria-label={`播放 ${displayName}`}
            onClick={togglePlay}
            onDoubleClick={toggleFullscreen}
            onLoadedMetadata={(event) => {
              const el = event.currentTarget;
              if (Number.isFinite(el.duration) && el.duration > 0) {
                setDuration(el.duration);
              }
              if (el.videoWidth > 0 && el.videoHeight > 0) {
                setResolution({ width: el.videoWidth, height: el.videoHeight });
              }
              setBuffered(computeBufferedFraction(el));
            }}
            onDurationChange={(event) => {
              const el = event.currentTarget;
              if (Number.isFinite(el.duration) && el.duration > 0) {
                setDuration(el.duration);
              }
            }}
            onTimeUpdate={(event) => {
              const el = event.currentTarget;
              setCurrentTime(el.currentTime);
              setBuffered(computeBufferedFraction(el));
            }}
            onProgress={(event) => {
              setBuffered(computeBufferedFraction(event.currentTarget));
            }}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => setPlaying(false)}
            onError={() => {
              setPlaying(false);
              setMediaError(true);
              onError?.();
            }}
          />

          {!playing ? (
            <div className="wise-video-stage__center-play">
              <button
                type="button"
                className="wise-video-stage__center-btn"
                onClick={togglePlay}
                aria-label="播放视频"
                title="播放 (Space)"
              >
                <PlayIcon size={isCompact ? 22 : 26} />
              </button>
            </div>
          ) : null}

          <div
            className={`wise-video-controls${showControls ? "" : " wise-video-controls--hidden"}`}
            onClick={(event) => event.stopPropagation()}
          >
            <div
              ref={scrubberRef}
              className={`wise-video-scrubber${dragging ? " wise-video-scrubber--dragging" : ""}`}
              role="slider"
              aria-label="视频播放进度"
              aria-valuemin={0}
              aria-valuemax={Math.round(duration * 10) / 10}
              aria-valuenow={Math.round(currentTime * 10) / 10}
              onPointerDown={handleScrubberPointerDown}
              onPointerMove={handleScrubberPointerMove}
              onPointerUp={handleScrubberPointerUp}
              onPointerLeave={() => {
                if (!dragging) setHoverFraction(null);
              }}
            >
              <div className="wise-video-scrubber__rail">
                <div className="wise-video-scrubber__buffered" style={{ width: `${buffered * 100}%` }} />
                <div className="wise-video-scrubber__fill" style={{ width: `${progress * 100}%` }} />
              </div>
              <div className="wise-video-scrubber__thumb" style={{ left: `${progress * 100}%` }} />
              {hoverFraction !== null && duration > 0 ? (
                <span
                  className="wise-video-scrubber__hover-time"
                  style={{ left: `${clampNumber(hoverFraction * 100, 6, 94)}%` }}
                >
                  {formatMediaTime(hoverFraction * duration)}
                </span>
              ) : null}
            </div>

            <div className="wise-video-controls__row">
              <div className="wise-video-controls__group">
                <button
                  type="button"
                  className="wise-video-btn"
                  onClick={togglePlay}
                  title={playing ? "暂停 (Space)" : "播放 (Space)"}
                  aria-label={playing ? "暂停" : "播放"}
                >
                  {playing ? <PauseIcon size={15} /> : <PlayIcon size={15} />}
                </button>

                {!isCompact ? (
                  <>
                    <button
                      type="button"
                      className="wise-video-btn"
                      onClick={() => skipBy(-5)}
                      title="快退 5 秒 (←)"
                      aria-label="快退 5 秒"
                    >
                      <SkipBackIcon size={15} />
                    </button>
                    <button
                      type="button"
                      className="wise-video-btn"
                      onClick={() => skipBy(5)}
                      title="快进 5 秒 (→)"
                      aria-label="快进 5 秒"
                    >
                      <SkipForwardIcon size={15} />
                    </button>
                  </>
                ) : null}

                <span className="wise-video-time">
                  {formatMediaTime(currentTime)} / {formatMediaTime(duration)}
                </span>
              </div>

              <div className="wise-video-controls__group">
                <div className="wise-media-volume">
                  <button
                    type="button"
                    className="wise-video-btn"
                    onClick={() => setMuted((prev) => !prev)}
                    title={muted ? "取消静音 (M)" : "静音 (M)"}
                    aria-label={muted ? "取消静音" : "静音"}
                  >
                    <VolumeIcon muted={muted} volume={volume} size={15} />
                  </button>
                  {!isCompact ? (
                    <input
                      type="range"
                      className="wise-video-volume__slider"
                      min={0}
                      max={1}
                      step={0.02}
                      value={muted ? 0 : volume}
                      aria-label="音量"
                      onChange={(event) => {
                        const next = Number(event.target.value);
                        setVolume(next);
                        setMuted(next === 0);
                      }}
                    />
                  ) : null}
                </div>

                <button
                  type="button"
                  className={`wise-video-btn wise-media-rate-btn${playbackRate !== 1 ? " wise-video-btn--active" : ""}`}
                  onClick={cyclePlaybackRate}
                  title="切换播放倍速"
                  aria-label={`播放倍速 ${playbackRate}x`}
                >
                  {playbackRate}×
                </button>

                <button
                  type="button"
                  className={`wise-video-btn${loop ? " wise-video-btn--active" : ""}`}
                  onClick={() => setLoop((prev) => !prev)}
                  title={loop ? "关闭循环播放 (L)" : "开启循环播放 (L)"}
                  aria-label="循环播放"
                  aria-pressed={loop}
                >
                  <LoopIcon size={14} />
                </button>

                {canPip && !isCompact ? (
                  <button
                    type="button"
                    className="wise-video-btn"
                    onClick={togglePip}
                    title="画中画"
                    aria-label="画中画"
                  >
                    <PipIcon size={15} />
                  </button>
                ) : null}

                <button
                  type="button"
                  className="wise-video-btn"
                  onClick={toggleFullscreen}
                  title={fullscreen ? "退出全屏 (F)" : "全屏 (F)"}
                  aria-label={fullscreen ? "退出全屏" : "全屏"}
                >
                  <FullscreenIcon active={fullscreen} size={15} />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {!isCompact ? (
        <div className="wise-video-footer">
          <div className="wise-video-footer__meta">
            {formatBadge ? <span className="wise-media-badge wise-media-badge--accent">{formatBadge}</span> : null}
            {resolutionBadge ? <span className="wise-media-badge">{resolutionBadge}</span> : null}
            {duration > 0 ? <span className="wise-media-badge">{formatMediaTime(duration)}</span> : null}
            {sizeBadge ? <span className="wise-media-badge">{sizeBadge}</span> : null}
            <span className="wise-media-time" style={{ fontSize: 11 }}>
              <span className="wise-media-kbd">Space</span> 播放 · <span className="wise-media-kbd">F</span> 全屏 ·{" "}
              <span className="wise-media-kbd">←</span>/<span className="wise-media-kbd">→</span> ±5s
            </span>
          </div>
          <div className="wise-video-footer__actions">
            {downloadName ? (
              <a
                className="wise-media-icon-btn wise-media-icon-btn--pill"
                href={src}
                download={downloadName}
                title="下载视频"
              >
                <DownloadOutlined />
                <span>下载</span>
              </a>
            ) : null}
            {onOpenDefaultApp ? (
              <button
                type="button"
                className="wise-media-icon-btn wise-media-icon-btn--pill"
                onClick={onOpenDefaultApp}
                title="使用系统默认应用打开"
              >
                <ExportOutlined />
                <span>用默认应用打开</span>
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
});
