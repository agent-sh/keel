import Foundation

enum Navigation {
    static func validID(_ s: Substring) -> Bool {
        !s.isEmpty && s.utf8.count <= 80 && s.utf8.allSatisfy {
            (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95
        }
    }

    static func page(_ path: String) -> Bool {
        guard path.hasPrefix("/"), path.utf8.count <= 300 else { return false }
        let halves = path.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let parts = halves[0].dropFirst().split(separator: "/", omittingEmptySubsequences: false)
        switch parts.first {
        case "": guard parts.count == 1 else { return false }
        case "s", "p": guard parts.count == 2 && validID(parts[1]) else { return false }
        case "settings", "customize": guard parts.count == 1 || (parts.count == 2 && validID(parts[1])) else { return false }
        default: return false
        }
        guard halves.count > 1 else { return true }
        return halves[1].split(separator: "&", omittingEmptySubsequences: false).allSatisfy { pair in
            let kv = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard kv.count == 2 else { return false }
            switch kv[0] {
            case "inbox": return kv[1] == "1"
            case "e", "approval": return validID(kv[1])
            case "panel": return parts.first == "s" && validID(kv[1])
            default: return false
            }
        }
    }

    static func deepLink(_ url: URL) -> String? {
        guard url.scheme == "keel", !url.absoluteString.contains("?"), !url.absoluteString.contains("#") else { return nil }
        let parts = url.absoluteString.dropFirst(5).trimmingCharacters(in: CharacterSet(charactersIn: "/")).split(separator: "/", omittingEmptySubsequences: false)
        let path: String
        switch parts.first {
        case "new", "open", nil: guard parts.count <= 1 else { return nil }; path = "/"
        case "inbox": guard parts.count == 1 else { return nil }; path = "/?inbox=1"
        case "session", "s", "project", "p":
            guard parts.count == 2 && validID(parts[1]) else { return nil }
            path = "/\(["session", "s"].contains(parts[0]) ? "s" : "p")/\(parts[1])"
        case "settings", "customize": path = "/" + parts.joined(separator: "/")
        default: return nil
        }
        return page(path) ? path : nil
    }

    static func sameOrigin(_ url: URL, _ base: URL) -> Bool {
        url.scheme == base.scheme && url.host == base.host && (url.port ?? 80) == (base.port ?? 80) && url.user == nil && url.password == nil
    }

    static func place(_ url: URL, at base: URL) -> String? {
        guard sameOrigin(url, base), let c = URLComponents(url: url, resolvingAgainstBaseURL: true) else { return nil }
        let path = (c.percentEncodedPath.isEmpty ? "/" : c.percentEncodedPath) + (c.percentEncodedQuery.map { "?" + $0 } ?? "")
        return page(path) ? path : nil
    }
}
