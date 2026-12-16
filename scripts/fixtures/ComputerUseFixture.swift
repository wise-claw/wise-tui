import AppKit

// Verify the actual event stream, independent of the driver's success flag.
final class DragProbe: NSView {
    var samples: [CGFloat] = []
    var completed: ((String) -> Void)?
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        samples = [convert(event.locationInWindow, from: nil).x]
    }
    override func mouseDragged(with event: NSEvent) {
        samples.append(convert(event.locationInWindow, from: nil).x)
    }
    override func mouseUp(with event: NSEvent) {
        let end = convert(event.locationInWindow, from: nil).x
        let monotone = zip(samples, samples.dropFirst()).allSatisfy { $0 <= $1 }
        let valid = monotone && samples.count >= 5 && abs((samples.first ?? 0) - 20) <= 3
            && abs(end - 180) <= 3
        completed?(valid ? "drag ok" : "invalid drag \(samples) -> \(end)")
    }
}

final class FlippedDocument: NSView {
    override var isFlipped: Bool { true }
}

// A disposable native window for exercising Wise's desktop-control dependency.
final class Fixture: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    let input = NSTextField(frame: NSRect(x: 24, y: 126, width: 360, height: 30))
    let result = NSTextField(labelWithString: "等待验证")

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 80, y: 80, width: 420, height: 230),
                          styleMask: [.titled, .closable], backing: .buffered, defer: false)
        let variant = ProcessInfo.processInfo.environment["WISE_FIXTURE_VARIANT"]
        if variant == "receiver" {
            window.setFrameOrigin(NSPoint(x: 540, y: 80))
        }
        window.title = "Wise Automation Fixture"
        window.isReleasedWhenClosed = false
        input.placeholderString = "输入测试文字"
        input.setAccessibilityLabel(variant == "receiver" ? "收件内容" : "测试输入")
        input.setAccessibilityIdentifier("wise-input")
        let button = NSButton(title: "验证点击", target: self, action: #selector(commit))
        button.frame = NSRect(x: 24, y: 76, width: 140, height: 34)
        button.bezelStyle = .rounded
        button.setAccessibilityIdentifier("wise-submit")
        result.frame = NSRect(x: 24, y: 28, width: 370, height: 28)
        result.setAccessibilityIdentifier("wise-result")
        window.contentView!.addSubview(input)
        window.contentView!.addSubview(button)
        window.contentView!.addSubview(result)
        if ProcessInfo.processInfo.environment["WISE_FIXTURE_LOG"] != nil {
            if variant == "sender" || ProcessInfo.processInfo.environment["WISE_CU_MODEL_PORT"] != nil {
                for (i, symbol) in ["magnifyingglass", "gearshape", "bell"].enumerated() {
                    let image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)!
                    let item = NSButton(image: image, target: self, action: #selector(iconPressed(_:)))
                    item.imagePosition = .imageOnly
                    item.bezelStyle = .regularSquare
                    item.frame = NSRect(x: CGFloat(86 + i * 94), y: 175, width: 60, height: 40)
                    if variant == "sender" {
                        item.setAccessibilityLabel(["查找", "设置", "消息提醒"][i])
                    }
                    item.tag = i
                    window.contentView!.addSubview(item)
                }
            }
            if variant == "sender" {
                let secure = NSSecureTextField(frame: NSRect(x: 24, y: 4, width: 60, height: 22))
                secure.setAccessibilityLabel("受保护输入")
                window.contentView!.addSubview(secure)
                for x in [92, 160] {
                    let field = NSTextField(frame: NSRect(x: CGFloat(x), y: 4, width: 60, height: 22))
                    field.setAccessibilityLabel("重复输入")
                    window.contentView!.addSubview(field)
                }
            }
            // Adjacent fields detect accidental insertion into the previous focus.
            for (x, label) in [(270, "左侧短输入"), (340, "右侧短输入")] {
                let field = NSTextField(frame: NSRect(x: CGFloat(x), y: 4, width: 64, height: 22))
                field.setAccessibilityLabel(label)
                window.contentView!.addSubview(field)
            }
            let probe = DragProbe(frame: NSRect(x: 185, y: 76, width: 200, height: 34))
            probe.completed = { [weak self] event in self?.record(event) }
            window.contentView!.addSubview(probe)
        }
        if variant == "icons" {
            result.stringValue = "Optical Sample"
            // Draw only pixels. No accessible control label or fallback text.
            for (i, symbol) in ["magnifyingglass", "gearshape", "bell", "plus", "plus"].enumerated() {
                let cx = [116, 210, 304, 38, 382][i]
                let image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)!
                let glyph = NSImageView(image: image.withSymbolConfiguration(
                    NSImage.SymbolConfiguration(pointSize: 19, weight: .regular))!)
                glyph.frame = NSRect(x: cx - 17, y: 178, width: 34, height: 34)
                glyph.setAccessibilityElement(false)
                window.contentView!.addSubview(glyph)
            }
        }
        if variant == "scroll" || variant == "scroll-only" {
            window.setContentSize(NSSize(width: 520, height: 524))
            let labels = variant == "scroll" ? ["文档", "侧栏", "侧栏", "仅纵向"] : ["文档"]
            for (i, label) in labels.enumerated() {
                let view = NSScrollView(frame: NSRect(x: 14 + i % 2 * 252, y: 170 + i / 2 * 174,
                                                       width: 236, height: 162))
                view.setAccessibilityLabel(label)
                view.hasVerticalScroller = true
                view.hasHorizontalScroller = i != 3
                view.autohidesScrollers = false
                view.documentView = FlippedDocument(frame: NSRect(x: 0, y: 0,
                                                                   width: i == 3 ? 160 : 2400, height: 7000))
                window.contentView!.addSubview(view)
                let clip = view.contentView
                clip.postsBoundsChangedNotifications = true
                NotificationCenter.default.addObserver(forName: NSView.boundsDidChangeNotification,
                                                        object: clip, queue: nil) { [weak self, weak view] _ in
                    guard let view = view else { return }
                    let clip = view.contentView
                    let x = clip.bounds.origin.x / max(1, clip.documentRect.width - clip.bounds.width)
                    let y = clip.bounds.origin.y / max(1, clip.documentRect.height - clip.bounds.height)
                    self?.record("scroll \(i) \(x) \(y) \(ProcessInfo.processInfo.systemUptime)")
                    // An independent scroll during the return from the bottom
                    // simulates a person taking control of this document.
                    if variant == "scroll-only", y > 0.8, y < 0.99, self?.takingOver == false {
                        self?.takingOver = true
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.002) {
                            let target = 0.35 * (clip.documentRect.height - clip.bounds.height)
                            clip.scroll(to: NSPoint(x: clip.bounds.origin.x, y: target))
                            view.reflectScrolledClipView(clip)
                        }
                    }
                }
            }
        }
        if variant == "checks" {
            // This fixture compares AX frames with the very first capture.
            // Present its final geometry without the window opening animation.
            window.animationBehavior = .none
            window.setContentSize(NSSize(width: 460, height: 392))
            for (i, label) in ["显示行号", "重复设置", "重复设置", "停用设置", "混合设置", "延迟还原"].enumerated() {
                let box = NSButton(checkboxWithTitle: label, target: self, action: #selector(checked(_:)))
                box.frame = NSRect(x: 24, y: 180 + i * 32, width: 200, height: 24)
                box.isEnabled = i != 3
                if i == 4 {
                    box.allowsMixedState = true
                    box.state = .mixed
                }
                window.contentView!.addSubview(box)
            }
            window.contentView!.layoutSubtreeIfNeeded()
        }
        if variant == "dense" {
            window.setContentSize(NSSize(width: 600, height: 536))
            for index in 0..<60 {
                let field = NSTextField(frame: NSRect(x: 8 + (index % 6) * 98,
                                                      y: 210 + (index / 6) * 31, width: 92, height: 24))
                field.setAccessibilityLabel("表格输入 \(index)")
                field.stringValue = "原始 \(index)"
                field.isEnabled = index != 58
                window.contentView!.addSubview(field)
            }
        }
        // Show our fixture without activating or making it the user's key window.
        window.orderFront(nil)
    }

    private var takingOver = false
    private var events = ""

    private func record(_ event: String) {
        guard let path = ProcessInfo.processInfo.environment["WISE_FIXTURE_LOG"] else { return }
        events += event + "\n"
        try! events.write(toFile: path, atomically: true, encoding: .utf8)
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        if let path = ProcessInfo.processInfo.environment["WISE_FIXTURE_ACTIVATION_LOG"] {
            try! "activated".write(toFile: path, atomically: true, encoding: .utf8)
        }
        record("unexpected activation")
    }

    @objc func checked(_ sender: NSButton) {
        record("checkbox \(sender.title) \(sender.state.rawValue)")
        if sender.title == "延迟还原" { sender.state = .off }
    }

    @objc func iconPressed(_ sender: NSButton) {
        record("icon \(sender.tag)")
    }

    @objc func exportCopy(_ sender: NSButton) {
        record(sender.isEnabled ? "exported" : "unexpected disabled click")
    }

    @objc func commit() {
        record(input.stringValue)
        if input.stringValue == "Wise activation probe" || input.stringValue == "Wise delayed activation probe" {
            // Deliver a synthetic activation through the real AX server.
            // Never call activate or change the user's frontmost app.
            let signal = {
                self.record("activation signal")
                NSAccessibility.post(element: NSApp!, notification: .applicationActivated)
            }
            if input.stringValue == "Wise delayed activation probe" {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.280, execute: signal)
            } else {
                signal()
            }
            return
        }
        if input.stringValue == "Wise delayed control" {
            let export = NSButton(title: "导出副本", target: self, action: #selector(exportCopy(_:)))
            export.frame = NSRect(x: 190, y: 76, width: 140, height: 34)
            export.isEnabled = false
            window.contentView!.addSubview(export)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.360) {
                export.isEnabled = true
                self.record("export ready")
                NSAccessibility.post(element: self.window!, notification: .layoutChanged)
            }
            return
        }
        if input.stringValue == "Wise delayed check" {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.180) {
                self.result.stringValue = "异步操作已完成"
                self.window.title = self.result.stringValue
                NSAccessibility.post(element: self.result, notification: .valueChanged)
            }
            return
        }
        result.stringValue = "已完成：\(input.stringValue)"
        window.title = result.stringValue
        if input.stringValue == "Wise sheet probe" {
            let sheet = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 300, height: 110),
                                styleMask: [.titled], backing: .buffered, defer: false)
            sheet.title = "等待人工确认"
            window.beginSheet(sheet)
        }
    }
}

let application = NSApplication.shared
let fixture = Fixture()
application.setActivationPolicy(.accessory)
application.delegate = fixture
application.run()
