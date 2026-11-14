import { beforeAll, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import JSZip from "jszip";

let buildSlidesPayload: (bytes: Uint8Array) => Promise<import("./repositorySlidesPreview").RepositorySlidesPayload>;

beforeAll(async () => {
  // 解析器依赖浏览器 DOMParser；Bun 没内置，测试里用 happy-dom 顶上（与探针脚本一致）。
  const win = new Window();
  (globalThis as unknown as Record<string, unknown>).DOMParser = (win as unknown as { DOMParser: unknown }).DOMParser;
  ({ buildSlidesPayload } = await import("./repositorySlidesPreview"));
});

const PRESENTATION_XML = `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:sldSz cx="12192000" cy="6858000"/>
  <p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst>
</p:presentation>`;

const PRESENTATION_RELS = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`;

/** 单张幻灯片：紫色纯色背景 + 标题（占位符，20pt）+ 一个红色普通文本框。 */
const SLIDE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="2B1B4C"/></a:solidFill></p:bgPr></p:bg>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="6000000" cy="1200000"/></a:xfrm></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="2000" b="1"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>季度总结</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="TextBox 1"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="914400" y="3000000"/><a:ext cx="3000000" cy="600000"/></a:xfrm>
          <a:solidFill><a:srgbClr val="FF5A5F"/></a:solidFill></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="1400"><a:solidFill><a:srgbClr val="1F2328"/></a:solidFill></a:rPr><a:t>营收增长</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`;

async function buildMinimalPptx(): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file("ppt/presentation.xml", PRESENTATION_XML);
  zip.file("ppt/_rels/presentation.xml.rels", PRESENTATION_RELS);
  zip.file("ppt/slides/slide1.xml", SLIDE_XML);
  return zip.generateAsync({ type: "uint8array" });
}

describe("repository Slides preview（PPTX 解析）", () => {
  test("解析幻灯片尺寸、背景与文本框", async () => {
    const payload = await buildSlidesPayload(await buildMinimalPptx());

    expect(payload.widthEmu).toBe(12192000);
    expect(payload.heightEmu).toBe(6858000);
    expect(payload.slides).toHaveLength(1);
    expect(payload.slides[0].background).toEqual({ color: "#2b1b4c" });
    expect(payload.warnings).toBe(0);

    const texts = payload.slides[0].boxes.flatMap((box) =>
      box.type === "shape" ? box.text.paragraphs.flatMap((p) => p.runs.map((r) => r.text)) : [],
    );
    expect(texts).toContain("季度总结");
    expect(texts).toContain("营收增长");

    const shape = payload.slides[0].boxes.find((box) => box.type === "shape" && box.fill === "#ff5a5f");
    expect(shape).toBeDefined();
    expect(shape?.type === "shape" && shape.text.paragraphs[0]?.runs[0]?.fontSizePt).toBe(14);
  });

  test("没有幻灯片的包给出可读错误", async () => {
    const zip = new JSZip();
    zip.file("ppt/presentation.xml", PRESENTATION_XML);
    zip.file("ppt/_rels/presentation.xml.rels", PRESENTATION_RELS);
    await expect(buildSlidesPayload(await zip.generateAsync({ type: "uint8array" }))).rejects.toThrow(
      "没有找到可显示的幻灯片",
    );
  });
});
