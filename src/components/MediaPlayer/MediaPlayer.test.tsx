import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AudioPlayer } from "./AudioPlayer";
import { VideoPlayer } from "./VideoPlayer";
import {
  computeWaveformPeaks,
  extractMediaFormatLabel,
  formatChannelCount,
  formatMediaBytes,
  formatMediaTime,
  formatSampleRate,
} from "./mediaPlayerUtils";

describe("mediaPlayerUtils", () => {
  test("formats timecodes accurately including hours and tenths", () => {
    expect(formatMediaTime(0)).toBe("00:00");
    expect(formatMediaTime(5.4, true)).toBe("00:05.4");
    expect(formatMediaTime(65)).toBe("01:05");
    expect(formatMediaTime(3661)).toBe("1:01:01");
    expect(formatMediaTime(Number.NaN)).toBe("00:00");
    expect(formatMediaTime(-3, true)).toBe("00:00.0");
  });

  test("formats file size, sample rate, channel count, and format labels", () => {
    expect(formatMediaBytes(512)).toBe("512 B");
    expect(formatMediaBytes(441_344)).toBe("431 KB");
    expect(formatMediaBytes(2.5 * 1024 * 1024)).toBe("2.5 MB");
    expect(formatMediaBytes(undefined)).toBeNull();

    expect(formatSampleRate(44100)).toBe("44.1 kHz");
    expect(formatSampleRate(48000)).toBe("48 kHz");
    expect(formatChannelCount(1)).toBe("单声道");
    expect(formatChannelCount(2)).toBe("立体声");
    expect(formatChannelCount(6)).toBe("6 声道");

    expect(extractMediaFormatLabel("uploads/test-audio.wav")).toBe("WAV");
    expect(extractMediaFormatLabel("https://cdn.example.com/clip.mp4?sig=1")).toBe("MP4");
    expect(extractMediaFormatLabel("noext")).toBeNull();
  });

  test("computes normalized waveform peaks from mock AudioBuffer", () => {
    const length = 1600;
    const ch0 = new Float32Array(length);
    for (let i = 0; i < length; i += 1) {
      ch0[i] = i < 800 ? 0.25 : 1.0;
    }
    const mockBuffer = {
      numberOfChannels: 1,
      length,
      getChannelData: () => ch0,
    } as unknown as AudioBuffer;

    const peaks = computeWaveformPeaks(mockBuffer, 32);
    expect(peaks).toHaveLength(32);
    expect(peaks.every((p) => p >= 0.08 && p <= 1)).toBe(true);
    expect(peaks[peaks.length - 1]!).toBeGreaterThan(peaks[0]!);
  });
});

describe("AudioPlayer & VideoPlayer rendering", () => {
  test("renders AudioPlayer modal variant with metadata, controls, and actions", () => {
    const html = renderToStaticMarkup(
      <AudioPlayer
        src="blob:test-audio"
        title="test-audio.wav"
        fileName="uploads/test-audio.wav"
        byteLen={441_344}
        variant="modal"
        downloadName="test-audio.wav"
        onOpenDefaultApp={() => {}}
      />,
    );
    expect(html).toContain("<audio");
    expect(html).toContain('src="blob:test-audio"');
    expect(html).toContain("WAV");
    expect(html).toContain("431 KB");
    expect(html).toContain("用默认应用打开");
    expect(html).toContain("1×");
    expect(html).toContain("快退 5 秒");
    expect(html).toContain("快进 5 秒");
  });

  test("renders AudioPlayer compact variant without modal header", () => {
    const html = renderToStaticMarkup(
      <AudioPlayer src="https://cdn.example.com/voice.mp3" title="语音" fileName="voice.mp3" variant="compact" />,
    );
    expect(html).toContain("wise-audio-player--compact");
    expect(html).toContain("<audio");
    expect(html).not.toContain("wise-audio-player__header");
  });

  test("renders VideoPlayer modal variant with theater controls and footer", () => {
    const html = renderToStaticMarkup(
      <VideoPlayer
        src="blob:test-video"
        title="test-video.mp4"
        fileName="uploads/test-video.mp4"
        byteLen={81_920}
        variant="modal"
        downloadName="test-video.mp4"
        onOpenDefaultApp={() => {}}
      />,
    );
    expect(html).toContain("<video");
    expect(html).toContain('src="blob:test-video"');
    expect(html).toContain("MP4");
    expect(html).toContain("80 KB");
    expect(html).toContain("用默认应用打开");
    expect(html).toContain("全屏");
  });
});
