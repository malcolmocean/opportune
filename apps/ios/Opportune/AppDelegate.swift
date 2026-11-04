import BackgroundTasks
import UIKit

/// No scenes: one window, one WebViewController. iOS may launch us in the background (significant location
/// change, visit, background refresh, notification button) with no UI shown; the trackers start either way.
@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    static let refreshTask = "club.opportune.app.refresh"
    var window: UIWindow?

    func application(_ app: UIApplication, didFinishLaunchingWithOptions opts: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        NudgePoller.shared.install()
        BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.refreshTask, using: .main) { task in
            self.handleRefresh(task as! BGAppRefreshTask)
        }
        // Creating the tracker re-arms location delivery when we were relaunched for a location event.
        LocationTracker.shared.start()

        let w = UIWindow(frame: UIScreen.main.bounds)
        w.rootViewController = WebViewController()
        w.backgroundColor = WebViewController.background
        w.makeKeyAndVisible()
        window = w
        return true
    }

    func applicationDidEnterBackground(_ app: UIApplication) { scheduleRefresh() }

    /// Opportunistic: iOS decides when (often every hour or few while the phone is in use). Polls nudges and
    /// sends a heartbeat point.
    func scheduleRefresh() {
        guard Prefs.isConfigured else { return }
        let r = BGAppRefreshTaskRequest(identifier: Self.refreshTask)
        r.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        do { try BGTaskScheduler.shared.submit(r) } catch { NSLog("[refresh] submit failed: \(error.localizedDescription)") }
    }

    private func handleRefresh(_ task: BGAppRefreshTask) {
        scheduleRefresh()
        var finished = false
        let finish = { (ok: Bool) in DispatchQueue.main.async { if !finished { finished = true; task.setTaskCompleted(success: ok) } } }
        task.expirationHandler = { finish(false) }
        LocationTracker.shared.start()
        LocationTracker.shared.flush()
        ContactsSync.maybeSync()
        NudgePoller.shared.poll(force: true) { finish(true) }
    }
}
