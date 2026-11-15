import { afterEach, describe, expect, mock, test } from "bun:test";

const listenMock = mock(async () => () => {});

mock.module("@tauri-apps/api/event", () => ({
  listen: listenMock,
}));

import {
  noteComposerVoiceDictationFocus,
  registerGlobalVoiceDictationRecipient,
  routeGlobalVoiceDictation,
} from "./globalVoiceDictationHotkey";

describe("globalVoiceDictationHotkey", () => {
  const unsubs: Array<() => void> = [];

  afterEach(() => {
    for (const unsub of unsubs.splice(0)) unsub();
  });

  test("start 投递到最近触摸的会话输入面", () => {
    const firstStart = mock(() => {});
    const firstStop = mock(() => {});
    const secondStart = mock(() => {});
    const secondStop = mock(() => {});
    unsubs.push(registerGlobalVoiceDictationRecipient("s1", { onStart: firstStart, onStop: firstStop }));
    unsubs.push(registerGlobalVoiceDictationRecipient("s2", { onStart: secondStart, onStop: secondStop }));
    noteComposerVoiceDictationFocus("s2");

    routeGlobalVoiceDictation("start");
    expect(secondStart).toHaveBeenCalledTimes(1);
    expect(firstStart).not.toHaveBeenCalled();
    expect(firstStop).not.toHaveBeenCalled();
    expect(secondStop).not.toHaveBeenCalled();
  });

  test("stop 投递到最近触摸的会话输入面", () => {
    const firstStop = mock(() => {});
    const secondStop = mock(() => {});
    unsubs.push(
      registerGlobalVoiceDictationRecipient("s1", { onStart: () => {}, onStop: firstStop }),
    );
    unsubs.push(
      registerGlobalVoiceDictationRecipient("s2", { onStart: () => {}, onStop: secondStop }),
    );
    noteComposerVoiceDictationFocus("s1");

    routeGlobalVoiceDictation("stop");
    expect(firstStop).toHaveBeenCalledTimes(1);
    expect(secondStop).not.toHaveBeenCalled();
  });

  test("注销后回退到剩余的最近输入面", () => {
    const start = mock(() => {});
    const stop = mock(() => {});
    const unsubFirst = registerGlobalVoiceDictationRecipient("s1", { onStart: start, onStop: stop });
    const unsubSecond = registerGlobalVoiceDictationRecipient("s2", { onStart: () => {}, onStop: () => {} });
    noteComposerVoiceDictationFocus("s1");
    unsubFirst();
    unsubSecond();

    routeGlobalVoiceDictation("start");
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });
});
