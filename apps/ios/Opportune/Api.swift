import UIKit

/// The few HTTP calls the shell makes itself. Every POST goes to the ingest URL (the one credential);
/// the nudge poll reads /api/app/state with the same token.
enum Api {
    static let session: URLSession = {
        let c = URLSessionConfiguration.default
        c.timeoutIntervalForRequest = 30
        c.waitsForConnectivity = false
        return URLSession(configuration: c)
    }()

    /// POST JSON to the ingest URL. Completion gets the HTTP status (0 = network error / not configured).
    static func post(_ body: Any, completion: ((Int) -> Void)? = nil) {
        guard let url = Prefs.ingestUrl.flatMap(URL.init(string:)), Prefs.isConfigured,
              let data = try? JSONSerialization.data(withJSONObject: body) else { completion?(0); return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "content-type")
        req.httpBody = data
        // Finish the request even if iOS suspends us right after (location wakes give us only a few seconds).
        // (begin/endBackgroundTask are safe from any thread.)
        let lock = NSLock()
        var task = UIBackgroundTaskIdentifier.invalid
        let end = {
            lock.lock(); let t = task; task = .invalid; lock.unlock()
            if t != .invalid { UIApplication.shared.endBackgroundTask(t) }
        }
        let t = UIApplication.shared.beginBackgroundTask(withName: "post", expirationHandler: end)
        lock.lock(); task = t; lock.unlock()
        session.dataTask(with: req) { _, resp, err in
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            if let err = err { NSLog("[api] post failed: \(err.localizedDescription)") }
            completion?(code)
            end()
        }.resume()
    }

    static func postSync(_ body: Any, timeout: TimeInterval = 30) -> Int {
        let sem = DispatchSemaphore(value: 0)
        var out = 0
        post(body) { out = $0; sem.signal() }
        _ = sem.wait(timeout: .now() + timeout + 5)
        return out
    }

    /// GET /api/app/state?token= → parsed JSON object, or nil.
    static func state(completion: @escaping ([String: Any]?, Int) -> Void) {
        guard let token = Prefs.token, var c = URLComponents(string: Prefs.nodeUrl + "/api/app/state") else { completion(nil, 0); return }
        c.queryItems = [URLQueryItem(name: "token", value: token)]
        guard let url = c.url else { completion(nil, 0); return }
        session.dataTask(with: url) { data, resp, _ in
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            let obj = data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]
            completion(code == 200 ? obj : nil, code)
        }.resume()
    }
}
