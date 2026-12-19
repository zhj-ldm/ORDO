import Cocoa
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    var window: NSWindow!
    var webView: WKWebView!
    var docContent = ""
    var docTitle = "未命名"

    func applicationDidFinishLaunching(_ notification: Notification) {
        let res = Bundle.main.resourcePath ?? ""
        if let s = try? String(contentsOfFile: res + "/doc.ordo", encoding: .utf8) {
            docContent = s
        }
        if let data = docContent.data(using: .utf8),
           let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
           let t = obj["title"] as? String, !t.isEmpty {
            docTitle = t
        }

        let cfg = WKWebViewConfiguration()
        cfg.preferences.setValue(true, forKey: "allowFileAccessFromFileURLs")
        let ucc = WKUserContentController()
        if let shim = try? String(contentsOfFile: res + "/shim.js", encoding: .utf8) {
            let js = shim.replacingOccurrences(of: "__ORDO_PLATFORM__", with: "darwin")
            ucc.addUserScript(WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        ucc.add(self, name: "ordo")
        cfg.userContentController = ucc

        let rect = NSRect(x: 0, y: 0, width: 1440, height: 920)
        window = NSWindow(contentRect: rect, styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = docTitle + " — ORDO"
        window.minSize = NSSize(width: 640, height: 460)
        window.backgroundColor = NSColor(calibratedRed: 0.937, green: 0.933, blue: 0.918, alpha: 1)
        webView = WKWebView(frame: rect, configuration: cfg)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        webView.uiDelegate = self
        window.contentView = webView
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        let idx = URL(fileURLWithPath: res + "/renderer/index.html")
        webView.loadFileURL(idx, allowingReadAccessTo: URL(fileURLWithPath: res))
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let cmd = body["cmd"] as? String else { return }
        if cmd == "doc" {
            let obj: [String: Any] = [
                "ok": true,
                "content": docContent,
                "path": "doc.ordo",
                "name": docTitle + ".ordo",
            ]
            if let data = try? JSONSerialization.data(withJSONObject: obj), let json = String(data: data, encoding: .utf8) {
                webView.evaluateJavaScript("window.__ordoDeliverDoc(" + json + ")") { _, _ in }
            }
        } else if cmd == "openExternal", let u = body["url"] as? String, let url = URL(string: u) {
            if let scheme = url.scheme, scheme == "http" || scheme == "https" { NSWorkspace.shared.open(url) }
        } else if cmd == "title", let t = body["title"] as? String {
            window.title = t + " — ORDO"
        }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let u = navigationAction.request.url, let s = u.scheme, s == "http" || s == "https" {
            NSWorkspace.shared.open(u)
        }
        return nil
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()