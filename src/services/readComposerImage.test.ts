import { describe, expect, test } from "bun:test";
import { extractComposerAttachmentPathsFromText } from "./readComposerImage";

describe("extractComposerAttachmentPathsFromText", () => {
  test("parses 附图 @ absolute paths from user bubble text", () => {
    const text =
      "你好\n\n附图：@/Users/sjl/.wise/composer-images/wise/281aed2b-e313-48aa-874c-0484ceaaf5c3-image.png";
    expect(extractComposerAttachmentPathsFromText(text)).toEqual([
      "/Users/sjl/.wise/composer-images/wise/281aed2b-e313-48aa-874c-0484ceaaf5c3-image.png",
    ]);
  });

  test("strips trailing sentence punctuation after image path", () => {
    const path = "/tmp/wise/demo-image.png";
    expect(extractComposerAttachmentPathsFromText(`你好 附图：@${path}。`)).toEqual([path]);
  });

  test("parses every image path on a single 附图 line", () => {
    const a = "/Users/sjl/.wise/composer-images/wise/a-image.png";
    const b = "/Users/sjl/.wise/composer-images/wise/b-image.jpg";
    expect(extractComposerAttachmentPathsFromText(`两张图\n\n附图：@${a} @${b}。`)).toEqual([a, b]);
  });

  test("parses image paths from multiple 附图 lines", () => {
    const a = "/tmp/a.png";
    const b = "/tmp/b.png";
    expect(extractComposerAttachmentPathsFromText(`附图：@${a}\n附图：@${b}`)).toEqual([a, b]);
  });
});
