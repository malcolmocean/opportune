import Contacts
import Foundation

/// Opt-in: read names + emails + phones and POST { contacts: [...] } in batches of 200.
/// Runs when the web app's requestContacts() is granted and at most once a day after that (heartbeat, location post, resume).
enum ContactsSync {
    private static let batch = 200
    private static let day: TimeInterval = 24 * 3600
    private static let work = DispatchQueue(label: "opportune.contacts")
    private static var running = false

    /// Full access, or iOS 18's .limited (raw 4: the person picked some contacts; we send those).
    static var hasPermission: Bool {
        let s = CNContactStore.authorizationStatus(for: .contacts)
        return s == .authorized || s.rawValue == 4
    }

    static var isDue: Bool {
        Prefs.shareContacts && hasPermission && Date().timeIntervalSince(Prefs.contactsSyncedAt ?? .distantPast) > day
    }

    static func maybeSync() { if isDue { sync() } }

    /// Calls back on main with the number sent, or -1 if a batch failed.
    static func sync(_ done: ((Int) -> Void)? = nil) {
        work.async {
            guard !running, hasPermission, Prefs.isConfigured else { DispatchQueue.main.async { done?(-1) }; return }
            running = true
            defer { running = false }
            let all = read()
            var sent = 0
            for start in stride(from: 0, to: all.count, by: batch) {
                let chunk = Array(all[start..<min(start + batch, all.count)])
                let code = Api.postSync(["contacts": chunk])
                guard (200..<300).contains(code) else {
                    NSLog("[contacts] batch failed after \(sent) (code \(code))")
                    DispatchQueue.main.async { done?(-1) }
                    return
                }
                sent += chunk.count
            }
            Prefs.contactsSyncedAt = Date()
            NSLog("[contacts] synced \(sent)")
            DispatchQueue.main.async { done?(sent) }
        }
    }

    private static func read() -> [[String: Any]] {
        let keys: [CNKeyDescriptor] = [
            CNContactFormatter.descriptorForRequiredKeys(for: .fullName),
            CNContactEmailAddressesKey as CNKeyDescriptor, CNContactPhoneNumbersKey as CNKeyDescriptor,
            CNContactOrganizationNameKey as CNKeyDescriptor,
        ]
        var out: [[String: Any]] = []
        do {
            try CNContactStore().enumerateContacts(with: CNContactFetchRequest(keysToFetch: keys)) { c, _ in
                let emails = c.emailAddresses.map { ($0.value as String).trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
                let phones = c.phoneNumbers.map { $0.value.stringValue.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
                guard !emails.isEmpty || !phones.isEmpty else { return }
                let name = CNContactFormatter.string(from: c, style: .fullName) ?? (c.organizationName.isEmpty ? nil : c.organizationName)
                out.append(["name": name ?? NSNull(), "emails": emails, "phones": phones])
            }
        } catch { NSLog("[contacts] read failed: \(error.localizedDescription)") }
        return out
    }
}
