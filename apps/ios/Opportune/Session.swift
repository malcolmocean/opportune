import Foundation

/// The one way out. The web app calls opportuneNative.signOut() and the shell calls this itself when the node
/// answers 401/404 (token revoked, source removed). Afterwards nothing identifies the person and nothing runs.
/// The web app clears its own localStorage; the shell doesn't touch WebView storage.
enum Session {
    static func signOut(reason: String) {
        NSLog("[session] signing out: \(reason)")
        Prefs.clearSession()            // storage first, so an in-flight flush finds no URL and drops its batch
        LocationTracker.shared.stop()
        NudgePoller.shared.clearAll()   // their buttons would POST to nothing
    }
}
