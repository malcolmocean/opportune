import CoreLocation
import CoreMotion
import UIKit

/// Background location, the iOS way. With "Always" permission we run three things at once:
///  - standard updates (100 m filter, ~100 m accuracy) while iOS lets the app run, pausing when we sit still;
///  - significant-change monitoring (~500 m, cell-based), which wakes or even relaunches the app after it's killed;
///  - visit monitoring, which reports arrivals/departures cheaply.
/// Points are batched as [{lat,lng,acc,speed,at,battery,motion}] to the ingest URL, same as the Android shell.
/// Unlike Android there is no reliable 15-minute heartbeat once iOS suspends us; the timer below only runs while
/// the app is alive (foreground, or background with location updates running).
final class LocationTracker: NSObject, CLLocationManagerDelegate {
    static let shared = LocationTracker()

    private static let minDistance: CLLocationDistance = 100
    private static let minInterval: TimeInterval = 120
    private static let heartbeat: TimeInterval = 15 * 60
    private static let maxQueue = 500

    /// Background updates: owns significant-change, visits and standard updates.
    private let manager = CLLocationManager()
    /// One-shot fixes for getCurrentLocation(), so they never fight the background manager's settings.
    private let fixManager = CLLocationManager()
    private let motion = CMMotionActivityManager()
    private let io = DispatchQueue(label: "opportune.location")

    private var queue: [[String: Any]] = []
    private var flushing = false
    private var lastSent: CLLocation?
    private var lastSentAt: Date?
    private var heartbeatTimer: Timer?
    private var running = false
    private var paused = false
    private var motionState: String?
    private var motionAt: Date?
    private var fixCallbacks: [(CLLocation?, String?) -> Void] = []

    /// Called on every authorization change (the view controller drives the permission chain with it).
    var onAuthChange: (() -> Void)?

    private override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
        manager.distanceFilter = Self.minDistance
        manager.activityType = .other
        manager.pausesLocationUpdatesAutomatically = true
        fixManager.delegate = self
        fixManager.desiredAccuracy = kCLLocationAccuracyBest
        UIDevice.current.isBatteryMonitoringEnabled = true
    }

    // ---- permissions ----
    var status: CLAuthorizationStatus {
        if #available(iOS 14.0, *) { return manager.authorizationStatus }
        return CLLocationManager.authorizationStatus()
    }
    var hasLocation: Bool { status == .authorizedAlways || status == .authorizedWhenInUse }
    var hasAlways: Bool { status == .authorizedAlways }
    var hasMotion: Bool { !CMMotionActivityManager.isActivityAvailable() || CMMotionActivityManager.authorizationStatus() == .authorized }

    func requestWhenInUse() { manager.requestWhenInUseAuthorization() }
    func requestAlways() { Prefs.askedAlways = true; manager.requestAlwaysAuthorization() }

    /// Touch the motion API once so iOS shows its prompt; calls back on main when answered (or right away if not needed).
    func requestMotion(_ done: @escaping () -> Void) {
        guard CMMotionActivityManager.isActivityAvailable(), CMMotionActivityManager.authorizationStatus() == .notDetermined else { done(); return }
        motion.queryActivityStarting(from: Date(timeIntervalSinceNow: -60), to: Date(), to: .main) { _, _ in done() }
    }

    // ---- lifecycle ----
    /// Safe to call repeatedly (launch, resume, sign-in, permission change). No-op until signed in with permission.
    func start() {
        guard Prefs.isConfigured, hasLocation else { return }
        // Required to keep standard updates going in the background (UIBackgroundModes: location).
        manager.allowsBackgroundLocationUpdates = true
        manager.showsBackgroundLocationIndicator = false
        manager.startUpdatingLocation()
        if hasAlways {
            if CLLocationManager.significantLocationChangeMonitoringAvailable() { manager.startMonitoringSignificantLocationChanges() }
            manager.startMonitoringVisits()
        }
        startMotion()
        if heartbeatTimer == nil {
            heartbeatTimer = Timer.scheduledTimer(withTimeInterval: Self.heartbeat, repeats: true) { [weak self] _ in self?.beat() }
        }
        if !running, let l = manager.location { enqueue(l, force: true) }   // one point right away
        running = true
    }

    /// Stop everything and drop queued points (sign-out).
    func stop() {
        manager.stopUpdatingLocation()
        manager.stopMonitoringSignificantLocationChanges()
        manager.stopMonitoringVisits()
        motion.stopActivityUpdates()
        heartbeatTimer?.invalidate(); heartbeatTimer = nil
        running = false
        io.async { self.queue.removeAll(); self.lastSent = nil; self.lastSentAt = nil }
    }

    private func startMotion() {
        guard CMMotionActivityManager.isActivityAvailable(), CMMotionActivityManager.authorizationStatus() == .authorized else { return }
        motion.startActivityUpdates(to: .main) { [weak self] a in
            guard let a = a, a.confidence != .low else { return }
            let m: String? = a.automotive ? "driving" : (a.walking || a.running) ? "walking" : a.stationary ? "still" : nil
            if let m = m { self?.motionState = m; self?.motionAt = Date() }
        }
    }

    private var currentMotion: String? {
        guard let at = motionAt, Date().timeIntervalSince(at) < 20 * 60 else { return nil }
        return motionState
    }

    /// Re-send the last known fix stamped now, so the node sees "still here" even without movement.
    private func beat() {
        if let l = manager.location { enqueue(l, force: true) } else { flush() }
        ContactsSync.maybeSync()
    }

    // ---- one fix for the web app ----
    func currentFix(_ cb: @escaping (CLLocation?, String?) -> Void) {
        if let l = manager.location, -l.timestamp.timeIntervalSinceNow < 30, l.horizontalAccuracy >= 0, l.horizontalAccuracy < 100 { cb(l, nil); return }
        fixCallbacks.append(cb)
        if fixCallbacks.count == 1 { fixManager.requestLocation() }
    }

    private func deliverFix(_ l: CLLocation?, _ err: String?) {
        let cbs = fixCallbacks; fixCallbacks = []
        cbs.forEach { $0(l, err) }
    }

    // ---- CLLocationManagerDelegate ----
    func locationManager(_ m: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let l = locations.last else { return }
        if m === fixManager { deliverFix(l, nil); return }
        // Woken by a significant change or visit after a pause: turn fine-grained updates back on.
        if paused { paused = false; manager.startUpdatingLocation() }
        enqueue(l)
    }

    func locationManager(_ m: CLLocationManager, didFailWithError error: Error) {
        if m === fixManager { deliverFix(manager.location, manager.location == nil ? error.localizedDescription : nil); return }
        NSLog("[location] \(error.localizedDescription)")
    }

    func locationManager(_ m: CLLocationManager, didVisit visit: CLVisit) {
        let at = visit.departureDate == .distantFuture ? visit.arrivalDate : visit.departureDate
        let l = CLLocation(coordinate: visit.coordinate, altitude: 0, horizontalAccuracy: visit.horizontalAccuracy, verticalAccuracy: -1, timestamp: at)
        if paused { paused = false; manager.startUpdatingLocation() }
        enqueue(l, force: true, at: at)
    }

    /// Paused because we've been still: lean on significant-change + visits to wake us, and resume standard updates then.
    func locationManagerDidPauseLocationUpdates(_ m: CLLocationManager) { paused = true; NSLog("[location] paused") }
    func locationManagerDidResumeLocationUpdates(_ m: CLLocationManager) { paused = false }

    func locationManagerDidChangeAuthorization(_ m: CLLocationManager) { if m === manager { authChanged() } }
    func locationManager(_ m: CLLocationManager, didChangeAuthorization status: CLAuthorizationStatus) {
        if #available(iOS 14.0, *) { return }   // the method above handles it
        if m === manager { authChanged() }
    }
    private func authChanged() {
        if hasLocation { start() } else if running { stop() }
        onAuthChange?()
    }

    // ---- queue + flush ----
    private func enqueue(_ l: CLLocation, force: Bool = false, at: Date? = nil) {
        guard Prefs.isConfigured, l.horizontalAccuracy >= 0 else { return }
        let battery = UIDevice.current.batteryLevel
        let motion = currentMotion
        io.async {
            if !force, let last = self.lastSent, let lastAt = self.lastSentAt {
                let moved = l.distance(from: last)
                let elapsed = l.timestamp.timeIntervalSince(lastAt)
                if !(moved >= Self.minDistance && elapsed >= Self.minInterval) && elapsed < Self.heartbeat { return }
            }
            var p: [String: Any] = ["lat": l.coordinate.latitude, "lng": l.coordinate.longitude, "acc": l.horizontalAccuracy,
                                    "at": iso(at ?? (force ? Date() : l.timestamp))]
            if l.speed >= 0 { p["speed"] = l.speed }
            if battery >= 0 { p["battery"] = Double(battery) }
            if let m = motion { p["motion"] = m }
            self.queue.append(p)
            if self.queue.count > Self.maxQueue { self.queue.removeFirst(self.queue.count - Self.maxQueue) }
            self.lastSent = l; self.lastSentAt = force ? Date() : l.timestamp
            self.flushLocked()
        }
    }

    func flush() { io.async { self.flushLocked() } }

    /// Transient failures keep the batch for next time. 401 (token revoked) / 404 (source removed) are final:
    /// the whole session goes. Runs on `io`.
    private func flushLocked() {
        guard !flushing else { return }
        guard Prefs.isConfigured else { queue.removeAll(); return }
        guard !queue.isEmpty else { return }
        let batch = queue
        flushing = true
        Api.post(batch) { code in
            self.io.async {
                self.flushing = false
                if (200..<300).contains(code) {
                    self.queue.removeFirst(min(batch.count, self.queue.count))
                    NSLog("[location] posted \(batch.count) point(s)")
                    DispatchQueue.main.async { NudgePoller.shared.poll(); ContactsSync.maybeSync() }
                    if !self.queue.isEmpty { self.flushLocked() }
                } else if code == 401 || code == 404 {
                    self.queue.removeAll()
                    DispatchQueue.main.async { Session.signOut(reason: "node answered \(code)") }
                } else {
                    NSLog("[location] keeping \(batch.count) point(s) queued (code \(code))")
                }
            }
        }
    }
}

private let isoFormatter: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
}()
func iso(_ d: Date) -> String { isoFormatter.string(from: d) }
