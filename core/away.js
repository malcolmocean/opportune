// Where a person will be at a later time, from the flights on their calendar. Deterministic: no LLM.
//
// Google Calendar makes an event from a flight confirmation in Gmail: title "Flight to Sydney (UA 829)", location
// "San Francisco SFO" (where it leaves from). A flight out and a later flight back to where the trip started make a
// trip; between them the person is away. With no flight back in sight the answer is "not known" (null): a one-way
// flight can be the flight home of a trip that started before the window.
//
// This is all it reads. A trip by car or train, or a flight that is not on the calendar, is not seen; the Judge also
// gets the long calendar entries around the time (core/judge.js calendarAround), where "OOO" or a trip name can show.
const FLIGHT = /^\s*flight to (.+?)\s*(?:\(([A-Z0-9]{2}\s?\d{1,4}[A-Z]?)\))?\s*$/i
const WINDOW_MS = 60 * 864e5
const CONNECTION_MS = 24 * 3600e3   // a next leg that leaves within this of the landing is the same journey
const ONLINE = /zoom\.us|meet\.google\.com|teams\.microsoft\.com|whereby\.com|\bonline\b|\bvirtual\b|\bremote\b/i

const city = s => String(s || '').replace(/\s+[A-Z]{3}\s*$/, '').replace(/\s*\(.*?\)\s*/g, ' ').trim()
const norm = s => city(s).toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
export const samePlace = (a, b) => { const x = norm(a), y = norm(b); return !!x && !!y && (x === y || x.includes(y) || y.includes(x)) }

// The person's own flights that touch [fromIso, toIso], oldest first: [{ to, from, at, lands, title }]
export function flights(ctx, personId, fromIso, toIso) {
  const out = []
  for (const e of ctx.observations.eventsIn(personId, fromIso, toIso)) {
    const d = e.data || {}
    const m = FLIGHT.exec(d.title || '')
    if (!m) continue
    if (['declined', 'cancelled'].includes(d.rsvpStatus) || String(d.status || '').toUpperCase() === 'CANCELLED') continue
    if (d.rsvpStatus == null && (d.attendees || []).length) continue   // on a shared calendar, with guests, and I am not one: somebody else's flight
    out.push({ to: city(m[1]), from: city(d.location) || null, at: e.at, lands: e.until || e.at, title: d.title.trim() })
  }
  const seen = new Set()   // the same flight from two calendars
  return out.filter(f => { const k = `${f.title}|${f.at}`; if (seen.has(k)) return false; seen.add(k); return true }).sort((a, b) => a.at.localeCompare(b.at))
}

// → null (home, or not known) | { place, since, until, basis, inFlight? }. until: when the flight back lands.
export function awayAt(ctx, person, atIso) {
  const t = new Date(atIso).getTime()
  if (!person?.id || isNaN(t)) return null
  const fl = flights(ctx, person.id, new Date(t - WINDOW_MS).toISOString(), new Date(t + WINDOW_MS).toISOString())
  const at = new Date(t).toISOString()
  const prior = fl.filter(f => f.at <= at)
  if (!prior.length) return null
  const last = prior[prior.length - 1]
  const day = iso => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: person.tz || 'UTC' })
  if (last.lands > at) return { place: last.to, since: last.at, until: last.lands, inFlight: true, basis: `"${last.title}" on ${day(last.at)}` }
  // where this journey started: back over the connections
  let first = last
  for (let i = prior.length - 2; i >= 0; i--) {
    if (new Date(first.at) - new Date(prior[i].lands) > CONNECTION_MS) break
    first = prior[i]
  }
  if (!first.from || samePlace(last.to, first.from)) return null
  const back = fl.find(f => f.at > at && samePlace(f.to, first.from))
  if (!back) return null
  return { place: last.to, since: last.lands, until: back.lands, basis: `"${last.title}" on ${day(last.at)}, and "${back.title}" on ${day(back.at)}` }
}

// Can the person be at this event while away? Yes when it is online, or its place names where they will be.
export function reachableWhileAway(event, away) {
  const d = event?.data || event || {}
  const where = `${d.location || ''} ${d.url || ''}`
  return ONLINE.test(where) || samePlace(d.location, away?.place)
}
