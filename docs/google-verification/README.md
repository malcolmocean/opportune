# Google OAuth verification kit

Open `index.html` in a browser: the checklist for Malcolm, the shot list and narration for the demo video, the
justification text for each scope, and what to put in the demo Google account.

| File | What |
|---|---|
| `index.html` | The kit, for a person. Checklist with a flow pane, shot list with pictures, narration, justifications (copy buttons). |
| `demo-data.json` | Names, contacts, events and the nudge of the demo. The seed script, its test and `index.html` use the same values. |
| `seed.sh` | Runs one step of `scripts/seed-google-demo.js` on the staging node over ssh (`start`, `plans`, `join`, `status`). |
| `img/` | Pictures of each step, from a rehearsal on a local node with a stand-in Google. |

## Decisions (December 2026)

- **First submission: Calendar and Contacts only** (sensitive scopes: a video and a justification; no security assessment).
  Scopes: `calendar.events.readonly`, `calendar.calendarlist.readonly`, `contacts.readonly` (asked at connect), and
  `calendar.events.owned`, `contacts` (each asked at the first tap on its write button).
- **Read only at connect, write at the first tap** (Malcolm, 18 December 2026: he asked for a read-only request, then
  chose "both" over "read-only only"). "Connect Google" asks for the three read scopes. "Add to Google Calendar" and
  "Save to my Google contacts" send the person to Google once for `calendar.events.owned` or `contacts`
  (`POST /api/app/google/write`). No there → the connection stays read only; the calendar sheet still has a link that
  opens the event in Google Calendar with no permission. Google reviews each scope the client can ask for, so the two
  write scopes stay in the request and the video shows three consent screens.
- **Calendar asks for the narrow set, not `calendar.events`** (Malcolm, 18 December 2026: less risk at review). Read on
  every calendar the person shows: `calendar.events.readonly`. The one write, on the person's own primary calendar:
  `calendar.events.owned`. Which calendars are shown: `calendar.calendarlist.readonly` (no events scope covers
  `calendarList.list`). Grants from before hold `calendar.events` or `contacts` and keep working, with the direct
  write (`SERVICES.*.also` and `write`).
- **Gmail** (`gmail.readonly`, restricted, needs a CASA assessment) has an OAuth client of its own in a second Google Cloud
  project (`GOOGLE_GMAIL_CLIENT_ID`/`_SECRET`, `core/google.js` `CLIENTS`). It stays unverified for now: its own consent,
  Google's warning screen, at most 100 users for the life of that project.
- **The video is recorded on the staging node** (`deploy/deploy.sh --staging`, https://staging.opportune.club) with the
  main OAuth client, and `GOOGLE_SERVICES=calendar,contacts` so the app offers no Gmail there.

## What Google's pages say (read 18 December 2026)

- Video: on YouTube, unlisted; the consent screen in English; the address bar must show the OAuth client id; the app name
  on the consent screen; each scope's use shown; the whole flow end to end. Narration helps. No length limit is given.
- Justification: for each scope, what it is for and why a narrower scope does not work. No scope for a feature that is
  not built yet.
- Home page: public, not only a login page, says what the app does, links to the privacy policy (the same link as on the
  consent screen). The domain must be verified in Google Search Console.
- Privacy policy: on the same domain; says how the app accesses, uses, stores and shares Google user data; says that
  Google data is not used to develop, improve or train AI or ML models.
- An app behind a login: Google's reviewers need a way in. They ask by email; the answer is a login URL, instructions,
  and a test account or an allowlisted reviewer address.
- A project in "Testing": every grant (and its refresh token) ends after 7 days. So the Gmail project must be
  "In production" (unverified), not "Testing".
- Google's OAuth policy asks for a separate project for each deployment tier, and says a production client must not
  hold test redirect URIs. The main client now has the staging and the localhost redirect URIs. See the open decision
  in `index.html`.

## Keep in step

- Change a name or an event in `demo-data.json` → change it in `index.html` too (`tests/googleDemoSeed.test.js` fails
  when they differ).
- Change what a Google source reads or writes → `site/privacy.html` and the justifications in `index.html`.
- The seed refuses to run on a node whose host name does not start with `staging.` (set `GOOGLE_DEMO_SEED=1` to pass).
