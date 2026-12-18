// The user-facing app: GET /app, POST /api/app/session, PATCH /api/app/me, POST /api/app/invites,
// POST /api/app/friends/:id/dropin (web/routes.js). /api/app/state and /app/register|claim live in server.js
// and are covered by their own tests.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import express from 'express'
import { buildContext } from '../core/context.js'
import { mountWeb, manageUrl } from '../web/routes.js'

let ctx, server, base, me, friend, stranger, token
const j = async (path, { method = 'GET', body, token: t = token, raw = false } = {}) => {
  const r = await fetch(`${base}${path}`, { method, headers: { ...(t ? { 'x-manage-token': t } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, body: raw ? await r.text() : await r.json() }
}
const HOME = { lat: 37.7745, lng: -122.4365 }

before(async () => {
  ctx = await buildContext({ ...process.env, ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '', NODE_URL: 'http://node.test' }, { dbPath: ':memory:' })
  const app = express()
  app.use(express.json())
  app.use('/web', express.static('web'))
  await mountWeb(app, ctx)
  await new Promise(r => { server = app.listen(0, r) })
  base = `http://127.0.0.1:${server.address().port}`

  me = ctx.people.create({ displayName: 'Jess' })
  friend = ctx.people.create({ displayName: 'Eileen' })
  stranger = ctx.people.create({ displayName: 'Nobody' })
  for (const p of [me, friend, stranger]) ctx.people.update(p.id, { onboarding: { step: 'done' } })
  ctx.people.setRel(me.id, friend.id, { tier: 'friend', circles: ['seek'] })
  ctx.people.setRel(friend.id, me.id, { tier: 'friend', circles: ['seek'] })
  ctx.people.addPlace(friend.id, { name: 'home', ...HOME, radiusM: 120 })
  ctx.sources.connect(friend.id, 'locationPost', { app: 'OwnTracks' })
  await ctx.observations.ingest(friend.id, 'test', [{ kind: 'location', data: { ...HOME, placeName: 'home' } }])
  token = new URL(manageUrl(ctx, me.id)).searchParams.get('token')
})
after(() => server.close())

test('GET /app serves the app shell; its scripts parse', async () => {
  const r = await j('/app', { raw: true, token: null })
  assert.equal(r.status, 200)
  assert.match(r.body, /<title>opportune<\/title>/)
  assert.match(r.body, /\/web\/app\.webmanifest/)
  assert.match(r.body, /\/web\/app\.js/)
  assert.match(r.body, /theme-color" content="#efe2c8"/)
  for (const id of ['s-home', 's-nudges', 's-review', 's-people', 's-sources', 's-windows', 's-map', 's-settings']) assert.ok(r.body.includes(`id="${id}"`), id)
  assert.ok(!r.body.includes('iframe') && !r.body.includes('manage'), 'nothing embedded from the removed management page')
  const js = readFileSync('web/app.js', 'utf8')
  assert.ok(!js.includes('/web/manage') && !js.includes('iframe'), 'the app talks to /api/manage directly')
  for (const route of ['/api/app/invites', '/api/app/me', '/app/email/request', '/api/app/email', "api('/me')", "api('/sources'", "api('/policy'", '/invite-link', '/decisions/', '/api/app/corrections', 'ingest({ story', 'ingest({ defaultNote']) assert.ok(js.includes(route), route)
  assert.ok(!js.includes('Android prompt'), 'permission toasts are shell-neutral')
  const css = readFileSync('web/app.css', 'utf8')
  for (const sel of ['.belief .fact', '.friend .story', '.corrections .c']) assert.ok(css.includes(sel), sel)
  for (const f of ['web/app.js', 'web/app/bridge.js', 'web/app/lantern.js']) execFileSync(process.execPath, ['--check', f])
  const manifest = JSON.parse(readFileSync('web/app.webmanifest', 'utf8'))
  assert.equal(manifest.start_url, '/app')
  assert.equal(manifest.theme_color, '#efe2c8')
  assert.ok(manifest.icons.some(i => i.src === '/web/icon.png'))
  assert.equal((await j('/web/app.css', { raw: true, token: null })).status, 200)
})

test('POST /api/app/session needs a token and gives the app its ingest URL (connecting the app source once)', async () => {
  assert.equal((await j('/api/app/session', { method: 'POST', token: null })).status, 401)
  assert.equal((await j('/api/app/session', { method: 'POST', token: 'nope' })).status, 401)
  assert.equal(ctx.sources.forPerson(me.id).filter(s => s.source_id === 'opportuneApp').length, 0, 'Telegram-first person has no app source yet')
  const r = await j('/api/app/session', { method: 'POST', body: { device: { model: 'test' } } })
  assert.equal(r.status, 200)
  assert.equal(r.body.me.id, me.id)
  assert.equal(r.body.me.displayName, 'Jess')
  assert.match(r.body.ingestUrl, /^http:\/\/node\.test\/ingest\/opportuneApp\/[A-Za-z0-9_-]+$/)
  assert.match(r.body.manageUrl, /^http:\/\/node\.test\/app\?token=/, 'the app link, not the old page')
  assert.deepEqual(r.body.declinedSources, [])
  assert.equal(r.body.me.email, null)
  assert.equal(r.body.telegramLinked, false)
  assert.equal(r.body.telegramLink, null, 'no bot configured in tests')
  assert.equal(r.body.pushBound, false)
  assert.equal(r.body.locationPostUrl, null)
  assert.equal(typeof r.body.contactsSynced, 'number')
  // idempotent: the same source, the same URL
  const again = await j('/api/app/session', { method: 'POST' })
  assert.equal(again.body.ingestUrl, r.body.ingestUrl)
  assert.equal(ctx.sources.forPerson(me.id).filter(s => s.source_id === 'opportuneApp').length, 1)
  // the source token (what the app keeps) authenticates the same person
  const srcToken = r.body.ingestUrl.split('/').pop()
  assert.equal((await j('/api/app/session', { method: 'POST', token: srcToken })).body.me.id, me.id)
  // a location source shows up as locationPostUrl, for Overland users
  ctx.sources.connect(me.id, 'locationPost', { app: 'Overland (iOS)' })
  assert.match((await j('/api/app/session', { method: 'POST' })).body.locationPostUrl, /\/ingest\/locationPost\//)
})

test('session shows a verified email once one is bound', async () => {
  ctx.people.bind(me.id, 'email', 'Jess@Example.com')
  const r = await j('/api/app/session', { method: 'POST' })
  assert.equal(r.body.me.email, 'jess@example.com')
})

test('PATCH /api/app/me stores declined sources (known ids only, deduped) and session echoes them', async () => {
  assert.equal((await j('/api/app/me', { method: 'PATCH', token: null, body: { declinedSources: [] } })).status, 401)
  assert.equal((await j('/api/app/me', { method: 'PATCH', body: {} })).status, 400)
  assert.equal((await j('/api/app/me', { method: 'PATCH', body: { declinedSources: 'tweets' } })).status, 400)
  assert.equal((await j('/api/app/me', { method: 'PATCH', body: { declinedSources: [1] } })).status, 400)
  let r = await j('/api/app/me', { method: 'PATCH', body: { declinedSources: ['tweets', 'matrix', 'tweets', 'notASource'] } })
  assert.equal(r.status, 200)
  assert.deepEqual(r.body.declinedSources, ['tweets', 'matrix'])
  assert.deepEqual((await j('/api/app/session', { method: 'POST' })).body.declinedSources, ['tweets', 'matrix'])
  assert.deepEqual(ctx.db.kvGet(`declined:${me.id}`), ['tweets', 'matrix'])
  r = await j('/api/app/me', { method: 'PATCH', body: { declinedSources: [] } })
  assert.deepEqual(r.body.declinedSources, [])
  // the other person is untouched
  assert.equal(ctx.db.kvGet(`declined:${friend.id}`), undefined)
})

test('POST /api/app/invites makes a one-time link for a named person, into my default circle unless I pick one', async () => {
  assert.equal((await j('/api/app/invites', { method: 'POST', token: null, body: { name: 'Sam' } })).status, 401)
  assert.equal((await j('/api/app/invites', { method: 'POST', body: {} })).status, 400)
  assert.equal((await j('/api/app/invites', { method: 'POST', body: { name: '   ' } })).status, 400)
  let r = await j('/api/app/invites', { method: 'POST', body: { name: ' Sam <b>O\'Neil</b> ' } })
  assert.equal(r.status, 200)
  assert.equal(r.body.name, 'Sam bO\'Neilb')
  assert.deepEqual(r.body.circle, { id: ctx.circles.byKey(me.id, 'happy').id, name: 'Happy to see' })
  assert.match(r.body.url, /^http:\/\/node\.test\/i\/[A-Za-z0-9_-]+$/)
  let inv = ctx.people.peekInvite(r.body.code)
  assert.equal(inv.inviter_id, me.id)
  assert.equal(inv.invitee_name, 'Sam bO\'Neilb')
  assert.equal(inv.circle_id, null, 'default circle, decided when they accept')
  const seek = ctx.circles.byKey(me.id, 'seek')
  r = await j('/api/app/invites', { method: 'POST', body: { name: 'Pat', circle: seek.id } })
  inv = ctx.people.peekInvite(r.body.code)
  assert.equal(inv.circle_id, seek.id)
  assert.equal(r.body.circle.name, 'Seek out')
  assert.equal((await j('/api/app/invites', { method: 'POST', body: { name: 'Pat', circle: 'nope' } })).status, 400)
})

test('POST /api/app/friends/:id/dropin asks their agent and relays the structured answer', async () => {
  assert.equal((await j(`/api/app/friends/${friend.id}/dropin`, { method: 'POST', token: null })).status, 401)
  assert.equal((await j(`/api/app/friends/${stranger.id}/dropin`, { method: 'POST' })).status, 404)
  assert.equal((await j('/api/app/friends/nope/dropin', { method: 'POST' })).status, 404)

  const until = hours => new Date(Date.now() + hours * 3600e3).toISOString()
  await ctx.observations.ingest(friend.id, 'test', [{ kind: 'status', until: until(2), data: { porchlight: 'open', note: 'back door' } }])
  let r = await j(`/api/app/friends/${friend.id}/dropin`, { method: 'POST', body: { text: 'heading over now' } })
  assert.equal(r.status, 200)
  assert.equal(r.body.friend.name, 'Eileen')
  assert.equal(r.body.answer, 'yes')
  assert.equal(r.body.reason, 'porchlight is open')
  assert.equal(r.body.revealed.presence, 'home')
  assert.ok(!JSON.stringify(r.body).includes('"lat"'), 'never leaks coordinates')
  const logged = ctx.db.get('select * from query_log where from_id = ? and to_id = ? order by created_at desc', me.id, friend.id)
  assert.equal(logged.kind, 'dropin')
  assert.equal(logged.text, 'heading over now')

  await ctx.observations.ingest(friend.id, 'test', [{ kind: 'status', until: until(2), data: { porchlight: 'closed' } }])
  r = await j(`/api/app/friends/${friend.id}/dropin`, { method: 'POST' })
  assert.equal(r.body.answer, 'no')

  // they revoke askDropin → their agent says no, and we say so without a 404 (still a friend)
  ctx.people.setRel(friend.id, me.id, { grants: { askDropin: false } })
  r = await j(`/api/app/friends/${friend.id}/dropin`, { method: 'POST' })
  assert.equal(r.status, 200)
  assert.equal(r.body.answer, 'no')
  assert.equal(r.body.reason, 'not permitted')
})

test('POST /api/app/corrections files a dispute of one belief fact; GET lists them newest first', async () => {
  assert.equal((await j('/api/app/corrections', { method: 'POST', token: null, body: { key: 'where' } })).status, 401)
  assert.equal((await j('/api/app/corrections', { method: 'POST', body: { key: 'mood', believed: 'fine' } })).status, 400)
  assert.equal((await j('/api/app/corrections', { method: 'POST', body: { key: 'where', believed: 'out', actually: 5 } })).status, 400)
  assert.deepEqual((await j('/api/app/corrections')).body, [])
  let r = await j('/api/app/corrections', { method: 'POST', body: { key: 'where', believed: 'out', actually: 'home, phone was off' } })
  assert.equal(r.status, 200)
  assert.equal(r.body.key, 'where')
  assert.equal(r.body.believed, 'out')
  assert.equal(r.body.actually, 'home, phone was off')
  assert.ok(r.body.id && r.body.at)
  r = await j('/api/app/corrections', { method: 'POST', body: { key: 'calendar', believed: 'free for the next 12h' } })
  assert.equal(r.body.actually, null, 'detail is optional')
  const list = (await j('/api/app/corrections')).body
  assert.deepEqual(list.map(c => c.key), ['calendar', 'where'])
  assert.equal(list[1].actually, 'home, phone was off')
  assert.equal(ctx.observations.recent(me.id, { kinds: ['correction'] }).length, 2)
  assert.deepEqual((await j('/api/app/corrections', { token: new URL(manageUrl(ctx, friend.id)).searchParams.get('token') })).body, [], 'only mine')
})
