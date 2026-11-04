import Foundation

/// Everything the shell remembers, in UserDefaults. The ingest URL is the whole config: it names the node and
/// carries the per-person source token, so it doubles as auth for every POST. The node URL (where the web app is
/// loaded from) defaults to opportune.club, is derived from the ingest URL once there is one, and can be
/// overridden from the offline fallback screen. Same shape as the Android shell's Prefs.
enum Prefs {
    static let defaultNodeUrl = "https://opportune.club"

    private static let d = UserDefaults.standard
    private static let kUrl = "ingestUrl", kNode = "nodeUrl", kContacts = "shareContacts", kContactsSync = "contactsSyncedAt",
        kSeenNudges = "seenNudges", kNudgeBaseline = "nudgeBaselineDone", kAskedAlways = "askedAlways"

    static var ingestUrl: String? { d.string(forKey: kUrl).flatMap { $0.isEmpty ? nil : $0 } }
    static func setIngestUrl(_ url: String) {
        d.set(url.trimmingCharacters(in: .whitespaces), forKey: kUrl)
        d.set(false, forKey: kNudgeBaseline)
    }
    static var isConfigured: Bool { parseIngestUrl(ingestUrl) != nil }
    static var token: String? { parseIngestUrl(ingestUrl)?.token }

    /// Forget everything that ties this install to a person. The node override survives: it's config, not identity.
    static func clearSession() {
        for k in [kUrl, kContacts, kContactsSync, kSeenNudges, kNudgeBaseline] { d.removeObject(forKey: k) }
    }

    /// Explicit override (fallback screen) > base of the ingest URL > defaultNodeUrl. No trailing slash.
    static var nodeUrl: String {
        normalizeNodeUrl(d.string(forKey: kNode)) ?? parseIngestUrl(ingestUrl)?.baseUrl ?? defaultNodeUrl
    }
    static func setNodeUrl(_ url: String?) {
        if let n = normalizeNodeUrl(url) { d.set(n, forKey: kNode) } else { d.removeObject(forKey: kNode) }
    }

    /// "opportune.club", "https://opportune.club/", "http://192.168.1.10:3400" → scheme://host[:port]; junk → nil.
    static func normalizeNodeUrl(_ raw: String?) -> String? {
        guard var s = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
        if !s.contains("://") { s = "https://" + s }
        guard let u = URLComponents(string: s), let scheme = u.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = u.host, !host.isEmpty else { return nil }
        return "\(scheme)://\(host)" + (u.port.map { ":\($0)" } ?? "")
    }

    struct Node { let baseUrl: String, sourceId: String, token: String }

    /// http(s)://node[:port]/ingest/<sourceId>/<token> → Node; anything else → nil.
    static func parseIngestUrl(_ url: String?) -> Node? {
        guard let s = url?.trimmingCharacters(in: .whitespaces), let u = URLComponents(string: s),
              let scheme = u.scheme?.lowercased(), scheme == "http" || scheme == "https", let host = u.host, !host.isEmpty else { return nil }
        let segs = u.path.split(separator: "/").map(String.init)
        guard segs.count == 3, segs[0] == "ingest", !segs[2].isEmpty else { return nil }
        return Node(baseUrl: "\(scheme)://\(host)" + (u.port.map { ":\($0)" } ?? ""), sourceId: segs[1], token: segs[2])
    }

    static var shareContacts: Bool { get { d.bool(forKey: kContacts) } set { d.set(newValue, forKey: kContacts) } }
    static var contactsSyncedAt: Date? { get { d.object(forKey: kContactsSync) as? Date } set { d.set(newValue, forKey: kContactsSync) } }

    /// Whether we've already shown the "Always" location prompt (iOS only shows it once; after that it's Settings).
    static var askedAlways: Bool { get { d.bool(forKey: kAskedAlways) } set { d.set(newValue, forKey: kAskedAlways) } }

    // ---- nudges we've already turned into local notifications (newest last, capped) ----
    static var seenNudges: [String] { d.stringArray(forKey: kSeenNudges) ?? [] }
    static func markSeen(_ ids: [String]) {
        var all = seenNudges.filter { !ids.contains($0) } + ids
        if all.count > 200 { all.removeFirst(all.count - 200) }
        d.set(all, forKey: kSeenNudges)
    }
    /// The first poll after sign-in marks everything already on the node as seen, so we don't replay old nudges.
    static var nudgeBaselineDone: Bool { get { d.bool(forKey: kNudgeBaseline) } set { d.set(newValue, forKey: kNudgeBaseline) } }
}
