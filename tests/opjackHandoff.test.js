// One-click opjack: GET /app/opjack (the page opjack's account page lands on, #token=<secret>) and
// POST /api/app/opjack (web/routes.js), which checks the token with opjack's /v1/info via the opjack
// source's check() and saves it as that source's token. opjack is faked; the local node is real.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import express from 'express'
import { buildContext } from '../core/context.js'
import { mountWeb, manageUrl } from '../web/routes.js'

const OPJACK = 'https://opjack.test'
const DEFAULT = 'https://client.opjack.com'
const SCOPES = { opj_read: ['read'], opj_more: ['read', 'send'], opj_sendonly: ['send'] }
const realFetch = globalThis.fetch
const calls = []
function fakeFetch(input, init = {}) {
  const u = new URL(String(input))
  if (u.origin !== OPJACK && u.origin !== DEFAULT) return realFetch(input, init)
  calls.push({ origin: u.origin, path: u.pathname, auth: init.headers?.authorization })
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const bearer = (init.headers?.authorization || '').replace(/^Bearer /, '')
  if (bearer === 'opj_down') return json(502, { code: 'upstream', message: 'down' })
  if (!SCOPES[bearer]) return json(401, { code: 'unauthorized', message: 'missing or unknown bearer token' })
  if (u.pathname === '/v1/info') return json(200, { server: 'opjack-server', user: { name: 'Malcolm', id: '@malcolm:opjack.test' }, token: { id: 't1', name: 'opportune' }, scopes: SCOPES[bearer] })
  return json(404, { code: 'not_found', message: 'no such route' })
}

let ctx, server, base, me, other, token, otherToken
const j = async (path, { method = 'GET', body, token: t = token, raw = false } = {}) => {
  const r = await fetch(`${base}${path}`, { method, headers: { ...(t ? { 'x-manage-token': t } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, body: raw ? await r.text() : await r.json() }
}
const stored = p => ctx.sources.forPerson(p.id).find(s => s.source_id === 'opjack')

before(async () => {
  globalThis.fetch = fakeFetch
  ctx = await buildContext({ ...process.env, ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '', NODE_URL: 'http://node.test', OPJACK_URL: '', OPJACK_TOKEN: '' }, { dbPath: ':memory:' })
  const app = express()
  app.use(express.json())
  await mountWeb(app, ctx)
  await new Promise(r => { server = app.listen(0, r) })
  base = `http://127.0.0.1:${server.address().port}`
  me = ctx.people.create({ displayName: 'Jess' })
  other = ctx.people.create({ displayName: 'Eileen' })
  for (const p of [me, other]) ctx.people.update(p.id, { onboarding: { step: 'done' } })
  token = new URL(manageUrl(ctx, me.id)).searchParams.get('token')
  otherToken = new URL(manageUrl(ctx, other.id)).searchParams.get('token')
})
after(() => { server.close(); globalThis.fetch = realFetch })

test('the hand-off page is the app, with or without the trailing slash opjack adds', async () => {
  for (const path of ['/app/opjack', '/app/opjack/']) {
    const r = await j(path, { raw: true, token: null })
    assert.equal(r.status, 200, path)
    assert.match(r.body, /\/web\/app\.js/)
  }
})

test('needs a signed-in person and a token', async () => {
  assert.equal((await j('/api/app/opjack', { method: 'POST', body: { token: 'opj_read' }, token: null })).status, 401)
  for (const body of [{}, { token: '' }, { token: 'two words' }, { token: 'x'.repeat(501) }, { token: 42 }]) {
    const r = await j('/api/app/opjack', { method: 'POST', body })
    assert.equal(r.status, 400, JSON.stringify(body))
    assert.equal(r.body.error, 'no opjack token came through')
  }
  assert.equal(stored(me), undefined)
  assert.equal(calls.length, 0, 'nothing was sent to opjack')
})

test('a fresh connect checks the token with the default opjack server and stores it, never echoing it', async () => {
  calls.length = 0
  const r = await j('/api/app/opjack', { method: 'POST', body: { token: ' opj_read ' } })
  assert.equal(r.status, 200)
  assert.deepEqual(r.body, { sourceId: 'opjack', checked: true, user: 'Malcolm', scopes: ['read'], config: { token: '••••••' } })
  assert.deepEqual(calls, [{ origin: DEFAULT, path: '/v1/info', auth: 'Bearer opj_read' }])
  const sc = stored(me)
  assert.equal(sc.config.token, 'opj_read')
  assert.equal(sc.enabled, 1)
  assert.ok(!JSON.stringify(r.body).includes('opj_read'))
})

test('reconnecting keeps url and networks, uses the configured server, re-enables, clears the old error', async () => {
  const sc = ctx.sources.connect(other.id, 'opjack', { url: OPJACK, token: 'opj_old', networks: ['whatsapp'] })
  ctx.db.run('update source_configs set enabled = 0, last_error = ? where id = ?', 'opjack /v1/activity → 401 unauthorized', sc.id)
  calls.length = 0
  const r = await j('/api/app/opjack', { method: 'POST', body: { token: 'opj_more' }, token: otherToken })
  assert.equal(r.status, 200)
  assert.deepEqual(r.body.scopes, ['read', 'send'])
  assert.deepEqual(r.body.config, { url: OPJACK, token: '••••••', networks: ['whatsapp'] })
  assert.equal(calls[0].origin, OPJACK)
  const after = ctx.sources.get(sc.id)
  assert.deepEqual(after.config, { url: OPJACK, token: 'opj_more', networks: ['whatsapp'] })
  assert.equal(after.enabled, 1)
  assert.equal(after.last_error, null)
})

test('a token opjack rejects, or one without read, is refused and the stored one kept', async () => {
  const before = stored(me).config.token
  const bad = await j('/api/app/opjack', { method: 'POST', body: { token: 'opj_revoked' } })
  assert.equal(bad.status, 400)
  assert.equal(bad.body.error, 'opjack didn\'t accept that token')
  const noRead = await j('/api/app/opjack', { method: 'POST', body: { token: 'opj_sendonly' } })
  assert.equal(noRead.status, 400)
  assert.match(noRead.body.error, /"read" scope/)
  assert.equal(stored(me).config.token, before)
})

test('opjack unreachable: saved anyway, marked unchecked, last error left for the next poll to settle', async () => {
  ctx.db.run('update source_configs set last_error = ? where id = ?', 'old error', stored(me).id)
  const r = await j('/api/app/opjack', { method: 'POST', body: { token: 'opj_down' } })
  assert.equal(r.status, 200)
  assert.equal(r.body.checked, false)
  assert.equal(r.body.user, null)
  assert.equal(stored(me).config.token, 'opj_down')
  assert.equal(stored(me).last_error, 'old error')
})

test('the app takes the token out of the fragment, keeps it per-tab only, and links to opjack\'s account page', () => {
  const js = readFileSync('web/app.js', 'utf8')
  assert.match(js, /'\/api\/app\/opjack'/)
  assert.match(js, /\/account\?app=opportune/)
  assert.match(js, /sessionStorage/)
  const handoff = js.slice(js.indexOf('function opjackHandoff'), js.indexOf('async function finishOpjack'))
  assert.match(handoff, /history\.replaceState/)
  assert.ok(!/localStorage|console\.|ls\.set/.test(handoff), 'the hand-off token never goes to localStorage or the console')
})
