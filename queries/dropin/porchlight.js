// Shared porchlight + at-home logic for triggers/porchlightProximity and queries/dropin.
// Deterministic, no LLM. Nothing here returns coordinates to a caller that will reveal them.

export const HOME_FRESH_MS = 60 * 60e3

// The person's declared home place.
export function homePlace(ctx, personId) {
  return ctx.people.home(personId)
}

// Effective porchlight right now. The porchlight belongs to the household (core/households.js): every member's
// status observations count, and the newest one that has started and not ended wins, whoever set it. Without one,
// an open window from any member's policy.dropinWindows (local time in that member's tz), else the most open of the
// members' policy.dropinDefault (open > ask > closed). A person in no household is a household of one.
// Returns { state, source, until?, then?, note?, by?: { id, name }, since?, next?: { state, at, until, by } }.
// `by`/`since`: who set the status and when ("Jess turned the light on, 4:10"); only for source 'status'.
// `next`: a status set to start later ("on at 6:00 for 2h"); the soonest across the household.
// `note` is the status's own note when it has one, else the setter's standing dropin_note, else the asked person's or
// another member's (set once, survives every status change; a status note replaces it for that status only). Absent when
// all are empty, and a standing note never shows under a closed porchlight (it is an invitation; the status's own note
// still can: "back at 9").
const OPENNESS = ['closed', 'ask', 'open']
export function porchlight(ctx, person) {
  const ids = ctx.households ? ctx.households.memberIds(person.id) : [person.id]
  const members = ids.map(id => ctx.people.get(id) || (id === person.id ? person : null)).filter(Boolean)   // fresh rows: a note or policy may have changed since the caller loaded `person`
  let row = null
  for (const m of members) {
    const r = ctx.observations.latest(m.id, 'status', { activeOnly: true })
    if (!['open', 'closed', 'ask'].includes(r?.data?.porchlight)) continue
    if (!row || r.at > row.at || (r.at === row.at && r.created_at > row.created_at)) row = r
  }
  const setter = row && members.find(m => m.id === row.person_id)
  const standing = [setter, ...members].map(m => m?.dropin_note).find(Boolean) || null
  const withNote = (r, own) => { const note = own || (r.state !== 'closed' ? standing : null); return note ? { ...r, note } : r }
  const fallback = mostOpen(members.map(m => ctx.people.policy(m.id).dropinDefault || 'ask'))
  const next = nextStatus(ctx, members)
  const withNext = r => (next ? { ...r, next } : r)
  // a timed status says what it falls back to when it ends (`then`), so the UI can say "until 8:00, then ask"
  if (row) return withNext(withNote({ state: row.data.porchlight, source: 'status', until: row.until, ...(row.until ? { then: fallback } : {}), by: { id: setter.id, name: setter.display_name }, since: row.at }, row.data.note))
  const inWindow = members.some(m => {
    const { day, hour } = localNow(m.tz)
    return (ctx.people.policy(m.id).dropinWindows || []).some(w => (!w.days || w.days.includes(day)) && spans(w.start, w.end, hour))
  })
  if (inWindow) return withNext(withNote({ state: 'open', source: 'window' }))
  return withNext(withNote({ state: fallback, source: 'default' }))
}
const mostOpen = states => states.reduce((a, b) => (OPENNESS.indexOf(b) > OPENNESS.indexOf(a) ? b : a), 'closed')
function nextStatus(ctx, members) {
  let best = null
  for (const m of members) for (const r of ctx.observations.upcoming(m.id, 'status', { limit: 1 })) {
    if (!['open', 'closed', 'ask'].includes(r.data?.porchlight)) continue
    if (!best || r.at < best.at) best = { state: r.data.porchlight, at: r.at, until: r.until || null, by: { id: m.id, name: m.display_name }, ...(r.data.note ? { note: r.data.note } : {}) }
  }
  return best
}

// The next instant that is `hour`:00 in the given tz, strictly after `from` (so "until morning" = next quiet-hours end).
export function nextLocalHour(tz, hour, from = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz || 'UTC', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
  const parts = d => Object.fromEntries(fmt.formatToParts(d).filter(x => x.type !== 'literal').map(x => [x.type, Number(x.value)]))
  const p = parts(from)
  for (let add = 0; add <= 2; add++) {
    const guess = new Date(Date.UTC(p.year, p.month - 1, p.day + add, hour, 0, 0))   // right wall-clock, wrong zone
    const g = parts(guess)
    const offsetMs = Date.UTC(g.year, g.month - 1, g.day, g.hour, g.minute) - guess.getTime()   // local minus UTC at that instant
    const real = new Date(guess.getTime() - offsetMs)
    if (real > from) return real
  }
  return new Date(from.getTime() + 24 * 3600e3)
}

// { day: 0..6 (Sun..Sat), hour: 0..23 } in the given IANA tz.
export function localNow(tz, d = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz || 'UTC', weekday: 'short', hour: 'numeric', hour12: false }).formatToParts(d)
  const wd = parts.find(p => p.type === 'weekday')?.value
  const hour = Number(parts.find(p => p.type === 'hour')?.value) % 24
  return { day: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(wd), hour }
}

// hour in [start, end), wrapping midnight when start > end
const spans = (start, end, hour) => (start > end ? hour >= start || hour < end : hour >= start && hour < end)

// Is this location observation at the person's home? placeName 'home', or within the home place's radius.
export function atHome(ctx, personId, loc, home = homePlace(ctx, personId)) {
  if (!loc?.data) return false
  if (loc.data.placeName === 'home') return true
  if (!home || loc.data.lat == null) return false
  return ctx.geo.distanceM(loc.data, home) <= (home.radius_m || 150)
}

// Latest fresh location + whether it's home. { loc, home, isHome }
export function presence(ctx, personId) {
  const home = homePlace(ctx, personId)
  const loc = ctx.observations.latest(personId, 'location', { within: HOME_FRESH_MS })
  return { loc, home, isHome: atHome(ctx, personId, loc, home) }
}

// The household's presence: home if any member is at their home. → { loc, home, isHome, homeIds: [members at home], homes: [places] }
// loc/home are the asked person's own when they have them, else the first member at home's (for ages in evidence).
export function homePresence(ctx, personId) {
  const ids = ctx.households ? ctx.households.memberIds(personId) : [personId]
  const all = ids.map(id => ({ id, ...presence(ctx, id) }))
  const homeIds = all.filter(p => p.isHome).map(p => p.id)
  const pick = all.find(p => p.isHome) || all[0]
  return { loc: pick.loc, home: pick.home || all.find(p => p.home)?.home || null, isHome: homeIds.length > 0, homeIds, homes: all.filter(p => p.home).map(p => ({ id: p.id, ...p.home })) }
}

// "Call me": a separate, explicit signal ("I'm up for a phone call right now"), kept apart from the porchlight
// (a porchlight is about my door; a call works from anywhere). Stored as kind 'callme' observations:
// { on: true, note? } with an `until`, or { on: false } with none (holds until the next one).
// Returns { on, until?, remainingMin?, note? }.
export const CALLME_DEFAULT_MIN = 60
export const CALLME_MAX_MIN = 8 * 60
export function callMe(ctx, person) {
  const row = ctx.observations.latest(person.id, 'callme', { activeOnly: true })
  const up = ctx.observations.upcoming(person.id, 'callme', { limit: 1 }).find(r => r.data?.on && r.until)
  const next = up ? { next: { at: up.at, until: up.until, minutes: Math.round((new Date(up.until) - new Date(up.at)) / 60000), ...(up.data.note ? { note: up.data.note } : {}) } } : {}
  if (!row?.data?.on || !row.until) return { on: false, ...next }
  const remainingMin = Math.max(0, Math.round((new Date(row.until) - Date.now()) / 60000))
  return { on: true, until: row.until, since: row.at, remainingMin, ...(row.data.note ? { note: row.data.note } : {}), ...next }
}
