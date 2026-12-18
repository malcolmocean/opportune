// A Partiful snapshot: what both ways in (the node polling, or pairtaifail pushing from the member's machine) produce.
//
//   { source: 'pairtaifail', version: 1, at, me: { uid, name? }, events: [event + { guests: [guest] }] }
//
// `event` is an item of getMyUpcomingEventsForHomePage's upcomingEvents / initialPastEvents (id, title, startDate,
// endDate, timezone, location, ownerIds, status, hostName?, guestStatusCounts, guest?: my own guest row). `guest` is a
// getGuests row (guest view: { status, name, userId, user: { name, photo, socials } }) or a Firestore events/{id}/guests
// doc (host view: { status, name, user: 'users/<uid>' }). Both shapes are read here, so the pusher can send what Partiful
// returned. slimEvent/slimGuest drop what opportune never reads (photos, RSVP history, invite metadata) before a push.

// Partiful guest status → the rsvpStatus words gmailRsvp uses
export const STATUS = {
  GOING: 'going', APPROVED: 'going', MAYBE: 'maybe', INTERESTED: 'maybe',
  DECLINED: 'declined', WITHDRAWN: 'declined', REJECTED: 'declined',
  WAITLIST: 'waitlist', PENDING_APPROVAL: 'waitlist', WAITLISTED_FOR_APPROVAL: 'waitlist',
  SENT: 'invited', SENDING: 'invited', READY_TO_SEND: 'invited', SEND_ERROR: 'invited', DELIVERY_ERROR: 'invited', RESPONDED_TO_FIND_A_TIME: 'invited',
}
const ATTENDING = new Set(['going', 'maybe', 'hosting'])
const ABSENT = new Set(['declined', 'cancelled'])
const DRAFT = new Set(['UNSAVED', 'DRAFT'])
export const MAX_EVENTS = 200
export const MAX_GUESTS = 2000

export const eventUrl = id => `https://partiful.com/e/${id}`
export const status = s => STATUS[String(s || '').toUpperCase()] || 'unknown'
const str = v => (typeof v === 'string' && v.trim()) ? v.trim() : null
const userIdOf = g => str(g?.userId) || str(g?.user?.id) || (typeof g?.user === 'string' ? str(g.user.replace(/^users\//, '')) : null)

export function slimGuest(g) {
  if (!g || typeof g !== 'object') return null
  const u = g.user && typeof g.user === 'object' ? g.user : null
  return {
    status: g.status || null, name: str(u?.name) || str(g.name), userId: userIdOf(g),
    photo: str(u?.photo?.url) || str(g.photo), twitter: str(u?.socials?.twitter?.value) || str(g.twitter),
  }
}

export function slimEvent(e, guests = []) {
  return {
    id: e.id, title: e.title, startDate: e.startDate, endDate: e.endDate ?? null, timezone: e.timezone ?? null,
    location: typeof e.location === 'string' ? e.location : null, status: e.status ?? null, ownerIds: e.ownerIds || [],
    hostName: str(e.hostName), goingCount: e.guestStatusCounts?.GOING ?? null,
    guest: e.guest ? { status: e.guest.status, userId: e.guest.userId ?? null } : null,
    guests: (guests || []).map(slimGuest).filter(Boolean),
  }
}

// My status for an event: my own guest row, else host when I own it.
export function myStatus(e, uid) {
  if (/cancel/i.test(e.status || '')) return 'cancelled'
  if (e.guest?.status) return status(e.guest.status)
  if (uid && (e.ownerIds || []).includes(uid)) return 'hosting'
  const mine = uid && (e.guests || []).find(g => userIdOf(g) === uid)
  return mine ? status(mine.status) : 'unknown'
}

// Snapshot → { me, events: [{ id, title, start, end, location, url, timezone, myStatus, host, goingCount, guests: [{ userId, name, photo, twitter, status, host }] }] }
// Guests: me left out, one row per Partiful user (the host view can list a user twice), names required.
export function normalize(snap) {
  if (!snap || typeof snap !== 'object' || !Array.isArray(snap.events)) throw Object.assign(new Error('not a Partiful snapshot (want { source: "pairtaifail", me, events: [] })'), { status: 400 })
  const uid = str(snap.me?.uid)
  const events = []
  for (const e of snap.events.slice(0, MAX_EVENTS)) {
    if (!e?.id || !e.title || !e.startDate || DRAFT.has(e.status)) continue
    const start = new Date(e.startDate)
    if (isNaN(start)) continue
    const owners = new Set(e.ownerIds || [])
    const seen = new Set(), guests = []
    for (const raw of (Array.isArray(e.guests) ? e.guests : []).slice(0, MAX_GUESTS)) {
      const g = slimGuest(raw)   // a raw row or an already slim one
      if (!g?.name) continue
      const key = g.userId || `name:${g.name.toLowerCase()}`
      if ((uid && g.userId === uid) || seen.has(key)) continue
      seen.add(key)
      const host = !!g.userId && owners.has(g.userId)
      guests.push({ userId: g.userId || null, name: g.name, photo: g.photo || null, twitter: g.twitter || null, status: host ? 'hosting' : status(g.status), host })
    }
    const hostNames = guests.filter(g => g.host).map(g => g.name)
    events.push({
      id: e.id, title: String(e.title).trim(), start: start.toISOString(),
      end: e.endDate && !isNaN(new Date(e.endDate)) ? new Date(e.endDate).toISOString() : null,
      location: str(e.location), url: eventUrl(e.id), timezone: e.timezone || null,
      myStatus: myStatus(e, uid), host: str(e.hostName) || (hostNames.length ? hostNames.join(', ') : null),
      goingCount: e.goingCount ?? e.guestStatusCounts?.GOING ?? null, guests,
    })
  }
  return { me: uid ? { uid, name: str(snap.me?.name) } : null, events }
}

// My event → an observation for me. Attendees: people going, maybe or hosting (not the invited-only crowd).
export function eventObservation(ev) {
  return {
    kind: 'event', at: ev.start, until: ev.end, dedupeKey: `partiful:${ev.id}`,
    data: {
      title: ev.title, start: ev.start, end: ev.end, allDay: false, location: ev.location, url: ev.url, provider: 'partiful',
      attendees: ev.guests.filter(g => ATTENDING.has(g.status)).map(g => ({ name: g.name, status: g.status, ...(g.host ? { role: 'host' } : {}), partifulUserId: g.userId })),
      rsvpStatus: ev.myStatus, goingCount: ev.goingCount, host: ev.host, busy: ATTENDING.has(ev.myStatus), partifulId: ev.id,
    },
  }
}

// A guest's own place on an event, as the owner saw it on the guest list (stored owner-scoped). No guest list in it.
export function guestObservation(ev, g) {
  return {
    kind: 'event', at: ev.start, until: ev.end, dedupeKey: `partiful:${ev.id}`,
    data: {
      title: ev.title, start: ev.start, end: ev.end, allDay: false, location: ev.location, url: ev.url, provider: 'partiful',
      rsvpStatus: g.status, busy: ATTENDING.has(g.status), host: ev.host, partifulId: ev.id, seenOn: 'guest list',
    },
  }
}

// Guests across my events, one per Partiful user: { userId, name, photo, twitter, shared, events: [{ ev, status }] }.
// `shared` counts events where I am not out (declined/cancelled) and they are going, maybe or hosting.
export function guestsAcross(events) {
  const byId = new Map()
  for (const ev of events) {
    for (const g of ev.guests) {
      if (!g.userId) continue   // a plus-one typed in by name: nothing stable to find them by again
      const cur = byId.get(g.userId) || { userId: g.userId, name: g.name, photo: g.photo, twitter: g.twitter, shared: 0, events: [] }
      cur.name = cur.name || g.name; cur.photo = cur.photo || g.photo; cur.twitter = cur.twitter || g.twitter
      cur.events.push({ ev, status: g.status })
      if (!ABSENT.has(ev.myStatus) && ATTENDING.has(g.status)) cur.shared++
      byId.set(g.userId, cur)
    }
  }
  return [...byId.values()]
}
