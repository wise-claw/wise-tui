import { DownloadOutlined, ExportOutlined } from "@ant-design/icons";
import { memo, useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import {
  LoopIcon,
  PauseIcon,
  PlayIcon,
  SkipBackIcon,
  SkipForwardIcon,
  VolumeIcon,
  WaveformArtIcon,
} from "./MediaIcons";
import {
  PLAYBACK_RATES,
  clampNumber,
  computeBufferedFraction,
  decodeAudioWaveform,
  extractMediaFormatLabel,
  formatChannelCount,
  formatMediaBytes,
  formatMediaTime,
  formatSampleRate,
  type DecodedWaveformData,
} from "./mediaPlayerUtils";
import "./MediaPlayer.css";

export interface AudioPlayerProps {
  src: string;
  title?: string;
  fileName?: string;
  byteLen?: number;
  variant?: "modal" | "compact";
  downloadName?: string;
  onOpenDefaultApp?: () => void;
  onError?: () => void;
}

export const AudioPlayer = memo(function AudioPlayer({
  src,
  title,
  fileName,
  byteLen,
  variant = "modal",
  downloadName,
  onOpenDefaultApp,
  onError,
}: AudioPlayerProps) {
  const isCompact = variant === "compact";
  const barCount = isCompact ? 48 : 88;
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [loop, setLoop] = useState(false);
  const [mediaError, setMediaError] = useState(false);
  const [waveform, setWaveform] = useState<DecodedWaveformData | null>(null);
  const [hoverFraction, setHoverFraction] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);

  // Decode audio peaks asynchronously for studio-grade waveform scrubbing
  useEffect(() => {
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setBuffered(0);
    setMediaError(false);
    setWaveform(null);

    if (!src) return;
    const controller = new AbortController();
    void decodeAudioWaveform(src, barCount, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted && data) {
          setWaveform(data);
          setDuration((prev) => (prev > 0 ? prev : data.duration));
        }
      })
      .catch(() => {
        // Fallback to precision scrub bar if CORS or codec prevents Web Audio decoding
      });
    return () => controller.abort();
  }, [src, barCount]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.playbackRate = playbackRate;
  }, [playbackRate]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.loop = loop;
  }, [loop]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.volume = volume;
    audio.muted = muted;
  }, [volume, muted]);

  const togglePlay = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || mediaError) return;
    if (audio.paused) {
      void audio.play().catch(() => {
        setPlaying(false);
      });
    } else {
      audio.pause();
    }
  }, [mediaError]);

  const seekToTime = useCallback((nextTime: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const maxDuration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : duration;
    const clamped = clampNumber(nextTime, 0, maxDuration > 0 ? maxDuration : 0);
    audio.currentTime = clamped;
    setCurrentTime(clamped);
  }, [duration]);

  const skipBy = useCallback(
    (deltaSeconds: number) => {
      const audio = audioRef.current;
      const base = audio ? audio.currentTime : currentTime;
      seekToTime(base + deltaSeconds);
    },
    [currentTime, seekToTime],
  );

  const cyclePlaybackRate = useCallback(() => {
    setPlaybackRate((prev) => {
      const idx = PLAYBACK_RATES.indexOf(prev as (typeof PLAYBACK_RATES)[number]);
      return PLAYBACK_RATES[(idx + 1) % PLAYBACK_RATES.length] ?? 1;
    });
  }, []);

  const fractionFromPointer = useCallback((clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return clampNumber((clientX - rect.left) / rect.width, 0, 1);
  }, []);

  const handleTrackPointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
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

  const handleTrackPointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const frac = fractionFromPointer(event.clientX);
      setHoverFraction(frac);
      if (dragging && duration > 0) {
        seekToTime(frac * duration);
      }
    },
    [dragging, duration, fractionFromPointer, seekToTime],
  );

  const handleTrackPointerUp = useCallback((event: PointerEvent<HTMLDivElement>) => {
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
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        setVolume((v) => clampNumber(Number((v - 0.1).toFixed(2)), 0, 1));
      } else if (event.key === "m" || event.key === "M") {
        event.preventDefault();
        setMuted((prev) => !prev);
      } else if (event.key === "l" || event.key === "L") {
        event.preventDefault();
        setLoop((prev) => !prev);
      }
    },
    [skipBy, togglePlay],
  );

  const progress = duration > 0 ? clampNumber(currentTime / duration, 0, 1) : 0;
  const formatBadge = extractMediaFormatLabel(fileName || title || src);
  const sizeBadge = formatMediaBytes(byteLen);
  const sampleRateBadge = formatSampleRate(waveform?.sampleRate);
  const channelsBadge = formatChannelCount(waveform?.channels);
  const displayName = title || fileName || "音频文件";
  const showTenths = duration > 0 && duration < 60;

  return (
    <div
      className={`wise-media-player wise-audio-player${isCompact ? " wise-audio-player--compact" : ""}`}
      tabIndex={0}
      role="region"
      aria-label={`音频播放器：${displayName}`}
      onKeyDown={handleKeyDown}
    >
      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        aria-label={`播放 ${displayName}`}
        onLoadedMetadata={(event) => {
          const el = event.currentTarget;
          if (Number.isFinite(el.duration) && el.duration > 0) {
            setDuration(el.duration);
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

      {!isCompact ? (
        <div className="wise-audio-player__header">
          <div className="wise-audio-player__identity">
            <div className={`wise-audio-player__artwork${playing ? " wise-audio-player__artwork--playing" : ""}`}>
              <WaveformArtIcon size={22} />
            </div>
            <div className="wise-audio-player__title-group">
              <div className="wise-audio-player__title" title={displayName}>
                {displayName}
              </div>
              <div className="wise-audio-player__badges">
                {formatBadge ? <span className="wise-media-badge wise-media-badge--accent">{formatBadge}</span> : null}
                {sampleRateBadge ? <span className="wise-media-badge">{sampleRateBadge}</span> : null}
                {channelsBadge ? <span className="wise-media-badge">{channelsBadge}</span> : null}
                {sizeBadge ? <span className="wise-media-badge">{sizeBadge}</span> : null}
                {duration > 0 ? <span className="wise-media-badge">{formatMediaTime(duration, showTenths)}</span> : null}
              </div>
            </div>
          </div>

          <div className="wise-audio-player__header-actions">
            {downloadName ? (
              <a
                className="wise-media-icon-btn wise-media-icon-btn--pill"
                href={src}
                download={downloadName}
                title="下载音频"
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

      {mediaError ? (
        <div className="wise-media-error" role="status">
          <span>当前音频编码暂不受内置播放器支持或文件已损坏。</span>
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
        <>
          {waveform ? (
            <div
              ref={trackRef}
              className="wise-audio-waveform"
              role="slider"
              aria-label="音频播放进度"
              aria-valuemin={0}
              aria-valuemax={Math.round(duration * 10) / 10}
              aria-valuenow={Math.round(currentTime * 10) / 10}
              onPointerDown={handleTrackPointerDown}
              onPointerMove={handleTrackPointerMove}
              onPointerUp={handleTrackPointerUp}
              onPointerLeave={() => {
                if (!dragging) setHoverFraction(null);
              }}
            >
              <div className="wise-audio-waveform__bars">
                {waveform.peaks.map((peak, index) => {
                  const barPosition = (index + 0.5) / waveform.peaks.length;
                  const isPlayed = barPosition <= progress;
                  const isHovered = hoverFraction !== null && !isPlayed && barPosition <= hoverFraction;
                  return (
                    <span
                      key={index}
                      className={
                        "wise-audio-waveform__bar" +
                        (isPlayed ? " wise-audio-waveform__bar--played" : "") +
                        (isHovered ? " wise-audio-waveform__bar--hovered" : "")
                      }
                      style={{ height: `${Math.round(peak * 100)}%` }}
                    />
                  );
                })}
              </div>
              <span className="wise-audio-waveform__playhead" style={{ left: `${progress * 100}%` }} />
              {hoverFraction !== null && duration > 0 ? (
                <span
                  className="wise-audio-waveform__hover-time"
                  style={{ left: `${clampNumber(hoverFraction * 100, 6, 94)}%` }}
                >
                  {formatMediaTime(hoverFraction * duration, showTenths)}
                </span>
              ) : null}
            </div>
          ) : (
            <div
              ref={trackRef}
              className="wise-audio-fallback-track"
              role="slider"
              aria-label="音频播放进度"
              aria-valuemin={0}
              aria-valuemax={Math.round(duration * 10) / 10}
              aria-valuenow={Math.round(currentTime * 10) / 10}
              onPointerDown={handleTrackPointerDown}
              onPointerMove={handleTrackPointerMove}
              onPointerUp={handleTrackPointerUp}
              onPointerLeave={() => {
                if (!dragging) setHoverFraction(null);
              }}
            >
              <div className="wise-audio-fallback-track__rail">
                <div className="wise-audio-fallback-track__buffered" style={{ width: `${buffered * 100}%` }} />
                <div className="wise-audio-fallback-track__fill" style={{ width: `${progress * 100}%` }} />
              </div>
              <div className="wise-audio-fallback-track__thumb" style={{ left: `${progress * 100}%` }} />
            </div>
          )}

          <div className="wise-audio-player__controls">
            <div className="wise-audio-player__transport">
              <button
                type="button"
                className={`wise-media-play-btn${isCompact ? " wise-media-play-btn--compact" : ""}`}
                onClick={togglePlay}
                title={playing ? "暂停 (Space)" : "播放 (Space)"}
                aria-label={playing ? "暂停" : "播放"}
              >
                {playing ? <PauseIcon size={isCompact ? 14 : 16} /> : <PlayIcon size={isCompact ? 14 : 16} />}
              </button>

              <button
                type="button"
                className="wise-media-icon-btn"
                onClick={() => skipBy(-5)}
                title="快退 5 秒 (←)"
                aria-label="快退 5 秒"
              >
                <SkipBackIcon size={15} />
              </button>

              <button
                type="button"
                className="wise-media-icon-btn"
                onClick={() => skipBy(5)}
                title="快进 5 秒 (→)"
                aria-label="快进 5 秒"
              >
                <SkipForwardIcon size={15} />
              </button>

              <span className="wise-media-time">
                <strong>{formatMediaTime(currentTime, showTenths)}</strong>
                {" / "}
                {formatMediaTime(duration, showTenths)}
              </span>
            </div>

            <div className="wise-audio-player__right">
              <button
                type="button"
                className={`wise-media-icon-btn wise-media-rate-btn${playbackRate !== 1 ? " wise-media-icon-btn--active" : ""}`}
                onClick={cyclePlaybackRate}
                title="切换播放倍速"
                aria-label={`播放倍速 ${playbackRate}x`}
              >
                {playbackRate}×
              </button>

              <button
                type="button"
                className={`wise-media-icon-btn${loop ? " wise-media-icon-btn--active" : ""}`}
                onClick={() => setLoop((prev) => !prev)}
                title={loop ? "关闭循环播放 (L)" : "开启循环播放 (L)"}
                aria-label="循环播放"
                aria-pressed={loop}
              >
                <LoopIcon size={14} />
              </button>

              <div className="wise-media-volume">
                <button
                  type="button"
                  className="wise-media-icon-btn"
                  onClick={() => setMuted((prev) => !prev)}
                  title={muted ? "取消静音 (M)" : "静音 (M)"}
                  aria-label={muted ? "取消静音" : "静音"}
                >
                  <VolumeIcon muted={muted} volume={volume} size={15} />
                </button>
                {!isCompact ? (
                  <input
                    type="range"
                    className="wise-media-volume__slider"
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
            </div>
          </div>

          {!isCompact ? (
            <div className="wise-media-shortcuts-hint">
              <span>
                <span className="wise-media-kbd">Space</span> 播放/暂停 ·{" "}
                <span className="wise-media-kbd">←</span>/<span className="wise-media-kbd">→</span> ±5s ·{" "}
                <span className="wise-media-kbd">M</span> 静音 ·{" "}
                <span className="wise-media-kbd">L</span> 循环
              </span>
              {waveform ? <span>波形已解码</span> : null}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
});
