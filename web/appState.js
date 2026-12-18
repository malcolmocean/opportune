// GET /api/app/state (server.js): what the home screen shows. The feed (core/feed.js): what's going on with others, ranked;
// the AI summary of my day (core/summary.js, cached, never waited on); My porchlight (the household's), my household, my call me,
// and one row per friend household with its light, who is home ('home' | 'out' | 'unknown'), a distance band and call me.
// Reveals state + remaining + distance band, never coordinates.
import { porchlight, presence, homePresence, callMe } from '../queries/dropin/porchlight.js'
import { belief } from '../core/belief.js'
import { feed } from '../core/feed.js'
import { summary } from '../core/summary.js'

const UPCOMING_DAYS = 7   // friends see blocks up to a week ahead
const MY_UPCOMING = 12    // my own next occurrences on Home and the Schedule screen

export function appState(ctx, me) {
  const remaining = l => (l.until ? Math.max(0, Math.round((new Date(l.until) - Date.now()) / 60000)) : null)
  const strength = l => (l.state !== 'open' ? null : l.until == null ? 'steady' : remaining(l) > 45 ? 'strong' : remaining(l) > 10 ? 'fading' : 'last-call')
  // the porchlight is the household's (core/households.js): `by`/`since` say who set it and when, `next` a scheduled one
  const lightView = l => ({ state: l.state, source: l.source, until: l.until || null, remainingMin: remaining(l), strength: strength(l), note: l.note || null,
    by: l.by || null, since: l.since || null, next: l.next || null })
  const mine = porchlight(ctx, me), myPres = presence(ctx, me.id)
  // a friend's phone number goes out only while their "call me" is on: that is the invitation to use it
  const phoneOf = id => ctx.people.identities(id).find(i => i.channel === 'phone')?.external_id || null
  const callView = (c, id, withPhone) => ({ on: c.on, until: c.until || null, since: c.since || null, remainingMin: c.on ? c.remainingMin : null, note: c.note || null, next: c.next || null, ...(withPhone ? { phone: c.on ? phoneOf(id) : null } : {}) })
  const myHousehold = ctx.households.of(me.id)
  const mates = new Set(ctx.households.memberIds(me.id))
  // One row per household (a friend in no household is a household of one), so friends of both Malcolm and Jess see one light.
  // A row lists the members who let me see their porchlight (askDropin on their edge to me), each with their own call me;
  // `household.names` has every member's name, the ones I don't know too ("Jess & Malcolm").
  // The exact metres never leave (a band is enough, and it would let a friend triangulate a home).
  const groups = new Map()
  for (const f of ctx.people.connections(me.id)) {
    if (f.remote || f.onboarding?.step === 'shadow' || mates.has(f.id)) continue
    const rel = f.incoming   // what they let me do
    if (!rel?.effectiveGrants?.askDropin) continue
    const key = ctx.households.keyOf(f.id)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(f)
  }
  const friends = [...groups.values()].map(fs => {
    const f = fs[0], hh = ctx.households.of(f.id)
    const l = porchlight(ctx, f), pres = homePresence(ctx, f.id)
    const homes = pres.homes.length ? pres.homes : []
    const d = myPres.loc && homes.length ? Math.min(...homes.map(h => ctx.geo.distanceM(myPres.loc.data, h))) : null
    const members = fs.map(m => ({ id: m.id, name: m.display_name, avatarUrl: m.avatar_url || null, callme: callView(callMe(ctx, m), m.id, true),
      circles: ctx.circles.of(me.id, m.id).map(c => c.name) }))   // MY circles for them (private to me); never anything about how they rate me
    const calling = members.find(m => m.callme.on)
    return { d, row: { id: f.id, name: hh ? hh.label : f.display_name, avatarUrl: hh ? null : f.avatar_url || null,
      household: hh ? { id: hh.id, names: hh.members.map(m => m.name) } : null, members,
      circles: [...new Set(members.flatMap(m => m.circles))], story: fs.length === 1 ? f.story || null : null,
      porchlight: lightView(l),
      callme: calling ? { ...calling.callme, who: calling.name, id: calling.id } : members[0].callme,
      home: pres.isHome ? 'home' : pres.loc ? 'out' : 'unknown', hasHome: homes.length > 0,
      distanceBand: d == null ? null : d < 500 ? 'a block away' : d < 2000 ? 'nearby' : d < 8000 ? 'across town' : 'far',
      upcoming: upcomingOf(ctx, fs) } }
  })
  // lit first: "call me" on, then porchlight open, then by distance
  const lit = r => (r.callme.on ? 0 : 2) + (r.porchlight.state === 'open' ? 0 : 1)
  friends.sort((a, b) => lit(a.row) - lit(b.row) || (a.d ?? 1e9) - (b.d ?? 1e9))
  const friendRows = friends.map(x => x.row)
  const myBelief = belief(ctx, me)
  const f = feed(ctx, me, friendRows)
  return { me: { id: me.id, name: me.display_name, avatarUrl: me.avatar_url || null, hasHome: !!myPres.home, atHome: myPres.isHome, householdHome: homePresence(ctx, me.id).isHome,   // someone in my household is home: drop-ins can be yes onboarding: me.onboarding?.step || null,
      story: me.story || '', defaultNote: me.dropin_note || '',   // ingest { story } / { defaultNote } to set; porchlight.note below is the resolved one (status note, else defaultNote)
      belief: myBelief,   // { facts: [{ key, value, basis }], at }: what the node thinks is going on, for the "wrong" buttons under the summary
      summary: summary(ctx, me, { feedItems: f.items, facts: myBelief.facts }),   // { text, ai, traceId, at, … }: "What I think is going on for you"
      metCount: f.metCount,   // times I said yes to a nudge and then met up
      porchlight: { ...lightView(mine), then: mine.then || null },
      // my household: the others share my porchlight (either of us flips it); I see their call me and whether they are home
      household: myHousehold ? { id: myHousehold.id, name: myHousehold.name, label: myHousehold.label,
        members: myHousehold.members.filter(m => m.id !== me.id).map(m => ({ ...m, callme: callView(callMe(ctx, m), m.id, false), atHome: presence(ctx, m.id).isHome })) } : null,
      householdRequest: ctx.households.pendingFrom(me.id),
      callme: callView(callMe(ctx, me), me.id, false), hasPhone: !!phoneOf(me.id),
      schedule: scheduleOf(ctx, me) },
    feed: f.items,       // [{ id, type: 'friend'|'opportunity'|'link'|'met', kind, effort, rank, … }], cheapest and soonest first
    shadows: f.shadows,  // friends from my sources who are not on opportune, for an invite that merges them
    friends: friendRows, nudges: ctx.nudges.recent(me.id, 20), now: new Date().toISOString() }
}


// Scheduled blocks (core/blocks.js) as friends see them: the members' own porchlight and call me occurrences in the
// next week that have not started, of members who share their schedule (policy.shareSchedule). Soonest first, one per
// block (a weekly block shows its next date and says it repeats). No note of where; the note is the block's own.
function upcomingOf(ctx, members) {
  if (!ctx.blocks) return []
  const from = new Date(), to = new Date(Date.now() + UPCOMING_DAYS * 864e5)
  const seen = new Set(), out = []
  for (const m of members) for (const o of ctx.blocks.shared(m.id, { from, to })) {
    if (new Date(o.start) <= from) continue   // live: the row's own light says it
    const k = o.blockId || o.key
    if (seen.has(k)) continue
    seen.add(k)
    out.push({ key: o.key, kind: o.kind, state: o.state, start: o.start, end: o.end, note: o.note || null, repeat: o.repeat, by: { id: o.by.id, name: o.by.name } })
  }
  return out.sort((a, b) => (a.start < b.start ? -1 : 1))
}

// My schedule: my blocks and my household's porchlight blocks (with who made each), the next occurrences of all of
// them and of calendar events that match a keyword, and the settings.
export function scheduleOf(ctx, me) {
  if (!ctx.blocks) return null
  const pol = ctx.people.policy(me.id)
  const upcoming = ctx.blocks.occurrences(me.id, { from: new Date(), to: new Date(Date.now() + 14 * 864e5) }).slice(0, MY_UPCOMING)
    .map(o => ({ key: o.key, blockId: o.blockId, kind: o.kind, state: o.state, start: o.start, end: o.end, date: o.date, note: o.note || null, origin: o.origin,
      calendar: o.calendar || null, live: new Date(o.start) <= Date.now(), by: { id: o.by.id, name: o.by.name, me: o.by.id === me.id } }))
  return { blocks: ctx.blocks.list(me.id).map(b => ctx.blocks.view(b, me.id)), upcoming, share: pol.shareSchedule !== false, calendar: ctx.blocks.calendarSettings(me.id) }
}
