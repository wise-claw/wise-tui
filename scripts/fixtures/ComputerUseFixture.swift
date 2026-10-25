import AppKit

// A disposable native window for exercising Wise's desktop-control dependency.
final class Fixture: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    let input = NSTextField(frame: NSRect(x: 24, y: 126, width: 360, height: 30))
    let result = NSTextField(labelWithString: "等待验证")

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 80, y: 80, width: 420, height: 230),
                          styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Wise Automation Fixture"
        window.isReleasedWhenClosed = false
        input.placeholderString = "输入测试文字"
        input.setAccessibilityLabel("测试输入")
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
        // Show our fixture without activating or making it the user's key window.
        window.orderFront(nil)
    }

    @objc func commit() {
        result.stringValue = "已完成：\(input.stringValue)"
        window.title = result.stringValue
    }
}

let application = NSApplication.shared
let fixture = Fixture()
application.setActivationPolicy(.accessory)
application.delegate = fixture
application.run()
