// Offscreen test grid for bilingual_label_grid. The expected rectangles are
// independent of the OCR output. No screen capture or events.
import AppKit

let dir = URL(fileURLWithPath: CommandLine.arguments[1])
let words = [
  "Draft Review", "Final Version", "Print Preview", "Rename Folder", "Move to Archive",
  "Export Data", "Keep Changes", "Discard Changes",
]
let zh = ["查看草稿", "最终版本", "打印预览", "重命名文件夹", "移动到存档", "导出数据", "保留更改", "放弃更改"]
var queries: [String: [[Any]]] = [:]
var boxes = [[Int]]()
for i in 0..<36 {
  let scale = i % 2 + 1
  let dark = i % 4 >= 2
  let mode = i % 3
  let w = 720 * scale
  let h = 360 * scale
  let bitmap = NSBitmapImageRep(
    bitmapDataPlanes: nil, pixelsWide: w, pixelsHigh: h, bitsPerSample: 8, samplesPerPixel: 4,
    hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  let context = NSGraphicsContext(bitmapImageRep: bitmap)!
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = context
  context.cgContext.scaleBy(x: CGFloat(scale), y: CGFloat(scale))
  (dark ? NSColor.black : .white).setFill()
  NSRect(x: 0, y: 0, width: 720, height: 360).fill()
  let name = String(format: "test-%02d.png", i)
  for j in 0..<8 {
    let idx = (j + i * 3) % 8
    let text = (mode == 0 || (mode == 2 && j % 2 == 1)) ? words[idx] : zh[idx]
    let x = 30 + (j % 2) * 352
    let top = 20 + (j / 2) * 84
    let rect = NSRect(x: x, y: 360 - top - 56, width: 300, height: 56)
    NSColor(white: dark ? 0.17 : 0.93, alpha: 1.0).setFill()
    NSBezierPath(roundedRect: rect, xRadius: 8, yRadius: 8).fill()
    let attrs: [NSAttributedString.Key: Any] = [
      .font: NSFont.systemFont(ofSize: CGFloat(15 + i / 12 * 2), weight: .medium),
      .foregroundColor: dark ? NSColor.white : NSColor.black,
    ]
    let size = (text as NSString).size(withAttributes: attrs)
    (text as NSString).draw(
      at: NSPoint(x: rect.midX - size.width / 2, y: rect.midY - size.height / 2),
      withAttributes: attrs)
    if j == ((i / 3) % 4) * 2 || j == ((i / 3 + 1) % 4) * 2 + 1 {
      queries[name, default: []].append([boxes.count, text])
      boxes.append([x * scale, top * scale, 300 * scale, 56 * scale])
    }
  }
  context.flushGraphics()
  NSGraphicsContext.restoreGraphicsState()
  try! bitmap.representation(using: .png, properties: [:])!.write(
    to: dir.appendingPathComponent(name))
}
try! JSONSerialization.data(withJSONObject: queries).write(
  to: dir.appendingPathComponent("queries.json"))
try! JSONSerialization.data(withJSONObject: boxes).write(
  to: dir.appendingPathComponent("expected.json"))
