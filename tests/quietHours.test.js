// The Judge's quiet-hours gate, at a spoofed time of day (mock.timers fakes Date only).
import { test, mock, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { buildContext } from '../core/context.js'

afterEach(() => mock.timers.reset())

async function setup(quietHours, tz = 'America/Los_Angeles') {
  const ctx = await buildContext({ ...process.env, ANTHROPIC_API_KEY: '' }, { dbPath: ':memory:' })
  const p = ctx.people.create({ displayName: 'Jess' })
  ctx.people.update(p.id, { tz, policy: { ...ctx.people.policy(p.id), quietHours } })
  const opp = { kind: 'contactJoined', participants: [p.id] }   // contactJoined skips the wantMore check, so only the clock gates
  mock.timers.enable({ apis: ['Date'] })
  const at = iso => { mock.timers.setTime(new Date(iso).getTime()); return ctx.judge.gate(ctx.people.get(p.id), opp) }
  return { at }
}

// January, so Los Angeles is UTC-8 and Toronto UTC-5
test('quiet hours across midnight (23 → 8): quiet late and early, open from 8:00 until 23:00', async () => {
  const { at } = await setup({ start: 23, end: 8 })
  assert.equal(at('2026-01-15T07:30:00Z'), 'quiet hours')   // 23:30
  assert.equal(at('2026-01-15T13:00:00Z'), 'quiet hours')   // 05:00
  assert.equal(at('2026-01-15T15:59:00Z'), 'quiet hours')   // 07:59
  assert.equal(at('2026-01-15T16:00:00Z'), null)            // 08:00
  assert.equal(at('2026-01-15T20:00:00Z'), null)            // 12:00
  assert.equal(at('2026-01-16T06:59:00Z'), null)            // 22:59
  assert.equal(at('2026-01-16T07:00:00Z'), 'quiet hours')   // 23:00
})

test('quiet hours within a day (13 → 15): a nap', async () => {
  const { at } = await setup({ start: 13, end: 15 })
  assert.equal(at('2026-01-15T20:59:00Z'), null)            // 12:59
  assert.equal(at('2026-01-15T21:00:00Z'), 'quiet hours')   // 13:00
  assert.equal(at('2026-01-15T22:59:00Z'), 'quiet hours')   // 14:59
  assert.equal(at('2026-01-15T23:00:00Z'), null)            // 15:00
})

test('quiet hours follow the person\'s timezone', async () => {
  const { at } = await setup({ start: 23, end: 8 }, 'America/Toronto')
  assert.equal(at('2026-01-15T07:30:00Z'), 'quiet hours')   // 02:30 in Toronto (23:30 in LA)
  assert.equal(at('2026-01-15T14:00:00Z'), null)            // 09:00 in Toronto (06:00 in LA)
})

test('no quiet hours: never gated by the clock', async () => {
  const { at } = await setup(null)
  for (const h of [0, 3, 7, 12, 23]) assert.equal(at(`2026-01-15T${String((h + 8) % 24).padStart(2, '0')}:00:00Z`), null)
})

// Holds: an opportunity still live after quiet hours waits for their end instead of being dropped; one with notBefore
// (an ask about tomorrow, held to 5pm) waits for that. Both are released by ctx.opportunities.releaseDue() from cron.
test('held, not dropped: quiet hours hold a live opportunity to their end; notBefore holds to its time; short-lived ones are still suppressed', async () => {
  const ctx = await buildContext({ ...process.env, ANTHROPIC_API_KEY: '' }, { dbPath: ':memory:' })
  const p = ctx.people.create({ displayName: 'Malcolm' })
  ctx.people.update(p.id, { tz: 'America/Los_Angeles', policy: { ...ctx.people.policy(p.id), quietHours: { start: 23, end: 8 } } })
  mock.timers.enable({ apis: ['Date'] })
  const set = iso => mock.timers.setTime(new Date(iso).getTime())
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r)) }
  const status = id => ({ ...ctx.db.get('select status, not_before from opportunities where id = ?', id) })
  const verdicts = id => ctx.db.all('select verdict, reasoning from decisions where opportunity_id = ?', id).map(r => ({ ...r }))
  const add = (key, o) => ctx.opportunities.add('test', { kind: 'contactJoined', participants: [p.id], primary: p.id, summary: key, dedupeKey: key, ...o })

  set('2026-01-16T07:30:00Z')   // Thu 23:30 in LA
  const live = await add('tomorrow-ask', { expiresAt: '2026-01-16T20:00:00Z' })          // live until Fri noon
  const brief = await add('right-now', { expiresAt: '2026-01-16T08:15:00Z' })            // gone by morning
  await settle()
  assert.deepEqual(status(live.id), { status: 'pending', not_before: '2026-01-16T16:00:00.000Z' }, 'held to 8am')
  assert.deepEqual(verdicts(live.id), [], 'a hold is not a decision')
  assert.equal(status(brief.id).status, 'judged')
  assert.deepEqual(verdicts(brief.id).map(d => d.reasoning), ['gate: quiet hours'])

  set('2026-01-16T15:00:00Z')   // 7am: still quiet
  assert.equal(await ctx.opportunities.releaseDue(), 0)
  set('2026-01-16T16:01:00Z')   // 8:01am
  assert.equal(await ctx.opportunities.releaseDue(), 1)
  await settle()
  assert.equal(status(live.id).status, 'judged')
  assert.deepEqual(verdicts(live.id).map(d => d.verdict), ['nudge'])

  set('2026-01-16T17:30:00Z')   // Fri 9:30am: an ask about tomorrow, held to 5pm
  const later = await add('evening', { notBefore: '2026-01-17T01:00:00.000Z', expiresAt: '2026-01-17T20:00:00Z' })
  await settle()
  assert.equal(status(later.id).status, 'pending')
  assert.deepEqual(verdicts(later.id), [])
  set('2026-01-17T01:00:30Z')
  assert.equal(await ctx.opportunities.releaseDue(), 1)
  await settle()
  assert.deepEqual(verdicts(later.id).map(d => d.verdict), ['nudge'])

  set('2026-01-17T18:00:00Z')   // one that ran out while held expires
  const stale = await add('stale', { notBefore: '2026-01-17T19:00:00Z', expiresAt: '2026-01-17T19:30:00Z' })
  set('2026-01-17T20:00:00Z')
  assert.equal(await ctx.opportunities.releaseDue(), 0)
  assert.equal(status(stale.id).status, 'expired')
})
