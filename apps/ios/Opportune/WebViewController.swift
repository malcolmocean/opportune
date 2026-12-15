import Contacts
import CoreLocation
import UIKit
import WebKit

/// The shell. A full-screen WKWebView loads `<node>/app?token=<token>[#nudges]` and exposes
/// `window.opportuneNative` (see docs/APP-BRIDGE.md). Everything a person sees is the web app; this class only
/// does what a browser can't: permissions, background location, nudge notifications, contacts, deep links.
/// If the node can't be reached a small native screen offers Retry and a node URL field.
///
/// The Android bridge is synchronous (addJavascriptInterface). WKWebView's isn't, so the getters read a state
/// object injected at document start, which the shell patches whenever it changes; the actions postMessage here.
final class WebViewController: UIViewController, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    static let background = UIColor(red: 0xef / 255.0, green: 0xe2 / 255.0, blue: 0xc8 / 255.0, alpha: 1)   // cut paper ground
    private static let nudgesHash = "#nudges"

    private var webView: WKWebView!
    private let fallback = UIView()
    private let fallbackMessage = UILabel()
    private let nodeInput = UITextField()

    private var pageReady = false
    private var pendingNudgesHash = false
    /// getCurrentLocation() was asked for before we had location permission; deliver after the chain.
    private var pendingFix = false

    private enum Step { case whenInUse, always }
    /// Where the location permission chain is waiting: whenInUse → always → motion → done.
    private var step: Step?
    private var resignedDuringPrompt = false

    override var preferredStatusBarStyle: UIStatusBarStyle { .darkContent }

    // ---- lifecycle ----
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Self.background
        setupWebView()
        setupFallback()

        let tracker = LocationTracker.shared
        tracker.onAuthChange = { [weak self] in self?.authChanged() }
        let poller = NudgePoller.shared
        poller.onOpenNudges = { [weak self] in self?.showNudges() }
        poller.onNudge = { [weak self] n in self?.callWeb("onNativeNudge", n) }
        poller.onAnswered = { [weak self] in self?.callWeb("onNativeResume", nil) }

        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(didBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)
        nc.addObserver(self, selector: #selector(willResignActive), name: UIApplication.willResignActiveNotification, object: nil)

        poller.refreshSettings { [weak self] in self?.loadApp(openNudges: false) }
    }

    @objc private func willResignActive() { if step != nil { resignedDuringPrompt = true } }

    @objc private func didBecomeActive() {
        // Back from the "Always" prompt (or from Settings) without an authorization change: move the chain on.
        if step == .always && resignedDuringPrompt { step = nil; askMotion() }
        NudgePoller.shared.refreshSettings { [weak self] in
            guard let self = self else { return }
            LocationTracker.shared.start()
            ContactsSync.maybeSync()
            NudgePoller.shared.poll()
            if self.pageReady { self.emitPermissions(); self.callWeb("onNativeResume", nil) }
        }
    }

    // ---- WebView ----
    private func setupWebView() {
        let ucc = WKUserContentController()
        ucc.add(WeakHandler(self), name: "opportune")
        let config = WKWebViewConfiguration()
        config.userContentController = ucc
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0"
        config.applicationNameForUserAgent = "Mobile/15E148 opportune-ios/\(version)"   // default app name + our suffix

        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.isOpaque = false
        webView.backgroundColor = Self.background
        webView.scrollView.backgroundColor = Self.background
        webView.allowsBackForwardNavigationGestures = true
        #if DEBUG
        if #available(iOS 16.4, *) { webView.isInspectable = true }   // Safari → Develop → <phone>
        #endif

        // Pinned to the safe area so the page never has to know about notches (like the Android shell's insets).
        webView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webView)
        let g = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: g.topAnchor), webView.bottomAnchor.constraint(equalTo: g.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor), webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
    }

    private func appUrl(openNudges: Bool) -> URL? {
        var s = Prefs.nodeUrl + "/app"
        if let t = Prefs.token, let enc = t.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) { s += "?token=" + enc }
        if openNudges { s += Self.nudgesHash }
        return URL(string: s)
    }

    private func loadApp(openNudges: Bool) {
        hideFallback()
        pageReady = false
        installBridge()
        if let u = appUrl(openNudges: openNudges) { webView.load(URLRequest(url: u)) }
    }

    /// The bridge script carries a snapshot of the state, so it's rebuilt before each load.
    private func installBridge() {
        let ucc = webView.configuration.userContentController
        ucc.removeAllUserScripts()
        let js = Self.bridgeJs.replacingOccurrences(of: "__STATE__", with: json(bridgeState()))
        ucc.addUserScript(WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    private func bridgeState() -> [String: Any] {
        ["nodeUrl": Prefs.nodeUrl, "ingestUrl": Prefs.ingestUrl ?? "", "permissions": permissions(), "deviceInfo": deviceInfo()]
    }

    private static let bridgeJs = """
    (function () {
      if (window.opportuneNative) return
      var s = __STATE__
      var send = function (method, arg) {
        try { window.webkit.messageHandlers.opportune.postMessage({ method: method, arg: arg == null ? null : String(arg) }) } catch (e) {}
      }
      var act = function (name) { return function (arg) { send(name, arg) } }
      window.opportuneNative = {
        platform: 'ios',
        getNodeUrl: function () { return s.nodeUrl },
        getIngestUrl: function () { return s.ingestUrl || '' },
        setIngestUrl: function (u) {
          if (typeof u === 'string' && /^https?:\\/\\/[^\\/]+\\/ingest\\/[^\\/]+\\/[^\\/?#]+$/.test(u.trim())) s.ingestUrl = u.trim()
          send('setIngestUrl', u)
        },
        signOut: function () { s.ingestUrl = ''; s.permissions.contacts = false; send('signOut') },
        getPermissions: function () { return JSON.stringify(s.permissions) },
        requestLocation: act('requestLocation'),
        requestNotifications: act('requestNotifications'),
        requestContacts: act('requestContacts'),
        stopContacts: function () { s.permissions.contacts = false; send('stopContacts') },
        getCurrentLocation: act('getCurrentLocation'),
        openExternal: act('openExternal'),
        getDeviceInfo: function () { return JSON.stringify(s.deviceInfo) },
        _update: function (patch) { for (var k in patch) s[k] = patch[k] }
      }
    })();
    """

    /// window.<fn>(<arg>) on the page, if the page defines it.
    private func callWeb(_ fn: String, _ arg: Any?) {
        let a = arg.map(json) ?? ""
        let js = "if (typeof window.\(fn) === 'function') window.\(fn)(\(a));"
        DispatchQueue.main.async { if self.pageReady { self.webView.evaluateJavaScript(js, completionHandler: nil) } }
    }

    private func pushState() {
        let js = "window.opportuneNative && window.opportuneNative._update && window.opportuneNative._update(\(json(bridgeState())));"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    // ---- WKScriptMessageHandler: the bridge's actions ----
    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, isNodeOrigin(message.frameInfo.request.url ?? webView.url),
              let body = message.body as? [String: Any], let method = body["method"] as? String else { return }
        let arg = body["arg"] as? String
        switch method {
        case "setIngestUrl":
            guard let u = arg, Prefs.parseIngestUrl(u) != nil else { NSLog("[bridge] setIngestUrl: not an ingest URL"); return }
            Prefs.setIngestUrl(u)
            LocationTracker.shared.start()
            ContactsSync.maybeSync()
            NudgePoller.shared.poll(force: true)   // the baseline poll: marks existing nudges as seen
            pushState()
        case "signOut":
            Session.signOut(reason: "web app signed out")
            emitPermissions()
        case "requestLocation": requestLocationChain()
        case "requestNotifications": requestNotifications()
        case "requestContacts": requestContacts()
        case "stopContacts": Prefs.shareContacts = false; emitPermissions()
        case "getCurrentLocation": fetchLocation()
        case "openExternal": if let s = arg, let u = URL(string: s) { openExternal(u) }
        default: NSLog("[bridge] unknown method \(method)")
        }
    }

    // ---- navigation ----
    private func isNodeOrigin(_ u: URL?) -> Bool {
        guard let u = u, let node = URL(string: Prefs.nodeUrl), let scheme = u.scheme?.lowercased(), scheme == "http" || scheme == "https",
              scheme == node.scheme?.lowercased(), u.host?.lowercased() == node.host?.lowercased() else { return false }
        let port = { (x: URL) in x.port ?? (x.scheme?.lowercased() == "https" ? 443 : 80) }
        return port(u) == port(node)
    }

    func webView(_ wv: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        let scheme = url.scheme?.lowercased() ?? ""
        if isNodeOrigin(url) || ["about", "blob", "data"].contains(scheme) { decisionHandler(.allow); return }
        // An off-origin subframe (a map tile iframe, say) loads in place; top-level links leave the app.
        if let f = action.targetFrame, !f.isMainFrame, scheme == "http" || scheme == "https" { decisionHandler(.allow); return }
        openExternal(url)
        decisionHandler(.cancel)
    }

    func webView(_ wv: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if response.isForMainFrame, let http = response.response as? HTTPURLResponse, http.statusCode >= 500 {
            decisionHandler(.cancel)
            showFallback("\(Prefs.nodeUrl) answered with an error (\(http.statusCode)). Try again in a moment.")
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ wv: WKWebView, didStartProvisionalNavigation nav: WKNavigation!) { pageReady = false }

    func webView(_ wv: WKWebView, didFinish nav: WKNavigation!) {
        pageReady = true
        hideFallback()
        if pendingNudgesHash { pendingNudgesHash = false; showNudges() }
        emitPermissions()
    }

    func webView(_ wv: WKWebView, didFailProvisionalNavigation nav: WKNavigation!, withError error: Error) { loadFailed(error) }
    func webView(_ wv: WKWebView, didFail nav: WKNavigation!, withError error: Error) { loadFailed(error) }

    private func loadFailed(_ error: Error) {
        let e = error as NSError
        if e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled { return }
        if e.domain == "WebKitErrorDomain" && e.code == 102 { return }   // frame load interrupted (we cancelled it)
        NSLog("[web] load failed: \(e.code) \(e.localizedDescription)")
        pageReady = false
        showFallback("Couldn't reach \(Prefs.nodeUrl).\n\(e.localizedDescription)")
    }

    /// Old phones run out of memory and iOS kills the web content process, leaving a blank view. Reload.
    func webViewWebContentProcessDidTerminate(_ wv: WKWebView) { loadApp(openNudges: false) }

    /// target=_blank / window.open: open outside the app.
    func webView(_ wv: WKWebView, createWebViewWith c: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let u = action.request.url { openExternal(u) }
        return nil
    }

    // alert()/confirm() from the page, as native alerts (WKWebView drops them otherwise).
    func webView(_ wv: WKWebView, runJavaScriptAlertPanelWithMessage m: String, initiatedByFrame f: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = UIAlertController(title: nil, message: m, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        present(a, animated: true)
    }
    func webView(_ wv: WKWebView, runJavaScriptConfirmPanelWithMessage m: String, initiatedByFrame f: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = UIAlertController(title: nil, message: m, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        present(a, animated: true)
    }

    /// Notification body tapped: switch the already-loaded web app to #nudges (or reload there).
    private func showNudges() {
        if !fallback.isHidden { loadApp(openNudges: true); return }
        if !pageReady { pendingNudgesHash = true; return }
        guard isNodeOrigin(webView.url) else { loadApp(openNudges: true); return }
        let h = Self.nudgesHash
        webView.evaluateJavaScript("if (location.hash !== '\(h)') location.hash = '\(h)'; else window.dispatchEvent(new HashChangeEvent('hashchange'));", completionHandler: nil)
    }

    // ---- fallback screen ----
    private func setupFallback() {
        fallback.backgroundColor = Self.background
        fallback.isHidden = true
        fallback.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(fallback)

        fallbackMessage.textColor = .white
        fallbackMessage.numberOfLines = 0
        fallbackMessage.font = .systemFont(ofSize: 16)
        let label = UILabel()
        label.text = "Change node"
        label.textColor = UIColor(red: 0x1f / 255.0, green: 0x3a / 255.0, blue: 0x5c / 255.0, alpha: 0.75)
        label.font = .systemFont(ofSize: 13)
        nodeInput.placeholder = Prefs.defaultNodeUrl
        nodeInput.keyboardType = .URL
        nodeInput.autocapitalizationType = .none
        nodeInput.autocorrectionType = .no
        nodeInput.borderStyle = .roundedRect
        nodeInput.returnKeyType = .go
        nodeInput.addTarget(self, action: #selector(retry), for: .editingDidEndOnExit)
        let button = UIButton(type: .system)
        button.setTitle("Retry", for: .normal)
        button.titleLabel?.font = .boldSystemFont(ofSize: 17)
        button.backgroundColor = UIColor(red: 0x1f / 255.0, green: 0x3a / 255.0, blue: 0x5c / 255.0, alpha: 1)   // cut paper ink
        button.setTitleColor(Self.background, for: .normal)
        button.layer.cornerRadius = 12
        button.heightAnchor.constraint(equalToConstant: 48).isActive = true
        button.addTarget(self, action: #selector(retry), for: .touchUpInside)

        let stack = UIStackView(arrangedSubviews: [fallbackMessage, label, nodeInput, button])
        stack.axis = .vertical
        stack.spacing = 12
        stack.setCustomSpacing(28, after: fallbackMessage)
        stack.translatesAutoresizingMaskIntoConstraints = false
        fallback.addSubview(stack)
        let g = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            fallback.topAnchor.constraint(equalTo: view.topAnchor), fallback.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            fallback.leadingAnchor.constraint(equalTo: view.leadingAnchor), fallback.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            stack.leadingAnchor.constraint(equalTo: g.leadingAnchor, constant: 24), stack.trailingAnchor.constraint(equalTo: g.trailingAnchor, constant: -24),
            stack.centerYAnchor.constraint(equalTo: g.centerYAnchor, constant: -40),
        ])
    }

    @objc private func retry() {
        let typed = nodeInput.text ?? ""
        let normalized = Prefs.normalizeNodeUrl(typed)
        if !typed.trimmingCharacters(in: .whitespaces).isEmpty && normalized == nil {
            fallbackMessage.text = "That doesn't look like a URL. Try something like https://opportune.club"
            return
        }
        if let n = normalized, n != Prefs.nodeUrl { Prefs.setNodeUrl(n) }
        view.endEditing(true)
        loadApp(openNudges: false)
    }

    private func showFallback(_ message: String) {
        fallbackMessage.text = message
        if (nodeInput.text ?? "").isEmpty { nodeInput.text = Prefs.nodeUrl }
        fallback.isHidden = false
        webView.isHidden = true
    }

    private func hideFallback() {
        fallback.isHidden = true
        webView.isHidden = false
    }

    // ---- permissions ----
    private func permissions() -> [String: Any] {
        let t = LocationTracker.shared
        return [
            "notifications": NudgePoller.shared.notificationsAllowed,
            "location": t.hasLocation,
            "backgroundLocation": t.hasAlways,
            "activity": t.hasMotion,
            "contacts": ContactsSync.hasPermission && Prefs.shareContacts,
        ]
    }

    private func emitPermissions() {
        guard pageReady else { return }
        pushState()
        callWeb("onNativePermissions", permissions())
    }

    private func requestLocationChain() {
        let t = LocationTracker.shared
        switch t.status {
        case .notDetermined: step = .whenInUse; t.requestWhenInUse()
        case .authorizedWhenInUse: askAlways()
        case .authorizedAlways: askMotion()
        default: locationDenied()
        }
    }

    private func authChanged() {
        let t = LocationTracker.shared
        switch step {
        case .whenInUse where t.status != .notDetermined:
            step = nil
            t.hasLocation ? askAlways() : locationDenied()
        case .always:
            step = nil
            askMotion()
        default:
            emitPermissions()
        }
    }

    /// iOS shows the "Always" prompt once. After that, the only way is Settings → opportune → Location → Always.
    private func askAlways() {
        if !Prefs.askedAlways {
            step = .always
            resignedDuringPrompt = false
            LocationTracker.shared.requestAlways()
            // If no prompt appeared at all (we never resigned active), don't hang the chain.
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
                guard let self = self, self.step == .always, !self.resignedDuringPrompt else { return }
                self.step = nil; self.askMotion()
            }
            return
        }
        let a = UIAlertController(title: "Location in the background",
                                  message: "To notice when you're near your people while the app is closed, set Location to \"Always\" in Settings.",
                                  preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "Skip", style: .cancel) { [weak self] _ in self?.askMotion() })
        a.addAction(UIAlertAction(title: "Settings", style: .default) { [weak self] _ in self?.openSettings(); self?.askMotion() })
        present(a, animated: true)
    }

    private func askMotion() { LocationTracker.shared.requestMotion { [weak self] in self?.finishLocationSetup() } }

    private func finishLocationSetup() {
        LocationTracker.shared.start()
        emitPermissions()
        if pendingFix { pendingFix = false; fetchLocation() }
    }

    private func locationDenied() {
        step = nil
        if pendingFix { pendingFix = false; callWeb("onNativeLocation", ["error": "location not allowed"]) }
        emitPermissions()
        let a = UIAlertController(title: "Location", message: "opportune only works if it knows roughly where you are. Allow location in Settings.", preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "Later", style: .cancel))
        a.addAction(UIAlertAction(title: "Settings", style: .default) { [weak self] _ in self?.openSettings() })
        present(a, animated: true)
    }

    private func requestNotifications() {
        let p = NudgePoller.shared
        if !p.notificationsDetermined { p.requestAuthorization { [weak self] _ in self?.emitPermissions() }; return }
        if !p.notificationsAllowed { openSettings(notifications: true) }
        emitPermissions()
    }

    private func requestContacts() {
        switch CNContactStore.authorizationStatus(for: .contacts) {
        case .notDetermined:
            CNContactStore().requestAccess(for: .contacts) { [weak self] _, _ in
                DispatchQueue.main.async {
                    if ContactsSync.hasPermission { Prefs.shareContacts = true; ContactsSync.sync { _ in self?.emitPermissions() } }
                    self?.emitPermissions()
                }
            }
        case .denied, .restricted:
            let a = UIAlertController(title: "Contacts", message: "Contacts are off for opportune. Turn them on in Settings.", preferredStyle: .alert)
            a.addAction(UIAlertAction(title: "Later", style: .cancel))
            a.addAction(UIAlertAction(title: "Settings", style: .default) { [weak self] _ in self?.openSettings() })
            present(a, animated: true)
        default:
            Prefs.shareContacts = true
            ContactsSync.sync { [weak self] _ in self?.emitPermissions() }
            emitPermissions()
        }
    }

    // ---- one location fix ----
    private func fetchLocation() {
        guard LocationTracker.shared.hasLocation else { pendingFix = true; requestLocationChain(); return }
        LocationTracker.shared.currentFix { [weak self] l, err in
            guard let l = l else { self?.callWeb("onNativeLocation", ["error": err ?? "unavailable"]); return }
            self?.callWeb("onNativeLocation", ["lat": l.coordinate.latitude, "lng": l.coordinate.longitude,
                                               "acc": l.horizontalAccuracy >= 0 ? l.horizontalAccuracy as Any : NSNull(), "at": iso(l.timestamp)])
        }
    }

    // ---- misc ----
    private func openExternal(_ u: URL) { UIApplication.shared.open(u, options: [:], completionHandler: nil) }

    private func openSettings(notifications: Bool = false) {
        var s = UIApplication.openSettingsURLString
        if notifications, #available(iOS 16.0, *) { s = UIApplication.openNotificationSettingsURLString }
        if let u = URL(string: s) { UIApplication.shared.open(u) }
    }

    private func deviceInfo() -> [String: Any] {
        var sys = utsname(); uname(&sys)
        let machine = withUnsafePointer(to: &sys.machine) { $0.withMemoryRebound(to: CChar.self, capacity: 1) { String(cString: $0) } }
        let info = Bundle.main.infoDictionary
        return ["platform": "ios", "model": machine, "manufacturer": "Apple", "iosVersion": UIDevice.current.systemVersion,
                "appVersion": info?["CFBundleShortVersionString"] as? String ?? "", "versionCode": Int(info?["CFBundleVersion"] as? String ?? "") ?? 0]
    }
}

/// WKUserContentController retains its handlers; this keeps it from retaining the view controller.
private final class WeakHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ t: WKScriptMessageHandler) { target = t }
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) { target?.userContentController(c, didReceive: m) }
}

private func json(_ v: Any) -> String {
    guard JSONSerialization.isValidJSONObject(v), let d = try? JSONSerialization.data(withJSONObject: v), let s = String(data: d, encoding: .utf8) else { return "null" }
    return s
}
