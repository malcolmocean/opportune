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
   // only if Xcode says the bundle id is taken:
   // OPPORTUNE_BUNDLE_ID = com.yourname.opportune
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
`dvh` (15.4) and `color-mix` (16.2). On iOS 15 the layout works, but without fallbacks the tab bar background
(`color-mix`) is transparent. iPhone 5s/6 (stuck on iOS 12) would need the web app transpiled and CSS fallbacks,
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

Files: `AppDelegate` (launch, background refresh), `WebViewController` (WebView, bridge, permission chain,
fallback screen), `Prefs`, `Api`, `LocationTracker`, `NudgePoller`, `ContactsSync`, `Session`.
