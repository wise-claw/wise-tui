export const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

export function formatMediaTime(seconds: number, showTenths = false): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return showTenths ? "00:00.0" : "00:00";
  }
  const totalSeconds = Math.floor(seconds);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  const base = hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
  if (showTenths && hours === 0) {
    const tenths = Math.floor((seconds - totalSeconds) * 10);
    return `${base}.${tenths}`;
  }
  return base;
}

export function formatMediaBytes(byteLen?: number): string | null {
  if (byteLen === undefined || !Number.isFinite(byteLen) || byteLen < 0) return null;
  if (byteLen < 1024) return `${byteLen} B`;
  if (byteLen < 1024 * 1024) return `${(byteLen / 1024).toFixed(byteLen < 10 * 1024 ? 1 : 0)} KB`;
  if (byteLen < 1024 * 1024 * 1024) return `${(byteLen / (1024 * 1024)).toFixed(1)} MB`;
  return `${(byteLen / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatSampleRate(sampleRate?: number): string | null {
  if (!sampleRate || !Number.isFinite(sampleRate)) return null;
  const khz = sampleRate / 1000;
  return Number.isInteger(khz) ? `${khz} kHz` : `${khz.toFixed(1)} kHz`;
}

export function formatChannelCount(channels?: number): string | null {
  if (!channels || !Number.isFinite(channels)) return null;
  if (channels === 1) return "单声道";
  if (channels === 2) return "立体声";
  return `${channels} 声道`;
}

export function extractMediaFormatLabel(nameOrPath?: string): string | null {
  if (!nameOrPath) return null;
  const cleaned = nameOrPath.split(/[?#]/)[0] ?? "";
  const fileName = cleaned.split(/[\\/]/).pop() ?? "";
  const dot = fileName.lastIndexOf(".");
  if (dot <= 0 || dot === fileName.length - 1) return null;
  const ext = fileName.slice(dot + 1).toUpperCase();
  return ext.length <= 6 ? ext : null;
}

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export interface DecodedWaveformData {
  peaks: number[];
  sampleRate: number;
  channels: number;
  duration: number;
}

/**
 * Downsample an AudioBuffer into normalized [0.06, 1] peak bars for waveform rendering.
 */
export function computeWaveformPeaks(buffer: AudioBuffer, barCount: number): number[] {
  const count = Math.max(16, Math.min(200, Math.floor(barCount)));
  const channelCount = Math.max(1, buffer.numberOfChannels);
  const length = buffer.length;
  if (length === 0) {
    return Array.from({ length: count }, () => 0.12);
  }
  const blockSize = Math.max(1, Math.floor(length / count));
  const channels: Float32Array[] = [];
  for (let c = 0; c < channelCount; c += 1) {
    channels.push(buffer.getChannelData(c));
  }

  const rawPeaks = new Array<number>(count).fill(0);
  let maxPeak = 0;
  for (let i = 0; i < count; i += 1) {
    const start = i * blockSize;
    const end = i === count - 1 ? length : Math.min(length, start + blockSize);
    const step = Math.max(1, Math.floor((end - start) / 256));
    let sumSq = 0;
    let peak = 0;
    let samples = 0;
    for (let pos = start; pos < end; pos += step) {
      let mixed = 0;
      for (let c = 0; c < channelCount; c += 1) {
        mixed += Math.abs(channels[c]![pos] ?? 0);
      }
      mixed /= channelCount;
      if (mixed > peak) peak = mixed;
      sumSq += mixed * mixed;
      samples += 1;
    }
    const rms = samples > 0 ? Math.sqrt(sumSq / samples) : 0;
    // Blend RMS and peak for a visually rich, studio-like waveform silhouette
    const blended = peak * 0.6 + rms * 0.4;
    rawPeaks[i] = blended;
    if (blended > maxPeak) maxPeak = blended;
  }

  const normalizer = maxPeak > 0.0001 ? maxPeak : 1;
  return rawPeaks.map((value) => {
    const normalized = value / normalizer;
    return clampNumber(0.08 + normalized * 0.92, 0.08, 1);
  });
}

export async function decodeAudioWaveform(
  src: string,
  barCount: number,
  signal?: AbortSignal,
): Promise<DecodedWaveformData | null> {
  if (typeof window === "undefined") return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;

  const response = await fetch(src, { signal });
  if (!response.ok) return null;
  const arrayBuffer = await response.arrayBuffer();
  if (signal?.aborted) return null;

  const ctx = new AudioCtx();
  try {
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer.slice(0));
    if (signal?.aborted) return null;
    return {
      peaks: computeWaveformPeaks(audioBuffer, barCount),
      sampleRate: audioBuffer.sampleRate,
      channels: audioBuffer.numberOfChannels,
      duration: audioBuffer.duration,
    };
  } finally {
    void ctx.close().catch(() => {});
  }
}

export function computeBufferedFraction(media: HTMLMediaElement | null): number {
  if (!media || !Number.isFinite(media.duration) || media.duration <= 0) return 0;
  try {
    const buffered = media.buffered;
    if (!buffered || buffered.length === 0) return 0;
    const end = buffered.end(buffered.length - 1);
    return clampNumber(end / media.duration, 0, 1);
  } catch {
    return 0;
  }
}
