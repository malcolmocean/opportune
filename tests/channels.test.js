// Phase 8 channels: the per-person channel order (core/channels.js + core/nudges.js), Web Push (channels/webpush),
// WhatsApp Cloud API against a fake Graph API (channels/whatsapp), and the Settings API (web/channels.js).
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createECDH, createHmac, randomBytes, hkdfSync, createDecipheriv } from 'node:crypto'
import { generateVAPIDKeys } from 'web-push'
import { buildContext } from '../core/context.js'
import { mountWeb, manageUrl } from '../web/routes.js'
import { DEFAULT_ORDER, isUrgent } from '../core/channels.js'
import webpush, { pushPayload, subscribe } from '../channels/webpush/index.js'
import whatsapp, { mountWhatsApp, checkSignature, templateParam, interactiveMessage, WEBHOOK_PATH } from '../channels/whatsapp/index.js'

const realFetch = globalThis.fetch
const vapid = generateVAPIDKeys()
const WA = { WHATSAPP_TOKEN: 'wa-token', WHATSAPP_PHONE_NUMBER_ID: '1111', WHATSAPP_TEMPLATE: 'opportune_nudge', WHATSAPP_VERIFY_TOKEN: 'verify-me', WHATSAPP_APP_SECRET: 'app-secret', WHATSAPP_GRAPH_URL: 'https://graph.test/v23.0' }
let ctx, server, base, mal, jess, token
let graph = [], pushes = [], graphReply = null, pushStatus = 201

const j = async (path, { method = 'GET', body, headers = {}, raw } = {}) => {
  const r = await realFetch(`${base}${path}`, { method, headers: { 'x-manage-token': token, ...(body || raw ? { 'content-type': 'application/json' } : {}), ...headers }, body: raw ?? (body ? JSON.stringify(body) : undefined) })
  const text = await r.text()
  let json = null; try { json = JSON.parse(text) } catch {}
  return { status: r.status, body: json, text }
}
// a browser's push subscription: a P-256 key pair and an auth secret, so the test can decrypt what the node sent
function fakeBrowser(endpoint = `https://push.test/sub/${randomBytes(4).toString('hex')}`) {
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys()
  const auth = randomBytes(16)
  return { ecdh, auth, sub: { endpoint, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } } }
}
// RFC 8291 (aes128gcm) decryption, from the receiver's side
function decrypt(browser, body) {
  const salt = body.subarray(0, 16), idlen = body[20], asPub = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen)
  const secret = browser.ecdh.computeSecret(asPub)
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), browser.ecdh.getPublicKey(), asPub])
  const ikm = Buffer.from(hkdfSync('sha256', secret, browser.auth, info, 32))
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12))
  const d = createDecipheriv('aes-128-gcm', cek, nonce)
  d.setAuthTag(ct.subarray(ct.length - 16))
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()])
  return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString())
}
const sign = raw => `sha256=${createHmac('sha256', WA.WHATSAPP_APP_SECRET).update(raw).digest('hex')}`
const hook = async body => { const raw = JSON.stringify(body); return j(WEBHOOK_PATH, { method: 'POST', raw, headers: { 'x-hub-signature-256': sign(raw) } }) }
const inbound = (from, msg) => hook({ object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: WA.WHATSAPP_PHONE_NUMBER_ID }, contacts: [{ wa_id: from, profile: { name: 'Mal' } }], messages: [{ from, id: `wamid.${Math.random()}`, timestamp: '1', ...msg }] } }] }] })
const settle = () => new Promise(r => setTimeout(r, 30))   // the webhook answers 200 first, then works
const sentTo = to => graph.filter(g => g.body?.to === to)

before(async () => {
  ctx = await buildContext({ ...process.env, ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '', NODE_URL: 'http://node.test', VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: 'mailto:test@node.test', ...WA }, { dbPath: ':memory:' })
  const app = express()
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf.toString() } }))
  mountWhatsApp(app, ctx)
  await mountWeb(app, ctx)
  await new Promise(r => { server = app.listen(0, r) })
  base = `http://127.0.0.1:${server.address().port}`
  mal = ctx.people.create({ displayName: 'Mal' })
  jess = ctx.people.create({ displayName: 'Jess' })
  for (const p of [mal, jess]) ctx.people.update(p.id, { onboarding: { step: 'done' } })
  token = new URL(manageUrl(ctx, mal.id)).searchParams.get('token')
  whatsapp.__setNumber('15550001111')
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    if (u.startsWith('https://graph.test/')) {
      const body = init.body ? JSON.parse(init.body) : null
      graph.push({ url: u, method: init.method, auth: init.headers?.authorization, body })
      const r = graphReply ? graphReply(body) : null
      if (r) return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } })
      return new Response(JSON.stringify({ messaging_product: 'whatsapp', messages: [{ id: `wamid.out${graph.length}` }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (u.startsWith('https://push.test/')) {
      pushes.push({ url: u, headers: init.headers, body: Buffer.from(init.body) })
      return new Response('', { status: pushStatus, headers: { location: `${u}/msg${pushes.length}` } })
    }
    return realFetch(url, init)
  }
})
after(() => { server.close(); globalThis.fetch = realFetch })
beforeEach(() => { graph = []; pushes = []; graphReply = null; pushStatus = 201 })

// ---------- channel order ----------
test('default order, then the person\'s own order and off list; unknown ids dropped', () => {
  assert.deepEqual(DEFAULT_ORDER, ['fcm', 'webpush', 'whatsapp', 'telegram', 'sms', 'email'])
  assert.equal(ctx.channels.order(jess.id)[0], 'fcm')
  const p = ctx.channels.setPrefs(jess.id, { order: ['telegram', 'nope', 'whatsapp'], off: ['email'] })
  assert.deepEqual(p.order, ['telegram', 'whatsapp'])
  assert.deepEqual(ctx.channels.order(jess.id).slice(0, 4), ['telegram', 'whatsapp', 'fcm', 'webpush'])
  assert.equal(p.urgentTwo, true)
  ctx.channels.setPrefs(jess.id, { order: [], off: [] })
})

test('a nudge goes to the first channel that works; a throwing one passes it on; off ones are skipped', async () => {
  const got = []
  const saved = { ...ctx.plugins.channels }
  ctx.plugins.channels.telegram = { id: 'telegram', send: async (_c, _p, i, n) => { got.push(['telegram', i.external_id, n.text]); return { externalId: 't1' } } }
  ctx.plugins.channels.whatsapp = { id: 'whatsapp', send: async () => { throw new Error('down') } }
  ctx.people.bind(jess.id, 'telegram', '777')
  ctx.people.bind(jess.id, 'whatsapp', '15557770000')
  try {
    const n = await ctx.nudges.send(jess.id, { text: 'hi', actions: [{ key: 'yes', label: 'Yes' }] })
    assert.equal(n.channel, 'telegram')                       // whatsapp (earlier) threw
    assert.deepEqual(got, [['telegram', '777', 'hi']])
    ctx.channels.setPrefs(jess.id, { off: ['telegram'] })
    const n2 = await ctx.nudges.send(jess.id, { text: 'again', actions: [] })
    assert.equal(n2.channel, null)                            // whatsapp throws, telegram is off, nothing else linked
    assert.equal(ctx.nudges.get(n2.id).channel, null)
  } finally {
    Object.assign(ctx.plugins.channels, saved)
    ctx.channels.setPrefs(jess.id, { off: [] })
    ctx.identities.remove('telegram', '777'); ctx.identities.remove('whatsapp', '15557770000')
  }
})

test('urgent goes to two channels (unless urgentTwo is off); isUrgent reads the kind or the evidence', async () => {
  const got = []
  const saved = { ...ctx.plugins.channels }
  for (const id of ['telegram', 'email']) ctx.plugins.channels[id] = { id, send: async () => { got.push(id); return { externalId: id } } }
  ctx.people.bind(jess.id, 'telegram', '778'); ctx.people.bind(jess.id, 'email', 'jess@example.com')
  try {
    const n = await ctx.nudges.send(jess.id, { text: 'now!', urgent: true })
    assert.deepEqual(got, ['telegram', 'email'])
    assert.equal(ctx.nudges.get(n.id).channel, 'telegram,email')
    got.length = 0
    ctx.channels.setPrefs(jess.id, { urgentTwo: false })
    await ctx.nudges.send(jess.id, { text: 'now!', urgent: true })
    assert.deepEqual(got, ['telegram'])
  } finally {
    Object.assign(ctx.plugins.channels, saved)
    ctx.channels.setPrefs(jess.id, { urgentTwo: true })
    ctx.identities.remove('telegram', '778'); ctx.identities.remove('email', 'jess@example.com')
  }
  assert.equal(isUrgent({ kind: 'messageElevation' }), true)
  assert.equal(isUrgent({ kind: 'nearby', evidence: [{ urgent: true }] }), true)
  assert.equal(isUrgent({ kind: 'nearby', evidence: [] }), false)
})

// ---------- Web Push ----------
test('webpush: subscribe checks the shape; send encrypts to every device with VAPID; the worker gets the nudge', async () => {
  const a = fakeBrowser(), b = fakeBrowser()
  assert.ok(subscribe(ctx, jess.id, { endpoint: 'http://insecure', keys: a.sub.keys }).error)
  assert.ok(subscribe(ctx, jess.id, { endpoint: a.sub.endpoint }).error)
  assert.deepEqual(subscribe(ctx, jess.id, a.sub), { ok: true })
  assert.deepEqual(subscribe(ctx, jess.id, b.sub), { ok: true })
  const n = await ctx.nudges.send(jess.id, { text: 'Eileen is two blocks away', actions: [{ key: 'yes', label: 'Go' }, { key: 'no', label: 'Not now' }, { key: 'snooze', label: 'Later' }] })
  assert.equal(n.channel, 'webpush')
  assert.equal(pushes.length, 2)                              // fanout: both devices
  const p = pushes.find(x => x.url === a.sub.endpoint)
  assert.equal(p.headers['Content-Encoding'], 'aes128gcm')
  assert.match(p.headers.Authorization, /^vapid t=.+, k=/)
  const msg = decrypt(a, p.body)
  assert.equal(msg.nudgeId, n.id)
  assert.equal(msg.body, 'Eileen is two blocks away')
  assert.deepEqual(msg.actions, [{ action: 'yes', title: 'Go' }, { action: 'no', title: 'Not now' }])   // two buttons; never "bad"
  assert.equal(msg.url, `/app?nudge=${n.id}#nudges`)
})

test('webpush: a gone subscription (410) is dropped and the nudge moves on', async () => {
  pushStatus = 410
  const before = ctx.people.identities(jess.id).filter(i => i.channel === 'webpush').length
  assert.ok(before >= 1)
  const n = await ctx.nudges.send(jess.id, { text: 'x' })
  assert.equal(n.channel, null)
  assert.equal(ctx.people.identities(jess.id).filter(i => i.channel === 'webpush').length, 0)
})

test('webpush payload leaves out wish: and bad keys', () => {
  const p = pushPayload(ctx, { id: 'n1', text: 't', actions: [{ key: 'wish:d1', label: 'Should have told me' }, { key: 'bad', label: 'x' }, { key: 'yes', label: 'Yes' }] })
  assert.deepEqual(p.actions, [{ action: 'yes', title: 'Yes' }])
})

// ---------- WhatsApp ----------
test('whatsapp webhook: the verify handshake, and a bad signature is refused', async () => {
  const ok = await j(`${WEBHOOK_PATH}?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=12345`)
  assert.equal(ok.status, 200); assert.equal(ok.text, '12345')
  assert.equal((await j(`${WEBHOOK_PATH}?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1`)).status, 403)
  const raw = JSON.stringify({ entry: [] })
  assert.equal((await j(WEBHOOK_PATH, { method: 'POST', raw, headers: { 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) } })).status, 401)
  assert.equal((await j(WEBHOOK_PATH, { method: 'POST', raw })).status, 401)
  assert.equal(checkSignature('s', '{}', sign('{}')), false)    // other secret
})

test('whatsapp: link with a code from Settings binds the number (and the phone); unknown senders get a pointer', async () => {
  const r = await j('/api/app/whatsapp/link', { method: 'POST' })
  assert.equal(r.status, 200)
  assert.match(r.body.code, /^[A-Z2-9]{6}$/)
  assert.equal(r.body.url, `https://wa.me/15550001111?text=link%20${r.body.code}`)
  await inbound('15551234567', { type: 'text', text: { body: 'hello?' } }); await settle()
  assert.match(sentTo('15551234567')[0].body.text.body, /Link WhatsApp/)
  assert.equal(ctx.people.identify('whatsapp', '15551234567'), null)
  graph = []
  await inbound('15551234567', { type: 'text', text: { body: `link ${r.body.code.toLowerCase()}` } }); await settle()
  assert.equal(ctx.people.identify('whatsapp', '15551234567')?.id, mal.id)
  assert.equal(ctx.people.identify('phone', '+15551234567')?.id, mal.id)
  assert.match(sentTo('15551234567')[0].body.text.body, /^Linked, Mal/)
  assert.equal(graph[0].auth, 'Bearer wa-token')
  assert.equal(graph[0].url, 'https://graph.test/v23.0/1111/messages')
  graph = []
  await inbound('15551234567', { type: 'text', text: { body: `link ${r.body.code}` } }); await settle()   // one use
  assert.match(sentTo('15551234567')[0].body.text.body, /expired/)
})

test('whatsapp: inside the 24-hour window a nudge has reply buttons; a tap answers it', async () => {
  const n = await ctx.nudges.send(mal.id, { text: 'Jess has the porchlight on', actions: [{ key: 'yes', label: 'Heading over' }, { key: 'no', label: 'Not now' }] })
  assert.equal(n.channel, 'whatsapp')
  const out = sentTo('15551234567')[0].body
  assert.equal(out.type, 'interactive')
  assert.deepEqual(out.interactive.action.buttons.map(b => b.reply.title), ['Heading over', 'Not now', 'Don\'t bug me'])
  assert.equal(out.interactive.action.buttons[0].reply.id, `n:${n.id}:yes`)
  graph = []
  await inbound('15551234567', { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: `n:${n.id}:yes`, title: 'Heading over' } } }); await settle()
  assert.equal(ctx.nudges.get(n.id).response, 'yes')
  assert.equal(sentTo('15551234567')[0].body.text.body, 'Go get it.')
})

test('whatsapp: a button for someone else\'s nudge does nothing', async () => {
  const other = await ctx.nudges.send(jess.id, { text: 'not yours' })
  await inbound('15551234567', { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: `n:${other.id}:yes` } } }); await settle()
  assert.equal(ctx.nudges.get(other.id).response, null)
})

test('whatsapp: outside the window the template goes out; a reply brings the buttons back; "yes" answers', async () => {
  ctx.db.kvSet('whatsapp:in:15551234567', Date.now() - 25 * 3600e3)
  const n = await ctx.nudges.send(mal.id, { text: 'Eileen is at\nthe same   party', actions: [{ key: 'yes', label: 'Say hi' }] })
  const t = sentTo('15551234567')[0].body
  assert.equal(t.type, 'template')
  assert.equal(t.template.name, 'opportune_nudge')
  assert.deepEqual(t.template.language, { code: 'en' })
  assert.deepEqual(t.template.components[0].parameters.map(p => p.text), ['Eileen is at the same party', 'http://node.test/app#nudges'])
  graph = []
  await inbound('15551234567', { type: 'text', text: { body: 'what?' } }); await settle()
  const again = sentTo('15551234567')[0].body
  assert.equal(again.type, 'interactive')
  assert.equal(again.interactive.action.buttons[0].reply.id, `n:${n.id}:yes`)
  graph = []
  await inbound('15551234567', { type: 'text', text: { body: 'Yes!' } }); await settle()
  assert.equal(ctx.nudges.get(n.id).response, 'yes')
})

test('whatsapp: the window closed under us (131047) → the template', async () => {
  ctx.db.kvSet('whatsapp:in:15551234567', Date.now())
  graphReply = body => body?.type === 'interactive' ? { status: 400, body: { error: { code: 131047, message: 'Re-engagement message' } } } : null
  await ctx.nudges.send(mal.id, { text: 'late', actions: [{ key: 'yes', label: 'Yes' }] })
  assert.deepEqual(sentTo('15551234567').map(g => g.body.type), ['interactive', 'template'])
})

test('whatsapp: "stop" unlinks; message shapes', async () => {
  await inbound('15551234567', { type: 'text', text: { body: 'STOP' } }); await settle()
  assert.equal(ctx.people.identify('whatsapp', '15551234567'), null)
  assert.match(sentTo('15551234567')[0].body.text.body, /^Stopped/)
  assert.equal(templateParam('a\tb\n\nc    d'), 'a b c d')
  const list = interactiveMessage({ id: 'n', text: 't', actions: [1, 2, 3, 4].map(i => ({ key: `k${i}`, label: `Option ${i}` })) })
  assert.equal(list.interactive.type, 'list')
  assert.equal(list.interactive.action.sections[0].rows.length, 4)
  assert.equal(interactiveMessage({ id: 'n', text: 't', actions: [] }).type, 'text')
})

// ---------- Settings API ----------
test('GET/PUT /api/app/channels: order, off, urgent; Web Push on and off; /sw.js is served', async () => {
  const r = await j('/api/app/channels')
  assert.equal(r.status, 200)
  assert.equal(r.body.webpush.publicKey, vapid.publicKey)
  assert.equal(r.body.whatsappWebhook, 'http://node.test/webhooks/whatsapp')
  const wa = r.body.channels.find(c => c.id === 'whatsapp')
  assert.deepEqual([wa.ready, wa.linked, wa.on], [true, 0, true])
  assert.equal(r.body.channels.find(c => c.id === 'sms').absent, true)   // the seam: known, no plugin yet
  const put = await j('/api/app/channels', { method: 'PUT', body: { order: ['whatsapp', 'webpush'], off: ['email'], urgentTwo: false } })
  assert.deepEqual(put.body.channels.slice(0, 2).map(c => c.id), ['whatsapp', 'webpush'])
  assert.equal(put.body.channels.find(c => c.id === 'email').on, false)
  assert.equal(put.body.urgentTwo, false)
  assert.equal((await j('/api/app/channels', { method: 'PUT', body: { order: 'x' } })).status, 400)
  const b = fakeBrowser()
  assert.equal((await j('/api/app/webpush', { method: 'POST', body: { subscription: b.sub } })).status, 200)
  assert.equal((await j('/api/app/channels')).body.channels.find(c => c.id === 'webpush').linked, 1)
  assert.equal((await j('/api/app/channels/webpush/test', { method: 'POST' })).status, 200)
  assert.equal(decrypt(b, pushes[0].body).body, 'A test from opportune: nudges can reach you here.')
  assert.deepEqual((await j('/api/app/webpush', { method: 'DELETE', body: { endpoint: b.sub.endpoint } })).body, { removed: true })
  assert.equal((await j('/api/app/channels/email', { method: 'DELETE' })).status, 400)
  const sw = await realFetch(`${base}/sw.js`)
  assert.match(sw.headers.get('content-type'), /javascript/)
  assert.match(await sw.text(), /notificationclick/)
})

test('a node with no WhatsApp env says what is missing', async () => {
  const saved = { ...ctx.env }
  for (const k of ['WHATSAPP_TOKEN', 'WHATSAPP_APP_SECRET']) delete ctx.env[k]
  try {
    const wa = (await j('/api/app/channels')).body.channels.find(c => c.id === 'whatsapp')
    assert.deepEqual([wa.ready, wa.missing], [false, ['WHATSAPP_TOKEN', 'WHATSAPP_APP_SECRET']])
    const r = await j('/api/app/whatsapp/link', { method: 'POST' })
    assert.equal(r.status, 503)
    assert.match(r.body.error, /missing WHATSAPP_TOKEN, WHATSAPP_APP_SECRET/)
  } finally { Object.assign(ctx.env, saved) }
})

test('manifests: webpush fans out; every channel can say whether it is ready', () => {
  assert.equal(webpush.fanout, true)
  for (const id of ['fcm', 'webpush', 'whatsapp', 'telegram', 'email']) assert.equal(typeof ctx.plugins.channels[id].ready, 'function', id)
})
