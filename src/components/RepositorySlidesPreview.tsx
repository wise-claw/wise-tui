import { useEffect, useRef, useState, type CSSProperties } from "react";
import type {
  RepositorySlide,
  RepositorySlideBackground,
  RepositorySlideBox,
  RepositorySlideGradient,
  RepositorySlideParagraph,
  RepositorySlidesPayload,
} from "../utils/repositorySlidesPreview";

/**
 * PPT 预览：每页按「容器宽度 × 版面宽高比」等比铺开，
 * 页内元素用解析器给出的比例做绝对定位，字号按同一比例缩放。
 *
 * 不做虚拟滚动——上限 60 页、单页 200 个元素，一次性渲染足够快，
 * 也避免滚动时出现空白闪烁。
 */
const MAX_PAGE_WIDTH = 1080;
const EMU_PER_POINT = 12700;
const DEFAULT_FONT_PT = 12;

interface Props {
  payload: RepositorySlidesPayload;
}

interface Scale {
  /** EMU → CSS px。坐标、内边距、字号都走这一条换算。 */
  emuToPx: number;
}

function fontSizePx(pt: number, scale: Scale): number {
  return pt * EMU_PER_POINT * scale.emuToPx;
}

function paragraphFontSize(paragraph: RepositorySlideParagraph): number {
  const firstRun = paragraph.runs.find((run) => run.text.trim().length > 0) ?? paragraph.runs[0];
  return firstRun?.fontSizePt ?? DEFAULT_FONT_PT;
}

function gradientCss(gradient: RepositorySlideGradient): string {
  const stops = gradient.stops
    .map((stop) => `${stop.color} ${(stop.pos * 100).toFixed(2)}%`)
    .join(", ");
  return `linear-gradient(${gradient.angle}deg, ${stops})`;
}

/** 形状/页面底色：图片 > 渐变 > 纯色。data URL 必须加引号，否则里面的分号会截断声明。 */
function fillStyle(color: string | undefined, gradient: RepositorySlideGradient | undefined): CSSProperties {
  if (gradient) return { backgroundImage: gradientCss(gradient), backgroundColor: color };
  return { background: color };
}

function backgroundStyle(background: RepositorySlideBackground): CSSProperties {
  if (background.image) {
    return {
      backgroundColor: background.color ?? "#ffffff",
      backgroundImage: `url(${JSON.stringify(background.image)})`,
      backgroundSize: "cover",
      backgroundPosition: "center",
      backgroundRepeat: "no-repeat",
    };
  }
  if (background.gradient) return fillStyle(background.color, background.gradient);
  return { background: background.color ?? "#ffffff" };
}

function SlideText({
  text,
  scale,
}: {
  text: NonNullable<Extract<RepositorySlideBox, { type: "shape" }>["text"]>;
  scale: Scale;
}) {
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        justifyContent:
          text.anchor === "middle" ? "center" : text.anchor === "bottom" ? "flex-end" : "flex-start",
        width: "100%",
        height: "100%",
        padding: `${text.inset.top * scale.emuToPx}px ${text.inset.right * scale.emuToPx}px ${
          text.inset.bottom * scale.emuToPx
        }px ${text.inset.left * scale.emuToPx}px`,
        // PPT 的文本框不裁切文字（autofit 关掉时也是溢出显示），
        // 这里跟真实行为一致：裁切会把「高度刚好差一点」的单行文字整段吃掉。
        overflow: "visible",
        overflowWrap: "anywhere",
        whiteSpace: "pre-wrap",
      }}
    >
      {text.paragraphs.map((paragraph, index) => (
        <p
          key={index}
          style={{
            textAlign: paragraph.align,
            fontSize: `${fontSizePx(paragraphFontSize(paragraph), scale)}px`,
            lineHeight: paragraph.lineHeightPct ?? 1.25,
            margin: 0,
            paddingLeft: paragraph.level > 0 ? `${paragraph.level * 0.7}em` : undefined,
          }}
        >
          {paragraph.bullet ? <span aria-hidden>• </span> : null}
          {paragraph.runs.length === 0
            ? "\u00a0"
            : paragraph.runs.map((run, runIndex) => (
                <span
                  key={runIndex}
                  style={{
                    fontWeight: run.bold ? 600 : undefined,
                    fontStyle: run.italic ? "italic" : undefined,
                    textDecoration: run.underline ? "underline" : undefined,
                    // 渐变文字：背景裁剪到文字上，文字本身透明。
                    ...(run.gradient
                      ? {
                          backgroundImage: gradientCss(run.gradient),
                          WebkitBackgroundClip: "text" as const,
                          backgroundClip: "text" as const,
                          WebkitTextFillColor: "transparent",
                          color: "transparent",
                        }
                      : { color: run.color }),
                    fontSize: `${fontSizePx(run.fontSizePt, scale)}px`,
                  }}
                >
                  {run.text}
                </span>
              ))}
        </p>
      ))}
    </div>
  );
}

function SlideBoxView({ box, scale }: { box: RepositorySlideBox; scale: Scale }) {
  const frame = {
    position: "absolute" as const,
    left: `${box.left * 100}%`,
    top: `${box.top * 100}%`,
    width: `${box.width * 100}%`,
    height: `${box.height * 100}%`,
  };

  if (box.type === "image") {
    return <img src={box.src} alt="" style={{ ...frame, objectFit: "fill" }} draggable={false} />;
  }

  if (box.type === "table") {
    const tableFont = fontSizePx(DEFAULT_FONT_PT, scale);
    return (
      <table
        style={{
          ...frame,
          tableLayout: "fixed",
          borderCollapse: "collapse",
          fontSize: `${tableFont}px`,
          lineHeight: 1.3,
          color: "#1f2328",
        }}
      >
        <colgroup>
          {box.columnFractions.map((fraction, index) => (
            <col key={index} style={{ width: `${fraction * 100}%` }} />
          ))}
        </colgroup>
        <tbody>
          {box.rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.cells.map((cell, cellIndex) => (
                <td
                  key={cellIndex}
                  style={{
                    border: "1px solid #c9d1d9",
                    padding: `${tableFont * 0.25}px ${tableFont * 0.5}px`,
                    verticalAlign: "top",
                    overflow: "hidden",
                    whiteSpace: "pre-wrap",
                  }}
                >
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  return (
    <div
      style={{
        ...frame,
        ...fillStyle(box.fill, box.gradient),
        border: box.stroke ? `1px solid ${box.stroke}` : undefined,
        overflow: "hidden",
        color: "#1f2328",
      }}
    >
      {box.text ? <SlideText text={box.text} scale={scale} /> : null}
    </div>
  );
}

function SlidePage({
  slide,
  total,
  width,
  pageHeight,
  scale,
}: {
  slide: RepositorySlide;
  total: number;
  width: number;
  pageHeight: number;
  scale: Scale;
}) {
  return (
    <div className="app-document-preview__slide-item">
      <div className="app-document-preview__slide-label">
        {slide.index} / {total}
      </div>
      <div
        className="app-document-preview__slide-page"
        style={{
          width: width > 0 ? `${width}px` : "100%",
          height: pageHeight > 0 ? `${pageHeight}px` : undefined,
          ...backgroundStyle(slide.background),
        }}
      >
        {slide.boxes.map((box, index) => (
          <SlideBoxView key={index} box={box} scale={scale} />
        ))}
      </div>
    </div>
  );
}

export function RepositorySlidesPreview({ payload }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const sync = (next: number) => setWidth(Math.min(Math.max(0, next), MAX_PAGE_WIDTH));
    // 测不到宽度时（无 ResizeObserver 的测试环境）退回可见宽度，至少能给出布局。
    if (typeof ResizeObserver === "undefined") {
      sync(host.clientWidth);
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) sync(entry.contentRect.width);
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  const aspect = payload.heightEmu / Math.max(1, payload.widthEmu);
  const scale: Scale = { emuToPx: width > 0 ? width / payload.widthEmu : 0 };
  const pageHeight = width * aspect;

  return (
    <div className="app-document-preview__slides" ref={hostRef}>
      <div className="app-document-preview__slides-pages">
        {width > 0
          ? payload.slides.map((slide) => (
              <SlidePage
                key={slide.index}
                slide={slide}
                total={payload.slides.length}
                width={width}
                pageHeight={pageHeight}
                scale={scale}
              />
            ))
          : null}
      </div>
    </div>
  );
}

/** 页面高度：宽度测得后才用；未测到时保持 0，由容器自然撑开。 */
export function slidePageHeight(payload: RepositorySlidesPayload, width: number): number {
  return width * (payload.heightEmu / Math.max(1, payload.widthEmu));
}

/** 字号 px 换算（与组件内保持同一基准，供测试断言）。 */
export function slideFontPx(payload: RepositorySlidesPayload, width: number, pt: number): number {
  if (width <= 0) return 0;
  return pt * EMU_PER_POINT * (width / payload.widthEmu);
}
