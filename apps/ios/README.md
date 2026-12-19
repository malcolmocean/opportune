# opportune iOS app

The iOS twin of `apps/android`: a thin shell around the web app. Everything a person sees is `GET /app` on their
node, loaded in a full-screen WKWebView. The shell adds only what Safari can't do, through the same
`window.opportuneNative` bridge (**`docs/APP-BRIDGE.md`**):

1. **Background location.** `LocationTracker` posts `[{lat, lng, acc, speed, at, battery, motion}]` batches to the
   ingest URL. With "Always" permission it runs standard updates (100 m filter, auto-pausing when still),
   significant-change monitoring (wakes/relaunches the app after iOS kills it) and visit monitoring. `motion` comes
   from Core Motion. A 15-minute heartbeat runs only while iOS keeps the app alive.
2. **Nudges, without push.** See below. `NudgePoller` polls `/api/app/state` whenever the app is awake anyway and
   turns new unanswered nudges into local notifications with the nudge's buttons; a button POSTs
   `{ nudgeResponse }` natively, same as Android.
3. **Contacts.** Opt-in via the bridge; `ContactsSync` posts `{ contacts: [...] }` in batches of 200, then daily.
4. **The token.** The ingest URL lives in UserDefaults (`Prefs`), same rules as the Android shell.

Bundle id `club.opportune.app` (overridable). UIKit + Swift 5, no dependencies, iOS 15+.

## Why no push

A free Apple ID ("Personal Team") can't sign the Push Notifications entitlement, and the node only speaks FCM.
So for now this device has no push identity: the node keeps sending nudges to Telegram, and the app *also* shows
them as notifications whenever it gets a chance to poll (after each location post, on background refresh, on
open). With Always location that's usually within minutes when you're moving, and possibly much later when you
sit still. Real push needs the paid developer account plus an APNs channel (or FCM's iOS SDK); the shell's
notification handling is already shaped for it.

## Building and putting it on a phone (no paid account)

Needs **Xcode** (App Store) and `xcodegen` (`brew install xcodegen`). Then, once:

1. `sudo xcode-select -s /Applications/Xcode.app` and open Xcode once to install components.
2. Xcode → Settings → Accounts → **+** → Apple ID. Any Apple ID works; it becomes a free "Personal Team".
3. Find the team id: Accounts → your Apple ID → the team row shows it, or after step 5 Xcode fills it in.
   Write `apps/ios/Config/Local.xcconfig` (gitignored):
   ```
   DEVELOPMENT_TEAM = ABCDE12345
   // a bundle id of its own for the free team, so club.opportune.app stays free for the paid team:
   OPPORTUNE_BUNDLE_ID = club.opportune.app.dev
   ```

Each time:

```sh
cd apps/ios
xcodegen            # writes Opportune.xcodeproj from project.yml (the project file is not committed)
open Opportune.xcodeproj
```

Plug the phone in with a cable, unlock it, tap **Trust This Computer**, pick it as the run destination, press ▶.

On the phone, the first time:
- **iOS 16+:** Settings → Privacy & Security → **Developer Mode** → on (restarts the phone). The option only
  appears after Xcode has seen the phone once.
- Settings → General → **VPN & Device Management** → your Apple ID → **Trust**.

Free-account limits: **the app stops opening after 7 days** (re-run from Xcode to refresh it), at most 3 sideloaded
apps per phone, and the person's phone has to be plugged into (or on the same wifi as, after the first cable run)
this Mac to install. The friend doesn't need an Apple ID of their own.

## TestFlight (needs the paid Apple Developer Program)

State on 2026-12-18: the project builds for the simulator and as an unsigned Release build for devices with Xcode 27
(`xcodebuild … -configuration Release -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO build`), and it
opens `/app` in the iPhone 17 simulator (iOS 27). It has not run on a real phone yet. The window lives in
`SceneDelegate`: an app built with the iOS 27 SDK does not launch without the scene life cycle. What an
upload needs is in place: bundle id `club.opportune.app`, a 1024 px app icon with no alpha, `PrivacyInfo.xcprivacy`
(location and contacts for app function, no tracking, UserDefaults reason CA92.1), and
`ITSAppUsesNonExemptEncryption = false` (so no export question on each upload). What is left needs the account:

1. Join the Apple Developer Program (developer.apple.com/programs, 99 USD a year). As a person is fine; an
   organisation needs a D-U-N-S number and takes longer. Wait for the "Welcome" email (often within a day).
2. In Xcode → Settings → Accounts, sign in with that Apple ID. Put the new team id in `Config/Local.xcconfig`:
   `DEVELOPMENT_TEAM = ABCDE12345`. Remove any `OPPORTUNE_BUNDLE_ID` override from the free-account days.
3. developer.apple.com → Certificates, IDs & Profiles → Identifiers → **+** → App IDs → App. Bundle id
   `club.opportune.app` (explicit). Xcode's automatic signing can also make it on the first archive.
4. appstoreconnect.apple.com → Apps → **+** → New App: iOS, name "opportune" (if taken, e.g. "opportune club"),
   language English, bundle id `club.opportune.app`, SKU `opportune-ios`.
5. Build and upload:
   ```sh
   cd apps/ios && xcodegen && open Opportune.xcodeproj
   ```
   Pick **Any iOS Device (arm64)** as the destination → Product → **Archive** → the Organizer opens →
   **Distribute App** → **TestFlight & App Store** → Upload. Raise `CURRENT_PROJECT_VERSION` in `project.yml` for
   each upload (App Store Connect refuses a build number twice).
6. App Store Connect → the app → TestFlight. The build shows after processing (10–30 min).
   - **Internal testing** (up to 100 people who are users on your App Store Connect team): no review. Fine for you.
   - **External testing** (friends, up to 10,000, by email or a public link): the first build of each version goes
     through Beta App Review (about a day). It needs a beta description, a feedback email, and a way in for the
     reviewer (see below).
7. Friends install **TestFlight** from the App Store, then open the invite link. Builds expire after 90 days.

Things Beta App Review asks about, with answers ready:
- *Background location*: "opportune notices when you are near a friend who has said they are open to a visit. It
  sends your location only to your own opportune node, and friends see only a distance band."
- *`NSAllowsArbitraryLoads`*: the app talks to a node the person picks, which may be a home server on the local
  network without TLS. If review objects, drop it and keep only `NSAllowsLocalNetworking`.
- *Sign-in for review*: an invite link from a test account (`/i/<code>` → "I have an invite code"). Make it
  shortly before you submit: invites last days, sign-in codes only minutes. "Start fresh" also works with no code.

Push for the iOS app (APNs) is a later step: it needs the paid account too, a Push Notifications capability, and
an APNs channel on the node. Until then the app polls (see "Why no push") and the person can add Web Push from the
Home Screen web app, or WhatsApp / Telegram.

## On the phone

Same as Android: it opens `https://opportune.club/app` with the web onboarding (invite code, or the 6-char code
from Telegram `/sources`). When it asks for location, pick **Allow While Using**, then **Change to Always Allow** on
the next prompt; without "Always", location only flows while the app is open. iOS shows the Always prompt once;
after that the app sends people to Settings → opportune → Location → Always.

Debugging: Debug builds are inspectable from Safari on the Mac (Develop → the phone → opportune, iOS 16.4+).
Native logs show in Xcode's console (`[location]`, `[nudges]`, `[contacts]`, `[bridge]`).

## Old phones

The floor is **iOS 15**, i.e. iPhone 6s / SE (1st gen) / 7 and everything newer. What sets it is the web app, not
the shell: `web/app.js` uses optional chaining (needs iOS 13.4+), and `app.css` uses `inset`, flex `gap` (14.5),
`dvh` (15.4) and `color-mix` (16.2). `app.css` gives a fallback before each `dvh` (`vh`) and `color-mix` (a solid
colour), so iOS 15.0 works. iPhone 5s/6 (stuck on iOS 12) would need the web app transpiled and CSS fallbacks,
and the shell would lose `BGTaskScheduler` and the plist launch screen.

## How it differs from the Android shell

- The bridge getters are synchronous on Android (`addJavascriptInterface`). WKWebView's bridge is asynchronous, so
  the shell injects a state snapshot at document start (`nodeUrl`, `ingestUrl`, `permissions`, `deviceInfo`), and the
  getters read that. The shell patches it (`opportuneNative._update`) before every `onNativePermissions`. Actions
  go through `webkit.messageHandlers.opportune`.
- `opportuneNative.platform === 'ios'`; the user agent ends in ` opportune-ios/<version>`.
- `getDeviceInfo()` → `{ platform: 'ios', model: 'iPhone12,8', manufacturer: 'Apple', iosVersion, appVersion, versionCode }`.
- `getPermissions().backgroundLocation` means "Always"; `activity` means Core Motion is authorized (or unavailable).
- No foreground-service notification: iOS shows its own location indicator instead.

Files: `AppDelegate` (launch, background refresh), `SceneDelegate` (the window), `WebViewController` (WebView, bridge, permission chain,
fallback screen), `Prefs`, `Api`, `LocationTracker`, `NudgePoller`, `ContactsSync`, `Session`.
