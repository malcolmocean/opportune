import { zonedTime } from '../../core/time.js'

// Google Calendar through the person's Google account (core/google.js): the connect is read only.
// Read: events from the calendars they have ticked in Google, 30 days back to 60 days ahead → `event` observations
// (busy unless the event is "free" or they declined it). Write: addEvent(), only on the person's own action
// (POST /api/app/google/calendar/events, e.g. "add this plan to my calendar"), and only with a write scope
// (ctx.google.canWrite; the route answers 403 without one). Google asks for that scope at the first tap on "Add to
// Google Calendar" (POST /api/app/google/write); the app can also open a prefilled Google Calendar page, with no permission.
// Connected through "Connect Google" on the Sources screen, never through the generic setup form.

const API = 'https://www.googleapis.com/calendar/v3'
const MAX_CALENDARS = 12
const MAX_EVENTS = 2000

export default {
  id: 'googleCalendar',
  google: 'calendar',
  name: 'Google Calendar',
  description: 'Reads your Google calendars so your agent knows when you\'re free and which plans you share with friends. Adds an event only when you ask.',
  repo: 'https://github.com/malcolmocean/opportune/tree/main/sources/googleCalendar',
  kinds: ['event'],
  intervalMin: 15,
  setup: [],

  async poll(ctx, person) {
    const lo = new Date(Date.now() - 30 * 864e5).toISOString(), hi = new Date(Date.now() + 60 * 864e5).toISOString()
    const cals = await calendars(ctx, person.id)
    const out = []
    for (const cal of cals) {
      let pageToken
      do {
        const r = await ctx.google.api(person.id, `${API}/calendars/${encodeURIComponent(cal.id)}/events`, {
          query: { timeMin: lo, timeMax: hi, singleEvents: 'true', orderBy: 'startTime', maxResults: 250, pageToken },
        })
        for (const ev of r?.items || []) { const o = toObservation(ev, cal, person.tz); if (o) out.push(o) }
        pageToken = r?.nextPageToken
      } while (pageToken && out.length < MAX_EVENTS)
    }
    return out
  },
}

// The calendars the person shows in Google (selected), primary first. Falls back to primary alone.
export async function calendars(ctx, personId) {
  try {
    const r = await ctx.google.api(personId, `${API}/users/me/calendarList`, { query: { minAccessRole: 'reader', maxResults: 100 } })
    const list = (r?.items || []).filter(c => c.selected || c.primary).filter(c => !c.hidden && !c.deleted)
    list.sort((a, b) => (b.primary ? 1 : 0) - (a.primary ? 1 : 0))
    if (list.length) return list.slice(0, MAX_CALENDARS).map(c => ({ id: c.id, name: c.summaryOverride || c.summary || c.id, primary: !!c.primary, tz: c.timeZone || null }))
  } catch (e) { if (e.status !== 403) throw e }
  return [{ id: 'primary', name: 'primary', primary: true, tz: null }]
}

export function toObservation(ev, cal = { id: 'primary' }, tz = 'UTC') {
  if (!ev || ev.status === 'cancelled') return null
  const allDay = !!ev.start?.date
  const at = allDay ? dayStart(ev.start.date, cal.tz || tz) : ev.start?.dateTime && new Date(ev.start.dateTime).toISOString()
  if (!at) return null
  const until = allDay ? (ev.end?.date ? dayStart(ev.end.date, cal.tz || tz) : null) : ev.end?.dateTime ? new Date(ev.end.dateTime).toISOString() : null
  const me = (ev.attendees || []).find(a => a.self)
  const declined = me?.responseStatus === 'declined'
  return {
    kind: 'event', at, until,
    dedupeKey: `${cal.id}:${ev.id}`,
    data: {
      title: ev.summary || '(untitled)', start: at, end: until, allDay, location: ev.location || null,
      description: (ev.description || '').slice(0, 500),
      url: firstUrl(ev.description) || ev.hangoutLink || ev.htmlLink || null, provider: 'google',
      attendees: (ev.attendees || []).filter(a => !a.resource).map(a => ({ name: a.displayName || null, email: a.email || null, rsvp: a.responseStatus || null })).filter(a => a.name || a.email),
      status: ev.status || null, rsvpStatus: declined ? 'declined' : me ? ({ accepted: 'going', tentative: 'maybe', needsAction: 'invited' }[me.responseStatus] || null) : null,
      busy: ev.transparency !== 'transparent' && !declined, calendar: cal.name || cal.id,
    },
  }
}

// Write: one event on the person's primary calendar. Nobody gets an invitation email (sendUpdates: none) unless asked.
// → { id, htmlLink }
export async function addEvent(ctx, personId, { title, start, end, location, description, attendees = [], notify = false } = {}) {
  if (!title || !start) throw Object.assign(new Error('title and start required'), { status: 400 })
  const s = new Date(start), e = end ? new Date(end) : new Date(s.getTime() + 3600e3)
  if (isNaN(s) || isNaN(e) || e <= s) throw Object.assign(new Error('bad start or end'), { status: 400 })
  const body = {
    summary: String(title).slice(0, 300), location: location ? String(location).slice(0, 300) : undefined,
    description: `${description ? `${String(description).slice(0, 2000)}\n\n` : ''}Added by opportune.`,
    start: { dateTime: s.toISOString() }, end: { dateTime: e.toISOString() },
    attendees: attendees.filter(Boolean).slice(0, 20).map(email => ({ email })),
  }
  const r = await ctx.google.api(personId, `${API}/calendars/primary/events`, { method: 'POST', query: { sendUpdates: notify ? 'all' : 'none' }, body })
  return { id: r.id, htmlLink: r.htmlLink || null }
}

const dayStart = (date, tz) => { const [year, month, day] = date.split('-').map(Number); return zonedTime(tz || 'UTC', { year, month, day }).toISOString() }
const firstUrl = s => (s || '').replace(/<[^>]+>/g, ' ').match(/https?:\/\/[^\s"<>]+/)?.[0] || null
