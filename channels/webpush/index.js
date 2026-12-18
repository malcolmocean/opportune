import { generateRequestDetails } from 'web-push'

// Web Push: nudges as system notifications from the browser or the home-screen app (PWA), no native app needed.
// The service worker (web/sw.js) only shows the push and opens the app on a tap: /app?nudge=<id>&act=<key>#nudges,
// where web/app.js answers the nudge with its own token. The worker holds no credential.
//
// A subscription is an identity: kind 'webpush', value = the push endpoint, meta = { keys: { p256dh, auth }, ua }.
// One per browser or device; `fanout` sends to all of them. A 404/410 from the push service means the subscription is
// gone (uninstalled, permission revoked): it is removed.
//
// iPhone: Safari delivers Web Push only to a site added to the Home Screen (iOS 16.4+). The app shows a guide.
//
// Env: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY (`npx web-push generate-vapid-keys`), VAPID_SUBJECT (mailto: or https: URL).
// The request is built by the web-push library and sent with globalThis.fetch (read at call time, so tests can stub it).

const MAX_ACTIONS = 2   // Chrome shows two action buttons; others show none, and a tap opens the app
const missingEnv = ctx => ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY'].filter(k => !ctx.env?.[k])
export const publicKey = ctx => ctx.env?.VAPID_PUBLIC_KEY || null

export default {
  id: 'webpush', name: 'Web Push', description: 'Nudges as notifications from the browser or the home-screen app.',
  setup: [],
  fanout: true,

  ready(ctx) { const missing = missingEnv(ctx); return { ready: !missing.length, missing } },
  describe: (_ctx, identities) => identities.length ? `${identities.length} ${identities.length === 1 ? 'device' : 'devices'}` : null,

  async start(ctx) {
    const missing = missingEnv(ctx)
    if (missing.length) return ctx.log('webpush').warn(`${missing.join(', ')} missing; Web Push off`)
    ctx.log('webpush').info('ready')
  },

  async send(ctx, person, identity, nudge) {
    const missing = missingEnv(ctx)
    if (missing.length) throw new Error('webpush not configured')
    const sub = { endpoint: identity.external_id, keys: identity.meta?.keys }
    if (!sub.keys?.p256dh || !sub.keys?.auth) throw new Error('webpush subscription has no keys')
    const payload = JSON.stringify(pushPayload(ctx, nudge))
    const d = generateRequestDetails(sub, payload, {
      vapidDetails: { subject: ctx.env.VAPID_SUBJECT || `mailto:hello@${new URL(ctx.people.nodeUrl).hostname}`, publicKey: ctx.env.VAPID_PUBLIC_KEY, privateKey: ctx.env.VAPID_PRIVATE_KEY },
      TTL: ttlSec(nudge.expires_at), urgency: nudge.urgent ? 'high' : 'normal', topic: topicOf(nudge.id),
    })
    const r = await globalThis.fetch(d.endpoint, { method: d.method, headers: d.headers, body: d.body })
    if (r.status === 404 || r.status === 410) {
      ctx.identities.remove('webpush', identity.external_id)
      ctx.log('webpush').info(`dropped a gone subscription for ${person.display_name}`)
      throw new Error(`webpush subscription gone (${r.status})`)
    }
    if (!r.ok) throw new Error(`webpush ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`)
    return { externalId: r.headers.get('location') || null }
  },
}

// What the service worker gets. Short, so it fits the push size limit (about 4 KB) with room to spare.
export function pushPayload(ctx, nudge) {
  const actions = (nudge.actions || []).filter(a => a.key !== 'bad' && !a.key.startsWith('wish:')).slice(0, MAX_ACTIONS)
    .map(a => ({ action: a.key.slice(0, 100), title: String(a.label).slice(0, 40) }))
  return { nudgeId: nudge.id, title: 'opportune', body: String(nudge.text).slice(0, 1000), actions, url: `/app?nudge=${encodeURIComponent(nudge.id)}#nudges` }
}

// Bind a browser's PushSubscription (its toJSON()) to a person. → { ok } | { error }
export function subscribe(ctx, personId, sub, ua) {
  const endpoint = typeof sub?.endpoint === 'string' ? sub.endpoint : ''
  const keys = sub?.keys
  if (!/^https:\/\//.test(endpoint) || endpoint.length > 1000) return { error: 'not a push subscription' }
  if (typeof keys?.p256dh !== 'string' || typeof keys?.auth !== 'string' || keys.p256dh.length > 200 || keys.auth.length > 100) return { error: 'the subscription has no keys' }
  ctx.people.bind(personId, 'webpush', endpoint, { keys: { p256dh: keys.p256dh, auth: keys.auth }, ua: String(ua || '').slice(0, 160), at: new Date().toISOString() })
  return { ok: true }
}
// Remove one subscription, only when it is this person's. → boolean
export function unsubscribe(ctx, personId, endpoint) {
  const mine = ctx.people.identities(personId).some(i => i.channel === 'webpush' && i.external_id === endpoint)
  return mine ? ctx.identities.remove('webpush', endpoint) : false
}

const ttlSec = iso => { if (!iso) return 6 * 3600; const s = Math.round((new Date(iso).getTime() - Date.now()) / 1000); return Math.max(60, Math.min(s, 24 * 3600)) }
// Topic (url-safe base64, ≤ 32 chars): a newer push with the same topic replaces an undelivered older one
const topicOf = id => String(id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || undefined
