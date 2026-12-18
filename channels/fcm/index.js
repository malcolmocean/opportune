import locationPost from '../../sources/locationPost/index.js'
import { nextLocalHour, CALLME_DEFAULT_MIN, CALLME_MAX_MIN } from '../../queries/dropin/porchlight.js'

// Native push via Firebase Cloud Messaging. The Android app (apps/android) registers its FCM token by
// POSTing { fcmToken } to its opportuneApp ingest URL; nudges go out as data messages and the app renders
// them as heads-up notifications with action buttons. Action taps come back as { nudgeResponse }.
let messaging = null
let startError = null   // set when creds are present but Firebase wouldn't start; warnIfBroken reports it at boot
const PORCHLIGHT = new Set(['open', 'closed', 'ask'])
const PORCHLIGHT_HOURS = 6

export default {
  id: 'fcm', name: 'opportune Android app (push)', description: 'Nudges as native Android notifications with yes/veto buttons.',
  repo: 'https://github.com/malcolmocean/opportune/tree/main/channels/fcm',
  setup: [],
  ready: ctx => ({ ready: !!ctx.env?.FIREBASE_SERVICE_ACCOUNT_JSON && !startError, missing: ctx.env?.FIREBASE_SERVICE_ACCOUNT_JSON ? [] : ['FIREBASE_SERVICE_ACCOUNT_JSON'] }),
  describe: (_ctx, ids) => ids.length ? `${ids.length} ${ids.length === 1 ? 'phone' : 'phones'}` : null,

  async start(ctx) {
    const L = ctx.log('fcm')
    startError = null
    const raw = ctx.env.FIREBASE_SERVICE_ACCOUNT_JSON
    if (!raw) { L.warn('FIREBASE_SERVICE_ACCOUNT_JSON missing; fcm channel disabled (nudges fall through to telegram)'); return }
    let creds
    try { creds = JSON.parse(raw) } catch (e) { startError = `FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON: ${e.message}`; L.error(startError); return }
    try {
      const { initializeApp, cert, getApps } = await import('firebase-admin/app')
      const { getMessaging } = await import('firebase-admin/messaging')
      const app = getApps().find(a => a.name === 'opportune') || initializeApp({ credential: cert(creds) }, 'opportune')
      messaging = getMessaging(app)
      L.info(`firebase project ${creds.project_id} ready`)
    } catch (e) { startError = e.message; throw e }
  },

  // nudge: { id, text, actions: [{key,label}], ... }. identity.external_id is the device's FCM token.
  async send(ctx, person, identity, nudge) {
    if (!messaging) throw new Error('fcm not started')
    const actions = (nudge.actions || []).map(a => ({ key: a.key, label: a.label }))
    try {
      const id = await messaging.send({
        token: identity.external_id,
        data: { nudgeId: nudge.id, text: nudge.text, actions: JSON.stringify(actions), decisionId: nudge.decision_id || '', sentAt: new Date().toISOString() },
        android: { priority: 'high', ttl: ttlMs(nudge.expires_at) },
      })
      return { externalId: id }
    } catch (e) {
      // A dead token (app uninstalled, token rotated) will never work again: drop it so the next nudge goes via telegram.
      if (['messaging/registration-token-not-registered', 'messaging/invalid-registration-token', 'messaging/invalid-argument'].includes(e.code)) {
        ctx.identities.remove('fcm', identity.external_id)
        ctx.log('fcm').warn(`dropped dead token for ${person.display_name} (${e.code})`)
      }
      throw e
    }
  },

  // test hook
  __setMessaging(m) { messaging = m },
  __setStartError(e) { startError = e },
}

// Call after every channel has started. Push creds are configured but Firebase wouldn't start (e.g. systemd mangling
// the private key's \n): every nudge will silently fall back to telegram, so tell each person with the app, once a day.
export async function warnIfBroken(ctx) {
  if (!startError) return 0
  let n = 0
  for (const p of ctx.people.all()) {
    const ids = ctx.people.identities(p.id)
    if (!ids.some(i => i.channel === 'fcm')) continue
    const key = `pushBrokenWarned:${p.id}`
    if (ctx.db.kvGet(key) > Date.now() - 864e5) continue   // a crash-looping service shouldn't spam
    for (const ch of ['telegram', 'email']) {
      const plugin = ctx.plugins.channels[ch], ident = ids.find(i => i.channel === ch)
      if (!plugin?.send || !ident) continue
      try {
        await plugin.send(ctx, p, ident, { id: `push-broken-${Date.now()}`, text: `Heads up: opportune's Android notifications are broken on this node, so nudges will come here instead. Firebase wouldn't start: ${startError}`, actions: [] })
        ctx.db.kvSet(key, Date.now()); n++
        break
      } catch (e) { ctx.log('fcm').warn(`push-broken warning via ${ch} failed:`, e.message) }
    }
  }
  return n
}

// When a status or call me starts: startIn (minutes, up to a day) or startAt (ISO, up to a day ahead); else now.
export const START_MAX_MIN = 24 * 60
function startOf(x) {
  const n = Date.now()
  if (Number(x.startIn) > 0) return new Date(n + Math.min(Number(x.startIn), START_MAX_MIN) * 60e3)
  if (x.startAt && !isNaN(Date.parse(x.startAt))) { const t = new Date(x.startAt).getTime(); if (t > n) return new Date(Math.min(t, n + START_MAX_MIN * 60e3)) }
  return new Date(n)
}
const startLater = x => Number(x.startIn) > 0 || (x.startAt && Date.parse(x.startAt) > Date.now())

// Everything the Android app POSTs to its ingest URL lands here (via sources/opportuneApp). Returns Observation[].
// Shapes: [{lat,lng,...}] | {lat,lng,...} | { fcmToken, device? } | { nudgeResponse: { nudgeId, key } }
//         | { status: { porchlight, note?, startIn? } } | { callme: { on, minutes?, note?, phone?, startIn? } } | { contacts: [{ name, emails, phones }] }. Keys may be combined.
export async function handleAppPayload(ctx, person, body, config = {}) {
  if (!body) return []
  if (Array.isArray(body) || body.lat != null) return locationPost.ingest(ctx, person, config, body)
  const out = []
  if (typeof body.fcmToken === 'string' && body.fcmToken) {
    ctx.people.bind(person.id, 'fcm', body.fcmToken, { device: body.device || null, boundAt: new Date().toISOString() })
    ctx.log('fcm').info(`bound token for ${person.display_name}${body.device?.model ? ` (${body.device.model})` : ''}`)
  }
  if (body.nudgeResponse?.nudgeId && body.nudgeResponse.key) {
    const { nudgeId, key } = body.nudgeResponse
    if (key.startsWith('wish:')) ctx.judge.rate(key.slice(5), 'bad', 'should have nudged: person wished they had been told')   // the suppress was the wrong call
    else await ctx.nudges.respond(nudgeId, key, body.nudgeResponse.note)
  }
  if (body.status && PORCHLIGHT.has(body.status.porchlight)) {
    // { porchlight, hours? | minutes? | until? (ISO or 'morning'), note?, startIn? (minutes) | startAt? (ISO) }.
    // Open is a window: no duration → PORCHLIGHT_HOURS. Closed and ask are modes: no duration → they hold until the next
    // status. 'morning' ends when quiet hours do. A start later than now makes a scheduled status ("on in 30 min for 2h"):
    // the length counts from the start, and it fires its triggers when it starts (core/observations releaseStarted).
    // The porchlight is the household's: a new status (now or scheduled) replaces any scheduled one by any member.
    const st = body.status
    const start = startOf(st)
    const hours = Number(st.minutes) > 0 ? Math.min(Number(st.minutes) / 60, 24) : Number(st.hours) > 0 ? Math.min(Number(st.hours), 24) : null
    let until = null
    if (st.until === 'morning') until = nextLocalHour(ctx.people.get(person.id)?.tz ?? person.tz, ctx.people.policy(person.id).quietHours?.end ?? 8, start).toISOString()
    else if (st.until && !isNaN(Date.parse(st.until))) until = new Date(st.until).toISOString()
    else if (hours) until = new Date(start.getTime() + hours * 3600e3).toISOString()
    else if (st.porchlight === 'open') until = new Date(start.getTime() + PORCHLIGHT_HOURS * 3600e3).toISOString()
    if (until && until <= start.toISOString()) until = null
    if (st.porchlight === 'open' && !until) until = new Date(start.getTime() + PORCHLIGHT_HOURS * 3600e3).toISOString()
    ctx.observations.cancelUpcoming(ctx.households ? ctx.households.memberIds(person.id) : [person.id], 'status')
    out.push({ kind: 'status', at: st.at && !isNaN(Date.parse(st.at)) && !startLater(st) ? new Date(st.at).toISOString() : start.toISOString(), until, data: { porchlight: st.porchlight, note: st.note || null } })
  }
  if (body.callme && typeof body.callme.on === 'boolean') {
    // { on: true, minutes?, note?, startIn? (minutes) | startAt? (ISO) } → open for `minutes` (default CALLME_DEFAULT_MIN)
    // from the start. { on: false } holds until the next one, and drops a scheduled one.
    // phone: the number friends call. Saved as the person's phone identity (the same one Telegram's "share contact" sets).
    const c = body.callme
    if (typeof c.phone === 'string' && /\d{6,}/.test(c.phone.replace(/\D/g, ''))) ctx.people.bind(person.id, 'phone', c.phone.trim().slice(0, 40), { from: 'callme' }, { verified: false })   // typed in, not proved: never merges shadows
    const min = Math.min(Math.max(Number(c.minutes) > 0 ? Number(c.minutes) : CALLME_DEFAULT_MIN, 5), CALLME_MAX_MIN)
    const note = typeof c.note === 'string' && c.note.trim() ? c.note.trim().slice(0, 140) : null
    const start = c.on ? startOf(c) : new Date()
    ctx.observations.cancelUpcoming([person.id], 'callme')
    out.push(c.on ? { kind: 'callme', at: start.toISOString(), until: new Date(start.getTime() + min * 60e3).toISOString(), data: { on: true, note } }
      : { kind: 'callme', at: new Date().toISOString(), until: null, data: { on: false } })
  }
  if (body.home && Number.isFinite(body.home.lat) && Number.isFinite(body.home.lng)) {
    ctx.db.run(`delete from places where owner_id = ? and name = 'home'`, person.id)
    ctx.people.addPlace(person.id, { name: 'home', lat: body.home.lat, lng: body.home.lng, radiusM: body.home.radiusM || 120 })
    ctx.log('fcm').info(`${person.display_name} set home from the app`)
  }
  if (Array.isArray(body.contacts)) {
    const n = ctx.people.addContacts(person.id, body.contacts)
    ctx.log('fcm').info(`${person.display_name}: ${body.contacts.length} contacts → ${n} new entries`)
  }
  if (Array.isArray(body.locations)) out.push(...locationPost.ingest(ctx, person, config, body.locations))
  return out
}

const ttlMs = iso => { if (!iso) return 6 * 3600e3; const d = new Date(iso).getTime() - Date.now(); return Math.max(60e3, Math.min(d, 24 * 3600e3)) }
