// A is out and about within a block of a friend's home, and someone in that household is home. Emits a 'porchlight'
// opportunity (the kind was 'dropin' until Dec 2026) with the household's porchlight in evidence; the Judge typically
// answers "ask" → queries/dropin. Two entry points: A's location moves (on 'location'), or a member flips the
// porchlight (on 'status').
//
// Households (core/households.js): the unit is the household, not the person. One opportunity per (A, household), so a
// friend of both Malcolm and Jess gets one nudge, not two. Its participants are A and the members A is connected with.
// Policy, both sides: A's own circles for those members decide whether A wants to hear (the Judge resolves them), and
// each member's own circles for A decide whether that member wants A told (most eager member wins). The second goes in
// as `caps[A]`: it can only lower A's verdict, and A never learns it.
// Deterministic. Evidence never carries coordinates, only distance, place names and ages.
//
// Drive-by isn't drop-in, but cars exist. If A's latest fix says they are in a vehicle (speed or the phone's
// motion state) we do not fire on the first in-radius fix: a car passing F's block is nothing. We fire when
//   - A has been out of the vehicle within the radius for a short dwell (DWELL_FIXES fixes over DWELL_MS), i.e. parked, or
//   - A's private `travel` toward a member is >= TRAVEL_WOULD_DRIVE: someone who would happily drive there is plausibly doing so.
// Either way the evidence carries arrivedBy: 'car' so the Judge phrases it right and the host's agent can weigh it.
// Walking/still with no recent vehicle evidence fires immediately, as before.
import { porchlight, homePresence, atHome, homePlace, HOME_FRESH_MS } from '../../queries/dropin/porchlight.js'
import { mostEager } from '../../core/circles.js'
import { inVehicle, history, lastVehicleAt } from '../../core/motion.js'

const RADIUS_M = 400
const EXPIRES_MS = 40 * 60e3
const BUCKET_MS = 2 * 3600e3
export const DWELL_MS = 3 * 60e3          // parked: this long out of the vehicle inside the radius...
export const DWELL_FIXES = 2              // ...over at least this many fixes
export const TRAVEL_WOULD_DRIVE = 2       // A's travel toward F at or above this: a car near F's place is plausibly headed there

export default {
  id: 'porchlightProximity',
  name: 'Friend a block from your place while you are home',
  on: ['location', 'status'],
  radiusM: RADIUS_M,

  run(ctx, { observation: o, person }) {
    if (!person) return []
    if (o.kind === 'location') return onLocation(ctx, person, o)
    if (o.kind === 'status') return onStatus(ctx, person, o)
    return []
  },
}

export const KIND = 'porchlight'

// A household as seen from A: { key, ids: all members, mine: members A has an edge to, homes: [{ id, place }] }
function unitFor(ctx, aId, fId) {
  const ids = ctx.households ? ctx.households.memberIds(fId) : [fId]
  return {
    key: ctx.households ? ctx.households.keyOf(fId) : fId,
    ids,
    mine: ids.filter(id => id !== aId && ctx.people.rel(aId, id)),
    homes: ids.map(id => ({ id, place: homePlace(ctx, id) })).filter(h => h.place),
  }
}
// The nearest of the unit's homes to here: { distanceM, home } | null
const nearest = (ctx, here, homes) => homes.map(h => ({ home: h.place, distanceM: ctx.geo.distanceM(here, h.place) })).sort((a, b) => a.distanceM - b.distanceM)[0] || null

// A moved: each household of A's friends (A's own policy for 'porchlight' is not 'never' for some member) with a home within RADIUS_M.
function onLocation(ctx, a, o) {
  const here = o.data
  if (here?.lat == null) return []
  if (atHome(ctx, a.id, o)) return []          // A at their own home is not a drop-in
  const out = [], seen = new Set()
  for (const f of ctx.circles.friendsFor(a.id, KIND, ctx.people.friendsOf(a.id))) {
    const u = unitFor(ctx, a.id, f.id)
    if (seen.has(u.key) || u.ids.includes(a.id)) continue   // my own household's light is not a drop-in
    seen.add(u.key)
    const n = nearest(ctx, here, u.homes)
    if (!n || n.distanceM > RADIUS_M) continue
    const arr = arrival(ctx, { a, aLoc: o, u, home: n.home })
    if (!arr.ok) continue
    const opp = build(ctx, { a, aLoc: o, f, u, distanceM: n.distanceM, arrival: arr })
    if (opp) out.push(opp)
  }
  return out
}

// A member flipped the porchlight (not to closed): which friends of any member (whose own policy allows 'porchlight') are within RADIUS_M of a home right now?
function onStatus(ctx, f, o) {
  if (!o.data?.porchlight || o.data.porchlight === 'closed') return []
  if (o.until && o.until < new Date().toISOString()) return []
  if (porchlight(ctx, f).state === 'closed') return []   // an older row than the household's newest: the light is not on
  const ids = ctx.households ? ctx.households.memberIds(f.id) : [f.id]
  const out = []
  for (const a of dropinCandidates(ctx, ids)) {
    const u = unitFor(ctx, a.id, f.id)
    const aLoc = ctx.observations.latest(a.id, 'location', { within: HOME_FRESH_MS })
    if (aLoc?.data?.lat == null) continue
    if (atHome(ctx, a.id, aLoc)) continue
    const n = nearest(ctx, aLoc.data, u.homes)
    if (!n || n.distanceM > RADIUS_M) continue
    const arr = arrival(ctx, { a, aLoc, u, home: n.home })
    if (!arr.ok) continue
    const opp = build(ctx, { a, aLoc, f, u, distanceM: n.distanceM, arrival: arr })
    if (opp) out.push(opp)
  }
  return out
}

// The drive-by rule (see top). → { ok, arrivedBy?: 'car', moving?: true }
function arrival(ctx, { a, aLoc, u, home }) {
  const h = history(ctx, a.id, aLoc)
  if (inVehicle(aLoc, h.motions)) {
    const travel = Math.max(0, ...u.mine.map(id => ctx.circles.travel(a.id, id)))    // A's own number (per person, else A's circles), never shown to the host; it only decides whether we fire
    return travel >= TRAVEL_WOULD_DRIVE ? { ok: true, arrivedBy: 'car', moving: true } : { ok: false }
  }
  const parkedAt = lastVehicleAt(h, aLoc)
  if (!parkedAt) return { ok: true }                             // on foot, no recent vehicle: unchanged behaviour
  const dwell = h.fixes.filter(x => x.at > parkedAt && !inVehicle(x, h.motions) && x.data?.lat != null && ctx.geo.distanceM(x.data, home) <= RADIUS_M)
  const first = dwell.at(-1)                                      // newest first, so the last is the earliest
  if (dwell.length >= DWELL_FIXES && new Date(aLoc.at) - new Date(first.at) >= DWELL_MS) return { ok: true, arrivedBy: 'car' }
  return { ok: false }
}

// Common tail: someone in the household must be home (fresh location at their home). Returns the opportunity or null.
function build(ctx, { a, aLoc, f, u, distanceM, arrival: { arrivedBy, moving } = {} }) {
  if (!u.mine.length) return null
  // each member's own circles for A: does that member want A told? The most eager member wins; A is never told this.
  const hostVerdicts = u.ids.filter(id => ctx.people.rel(id, a.id)).map(id => ctx.circles.resolve(id, a.id, { kind: KIND }).verdict)
  const cap = mostEager(hostVerdicts)
  if (!cap || cap === 'never') return null
  const fp = homePresence(ctx, f.id)
  if (!fp.isHome) return null
  const light = porchlight(ctx, f)
  const hh = ctx.households?.of(f.id)
  const place = hh ? `${hh.label}'s place` : `${f.display_name}'s place`
  const homeNames = fp.homeIds.map(id => ctx.people.get(id)?.display_name).filter(Boolean)
  const who = homeNames.length ? `${homeNames.join(' and ')} ${homeNames.length > 1 ? 'are' : 'is'} home` : 'someone is home'
  const where = aLoc.data.placeName ? ` (at ${aLoc.data.placeName})` : ''
  const car = arrivedBy === 'car' ? (moving ? ', in a car,' : ', just parked,') : ''
  const lightWords = `The porchlight is ${light.state}${light.source === 'status' ? `${light.by ? ` (${light.by.name} set it)` : ''}${light.until ? ` for another ${Math.max(0, Math.round((new Date(light.until) - Date.now()) / 60000))} min` : ''}` : ` (${light.source})`}.`
  const bucket = Math.floor(Date.now() / BUCKET_MS)
  return {
    kind: KIND,
    participants: [a.id, ...u.mine],
    primary: a.id,
    summary: `${a.display_name} is ${ctx.geo.fmtDistance(distanceM)} from ${place}${where}${car} and ${who}. ${lightWords}`,
    evidence: [
      { kind: 'location', who: a.id, at: aLoc.at, placeName: aLoc.data.placeName || null, distanceToHomeM: Math.round(distanceM), ageMin: ctx.geo.minutesAgo(aLoc.at), ...(arrivedBy ? { arrivedBy } : {}) },
      ...fp.homeIds.map(id => { const l = ctx.observations.latest(id, 'location', { within: HOME_FRESH_MS }); return { kind: 'location', who: id, at: l?.at || null, placeName: 'home', ageMin: l ? ctx.geo.minutesAgo(l.at) : null } }),
      { kind: 'porchlight', who: f.id, state: light.state, source: light.source, until: light.until || null, ...(light.by ? { by: light.by.id } : {}), ...(hh ? { household: hh.members.map(m => m.id) } : {}) },
    ],
    caps: { [a.id]: cap },
    dedupeKey: `${KIND}:${a.id}:${u.key}:${bucket}${light.state === 'open' ? ':open' : ''}`,   // a light that comes on is news even in the same bucket
    expiresAt: new Date(Date.now() + EXPIRES_MS).toISOString(),
  }
}

// People with an edge to any member whose own circle policy toward that member allows a 'porchlight' (A is the one nudged,
// so A's policy decides here; the host side is `caps` in build). Members themselves are left out. Each person once.
function dropinCandidates(ctx, ids) {
  const out = new Map()
  for (const fId of ids) for (const r of ctx.db.all('select from_id from relationships where to_id = ?', fId)) {
    if (ids.includes(r.from_id) || out.has(r.from_id)) continue
    if (!ctx.circles.allows(r.from_id, fId, KIND)) continue
    const p = ctx.people.get(r.from_id)
    if (p) out.set(p.id, p)
  }
  return [...out.values()]
}
