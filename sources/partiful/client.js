// A read-only Partiful client for the node: the parts of pairtaifail (TOOLS_ORG/pairtaifail) that the poll needs, in
// plain JS. Partiful is Firebase: a long-lived refresh token → a 1-hour ID token at securetoken.googleapis.com, then
// callable functions at api.partiful.com/<fn> and Firestore REST reads.
//
// READ ONLY. Writes on Partiful (RSVP, invite, comment, edit) notify real people, so call() refuses any function whose
// name does not start with "get", and Firestore is only ever read with GET.
import { slimEvent } from './snapshot.js'

const API = 'https://api.partiful.com'
const FIREBASE_KEY = 'AIzaSyCky6PJ7cHRdBKk5X7gjuWERWaKWBHr4_k'   // Partiful's public web key (referrer-locked, so we send Referer)
const FIRESTORE = 'https://firestore.googleapis.com/v1/projects/getpartiful/databases/(default)/documents'
const BROWSER = { Referer: 'https://partiful.com/', Origin: 'https://partiful.com' }
const READ = /^get[A-Z]/

export class PartifulAuthError extends Error {}

export function makeClient({ refreshToken, fetch = globalThis.fetch }) {
  let tok = null   // { idToken, refreshToken, uid, expiresAt }
  const C = {
    async token(force = false) {
      if (!force && tok && tok.expiresAt - Date.now() > 120e3) return tok
      const res = await fetch(`https://securetoken.googleapis.com/v1/token?key=${FIREBASE_KEY}`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...BROWSER },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tok?.refreshToken || refreshToken }).toString(),
      })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) throw new PartifulAuthError(`Partiful did not accept the token (${j?.error?.message || res.status}). Paste a new one.`)
      tok = { idToken: j.id_token, refreshToken: j.refresh_token || refreshToken, uid: j.user_id, expiresAt: Date.now() + Number(j.expires_in || 3600) * 1e3 }
      return tok
    },
    // the refresh token Firebase handed back (it can rotate); the caller stores it again when it changed
    get refreshToken() { return tok?.refreshToken || refreshToken },

    async call(fn, params = {}, paging) {
      if (!READ.test(fn)) throw new Error(`refusing to call ${fn}: this client only reads (get*)`)
      for (let attempt = 0; ; attempt++) {
        const { idToken } = await C.token(attempt > 0)
        const res = await fetch(`${API}/${fn}`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${idToken}`, ...BROWSER },
          body: JSON.stringify({ data: { params, ...(paging ? { paging } : {}) } }),
        })
        const j = await res.json().catch(() => ({ error: { status: String(res.status), message: res.statusText } }))
        if (res.status === 401 && attempt === 0) continue
        if (j.error) throw Object.assign(new Error(`${fn}: ${j.error.status} ${j.error.message || ''}`.trim()), { status: j.error.status, fn })
        return j.result
      }
    },

    async list(path) {
      const out = []
      let pageToken
      do {
        const { idToken } = await C.token()
        const qs = new URLSearchParams({ pageSize: '300', ...(pageToken ? { pageToken } : {}) })
        const res = await fetch(`${FIRESTORE}/${path}?${qs}`, { method: 'GET', headers: { authorization: `Bearer ${idToken}` } })
        const j = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(`Firestore ${path}: ${res.status} ${j?.error?.message || ''}`.trim())
        out.push(...(j.documents || []).map(decodeDoc))
        pageToken = j.nextPageToken
      } while (pageToken)
      return out
    },

    // getGuests refuses hosts ("User is host"); hosts read the events/{id}/guests subcollection, like the web app.
    async guests(eventId) {
      try {
        const all = []
        let cursor
        for (let page = 0; page < 20; page++) {
          const r = await C.call('getGuests', { eventId, includeInvitedGuests: true }, { cursor, maxResults: 500 })
          all.push(...(r?.data || []))
          cursor = r?.nextCursor
          if (!cursor) break
        }
        return all
      } catch (e) {
        if (e.status === 'FAILED_PRECONDITION' && /host/i.test(e.message)) return C.list(`events/${eventId}/guests`)
        throw e
      }
    },

    // The snapshot the source ingests: upcoming events, and past ones from the last `pastDays`, each with its guests.
    async snapshot({ pastDays = 60, maxEvents = 40 } = {}) {
      const { uid } = await C.token()
      const home = (await C.call('getMyUpcomingEventsForHomePage'))?.data || {}
      const since = Date.now() - pastDays * 864e5
      const listed = [...(home.upcomingEvents || []), ...(home.initialPastEvents || []).filter(e => new Date(e.startDate) >= since)].slice(0, maxEvents)
      const events = []
      for (const e of listed) {
        let guests = []
        try { guests = await C.guests(e.id) } catch (err) { if (err instanceof PartifulAuthError) throw err }   // a hidden guest list is fine
        events.push(slimEvent(e, guests))
      }
      return { source: 'pairtaifail', version: 1, at: new Date().toISOString(), me: { uid }, events }
    },
  }
  return C
}

// Firestore REST value → plain JS (read side only)
function decode(v) {
  if ('nullValue' in v) return null
  if ('booleanValue' in v) return v.booleanValue
  if ('integerValue' in v) return Number(v.integerValue)
  if ('doubleValue' in v) return v.doubleValue
  if ('stringValue' in v) return v.stringValue
  if ('timestampValue' in v) return v.timestampValue
  if ('referenceValue' in v) return v.referenceValue.replace(/^projects\/[^/]+\/databases\/[^/]+\/documents\//, '')
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decode)
  if ('mapValue' in v) return Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, decode(x)]))
  return null
}
const decodeDoc = d => ({ id: d.name.split('/').pop(), ...Object.fromEntries(Object.entries(d.fields || {}).map(([k, x]) => [k, decode(x)])) })
