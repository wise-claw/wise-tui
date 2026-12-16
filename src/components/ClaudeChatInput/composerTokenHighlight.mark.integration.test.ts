import { describe, expect, test } from "bun:test";
import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import {
  createComposerHighlightMarkSyncPlugin,
  docToHighlightPlain,
  syncComposerHighlightMarksOnEditor,
} from "./composerTokenHighlight";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "inline*" },
    text: { group: "inline" },
    pill: { group: "inline", inline: true, atom: true },
  },
  marks: {
    wiseComposerAtHighlight: {
      parseDOM: [{ tag: "span.app-composer-token-highlight--at" }],
      toDOM: () => [
        "span",
        { class: "app-composer-token-highlight app-composer-token-highlight--at" },
        0,
      ],
    },
    wiseComposerSlashHighlight: {
      inclusive: false,
      parseDOM: [{ tag: "span.app-composer-token-highlight--slash" }],
      toDOM: () => [
        "span",
        { class: "app-composer-token-highlight app-composer-token-highlight--slash" },
        0,
      ],
    },
  },
});

function docFromPlain(plain: string) {
  return schema.node("doc", null, [
    schema.node("paragraph", null, plain ? [schema.text(plain)] : []),
  ]);
}

function applyWithHighlightSync(state: EditorState, tr: EditorState["tr"]) {
  const plugin = createComposerHighlightMarkSyncPlugin();
  const next = state.apply(tr);
  const appended = plugin.spec.appendTransaction?.([tr], state, next);
  return appended ? next.apply(appended) : next;
}

function docHasAtHighlightMark(state: EditorState): boolean {
  const atType = schema.marks.wiseComposerAtHighlight;
  let found = false;
  state.doc.descendants((node) => {
    if (!node.isText) return;
    if (node.marks.some((mark) => mark.type === atType)) {
      found = true;
      return false;
    }
    return undefined;
  });
  return found;
}

describe("composer highlight mark sync", () => {
  test("applies @ mark and keeps it after inserting trailing body text", () => {
    let state = EditorState.create({
      doc: docFromPlain("@终端01"),
      plugins: [createComposerHighlightMarkSyncPlugin()],
    });
    const bootstrapTr = state.tr.insertText(" ", state.doc.content.size - 1);
    state = applyWithHighlightSync(state, bootstrapTr);
    expect(docHasAtHighlightMark(state)).toBe(true);

    const insertPos = state.doc.content.size - 1;
    state = applyWithHighlightSync(state, state.tr.insertText("你好", insertPos));

    expect(docToHighlightPlain(state.doc)).toBe("@终端01 你好");
    expect(docHasAtHighlightMark(state)).toBe(true);
  });

  test("syncComposerHighlightMarksOnEditor repairs marks after plain setContent", () => {
    let state = EditorState.create({
      doc: docFromPlain("@终端01 你好"),
      plugins: [createComposerHighlightMarkSyncPlugin()],
    });
    expect(docHasAtHighlightMark(state)).toBe(false);

    const editor = {
      get state() {
        return state;
      },
      view: {
        get state() {
          return state;
        },
        dispatch(tr: ReturnType<EditorState["tr"]["setMeta"]>) {
          state = state.apply(tr);
        },
      },
    };
    syncComposerHighlightMarksOnEditor(editor);
    expect(docHasAtHighlightMark(state)).toBe(true);
  });
});

describe("incremental composer highlights", () => {
  test("续写命令只标记新增字符，保留其他段落和原有提及", () => {
    const first = schema.node("paragraph", null, [schema.text("@终端 说明")]);
    let state = EditorState.create({
      doc: schema.node("doc", null, [first, schema.node("paragraph", null, [schema.text("/h")])]),
      plugins: [createComposerHighlightMarkSyncPlugin()],
    });
    state = state.apply(state.tr.insertText("e", state.doc.content.size - 1));
    const pos = state.doc.content.size - 1;
    const result = state.applyTransaction(state.tr.insertText("l", pos));
    expect(result.state.doc.firstChild).toBe(state.doc.firstChild);
    expect(result.state.doc.lastChild?.firstChild?.text).toBe("/hel");
    expect(result.transactions).toHaveLength(2);
    expect(result.transactions[1]!.steps.map(step => step.toJSON())).toEqual([
      { stepType: "addMark", from: pos, to: pos + 1, mark: { type: "wiseComposerSlashHighlight" } },
    ]);
    expect(result.transactions[1]!.getMeta("addToHistory")).toBe(false);
  });

  test("删除一个触发符时只清理对应高亮", () => {
    let state = EditorState.create({
      doc: docFromPlain("@小王 处理 /help"),
      plugins: [createComposerHighlightMarkSyncPlugin()],
    });
    state = state.apply(state.tr.insertText(" ", state.doc.content.size - 1));
    state = state.apply(state.tr.delete(1, 2));
    expect(docHasAtHighlightMark(state)).toBe(false);
    expect(state.doc.firstChild?.child(1).text).toBe("/help");
    expect(state.doc.firstChild?.child(1).marks[0]?.type.name).toBe("wiseComposerSlashHighlight");
  });

  test("代码引用和零宽字符后的中文提及仍映射到正确位置", () => {
    const pill = schema.node("pill");
    const paragraph = schema.node("paragraph", null, [pill, schema.text("\u200B@小明 你好")]);
    let state = EditorState.create({
      doc: schema.node("doc", null, [paragraph]),
      plugins: [createComposerHighlightMarkSyncPlugin()],
    });
    state = state.apply(state.tr.insertText("！", state.doc.content.size - 1));
    expect(state.doc.firstChild?.firstChild).toBe(pill);
    expect(state.doc.firstChild?.child(2).text).toBe("@小明");
    expect(state.doc.firstChild?.child(2).marks[0]?.type.name).toBe("wiseComposerAtHighlight");
    expect(state.doc.firstChild?.lastChild?.marks).toHaveLength(0);
  });
});
