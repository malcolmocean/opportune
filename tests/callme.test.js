// "Call me": the app posts { callme } to its ingest URL (channels/fcm handleAppPayload); callMe() reads it back
// (queries/dropin/porchlight.js), and /api/app/state (server.js) shows it to friends with a phone number while it is on.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildContext } from '../core/context.js'
import { handleAppPayload } from '../channels/fcm/index.js'
import { callMe, porchlight, CALLME_MAX_MIN } from '../queries/dropin/porchlight.js'

const setup = async () => {
  const ctx = await buildContext({ ...process.env, FIREBASE_SERVICE_ACCOUNT_JSON: '', ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '' }, { dbPath: ':memory:' })
  const p = ctx.people.create({ displayName: 'Sam' })
  const post = async body => ctx.observations.ingest(p.id, 'opportuneApp', await handleAppPayload(ctx, p, body))
  return { ctx, p, post }
}

test('off until someone turns it on', async () => {
  const { ctx, p } = await setup()
  assert.deepEqual(callMe(ctx, p), { on: false })
})

test('on for N minutes, with a note; then off by itself', async () => {
  const { ctx, p, post } = await setup()
  await post({ callme: { on: true, minutes: 20, note: '  walking the dog ' } })
  const c = callMe(ctx, p)
  assert.equal(c.on, true)
  assert.equal(c.note, 'walking the dog')
  assert.ok(c.remainingMin >= 19 && c.remainingMin <= 20, String(c.remainingMin))
  ctx.db.run(`update observations set until = ? where kind = 'callme'`, new Date(Date.now() - 1000).toISOString())
  assert.deepEqual(callMe(ctx, p), { on: false })
})

test('default is an hour; the length is capped', async () => {
  const { ctx, p, post } = await setup()
  await post({ callme: { on: true } })
  assert.ok(Math.abs(callMe(ctx, p).remainingMin - 60) <= 1)
  await post({ callme: { on: true, minutes: 100000 } })
  assert.ok(Math.abs(callMe(ctx, p).remainingMin - CALLME_MAX_MIN) <= 1)
})

test('turn off holds; the porchlight is not touched', async () => {
  const { ctx, p, post } = await setup()
  await post({ status: { porchlight: 'open', hours: 2 } })
  await post({ callme: { on: true, minutes: 30 } })
  await post({ callme: { on: false } })
  assert.equal(callMe(ctx, p).on, false)
  assert.equal(porchlight(ctx, p).state, 'open')
})

test('a phone number given with it becomes the phone identity; junk is ignored', async () => {
  const { ctx, p, post } = await setup()
  await post({ callme: { on: true, phone: 'call me maybe' } })
  assert.equal(ctx.people.identities(p.id).filter(i => i.channel === 'phone').length, 0)
  await post({ callme: { on: true, phone: '+1 (555) 555-0142' } })
  assert.equal(ctx.people.identities(p.id).filter(i => i.channel === 'phone').length, 1)
})

test('bad shapes make no observation', async () => {
  const { ctx, p } = await setup()
  assert.deepEqual(await handleAppPayload(ctx, p, { callme: { on: 'yes' } }), [])
  assert.deepEqual(await handleAppPayload(ctx, p, { callme: true }), [])
})
