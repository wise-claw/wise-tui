import { describe, expect, test } from "bun:test";
import type { ReactElement } from "react";
import type { ChatMessageListRow } from "../../utils/claudeChatMessageListRows";
import {
  rowElementCacheHit,
  syncStickyUserMessageRows,
  type CachedRowElement,
  type RowElementCacheContext,
} from "./ChatMessageListVirtualBody";

describe("sticky user message layout", () => {
  function fixture(scale = 1) {
    const operations: string[] = [];
    const sc = { scrollTop: 0 } as HTMLDivElement;
    const rows = [0, 200, 400].map((offset) => {
      let transform = "";
      let active = false;
      return {
        get offsetTop() { operations.push("read"); return offset; },
        getBoundingClientRect() {
          operations.push("read");
          const translation = Number(/-([\d.]+)px/.exec(transform)?.[1] ?? 0);
          const top = (active ? Math.max(0, offset - sc.scrollTop) : offset - sc.scrollTop) - translation;
          return { top: top * scale, bottom: (top + 80) * scale, height: 80 * scale };
        },
        style: {
          get transform() { return transform; },
          set transform(value: string) { operations.push("write-transform"); transform = value; },
        },
        classList: {
          contains: () => active,
          toggle(_name: string, value: boolean) {
            if (active !== value) operations.push("write-class");
            active = value;
          },
        },
      } as unknown as HTMLElement;
    });
    return { operations, sc, rows };
  }

  test("only resets the shifted row instead of writing to every user row", () => {
    const { operations, sc, rows } = fixture();
    let shift = syncStickyUserMessageRows(sc, rows, null);
    sc.scrollTop = 150;
    operations.length = 0;
    shift = syncStickyUserMessageRows(sc, rows, shift);
    expect(shift).toEqual({ row: rows[0], offset: 30 });
    expect(rows[0]!.style.transform).toBe("translate3d(0, -30px, 0)");
    const firstWrite = operations.findIndex((op) => op.startsWith("write"));
    expect(firstWrite).toBeGreaterThan(0);
    expect(operations.slice(firstWrite)).not.toContain("read");
    operations.length = 0;
    shift = syncStickyUserMessageRows(sc, rows, shift);
    expect(shift?.offset).toBe(30);
    expect(operations.filter((op) => op === "write-transform")).toHaveLength(2);
    expect(rows[1]!.style.transform).toBe("");
    expect(rows[2]!.style.transform).toBe("");
    sc.scrollTop = 0;
    shift = syncStickyUserMessageRows(sc, rows, shift);
    operations.length = 0;
    syncStickyUserMessageRows(sc, rows, shift);
    expect(operations.every((op) => op === "read")).toBe(true);
  });

  test("preserves viewport geometry during ancestor scale animations", () => {
    for (const scale of [0.985, 1, 1.1]) {
      const { sc, rows } = fixture(scale);
      let shift = syncStickyUserMessageRows(sc, rows, null);
      sc.scrollTop = 150;
      for (let frame = 0; frame < 5; frame++) {
        shift = syncStickyUserMessageRows(sc, rows, shift);
        expect(shift?.offset).toBeCloseTo(30 * scale, 6);
      }
    }
  });

  test("hands off forwards and backwards without leaving stale displacement", () => {
    const { sc, rows } = fixture();
    let shift = syncStickyUserMessageRows(sc, rows, null);
    for (const scrollTop of [150, 190, 201, 350, 401, 350, 201, 190, 150, 0]) {
      sc.scrollTop = scrollTop;
      shift = syncStickyUserMessageRows(sc, rows, shift);
      shift = syncStickyUserMessageRows(sc, rows, shift);
      const activeIndex = Math.floor(scrollTop / 200);
      expect(rows.map((row) => row.classList.contains("active"))).toEqual(rows.map((_, i) => i === activeIndex));
      const overlap = activeIndex < 2 ? Math.max(0, 80 - ((activeIndex + 1) * 200 - scrollTop)) : 0;
      expect(shift?.offset ?? 0).toBe(overlap);
      expect(rows.filter((row) => row.style.transform)).toHaveLength(overlap > 0 ? 1 : 0);
    }
  });

  test("corrects a previously shifted next row and clears removed rows", () => {
    const { sc, rows } = fixture();
    syncStickyUserMessageRows(sc, rows, null);
    rows[1]!.style.transform = "translate3d(0, -20px, 0)";
    sc.scrollTop = 150;
    const shift = syncStickyUserMessageRows(sc, rows, { row: rows[1]!, offset: 20 });
    expect(shift).toEqual({ row: rows[0], offset: 30 });
    expect(rows[1]!.style.transform).toBe("");
    expect(syncStickyUserMessageRows(sc, [], shift)).toBeNull();
    expect(rows[0]!.style.transform).toBe("");
    expect(syncStickyUserMessageRows(sc, [rows[2]!], null)).toBeNull();
    expect(rows[2]!.classList.contains("active")).toBe(true);
  });

  test("computes overlap on first frame when active row is not yet sticky-active", () => {
    const { sc, rows } = fixture();
    // 尚未调用过 syncStickyUserMessageRows，rows[0] 仍未激活 sticky-active；直接跳到交叠区间
    sc.scrollTop = 150;
    const shift = syncStickyUserMessageRows(sc, rows, null);
    expect(rows[0]!.classList.contains("active")).toBe(true);
    expect(shift).toEqual({ row: rows[0], offset: 30 });
    expect(rows[0]!.style.transform).toBe("translate3d(0, -30px, 0)");
  });
});

function msgRow(id: number): ChatMessageListRow {
  return {
    kind: "message",
    key: `${id}:0`,
    originalIndex: 0,
    msg: { id, role: "assistant", content: "hi", timestamp: "" },
    streamingThisBubble: false,
    mergedWithPrevious: false,
    toolUser: false,
  };
}

/** 与 claudeChatMessageListRows.ts 的 THINKING_HINT_ROW 等价的稳定引用（测试用本地副本）。 */
const THINKING_HINT_ROW: ChatMessageListRow = { kind: "thinking-hint", key: "thinking-hint" };

function baseCtx(overrides: Partial<RowElementCacheContext> = {}): RowElementCacheContext {
  return {
    sessionId: "s1",
    listVariant: "chat",
    resolveExecutionEnvironmentDispatchTask: undefined,
    onOpenTaskDetail: undefined,
    onOpenHistorySessionInInspector: undefined,
    onOpenSessionConversationTaskDetail: undefined,
    sessionsForDispatchLookup: undefined,
    renderRow: undefined,
    ...overrides,
  };
}

/** element 字段不参与命中判据，用占位对象即可。 */
function cachedEntry(row: ChatMessageListRow, index: number, ctx: RowElementCacheContext): CachedRowElement {
  return { element: {} as unknown as ReactElement, row, index, ...ctx };
}

describe("rowElementCacheHit", () => {
  test("hits when row ref, index and ctx all equal (token tick prefix)", () => {
    const row = msgRow(1);
    const ctx = baseCtx();
    const cached = cachedEntry(row, 0, ctx);
    expect(rowElementCacheHit(cached, row, 0, ctx)).toBe(true);
  });

  test("misses when row reference changes (streaming last row rebuild)", () => {
    const prev = msgRow(1);
    const next = msgRow(1); // 同 id 不同引用（末条重建）
    const ctx = baseCtx();
    const cached = cachedEntry(prev, 0, ctx);
    expect(rowElementCacheHit(cached, next, 0, ctx)).toBe(false);
  });

  test("misses when index changes (window shift / reclaim / expand)", () => {
    const row = msgRow(1);
    const ctx = baseCtx();
    const cached = cachedEntry(row, 0, ctx);
    expect(rowElementCacheHit(cached, row, 1, ctx)).toBe(false);
  });

  test("misses when onOpenTaskDetail reference changes (structure tick)", () => {
    const row = msgRow(1);
    const prevCtx = baseCtx({ onOpenTaskDetail: () => undefined });
    const nextCtx = baseCtx({ onOpenTaskDetail: () => undefined });
    const cached = cachedEntry(row, 0, prevCtx);
    expect(rowElementCacheHit(cached, row, 0, nextCtx)).toBe(false);
  });

  test("misses when sessionsForDispatchLookup reference changes (structure tick)", () => {
    const row = msgRow(1);
    const prevCtx = baseCtx({ sessionsForDispatchLookup: () => undefined });
    const nextCtx = baseCtx({ sessionsForDispatchLookup: () => undefined });
    const cached = cachedEntry(row, 0, prevCtx);
    expect(rowElementCacheHit(cached, row, 0, nextCtx)).toBe(false);
  });

  test("hits when sessionsForDispatchLookup is the same stable getter (unrelated session tick)", () => {
    const row = msgRow(1);
    const getSession = () => undefined;
    const prevCtx = baseCtx({ sessionsForDispatchLookup: getSession });
    const nextCtx = baseCtx({ sessionsForDispatchLookup: getSession });
    const cached = cachedEntry(row, 0, prevCtx);
    expect(rowElementCacheHit(cached, row, 0, nextCtx)).toBe(true);
  });

  test("hits for thinking-hint row with stable reference (constant object)", () => {
    const ctx = baseCtx();
    const cached = cachedEntry(THINKING_HINT_ROW, 5, ctx);
    expect(rowElementCacheHit(cached, THINKING_HINT_ROW, 5, ctx)).toBe(true);
  });

  test("renderRow: same ref hits, different ref misses, both undefined hits", () => {
    const row = msgRow(1);
    const renderA = () => null;
    const renderB = () => null;
    // 皆 undefined → 命中
    expect(rowElementCacheHit(cachedEntry(row, 0, baseCtx()), row, 0, baseCtx())).toBe(true);
    // 同引用 → 命中
    expect(
      rowElementCacheHit(
        cachedEntry(row, 0, baseCtx({ renderRow: renderA })),
        row,
        0,
        baseCtx({ renderRow: renderA }),
      ),
    ).toBe(true);
    // 不同引用 → 未命中
    expect(
      rowElementCacheHit(
        cachedEntry(row, 0, baseCtx({ renderRow: renderA })),
        row,
        0,
        baseCtx({ renderRow: renderB }),
      ),
    ).toBe(false);
  });

  test("misses when sessionId or listVariant changes", () => {
    const row = msgRow(1);
    const ctx = baseCtx();
    expect(rowElementCacheHit(cachedEntry(row, 0, ctx), row, 0, baseCtx({ sessionId: "s2" }))).toBe(false);
    expect(
      rowElementCacheHit(cachedEntry(row, 0, ctx), row, 0, baseCtx({ listVariant: "monitor" })),
    ).toBe(false);
    expect(
      rowElementCacheHit(cachedEntry(row, 0, ctx), row, 0, baseCtx({ pinUserMessages: false })),
    ).toBe(false);
  });

  test("misses when other callback references change", () => {
    const row = msgRow(1);
    const ctx = baseCtx();
    expect(
      rowElementCacheHit(
        cachedEntry(row, 0, ctx),
        row,
        0,
        baseCtx({ onOpenHistorySessionInInspector: () => undefined }),
      ),
    ).toBe(false);
    expect(
      rowElementCacheHit(
        cachedEntry(row, 0, ctx),
        row,
        0,
        baseCtx({ onOpenSessionConversationTaskDetail: () => undefined }),
      ),
    ).toBe(false);
    expect(
      rowElementCacheHit(
        cachedEntry(row, 0, ctx),
        row,
        0,
        baseCtx({ resolveExecutionEnvironmentDispatchTask: () => null }),
      ),
    ).toBe(false);
  });
});
