# Writing an opportune plugin

A plugin is a directory with an `index.js` whose default export is a manifest object.
The loader (`core/plugins.js`) picks up every `sources/*`, `triggers/*`, `channels/*`,
`queries/*` directory at boot. Drop a `.disabled` file in a dir to skip it. Plugins may
have their own `package.json` deps (add them to the root package.json for now).

House style: ES modules, 2 spaces, single quotes, **no semicolons**, `.js` on imports.

Every plugin function receives `ctx` first:

| ctx member | what |
|---|---|
| `ctx.db` | sqlite wrapper: `get/all/run/insert/kvGet/kvSet` (see `core/db.js`) |
| `ctx.people` | `get(id)`, `all()`, `create({displayName, tz})`, `update(id, patch)`, `setProfile(id, {story, dropinNote})` (trimmed, clamped to `STORY_MAX`/`DROPIN_NOTE_MAX`, `''` clears), `identify(channel, externalId)`, `bind(personId, channel, externalId, meta, {verified = true})` (pass `verified: false` for a value the person only typed in), `identities(id)` (own identities; rows have `channel/external_id` and `kind/value/verified`), `addContacts(ownerId, [{name, emails, phones}], {sourceId})`, `contactName(ownerId, {email})`, `ownersWithContact('email', v)`, `friendsOf(id)` (outgoing edges), `connections(id)` (either direction, with `.outgoing`/`.incoming`), `rel(from,to)` (has `.effectiveGrants`, `.policy` = my per-person override, `.travel` resolved through circles), `setRel(from, to, patch)` (tier/note/grants/via/vouch, `circles: [ids, keys or names]`, `policy`, `travel`; a new edge lands in the owner's default circle), `mutual(a,b)`, `home(id)`, `places(id)`, `addPlace` (name `'home'` also sets `home_place_id`), `invite(id, {inviteeName, circle, tier, shadowId, ...})` (`shadowId`: my shadow this one-time link is for; accepting it merges them), `peekInvite(code)`, `acceptInvite(code, joinerId)`, `policy(id)`, `nodeUrl` |
| `ctx.identities` | who is who across channels and sources (`core/identities.js`). `upsert(personId, kind, value, {verified, sourceId, ownerId, meta})` (own: no `ownerId`; owned: the owner whose source saw it), `get`, `of(personId, {ownerId, all})`, `personFor(kind, value, {verified})`, `ownedBy(ownerId, kind, value)` (null when several share it), `ownedAll`, `remove`, `resolveContact(owner, contact, {sourceId})`, `ingestContacts(owner, contacts, {sourceId, observations})`, `makeShadow`, `merge(shadowId, realId, {by})`, `matchShadows(realId)`, `isShadow(p)`, `norm(kind, value)`. See "People from your sources" below |
| `ctx.households` | people who share one porchlight (`core/households.js`): `of(personId)` → `{id, name, label, members}` \| null, `memberIds(personId)` (the person first; just them when in none), `keyOf(personId)` (household id, else the person's id), `sameHousehold(a, b)`, `propose(from, to)`, `respond(reqId, byId, yes)`, `link(a, b)`, `leave(id)`, `rename(id, name)`. Use `queries/dropin/porchlight.js` `porchlight(ctx, person)` and `homePresence(ctx, id)` for the household's light and presence |
| `ctx.blocks` | scheduled porchlight / call me blocks (`core/blocks.js`): `create(personId, {kind, state?, date? \| days?, start, end, note?}, {origin})`, `update`, `remove`, `skip(personId, id, date, skip)`, `except(personId, id, date, {start?, end?, note?})`, `list(personId)` (household porchlight blocks too), `occurrences(personId, {from, to, kinds, household})` (blocks and calendar keyword events, one shape), `shared(personId)` (what friends may see), `tick()` (cron). A live block is a plain `status`/`callme` observation from source `schedule` with `data.block` |
| `ctx.circles` | a person's private circles of friends and their nudge policy (`core/circles.js`): `list(owner)`, `of(owner, friend)`, `set(owner, friend, refs)`, `resolve(owner, friend, {kind, effort})` → `{verdict: 'nudge'\|'feed-only'\|'never', circles, source, travel}`, `allows(owner, friend, kind)`, `friendsFor(owner, kind, friends?)` (drops `never`, most eager first), `travel(owner, friend)` |
| `ctx.observations` | `ingest(personId, sourceId, obs[], {ownerId})`, `latest(personId, kind, {within, activeOnly, viewer, includeFuture})` (a `status`/`callme` row that starts later is not latest until it starts), `upcoming(personId, kind)`, `cancelUpcoming(ids, kind)`, `releaseStarted()` (cron), `recent(personId, {kinds, since, limit, viewer})`, `eventsIn(personId, startIso, endIso, {viewer})`. Rows with `owner_id` (an owner's source's view of someone else) are left out unless `viewer` is that owner; see "Owner scope" below |
| `ctx.query` | `ask({from,to,kind,text,window})`, `fanout(from, {...})` |
| `ctx.nudges` | `send(personId, {text, actions, decisionId}, {from})` (`from`: the local person it's on behalf of; signs the request when the target is remote), `respond(nudgeId, actionKey)` |
| `ctx.judge` | `rate(decisionId, 'good'|'bad', note)`, `reviewable(personId, since?, {limit, verdict})` (decisions safe to show the person; relationship gates excluded) |
| `ctx.llm` | `complete({system,messages})`, `json({...})`, `agent({system,messages,tools})`; `ctx.llm.enabled` |
| `ctx.google` | the person's Google account (`core/google.js`): `api(personId, url, {method, query, body})` (JSON, refreshes the token, throws with `.status`), `account(personId)` (no tokens), `config()` → `{enabled, missing}`, `disconnect(personId, services)`. A Google source sets `google: '<service>'` in its manifest and `setup: []` (it connects through Connect Google, never the generic form); add its scopes to `SERVICES` |
| `ctx.sources` | `forPerson(id)`, `connect(personId, sourceId, config)` (one per source), `add(...)` (a new one each time, for `multiple` sources), `setConfig(id, config)`, `rotate(id)` (new URL), `ingestUrl(sourceConfig)`, `deliveries(id)`, `updateDelivery(id, {trace, ...})`, `disconnect(personId, id, {keep})`, `purge(personId, sourceId, {configId, all})` (see Disconnect below) |
| `ctx.erase` | `person(id, {by})` deletes a person from this node ("Delete my account", `core/erase.js`), `derived(personId, sourceId)` (Disconnect's part for opportunities), `register(name, fn(person))` for data outside the database, `scan(ids)` → every table and column that holds an id |
| `ctx.geo` | `distanceM(a,b)`, `fmtDistance`, `minutesAgo` |
| `ctx.events` | EventEmitter: `nudge:response`, `query:answered`, `federation:suggest`, `identity:bound` {personId, kind, value, channel, externalId} (own identities only), `person:merged` {shadowId, realId, by: 'invite'\|'match'\|'owner', owners}, `contacts:added`, `person:erased` {id, by, kind} (the rows are gone when it fires) |
| `ctx.plugins` | all loaded manifests by kind and id |
| `ctx.log(name)` | logger |

## Observation (what sources produce, what triggers consume)

```js
{ kind, at, until?, data, raw?, dedupeKey? }
kind: 'location' { lat, lng, acc?, speed?, placeId?, placeName? }
      'event'    { title, start?, end?, location?, attendees?: [{name, email}], url?, provider, busy? }
      'status'   { porchlight: 'open'|'closed'|'ask', note? }   // `until` matters; no note → people.dropin_note shows instead. The household's light: newest started row of any member
      'callme'   { on, note? }                                  // with `until`; per person. `at` later than now = scheduled (both kinds): fires when it starts
      'intent'   { text, kind?, window?, people? }
      'motion'   { state: 'still'|'walking'|'driving'|'transit' }
      'mention'  { text, inferredPlace?, inferredWindow?, provider }   // tweets, chat
```
Core adds `id, person_id, source_id, created_at`. If `dedupeKey` is set, re-ingesting the
same key updates in place and only fires triggers if `data` changed. **Use dedupeKey for
anything polled** (events: `uid@start`; tweets: tweet id).

## Source

```js
export default {
  id: 'gmailRsvp', name: 'Event emails (Gmail)', description: '...', repo: 'https://...',
  kinds: ['event'],
  intervalMin: 20,                        // for poll()
  tool?: 'pairtaifail',                   // a power-user tool on the member's machine (core/tools.js); the app links to TOOLS_ORG/<repo>
  ingestHelp?: 'In X, set Y to this URL.', // shown above the ingest URL's Copy button (a choice step's `instructions` win)
  setup: [                                // rendered by onboarding, stored in config
    { key: 'email', type: 'text', label: 'Gmail address' },
    { key: 'appPassword', type: 'secret', label: 'App password (myaccount.google.com/apppasswords)' },
    { key: 'app', type: 'choice', label: '...', choices: [...], instructions: { choice: 'text' } },
  ],
  multiple?: true,                        // a person can have several (sources/webhook): each is its own config + URL
  async init?(ctx) {},                                        // once at boot
  async poll?(ctx, person, config, lastPollIso, { sc }) → Observation[],
  async ingest?(ctx, person, config, body, req, meta) → Observation[],   // POST /ingest/:id/:token
  async erase?(ctx, person) {},                               // "Delete my account": end what lives outside this database (any plugin kind may have it)
}
```
`meta` = `{ sc, delivery, after }`. Every POST is logged as a delivery (`source_deliveries`, the last 20 per config) that
the person can see. Set `delivery.trace` for an LLM step you ran inline, or set `meta.after = () => …` for a slow step
(an LLM read) that core starts once your returned observations are stored, after the sender has its answer. That step
records its own trace with `ctx.sources.updateDelivery(delivery.id, { trace })` (`sources/webhook` is the worked example).

**Disconnect.** Every source gets one for free (`ctx.sources.disconnect` → `purge`): your config, your observations
(by config, and by source id about the person or owned by them), identities and `contacts` rows recorded with your
source id, kv keys named `<sourceId>:<personId>:*` (name your cursors that way), and the shadows your source alone made
(`onboarding.via` = your source id, with nothing else holding them). Record everything with your source id and it all goes.
The opportunities your observations set off go too, with their decisions and nudges: core marks each one with
`origin: { sourceId, personId, ownerId, configId }` when a trigger fires on your observation. A source that calls
`ctx.opportunities.add` itself sets `origin: { sourceId: '<your id>', personId }` (see `sources/opjack`).

**Delete my account.** `ctx.erase.person` (`core/erase.js`) deletes everything in the database that carries the person's
id, in any table, and every kv row whose key or value holds it. Any plugin (source, channel, trigger, query) may add
`async erase(ctx, person)`: it runs before the rows go, while the config and tokens still exist. Use it only for what
lives outside this database: a session at a remote service to end, a file. Keep person ids in your kv keys or values
(`<sourceId>:<personId>:…`) and you need no hook.
### People from your sources (shadows)

Many sources see people who are not the owner: Maps contacts, Google contacts, Partiful guests, tweeters. Do not
create people yourself. Hand each one to core, which finds the existing person or makes a **shadow** (a friend not on
opportune, in none of the owner's circles: feed only) and merges it into the real person when they join:

```js
const r = await ctx.identities.ingestContacts(owner, contacts.map(c => ({
  name: c.fullName, nickname: c.nick, pictureUrl: c.photo,
  ids: [{ kind: 'googleContactId', value: c.id }, ...c.emails.map(value => ({ kind: 'email', value })), ...],
  note: 'in your Google contacts',          // the owner's note on a new shadow's edge
})), {
  sourceId: 'googleContacts',
  observations: (person, contact) => [],    // what to ingest under that person's id (optional)
})
// r: { ingested, skipped, created: [names], matched: [names], people: [{ person, created }] }
```
or one at a time with `ctx.identities.resolveContact(owner, contact, { sourceId })` → `{ person, created }`.
Emails, phones and `partifulUserId` are `MERGE_KINDS`: a member who *verified* one (a sign-in link; a Partiful id the node
read with their own token) merges the shadows that carry it. Pass `verified: true` only for proof like that.
Pass `create: false` (to either) for contacts that should only attach to people the owner already has: no new shadow, no
new edge (`sources/googleContacts` does this for contacts that are not starred or labelled).
Put a stable id from your service in `ids` (its own `kind`), not only email/phone: it is how the same contact is found
again after a rename, and it keeps two contacts with one shared landline apart. Emails and phones from a source are
never treated as verified; only an identity the person proved themself (`ctx.people.bind`, default `verified: true`)
merges a shadow. `sources/mapsSharing` is the worked example.

**Owner scope.** Observations that `ingestContacts` ingests about someone other than the owner get `owner_id` = the
owner: only the owner sees them, also after the person joins and merges. If you ingest about another person yourself,
pass `ctx.observations.ingest(personId, sourceId, obs, { ownerId: owner.id })`. In a trigger, read other people with
`{ viewer: personYouWillTell.id }` only when the opportunity goes to that person alone; a trigger fired by a scoped
observation may emit only opportunities with `primary` = the owner and no one else but the person in `participants`
(core drops the rest).

Setup `type`: `text | secret | url | choice | install-app`. A `secret` that is a long-lived credential should be sealed
in its step's `parse` (`seal(process.env, v)` from `core/secrets.js`; `sources/partiful` `sealToken`) and opened in
`poll` with `ctx.env`. A choice step's `instructions` (by choice) show under the select and above the ingest URL. For `install-app`, onboarding
shows `ctx.sources.ingestUrl(sourceConfig)` for the person to paste into the app.

## Trigger

```js
export default {
  id: 'porchlightProximity', name: '...',
  on: ['location', 'status'],              // fire synchronously on these observation kinds
  intervalMin: 60,                         // and/or
  run?(ctx, { observation, person }) → Opportunity[],
  runCron?(ctx) → Opportunity[],
}
```
**No LLM calls in triggers.** They are cheap deterministic detectors.

Cars: `core/motion.js` tells you whether a fix was taken in a vehicle (`inVehicle(fix, motions)`: speed >=
`VEHICLE_SPEED_MPS`, else the motion state in force within `MOTION_FRESH_MS`) and when the person was last in one
(`lastVehicleAt`). `nearby` ignores any fix taken in a vehicle. `porchlightProximity` applies the drive-by rule: in a
vehicle inside the radius → no opportunity unless A's private `travel` toward F is >= `TRAVEL_WOULD_DRIVE` (2); just out
of a vehicle → wait for `DWELL_FIXES` (2) non-vehicle fixes over `DWELL_MS` (3 min) inside the radius; on foot with no
recent vehicle → fire at once. When a car was involved the location evidence carries `arrivedBy: 'car'` (never the
travel number, never coordinates).

Emit:
```js
{ kind, participants: [personId...], primary?: personId /* who to tell; null = each */,
  summary: 'one plain sentence with names, place, time',   // what the Judge reads
  evidence: [...],  dedupeKey?: 'stable string per real-world occurrence',  expiresAt?: iso }
```
`effort` is optional: `'very-cheap' | 'cheap' | 'some'`, what the opportunity asks of the people in it. Leave it
out and the kind's default in `KIND_EFFORT` (`core/circles.js`) applies, else `'some'`. A new trigger needs no new
setting: circle policy is "nudge up to this effort", plus optional per-kind overrides. If you add a kind, add it to
`KIND_EFFORT` and `KIND_LABELS` so the circle editor lists it.

Prefilter with `ctx.circles.friendsFor(personId, kind, friends)` (or `allows`) for the person who would be told: it
drops friends whose policy is `never` and keeps `feed-only` ones, so the opportunity exists for the home feed.
Never put circle names in `summary`: circles are private to their owner.

When the other side's own policy should also count (a host's circles decide who hears of their light or "call me"),
add `caps: { [toldPersonId]: 'nudge' | 'feed-only' | 'never' }`. A cap only lowers the told person's verdict, and the
Judge never says a cap applied. A trigger about a porchlight works per household (`ctx.households`): one opportunity
per (friend, household), participants = the friend and the members they know.

**The home feed** (`core/feed.js`) shows every live opportunity for the person told: feed-only, nudged, and the
ones the Judge kept quiet about. So `summary` is also what the person reads (their own name becomes "you"; write
"Malcolm is", "Malcolm's", "Malcolm and Eileen", not pronouns). The feed ranks by effort, then by how soon: give
an event evidence item `{ kind: 'event', title, at, url? }` (or `window: { start }`, or `slot: { start }`) so it
knows when. One event (same `url` or title, same people) shows once. A person off opportune in the opportunity who
is not a participant (a guest-list match) goes in evidence as `shadowId`, so the feed can offer "Invite".

The Judge (`core/judge.js`) gates (quiet hours, daily cap, no relationship, circle policy `never`). Circle policy
`feed-only` is logged as a suppress with no LLM call. Otherwise one LLM call decides suppress / nudge / ask, with the
person's own circles for each friend and the resolved policy (`circlePolicy`) in the prompt. Every verdict is logged
for review.

## Query

```js
export default {
  id: 'dropin', kind: 'dropin', sensitivity: 2, grant: 'askDropin',
  description: '...',
  async answer(ctx, { from, to, relationship, text, window, context }) →
    { answer: 'yes'|'likely'|'unlikely'|'no'|'unsupported', confidence, reason?, revealed?: {}, suggest?: { plugin, repo, setup } }
}
```
`kind` is a permission class. Core already checked `relationship.effectiveGrants[grant]`
and rate limits before calling you. Reveal only what the tier allows. `relationship` is
to→from (the answerer's view of the asker); it carries `note` and `effectiveGrants`.
Return `unsupported` + `suggest` when the person lacks the data; federation turns that
into a "want to add this?" nudge on their side.

## Channel

```js
export default {
  id: 'fcm', name: '...', setup: [...],
  async start(ctx) {},                                   // boot: start bot, load creds
  async send(ctx, person, identity, nudge) → { externalId },   // nudge.actions: [{key,label}]; nudge.urgent; throw = try the next channel
  ready?(ctx) → { ready, missing: ['ENV_NAME', ...] },   // for Settings: is it set up on this node, and what is missing
  describe?(ctx, identities) → 'short text',             // for Settings: e.g. "+15551234567", "2 devices"
  fanout?: true,                                         // send to every identity of this kind (webpush: one per device), not only the newest
  deepLink?(ctx, inviteCode) → url,                      // for /i/:code landing page
}
```
**Order.** `ctx.channels` (`core/channels.js`) decides where a nudge goes: the person's own order (Settings → "Where
nudges reach you"), else `DEFAULT_ORDER` = `fcm, webpush, whatsapp, telegram, sms, email`; channels they turned off are
skipped; the first channel whose `send` returns wins, and an urgent nudge goes to two when the person allows it.
`ctx.channels`: `prefs(id)`, `setPrefs(id, {order, off, urgentTwo})`, `order(id)`, `targets(id)`, `status(channelId)`,
`overview(id)`. A new channel id outside `DEFAULT_ORDER` is placed after it; add it there (and to `LABELS`) to place it.
**SMS** has its slot already: a `channels/sms` plugin sending to the person's `sms` identity is all it needs.
When the human taps an action, call `ctx.nudges.respond(nudge.id, actionKey)`. Action
keys `yes`/`no`/`bad` have built-in meaning (bad = rate decision bad). `wish:<decisionId>`
means "should have told me": rate that suppress decision **bad** (a bad rating on a suppress
means "should have nudged"; on a nudge it means "should have stayed quiet"). Identities: find the
person with `ctx.people.identify('fcm', token)`; bind with `ctx.people.bind(personId, 'fcm', token)`.

## Testing locally

```
cp .env.example .env   # ANTHROPIC_API_KEY optional; without it Judge passes everything through
pnpm dev
node scripts/seed.js   # two people, places, a relationship, sample events
curl -X POST localhost:3400/ingest/locationPost/<token> -H 'content-type: application/json' -d '{"lat":37.76,"lng":-122.43}'
```
Unit tests: `node --test "tests/*.test.js"`. Build a context against an in-memory db with
`buildContext(process.env, { dbPath: ':memory:' })`.
