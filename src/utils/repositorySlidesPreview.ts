import { mimeTypeForImagePath } from "./repositoryFilePreview";

/**
 * PPTX → 静态幻灯片预览数据。
 *
 * 浏览器端没有可靠的 pptx 渲染器，所以这里直接读 OOXML：取每页形状的 EMU 坐标，
 * 换算成「相对页面的比例」交给 `RepositorySlidesPreview` 绝对定位还原。
 *
 * 目标是「一眼看出这页讲了什么、长什么样」，不是像素级还原：
 * 图表 / SmartArt / 动画不渲染，计入 warnings 明确交代，不做静默丢弃。
 */

export interface RepositorySlideRun {
  text: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  color?: string;
  /** 渐变文字（模板标题常见）：渲染端用 background-clip: text 还原。 */
  gradient?: RepositorySlideGradient;
  /** 解析时已按「run → 段落 → 形状 → 占位符 → master」补齐，渲染端不必再回退。 */
  fontSizePt: number;
}

export interface RepositorySlideParagraph {
  runs: RepositorySlideRun[];
  align: "left" | "center" | "right" | "justify";
  /** 有项目符号时渲染端补一个记号（PPT 的符号字体在 Web 上不可靠）。 */
  bullet: boolean;
  level: number;
  /** 百分比行距（如 1.2 = 120%），未指定则用 CSS 默认。 */
  lineHeightPct?: number;
}

export interface RepositorySlideInset {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface RepositorySlideTextContent {
  paragraphs: RepositorySlideParagraph[];
  anchor: "top" | "middle" | "bottom";
  /** 形状字号（段落/run 已各自带字号，这里只在没有 run 时兜底）。 */
  defaultFontSizePt: number;
  inset: RepositorySlideInset;
}

export interface RepositorySlideGradient {
  /** CSS 角度（0deg 朝上、90deg 朝右），由 OOXML 的 ang 换算而来。 */
  angle: number;
  stops: { color: string; pos: number }[];
}

export interface RepositorySlideBackground {
  color?: string;
  gradient?: RepositorySlideGradient;
  /** 背景图（data URL）；有图时 color 作为兜底底色。 */
  image?: string;
}

export interface RepositorySlideShapeBox {
  type: "shape";
  /** 相对幻灯片宽/高的比例（0..1），乘容器尺寸即可，与分辨率无关。 */
  left: number;
  top: number;
  width: number;
  height: number;
  fill?: string;
  gradient?: RepositorySlideGradient;
  stroke?: string;
  text?: RepositorySlideTextContent;
}

export interface RepositorySlideImageBox {
  type: "image";
  left: number;
  top: number;
  width: number;
  height: number;
  src: string;
}

export interface RepositorySlideTableBox {
  type: "table";
  left: number;
  top: number;
  width: number;
  height: number;
  /** 各列占比（和为 1）。 */
  columnFractions: number[];
  rows: { cells: string[] }[];
}

export type RepositorySlideBox =
  | RepositorySlideShapeBox
  | RepositorySlideImageBox
  | RepositorySlideTableBox;

export interface RepositorySlide {
  /** 1 起的页码，与 PPT 页序一致。 */
  index: number;
  background: RepositorySlideBackground;
  boxes: RepositorySlideBox[];
}

export interface RepositorySlidesPayload {
  slides: RepositorySlide[];
  /** 原始版面尺寸（EMU）：决定宽高比与字号换算。 */
  widthEmu: number;
  heightEmu: number;
  /** 未能还原的元素数量（图表、SmartArt、不支持的图片格式、超限图片）。 */
  warnings: number;
}

/** 页数与单页元素上限：防止异常文件把 DOM 撑爆。 */
export const SLIDE_PREVIEW_MAX_SLIDES = 60;
const SLIDE_PREVIEW_MAX_BOXES_PER_SLIDE = 200;
/** 图片走 base64（体积 ×1.33），必须设闸门，否则一份大图 PPT 能把内存吃掉。 */
const MAX_SLIDE_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_SLIDE_IMAGES_TOTAL_BYTES = 24 * 1024 * 1024;

const DEFAULT_SLIDE_WIDTH_EMU = 9144000;
const DEFAULT_SLIDE_HEIGHT_EMU = 6858000;
const DEFAULT_INSET_EMU = { left: 91440, right: 91440, top: 45720, bottom: 45720 };
const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

type Align = RepositorySlideParagraph["align"];
type Anchor = RepositorySlideTextContent["anchor"];

interface Xfrm {
  x: number;
  y: number;
  cx: number;
  cy: number;
}

interface ZipEntry {
  async(kind: "text"): Promise<string>;
  async(kind: "uint8array"): Promise<Uint8Array>;
}

interface ZipLike {
  file(path: string): ZipEntry | null;
  files: Record<string, unknown>;
}

interface Relationship {
  target: string;
  type: string;
}

interface Theme {
  /** 色板：pptx 里大量颜色走 schemeClr，不解析会退化成一片黑。 */
  colors: Record<string, string>;
  /** `fmtScheme/bgFillStyleLst`：`p:bgRef idx` 指向的下标（idx-1001）。 */
  bgFills: FillSpec[];
}

interface FillSpec {
  color?: string;
  gradient?: RepositorySlideGradient;
}

interface PlaceholderInfo {
  xfrm?: Xfrm;
  fontSizePt?: number;
  align?: Align;
}

interface WarningCounter {
  count: number;
}

interface SlideContext {
  theme: Theme;
  /** 占位符继承索引，键为 `idx:1` / `type:title`。每页按 layout → master 重新收集。 */
  placeholders: Map<string, PlaceholderInfo>;
  /** master 的 txStyles（titleStyle / bodyStyle）各级字号。 */
  titleStyleSizes: Map<number, number>;
  bodyStyleSizes: Map<number, number>;
  warnings: WarningCounter;
}

/* ------------------------------------------------------------------ */
/* XML 小工具                                                          */
/* ------------------------------------------------------------------ */

function childElements(node: Element | null | undefined, localName: string): Element[] {
  if (!node) return [];
  const out: Element[] = [];
  for (const child of Array.from(node.children)) {
    if (child.localName === localName) out.push(child);
  }
  return out;
}

function firstChild(node: Element | null | undefined, localName: string): Element | null {
  if (!node) return null;
  for (const child of Array.from(node.children)) {
    if (child.localName === localName) return child;
  }
  return null;
}

/** 只在明确的小范围内找后代，用于 nvSpPr/ph、blipFill/blip 这类固定结构。 */
function firstDescendant(node: Element | null | undefined, localName: string): Element | null {
  if (!node) return null;
  for (const child of Array.from(node.children)) {
    if (child.localName === localName) return child;
    const nested = firstDescendant(child, localName);
    if (nested) return nested;
  }
  return null;
}

function readInt(value: string | null | undefined, fallback = 0): number {
  if (value == null || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readBoolAttr(value: string | null | undefined): boolean {
  return value === "1" || value === "true";
}

function normalizeHex(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const hex = value.trim().replace(/^#/, "");
  return /^[0-9a-fA-F]{6}$/.test(hex) ? `#${hex.toLowerCase()}` : undefined;
}

interface Hsl {
  h: number;
  s: number;
  l: number;
}

function hexToHsl(hex: string): Hsl {
  const r = Number.parseInt(hex.slice(1, 3), 16) / 255;
  const g = Number.parseInt(hex.slice(3, 5), 16) / 255;
  const b = Number.parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h =
    max === r ? ((g - b) / d + (g < b ? 6 : 0)) * 60 : max === g ? ((b - r) / d + 2) * 60 : ((r - g) / d + 4) * 60;
  return { h, s, l };
}

function hslToHex({ h, s, l }: Hsl): string {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  const [r, g, b] =
    hp < 1 ? [c, x, 0] : hp < 2 ? [x, c, 0] : hp < 3 ? [0, c, x] : hp < 4 ? [0, x, c] : hp < 5 ? [x, 0, c] : [c, 0, x];
  const m = l - c / 2;
  const toHex = (value: number) =>
    Math.round(Math.min(1, Math.max(0, value + m)) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/**
 * 主题色几乎总是带亮度变换（`lumMod` / `lumOff` / `tint` / `shade`）。
 * 不处理这些，深色模板上的文字就会全变成同一种暗色。
 */
function applyColorTransforms(hex: string, colorEl: Element): string {
  const transforms = Array.from(colorEl.children).filter((child) =>
    ["lumMod", "lumOff", "tint", "shade"].includes(child.localName),
  );
  if (transforms.length === 0) return hex;
  const hsl = hexToHsl(hex);
  for (const transform of transforms) {
    const ratio = Math.min(1, Math.max(0, readInt(transform.getAttribute("val"), 100000) / 100000));
    if (transform.localName === "lumMod") hsl.l = Math.min(1, Math.max(0, hsl.l * ratio));
    else if (transform.localName === "lumOff") hsl.l = Math.min(1, Math.max(0, hsl.l + ratio));
    // tint 是「向白色混合」、shade 是「向黑色混合」，val 表示保留原色比例。
    else if (transform.localName === "tint") hsl.l = Math.min(1, Math.max(0, hsl.l + (1 - hsl.l) * (1 - ratio)));
    else hsl.l = Math.min(1, Math.max(0, hsl.l * ratio));
  }
  return hslToHex(hsl);
}

function hexToRgba(hex: string, alpha: number): string {
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${Number(alpha.toFixed(3))})`;
}

/**
 * 单个颜色节点 → CSS 颜色。
 * `<a:alpha val="36000"/>`（36% 不透明度）必须处理，否则半透明蒙版会变成实心色块盖住内容。
 */
function colorFromElement(colorEl: Element, theme: Theme): string | undefined {
  let hex: string | undefined;
  if (colorEl.localName === "srgbClr") hex = normalizeHex(colorEl.getAttribute("val"));
  else if (colorEl.localName === "sysClr") hex = normalizeHex(colorEl.getAttribute("lastClr"));
  else if (colorEl.localName === "schemeClr") hex = theme.colors[colorEl.getAttribute("val") ?? ""];
  if (!hex) return undefined;
  hex = applyColorTransforms(hex, colorEl);
  const alphaEl = firstChild(colorEl, "alpha");
  const alpha = alphaEl ? Math.min(1, Math.max(0, readInt(alphaEl.getAttribute("val")) / 100000)) : 1;
  return alpha >= 0.999 ? hex : hexToRgba(hex, alpha);
}

/**
 * 颜色节点有两种形态：
 * - run/rPr 里 `<a:solidFill><a:srgbClr/></a:solidFill>`
 * - 背景引用 `<p:bgRef><a:schemeClr/></p:bgRef>`（颜色节点直接挂在下面）
 * 用 `fillChildName` 区分。
 */
function readColorNode(
  node: Element | null | undefined,
  theme: Theme,
  fillChildName?: string,
): string | undefined {
  if (!node) return undefined;
  const container = fillChildName ? firstChild(node, fillChildName) : node;
  if (!container) return undefined;
  for (const child of Array.from(container.children)) {
    if (child.localName === "srgbClr" || child.localName === "schemeClr" || child.localName === "sysClr") {
      return colorFromElement(child, theme);
    }
  }
  return undefined;
}

/** 文字填充：solidFill 或 gradFill（渐变标题很常见）。 */
function readTextFill(node: Element | null, theme: Theme): { color?: string; gradient?: RepositorySlideGradient } {
  if (!node) return {};
  // rPr 可能是 rPr / defRPr，填充直接挂在下面。
  for (const child of Array.from(node.children)) {
    if (child.localName === "solidFill") {
      const color = readColorNode(child, theme);
      if (color) return { color };
    }
    if (child.localName === "gradFill") {
      const gradient = readGradient(child, theme);
      if (gradient) return { gradient };
    }
  }
  return {};
}

function readGradient(gradFill: Element | null, theme: Theme): RepositorySlideGradient | null {
  if (!gradFill) return null;
  const stops: RepositorySlideGradient["stops"] = [];
  for (const gs of childElements(firstChild(gradFill, "gsLst"), "gs")) {
    const color = readColorNode(gs, theme);
    if (!color) continue;
    stops.push({ color, pos: readInt(gs.getAttribute("pos")) / 100000 });
  }
  if (stops.length === 0) return null;
  // OOXML 的 ang 单位是 1/60000 度、0 = 从左到右；CSS 的 0deg 朝上，需要 +90。
  const ang = readInt(firstChild(gradFill, "lin")?.getAttribute("ang"));
  const angle = (ang / 60000 + 90) % 360;
  return { angle, stops: stops.length === 1 ? [stops[0]!, stops[0]!] : stops };
}

function readFillNode(fillNode: Element | null, theme: Theme): FillSpec | null {
  if (!fillNode) return null;
  if (fillNode.localName === "noFill") return null;
  if (fillNode.localName === "gradFill") {
    const gradient = readGradient(fillNode, theme);
    return gradient ? { gradient } : null;
  }
  const color = readColorNode(fillNode, theme);
  return color ? { color } : null;
}

/** 在 spPr / bgPr 里找 solidFill 或 gradFill。 */
function readFillSpec(node: Element | null, theme: Theme): FillSpec | null {
  if (!node) return null;
  const solid = firstChild(node, "solidFill");
  if (solid) {
    const color = readColorNode(solid, theme);
    if (color) return { color };
  }
  const gradient = readGradient(firstChild(node, "gradFill"), theme);
  return gradient ? { gradient } : null;
}

function readXfrm(node: Element | null | undefined): Xfrm | null {
  const off = firstChild(node, "off");
  const ext = firstChild(node, "ext");
  if (!off || !ext) return null;
  return {
    x: readInt(off.getAttribute("x")),
    y: readInt(off.getAttribute("y")),
    cx: readInt(ext.getAttribute("cx")),
    cy: readInt(ext.getAttribute("cy")),
  };
}

/** sp / pic 的坐标在 spPr/a:xfrm；graphicFrame 直接在 p:xfrm。 */
function readShapeXfrm(shape: Element): Xfrm | null {
  return readXfrm(firstChild(firstChild(shape, "spPr"), "xfrm")) ?? readXfrm(firstChild(shape, "xfrm"));
}

/* ------------------------------------------------------------------ */
/* zip 包读取                                                          */
/* ------------------------------------------------------------------ */

function resolvePartPath(baseDir: string, target: string): string {
  const raw = target.startsWith("/") ? target.slice(1) : `${baseDir ? `${baseDir}/` : ""}${target}`;
  const stack: string[] = [];
  for (const segment of raw.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") stack.pop();
    else stack.push(segment);
  }
  return stack.join("/");
}

async function readXml(zip: ZipLike, path: string): Promise<Document | null> {
  const entry = zip.file(path);
  if (!entry) return null;
  try {
    const text = await entry.async("text");
    const doc = new DOMParser().parseFromString(text, "application/xml");
    return doc.getElementsByTagName("parsererror").length > 0 ? null : doc;
  } catch {
    return null;
  }
}

async function readRelationships(zip: ZipLike, partPath: string): Promise<Map<string, Relationship>> {
  const slash = partPath.lastIndexOf("/");
  const dir = slash >= 0 ? partPath.slice(0, slash) : "";
  const base = slash >= 0 ? partPath.slice(slash + 1) : partPath;
  const doc = await readXml(zip, `${dir ? `${dir}/` : ""}_rels/${base}.rels`);
  const map = new Map<string, Relationship>();
  if (!doc) return map;
  for (const rel of childElements(doc.documentElement, "Relationship")) {
    const id = rel.getAttribute("Id");
    const target = rel.getAttribute("Target");
    if (!id || !target) continue;
    if (rel.getAttribute("TargetMode") === "External") continue;
    map.set(id, { target: resolvePartPath(dir, target), type: rel.getAttribute("Type") ?? "" });
  }
  return map;
}

function findRelByType(rels: Map<string, Relationship>, suffix: string): Relationship | undefined {
  return Array.from(rels.values()).find((rel) => rel.type.endsWith(suffix));
}

async function readTheme(zip: ZipLike, path: string | null): Promise<Theme> {
  const theme: Theme = { colors: {}, bgFills: [] };
  if (!path) return theme;
  const doc = await readXml(zip, path);
  if (!doc) return theme;

  const clrScheme = firstDescendant(doc.documentElement, "clrScheme");
  if (clrScheme) {
    for (const entry of Array.from(clrScheme.children)) {
      const name = entry.localName;
      const hex = normalizeHex(
        firstChild(entry, "srgbClr")?.getAttribute("val") ?? firstChild(entry, "sysClr")?.getAttribute("lastClr"),
      );
      if (!hex) continue;
      theme.colors[name] = hex;
      // schemeClr 里写作 tx1/bg1，色板里叫 dk1/lt1：两边都登记，省一次判断。
      if (name === "dk1") theme.colors.tx1 = hex;
      if (name === "lt1") theme.colors.bg1 = hex;
      if (name === "dk2") theme.colors.tx2 = hex;
      if (name === "lt2") theme.colors.bg2 = hex;
    }
  }

  const bgFillStyleLst = firstDescendant(doc.documentElement, "bgFillStyleLst");
  for (const fill of bgFillStyleLst ? Array.from(bgFillStyleLst.children) : []) {
    theme.bgFills.push(readFillNode(fill, theme) ?? {});
  }
  return theme;
}

/* ------------------------------------------------------------------ */
/* 文本                                                                */
/* ------------------------------------------------------------------ */

function mapAlign(value: string | null | undefined): Align {
  switch (value) {
    case "ctr":
      return "center";
    case "r":
      return "right";
    case "just":
    case "dist":
      return "justify";
    default:
      return "left";
  }
}

function mapAnchor(value: string | null | undefined): Anchor {
  if (value === "ctr") return "middle";
  if (value === "b") return "bottom";
  return "top";
}

function hasBullet(pPr: Element | null): boolean {
  if (!pPr) return false;
  if (firstChild(pPr, "buNone")) return false;
  return Boolean(firstChild(pPr, "buChar") || firstChild(pPr, "buAutoNum"));
}

/** lstStyle 各级的「字号 + 对齐」，lvl1pPr → 0。 */
function readListStyle(txBody: Element | null): { sizes: Map<number, number>; aligns: Map<number, Align> } {
  const sizes = new Map<number, number>();
  const aligns = new Map<number, Align>();
  const lstStyle = firstChild(txBody, "lstStyle");
  if (!lstStyle) return { sizes, aligns };
  for (const lvl of Array.from(lstStyle.children)) {
    const match = /^lvl(\d)pPr$/.exec(lvl.localName);
    if (!match) continue;
    const level = Number(match[1]) - 1;
    const size = readInt(firstChild(lvl, "defRPr")?.getAttribute("sz"));
    if (size > 0) sizes.set(level, size / 100);
    const algn = lvl.getAttribute("algn");
    if (algn) aligns.set(level, mapAlign(algn));
  }
  return { sizes, aligns };
}

function readBodyInset(txBody: Element | null): RepositorySlideInset {
  const bodyPr = firstChild(txBody, "bodyPr");
  const inset = (attr: string, fallback: number) => {
    const raw = bodyPr?.getAttribute(attr);
    return raw == null ? fallback : readInt(raw);
  };
  return {
    left: inset("lIns", DEFAULT_INSET_EMU.left),
    right: inset("rIns", DEFAULT_INSET_EMU.right),
    top: inset("tIns", DEFAULT_INSET_EMU.top),
    bottom: inset("bIns", DEFAULT_INSET_EMU.bottom),
  };
}

function readTextContent(
  txBody: Element | null,
  ctx: SlideContext,
  ph: { idx: string | null; type: string | null },
  isTitle: boolean,
): RepositorySlideTextContent | null {
  if (!txBody) return null;
  const listStyle = readListStyle(txBody);
  const placeholderInfo =
    (ph.idx ? ctx.placeholders.get(`idx:${ph.idx}`) : undefined) ??
    (ph.type ? ctx.placeholders.get(`type:${ph.type}`) : undefined);

  /** 形状级默认字号：lstStyle → 占位符继承 → master txStyles → 经验默认值。 */
  const shapeSize =
    listStyle.sizes.get(0) ??
    placeholderInfo?.fontSizePt ??
    (isTitle ? ctx.titleStyleSizes.get(0) : ctx.bodyStyleSizes.get(0)) ??
    (isTitle ? 44 : 18);

  const sizeForLevel = (level: number): number =>
    listStyle.sizes.get(level) ??
    (isTitle ? ctx.titleStyleSizes.get(level) : ctx.bodyStyleSizes.get(level)) ??
    shapeSize;

  const shapeAlign = listStyle.aligns.get(0) ?? placeholderInfo?.align ?? "left";
  const paragraphs: RepositorySlideParagraph[] = [];

  for (const p of childElements(txBody, "p")) {
    const pPr = firstChild(p, "pPr");
    const level = readInt(pPr?.getAttribute("lvl"));
    const align = pPr?.getAttribute("algn") ? mapAlign(pPr.getAttribute("algn")) : shapeAlign;
    const lineSpcPct = readInt(firstChild(firstChild(pPr, "lnSpc"), "spcPct")?.getAttribute("val"));
    const paraDefRPr = firstChild(pPr, "defRPr");
    const paraSize = readInt(paraDefRPr?.getAttribute("sz"));
    const paraFill = readTextFill(paraDefRPr, ctx.theme);
    const fallbackSize = paraSize > 0 ? paraSize / 100 : sizeForLevel(level);

    const runs: RepositorySlideRun[] = [];
    for (const node of Array.from(p.children)) {
      if (node.localName === "br") {
        runs.push({ text: "\n", bold: false, italic: false, underline: false, fontSizePt: fallbackSize });
        continue;
      }
      if (node.localName !== "r" && node.localName !== "fld") continue;
      const text = firstChild(node, "t")?.textContent ?? "";
      if (!text) continue;
      const rPr = firstChild(node, "rPr");
      const runSize = readInt(rPr?.getAttribute("sz"));
      const runFill = readTextFill(rPr, ctx.theme);
      runs.push({
        text,
        bold: readBoolAttr(rPr?.getAttribute("b")),
        italic: readBoolAttr(rPr?.getAttribute("i")),
        underline: (rPr?.getAttribute("u") ?? "none") !== "none",
        color: runFill.color ?? paraFill.color,
        gradient: runFill.gradient ?? paraFill.gradient,
        fontSizePt: runSize > 0 ? runSize / 100 : fallbackSize,
      });
    }

    // 空段落也要占位，否则段间距会塌掉。
    paragraphs.push({
      runs,
      align,
      bullet: runs.length > 0 && hasBullet(pPr),
      level,
      lineHeightPct: lineSpcPct > 0 ? lineSpcPct / 100000 : undefined,
    });
  }

  if (paragraphs.length === 0) return null;
  const bodyPr = firstChild(txBody, "bodyPr");
  return {
    paragraphs,
    anchor: mapAnchor(bodyPr?.getAttribute("anchor")),
    defaultFontSizePt: shapeSize,
    inset: readBodyInset(txBody),
  };
}

/* ------------------------------------------------------------------ */
/* 图片 / 背景                                                         */
/* ------------------------------------------------------------------ */

function ratio(value: number, total: number): number {
  if (!Number.isFinite(value) || total <= 0) return 0;
  return Math.min(1, Math.max(0, value / total));
}

function base64FromBytes(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

interface ImageBudget {
  total: number;
}

async function readImageDataUrl(
  zip: ZipLike,
  mediaPath: string,
  cache: Map<string, string | null>,
  budget: ImageBudget,
  warnings: WarningCounter,
): Promise<string | null> {
  if (cache.has(mediaPath)) return cache.get(mediaPath) ?? null;
  const entry = zip.file(mediaPath);
  if (!entry) {
    cache.set(mediaPath, null);
    return null;
  }
  const declaredMime = mimeTypeForImagePath(mediaPath);
  const isSvg = mediaPath.toLowerCase().endsWith(".svg");
  if (declaredMime === "application/octet-stream" && !isSvg) {
    // emf / wmf 这类矢量元文件浏览器画不出来，直接计为未还原。
    warnings.count += 1;
    cache.set(mediaPath, null);
    return null;
  }
  const bytes = await entry.async("uint8array");
  if (bytes.byteLength > MAX_SLIDE_IMAGE_BYTES || budget.total + bytes.byteLength > MAX_SLIDE_IMAGES_TOTAL_BYTES) {
    warnings.count += 1;
    cache.set(mediaPath, null);
    return null;
  }
  budget.total += bytes.byteLength;
  const url = `data:${isSvg ? "image/svg+xml" : declaredMime};base64,${base64FromBytes(bytes)}`;
  cache.set(mediaPath, url);
  return url;
}

/** blipFill 里的图片引用 → data URL。 */
async function readBlipImage(
  blipFill: Element | null,
  rels: Map<string, Relationship>,
  zip: ZipLike,
  cache: Map<string, string | null>,
  budget: ImageBudget,
  warnings: WarningCounter,
): Promise<string | null> {
  const blip = firstDescendant(blipFill, "blip");
  if (!blip) return null;
  const embedId = blip.getAttribute("r:embed") ?? blip.getAttributeNS(REL_NS, "embed");
  const rel = embedId ? rels.get(embedId) : undefined;
  if (!rel) return null;
  return readImageDataUrl(zip, rel.target, cache, budget, warnings);
}

interface BackgroundSpec {
  fill?: FillSpec;
  image?: string;
}

/**
 * 页面背景：本页 → layout → master 三层继承。
 * 背景可能是纯色、渐变，也可能是整页图片（科技风模板几乎都是图片/渐变）。
 */
async function readBackgroundSpec(
  zip: ZipLike,
  cSld: Element | null,
  rels: Map<string, Relationship>,
  theme: Theme,
  cache: Map<string, string | null>,
  budget: ImageBudget,
  warnings: WarningCounter,
): Promise<BackgroundSpec | null> {
  const bg = firstChild(cSld, "bg");
  if (!bg) return null;

  const bgPr = firstChild(bg, "bgPr");
  if (bgPr) {
    const fill = readFillSpec(bgPr, theme) ?? undefined;
    const image = (await readBlipImage(firstChild(bgPr, "blipFill"), rels, zip, cache, budget, warnings)) ?? undefined;
    return fill || image ? { fill, image } : null;
  }

  const bgRef = firstChild(bg, "bgRef");
  if (bgRef) {
    // bgRef idx=1001 引用主题 fmtScheme/bgFillStyleLst 的第 0 项。
    const styleIndex = readInt(bgRef.getAttribute("idx"), 1001) - 1001;
    const themed = theme.bgFills[styleIndex];
    if (themed && (themed.color || themed.gradient)) return { fill: themed };
    const ownColor = readColorNode(bgRef, theme);
    return ownColor ? { fill: { color: ownColor } } : null;
  }
  return null;
}

function toSlideBackground(spec: BackgroundSpec | null): RepositorySlideBackground {
  if (!spec) return { color: "#ffffff" };
  if (spec.image) return { image: spec.image, color: spec.fill?.color };
  if (spec.fill?.gradient) return { gradient: spec.fill.gradient, color: spec.fill.color };
  return { color: spec.fill?.color ?? "#ffffff" };
}

/* ------------------------------------------------------------------ */
/* 形状 / 表格                                                         */
/* ------------------------------------------------------------------ */

function readStroke(spPr: Element | null, theme: Theme): string | undefined {
  const ln = firstChild(spPr, "ln");
  if (!ln || firstChild(ln, "noFill")) return undefined;
  return readColorNode(ln, theme, "solidFill");
}

/**
 * 组合形状的子坐标在父组 chOff/chExt 的坐标系里，必须映射回页面坐标，
 * 否则组内元素整体错位（PPT 里「成组」非常常见，嵌套时逐层叠加）。
 */
function groupTransform(group: Element): ((xfrm: Xfrm) => Xfrm) | undefined {
  const xfrm = firstChild(firstChild(group, "grpSpPr"), "xfrm");
  const off = firstChild(xfrm, "off");
  const ext = firstChild(xfrm, "ext");
  const chOff = firstChild(xfrm, "chOff");
  const chExt = firstChild(xfrm, "chExt");
  if (!off || !ext || !chOff || !chExt) return undefined;
  const baseX = readInt(off.getAttribute("x"));
  const baseY = readInt(off.getAttribute("y"));
  const scaleX = readInt(ext.getAttribute("cx")) / Math.max(1, readInt(chExt.getAttribute("cx")));
  const scaleY = readInt(ext.getAttribute("cy")) / Math.max(1, readInt(chExt.getAttribute("cy")));
  const childX = readInt(chOff.getAttribute("x"));
  const childY = readInt(chOff.getAttribute("y"));
  return (input: Xfrm): Xfrm => ({
    x: baseX + (input.x - childX) * scaleX,
    y: baseY + (input.y - childY) * scaleY,
    cx: input.cx * scaleX,
    cy: input.cy * scaleY,
  });
}

function placeholderKey(ph: Element | null): { idx: string | null; type: string | null } {
  return { idx: ph?.getAttribute("idx") ?? null, type: ph?.getAttribute("type") ?? null };
}

function isTitlePlaceholder(type: string | null): boolean {
  return type === "title" || type === "ctrTitle";
}

interface SlideGeometry {
  slideW: number;
  slideH: number;
  transform?: (xfrm: Xfrm) => Xfrm;
}

interface SlideParseState {
  zip: ZipLike;
  rels: Map<string, Relationship>;
  imageCache: Map<string, string | null>;
  imageBudget: ImageBudget;
  ctx: SlideContext;
}

function readGraphicFrameTable(frame: Element, geometry: SlideGeometry): RepositorySlideTableBox | null {
  const tbl = firstDescendant(frame, "tbl");
  const xfrm = readShapeXfrm(frame);
  if (!tbl || !xfrm) return null;
  const placed = geometry.transform ? geometry.transform(xfrm) : xfrm;
  const widths = childElements(firstChild(tbl, "tblGrid"), "gridCol").map((col) => readInt(col.getAttribute("w")));
  const totalWidth = widths.reduce((sum, width) => sum + width, 0);
  const columnCount = Math.max(widths.length, 1);
  const columnFractions =
    totalWidth > 0
      ? widths.map((width) => width / totalWidth)
      : Array.from({ length: columnCount }, () => 1 / columnCount);
  const rows = childElements(tbl, "tr").map((row) => ({
    cells: childElements(row, "tc").map((cell) => {
      const txBody = firstChild(cell, "txBody");
      return childElements(txBody, "p")
        .map((p) =>
          childElements(p, "r")
            .map((r) => firstChild(r, "t")?.textContent ?? "")
            .join(""),
        )
        .join("\n");
    }),
  }));
  if (rows.length === 0) return null;
  return {
    type: "table",
    left: ratio(placed.x, geometry.slideW),
    top: ratio(placed.y, geometry.slideH),
    width: ratio(placed.cx, geometry.slideW),
    height: ratio(placed.cy, geometry.slideH),
    columnFractions,
    rows,
  };
}

interface ShapeTreeOptions {
  /**
   * 母版/版式层：带占位符且有实际文字的形状要跳过（内容由幻灯片提供），
   * 但空占位符保留——它们常常就是标题条、页脚条的底色。
   */
  skipPlaceholders?: boolean;
  /** `<a:grpFill/>` 表示「沿用所在组合的填充」，需要从父组向下传递。 */
  groupFill?: FillSpec | null;
}

async function parseShapeTree(
  container: Element,
  geometry: SlideGeometry,
  state: SlideParseState,
  boxes: RepositorySlideBox[],
  options: ShapeTreeOptions = {},
): Promise<void> {
  for (const node of Array.from(container.children)) {
    if (boxes.length >= SLIDE_PREVIEW_MAX_BOXES_PER_SLIDE) return;

    if (node.localName === "grpSp") {
      const nested = groupTransform(node);
      const outer = geometry.transform;
      const combined = nested && outer ? (xfrm: Xfrm) => nested(outer(xfrm)) : (nested ?? outer);
      const ownGroupFill = readFillSpec(firstChild(node, "grpSpPr"), state.ctx.theme);
      await parseShapeTree(
        node,
        { ...geometry, transform: combined },
        state,
        boxes,
        { ...options, groupFill: ownGroupFill ?? options.groupFill ?? null },
      );
      continue;
    }

    if (node.localName === "AlternateContent") {
      // mc:Choice 是新版 DrawingML，mc:Fallback 是 VML 降级：只取一支，避免重复渲染。
      const branch = Array.from(node.children).find(
        (child) => child.localName === "Choice" || child.localName === "Fallback",
      );
      if (branch) await parseShapeTree(branch, geometry, state, boxes, options);
      continue;
    }

    if (node.localName === "sp") {
      const phNode = firstDescendant(firstChild(node, "nvSpPr"), "ph");
      const ph = placeholderKey(phNode);
      const own = readShapeXfrm(node);
      const inherited =
        (ph.idx ? state.ctx.placeholders.get(`idx:${ph.idx}`)?.xfrm : undefined) ??
        (ph.type ? state.ctx.placeholders.get(`type:${ph.type}`)?.xfrm : undefined);
      const xfrm = own ?? inherited;
      // 坐标都没有的形状（空占位符、无位置的文本框）无处安放，直接跳过。
      if (!xfrm) continue;
      const placed = geometry.transform ? geometry.transform(xfrm) : xfrm;
      const spPr = firstChild(node, "spPr");
      const fill = firstChild(spPr, "grpFill")
        ? (options.groupFill ?? null)
        : readFillSpec(spPr, state.ctx.theme);
      const stroke = readStroke(spPr, state.ctx.theme);
      const text = readTextContent(firstChild(node, "txBody"), state.ctx, ph, isTitlePlaceholder(ph.type));
      if (options.skipPlaceholders && phNode) {
        const hasText = text?.paragraphs.some((p) => p.runs.some((run) => run.text.trim().length > 0)) ?? false;
        if (hasText) continue;
      }
      if (!text && !fill && !stroke) continue;
      boxes.push({
        type: "shape",
        left: ratio(placed.x, geometry.slideW),
        top: ratio(placed.y, geometry.slideH),
        width: ratio(placed.cx, geometry.slideW),
        height: ratio(placed.cy, geometry.slideH),
        fill: fill?.color,
        gradient: fill?.gradient,
        stroke,
        text: text ?? undefined,
      });
      continue;
    }

    if (node.localName === "pic") {
      const xfrm = readShapeXfrm(node);
      const image = await readBlipImage(
        firstChild(node, "blipFill"),
        state.rels,
        state.zip,
        state.imageCache,
        state.imageBudget,
        state.ctx.warnings,
      );
      if (!xfrm || !image) {
        state.ctx.warnings.count += 1;
        continue;
      }
      const placed = geometry.transform ? geometry.transform(xfrm) : xfrm;
      boxes.push({
        type: "image",
        left: ratio(placed.x, geometry.slideW),
        top: ratio(placed.y, geometry.slideH),
        width: ratio(placed.cx, geometry.slideW),
        height: ratio(placed.cy, geometry.slideH),
        src: image,
      });
      continue;
    }

    if (node.localName === "graphicFrame") {
      const table = readGraphicFrameTable(node, geometry);
      if (table) boxes.push(table);
      else state.ctx.warnings.count += 1; // 图表 / SmartArt：不渲染但要交代
    }
  }
}

/* ------------------------------------------------------------------ */
/* 版式 / 母版继承                                                     */
/* ------------------------------------------------------------------ */

function readTxStyleSizes(doc: Document | null): { title: Map<number, number>; body: Map<number, number> } {
  const read = (styleNode: Element | null): Map<number, number> => {
    const sizes = new Map<number, number>();
    if (!styleNode) return sizes;
    for (const lvl of Array.from(styleNode.children)) {
      const match = /^lvl(\d)pPr$/.exec(lvl.localName);
      if (!match) continue;
      const size = readInt(firstChild(lvl, "defRPr")?.getAttribute("sz"));
      if (size > 0) sizes.set(Number(match[1]) - 1, size / 100);
    }
    return sizes;
  };
  const txStyles = doc ? firstDescendant(doc.documentElement, "txStyles") : null;
  return {
    title: read(firstChild(txStyles, "titleStyle")),
    body: read(firstChild(txStyles, "bodyStyle")),
  };
}

/** 把 layout / master 里所有带 ph 的形状登记进继承表（位置 + 字号 + 对齐）。 */
function collectPlaceholderInheritance(doc: Document | null, into: Map<string, PlaceholderInfo>): void {
  const cSld = doc ? firstDescendant(doc.documentElement, "cSld") : null;
  const spTree = firstChild(cSld, "spTree");
  if (!spTree) return;

  const visit = (container: Element) => {
    for (const node of Array.from(container.children)) {
      if (node.localName === "grpSp") {
        visit(node);
        continue;
      }
      if (node.localName !== "sp") continue;
      const ph = placeholderKey(firstDescendant(firstChild(node, "nvSpPr"), "ph"));
      if (!ph.idx && !ph.type) continue;
      const listStyle = readListStyle(firstChild(node, "txBody"));
      const info: PlaceholderInfo = {
        xfrm: readShapeXfrm(node) ?? undefined,
        fontSizePt: listStyle.sizes.get(0),
        align: listStyle.aligns.get(0),
      };
      for (const key of [ph.idx && `idx:${ph.idx}`, ph.type && `type:${ph.type}`]) {
        if (!key) continue;
        const prev = into.get(key);
        into.set(key, {
          xfrm: prev?.xfrm ?? info.xfrm,
          fontSizePt: prev?.fontSizePt ?? info.fontSizePt,
          align: prev?.align ?? info.align,
        });
      }
    }
  };
  visit(spTree);
}

interface LayoutInheritance {
  background: BackgroundSpec | null;
  /** 母版上的装饰形状（渐变底、边框、页脚…），放映时会垫在幻灯片内容下面。 */
  masterBoxes: RepositorySlideBox[];
  layoutBoxes: RepositorySlideBox[];
}

async function applyLayoutAndMaster(
  zip: ZipLike,
  slideRels: Map<string, Relationship>,
  ctx: SlideContext,
  cache: Map<string, string | null>,
  budget: ImageBudget,
  widthEmu: number,
  heightEmu: number,
): Promise<LayoutInheritance> {
  const result: LayoutInheritance = { background: null, masterBoxes: [], layoutBoxes: [] };
  const layoutRel = findRelByType(slideRels, "/slideLayout");
  if (!layoutRel) return result;
  const layoutDoc = await readXml(zip, layoutRel.target);
  if (!layoutDoc) return result;

  const layoutRels = await readRelationships(zip, layoutRel.target);
  collectPlaceholderInheritance(layoutDoc, ctx.placeholders);
  const geometry: SlideGeometry = { slideW: widthEmu, slideH: heightEmu };

  const layoutTree = firstChild(firstDescendant(layoutDoc.documentElement, "cSld"), "spTree");
  if (layoutTree) {
    await parseShapeTree(
      layoutTree,
      geometry,
      { zip, rels: layoutRels, imageCache: cache, imageBudget: budget, ctx },
      result.layoutBoxes,
      { skipPlaceholders: true },
    );
  }
  result.background = await readBackgroundSpec(
    zip,
    firstDescendant(layoutDoc.documentElement, "cSld"),
    layoutRels,
    ctx.theme,
    cache,
    budget,
    ctx.warnings,
  );

  const masterRel = findRelByType(layoutRels, "/slideMaster");
  if (!masterRel) return result;
  const masterDoc = await readXml(zip, masterRel.target);
  if (!masterDoc) return result;

  const masterRels = await readRelationships(zip, masterRel.target);
  collectPlaceholderInheritance(masterDoc, ctx.placeholders);
  const styles = readTxStyleSizes(masterDoc);
  if (ctx.titleStyleSizes.size === 0) for (const [lvl, size] of styles.title) ctx.titleStyleSizes.set(lvl, size);
  if (ctx.bodyStyleSizes.size === 0) for (const [lvl, size] of styles.body) ctx.bodyStyleSizes.set(lvl, size);

  const masterTree = firstChild(firstDescendant(masterDoc.documentElement, "cSld"), "spTree");
  if (masterTree) {
    await parseShapeTree(
      masterTree,
      geometry,
      { zip, rels: masterRels, imageCache: cache, imageBudget: budget, ctx },
      result.masterBoxes,
      { skipPlaceholders: true },
    );
  }
  if (!result.background) {
    result.background = await readBackgroundSpec(
      zip,
      firstDescendant(masterDoc.documentElement, "cSld"),
      masterRels,
      ctx.theme,
      cache,
      budget,
      ctx.warnings,
    );
  }
  return result;
}

async function resolveThemePath(zip: ZipLike, slideRels: Map<string, Relationship>): Promise<string | null> {
  // 大多数模板都有 theme1.xml；拿不到再顺着 layout → master 的 rels 找。
  if (zip.file("ppt/theme/theme1.xml")) return "ppt/theme/theme1.xml";
  const layoutRel = findRelByType(slideRels, "/slideLayout");
  if (!layoutRel) return null;
  const masterRel = findRelByType(await readRelationships(zip, layoutRel.target), "/slideMaster");
  if (!masterRel) return null;
  return findRelByType(await readRelationships(zip, masterRel.target), "/theme")?.target ?? null;
}

async function readSlideOrder(zip: ZipLike, presentation: Document | null): Promise<string[]> {
  const slideIdLst = presentation ? firstDescendant(presentation.documentElement, "sldIdLst") : null;
  if (slideIdLst) {
    const presRels = await readRelationships(zip, "ppt/presentation.xml");
    const ordered: string[] = [];
    for (const sldId of childElements(slideIdLst, "sldId")) {
      const rid = sldId.getAttribute("r:id") ?? sldId.getAttributeNS(REL_NS, "id");
      const rel = rid ? presRels.get(rid) : undefined;
      if (rel) ordered.push(rel.target);
    }
    if (ordered.length > 0) return ordered;
  }
  // 兜底：presentation.xml 不规整时按文件名数字排序。
  return Object.keys(zip.files)
    .filter((path) => /^ppt\/slides\/slide\d+\.xml$/.test(path))
    .sort((a, b) => {
      const na = Number(/(\d+)\.xml$/.exec(a)?.[1] ?? 0);
      const nb = Number(/(\d+)\.xml$/.exec(b)?.[1] ?? 0);
      return na - nb;
    });
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

/**
 * pptx 字节 → 可渲染幻灯片列表。解析失败抛错，
 * 由 `buildRepositoryDocumentPayload` 统一转成 unsupported 态。
 */
export async function buildSlidesPayload(bytes: Uint8Array): Promise<RepositorySlidesPayload> {
  const { default: JSZip } = await import("jszip");
  const zip = (await JSZip.loadAsync(bytes)) as unknown as ZipLike;

  const presentation = await readXml(zip, "ppt/presentation.xml");
  const sldSz = presentation ? firstDescendant(presentation.documentElement, "sldSz") : null;
  const widthEmu = readInt(sldSz?.getAttribute("cx")) || DEFAULT_SLIDE_WIDTH_EMU;
  const heightEmu = readInt(sldSz?.getAttribute("cy")) || DEFAULT_SLIDE_HEIGHT_EMU;

  const slidePaths = await readSlideOrder(zip, presentation);
  if (slidePaths.length === 0) {
    throw new Error("这个 PPT 里没有找到可显示的幻灯片");
  }

  const slides: RepositorySlide[] = [];
  const imageCache = new Map<string, string | null>();
  const imageBudget: ImageBudget = { total: 0 };
  const warnings: WarningCounter = { count: 0 };
  let theme: Theme | null = null;

  for (const path of slidePaths.slice(0, SLIDE_PREVIEW_MAX_SLIDES)) {
    const xml = await readXml(zip, path);
    if (!xml) continue;
    const rels = await readRelationships(zip, path);
    if (!theme) theme = await readTheme(zip, await resolveThemePath(zip, rels));

    const ctx: SlideContext = {
      theme,
      placeholders: new Map(),
      titleStyleSizes: new Map(),
      bodyStyleSizes: new Map(),
      warnings,
    };
    const inherited = await applyLayoutAndMaster(
      zip,
      rels,
      ctx,
      imageCache,
      imageBudget,
      widthEmu,
      heightEmu,
    );

    const cSld = firstDescendant(xml.documentElement, "cSld");
    const ownBackground = await readBackgroundSpec(zip, cSld, rels, theme, imageCache, imageBudget, warnings);
    const background = toSlideBackground(ownBackground ?? inherited.background);

    // 母版 → 版式 → 幻灯片本身：自下而上叠放，母版装饰被幻灯片内容覆盖。
    const showMasterShapes = xml.documentElement.getAttribute("showMasterSp") !== "0";
    const boxes: RepositorySlideBox[] = [
      ...(showMasterShapes ? inherited.masterBoxes : []),
      ...inherited.layoutBoxes,
    ];
    const spTree = firstChild(cSld, "spTree");
    if (spTree) {
      await parseShapeTree(
        spTree,
        { slideW: widthEmu, slideH: heightEmu },
        { zip, rels, imageCache, imageBudget, ctx },
        boxes,
      );
    }
    slides.push({ index: slides.length + 1, background, boxes });
  }

  if (slides.length === 0) {
    throw new Error("这个 PPT 里的幻灯片都无法解析");
  }

  return { slides, widthEmu, heightEmu, warnings: warnings.count };
}
