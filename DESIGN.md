# opportune — design

> What am I already doing, that would be made better by adding other people at low
> marginal cost to them, or by joining their plans at low marginal cost to me?

Hackathon design doc, 2026-10-08. Optimizing for: multiple wins at N=1 and N=2,
a core that every later pattern plugs into, and a protocol that federates.

## 1. Pattern catalog

N = how many people need to be on the system for the pattern to pay off.
AI = irrelevant (deterministic), helpful (nicer with LLM), critical (doesn't work without).
Access = what data the system needs, and from whom (me / friend / both).

| # | Pattern | N | AI | Access needed |
|---|---|---|---|---|
| 1 | **Co-attendance from RSVP emails**: "X is also going to Y" | 1 | helpful (name matching) | my Gmail (Partiful/Luma/Eventbrite) + my calendar |
| 2 | **"X would like Y"**: event I RSVP'd matches a friend's taste | 1 | critical (taste inference) | my Gmail + my calendar; friend's past events if they're on |
| 3 | **Nearby alert via Google Maps sharing** (locationsharinglib) | 1 | irrelevant | my Google cookies; friends already sharing Maps location with me |
| 4 | **Out-of-towner is in town** for my party (plans or location) | 1–2 | helpful | my calendar/RSVPs + friend's location, calendar, or tweets |
| 5 | **Tweets as whereabouts**: "I'm in SF this week" | 1 | critical (extract plans from text) | community-archive feed for friends |
| 6 | **Weekly 3-for-3 interview**: tell me 3 things, get 3 things | 1 | critical | nothing beyond chat |
| 7 | **Routine coincidence**: "you go to GO Tuesdays, Eileen's home Tuesdays" | 1–2 | helpful (phrasing); detection is stats | weeks of my location + friend's location or porchlight history |
| 8 | **Porchlight**: declared drop-in windows / "home & open now" | 2 | irrelevant | friend's status + my location |
| 9 | **Agent-answered drop-in**: "Jess is a block away, ok?" → default-yes w/ veto | 2 | critical (judging interruptibility) | my location; friend's location, calendar, policy |
| 10 | **Both going to same event → carpool / sit together** | 2 | irrelevant | both calendars or RSVPs |
| 11 | **"Person I want more of is going to X Saturday"** | 2 | helpful | friend's calendar/RSVPs; my circles |
| 12 | **Standing-slot finder**: "Mon/Tue couples dinner", "Eileen's free Thursdays" | 2 | helpful (NL intent); matching is calendar math | both calendars + my stated intent |
| 13 | **Friend nearby right now** (both on system) | 2 | helpful (worth a buzz?) | both locations |
| 14 | **Friend at a known third place near me** (coworking, playground) + how long | 2 | helpful | friend's location + calendar; named places |
| 15 | **Friend driving alone → call them** | 2 | helpful | friend's motion state (phone activity API) + calendar; my availability |
| 16 | **20-min phone call with *a* friend** | 3+ | critical (who, now) | several friends' availability |
| 17 | **Who's around tonight?** fan-out query | 2, good at 5 | critical (each agent judges its owner) | each friend's calendar + location + policy |
| 18 | **Spare ticket / "come to Dolores, vibes immaculate"** broadcast | 2, good at 5 | helpful (who to target) | my intent; friends' locations/availability |
| 19 | **Stated intent matching**: "want to see Odyssey this week" | 2+ | critical | intents from several people + calendars |
| 20 | **Message elevation**: friend texts "near your house, drop in?" → surfaced | 1 (me only) | critical | my chat (Beeper/Matrix) |
| 21 | **Plan inference from chat**: "I'll be in Oakland Sat" | 1 (me only) | critical | my chat |
| 22 | **Trusted-tier map / plans view**: just see where trusted friends are | 2 | irrelevant | friend's location + calendar, with grant |
| 23 | **Friend-of-friend nearby → intro** | ~20 | critical (is this intro good?) | locations + both friends' policies + intermediary's blessing |
| 24 | **Walk-route nudge**: "go into that cafe" | ~50 | critical | dense location coverage |
| 25 | **Conference co-presence** (BLE, 10 ft) | ~20 at one venue | helpful | native app with BLE |
| 26 | **Spotify → "Vulfpeck is coming, ping James"** | 2 | helpful | Spotify for both + event feeds |
| 27 | **Secretary negotiation**: hidden pairwise willingness-to-travel | 2 | critical | both willingness scalars + both locations/plans |
| 28 | **Agent-pollable endpoint**: your AI asks my AI, rate-limited | 2 | critical | whatever the owner's policy exposes |

Patterns 1–7 pay off for a single user with their own data. 8–15, 17, 22 pay off
at N=2. That's the game: ship 1–3 so you get wins alone, and each win mints an
invite ("Jess wants to see you more; join so it can find times").

## 2. v1 wins (confirmed)

**N=1, works tonight for Malcolm:**
- (1) co-attendance from Partiful/Luma emails
- (3) nearby alerts for friends already sharing Maps location
- (2) "X would like Y" as a bonus once 1 is parsing

**N=2, works as soon as one friend joins:**
- (8)+(9) porchlight + agent-answered drop-in, the Grocery Outlet fix
- (10)+(11) co-attendance between on-system friends, carpool nudge
- (17) who's around tonight
- (12) standing-slot finder

Everything else is an addon that plugs into the same core.

## 3. Core concepts

```
Node ──hosts──▶ Person ──has──▶ Source* ──writes──▶ Observation (append-only)
                   │                                      │
                   ├──has──▶ Relationship ──▶ Person       ▼
                   │         (tier, circles,         Trigger* ──▶ Opportunity
                   │          grants, note)              (kind, effort)│
                   ├──has──▶ Policy                                ▼
                   │                                           Judge (LLM)
                   └──has──▶ Agent ◀──Query (local or federated)   │
                                │                                  ▼
                                └──▶ Nudge ──▶ Channel* ──▶ human (yes/veto/snooze)
```

### Person
`{ id, nodeUrl, displayName, pubkey, tz, home: Place?, story, dropinNote }`. Identity is a keypair.
A person lives on exactly one node. Friends may be on other nodes.
- `story`: plain text the person writes about what they are generally up for and when ("free weeknights
  after 8, love a walk, hate phone calls, Saturday mornings are family"). Not private: friends can read it,
  and it goes into the Judge prompt for every participant, the answering agents (availability, freeform,
  dropin's `revealed`) and the person's own chat agent. Max 2000 chars.
- `dropinNote`: the standing note shown with the porchlight ("come round the back"). A status observation
  with its own `note` replaces it for that status only; a status without a note shows the default again.

### Observation (the log, from day 1)
Append-only, normalized. Every source writes these; every trigger reads them.

```
{ personId, sourceId, kind, at, until?, data, raw? }
kind ∈
  location   { lat, lng, acc, speed?, placeId? }
  event      { title, start, end, location?, attendees?: [{name, email?}], url?, provider }
  status     { porchlight: 'open'|'closed'|'ask', note?, until }   // the household's light; `at` may be later (scheduled)
  callme     { on, note? } with until                              // "call me"; per person; `at` may be later
  intent     { text, window?, people?: [personId], kind?: 'host'|'attend'|'call'|'walk'|... }
  motion     { state: 'still'|'walking'|'driving'|'transit' }
  mention    { text, inferredPlace?, inferredWindow?, provider }   // tweets, chat
```

### Place
Named locations: declared ("home", "Grocery Outlet") or learned (dwell clustering
later). `{ id, ownerId?, name, lat, lng, radius, shared: bool }`.

### Relationship (directed)
```
{ from, to, tier: 'acquaintance'|'friend'|'trusted',
  policy: { nudgeUpTo?, kinds?, travel? },   // per-person override of my circles (see Circles)
  travel: 0..3,              // how far out of my way for them; never shown to them. Resolved: per-person, else my circles
  note: text,                // freeform CRM-lite the agent reads
  grants: {                  // (a) what `to` may do with MY data; overrides tier default
    askAvailability, askDropin, autoYesDropin,
    askWhereabouts, seeLocationLive, seePlans
  },
  via: {                     // (b) what I extend to people `to` vouches for
    tier: 'acquaintance'|'friend', openToIntro: bool
  },
  vouch: bool }              // I'm willing to be a path from `to` to my friends
```
Connection is mutual: accepting an invite makes both edges, and each side lands in its own default circle.
Tier sets defaults; grants override per person. Two separate ideas live on the edge:
(a) what the other person may do with my data, (b) what I'll extend to people they
vouch for. "Bob's friends are cooler" = a generous `via` on my Bob edge. Bob has to
set `vouch` on his side for the path to exist at all.

### Circles (replaced `wantMore`, Dec 2026)
`core/circles.js`. Groups a person makes of their friends, each with a nudge policy. A friend can be in several.
Starters: **Seek out** (nudge up to `some`, travel 2), **Happy to see** (up to `cheap`, travel 1; the default on
accept), **If it comes up** (up to `very-cheap`, travel 0). People rename, add ("neighbours", "SF events") and delete
them; one person uses them as tiers, another as clusters, and nothing assumes either. Circle membership is private:
it never leaves the owner's node, never reaches the friend, and only the owner's own circles reach the owner's Judge.

Every opportunity has a `kind` and an `effort` (`very-cheap` | `cheap` | `some`; the trigger's, else `KIND_EFFORT`).
```
policy (a circle's, or the per-person override on my edge) =
  { nudgeUpTo?: 'none'|'very-cheap'|'cheap'|'some',            // the highest effort that still nudges
    kinds?: { [kind]: 'nudge'|'feed-only'|'never' },          // per-kind overrides
    travel?: 0..3 }
resolve(me → friend, kind, effort):
  per-person kinds[kind], else per-person nudgeUpTo            // a per-person override beats circles
  else the most eager verdict across the friend's circles      // nudge > feed-only > never
  else (in no circle) 'feed-only'
```
`nudge` lets the Judge decide; `feed-only` is logged without an LLM call (the home feed shows it); `never` is a gate.
A new trigger needs no new setting. Travel folds in the same way: per-person, else the highest of the friend's
circles, else 1. Grants stay on the edge (with tier): they are what the friend may do with my data, and circles are
what I get nudged about. Migration: `want_more` 1 → Seek out, 0 → Happy to see; a travel other than 1 became the
per-person travel. A shadow (any source's; see Identities) lands in no circle (feed-only) until its owner picks one.

### Households and the porchlight (Dec 2026)
`core/households.js`. A household is two or more people who share one porchlight (Malcolm and Jess are the first).
The porchlight belongs to the household: the newest started status by any member wins, so either member turns it on
or off, and friends see who did ("Jess turned the light on, 4:10"). With no status, any member's open drop-in window
opens it, else the most open of the members' defaults. Presence for a drop-in is the household's: home if any member
is. Friends of either member see one light with every member's name (`/api/app/state`, `web/appState.js`, one row per
household), and only the members who share with them (askDropin), each with their own "call me". Members see each
other in a household card and change the same light.

Linking needs both people: one asks (`POST /api/app/household {with}`), the other says yes on a nudge. Either can
leave; a household of one dissolves. Nothing else is shared: each member keeps their own circles, grants, location and
sources. The opjack source counts household members' names as household too (one idea of a household, not two).

Policy for a household light, both sides. `porchlightProximity` makes one `porchlight` opportunity per (friend A,
household), so a friend of both gets one nudge, not two; its participants are A and the members A knows. A's own
circles decide whether A wants to hear (the Judge). Each member's own circles for A decide whether that member wants
A told; the most eager member wins, and it goes in as the opportunity's `caps[A]`, which can only lower A's verdict.
The Judge never says why a cap applied, so A never learns which circle a host put them in.

**Starting later.** A porchlight or call me can start in N minutes and last M (`startIn`, `minutes`/`hours` in the app
payload). The observation's `at` is the start; `latest()` ignores `status`/`callme` rows that have not started, the UI
shows them as `next`, and cron fires their triggers when they start (`observations.releaseStarted`). A new status by
any member replaces a scheduled one; "call me off" drops a scheduled call me.

**Scheduled blocks** (`core/blocks.js`, table `blocks`, `/api/app/schedule`, the app's Schedule screen). A block is a
plan on the wall clock: a porchlight (open or ask) or call me, once on a local date ("Saturday 2–5pm") or weekly on
weekdays ("Tuesdays 7–9pm"), with an optional note. Start and end are `HH:MM` in the block's tz (the person's tz when
it was made); an end at or before the start runs past midnight. Weekly blocks take exceptions per local date: `null`
skips it ("not this Saturday"), `{ start?, end?, note? }` moves it for that date only. Calendar events count too: an
event in the person's own Google Calendar or ICS feed whose title starts with a keyword (`policy.scheduleCalendar`,
default "porchlight" / "call me"; the rest of the title is the note) is a block. Timed events only, not declined.
Deterministic: no LLM reads the calendar.
- *Live is the same as by hand.* Cron (`blocks.tick`, every minute) writes, once per occurrence and version, the
  observation a hand-set light writes: `status { porchlight, note }` or `callme { on: true, note }`, `at` = the start,
  `until` = the end, source `schedule`, `data.block` saying where it came from. The triggers, circle policy, the feed
  and `porchlight()` then treat it like any status. A hand-set status after the start wins (it is newer); one before
  the start loses to the block. Deleting, editing or skipping today's date of a live block ends its row.
- *Households.* A porchlight block is on the household's light: every member sees, edits and deletes it, and it says
  who scheduled it (`by`), so friends see "Jess" as for a hand-set light. A call me block is one person's.
- *Friends see what is coming up.* Friends who see the light (askDropin) get the soonest occurrence per kind in the
  next week as a feed item of type `upcoming` ("Sam's light is on tomorrow, 2–5pm"). It is feed-only: it never makes
  an opportunity or a nudge. `policy.shareSchedule` (default true) turns it off.
- *Chat.* The agent has `schedule_block`, `my_schedule` and `change_block`; the model turns plain words into the
  block's fields. Each agent chat turn is saved as an `llm_traces` row (process `agent-chat`, with the tool calls and
  results), with `AGENT_PROMPT_VERSION`.
- Rejected: writing occurrences ahead as scheduled observations (the `startIn` path). A new hand-set status deletes
  scheduled rows (`cancelUpcoming`), so turning the light off tonight would have wiped next Saturday's block.

**Call me nudges** (`triggers/callMe`, kind `callMe`, effort `very-cheap`): on turn-on (or start), one opportunity per
friend the host shares with (askDropin), primary the friend, with `caps` from the host's own circles. The starter
circles Happy to see and If it comes up set `kinds.callMe = 'feed-only'`, so by default Seek out gets a nudge and
everyone else sees it in the feed. Household members are left out.

The opportunity kind was `dropin` until Dec 2026; it is now `porchlight` (`circles.migrateKinds` renamed stored rows
and policy overrides; a client's `dropin` override maps to `porchlight`). The query kind is still `dropin`.

### Identities and shadow people (Dec 2026)
`core/identities.js` (`ctx.identities`). One table, `identities(person_id, kind, value, verified, source_id, owner_id,
meta)`, with two kinds of row:
- **Own** (`owner_id` null): the person's own handles: telegram, fcm, email, phone. One person per (kind, value).
  `verified` = they proved it (a sign-in link, Telegram's own-contact share, a channel token, their own Gmail). A phone
  typed into the app is not verified. Channels find people by these (`people.identify/bind` wrap them).
- **Owned** (`owner_id` set): what one owner's source saw for someone in their world: `mapsShareId`, `googleContactId`,
  `partifulUserId`, `twitter`, an email or phone from their contacts. Usually one person per (owner, kind, value), but
  two contacts can share one (a family landline), and then each keeps its row.

A **shadow** is a friend who is not on opportune: a person row (`onboarding.step = 'shadow'`) plus the owner's edge,
in none of the owner's circles, so it shows in the feed and nothing nudges until the owner acts. Each owner has their own
shadow of a friend. Every source makes shadows the same way: `ctx.identities.resolveContact` / `ingestContacts`
(a source id the owner's sources recorded → an email/phone recorded for exactly one person → a member who verified that
email/phone → a friend with that name → a new shadow).

**Merge** moves a shadow into the real person: each owner's edge (an edge already there wins; circles join),
observations, identities, circle memberships, opportunities, decisions, nudges, query and chat logs. The shadow row
stays as an alias: `people.get(shadowId)` returns the real person. A merge happens:
- when an invite made from the shadow's row is accepted (`invites.shadow_id`). No guessing. The invite's circle
  applies; with none, the circles the owner gave the shadow; with none, the owner's default circle.
- when the real person gets a **verified** email, phone or Partiful user id (`MERGE_KINDS`) that an owner recorded for
  exactly one shadow. A Partiful user id is verified only when the node read it with the member's own token. The owner's
  circles for the shadow stay, else the default circle. The edge gives **no grants** (`via.shadow.grantsLocked`) until
  the owner invites them: connection still starts with an invite. The owner gets a `contactJoined` opportunity, and
  both get a "link your accounts?" card (see Home feed); both yes opens the grants, as an accepted invite does.
- when the match is ambiguous (several of one owner's shadows match, or the shadow also matches another member), the
  owner is asked "which one is them?" (`merge:<shadowId>` / `merge:none`). Nothing guesses.

Several owners may shadow the same friend; on join, all their edges land on the real person.

**Owner scope.** What an owner's source collects about someone else (their Google Maps view of a friend, later Partiful
guests' RSVPs) is stored under that person with `observations.owner_id` = the owner. The friend shared it with the owner,
not with opportune or with their other friends. Reads (`ctx.observations.latest/recent/eventsIn/eventsMatching`) leave
scoped rows out unless the caller passes `{ viewer }` and is that owner, so the friend's grants, agent, Judge and queries
never see them. A trigger fired by a scoped row may tell only the owner (`core/observations.js` drops anything else);
`nearby` reads friends with `viewer` = the person it tells. A merge keeps `owner_id`. Dedupe is per owner, so two owners'
views of one friend are two rows.

### Home feed (Dec 2026)
"You open it, you get immediate opportunities." `/api/app/state` (`web/appState.js`) carries `feed`, `shadows`,
`me.summary` and `me.metCount`. The home screen is a small row of my own controls (porchlight, call me, later), the
summary, then the feed. The porchlight is one control among a few, not the centre.

**Feed** (`core/feed.js`, deterministic): one list, ranked by how cheap and how soon (`effort rank × 90 + minutes until
it starts`; live = 0):
- `link`: "Eileen joined opportune: link your accounts?" / "Malcolm knows you: link?" (below). Always first.
- `friend`: a friend household with call me on or the porchlight open, live from the friend rows. A `porchlight`
  opportunity for me (I am near their lit house) folds into that row as `near`; `callMe` opportunities are the row itself.
- `opportunity`: mine (primary me, or tell-both), pending or judged, not expired, made in the last 3 days: feed-only ones
  (circle policy), nudges, and ones the Judge kept quiet about. Left out: my policy says `never`, no relationship, or I
  answered the nudge no / "shouldn't have bugged me". Text: the nudge text, else the summary with my name as "you".
  Shadows in it are marked "not on opportune" with Invite (an invite made from the shadow's row, so joining merges).
- `met`: "Did you meet?" an hour after I said yes to a nudge (or after the event starts), for 4 days. The answer is
  `nudges.met`; `metCount` shows above the feed. It replaces the opportunity's own row.
Under the feed: "Not on opportune yet" (my shadows, newest activity first, with Invite) and "Everyone else" (friends
with nothing on), folded.

**Account links** (`core/links.js`, table `links`). After a merge by match (`person:merged`, by `match` or `owner`) the
owner's edge has no grants. Both people get a card; the first yes sends the other a nudge (`link:yes:<id>` /
`link:no:<id>`). Both yes → what accepting an invite does: the owner's grants open (tier defaults), the member gets an
edge back in their default circle (`link:accepted`). Either no closes it for both, and nobody is told. A link that an
invite opened meanwhile counts as done.

**"What I think is going on for you"** (`core/summary.js`): an LLM gestalt of 1–3 sentences from the belief facts
(`core/belief.js`), the next 24h of calendar, the person's story, their corrections of the last 3 days and the top of
the feed. Model `SUMMARY_LLM_MODEL` (default Sonnet). Cached in kv `summary:<id>` with a hash of its inputs (no clock;
date and part of day): `/api/app/state` never waits; it starts one background refresh when the inputs changed and the
cache is 10+ min old, or the cache is 6+ h old. Each call is a row in `llm_traces` (`core/traces.js`: prompt version,
system sha with the text kept once in kv `prompt:<sha>`, model, input, output, error, duration, rating). "wrong" rates
the trace, files a `correction` (key `summary`), and marks the cache stale so the next open refreshes and reads it. The
facts stay under "what it's based on", each with its own "wrong". No LLM → one plain sentence from the facts.

**Gmail and Partiful duplicates.** The invite mail and the Partiful source can both bring one event. Reads
(`eventsIn`, `recent`, `eventsMatching`) hide the mail's copy (`gmailRsvp`, `googleGmail`) when a Partiful row of the
same person and owner has the same `partiful.com/e/<id>` URL. Nothing is deleted; disconnect Partiful and it shows.

### Policy
Per person: tier defaults, quiet hours, max nudges/day, drop-in default windows,
rate limits for inbound queries (per asker, per hour), what the agent may reveal
unprompted vs only when asked.

### Source (plugin)
```
{ id, name, setup: SetupStep[],   // onboarding: 'url'|'token'|'oauth'|'install-app'|'paste'
  multiple?: bool,                            // a person can have several (webhooks), each its own config and URL
  ingest?(person, payload) → Observation[],   // webhook/POST
  poll?(person, since) → Observation[],       // cron
  intervalMin? }
```
Native apps are just sources with `setup: install-app` that POST to
`/ingest/:sourceId` with a per-person source token. Payload shape is the plugin's
business; it normalizes to Observations.

### Google (Dec 2026)
The main OAuth client (`GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`, redirect `${NODE_URL}/auth/google/callback`) does
sign-in and the sources. Each service is its own source with its own connect and disconnect, but a person has one Google
account (`core/google.js`, kv `google:acct:<personId>`, tokens sealed with `TOKEN_KEY` by `core/secrets.js`).
Incremental auth (`include_granted_scopes`): adding a service later keeps the others.
- **OAuth clients are data** (`CLIENTS` in `core/google.js`; a service names its client in `SERVICES`). Gmail's scope is
  "restricted" at Google (a security assessment), Calendar's and Contacts' are "sensitive", and Google verifies an OAuth
  app as a whole. So Gmail can have a client of its own in a second Google Cloud project
  (`GOOGLE_GMAIL_CLIENT_ID`/`_SECRET`): the main client then never asks for Gmail and can be verified for Calendar and
  Contacts alone, and Gmail keeps working unverified (its own consent, its own token in kv `google:acct.gmail:<personId>`,
  its own "Google hasn't verified this app" screen, the 100-user cap of an unverified project). Unset → Gmail asks on the
  main client. `ctx.google.api(personId, url, { service })` picks the token. One Google account per person still: the
  second client must come back with the same Google id (`login_hint` steers it), else it is refused.
- **Two trips.** "Connect Google" for services on two clients: the main consent, then `/auth/google/next?state=…` ("One
  more step: Gmail": what it reads, Google's warning screen and how to pass it, "Not now"), then Gmail's consent. The
  first trip's state carries `next`; the second state carries `carry` (what connected so far) for the banner in the app.
  The page is not under `/app`, so in the Android shell it stays in the system browser like Google's pages.
- **A grant that is gone** (taken back at Google, or Gmail moved to its own client after someone connected it): the
  service's state has `reconnect: true` and its row has "Connect … again". Nothing is deleted.
- `GOOGLE_SERVICES` limits the services a node offers (the first verification video uses `calendar,contacts`).
  `docs/google-verification/` holds the verification kit; `deploy/deploy.sh --staging` the staging node.
- **Read only at connect, write at the first tap** (18 Dec 2026). A service's `scopes` in `SERVICES` are read scopes;
  `write` lists the scopes of which any one allows its write, and `writeScope` is the one the app asks for.
  `ctx.google.canWrite(personId, service)` says whether the grant holds one. "Add to Google Calendar" and "Save to my
  Google contacts" without it: `POST /api/app/google/write { service, ret }` → Google asks for that one scope
  (incremental auth keeps the rest) → `/app?google_write=<service>#<ret>`, or `google_write_missed` when the box was
  not ticked. That trip never connects, re-polls or disconnects a source, and it refuses another Google account. The
  write itself still needs a tap after it. Google cannot narrow a grant in place: only "Disconnect all of Google" and a
  new connect takes a write scope back.
- `googleCalendar` (`calendar.events.readonly` + `calendar.calendarlist.readonly`; write with `calendar.events.owned`.
  A grant from before 18 Dec 2026 holds `calendar.events` and still counts, for read and write: `SERVICES.calendar.also`
  and `write`): read events of the calendars shown in Google; write one event on a tap ("Add to Google Calendar" after a
  yes). No invitation mail and no guests: the route passes only title, time, place and description. Without the write
  scope the sheet also has a link that opens the event, filled in, in Google Calendar (no permission, no API call).
  Both writes leave a note on their card with a link to the thing in Google.
- `googleContacts` (`contacts.readonly`; write with `contacts`, which older grants hold): every contact with an
  email/phone → the owner's address book (`contacts`, so contactJoined works); starred and labelled ones (setting
  `which`) → shadows via `ctx.identities.ingestContacts`; the rest only attach ids to people the owner already has
  (`create: false`). Write: "Save to my Google contacts" on a friend.
  Why not a shadow for every contact: an address book of thousands would bury the People list.
- `googleGmail` (`gmail.readonly`): the same mail and parsers as `gmailRsvp` (`eventsFromMessages`), fetched through
  the Gmail API. `gmailRsvp` (app password over IMAP) stays as the way without Google.
- UI: one "Connect Google" button asks for every service not yet on; "Add only some Google services" asks for the
  ticked ones. Google's consent screen lets people untick boxes: only services whose scopes all came back connect.
- Sign in with Google: finds the person by their `google` identity, else by a verified email; else makes an account (with
  the invite, if any). Ends in the email sign-in's claim code (`/app?claim=CODE`). The picture becomes `avatar_url` unless
  `avatar_source` is `custom`. Sign-in alone keeps no token.
- Disconnect is the generic one (below), with the row kept off so its settings stay for the next connect. The last Google
  service of a client off → that client's token is revoked at Google. `/privacy` says all of this in plain words.

### Disconnect (every source, Dec 2026)
Every connected source has a Disconnect (a webhook: Delete), with a confirm step in the app. `DELETE /api/manage/sources/:id`
→ `ctx.sources.disconnect` → `purge`: it stops the source, deletes its config (and any token in it), its delivery log, and
what it brought in:
- observations: this config's (`observations.source_config_id`), and this source's rows about me or that I own;
- identities it recorded (my own, and the ones it saw for people in my world), and its address-book rows;
- its kv state, by the convention `<sourceId>:<personId>:*`;
- the shadows it alone made: still a shadow, made by this source for me, and held by nothing else (no identity or
  observation from another source, in none of my circles, no invite made from them, no per-person policy). The rest stay.
- what its data led to (`ctx.erase.derived`): the opportunities this source's data set off, with their decisions and
  nudges (also the friend's nudge), and the LLM traces of the source's own reads (`llm_traces.process = source:<id>`).
  An opportunity knows where it came from by `opportunities.origin` = `{ sourceId, personId, ownerId, configId }`, set
  when a trigger fires on an observation (`core/observations.js` fire) and by sources that add opportunities themselves
  (opjack, matrix). What stays until the account is deleted, because it cannot be tied to one source: opportunities
  that another person's or another source's observation set off (cron triggers too: no origin), rows from before
  `origin` (18 Dec 2026), the chat, and the home summary's traces. `/privacy` says so.

A source a person has several of (webhooks) deletes only that config's observations while others of it remain.
The app's own source (`opportuneApp`) is the sign-in, so it has no Disconnect. The Google sources go through
`core/google.js`, which also revokes the token when the last one goes.

### Delete my account (Dec 2026)
`core/erase.js` (`ctx.erase.person(id, { by })`), reached three ways: Settings → You → "Delete my account" in the app
(`POST /api/app/me/delete { confirm }`; the confirm step is the person's name, typed), the admin page's Delete button
(`POST /api/admin/people/:id/delete`, `ADMIN_TOKEN`), and `/gone` from a friend's node. After it, no table holds the
person's id: `tests/erase.test.js` fills every table and scans every table and column.
- **Who.** The person's row, the alias rows of merged shadows that point at them or were their shadows, and their own
  shadows. A shadow of theirs that someone else also has an edge to stays, under that owner.
- **Before the rows go** (a member only): other nodes are told (below), Google's tokens are revoked on every OAuth
  client, each plugin's `erase(ctx, person)` and each `ctx.erase.register(name, fn)` runs (feedback reports are files),
  and the person leaves their household (one member left: it ends).
- **The rows**, in one transaction: sources and tokens, identities, observations, address book, places, blocks, circles,
  links, invites they made, chat, query log, deliveries, LLM traces and the system prompts only their traces used, the
  waitlist row with their email, and every kv row whose key or value holds one of their ids or the id of one of their
  rows (a list shared by several people loses only their items). Both directions of every edge. Every opportunity they
  are in (participants, primary, evidence or caps), with the decisions and nudges it led to for anyone. `llm_usage`
  keeps its counts with `person_id` null.
- **A friend's record of them.** Rule: none of it is kept (owned identities, owner-scoped observations, the merged
  shadow's alias). If the friend's own source still has them (an address book, a guest list), its next read makes a new
  shadow for that friend from the friend's data alone, as for anyone who never joined. The friend's `contacts` rows (a
  name with an email or phone) are the friend's data and stay.
- **The last step is a scan** of every table and column for the ids of the person and their aliases. What it finds (a
  table with no rule yet, an id inside someone else's JSON) has the id replaced by `deleted`, and the report lists it
  under `scrubbed`. A new table whose rows carry a person id therefore needs no code here, only a rule if its rows
  should go rather than be scrubbed.
- **What stays**: text in a friend's own rows that names them (no id to find it by), the server log, and a copy on a
  node that could not be reached. `/privacy` ("How to delete") says all of this in plain words.
- **Remote people.** `/gone` erases this node's copy of a remote person. A remote person left with no edge to anyone
  here is erased too (`by: 'orphan'`).
- The log line has the id and counts, never the name. Event: `person:erased` `{ id, by, kind }`.

### Webhooks (Dec 2026)
`sources/webhook`, manifest `multiple: true`: a person makes any number of endpoints (`ctx.sources.add`), one per upstream
(Zapier, Home Assistant, a phone Shortcut, a script), each a `source_configs` row with a name, tags and its own secret
URL (`/ingest/webhook/<token>`). Tags (and the endpoint's name, `data.webhook`) go on everything it brings in.
- Body in our shape (one observation, an array, or `{ observations }`; kinds location, event, status, intent, motion,
  mention): validated, about the owner, `dedupeKey` scoped to the endpoint. A bad item rejects the POST with a 400.
- Any other JSON: stored as it came, as one `raw` observation (the body in `raw`). With "Read it with AI" on, an LLM
  (`WEBHOOK_LLM_MODEL`, default Sonnet) turns it into `mention`/`intent` observations after the raw row is stored, at
  most `LLM_PER_HOUR` (30) per endpoint. The trace (prompt version + hash, model, input, raw output, kept count, or why
  it skipped) goes on the delivery row.
- Every POST to any ingest URL is a delivery (`source_deliveries`, the last 20 per config): when, ok or the error, how
  many observations, the body cut to 4 KB, any trace. The app shows the last few per webhook.
- UI: list, make, rename and change tags, "New URL" (rotate: the old URL stops at once), Delete; last deliveries.
- Not yet: a webhook can't bring in other people (contacts → shadows) or observations about them.

### Partiful, and tools on the member's own machine (Dec 2026)
`sources/partiful`. Read only: the node's client (`client.js`) calls only `get*` functions and Firestore GETs, because
Partiful writes (RSVP, invite, comment, edit) notify real people. Two ways in, one snapshot shape (`snapshot.js`):
- **push**: pairtaifail runs on the member's machine, signed in to Partiful there, and POSTs
  `{ source: 'pairtaifail', version: 1, me: { uid }, events: [event + guests] }` to the ingest URL
  (`partiful push <url> --every 60`). The Partiful login never leaves their machine.
- **poll**: the member pastes their Partiful refresh token. It is sealed with `TOKEN_KEY` at once (the setup step's
  `parse`); the node reads every 2 hours (upcoming events, and past ones from the last 60 days, with guest lists) and
  stores a rotated token sealed again.

Out of a snapshot: my events → event observations for me (`dedupeKey partiful:<id>`, url `partiful.com/e/<id>` like
`gmailRsvp`'s, attendees = people going, maybe or hosting). Guests → `ingestContacts` with `partifulUserId` (+ their
Twitter handle): the guests I share 2+ events with become shadows by default (setting `which`: 2+, everyone, or only
people I already have); the rest only attach to people I have. A guest's place on upcoming events → an event observation
under them, scoped to me. My own `partifulUserId` → my own identity: verified on poll, unverified on push (a push can
claim any id). A verified one merges shadows that other members made from their guest lists.

**MapperWrapper** (`sources/mapperWrapper`) is the background-location sensor for iPhone users with no app: the push
carries the owner's own phone (`isSelf`, Google's last report for the signed-in account), which becomes the owner's
location. A self fix older than the owner's latest location from any source is dropped (Google's report can lag).

Both tools live in their own repos under one GitHub org, set with `TOOLS_ORG` (`core/tools.js`); a source names its tool
(`tool: 'pairtaifail'`) and the app links to it. Unset → no link. The tools are unofficial clients: each user signs in
with their own account and takes that risk (each README says so).

### Trigger (plugin)
Deterministic. Runs on observation insert (`on: ['location']`) or cron.
Emits `Opportunity { kind, participants, evidence: Observation[], expiresAt, effort?, score? }`.
Triggers prefilter friends with the told person's circle policy (`ctx.circles.friendsFor`), dropping only `never`.
No LLM calls in triggers. v1 triggers: `nearby`, `coAttendance`, `porchlightProximity` (per household, see Households), `callMe`,
`eventInterest` (one candidate for each event the person said yes to and is not away for; the Judge decides and writes, and may not
invent a reason: see the header of `triggers/eventInterest/index.js`, `core/away.js`, `core/events.js`).

**Drive-by isn't drop-in, but cars exist.** A fix is "in a vehicle" when its speed is >= 5 m/s or the
phone's motion state in force (within 10 min) is driving/transit (`core/motion.js`). `nearby` never fires
on such a fix, for either side. `porchlightProximity`, for A near F's home:
- A in a vehicle → nothing, unless A's private `travel` toward F is >= 2 (someone who would happily drive to
  F is plausibly doing exactly that) → fire now, evidence `arrivedBy: 'car'`, summary says "in a car".
- A out of the vehicle but in one within the last 10 min → fire once A has dwelt: 2 fixes over 3 minutes,
  inside the radius, none in a vehicle → evidence `arrivedBy: 'car'`, summary says "just parked".
- A on foot with no recent vehicle → fire on the first fix, as before.
The travel number never leaves A's node; only the fact of the car does. Evidence never carries coordinates.

### Judge
One LLM call per Opportunity, with: the opportunity, each participant's policy
and relationship (filtered: never pass A's `travel` into B's context), the person's own circles for each other
participant and the resolved circle policy (never the other side's circles), recent
nudges (dedupe), time/quiet hours. Returns `suppress | nudge(to, text, actions) |
ask(agentOf(B), query) then nudge`. This is where "worth a buzz?" lives.
Quiet hours hold rather than drop: an opportunity for one person that is still live when
quiet hours end waits for that time (`opportunities.not_before`), and a source can set
`notBefore` itself (an ask about tomorrow waits for 5pm). Cron releases held ones each minute.

Every LLM reads time on the person's own clock, with the weekday (`core/time.js`:
`localizeDates`, `llmClock`), never UTC, and writes times back with the local offset, which
code turns into UTC for storage. `core/llm.js` logs a warning if a UTC timestamp reaches a prompt.

### Query (the inter-agent primitive, local and federated)
```
POST /q   { from, to, kind, text, window?, context?, nonce, sig }
kind ∈ availability | dropin | plans | whereabouts | freeform
→ { answer: 'yes'|'likely'|'unlikely'|'no'|'unsupported', text?, confidence,
    reason?, revealed: {...}, suggest?: PluginRef }
```
`kind` is a **permission class**, not a parser hint: grants, rate limits, and the
audit log attach to it, and fan-outs (whosAround) aggregate the structured `answer`
without an LLM. `text` is the freeform ask the answering LLM actually reads.
`freeform` is allowed but gated at the most restrictive class the asker holds.
Some kinds answer deterministically with no LLM (porchlight status, trusted-tier plans).
Answered by `to`'s Agent with `to`'s observations + policy + relationship(to→from).
Rate-limited per (from,to,kind). Whether a human is pinged (veto flow) is `to`'s policy.
Locally this is a function call; across nodes it's the same shape over HTTPS.

### Agent
LLM with tools, two faces:
- **owner-facing** (chat): read own observations, record intent, set porchlight,
  edit relationships, run `whosAround(window)` (fan-out of `availability` queries),
  draft texts for off-system friends.
- **friend-facing** (answerer): answer a Query under policy. Must only reveal what
  `revealed` policy allows. Prompt includes the relationship note and grants.

### Nudge / Channel
`Nudge { to, text, actions: [{label, cb}], decisionId, expiresAt }`.
Channels are plugins (`channels/*`): native push (FCM, the Android app), Web Push (browser or Home Screen app),
WhatsApp (Meta's Cloud API), Telegram, email. Each reaches a person through own identities of its kind.
Every nudge records yes/veto/ignore → feeds trust graduation and dedupe.

**Channel order** (`core/channels.js`, 2026-12-18). Default: app push → Web Push → WhatsApp → Telegram → (SMS) → email.
A nudge goes to the first channel that delivers; a channel that throws (not set up, dead token, closed window with no
template) passes it on. Each person can reorder, turn channels off, and choose whether an **urgent** nudge also goes to
the next channel (`urgentTwo`, on by default). Urgent = the opportunity kind is in `URGENT_KINDS` (`messageElevation`)
or an evidence item says `urgent: true`. Prefs live in kv `channels:<personId>`; Settings → "Where nudges reach you".
- **No SMS for now** (Malcolm 2026-12-18: the Twilio number is not carrier-registered). `sms` already has its place in
  the order and a label; a `channels/sms` plugin is all it takes.
- **Web Push**: the service worker (`web/sw.js`, served at `/sw.js`) only shows pushes and opens the app on a tap; an
  action button opens `/app?nudge=<id>&act=<key>` and the app answers with its own token. The worker holds no token.
  One subscription per device (`webpush` identities), all of them get each nudge. iPhone needs a Home Screen install
  (iOS 16.4+): the app shows a guide.
- **WhatsApp**: linking is a message from the person ("link CODE" via a wa.me link), so WhatsApp proves the number;
  the number also becomes their verified phone if no one holds it. Inside 24 hours of their last message: reply buttons.
  Outside: the one approved utility template (`opportune_nudge`, `channels/whatsapp/README.md`); a reply opens the
  window and the nudge comes back with buttons. "stop" unlinks.

### Decision + Review (day one, non-negotiable)
Every Judge output is a `Decision { personId, opportunityId, verdict:
'suppress'|'nudge'|'ask', reasoning, nudgeId?, rating?: 'good'|'bad', ratingNote? }`.
**Suppressions are logged too.** Review surfaces:
- every nudge carries a "shouldn't have bugged me" action
- the daily digest lists what it stayed quiet about ("I skipped 3 things: ...") with
  "should have told me" actions — this is also what builds trust, you see it working
- `/review` in Telegram and a Decisions tab in the app for the full log
Ratings feed back as per-person few-shot examples in the Judge prompt, per-friend
and per-kind thresholds, and trust graduation (autoYesDropin offers).

## 4. Federation

Spirit: run your own node, or sign up on Malcolm's. Same protocol either way.

- Each person has an Ed25519 keypair (node holds it; you can export).
- **Invite** = one-time code embedding `{ inviterId, inviterNode, inviterPubkey,
  expires }` (the inviter's circle for the joiner stays on the inviter's node). Accepting it: joiner's node POSTs `/friend/accept` with
  joiner's pubkey, signed. Both store the edge. The code is dead after one use
  (Michael's point: a leaked card does nothing).
- Requests between nodes are signed (HTTP signature over body+nonce+timestamp).
  No DH needed for v1 since we only sign, not encrypt; TLS handles transport.
  Encryption of payloads is a later add if someone wants a node they don't trust.
- Endpoints: `/.well-known/opportune` (node info + **capabilities**: sources,
  triggers, query kinds it runs, each with a repo/ref pointer), `/friend/accept`,
  `/q` (query), `/nudge` (deliver a nudge to a person on this node, e.g. "A asked, I
  said likely, veto?"), `/observe` (optional push of granted observations, e.g.
  trusted-tier live location, instead of making them poll), `/suggest` (see below),
  `/gone` (below).
- **`/gone`: a person deleted their account** (Dec 2026). Their node POSTs `{ id }` to each node where they have a
  friend, signed with their key (so before the key is deleted). The receiving node erases its copy of them: the remote
  person row, both edges, their place in circles, what they pushed, the opportunities they are in. Only a remote person,
  and only about themself. **The gap:** one try, 8 s, no retry (the key is gone afterwards). A node that is down, or
  that runs code from before `/gone` (404), keeps its copy: the name, the public key and the edge. The app tells the
  person which node did not answer. A later fix would be a signed, dated "gone" note that the old node keeps and
  replays, or that other nodes fetch.
- **Self-transcendence.** A node that gets a `/q` it can't answer returns
  `unsupported` + `suggest: { plugin, repo, setup }`. The receiving node promotes it to
  the person as a nudge: "Jess's agent wanted your evening plans. Paste an ICS URL and
  it can answer." A node may also `/suggest` unprompted ("we support tweets, want it?").
  On a shared node the action is a setup step; on a self-hosted node it's a plugin
  install from the pointed-at repo. Plugins are self-describing (manifest = name,
  setup steps, kinds provided) so a node can render the offer without the code.
  The capability list also lets the Judge avoid asking a friend's node the impossible.
- **Push across nodes.** The native app is bound to one FCM project. Self-hosted nodes
  either run their own build, use a push relay operated by the app publisher
  (`POST /relay { token, payload }`), or UnifiedPush. Tonight: Malcolm's Firebase.
- Rate limits enforced by the answering node. Asymmetric capabilities between nodes
  are fine and expected; the protocol only promises "ask and get a policy-shaped answer".

Malcolm's secretary (aichatbutgoodtho) becomes either a Source (its Android app
POSTs location to opportune too) or a whole node answering `/q` for Malcolm with
richer context. Start with Source.

## 5. Onboarding (Telegram or app, same flow)

Target: under 3 minutes, no decisions you can't change later. The native app runs the
same steps as the bot; whichever you start in, the other is a setup step.

1. Open invite link → bot `/start <code>`. Both edges created; each side in its own default
   circle (the inviter may have picked another circle for the joiner). "Jess invited you, so the two of you are connected."
2. "What should I call you? Where's home?" (share location once, or type address)
3. "Pick what to hook up. Each is one step." Inline buttons:
   - Calendar: paste ICS URL(s) (no OAuth)
   - Location: install Overland (iOS) / OwnTracks / our Android app, here's your URL+token
   - Events: Gmail app password (no GCP OAuth) or forward Partiful/Luma mails to an address
   - Tweets: your handle
   - Maps sharing: desktop grabber (Malcolm-tier for now)
4. "Who do you want to see more of?" → names → one invite link each.
5. "Drop-ins: open evenings? weekends? ask me each time?" → porchlight default.
6. "I'll stay quiet unless something's worth it. Say 'who's around' anytime."

Michael's trust-graduation: the first time the agent would auto-answer a dropin
it asks instead; after N yeses for that friend it offers `autoYesDropin`.

### Getting the app, and signing in on a second device (Dec 2026)

- **`/get`** (`site/get.html`, `web/get.js`): Android (an APK with a QR code), iPhone (the Home Screen web app now,
  TestFlight later), any browser, then the power-user tools. The tool cards (MapperWrapper, pairtaifail) have links
  only when `TOOLS_ORG` is set; webhooks are always there (they are in the app). The visitor's own phone goes first.
- **Android releases are not in git or the deploy.** `scripts/release-android.sh [host]` builds the APK and puts it
  with a `release.json` in `<DOWNLOADS_DIR>/android/` (default `data/downloads`, which the deploy keeps). The node
  serves the newest at `/download/android/opportune.apk`, to signed-in people only: `/get` and the update check send
  the person's token and get that URL with a ticket (`?t=`, an HMAC of its expiry, 30 minutes). The QR code and the
  update banner carry the ticket, because the phone's browser that opens them often has no session. No ticket and no
  token → a redirect to `/get`, which says to sign in.
- **Update check**: inside the Android shell, the web app reads `GET /app/android/latest` (with its token) and compares its
  `versionCode` with `getDeviceInfo().versionCode`. A newer one → a banner on Home until it is installed or closed
  for that version. No native change was needed. An update installs only over an APK with the same signing key.
- **Sign-in hand-off**: a signed-in device makes a one-time code (`POST /api/app/handoff`, 10 minutes, the same
  `applink:<CODE>` record and `/app/claim` as the emailed codes). The other device's sign-in has "I'm signed in
  somewhere else" with a Paste button. The case it is for: the iPhone Home Screen app has its own storage, so it
  opens signed out; its sign-in opens on this choice. A code is made only on a tap. `/app/claim` allows 20 wrong
  codes per address in 10 minutes (Express trusts the local Caddy for the address). Google sign-in is not the
  answer there: from a Home Screen app, the trip to Google does not reliably come back into the app.

## 6. Pipeline, concretely

```
POST /ingest/:source  →  source.ingest  →  insert Observation(s)
                                               │
                              triggers subscribed to kind run synchronously
                                               │
                                        Opportunity rows
                                               │
                       judge worker (queue): dedupe, policy, LLM  →  Nudge rows
                                               │
                                     channel delivers; callbacks update Nudge
cron: */10 poll sources with poll()   ·   daily 09:00 digest   ·   weekly interview
      ·   routine-coincidence (daily, needs history)   ·   standing-slot finder (weekly)
```

Five triggers total (location change, calendar/RSVP change, inbound query, inbound
chat, cron). The LLM is only ever invoked downstream of one of these.

## 7. Stack

- Node 22, ES modules, no semicolons (house style). SQLite via better-sqlite3 for v1;
  schema is plain enough to move to Postgres.
- grammY for Telegram. @anthropic-ai/sdk for Judge/Agent.
- Plugins = directories under `sources/`, `triggers/`, `channels/`, `queries/`,
  each exporting a manifest. Discovered at boot. Addons built by subagents land here.
- `apps/android` from day one, lifted from the secretary (LocationService.kt,
  ApiClient.kt, FCMService.kt, NotificationActionReceiver.kt). It is three things:
  location source → `/ingest/location`, push channel with yes/veto notification
  actions, and a minimal UI (nudges, porchlight toggle, decisions review). iOS via
  TestFlight later; Overland covers iOS location meanwhile. Desktop grabber for Maps cookies.
- Gmail: app password + IMAP for v1. Own GCP project + OAuth as an addon later.
  No Pipedream: it adds a hosted dependency that doesn't federate.

## 8. Build order tonight

Core (serial, one agent):
1. schema + Person/Relationship/Policy/Observation/Place
2. plugin loader + Source interface + `/ingest/:source`
3. sources: `icsCalendar`, `locationPost` (OwnTracks/Overland/android compatible)
4. triggers: `nearby`, `coAttendance`
5. Judge + Decision log (incl. suppressions) + Nudge + Telegram channel with
   yes/veto/rate callbacks + daily digest with "should have told me"
6. Query `/q` local + `availability` kind + `whosAround` fan-out
7. Telegram onboarding flow + invites
8. federation shape: keypairs, signed `/q`, `/friend/accept`, `/.well-known` with
   capabilities, `unsupported`+`suggest` path (can be local-only but with the right
   signatures and shapes from day 1)
9. Android app: location POST + FCM channel + nudge/veto/rate (parallel with 5–8)

Addons (parallel, subagents, each a self-contained plugin dir + setup steps):
- `sources/gmailRsvp` (IMAP + Partiful/Luma/Eventbrite parsers → event observations w/ attendees)
- `sources/mapsSharing` (desktop cookie grabber + locationsharinglib poller)
- `sources/tweets` (community archive)
- `sources/beeper` / matrix (Malcolm-only)
- `triggers/porchlightProximity` + `queries/dropin` with veto flow
- `triggers/eventInterest`
- `triggers/standingSlot` (cron)
- `apps/android` UI polish (porchlight toggle, decisions tab) once core channel works
- `web/map` trusted-tier live map + plans view
