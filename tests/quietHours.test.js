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
