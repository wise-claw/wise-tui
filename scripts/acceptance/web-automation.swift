// From the repository root: swift scripts/acceptance/web-automation.swift [path/to/web_automation.rs] [checks.js]
// Exercise the actual injected runtime in a blank, non-persistent WKWebView. No Wise session required.
import AppKit
import WebKit

let source = try String(contentsOfFile: CommandLine.arguments.dropFirst().first ?? "src-tauri/src/web_automation.rs", encoding: .utf8)
func injectedScript(_ name: String) -> String {
    let marker = "const \(name): &str = r##\""
    guard let start = source.range(of: marker)?.upperBound,
          let end = source[start...].range(of: "\"##;")?.lowerBound else { fatalError("Missing \(name)") }
    return String(source[start..<end])
}
let checks = try String(contentsOfFile: CommandLine.arguments.dropFirst(2).first ?? "scripts/acceptance/web-automation.js", encoding: .utf8)
let script = injectedScript("WEB_AUTOMATION_RUNTIME_JS") + "\n;\n" + checks

final class Runner: NSObject, WKNavigationDelegate {
    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        view.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { result in
            switch result {
            case .success(let value):
                guard let report = value as? String else { exit(2) }
                print(report)
                exit(report.contains("FAIL") ? 1 : 0)
            case .failure(let error):
                print(error as NSError)
                exit(2)
            }
        }
    }
}

let app = NSApplication.shared
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
config.userContentController.addUserScript(WKUserScript(source: injectedScript("EARLY_DIAGNOSTICS_INIT_JS"),
    injectionTime: .atDocumentStart, forMainFrameOnly: true))
let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 1100, height: 800), configuration: config)
let runner = Runner()
view.navigationDelegate = runner
view.loadHTMLString("<!doctype html><body></body>", baseURL: nil)
DispatchQueue.main.asyncAfter(deadline: .now() + 45) {
    print("WKWebView timed out")
    exit(2)
}
app.run()
