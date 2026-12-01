import { beforeEach, describe, expect, test } from "bun:test";
import {
  clearEditorNavHistoryForTests,
  getEditorNavHistorySnapshot,
  recordEditorNavJump,
  stepEditorNavHistoryBack,
  stepEditorNavHistoryForward,
} from "./editorNavigationHistoryStore";

describe("editorNavigationHistoryStore", () => {
  beforeEach(() => {
    clearEditorNavHistoryForTests();
  });

  test("records jumps and supports back/forward across files", () => {
    recordEditorNavJump(
      0,
      { rootPath: "/repo", relativePath: "A.java", line: 10, column: 5 },
      { rootPath: "/repo", relativePath: "B.java", line: 25, column: 1 },
    );
    recordEditorNavJump(
      0,
      { rootPath: "/repo", relativePath: "B.java", line: 25, column: 1 },
      { rootPath: "/repo", relativePath: "C.java", line: 42, column: 8 },
    );

    expect(getEditorNavHistorySnapshot(0).canBack).toBe(true);
    expect(getEditorNavHistorySnapshot(0).canForward).toBe(false);

    const back1 = stepEditorNavHistoryBack(0, {
      rootPath: "/repo",
      relativePath: "C.java",
      line: 50,
      column: 2,
    });
    expect(back1).toMatchObject({ relativePath: "B.java", line: 25 });
    expect(getEditorNavHistorySnapshot(0).canForward).toBe(true);

    const back2 = stepEditorNavHistoryBack(0);
    expect(back2).toMatchObject({ relativePath: "A.java", line: 10 });
    expect(getEditorNavHistorySnapshot(0).canBack).toBe(false);

    const fwd1 = stepEditorNavHistoryForward(0);
    expect(fwd1).toMatchObject({ relativePath: "B.java", line: 25 });

    // Forward restores updated line 50 in C.java
    const fwd2 = stepEditorNavHistoryForward(0);
    expect(fwd2).toMatchObject({ relativePath: "C.java", line: 50 });
    expect(getEditorNavHistorySnapshot(0).canForward).toBe(false);
  });

  test("truncates forward history on new jump and isolates panes", () => {
    recordEditorNavJump(
      0,
      { rootPath: "/repo", relativePath: "A.java", line: 1, column: 1 },
      { rootPath: "/repo", relativePath: "B.java", line: 20, column: 1 },
    );
    stepEditorNavHistoryBack(0);
    recordEditorNavJump(
      0,
      { rootPath: "/repo", relativePath: "A.java", line: 1, column: 1 },
      { rootPath: "/repo", relativePath: "D.java", line: 30, column: 1 },
    );
    expect(getEditorNavHistorySnapshot(0).canForward).toBe(false);
    expect(getEditorNavHistorySnapshot(1).canBack).toBe(false);
  });
});
