// core/time.js: local wall-clock times for LLMs, and the instants holds wait for.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fmtLocal, localizeDates, nextLocalHour, localHourTomorrow, llmClock, utcWindow, hasUtcTimestamp } from '../core/time.js'
import { elevationTiming } from '../sources/opjack/index.js'

const LA = 'America/Los_Angeles'

test('fmtLocal: weekday, local clock, zone', () => {
  assert.equal(fmtLocal('2026-11-20T02:18:57Z', LA), 'Thu 19 Nov 2026, 6:18pm PST')   // UTC says Friday; it was Thursday evening
  assert.equal(fmtLocal('2026-07-01T19:00:00Z', LA), 'Wed 1 Jul 2026, 12:00pm PDT')
})

test('localizeDates: every ISO string, deep; other strings untouched; no UTC left', () => {
  const out = localizeDates({ a: '2026-11-20T02:18:57.123Z', b: [{ at: '2026-11-20T10:00:00-08:00' }, 'hello 2026'], n: 3, z: null }, LA)
  assert.deepEqual(out, { a: 'Thu 19 Nov 2026, 6:18pm PST', b: [{ at: 'Fri 20 Nov 2026, 10:00am PST' }, 'hello 2026'], n: 3, z: null })
  assert.ok(!hasUtcTimestamp(JSON.stringify(out)))
  assert.ok(hasUtcTimestamp(JSON.stringify({ at: '2026-11-20T02:18:57Z' })))
})

test('llmClock gives the offset to write times back with; utcWindow turns them into UTC', () => {
  const c = llmClock(LA, new Date('2026-11-20T02:18:57Z'))
  assert.equal(c.utcOffset, '-08:00')
  assert.deepEqual(utcWindow({ start: '2026-11-20T10:00:00-08:00', end: null, label: 'tomorrow morning' }), { start: '2026-11-20T18:00:00.000Z', end: null, label: 'tomorrow morning' })
  assert.deepEqual(utcWindow({ label: 'next week' }), { label: 'next week' })
})

test('nextLocalHour / localHourTomorrow, across DST', () => {
  assert.equal(nextLocalHour(LA, 17, new Date('2026-11-17T17:30:00Z')).toISOString(), '2026-11-18T01:00:00.000Z')   // 9:30am → 5pm today
  assert.equal(nextLocalHour(LA, 8, new Date('2026-11-20T07:30:00Z')).toISOString(), '2026-11-20T16:00:00.000Z')    // 11:30pm → 8am
  assert.equal(nextLocalHour(LA, 8, new Date('2026-03-08T07:00:00Z')).toISOString(), '2026-03-08T15:00:00.000Z')    // spring forward night
  assert.equal(localHourTomorrow(LA, 12, new Date('2026-11-20T02:18:57Z')).toISOString(), '2026-11-20T20:00:00.000Z') // Thu 6pm → Fri noon
})

test('elevationTiming: today now; tomorrow at 5pm (or now if later), live until noon tomorrow', () => {
  const thu6pm = new Date('2026-11-20T02:18:57Z'), tue930am = new Date('2026-11-17T17:30:00Z')
  const today = elevationTiming(LA, { day: 'today' }, thu6pm)
  assert.equal(today.notBefore, undefined)
  assert.equal(new Date(today.expiresAt) - thu6pm, 45 * 60e3)
  assert.deepEqual(elevationTiming(LA, { day: 'tomorrow' }, thu6pm), { expiresAt: '2026-11-20T20:00:00.000Z' })
  assert.deepEqual(elevationTiming(LA, { day: 'tomorrow' }, tue930am), { expiresAt: '2026-11-18T20:00:00.000Z', notBefore: '2026-11-18T01:00:00.000Z' })
})
