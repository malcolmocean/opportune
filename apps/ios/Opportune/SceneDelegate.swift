import UIKit
import UserNotifications

/// One scene, one window, one WebViewController. Apps built with the iOS 27 SDK do not launch without the scene
/// life cycle. iOS connects the scene only when there is UI to show; a background launch (location event,
/// background refresh, notification button) runs AppDelegate alone.
final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let ws = scene as? UIWindowScene else { return }
        let vc = WebViewController()
        let w = UIWindow(windowScene: ws)
        w.rootViewController = vc
        w.backgroundColor = WebViewController.background
        w.makeKeyAndVisible()
        window = w

        // Cold start from a tap on a nudge: the notification delegate may fire before the view has set its
        // handlers, so open the nudges from here too (doing it twice is harmless).
        vc.loadViewIfNeeded()
        if let r = options.notificationResponse, r.actionIdentifier == UNNotificationDefaultActionIdentifier,
           r.notification.request.content.userInfo["nudgeId"] != nil {
            NudgePoller.shared.onOpenNudges?()
        }
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        (UIApplication.shared.delegate as? AppDelegate)?.scheduleRefresh()
    }
}
