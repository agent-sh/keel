import AppKit
import WebKit

@MainActor func checkDesktop() async throws {
    func wait(_ what: String, for probe: () async throws -> Bool) async throws {
        let limit = ContinuousClock.now + .seconds(40)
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
    _ = try await view.evaluateJavaScript("""
      const input = document.querySelector('[data-testid=new-composer] [data-testid=attach-input]');
      const files = new DataTransfer();
      files.items.add(new File(['first draft'], 'first-note.txt', {type:'text/plain'}));
      const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGM4YaOh0XOHAUIBACUCBXmhkn0oAAAAAElFTkSuQmCC'), c => c.charCodeAt(0));
      files.items.add(new File([png], 'first-native.png', {type:'image/png'}));
      input.files = files.files;
      input.dispatchEvent(new Event('change', {bubbles:true}));
      """)
    let firstDraft = "document.querySelector('img[alt=\"first-native.png\"]')?.naturalWidth === 2 && !!document.querySelector('button[aria-label=\"Remove first-note.txt\"]')"
    try await wait("both files in the first draft") { try await view.evaluateJavaScript(firstDraft) as? Bool == true }
    guard let defaultFolder = ProcessInfo.processInfo.environment["KEEL_WORKSPACE"] else { throw failure("Missing test workspace") }
    _ = try await view.callAsyncJavaScript("""
      localStorage.setItem('keel.newWorkspace', JSON.stringify(folder));
      window.keelFirstDraftBeforeReload = true;
      """, arguments: ["folder": defaultFolder], in: nil, contentWorld: .page)
    view.reload()
    try await wait("both files in the reloaded first draft") {
        (try? await view.evaluateJavaScript("!window.keelFirstDraftBeforeReload && " + firstDraft)) as? Bool == true
    }
    _ = try await view.evaluateJavaScript("""
      document.querySelector('button[aria-label="Remove first-native.png"]').click();
      document.querySelector('button[aria-label="Remove first-note.txt"]').click();
      """)
    let env = ProcessInfo.processInfo.environment
    guard let store = env["KEEL_IMPORT_CLAUDE_DIR"], let home = env["HOME"] else { throw failure("Missing scratch import folders") }
    let source = URL(fileURLWithPath: store).appendingPathComponent("river-survey")
    try FileManager.default.createDirectory(at: source, withIntermediateDirectories: true)
    let id = UUID().uuidString.lowercased()
    let cwd = home + "/Projects/coastal-survey/field-reports/seasonal-monitoring/water-quality-and-seasonal-changes/river-notes"
    let entry: [String: Any] = ["sessionId": id, "uuid": UUID().uuidString, "cwd": cwd, "timestamp": ISO8601DateFormatter().string(from: Date()), "type": "user", "message": ["role": "user", "content": "Review the river survey"]]
    try JSONSerialization.data(withJSONObject: entry).write(to: source.appendingPathComponent("\(id).jsonl"))
    menu.performActionForItem(at: menu.index(of: item))
    try await wait("the import picker from the File menu") {
        try await view.evaluateJavaScript("!!document.querySelector('[data-testid=import-sheet]')") as? Bool == true
    }
    try await wait("the full project name in the import list") {
        try await view.callAsyncJavaScript("""
          const row = document.querySelector(`[data-testid="import-row"][data-id="${id}"]`);
          const folder = row?.querySelector('span[title]');
          const parent = folder?.firstElementChild, leaf = folder?.lastElementChild;
          return folder?.title === cwd && folder.textContent.startsWith('~/Projects/') && leaf?.textContent === '/river-notes'
              && parent.scrollWidth > parent.clientWidth && leaf.scrollWidth <= leaf.clientWidth;
          """, arguments: ["id": id, "cwd": cwd], in: nil, contentWorld: .page) as? Bool == true
    }
    let manual = try await view.callAsyncJavaScript("""
      const s = await (await fetch('/api/outside')).json();
      const list = await (await fetch('/api/sessions')).json();
      const shell = await (await fetch('/api/shell')).json();
      return !s.enabled && !s.watches && !list.sessions.length && shell.shells.some(s => s.engine === 'WKWebView');
      """, arguments: [:], in: nil, contentWorld: .page)
    guard manual as? Bool == true else { throw failure("The desktop did not attach with an empty, manual-import session list") }
    _ = try await view.evaluateJavaScript("document.querySelector('[data-testid=import-sheet] button[aria-label=Close]').click()")
    try await wait("the import picker to close") {
        try await view.evaluateJavaScript("!document.querySelector('[data-testid=import-sheet]')") as? Bool == true
    }
    let delegate = NSApp.delegate as! KeelApp
    delegate.application(NSApp, open: [URL(string: "keel://settings/elsewhere")!])
    try await wait("the Settings deep link") {
        try await view.evaluateJavaScript("location.pathname === '/settings/elsewhere'") as? Bool == true
    }
    try await wait("the native Settings window title") { view.window?.title == "Settings - Keel" }

    delegate.application(NSApp, open: [URL(string: "keel://settings/general")!])
    let contrast = "document.querySelector('[role=radiogroup][aria-label=\"Text contrast\"]')"
    try await wait("text contrast in the desktop preferences") {
        try await view.evaluateJavaScript("!!" + contrast) as? Bool == true
    }
    _ = try await view.evaluateJavaScript("\(contrast).querySelectorAll('[role=radio]')[1].click()")
    try await wait("higher text contrast in WebKit") {
        try await view.evaluateJavaScript("document.documentElement.hasAttribute('data-high-text-contrast') && getComputedStyle(document.documentElement).getPropertyValue('--muted').trim() === getComputedStyle(document.documentElement).getPropertyValue('--fg').trim()") as? Bool == true
    }
    _ = try await view.evaluateJavaScript("\(contrast).querySelector('[role=radio]').click()")
    try await wait("the system contrast preference in WebKit") {
        try await view.evaluateJavaScript("document.documentElement.hasAttribute('data-high-text-contrast') === matchMedia('(prefers-contrast: more)').matches") as? Bool == true
    }

    let shortcuts = try await view.evaluateJavaScript("""
      const titles = ['open-palette', 'open-helper', 'rail-toggle', 'new-session'].map(id => document.querySelector(`[data-testid="${id}"]`)?.title);
      titles.every((title, i) => title?.endsWith(`(⌘ ${['K', 'J', 'B', 'N'][i]})`));
      """)
    guard shortcuts as? Bool == true, menu.item(withTitle: "New Session")?.keyEquivalent == "n" else {
        throw failure("The desktop shortcut hints disagree with the Mac bindings or File menu")
    }
    guard let mainWindow = view.window else { throw failure("Missing the main window for Command-K") }
    do {
        let previous = NSWorkspace.shared.frontmostApplication
        defer { if NSApp.isActive, let previous, previous != .current { previous.activate() } }
        mainWindow.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        try await wait("keyboard focus in the main window") { NSApp.keyWindow === mainWindow }
        mainWindow.makeFirstResponder(view)
        func pressCommandK() throws {
            for type in [NSEvent.EventType.keyDown, .keyUp] {
                guard let event = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: .command,
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: mainWindow.windowNumber,
                    context: nil, characters: "k", charactersIgnoringModifiers: "k", isARepeat: false, keyCode: 40) else {
                    throw failure("Could not create a Command-K event")
                }
                NSApp.sendEvent(event)
            }
        }
        try pressCommandK()
        try await wait("Command-K opening Search with the input focused") {
            try await view.evaluateJavaScript("document.activeElement?.dataset.testid === 'palette-input'") as? Bool == true
        }
        try pressCommandK()
        try await wait("Command-K closing Search") {
            try await view.evaluateJavaScript("!document.querySelector('[data-testid=palette]')") as? Bool == true
        }
    }

    let workspace = URL(fileURLWithPath: defaultFolder).appendingPathComponent("Focused project")
    try FileManager.default.createDirectory(at: workspace, withIntermediateDirectories: true)
    guard let id = try await view.callAsyncJavaScript("""
      const response = await fetch('/api/sessions', {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({title:'Window check',model:'scripted:stand-in', workspace})});
      if (!response.ok) throw Error('Could not create the test session: ' + (await response.text()));
      return (await response.json()).session.id;
      """, arguments: ["workspace": workspace.path], in: nil, contentWorld: .page) as? String else { throw failure("The test session has no id") }
    let path = "/s/\(id)"
    func openPlaces(_ paths: [String]) async throws {
        _ = try await view.callAsyncJavaScript("for (const path of paths) window.keelShell.post({t:'window', path})", arguments: ["paths": paths], in: nil, contentWorld: .page)
    }
    func detached() -> [WKWebView] {
        NSApp.windows.filter { $0.isVisible || $0.isMiniaturized }.compactMap { $0.contentView as? WKWebView }.filter { $0 !== view }
    }
    try await openPlaces([path, path])
    try await wait("the named session window") {
        detached().contains { $0.window?.title.contains("Window check") == true }
    }
    guard detached().count == 1, let session = detached().first, let sessionWindow = session.window else { throw failure("Opening a session twice created duplicate windows") }
    try await wait("the detached session's composer") {
        try await session.evaluateJavaScript("!!document.querySelector('[data-testid=composer]')") as? Bool == true
    }
    _ = try await session.evaluateJavaScript("""
      const box = document.querySelector('[data-testid=composer]');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, 'Still');
      box.dispatchEvent(new Event('input', {bubbles:true}));
      """)
    sessionWindow.miniaturize(nil)
    try await wait("the session to minimize") { sessionWindow.isMiniaturized }
    let panelPath = path + "?panel=files"
    try await openPlaces([path, panelPath, panelPath])
    try await wait("the named Files panel") {
        detached().contains { $0.window?.title.contains("Window check - Files") == true }
    }
    guard detached().count == 2, !sessionWindow.isMiniaturized,
          try await session.evaluateJavaScript("document.querySelector('[data-testid=composer]').value") as? String == "Still",
          let panel = detached().first(where: { $0 !== session }) else { throw failure("Reopening lost the draft, left the window minimized or duplicated the panel") }
    guard let panelWindow = panel.window, let newItem = menu.item(withTitle: "New Session"),
          newItem.keyEquivalent == "n", newItem.keyEquivalentModifierMask == .command else { throw failure("Missing Command-N for New Session") }
    do {
        let previous = NSWorkspace.shared.frontmostApplication
        defer {
            if NSApp.isActive, let previous, previous != .current { previous.activate() }
        }
        sessionWindow.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        try await wait("keyboard focus in the detached session") { NSApp.keyWindow === sessionWindow }
        _ = try await session.evaluateJavaScript("""
          const message = document.querySelector('[data-testid=composer]');
          message.focus();
          message.setSelectionRange(message.value.length, message.value.length);
          """)
        guard let edit = NSApp.mainMenu?.item(withTitle: "Edit")?.submenu, let paste = edit.item(withTitle: "Paste"),
              paste.keyEquivalent == "v", paste.keyEquivalentModifierMask == .command,
              let action = paste.action, let receiver = NSApp.target(forAction: action, to: paste.target, from: paste) as? NSView,
              receiver.window === sessionWindow else { throw failure("Command-V did not target the detached session") }
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        board.setString(" typing", forType: .string)
        // Exercise WebKit's AppKit pasteboard reader with a private board.
        guard NSApp.sendAction(#selector(NSServicesMenuRequestor.readSelection(from:)), to: receiver, from: board) else { throw failure("The paste target did not read the test pasteboard") }
        try await wait("pasted text at the detached draft's caret") {
            try await session.evaluateJavaScript("document.querySelector('[data-testid=composer]').value === 'Still typing'") as? Bool == true
        }
        panelWindow.makeKeyAndOrderFront(nil)
        try await wait("keyboard focus in the detached Files panel") { NSApp.keyWindow === panelWindow }
        guard let key = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command,
              timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: panelWindow.windowNumber,
              context: nil, characters: "n", charactersIgnoringModifiers: "n", isARepeat: false, keyCode: 45),
              menu.performKeyEquivalent(with: key) else { throw failure("The File menu did not handle Command-N") }
    }
    try await wait("the new session's folder picker") {
        try await view.evaluateJavaScript("!!document.querySelector('[data-testid=workspace-picker]')?.title") as? Bool == true
    }
    let chosen = try await view.evaluateJavaScript("document.querySelector('[data-testid=workspace-picker]').title") as? String
    guard chosen == workspace.path else { throw failure("New Session from the detached Files panel chose \(chosen ?? "no folder"), expected \(workspace.path)") }
    guard try await session.evaluateJavaScript("document.querySelector('[data-testid=composer]').value") as? String == "Still typing" else { throw failure("New Session changed the existing draft") }
    _ = try await panel.evaluateJavaScript("document.querySelector('[data-testid=panel-dock-here]').click()")
    try await wait("the panel to dock") { detached().count == 1 }
    try await openPlaces([panelPath])
    try await wait("the docked panel to reopen in a new window") {
        detached().contains { $0 !== panel && $0.window?.title.contains("Window check - Files") == true }
    }
    guard let files = detached().first(where: { $0 !== session }) else { throw failure("Missing Files panel for daemon recovery") }
    try await wait("the workspace file in the detached Files list") {
        try await files.evaluateJavaScript("!!document.querySelector('[aria-label=\"Mention serve.ts\"]')") as? Bool == true
    }
    _ = try await files.evaluateJavaScript("document.querySelector('[aria-label=\"Mention serve.ts\"]').click()")
    try await wait("the detached file mention in the session draft") {
        try await session.evaluateJavaScript("document.querySelector('[data-testid=composer]').value") as? String == "Still typing @serve.ts "
    }
    _ = try await session.evaluateJavaScript("""
      const transfer = new DataTransfer();
      transfer.items.add(new File(['native draft contents'], 'design-review-approved.txt', {type:'text/plain'}));
      const transcript = document.querySelector('[data-testid=transcript]');
      transcript.dispatchEvent(new DragEvent('drop', {dataTransfer:transfer, bubbles:true, cancelable:true}));
      """)
    try await wait("the file saved in the session draft") {
        try await session.callAsyncJavaScript("""
          const draft = await (await fetch('/api/sessions/' + id + '/draft')).json();
          return draft.uploads.some(f => f.name === 'design-review-approved.txt');
          """, arguments: ["id": id], in: nil, contentWorld: .page) as? Bool == true
    }
    guard let before = try await session.callAsyncJavaScript("""
      window.keelRecoveryProbe = true;
      return (await (await fetch('/api/health')).json()).pid;
      """, arguments: [:], in: nil, contentWorld: .page) as? Int else { throw failure("Could not identify the scratch daemon") }
    let stopped = try await view.callAsyncJavaScript("""
      const response = await fetch('/api/drain', {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({restart:false, reason:'Mac desktop smoke'})});
      return response.ok;
      """, arguments: [:], in: nil, contentWorld: .page)
    guard stopped as? Bool == true else { throw failure("Could not stop the scratch daemon") }
    try await wait("Reconnect in the detached Files panel") {
        try await files.evaluateJavaScript("!!document.querySelector('[data-testid=daemon-reconnect]')") as? Bool == true
    }
    // A window opened while the daemon is away says so, and shows its place once the daemon is back. The words are the
    // page's own where its service worker still has the page, and the app's line over the view where nothing loads.
    try await openPlaces([path + "?panel=changes"])
    var late: WKWebView?
    do {
        try await wait("the words in a window opened while the daemon is away") {
            late = detached().first { $0 !== session && $0 !== files }
            guard let page = late else { return false }
            // (In front, as the owner's click opens it: a page behind another window counts as hidden, and rests.)
            page.window?.orderFrontRegardless()
            if page.subviews.contains(where: { $0.accessibilityIdentifier() == "keel-window-status" }) { return true }
            return (try? await page.evaluateJavaScript("!!document.querySelector('[data-testid=daemon-away]')")) as? Bool == true
        }
    } catch {
        let text = try? await late?.evaluateJavaScript("document.visibilityState + ': ' + (document.body?.innerText.slice(0, 400) ?? '')")
        print("Window opened while the daemon is away: count=\(detached().count) url=\(late?.url?.absoluteString ?? "none") loading=\(late?.isLoading ?? false) text=\(String(describing: text))")
        throw error
    }
    guard let opened = late else { throw failure("Missing the window opened while the daemon is away") }
    _ = try await files.evaluateJavaScript("document.querySelector('[data-testid=daemon-reconnect]').click()")
    try await wait("that window's panel after the daemon came back") {
        (try? await opened.evaluateJavaScript("!!document.querySelector('[data-testid=panel-window][data-panel=changes]') && !document.querySelector('[data-testid=daemon-away]')")) as? Bool == true
            && !opened.subviews.contains { $0.accessibilityIdentifier() == "keel-window-status" }
    }
    opened.window?.close()
    try await wait("that window to close") { detached().count == 2 }
    try await wait("draft, route and connection after starting the daemon from the panel") {
        let kept = try await session.callAsyncJavaScript("""
          if (!window.keelRecoveryProbe || location.pathname !== path || document.querySelector('[data-testid=daemon-away]')) return false;
          if (document.querySelector('[data-testid=composer]')?.value !== 'Still typing @serve.ts ') return false;
          try { const {ok,pid} = await (await fetch('/api/health')).json(); return ok && pid > 0 && pid !== before; }
          catch { return false; }
          """, arguments: ["path": path, "before": before], in: nil, contentWorld: .page)
        return kept as? Bool == true
    }
    _ = try await session.evaluateJavaScript("window.keelSessionBeforeReload = true")
    session.reload()
    try await wait("the unsent text and the readable file name after a workbench reload") {
        (try? await session.evaluateJavaScript("""
          (() => {
            const name = document.querySelector('[data-testid=attached-file] bdi');
            return !window.keelSessionBeforeReload && document.querySelector('[data-testid=composer]')?.value === 'Still typing @serve.ts ' &&
              name?.textContent === 'design-review-approved.txt' && name.clientWidth > 0 && name.scrollWidth <= name.clientWidth + 1;
          })()
          """)) as? Bool == true
    }
    _ = try await session.evaluateJavaScript("document.querySelector('[data-testid=send]').click()")
    let name = "design-review-approved.txt"
    try await wait("the file on the sent message") {
        try await session.evaluateJavaScript("document.querySelector('[data-testid=message-file]')?.download") as? String == name
    }
    let target = workspace.appendingPathComponent(name)
    let previous = Data("existing local contents".utf8)
    let attachment = Data("native draft contents".utf8)
    try previous.write(to: target, options: .withoutOverwriting)
    func clickAttachment() async throws {
        _ = try await session.evaluateJavaScript("setTimeout(() => document.querySelector('[data-testid=message-file]').click(), 0)")
    }
    try await clickAttachment()
    try await wait("the session's native Save sheet") { sessionWindow.attachedSheet is NSSavePanel }
    guard let save = sessionWindow.attachedSheet as? NSSavePanel, save.nameFieldStringValue == name else {
        throw failure("The Save sheet did not suggest the selected attachment's name")
    }
    save.cancel(nil)
    try await wait("the Save sheet to close on Cancel") { sessionWindow.attachedSheet == nil }
    guard try await session.evaluateJavaScript("location.pathname") as? String == path else { throw failure("Cancelling the download left the session") }
    guard try Data(contentsOf: target) == previous else { throw failure("Cancelling changed the existing file") }

    // Drive the native WebKit transfer after the Save panel's decision, in the test's own workspace.
    for url in [target, workspace.appendingPathComponent("New attachment.txt")] {
        delegate.nextDownloadDestination = url
        try await clickAttachment()
        try await wait("the exact downloaded bytes in \(url.lastPathComponent)") { (try? Data(contentsOf: url)) == attachment }
    }
    let interrupted = try AttachmentDownload(to: target)
    try Data("partial download".utf8).write(to: interrupted.incoming)
    interrupted.discard()
    guard try Data(contentsOf: target) == attachment, !FileManager.default.fileExists(atPath: interrupted.incoming.deletingLastPathComponent().path) else {
        throw failure("An interrupted replacement damaged the existing file or left its partial download")
    }
    let changed = try AttachmentDownload(to: target)
    try previous.write(to: changed.incoming)
    let edit = Data("local edit during download".utf8)
    try edit.write(to: target)
    var refusedEdit = false
    do { try changed.finish() } catch { refusedEdit = true }
    guard refusedEdit, try Data(contentsOf: target) == edit, !FileManager.default.fileExists(atPath: changed.incoming.deletingLastPathComponent().path) else {
        throw failure("A replacement lost a concurrent edit or left its temporary file")
    }

    _ = try await session.evaluateJavaScript("""
      const missing = document.createElement('a'); missing.download = 'missing.txt'; missing.href = '/api/attachments/00000000-0000-4000-8000-000000000000?name=missing.txt';
      document.body.append(missing); setTimeout(() => { missing.click(); missing.remove(); }, 0);
      """)
    try await wait("a native failure sheet on the originating session") { sessionWindow.attachedSheet != nil }
    guard let errorSheet = sessionWindow.attachedSheet, !(errorSheet is NSSavePanel) else { throw failure("A failed HTTP response opened a Save sheet") }
    sessionWindow.endSheet(errorSheet)

    let fixture = URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("test/e2e/fixtures/app-mcp.ts")
    _ = try await session.callAsyncJavaScript("""
      const write = async (url, method, data) => {
        const response = await fetch(url, {method, headers:{'Content-Type':'application/json'}, body:JSON.stringify(data)});
        if (!response.ok) throw Error(await response.text());
      };
      window.addEventListener('message', e => {
        if (e.source === document.querySelector('[data-testid=mcp-app-frame]')?.contentWindow &&
            e.data?.method === 'notifications/message' && e.data.params?.logger === 'board')
          window.keelBoardPlatform = e.data.params.data.platform;
      });
      await write('/api/mcp/servers', 'POST', {name:'board', command:'bun', args:[fixture]});
      await write('/api/mcp/servers/board/reads', 'PUT', {tools:['board']});
      await write('/api/sessions/' + id + '/messages', 'POST', {
        text:'script:calls ' + JSON.stringify([{name:'mcp_call', input:{tool:'board__board', arguments:{team:'blue'}}}])
      });
      """, arguments: ["fixture": fixture.path, "id": id], in: nil, contentWorld: .page)
    try await wait("the embedded board to report its host") {
        try await session.evaluateJavaScript("""
          document.querySelector('[data-testid=work-fold][aria-expanded=false]')?.click();
          typeof window.keelBoardPlatform === 'string'
          """) as? Bool == true
    }
    let platform = try await session.evaluateJavaScript("window.keelBoardPlatform") as? String
    guard platform == "desktop" else { throw failure("The embedded board reported \(platform ?? "unknown") in the Mac app") }

    _ = try await session.callAsyncJavaScript("""
      const permissions = await fetch('/api/sessions/' + id + '/permissions', {method:'PUT', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({mode:'full-auto', sandbox:'off'})});
      if (!permissions.ok) throw Error(await permissions.text());
      const code = "const esc = String.fromCharCode(27); console.log(esc + '[32mGauge stable' + esc + '[0m'); console.log(Array(4000).fill('Station reading').join(String.fromCharCode(10))); return esc + '[32mend' + esc + '[0m';";
      const response = await fetch('/api/sessions/' + id + '/messages', {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({text:'script:calls ' + JSON.stringify([{name:'run_code',input:{code}}])})});
      if (!response.ok) throw Error(await response.text());
      """, arguments: ["id": id], in: nil, contentWorld: .page)
    try await wait("the program's saved output to appear") {
        try await session.evaluateJavaScript("""
          if (!document.querySelector('[data-tool="run_code"]')) document.querySelector('[data-testid=work-fold][aria-expanded=false]')?.click();
          document.querySelector('[data-tool="run_code"] button[aria-expanded=false]')?.click();
          !!document.querySelector('[data-tool="run_code"] a[download="run_code-output.txt"]')
          """) as? Bool == true
    }
    try await wait("the return value in view after the noisy program") {
        try await session.evaluateJavaScript("""
          (() => { const pre = document.querySelector('[data-testid=code-output]');
            return !!pre && pre.clientHeight > 0 && pre.scrollTop > 0 && pre.scrollHeight - pre.scrollTop - pre.clientHeight <= 1 &&
              pre.textContent.endsWith('end') && Array.from(pre.querySelectorAll('.k-ansi')).at(-1)?.textContent === 'end'; })()
          """) as? Bool == true
    }
    try await wait("the assistant's quoted gauge reading as plain prose") {
        try await session.evaluateJavaScript("""
          Array.from(document.querySelectorAll('[data-testid=assistant-text]')).some(el => el.textContent.includes('Last result: Gauge stable'))
          """) as? Bool == true
    }
    func clickOutput() async throws {
        _ = try await session.evaluateJavaScript("setTimeout(() => document.querySelector('[data-tool=\"run_code\"] a[download]').click(), 0)")
    }
    try await clickOutput()
    try await wait("the program output's native Save sheet") { sessionWindow.attachedSheet is NSSavePanel }
    guard let outputPanel = sessionWindow.attachedSheet as? NSSavePanel, outputPanel.nameFieldStringValue == "run_code-output.txt" else {
        throw failure("The Save sheet did not suggest the tool output's name")
    }
    outputPanel.cancel(nil)
    try await wait("the output Save sheet to close") { sessionWindow.attachedSheet == nil }
    let resultURL = workspace.appendingPathComponent("Station readings.txt")
    let expected = Data(("\u{1b}[32mGauge stable\u{1b}[0m\n" + String(repeating: "Station reading\n", count: 4000) + "\u{1b}[32mend\u{1b}[0m").utf8)
    delegate.nextDownloadDestination = resultURL
    try await clickOutput()
    try await wait("all the saved program output on disk") { (try? Data(contentsOf: resultURL)) == expected }
    _ = try await session.callAsyncJavaScript("""
      const code = "console.log('Progress only.'.repeat(4000)); return 'Survey header.' + '🌲北'.repeat(175000) + ' ΚΌΣ' + 'ΜΟΣ. Archive ' + String.fromCodePoint(0xfb01) + 'le. Station ' + 'verdict.';";
      const response = await fetch('/api/sessions/' + id + '/messages', {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({text:'script:calls ' + JSON.stringify([{name:'run_code',input:{code}}])})});
      if (!response.ok) throw Error(await response.text());
      """, arguments: ["id": id], in: nil, contentWorld: .page)
    try await wait("both ends of the oversized report in the native transcript") {
        try await session.evaluateJavaScript("""
          (() => {
            document.querySelectorAll('[data-testid=work-fold][aria-expanded=false]').forEach(button => button.click());
            document.querySelectorAll('[data-tool=run_code] > button[aria-expanded=false]').forEach(button => button.click());
            return Array.from(document.querySelectorAll('[data-testid=code-output]')).some(pre =>
              pre.clientHeight > 0 && pre.scrollTop === 0 && pre.textContent.includes('Survey header.') &&
              pre.textContent.endsWith('Station verdict.') && pre.textContent.includes('omitted at the capture limit') &&
              !pre.textContent.includes('Progress only.') && pre.closest('[data-tool=run_code]')?.querySelector('a[download]')?.textContent.trim() === 'Save program output');
          })()
          """) as? Bool == true
    }
    do {
        let previous = NSWorkspace.shared.frontmostApplication
        defer { if NSApp.isActive, let previous, previous != .current { previous.activate() } }
        sessionWindow.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        sessionWindow.makeFirstResponder(session)
        try await wait("the session in view for Command-F") {
            guard NSApp.keyWindow === sessionWindow else { return false }
            return try await session.evaluateJavaScript("!document.hidden") as? Bool == true
        }
        _ = try await session.evaluateJavaScript("""
          const report = Array.from(document.querySelectorAll('[data-testid=code-output]')).find(el => el.textContent.endsWith('Station verdict.'));
          report.closest('[data-tool=run_code]').querySelector(':scope > button').click();
          document.querySelector('[data-testid=composer]').focus();
          """)
        for type in [NSEvent.EventType.keyDown, .keyUp] {
            guard let event = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: .command,
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: sessionWindow.windowNumber,
                context: nil, characters: "f", charactersIgnoringModifiers: "f", isARepeat: false, keyCode: 3) else {
                throw failure("Could not create a Command-F event")
            }
            NSApp.sendEvent(event)
        }
        try await wait("the Mac conversation Find field") {
            try await session.evaluateJavaScript("document.activeElement?.dataset.testid === 'find-input'") as? Bool == true
        }
        func findVisible(_ words: String, in block: String, shown: String? = nil) async throws {
            _ = try await session.callAsyncJavaScript("""
              const field = document.activeElement;
              Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, words);
              field.dispatchEvent(new Event('input', {bubbles:true}));
              """, arguments: ["words": words], in: nil, contentWorld: .page)
            try await wait("the highlighted \(words) within the native \(block)'s visible lines") {
                try await session.callAsyncJavaScript("""
                  return Array.from(CSS.highlights.get('keel-find-now') ?? []).some(range => {
                    const pre = range.startContainer.parentElement?.closest('pre');
                    if (pre?.dataset.testid !== block || range.toString() !== shown) return false;
                    const hit = range.getBoundingClientRect(), box = pre.getBoundingClientRect(), pane = pre.closest('.k-reading').getBoundingClientRect();
                    return hit.height > 0 && hit.top >= Math.max(box.top, pane.top) && hit.bottom <= Math.min(box.bottom, pane.bottom);
                  });
                  """, arguments: ["block": block, "shown": shown ?? words], in: nil, contentWorld: .page) as? Bool == true
            }
        }
        try await findVisible("Station verdict.", in: "code-output")
        try await findVisible("κοσμος", in: "code-output", shown: "ΚΌΣΜΟΣ")
        try await findVisible("archive f", in: "code-output", shown: "Archive ﬁ")
        try await findVisible("Progress only.", in: "code-source")
        _ = try await session.evaluateJavaScript("document.querySelector('[data-testid=find-close]').click()")
    }
    _ = try await session.callAsyncJavaScript("""
      const code = `const nl = String.fromCharCode(10), esc = String.fromCharCode(27);
        const sample = await tools.Bash({command: "printf '%s' '" + esc + "[33mPressure warning" + esc + "[0m'"}, {result:"plain"});
        if (sample !== "Pressure warning") throw Error("Could not match the pressure reading");
        console.log(Array(80).fill("Collecting readings.").join(nl));
        return esc + "[1mSensor report" + esc + "[0m" + nl + esc + "[2;33m" + sample + esc + "[0m" + nl +
          esc + "[1;38:2::220:160:4;48:2:0:10:20:0mTemperature rising" + esc + "[0m" + nl + Array(32).fill("Sensor ready.").join(nl);`;
      const response = await fetch('/api/sessions/' + id + '/messages', {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({text:'script:calls ' + JSON.stringify([{name:'run_code', input:{code}}])})});
      if (!response.ok) throw Error(await response.text());
      """, arguments: ["id": id], in: nil, contentWorld: .page)
    try await wait("the inline report heading in the native output pane") {
        try await session.evaluateJavaScript("""
          (() => {
            document.querySelectorAll('[data-testid=work-fold][aria-expanded=false]').forEach(el => el.click());
            const program = Array.from(document.querySelectorAll('[data-tool=run_code]')).at(-1);
            program?.querySelector(':scope > button[aria-expanded=false]')?.click();
            const pre = program?.querySelector('[data-testid=code-output]');
            const header = pre?.querySelector('.k-ansi');
            if (header?.textContent !== 'Sensor report') return false;
            const top = header.getBoundingClientRect().top - pre.getBoundingClientRect().top;
            return top >= 0 && top < pre.clientHeight / 2 && !!program.querySelector('[aria-label="Start of program result"][aria-current="location"]');
          })()
          """) as? Bool == true
    }
    let temperatureOK = try await session.evaluateJavaScript("""
      (() => {
        const label = Array.from(document.querySelectorAll('[data-testid=code-output] .k-ansi')).find(el => el.textContent === 'Temperature rising');
        if (!label) return false;
        const style = getComputedStyle(label);
        return style.getPropertyValue('--ansi-fg').trim() === 'rgb(220, 160, 4)' &&
          style.getPropertyValue('--ansi-bg').trim() === 'rgb(10, 20, 0)' &&
          style.textDecorationLine === 'none' && label.classList.contains('font-semibold');
      })()
      """) as? Bool
    guard temperatureOK == true else { throw failure("The native report lost the temperature reading's color or weight") }
    let ratios = try await session.evaluateJavaScript("""
      (() => {
        const root = document.documentElement;
        const warning = Array.from(document.querySelectorAll('[data-testid=code-output] .k-ansi')).find(el => el.textContent === 'Pressure warning');
        const canvas = document.createElement('canvas').getContext('2d', {willReadFrequently:true});
        const luminance = color => {
          canvas.fillStyle = color; canvas.fillRect(0,0,1,1);
          const [r,g,b] = Array.from(canvas.getImageData(0,0,1,1).data, n => n/255)
            .map(x => x <= 0.04045 ? x/12.92 : ((x+0.055)/1.055)**2.4);
          return 0.2126*r + 0.7152*g + 0.0722*b;
        };
        const previous = root.className;
        try {
          root.classList.add('theme-switch');
          return [false,true].map(dark => {
            root.classList.toggle('dark', dark);
            const text = getComputedStyle(warning);
            if (text.opacity !== '1') return 0;
            const a = luminance(text.color), b = luminance(getComputedStyle(warning.closest('pre')).backgroundColor);
            return (Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);
          });
        } finally { root.className = previous; }
      })()
      """) as? [Double]
    guard let ratios, ratios.count == 2, ratios.allSatisfy({ $0 >= 4.5 }) else {
        throw failure("The dim warning in the native report is hard to read: \(ratios ?? [])")
    }
    print("Native report warning contrast (light, dark): \(ratios)")
    _ = try await session.callAsyncJavaScript("""
      const code = `try { return await tools.mcp_call({tool:"board__board",arguments:{team:"blue"}},{result:"structured",pointer:"/venue"}); }
        catch (error) { return error.message; }`;
      const response = await fetch('/api/sessions/' + id + '/messages', {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({text:'script:calls ' + JSON.stringify([{name:'run_code',input:{code}}])})});
      if (!response.ok) throw Error(await response.text());
      """, arguments: ["id": id], in: nil, contentWorld: .page)
    try await wait("the unavailable field in the native transcript") {
        try await session.evaluateJavaScript("""
          (() => {
            document.querySelectorAll('[data-testid=work-fold][aria-expanded=false]').forEach(el => el.click());
            const program = Array.from(document.querySelectorAll('[data-tool=run_code]')).find(el => el.querySelector('[data-testid=code-call-count]')?.textContent.includes('1 result unavailable'));
            if (!program) return false;
            program.querySelector(':scope > button[aria-expanded=true]')?.click();
            const detail = program.querySelector('[data-testid=code-peek] button');
            if (!detail?.textContent.includes('/venue')) return false;
            detail.click();
            return true;
          })()
          """) as? Bool == true
    }
    try await wait("the original server response after selecting the missing field") {
        try await session.evaluateJavaScript("""
          Array.from(document.querySelectorAll('[data-testid=code-peek] [data-testid=code-response]')).some(el =>
            el.closest('[data-tool=run_code]')?.querySelector(':scope > button')?.getAttribute('aria-expanded') === 'false' &&
            el.textContent.includes('blue has'))
          """) as? Bool == true
    }
    _ = try await session.callAsyncJavaScript("""
      const fixtureResponse = await fetch('/api/mcp/servers', {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({name:'station', command:'bun', args:[fixture, '--observations', '--survey-note']})});
      if (!fixtureResponse.ok) throw Error(await fixtureResponse.text());
      performance.clearResourceTimings();
      const code = `const stations = await Promise.all(
        [0, 1].map(row =>
          tools.call(
            "station__observations",
            { count: 200 },
            {
              result: "structured",
              pointer: "/rows/" + row + "/station",
            }
          )
        )
      );

      for (const station of stations) {
        if (!Number.isInteger(station)) {
          throw Error("Missing station number");
        }
      }

      return "☁北 " + stations.join("/");`;
      const response = await fetch('/api/sessions/' + id + '/messages', {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({text:'script:calls ' + JSON.stringify([{name:'run_code',input:{code}}])})});
      if (!response.ok) throw Error(await response.text());
      """, arguments: ["id": id, "fixture": fixture.deletingLastPathComponent().appendingPathComponent("echo-mcp.ts").path], in: nil, contentWorld: .page)
    try await wait("the ten-byte station report and its two tool calls in WebKit") {
        try await session.evaluateJavaScript("""
          (() => {
            document.querySelectorAll('[data-testid=work-fold][aria-expanded=false]').forEach(el => el.click());
            const program = Array.from(document.querySelectorAll('[data-tool=run_code]')).find(el => el.querySelector(':scope > button')?.textContent.includes('const stations'));
            program?.querySelector(':scope > button[aria-expanded=false]')?.click();
            const calls = program?.querySelectorAll('[data-testid=code-calls] [data-testid=tool-call]');
            if (calls?.length !== 2 || program.querySelector('[data-testid=code-output]')?.textContent !== '☁北 1/2' ||
                !program.querySelector('[data-testid=code-result-label]')?.textContent.includes('10 bytes')) return false;
            calls[0].querySelector(':scope > button[aria-expanded=false]')?.click();
            return true;
          })()
          """) as? Bool == true
    }
    try await wait("only the selected survey response to arrive in WebKit") {
        try await session.evaluateJavaScript("""
          (() => {
            const program = Array.from(document.querySelectorAll('[data-tool=run_code]')).find(el => el.querySelector('[data-testid=code-output]')?.textContent === '☁北 1/2');
            const calls = program?.querySelectorAll('[data-testid=code-calls] [data-testid=tool-call]');
            const reads = performance.getEntriesByType('resource').map(e => new URL(e.name)).filter(u => u.pathname.endsWith('/result') && u.searchParams.get('parent') === program?.dataset.call);
            return calls?.[0].textContent.includes('Readings include provisional stations.') && calls[1].querySelector(':scope > button')?.getAttribute('aria-expanded') === 'false' &&
              reads.length === 1 && reads[0].pathname.endsWith('/' + calls[0].dataset.call + '/result');
          })()
          """) as? Bool == true
    }
    sessionWindow.makeFirstResponder(session)
    let sourceNavigation = try await session.evaluateJavaScript("""
      (() => {
        const program = Array.from(document.querySelectorAll('[data-tool=run_code]')).find(el => el.querySelector('[data-testid=code-output]')?.textContent === '☁北 1/2');
        const source = program.querySelector('[data-testid=code-source]');
        source.focus();
        const focused = source === document.activeElement;
        const extent = source.scrollHeight - source.clientHeight;
        program.querySelector('[aria-label="End of program source"]')?.click();
        const end = source.scrollTop;
        program.querySelector('[aria-label="Beginning of program source"]')?.click();
        if (focused && source.getAttribute('aria-label') === 'Program source' && extent > 1 && Math.abs(extent - end) <= 1 && source.scrollTop === 0) return 'ok';
        return JSON.stringify({focused, extent, end, beginning: source.scrollTop});
      })()
      """) as? String
    guard sourceNavigation == "ok" else { throw failure("Program source navigation in WebKit: \(sourceNavigation ?? "missing")") }
    for type in [NSEvent.EventType.keyDown, .keyUp] {
        guard let event = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: [.function],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: sessionWindow.windowNumber,
            context: nil, characters: "\u{f72d}", charactersIgnoringModifiers: "\u{f72d}", isARepeat: false, keyCode: 121)
        else { throw failure("Could not create a Page Down event") }
        sessionWindow.sendEvent(event)
    }
    try await wait("Page Down to scroll the focused program source in WebKit") {
        try await session.evaluateJavaScript("document.activeElement?.dataset.testid === 'code-source' && document.activeElement.scrollTop > 1") as? Bool == true
    }
    let release = workspace.appendingPathComponent("finish-station-check")
    _ = try await session.callAsyncJavaScript("""
      const wait = `while (!await Bun.file(${JSON.stringify(gate)}).exists()) await Bun.sleep(20);`;
      const calls = [
        `// West station\\n${wait}\\nconsole.log("Checking station\\\\n".repeat(4000)); throw Error("Station unavailable");`,
        `// East station\\n${wait}\\nconst esc = String.fromCharCode(27); return esc + "[32mEast station ready." + esc + "[0m";`
      ].map(code => ({name:'run_code', input:{code, timeout:1000}}));
      const response = await fetch('/api/sessions/' + id + '/messages', {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({text:'script:calls ' + JSON.stringify(calls)})});
      if (!response.ok) throw Error(await response.text());
      """, arguments: ["id": id, "gate": release.path], in: nil, contentWorld: .page)
    func backgroundStates() async throws -> [String]? {
        try await session.evaluateJavaScript("""
          document.querySelectorAll('[data-testid=work-fold][aria-expanded=false]').forEach(el => el.click());
          Array.from(document.querySelectorAll('[data-testid=code-job-state]'), el => el.textContent).sort()
          """) as? [String]
    }
    try await wait("both station programs running in the background") {
        try await backgroundStates() == ["running in background", "running in background"]
    }
    try await wait("the station turn to finish before releasing the programs") {
        try await session.callAsyncJavaScript("""
          const {events} = await (await fetch('/api/sessions/' + id)).json();
          return events.at(-1)?.kind === 'turn_end';
          """, arguments: ["id": id], in: nil, contentWorld: .page) as? Bool == true
    }
    try Data().write(to: release)
    try await wait("the separate background outcomes in the native transcript") {
        try await backgroundStates() == ["failed in background", "finished in background"]
    }
    try await wait("both background results under the same native transcript input") {
        try await session.evaluateJavaScript("""
          (() => {
            const rows = Array.from(document.querySelectorAll('[data-testid=job-notice]'));
            if (rows.length !== 2 || rows[0].parentElement !== rows[1].parentElement) return false;
            for (const row of rows) {
              const button = row.querySelector('button');
              const label = button?.textContent ?? '';
              const expected = label.includes('West station') ? 'Background program failed' : 'Background program ended';
              if (!label.includes(expected)) return false;
              if (button.getAttribute('aria-expanded') === 'false') button.click();
            }
            const result = station => rows.find(r => r.querySelector('button').textContent.includes(station))?.querySelector('[data-testid=code-completion]');
            const east = result('East station');
            if (east?.textContent !== 'East station ready.' || east.querySelector('.k-ansi')?.textContent !== east.textContent) return false;
            const output = result('West station');
            return !!output?.textContent.endsWith('Error: Station unavailable') && output.clientHeight > 0
              && output.scrollTop > 0 && output.scrollHeight - output.clientHeight - output.scrollTop <= 1;
          })()
          """) as? Bool == true
    }

    let readings = """
    printf 'Observer ready\\n\\033[1;33m'
    while [ ! -f release-terminal ]; do sleep 0.1; done
    awk 'BEGIN { for (i = 0; i < 12000; i++) printf "\\033[23mPressure warning from the feed\\n" }'
    printf '\\033[0mObserver finished\\n'
    """
    try readings.write(to: workspace.appendingPathComponent("readings.sh"), atomically: true, encoding: .utf8)
    try await openPlaces([path + "?panel=terminal"])
    var terminal: WKWebView?
    try await wait("the native Terminal command field") {
        terminal = detached().first(where: { $0.window?.title.contains("Window check - Terminal") == true })
        return try await terminal?.evaluateJavaScript("!!document.querySelector('[data-testid=term-input]')") as? Bool == true
    }
    guard let terminal else { throw failure("Missing Terminal window") }
    _ = try await terminal.evaluateJavaScript("""
      const command = document.querySelector('[data-testid=term-input]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(command, 'sh readings.sh');
      command.dispatchEvent(new Event('input', {bubbles:true}));
      document.querySelector('[data-testid=term-run]').click();
      """)
    try await wait("the terminal to follow the pressure feed") {
        try await terminal.evaluateJavaScript("document.querySelector('[data-testid=term-output]')?.textContent.includes('Observer ready')") as? Bool == true
    }
    try Data().write(to: workspace.appendingPathComponent("release-terminal"))
    try await wait("the trimmed native output to keep its warning color and weight") {
        try await terminal.evaluateJavaScript("""
          (() => {
            const output = document.querySelector('[data-testid=term-output]');
            const warning = output?.querySelector('.k-ansi');
            return !!output?.querySelector('[data-testid=term-earlier]') && output.textContent.endsWith('Observer finished\\n') &&
              warning?.textContent.startsWith('Pressure warning from the feed\\n') && warning.classList.contains('font-semibold') &&
              warning.style.getPropertyValue('--ansi-fg') === 'var(--warn-ink)';
          })()
          """) as? Bool == true
    }
    terminal.window?.close()

    // The preview has an opaque origin. Have the fixture report what this WebKit frame actually drew.
    let script = workspace.appendingPathComponent("app.js")
    let report = """

    addEventListener('message', event => {
      if (event.source !== parent || event.data !== 'read-preview') return;
      const h = document.querySelector('h1');
      const rect = h.getBoundingClientRect();
      parent.postMessage({heading: [rect.left + rect.width / 2, rect.top + rect.height / 2], preview: [h.textContent, getComputedStyle(h).color, document.querySelector('#d')?.textContent,
        ...Array.from(document.querySelectorAll('.ws'), p => p.textContent)]}, '*');
    });
    """
    try (String(contentsOf: script, encoding: .utf8) + report).write(to: script, atomically: true, encoding: .utf8)
    func previewIn(_ page: WKWebView) async throws -> Bool {
        try await page.evaluateJavaScript("""
          (() => {
            const frame = document.querySelector('[data-testid=preview-frame]');
            if (!frame) return false;
            if (!window.keelReadsPreview) {
              window.keelReadsPreview = true;
              addEventListener('message', e => {
                if (e.source === document.querySelector('[data-testid=preview-frame]')?.contentWindow && Array.isArray(e.data?.preview))
                  window.keelPreview = {source:e.source, values:e.data.preview, heading:e.data.heading};
                if (e.data?.type === 'keel_point') window.keelClickedHeading = e.data.selector;
              });
            }
            frame.contentWindow.postMessage('read-preview', '*');
            const seen = window.keelPreview;
            return seen?.source === frame.contentWindow && JSON.stringify(seen.values) === JSON.stringify([
              'Portal works','rgb(13, 148, 136)','fetched through the portal','hello from the dev server','echo ping test-hmr'
            ]);
          })()
          """) as? Bool == true
    }
    func deleteSession() async throws {
        _ = try await view.callAsyncJavaScript("""
          const response = await fetch('/api/sessions/' + id, {method:'DELETE'});
          if (!response.ok) throw Error(await response.text());
          """, arguments: ["id": id], in: nil, contentWorld: .page)
    }
    do {
        _ = try await session.callAsyncJavaScript("""
          const response = await fetch('/api/sessions/' + id + '/messages', {method:'POST', headers:{'Content-Type':'application/json'},
            body:JSON.stringify({text:'script:calls ' + JSON.stringify([{name:'Bash', input:{command:'bun serve.ts 0', run_in_background:true}}])})});
          if (!response.ok) throw Error(await response.text());
          document.querySelector('[data-testid=panel-menu]').click();
          """, arguments: ["id": id], in: nil, contentWorld: .page)
        try await wait("the Preview entry in Panels") {
            try await session.evaluateJavaScript("!!document.querySelector('[data-testid=panel-pick-preview]')") as? Bool == true
        }
        _ = try await session.evaluateJavaScript("document.querySelector('[data-testid=panel-pick-preview]').click()")
        try await wait("the scratch server's port in Preview") {
            try await session.evaluateJavaScript("!!document.querySelector('[data-testid=preview-port]')") as? Bool == true
        }
        _ = try await session.evaluateJavaScript("document.querySelector('[data-testid=preview-port]').click()")
        try await wait("the styled preview, fetch and hot-reload socket in the session") { try await previewIn(session) }
        _ = try await session.evaluateJavaScript("document.querySelector('[data-testid=panel-popout]').click()")
        try await wait("the selected server in its own Preview window") {
            guard let preview = detached().first(where: { $0.window?.title.contains("Window check - Preview") == true }) else { return false }
            return try await previewIn(preview)
        }
        guard let preview = detached().first(where: { $0.window?.title.contains("Window check - Preview") == true }),
              let window = preview.window else { throw failure("Missing detached Preview") }
        let before = try await session.evaluateJavaScript("document.querySelector('[data-testid=composer]').value") as? String ?? ""
        _ = try await preview.evaluateJavaScript("document.querySelector('[data-testid=preview-point]').click()")
        try await wait("the picker in the reloaded Preview") {
            guard try await preview.evaluateJavaScript("document.querySelector('[data-testid=preview-point]').getAttribute('aria-pressed') === 'true'") as? Bool == true else { return false }
            return try await previewIn(preview)
        }
        guard let xy = try await preview.evaluateJavaScript("""
          (() => { const r = document.querySelector('[data-testid=preview-frame]').getBoundingClientRect();
            const [x, y] = window.keelPreview.heading; return [r.left + x, r.top + y]; })()
          """) as? [Double], xy.count == 2 else { throw failure("Missing heading position") }
        let previous = NSWorkspace.shared.frontmostApplication
        defer { if NSApp.isActive, let previous, previous != .current { previous.activate() } }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        window.acceptsMouseMovedEvents = true
        try await wait("keyboard focus in the detached Preview") { NSApp.keyWindow === window }
        let location = preview.convert(NSPoint(x: xy[0], y: preview.isFlipped ? xy[1] : preview.bounds.height - xy[1]), to: nil)
        for type in [NSEvent.EventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
            guard let event = NSEvent.mouseEvent(with: type, location: location, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: type == .mouseMoved ? 0 : 1, pressure: 0) else { throw failure("Could not click the heading") }
            window.sendEvent(event)
        }
        try await wait("the detached element appended to the original session draft") {
            let text = try await session.evaluateJavaScript("document.querySelector('[data-testid=composer]').value") as? String ?? ""
            return text.hasPrefix(before + (before.isEmpty || before.hasSuffix("\n") ? "" : "\n") + "In the preview (") && text.hasSuffix("`html > body > h1` (\"Portal works\"): ")
        }
        _ = try await session.evaluateJavaScript("document.querySelector('[data-testid=panel-dock]').click()")
        try await wait("the selected server docked back in its session") { try await previewIn(session) }
        _ = try await session.evaluateJavaScript("document.querySelector('[data-testid=preview-port]').click()")
        try await wait("the preview to close") {
            try await session.evaluateJavaScript("!document.querySelector('[data-testid=preview-frame]')") as? Bool == true
        }
    } catch {
        if let preview = detached().first(where: { $0.window?.title.contains("Window check - Preview") == true }), let state = try? await preview.evaluateJavaScript("""
          JSON.stringify({hover:document.querySelector('[data-testid=preview-frame]')?.matches(':hover'), clicked:window.keelClickedHeading,
            status:document.querySelector('[data-testid=preview-panel] [role=status]')?.textContent, picks: Object.keys(localStorage).filter(k => k.startsWith('keel.preview.picks.'))})
          """) { print("Detached Preview when the check failed: \(state)") }
        if let state = try? await session.evaluateJavaScript("""
          JSON.stringify({visibility:document.visibilityState, texts:document.querySelector('[data-testid=side-panel]')?.innerText,
            frame:!!document.querySelector('[data-testid=preview-frame]'), rendered:window.keelPreview?.values})
          """) { print("Session preview when the check failed: \(state)") }
        try? await deleteSession()
        throw error
    }
    try await deleteSession()
    print("Native macOS smoke passed: manual import, settings link, window reuse, detached draft paste and file drop, New Session from a detached panel, docking, daemon recovery, draft restoration, attachment Save and Cancel, replacement, download failure, MCP App desktop context, saved Code Mode output, Command-F revealing a folded report verdict, background program status, session Preview with live assets and WebSocket across windows, and picking into the session draft")
}
