import AppKit
import WebKit

@MainActor private final class PageView: WKWebView {
    private var windowTitle: NSKeyValueObservation?

    func attach(to window: NSWindow) {
        window.contentView = self
        window.makeFirstResponder(self)
        let fallback = window.title
        windowTitle = observe(\.title, options: [.initial, .new]) { page, _ in
            if let title = page.title, !title.isEmpty { page.window?.title = title }
            else { page.window?.title = fallback }
        }
    }

    /// A line over a view that has no page to show; nil takes it away.
    private(set) var notice: NSTextField?
    func say(_ text: String?) {
        notice?.removeFromSuperview()
        notice = text.map { NSTextField(wrappingLabelWithString: $0) }
        guard let notice else { return }
        notice.alignment = .center
        notice.font = .systemFont(ofSize: 15)
        notice.drawsBackground = true
        notice.backgroundColor = .windowBackgroundColor
        notice.setAccessibilityIdentifier("keel-window-status")
        notice.translatesAutoresizingMaskIntoConstraints = false
        addSubview(notice)
        NSLayoutConstraint.activate([notice.centerXAnchor.constraint(equalTo: centerXAnchor), notice.centerYAnchor.constraint(equalTo: centerYAnchor), notice.widthAnchor.constraint(lessThanOrEqualTo: widthAnchor, multiplier: 0.8)])
    }
}

@MainActor final class KeelApp: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKDownloadDelegate {
    private let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1180, height: 790), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    private let message = NSTextField(wrappingLabelWithString: "Starting Keel…")
    private let retry = NSButton(title: "Try Again", target: nil, action: nil)
    private var daemon: LocalDaemon?
    private var mainView: WKWebView?
    private var extraWindows: [(opening: String, window: NSWindow)] = []
    private var ready = false
    private var pending: [String: Any]?
    private var reconnecting = false
    private var downloads: [ObjectIdentifier: AttachmentDownload] = [:]
    #if KEEL_DESKTOP_TEST
    var nextDownloadDestination: URL?
    #endif

    func applicationDidFinishLaunching(_ notification: Notification) {
        menus()
        window.title = "Keel"
        window.minSize = NSSize(width: 620, height: 420)
        window.center()
        #if !KEEL_DESKTOP_TEST
        window.setFrameAutosaveName("KeelMainWindow")
        #endif
        window.isReleasedWhenClosed = false
        window.delegate = self
        retry.target = self
        retry.action = #selector(connect)
        bringForward()
        connect()
    }

    private func bringForward(_ target: NSWindow? = nil) {
        let shown = target ?? window
        if shown.isMiniaturized { shown.deminiaturize(nil) }
        #if KEEL_DESKTOP_TEST
        shown.orderBack(nil)
        #else
        shown.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        #endif
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool { bringForward(); return true }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func application(_ application: NSApplication, open urls: [URL]) {
        if let route = urls.compactMap(Navigation.deepLink).last { bringForward(); tell(["open": route]) }
    }
    func windowWillClose(_ notification: Notification) {
        if let closing = notification.object as? NSWindow { extraWindows.removeAll { $0.window === closing } }
    }

    private func status(_ text: String, failed: Bool = false) {
        window.title = "Keel"
        message.stringValue = text
        message.alignment = .center
        message.font = .systemFont(ofSize: 15)
        message.setAccessibilityIdentifier("keel-launch-status")
        retry.isHidden = !failed
        let stack = NSStackView(views: [message, retry])
        stack.orientation = .vertical
        stack.spacing = 14
        let pane = NSView()
        pane.addSubview(stack)
        stack.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([stack.centerXAnchor.constraint(equalTo: pane.centerXAnchor), stack.centerYAnchor.constraint(equalTo: pane.centerYAnchor), stack.widthAnchor.constraint(lessThanOrEqualTo: pane.widthAnchor, multiplier: 0.8)])
        window.contentView = pane
    }

    @objc private func connect() {
        guard !reconnecting else { return }
        reconnecting = true
        ready = false
        status("Connecting to Keel…")
        Task {
            defer { reconnecting = false }
            do {
                let found = try LocalDaemon()
                let local = if let daemon, daemon.base == found.base { daemon } else { found }
                daemon = local
                try await local.ensureRunning { self.status("Starting the local Keel daemon…") }
                let view = makeView(main: true)
                mainView = view
                view.attach(to: window)
                view.load(URLRequest(url: local.base.appendingPathComponent("/")))
            } catch { status(error.localizedDescription, failed: true) }
        }
    }

    private func makeView(main: Bool) -> PageView {
        let config = WKWebViewConfiguration()
        let controller = config.userContentController
        controller.add(self, name: "keel")
        let origin = daemon!.base.absoluteString
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1.0"
        let script = """
        if (location.origin === '\(origin)') {
          const post = (value) => window.webkit.messageHandlers.keel.postMessage(value);
          window.keelShell = {name:'Keel', version:'\(version)', engine:'webkit', platform:'macos', window:'\(main ? "main" : "session")',
            can:{titlebar:false, windows:true, links:true, notifications:false, tray:false, webClipboard:true, webMicrophone:true, reconnect:true}, post};
          if (window.keelShell.window === 'main') {
            const stream = new EventSource('/api/shell/events?engine=WKWebView&version=\(version)');
            for (const event of ['hello','needs']) stream.addEventListener(event, e => {
              const d = JSON.parse(e.data); post({t:'badge', count: d.needs ?? d.n ?? 0});
            });
            addEventListener('pagehide', () => stream.close(), {once:true});
          }
        }
        """
        controller.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let view = PageView(frame: .zero, configuration: config)
        view.navigationDelegate = self
        view.uiDelegate = self
        view.allowsBackForwardNavigationGestures = true
        return view
    }

    private func trusted(_ frame: WKFrameInfo) -> Bool {
        guard frame.isMainFrame, let base = daemon?.base, let url = frame.request.url else { return false }
        return Navigation.place(url, at: base) != nil
    }

    func userContentController(_ controller: WKUserContentController, didReceive scriptMessage: WKScriptMessage) {
        guard trusted(scriptMessage.frameInfo), let body = scriptMessage.body as? [String: Any], let view = scriptMessage.webView else { return }
        switch body["t"] as? String {
        case "can" where view === mainView:
            ready = true
            if let action = pending { pending = nil; tell(action) }
        case "look":
            if let dark = body["dark"] as? Bool { view.window?.appearance = NSAppearance(named: dark ? .darkAqua : .aqua) }
        case "window":
            if let path = body["path"] as? String, Navigation.page(path), path.hasPrefix("/s/") { sessionWindow(path) }
        case "dock" where view !== mainView: view.window?.close()
        case "start":
            if let id = body["id"] as? Int, let daemon {
                Task {
                    do {
                        try await daemon.ensureRunning()
                        send(["started": ["id": id, "ok": true]], to: view)
                        if let mainView { send(["daemon": "up"], to: mainView) }
                        for entry in extraWindows {
                            if let page = entry.window.contentView as? WKWebView { send(["daemon": "up"], to: page) }
                        }
                    } catch {
                        send(["started": ["id": id, "ok": false, "error": error.localizedDescription]], to: view)
                    }
                }
            }
        case "badge" where view === mainView:
            if let count = body["count"] as? Int { NSApp.dockTile.badgeLabel = count > 0 ? String(count) : nil }
        default: break
        }
    }

    private func place(of child: (opening: String, window: NSWindow), at base: URL) -> String? {
        // Until WebKit commits the first navigation, its URL can still be nil.
        guard let current = (child.window.contentView as? WKWebView)?.url else { return child.opening }
        return Navigation.place(current, at: base)
    }

    private func sessionWindow(_ path: String) {
        guard let base = daemon?.base, let url = URL(string: path, relativeTo: base)?.absoluteURL else { return }
        if let existing = extraWindows.first(where: { place(of: $0, at: base) == path }) {
            bringForward(existing.window)
            return
        }
        guard extraWindows.count < 12 else { return }
        let view = makeView(main: false)
        let child = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 840, height: 680), styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
        child.title = "Keel Session"
        child.isReleasedWhenClosed = false
        child.delegate = self
        view.attach(to: child)
        extraWindows.append((opening: path, window: child))
        child.center()
        bringForward(child)
        view.load(URLRequest(url: url))
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, let base = daemon?.base else { decisionHandler(.cancel); return }
        if let frame = action.targetFrame, !frame.isMainFrame { decisionHandler(.allow); return }
        if trusted(action.sourceFrame), action.shouldPerformDownload, Navigation.sameOrigin(url, base), url.path.hasPrefix("/api/") { decisionHandler(.download); return }
        if let place = Navigation.place(url, at: base) {
            if action.targetFrame != nil { decisionHandler(.allow); return }
            if trusted(action.sourceFrame) && place.hasPrefix("/s/") { sessionWindow(place) }
        } else if action.navigationType == .linkActivated, trusted(action.sourceFrame), !Navigation.sameOrigin(url, base), ["https", "http"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if response.isForMainFrame, let url = response.response.url, let base = daemon?.base, Navigation.place(url, at: base) == nil { decisionHandler(.cancel) }
        else { decisionHandler(.allow) }
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func download(_ download: WKDownload, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, decisionHandler: @escaping (WKDownload.RedirectPolicy) -> Void) { decisionHandler(.cancel) }
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        guard let parent = download.webView?.window, let base = daemon?.base, let url = response.url, Navigation.sameOrigin(url, base), url.path.hasPrefix("/api/") else { completionHandler(nil); return }
        let name = (suggestedFilename as NSString).lastPathComponent
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            completionHandler(nil)
            downloadError(name, failure("The local Keel daemon returned HTTP \(http.statusCode)."), in: parent)
            return
        }
        func selected(_ url: URL?) {
            guard let url else { completionHandler(nil); return }
            do {
                let save = try AttachmentDownload(to: url)
                downloads[ObjectIdentifier(download)] = save
                completionHandler(save.incoming)
            } catch {
                completionHandler(nil)
                downloadError(url.lastPathComponent, error, in: parent)
            }
        }
        #if KEEL_DESKTOP_TEST
        if let destination = nextDownloadDestination {
            nextDownloadDestination = nil
            selected(destination)
            return
        }
        #endif
        let panel = NSSavePanel()
        panel.nameFieldStringValue = name
        panel.beginSheetModal(for: parent) { choice in selected(choice == .OK ? panel.url : nil) }
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let save = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        do { try save.finish() }
        catch { downloadError(save.destination.lastPathComponent, error, in: download.webView?.window) }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        guard let save = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        save.discard()
        downloadError(save.destination.lastPathComponent, error, in: download.webView?.window)
    }

    private func downloadError(_ name: String, _ error: Error, in parent: NSWindow?) {
        let alert = NSAlert()
        alert.messageText = "Couldn’t save “\(name)”."
        alert.informativeText = error.localizedDescription
        alert.beginSheetModal(for: parent ?? window)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        guard trusted(frame), let parent = webView.window else { completionHandler(nil); return }
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.beginSheetModal(for: parent) { choice in completionHandler(choice == .OK ? panel.urls : nil) }
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(trusted(frame) && type == .microphone ? .prompt : .deny)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if webView === mainView { ready = false; pending = ["reloaded": "stopped"] }
        webView.reload()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let error = error as NSError
        guard error.code != NSURLErrorCancelled else { return }
        if webView === mainView { ready = false; status(error.localizedDescription, failed: true) }
        // (A load this app refused or turned into a download fails in WebKit's own domain: the page stays.)
        else if let page = webView as? PageView, error.domain == NSURLErrorDomain { reopen(page) }
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) { (webView as? PageView)?.say(nil) }

    // A window of its own whose page did not load says so, and loads its place once the daemon answers.
    private func reopen(_ page: PageView) {
        guard page.notice == nil else { return }
        page.say("Keel is not reachable. This window opens when it is back.")
        Task {
            while page.notice != nil, let child = extraWindows.first(where: { $0.window.contentView === page }) {
                try? await Task.sleep(for: .seconds(1))
                guard !page.isLoading, let daemon, let url = URL(string: place(of: child, at: daemon.base) ?? child.opening, relativeTo: daemon.base)?.absoluteURL,
                      (try? await daemon.isRunning()) == true else { continue }
                page.load(URLRequest(url: url))
            }
        }
    }

    private func tell(_ body: [String: Any]) {
        guard ready, let view = mainView else { pending = body; return }
        send(body, to: view)
    }
    private func send(_ body: [String: Any], to view: WKWebView) {
        view.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('keel-shell', {detail: action}))", arguments: ["action": body], in: nil, in: .page, completionHandler: nil)
    }
    @objc private func settings() { bringForward(); tell(["open": "/settings"]) }
    @objc private func newSession() {
        var action = ["command": "new-session"]
        if let child = extraWindows.first(where: { $0.window === NSApp.keyWindow }),
           let base = daemon?.base, let path = place(of: child, at: base), path.hasPrefix("/s/") {
            action["sourceSession"] = String(path.dropFirst(3).prefix { $0 != "?" })
        }
        bringForward()
        tell(action)
    }
    @objc private func importSessions() { bringForward(); tell(["command": "import-sessions"]) }

    private func menus() {
        let bar = NSMenu()
        func submenu(_ title: String) -> NSMenu {
            let parent = NSMenuItem(title: title, action: nil, keyEquivalent: ""); bar.addItem(parent)
            let menu = NSMenu(title: title); parent.submenu = menu; return menu
        }
        let app = submenu("Keel")
        app.addItem(withTitle: "About Keel", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "Settings…", action: #selector(settings), keyEquivalent: ",").target = self
        app.addItem(.separator())
        app.addItem(withTitle: "Hide Keel", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(withTitle: "Quit Keel", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let file = submenu("File")
        file.addItem(withTitle: "New Session", action: #selector(newSession), keyEquivalent: "n").target = self
        let item = file.addItem(withTitle: "Import Sessions…", action: #selector(importSessions), keyEquivalent: "i")
        item.target = self; item.keyEquivalentModifierMask = [.command, .shift]
        file.addItem(.separator())
        file.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        let edit = submenu("Edit")
        for (title, action, key) in [("Undo", "undo:", "z"), ("Redo", "redo:", "Z"), ("Cut", "cut:", "x"), ("Copy", "copy:", "c"), ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a")] { edit.addItem(withTitle: title, action: Selector(action), keyEquivalent: key) }
        let windows = submenu("Window")
        windows.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windows.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        NSApp.windowsMenu = windows
        NSApp.mainMenu = bar
    }
}

if CommandLine.arguments.count == 3, CommandLine.arguments[1] == "--check-paths" {
    let text = try String(contentsOfFile: CommandLine.arguments[2], encoding: .utf8)
    for row in text.split(separator: "\n") where !row.hasPrefix("#") {
        let fields = row.split(separator: " ", maxSplits: 1)
        guard fields.count == 2 && Navigation.page(String(fields[1])) == (fields[0] == "ok") else { print("Failed path case: \(row)"); exit(1) }
    }
    print("Keel Desktop navigation fixtures passed")
} else {
    MainActor.assumeIsolated {
        let application = NSApplication.shared
        let delegate = KeelApp()
        application.delegate = delegate
        #if KEEL_DESKTOP_TEST
        application.setActivationPolicy(.accessory)
        Task { @MainActor in
            do { try await checkDesktop(); NSApp.terminate(nil) }
            catch {
                let detail = (error as NSError).userInfo["WKJavaScriptExceptionMessage"] as? String
                FileHandle.standardError.write(Data("Mac desktop smoke: \(detail ?? error.localizedDescription)\n".utf8))
                exit(1)
            }
        }
        #else
        application.setActivationPolicy(.regular)
        #endif
        withExtendedLifetime(delegate) { application.run() }
    }
}
