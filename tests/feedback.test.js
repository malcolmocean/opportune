import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildContext } from '../core/context.js'
import { manageToken } from '../web/routes.js'
import { mountFeedback } from '../web/feedback-api.js'

let ctx, server, base, dir, me, other, myToken, otherToken
const KEY = 'test-feedback-key'
const j = async (path, { method = 'GET', body, headers = {} } = {}) => {
  const r = await fetch(`${base}${path}`, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
  const type = r.headers.get('content-type') || ''
  return { status: r.status, body: type.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()) }
}
const keyed = { 'x-feedback-key': KEY }
const JPEG = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]).toString('base64')}`

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'opp-feedback-'))
  ctx = await buildContext({ ...process.env, ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '', NODE_URL: 'http://node.test' }, { dbPath: ':memory:' })
  me = ctx.people.create({ displayName: 'Malcolm' })
  other = ctx.people.create({ displayName: 'Eileen' })
  for (const p of [me, other]) ctx.people.update(p.id, { onboarding: { step: 'done' } })
  myToken = manageToken(ctx, me.id); otherToken = manageToken(ctx, other.id)
  const app = express()
  app.use(express.json({ limit: '2mb' }))
  mountFeedback(app, ctx, { env: { FEEDBACK_DIR: dir, FEEDBACK_KEY: KEY, FEEDBACK_OWNER: me.id } })
  await new Promise(r => { server = app.listen(0, r) })
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => { server?.close(); rmSync(dir, { recursive: true, force: true }) })

test('a report needs an id and text or a screenshot', async () => {
  assert.equal((await j('/api/feedback', { method: 'POST', body: { id: 'abcdef1234', text: '  ' } })).status, 400)
  assert.equal((await j('/api/feedback', { method: 'POST', body: { id: 'BAD ID', text: 'x' } })).status, 400)
})

test('owner reports are the to-do list; others are friends; signed-out reports count too', async () => {
  let r = await j('/api/feedback', { method: 'POST', headers: { 'x-manage-token': myToken }, body: { id: 'mine000001', at: 1, text: 'the map is blank', context: { screen: 'map' }, shot: JPEG } })
  assert.deepEqual(r.body, { ok: true, id: 'mine000001' })
  assert.ok(existsSync(join(dir, 'mine000001.jpg')))
  await j('/api/feedback', { method: 'POST', headers: { 'x-manage-token': otherToken }, body: { id: 'theirs0001', at: 2, text: 'make the button bigger' } })
  await j('/api/feedback', { method: 'POST', body: { id: 'anon000001', at: 3, text: 'cannot sign in' } })

  assert.equal((await j('/api/feedback')).status, 401)
  assert.equal((await j('/api/feedback', { headers: { 'x-feedback-key': 'wrong' } })).status, 401)
  r = await j('/api/feedback', { headers: keyed })
  assert.deepEqual(r.body.open.map(x => x.id), ['mine000001'])
  assert.deepEqual(r.body.open[0].who, { id: me.id, name: 'Malcolm' })
  assert.equal(r.body.open[0].hasShot, true)
  assert.deepEqual(r.body.friends.map(x => x.id), ['theirs0001', 'anon000001'])
  assert.equal(r.body.friends[1].who, null)

  r = await j('/api/feedback/mine000001/shot', { headers: keyed })
  assert.equal(r.status, 200); assert.equal(r.body[0], 0xff)
})

test('adopt moves a friend report to open; resolve shows the note to the sender; reopen undoes it', async () => {
  await j('/api/feedback/theirs0001/adopt', { method: 'POST', headers: keyed })
  assert.deepEqual((await j('/api/feedback', { headers: keyed })).body.open.map(x => x.id), ['mine000001', 'theirs0001'])

  await j('/api/feedback/mine000001/resolve', { method: 'POST', headers: keyed, body: { note: 'fixed in abc123' } })
  let r = await j('/api/feedback?ids=mine000001,theirs0001,nosuch0001')
  assert.equal(r.body.status.mine000001.state, 'fixed')
  assert.equal(r.body.status.mine000001.note, 'fixed in abc123')
  assert.equal(r.body.status.theirs0001.state, 'open')
  assert.equal(r.body.status.nosuch0001.state, 'unknown')
  assert.deepEqual((await j('/api/feedback?all=1', { headers: keyed })).body.fixed.map(x => x.id), ['mine000001'])

  await j('/api/feedback/mine000001/reopen', { method: 'POST', headers: keyed })
  r = await j('/api/feedback?ids=mine000001')
  assert.deepEqual(r.body.status.mine000001, { state: 'open' })
})

test('a retry of a report that already arrived does not overwrite it', async () => {
  await j('/api/feedback', { method: 'POST', body: { id: 'mine000001', text: 'something else' } })
  const all = (await j('/api/feedback', { headers: keyed })).body.open
  assert.equal(all.find(x => x.id === 'mine000001').text, 'the map is blank')
})

test('no key configured: keyed routes refuse', async () => {
  const app = express(); app.use(express.json())
  mountFeedback(app, ctx, { env: { FEEDBACK_DIR: dir } })
  const s = await new Promise(r => { const x = app.listen(0, () => r(x)) })
  const r = await fetch(`http://127.0.0.1:${s.address().port}/api/feedback`, { headers: { 'x-feedback-key': '' } })
  assert.equal(r.status, 401)
  s.close()
})
