import Foundation

private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}

struct LocalDaemon {
    let base: URL
    let state: URL
    let workspace: URL
    let agent: URL?
    private static let http = URLSession(configuration: .ephemeral, delegate: NoRedirects(), delegateQueue: nil)

    init() throws {
        let env = ProcessInfo.processInfo.environment
        let home = FileManager.default.homeDirectoryForCurrentUser
        state = env["KEEL_STATE_DIR"].map { URL(fileURLWithPath: $0) } ?? URL(fileURLWithPath: env["XDG_STATE_HOME"] ?? home.appendingPathComponent(".local/state").path).appendingPathComponent("keel-bun")
        workspace = env["KEEL_WORKSPACE"].map { URL(fileURLWithPath: $0) } ?? home
        func note(_ url: URL) -> String? {
            guard let data = try? Data(contentsOf: url), let info = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let pid = info["pid"] as? Int32, pid > 1, kill(pid, 0) == 0 else { return nil }
            return info["url"] as? String
        }
        let custom = env["KEEL_URL"] != nil || env["KEEL_STATE_DIR"] != nil
        let runtime = URL(fileURLWithPath: env["XDG_RUNTIME_DIR"] ?? home.appendingPathComponent(".cache").path)
        let agentPath = home.appendingPathComponent("Library/LaunchAgents/sh.agent.keel.plist")
        let agent = custom ? nil : (try? Data(contentsOf: agentPath)).flatMap { try? PropertyListSerialization.propertyList(from: $0, format: nil) as? [String: Any] }
        self.agent = agent?["Label"] as? String == "sh.agent.keel" ? agentPath : nil
        let args = agent?["ProgramArguments"] as? [String] ?? []
        let bind = args.firstIndex(of: "--bind").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "127.0.0.1:47960"
        let raw = env["KEEL_URL"] ?? note(state.appendingPathComponent("daemon.lock")) ?? (custom ? nil : note(runtime.appendingPathComponent("keel-bun/service.json"))) ?? "http://\(bind)"
        guard var c = URLComponents(string: raw), c.scheme == "http", ["localhost", "127.0.0.1", "[::1]"].contains(c.host ?? ""), c.user == nil, c.password == nil, c.query == nil, c.fragment == nil, ["", "/"].contains(c.path), (1...65535).contains(c.port ?? 80) else { throw failure("Keel Desktop needs a local HTTP daemon address.") }
        c.path = ""
        guard let origin = c.url else { throw failure("The Keel daemon address is invalid.") }
        base = origin
    }

    enum Health { case ready, offline, occupied }
    func health() async -> Health {
        var request = URLRequest(url: base.appendingPathComponent("api/health"), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 1.5)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        do {
            let (data, response) = try await Self.http.data(for: request)
            guard (response as? HTTPURLResponse)?.statusCode == 200, let info = try? JSONSerialization.jsonObject(with: data) as? [String: Any], info["ok"] as? Bool == true, let pid = info["pid"] as? Int, pid > 0 else { return .occupied }
            return .ready
        } catch { return .offline }
    }

    func start() throws {
        let child = Process()
        if let agent {
            let domain = "gui/\(getuid())", label = "gui/\(getuid())/sh.agent.keel"
            let check = Process()
            check.executableURL = URL(fileURLWithPath: "/bin/launchctl")
            check.arguments = ["print", label]
            check.standardOutput = FileHandle.nullDevice
            check.standardError = FileHandle.nullDevice
            try check.run()
            check.waitUntilExit()
            child.executableURL = check.executableURL
            child.arguments = check.terminationStatus == 0 ? ["kickstart", label] : ["bootstrap", domain, agent.path]
        } else {
            child.executableURL = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/keel")
            child.arguments = ["serve", "--bind", "\(base.host!):\(base.port ?? 80)", "--state-dir", state.path, "--workspace", workspace.path]
            child.currentDirectoryURL = workspace
            // Finder supplies a minimal PATH. Agent tools installed with Homebrew or in ~/.local/bin should work here too.
            var env = ProcessInfo.processInfo.environment
            let extra = [FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".local/bin").path, "/opt/homebrew/bin", "/usr/local/bin"]
            let path = (env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin").components(separatedBy: ":")
            env["PATH"] = (path + extra.filter { !path.contains($0) }).joined(separator: ":")
            child.environment = env
        }
        child.standardInput = FileHandle.nullDevice
        let logs = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/Keel")
        try FileManager.default.createDirectory(at: logs, withIntermediateDirectories: true)
        let file = logs.appendingPathComponent("desktop-launch.log")
        if !FileManager.default.fileExists(atPath: file.path) { FileManager.default.createFile(atPath: file.path, contents: nil, attributes: [.posixPermissions: 0o600]) }
        let log = try FileHandle(forWritingTo: file)
        defer { try? log.close() }
        try log.seekToEnd()
        child.standardOutput = log
        child.standardError = log
        try child.run()
    }
}

func failure(_ message: String) -> NSError { NSError(domain: "Keel", code: 1, userInfo: [NSLocalizedDescriptionKey: message]) }
