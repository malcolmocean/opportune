import UIKit
import UserNotifications

/// Nudges as local notifications, without push. A free Apple ID can't sign apps with the Push Notifications
/// entitlement (and the node only speaks FCM), so instead the shell polls GET /api/app/state whenever it's awake
/// anyway: after each location post, on background refresh, on resume. Unanswered, unexpired nudges it hasn't
/// shown yet become notifications with the nudge's action buttons; a button POSTs { nudgeResponse } natively,
/// same as on Android. Delivery lags by however long iOS keeps us asleep, which is why Telegram still gets the
/// nudge too (the node sends there because this device has no fcm identity).
final class NudgePoller: NSObject, UNUserNotificationCenterDelegate {
    static let shared = NudgePoller()

    private static let minPollGap: TimeInterval = 90
    private static let maxAge: TimeInterval = 6 * 3600
    private static let maxButtons = 4
    private static let openCategory = "nudge-open"

    private var lastPoll: Date?
    private var polling = false
    private let center = UNUserNotificationCenter.current()

    /// The view controller sets these: a notification body was tapped / a nudge arrived or was answered.
    var onOpenNudges: (() -> Void)?
    var onNudge: (([String: Any]) -> Void)?
    var onAnswered: (() -> Void)?

    func install() { center.delegate = self }

    /// Cached so getPermissions() can stay synchronous for the web app. Refreshed on launch/resume/answer.
    private(set) var notificationsAllowed = false
    private(set) var notificationsDetermined = false
    func refreshSettings(_ done: (() -> Void)? = nil) {
        center.getNotificationSettings { s in
            DispatchQueue.main.async {
                self.notificationsDetermined = s.authorizationStatus != .notDetermined
                self.notificationsAllowed = s.authorizationStatus == .authorized || s.authorizationStatus == .provisional
                done?()
            }
        }
    }

    func requestAuthorization(_ done: @escaping (Bool) -> Void) {
        center.requestAuthorization(options: [.alert, .sound, .badge]) { ok, _ in
            self.refreshSettings { done(ok) }
        }
    }

    // ---- poll ----
    func poll(force: Bool = false, completion: (() -> Void)? = nil) {
        guard Prefs.isConfigured, !polling else { completion?(); return }
        if !force, let last = lastPoll, Date().timeIntervalSince(last) < Self.minPollGap { completion?(); return }
        polling = true; lastPoll = Date()
        Api.state { obj, code in
            DispatchQueue.main.async {
                self.polling = false
                if code == 401 { Session.signOut(reason: "state answered 401"); completion?(); return }
                guard let nudges = obj?["nudges"] as? [[String: Any]] else { completion?(); return }
                self.consider(nudges)
                completion?()
            }
        }
    }

    private func consider(_ nudges: [[String: Any]]) {
        let ids = nudges.compactMap { $0["id"] as? String }
        if !Prefs.nudgeBaselineDone {   // first poll after sign-in: don't replay history
            Prefs.markSeen(ids); Prefs.nudgeBaselineDone = true; return
        }
        let seen = Set(Prefs.seenNudges)
        let fresh = nudges.filter { n in
            guard let id = n["id"] as? String, !seen.contains(id) else { return false }
            if n["response"] is String { return false }
            if let exp = (n["expires_at"] as? String).flatMap(parseIso), exp < Date() { return false }
            if let at = (n["created_at"] as? String).flatMap(parseIso), Date().timeIntervalSince(at) > Self.maxAge { return false }
            return true
        }
        Prefs.markSeen(ids)   // answered/expired ones too, so they never show later
        for n in fresh.reversed() { show(n) }
    }

    private func actions(of n: [String: Any]) -> [(key: String, label: String)] {
        let raw: [[String: Any]]
        if let a = n["actions"] as? [[String: Any]] { raw = a }
        else if let s = n["actions"] as? String, let d = s.data(using: .utf8), let a = (try? JSONSerialization.jsonObject(with: d)) as? [[String: Any]] { raw = a }
        else { raw = [] }
        var out = raw.compactMap { a -> (key: String, label: String)? in
            guard let k = a["key"] as? String, !k.isEmpty else { return nil }
            return (k, (a["label"] as? String) ?? k)
        }
        // The node appends the "bad" action when it sends; nudges.recent() returns the stored ones without it.
        if !out.contains(where: { $0.key == "bad" }) { out.append(("bad", "Shouldn't have bugged me")) }
        return Array(out.prefix(Self.maxButtons))
    }

    /// One notification category per nudge, since the buttons differ. Categories are replaced wholesale, so we
    /// keep the recent ones registered alongside the new one.
    private var categories: [String: UNNotificationCategory] = [:]

    private func show(_ n: [String: Any]) {
        guard let id = n["id"] as? String, let text = n["text"] as? String else { return }
        let acts = actions(of: n)
        let catId = "nudge-" + id
        let buttons = acts.map { a in
            UNNotificationAction(identifier: a.key, title: a.label, options: a.key == "bad" ? [.destructive] : [])
        }
        categories[catId] = UNNotificationCategory(identifier: catId, actions: buttons, intentIdentifiers: [], options: [])
        if categories.count > 20 { categories.removeValue(forKey: categories.keys.first(where: { $0 != catId })!) }
        center.setNotificationCategories(Set(categories.values))

        let content = UNMutableNotificationContent()
        content.title = "opportune"
        content.body = text
        content.sound = .default
        content.categoryIdentifier = catId
        content.threadIdentifier = "nudges"
        content.userInfo = ["nudgeId": id, "text": text, "actions": acts.map { ["key": $0.key, "label": $0.label] }]
        center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
        if UIApplication.shared.applicationState == .active { onNudge?(["nudgeId": id, "text": text, "actions": acts.map { ["key": $0.key, "label": $0.label] }]) }
    }

    // ---- UNUserNotificationCenterDelegate ----
    func userNotificationCenter(_ c: UNUserNotificationCenter, willPresent n: UNNotification,
                                withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
        if #available(iOS 14.0, *) { done([.banner, .list, .sound]) } else { done([.alert, .sound]) }
    }

    func userNotificationCenter(_ c: UNUserNotificationCenter, didReceive r: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
        let info = r.notification.request.content.userInfo
        guard let nudgeId = info["nudgeId"] as? String else { done(); return }
        switch r.actionIdentifier {
        case UNNotificationDefaultActionIdentifier:
            onOpenNudges?(); done()
        case UNNotificationDismissActionIdentifier:
            done()
        default:
            let key = r.actionIdentifier
            Api.post(["nudgeResponse": ["nudgeId": nudgeId, "key": key]]) { code in
                NSLog("[nudges] answered \(nudgeId) with \(key): \(code)")
                DispatchQueue.main.async { self.onAnswered?(); done() }
            }
        }
    }

    func clearAll() {
        center.removeAllDeliveredNotifications()
        center.removeAllPendingNotificationRequests()
        categories.removeAll()
        center.setNotificationCategories([])
    }
}

private let isoParsers: [ISO8601DateFormatter] = {
    let a = ISO8601DateFormatter(); a.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let b = ISO8601DateFormatter(); b.formatOptions = [.withInternetDateTime]
    return [a, b]
}()
func parseIso(_ s: String) -> Date? { isoParsers.lazy.compactMap { $0.date(from: s) }.first }
