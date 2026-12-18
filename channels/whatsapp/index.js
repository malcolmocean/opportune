import { createHmac, timingSafeEqual, randomInt } from 'node:crypto'

// WhatsApp through Meta's WhatsApp Cloud API (Graph API), plain fetch, no SDK. See README.md here for the Meta setup
// and the text of the one message template.
//
// Linking: Settings → "Link WhatsApp" gives a code and a wa.me link; the person sends "link CODE" to our number.
// Their own message proves the number (WhatsApp sends the sender's wa_id) and opens the 24-hour window.
// Identity: kind 'whatsapp', value = wa_id (the number in digits, no +). The number is also bound as their phone when
// no one else holds it (verified: WhatsApp proved it), so friends' contacts can find them.
//
// Sending: inside 24 hours of the person's last message → an interactive message with reply buttons (a list when there
// are more than 3 actions). Outside it → the approved template (WHATSAPP_TEMPLATE) with the nudge text and the app link;
// any reply then opens the window, and the nudge comes back with its buttons.
//
// Inbound (POST /webhooks/whatsapp, signed with WHATSAPP_APP_SECRET): button taps answer the nudge like Telegram's;
// "stop" unlinks; "yes"/"no" or an action's label answers the newest open nudge.
//
// kv: whatsapp:in:<waId> → ms of their last message   whatsapp:pending:<waId> → nudge id sent by template
//     walink:<CODE> → { personId, exp }

const WINDOW_MS = 24 * 3600e3 - 10 * 60e3   // 10 minutes of slack before the 24-hour window closes
const CODE_TTL_MS = 30 * 60e3
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const OPEN_NUDGE_MS = 24 * 3600e3
const REENGAGE = 131047   // Graph error: outside the 24-hour window
export const REQUIRED_ENV = ['WHATSAPP_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_TEMPLATE', 'WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_APP_SECRET']
export const TEMPLATE_NAME = 'opportune_nudge'
export const WEBHOOK_PATH = '/webhooks/whatsapp'
const STOP = /^\s*(stop|unsubscribe|stopp?en|arr[eê]t)\s*[.!]*\s*$/i
const YES = /^\s*(y|yes|yep|yeah|sure|ok)\s*[.!]*\s*$/i
const NO = /^\s*(n|no|nope|not now)\s*[.!]*\s*$/i

let displayNumber = null   // digits of our WhatsApp number, for wa.me links (env WHATSAPP_NUMBER, else read from Graph)

const env = ctx => ctx.env || {}
const graph = ctx => (env(ctx).WHATSAPP_GRAPH_URL || 'https://graph.facebook.com/v23.0').replace(/\/$/, '')
const missingEnv = ctx => REQUIRED_ENV.filter(k => !env(ctx)[k])
const appLink = ctx => `${ctx.people.nodeUrl}/app`
const digits = s => String(s || '').replace(/\D/g, '')

export default {
  id: 'whatsapp', name: 'WhatsApp', description: 'Nudges in WhatsApp with reply buttons.',
  setup: [],

  ready(ctx) { const missing = missingEnv(ctx); return { ready: !missing.length, missing } },
  describe: (_ctx, identities) => identities[0] ? `+${identities[0].external_id}` : null,

  async start(ctx) {
    const L = ctx.log('whatsapp')
    const missing = missingEnv(ctx)
    if (missing.length) return L.warn(`${missing.join(', ')} missing; WhatsApp off`)
    displayNumber = digits(env(ctx).WHATSAPP_NUMBER) || null
    if (!displayNumber) {
      try { displayNumber = digits((await graphCall(ctx, `/${env(ctx).WHATSAPP_PHONE_NUMBER_ID}?fields=display_phone_number`, null, 'GET')).display_phone_number) || null }
      catch (e) { L.warn(`couldn't read our WhatsApp number (set WHATSAPP_NUMBER): ${e.message}`) }
    }
    L.info(`ready${displayNumber ? ` on +${displayNumber}` : ''}`)
  },

  async send(ctx, person, identity, nudge) {
    if (missingEnv(ctx).length) throw new Error('whatsapp not configured')
    const to = identity.external_id
    if (inWindow(ctx, to)) {
      try { return { externalId: await sendInteractive(ctx, to, nudge) } }
      catch (e) { if (e.code !== REENGAGE) throw e }   // the window closed under us: use the template
    }
    const id = await sendTemplate(ctx, to, nudge)
    ctx.db.kvSet(`whatsapp:pending:${to}`, nudge.id)
    return { externalId: id }
  },

  // test hook
  __setNumber(n) { displayNumber = n },
}

// ---- Graph calls ----
export async function graphCall(ctx, path, body, method = 'POST') {
  const r = await globalThis.fetch(`${graph(ctx)}${path}`, {
    method, headers: { authorization: `Bearer ${env(ctx).WHATSAPP_TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await r.json().catch(() => ({}))
  if (!r.ok || data.error) {
    const err = new Error(`whatsapp ${r.status}: ${data.error?.message || 'error'}`.slice(0, 300))
    err.code = data.error?.code
    throw err
  }
  return data
}
const sendMessage = async (ctx, to, msg) => (await graphCall(ctx, `/${env(ctx).WHATSAPP_PHONE_NUMBER_ID}/messages`, { messaging_product: 'whatsapp', recipient_type: 'individual', to, ...msg })).messages?.[0]?.id || null
export const sendText = (ctx, to, text) => sendMessage(ctx, to, { type: 'text', text: { body: String(text).slice(0, 4096), preview_url: true } })

// The interactive form of a nudge: text with up to 3 reply buttons, a list for 4..10 actions, plain text for none.
export function interactiveMessage(nudge) {
  const actions = (nudge.actions || []).slice(0, 10)
  const body = { text: String(nudge.text).slice(0, 1024) }
  if (!actions.length) return { type: 'text', text: { body: body.text, preview_url: true } }
  const id = a => `n:${nudge.id}:${a.key}`.slice(0, 256)
  if (actions.length <= 3) return { type: 'interactive', interactive: { type: 'button', body, action: { buttons: actions.map(a => ({ type: 'reply', reply: { id: id(a), title: clip(label(a), 20) } })) } } }
  return { type: 'interactive', interactive: { type: 'list', body, action: { button: 'Answer', sections: [{ title: 'Answer', rows: actions.map(a => ({ id: id(a), title: clip(label(a), 24) })) }] } } }
}
const sendInteractive = (ctx, to, nudge) => sendMessage(ctx, to, interactiveMessage(nudge))

// The template message: {{1}} = the nudge text (one line; WhatsApp refuses newlines, tabs and runs of spaces in a
// parameter), {{2}} = the app link.
export function templateMessage(ctx, nudge) {
  return {
    type: 'template',
    template: {
      name: env(ctx).WHATSAPP_TEMPLATE, language: { code: env(ctx).WHATSAPP_TEMPLATE_LANG || 'en' },
      components: [{ type: 'body', parameters: [{ type: 'text', text: templateParam(nudge.text) }, { type: 'text', text: `${appLink(ctx)}#nudges` }] }],
    },
  }
}
const sendTemplate = (ctx, to, nudge) => sendMessage(ctx, to, templateMessage(ctx, nudge))
export const templateParam = s => clip(String(s || '').replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim(), 700) || 'Something came up.'
const label = a => (a.key === 'bad' ? 'Don\'t bug me' : a.label)   // WhatsApp buttons hold 20 characters
const clip = (s, n) => { s = String(s || '').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s }

export const inWindow = (ctx, waId) => (Number(ctx.db.kvGet(`whatsapp:in:${waId}`)) || 0) > Date.now() - WINDOW_MS

// ---- linking ----
// → { code, url (wa.me link, null when our number is unknown), number }
export function linkCode(ctx, personId) {
  let code
  do { code = Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('') } while (ctx.db.kvGet(`walink:${code}`))
  ctx.db.kvSet(`walink:${code}`, { personId, exp: Date.now() + CODE_TTL_MS })
  return { code, number: displayNumber ? `+${displayNumber}` : null, url: displayNumber ? `https://wa.me/${displayNumber}?text=${encodeURIComponent(`link ${code}`)}` : null }
}
export function unlink(ctx, personId) {
  let n = 0
  for (const i of ctx.people.identities(personId).filter(i => i.channel === 'whatsapp')) {
    if (ctx.identities.remove('whatsapp', i.external_id)) n++
    ctx.db.kvSet(`whatsapp:pending:${i.external_id}`, null)
  }
  return n
}

// ---- webhook ----
export function checkSignature(secret, raw, header) {
  if (!secret || typeof raw !== 'string' || !/^sha256=[0-9a-f]{64}$/i.test(header || '')) return false
  const want = Buffer.from(createHmac('sha256', secret).update(raw, 'utf8').digest('hex'), 'hex')
  return timingSafeEqual(want, Buffer.from(header.slice(7), 'hex'))
}

export function mountWhatsApp(app, ctx) {
  const L = ctx.log('whatsapp')
  // Meta's verification handshake when the webhook URL is saved in the app dashboard
  app.get(WEBHOOK_PATH, (req, res) => {
    const vt = env(ctx).WHATSAPP_VERIFY_TOKEN
    if (vt && req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === vt) return res.type('text').send(String(req.query['hub.challenge'] || ''))
    res.sendStatus(403)
  })
  app.post(WEBHOOK_PATH, async (req, res) => {
    if (missingEnv(ctx).length) return res.sendStatus(503)
    if (!checkSignature(env(ctx).WHATSAPP_APP_SECRET, req.rawBody, req.get('x-hub-signature-256'))) { L.warn('webhook with a bad signature'); return res.sendStatus(401) }
    res.sendStatus(200)   // answer at once; Meta retries slow webhooks
    try { await handleWebhook(ctx, req.body) } catch (e) { L.error('webhook failed:', e.message) }
  })
}

// Walk a webhook body: every inbound message, in order. Statuses (sent/delivered/read/failed) are only logged.
export async function handleWebhook(ctx, body) {
  const L = ctx.log('whatsapp')
  for (const entry of body?.entry || []) {
    for (const ch of entry.changes || []) {
      const v = ch.value || {}
      for (const s of v.statuses || []) if (s.status === 'failed') L.warn(`message to ${s.recipient_id} failed: ${s.errors?.[0]?.title || s.errors?.[0]?.message || 'unknown'}`)
      for (const m of v.messages || []) await handleMessage(ctx, m, v.contacts?.find(c => c.wa_id === m.from))
    }
  }
}

async function handleMessage(ctx, m, contact) {
  const L = ctx.log('whatsapp')
  const waId = digits(m.from)
  if (!waId) return
  ctx.db.kvSet(`whatsapp:in:${waId}`, Date.now())
  const text = m.type === 'text' ? String(m.text?.body || '') : m.type === 'button' ? String(m.button?.text || m.button?.payload || '') : ''
  const replyId = m.type === 'interactive' ? (m.interactive?.button_reply?.id || m.interactive?.list_reply?.id) : null
  let person = ctx.people.identify('whatsapp', waId)

  const link = text.match(/\blink\s+([A-Z0-9]{6})\b/i)
  if (link) {
    const code = link[1].toUpperCase(), rec = ctx.db.kvGet(`walink:${code}`)
    if (!rec || rec.exp < Date.now()) return sendText(ctx, waId, `That code has expired. In the opportune app, open Settings and tap "Link WhatsApp" again: ${appLink(ctx)}`)
    ctx.db.kvSet(`walink:${code}`, null)
    if (person && person.id !== rec.personId) return sendText(ctx, waId, `This WhatsApp number is already linked to another opportune account. Send "stop" from it first to unlink it.`)
    ctx.people.bind(rec.personId, 'whatsapp', waId, { name: contact?.profile?.name || null, linkedAt: new Date().toISOString() })
    const phoneOwner = ctx.people.identify('phone', `+${waId}`)
    if (!phoneOwner) ctx.people.bind(rec.personId, 'phone', `+${waId}`, { from: 'whatsapp' })   // WhatsApp proved the number
    person = ctx.people.get(rec.personId)
    L.info(`linked ${person.display_name}`)
    return sendText(ctx, waId, `Linked, ${person.display_name}. Nudges can reach you here now, with buttons to answer. Send "stop" any time to turn this off.`)
  }
  if (!person) return sendText(ctx, waId, `This is opportune's nudge line. To get nudges here, open Settings in the app and tap "Link WhatsApp": ${appLink(ctx)}`)

  if (STOP.test(text)) {
    unlink(ctx, person.id)
    L.info(`${person.display_name} sent stop`)
    return sendText(ctx, waId, 'Stopped. No more nudges here. To turn WhatsApp on again, use Settings in the app.')
  }
  if (replyId) {
    const [t, nudgeId, ...rest] = replyId.split(':')
    if (t === 'n') return answer(ctx, person, waId, nudgeId, rest.join(':'))
    return
  }
  // A reply after a template: send the nudge again with its buttons, now that the window is open.
  const pendingId = ctx.db.kvGet(`whatsapp:pending:${waId}`)
  const open = openNudge(ctx, person.id, pendingId)
  if (open && text) {
    const act = (open.actions || []).find(a => a.label?.toLowerCase() === text.trim().toLowerCase() || a.key === text.trim().toLowerCase())
      || (YES.test(text) && open.actions.find(a => a.key === 'yes')) || (NO.test(text) && open.actions.find(a => a.key === 'no'))
    if (act) return answer(ctx, person, waId, open.id, act.key)
  }
  if (pendingId) {
    ctx.db.kvSet(`whatsapp:pending:${waId}`, null)
    const n = open?.id === pendingId ? open : null
    if (n) return sendInteractive(ctx, waId, { ...n, actions: withBad(n.actions) })
  }
  return sendText(ctx, waId, `Replies here answer nudges. Send "stop" to turn WhatsApp off. Everything else is in the app: ${appLink(ctx)}`)
}

async function answer(ctx, person, waId, nudgeId, key) {
  const n = ctx.nudges.get(nudgeId)
  if (!n || n.person_id !== person.id) return sendText(ctx, waId, 'That button has expired.')
  ctx.db.kvSet(`whatsapp:pending:${waId}`, null)
  if (key.startsWith('wish:')) { ctx.judge.rate(key.slice(5), 'bad', 'should have nudged: person wished they had been told'); await ctx.nudges.respond(nudgeId, key); return sendText(ctx, waId, "Noted. I'll speak up about that kind of thing.") }
  await ctx.nudges.respond(nudgeId, key)
  if (key === 'bad') return sendText(ctx, waId, 'Noted. Fewer of those.')
  if (key === 'yes') return sendText(ctx, waId, 'Go get it.')
}

// The nudge a plain-text reply is about: the template-sent one, else the newest unanswered one from the last day.
function openNudge(ctx, personId, preferId) {
  const pref = preferId && ctx.nudges.get(preferId)
  if (pref && pref.person_id === personId && !pref.response) return pref
  const since = new Date(Date.now() - OPEN_NUDGE_MS).toISOString()
  const n = ctx.nudges.recent(personId, 5).find(x => !x.response && x.created_at >= since && (x.channel || '').split(',').includes('whatsapp'))
  return n || null
}
const withBad = a => (a || []).some(x => x.key === 'bad') ? a : [...(a || []), { key: 'bad', label: "Shouldn't have bugged me" }]
