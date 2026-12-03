import AppKit
import WebKit

@MainActor func checkDesktop() async throws {
    let limit = ContinuousClock.now + .seconds(40)
    func wait(_ what: String, for probe: () async throws -> Bool) async throws {
        while ContinuousClock.now < limit {
            if try await probe() { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        throw failure("Timed out waiting for \(what)")
    }
    var workbench: WKWebView?
    try await wait("Keel's native workbench") {
        workbench = NSApp.windows.compactMap { $0.contentView as? WKWebView }.first
        guard let view = workbench else { return false }
        return (try? await view.evaluateJavaScript("window.keelShell?.platform === 'macos' && !!document.querySelector('[data-testid=composer]')")) as? Bool == true
    }
    guard let view = workbench, let menu = NSApp.mainMenu?.items.compactMap(\.submenu).first(where: { $0.title == "File" }), let item = menu.item(withTitle: "Import Sessions…") else { throw failure("Missing File > Import Sessions…") }
    menu.performActionForItem(at: menu.index(of: item))
    try await wait("the import picker from the File menu") {
        try await view.evaluateJavaScript("!!document.querySelector('[data-testid=import-sheet]')") as? Bool == true
    }
    let manual = try await view.callAsyncJavaScript("""
      const s = await (await fetch('/api/outside')).json();
      const list = await (await fetch('/api/sessions')).json();
      const shell = await (await fetch('/api/shell')).json();
      return !s.enabled && !s.watches && !list.sessions.length && shell.shells.some(s => s.engine === 'WKWebView');
      """, arguments: [:], in: nil, contentWorld: .page)
    guard manual as? Bool == true else { throw failure("The desktop did not attach with an empty, manual-import session list") }
    let delegate = NSApp.delegate as! KeelApp
    delegate.application(NSApp, open: [URL(string: "keel://settings/elsewhere")!])
    try await wait("the Settings deep link") {
        try await view.evaluateJavaScript("location.pathname === '/settings/elsewhere'") as? Bool == true
    }
    print("Native macOS smoke passed: bundled daemon, workbench, File > Import Sessions…, empty session list and settings deep link")
}
