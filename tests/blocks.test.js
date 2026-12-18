// Scheduled blocks (core/blocks.js): one-off and weekly porchlight / call me blocks, skips and one-date changes,
// calendar titles that start with a keyword, the cron step that turns a block's light on, households, the feed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildContext } from '../core/context.js'
import { handleAppPayload } from '../channels/fcm/index.js'
import { porchlight, callMe } from '../queries/dropin/porchlight.js'
import { appState } from '../web/appState.js'
import { parseClock, matchTitle, normalize, blockWindow, localDate, rangeWords } from '../core/blocks.js'

const TZ = 'America/Los_Angeles'
const setup = async () => {
  const ctx = await buildContext({ ...process.env, ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '', FIREBASE_SERVICE_ACCOUNT_JSON: '' }, { dbPath: ':memory:' })
  const mk = name => { const p = ctx.people.create({ displayName: name, tz: TZ }); ctx.people.update(p.id, { tz: TZ, onboarding: { step: 'done' }, policy: { ...ctx.people.policy(p.id), quietHours: { start: 99, end: 99 }, dropinDefault: 'closed' } }); return ctx.people.get(p.id) }
  const [malcolm, jess, bob] = ['Malcolm', 'Jess', 'Bob'].map(mk)
  const connect = (a, b, ab = 'seek', ba = 'seek') => { ctx.people.setRel(a.id, b.id, { tier: 'friend', circles: [ab] }); ctx.people.setRel(b.id, a.id, { tier: 'friend', circles: [ba] }) }
  const post = async (p, body) => ctx.observations.ingest(p.id, 'opportuneApp', await handleAppPayload(ctx, p, body))
  return { ctx, malcolm, jess, bob, connect, post }
}
const link = async (ctx, a, b) => {
  const r = await ctx.households.propose(a.id, b.id)
  const n = ctx.db.get(`select * from nudges where person_id = ? and actions like '%household:yes%'`, b.id)
  await ctx.nudges.respond(n.id, `household:yes:${r.requested.id}`)
}
// a local date n days from today, and the HH:MM m minutes from now, on the LA clock
const today = (n = 0) => localDate(TZ, new Date(Date.now() + n * 864e5))
const at = m => ({ date: localDate(TZ, new Date(Date.now() + m * 60e3)), start: hhmm(m) })   // a one-off block from m minutes from now
const hhmm = (m = 0) => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(Date.now() + m * 60e3))

test('clock words, title keywords, windows past midnight and across DST', () => {
  assert.equal(parseClock('7pm'), '19:00')
  assert.equal(parseClock('7:30 PM'), '19:30')
  assert.equal(parseClock('12am'), '00:00')
  assert.equal(parseClock('12pm'), '12:00')
  assert.equal(parseClock('19'), '19:00')
  assert.equal(parseClock('25:00'), null)
  assert.equal(parseClock('13pm'), null)
  assert.equal(matchTitle('Porchlight: tea on the stoop', ['porchlight']), 'tea on the stoop')
  assert.equal(matchTitle('porchlight', ['porchlight']), '')
  assert.equal(matchTitle('Porchlights for sale', ['porchlight']), null, 'a whole word only')
  assert.equal(matchTitle('Call  me - driving to Tahoe', ['call me']), 'driving to Tahoe')
  assert.equal(matchTitle('Dinner with porchlight people', ['porchlight']), null, 'the title must start with it')
  const w = blockWindow(TZ, '2026-12-19', '22:00', '01:00')
  assert.equal(w.start.toISOString(), '2026-12-20T06:00:00.000Z')
  assert.equal(w.end.toISOString(), '2026-12-20T09:00:00.000Z', 'an end before the start is the next day')
  // DST starts 2027-03-14 in LA: 7pm is 02:00Z after, 03:00Z before
  assert.equal(blockWindow(TZ, '2027-03-13', '19:00', '21:00').start.toISOString(), '2027-03-14T03:00:00.000Z')
  assert.equal(blockWindow(TZ, '2027-03-15', '19:00', '21:00').start.toISOString(), '2027-03-16T02:00:00.000Z')
  assert.equal(rangeWords('2026-12-19T22:00:00Z', '2026-12-20T01:00:00Z', TZ), 'Sat 2–5pm')
  assert.equal(rangeWords('2026-12-19T19:00:00Z', '2026-12-19T21:30:00Z', TZ), 'Sat 11am–1:30pm')
})

test('normalize says what is wrong', () => {
  const tz = TZ, at = new Date('2026-12-18T20:00:00Z')
  assert.match(normalize({ kind: 'party' }, { tz }).error, /kind/)
  assert.match(normalize({ kind: 'porchlight', date: '2026-12-19', start: '14:00' }, { tz }).error, /start and end/)
  assert.match(normalize({ kind: 'porchlight', date: '2026-12-19', days: [6], start: '14:00', end: '17:00' }, { tz }).error, /not both/)
  assert.match(normalize({ kind: 'porchlight', start: '14:00', end: '17:00' }, { tz }).error, /date .* or days/)
  assert.match(normalize({ kind: 'porchlight', date: '2026-12-17', start: '14:00', end: '17:00' }, { tz, at }).error, /passed/)
  assert.match(normalize({ kind: 'callme', days: [2], start: '08:00', end: '18:00' }, { tz }).error, /at most 8 hours/)
  assert.match(normalize({ kind: 'porchlight', days: [7], start: '14:00', end: '17:00' }, { tz }).error, /days are/)
  const ok = normalize({ kind: 'porchlight', days: [6, 2, 2], start: '2pm', end: '5pm', note: '  tea  ' }, { tz, at }).block
  assert.deepEqual(ok.days, [2, 6])
  assert.equal(ok.start, '14:00')
  assert.equal(ok.note, 'tea')
  assert.equal(ok.state, 'open')
  assert.equal(ok.fromDate, '2026-12-18')
})

test('one-off and weekly blocks: list, edit, skip one date, change one date, delete', async () => {
  const { ctx, malcolm } = await setup()
  const sat = today(1)
  const one = ctx.blocks.create(malcolm.id, { kind: 'porchlight', date: sat, start: '14:00', end: '17:00', note: 'cards' })
  assert.ok(one.block, JSON.stringify(one))
  assert.equal(one.block.next.date, sat)
  assert.equal(one.block.by.name, 'Malcolm')
  const wk = ctx.blocks.create(malcolm.id, { kind: 'callme', days: [0, 1, 2, 3, 4, 5, 6], start: '19:00', end: '21:00' }).block
  assert.equal(ctx.blocks.list(malcolm.id).length, 2)
  let occ = ctx.blocks.occurrences(malcolm.id, { from: new Date(), to: new Date(Date.now() + 7 * 864e5), kinds: ['callme'] })
  assert.ok(occ.length >= 6 && occ.length <= 8, `daily for a week: ${occ.length}`)
  const d = occ[1].date
  ctx.blocks.skip(malcolm.id, wk.id, d)
  occ = ctx.blocks.occurrences(malcolm.id, { from: new Date(), to: new Date(Date.now() + 7 * 864e5), kinds: ['callme'] })
  assert.ok(!occ.some(o => o.date === d), 'skipped')
  assert.deepEqual(ctx.blocks.view(ctx.blocks.get(wk.id), malcolm.id).skips, [d])
  ctx.blocks.skip(malcolm.id, wk.id, d, false)
  ctx.blocks.except(malcolm.id, wk.id, d, { start: '20:00', note: 'later tonight' })
  occ = ctx.blocks.occurrences(malcolm.id, { from: new Date(), to: new Date(Date.now() + 7 * 864e5), kinds: ['callme'] })
  const changed = occ.find(o => o.date === d)
  assert.equal(changed.start, blockWindow(TZ, d, '20:00', '21:00').start.toISOString())
  assert.equal(changed.note, 'later tonight')
  const ed = ctx.blocks.update(malcolm.id, one.block.id, { start: '15:00', note: '' })
  assert.equal(ed.block.start, '15:00')
  assert.equal(ed.block.note, null)
  assert.equal(ctx.blocks.update(malcolm.id, one.block.id, { kind: 'callme' }).error, 'make a new block to change its kind')
  assert.ok(ctx.blocks.remove(malcolm.id, one.block.id))
  assert.equal(ctx.blocks.list(malcolm.id).length, 1)
})

test('a block that starts turns the light on like a hand-set one: the trigger runs, a later hand-set status wins', async () => {
  const { ctx, malcolm, bob, connect, post } = await setup()
  connect(malcolm, bob)
  ctx.people.addPlace(malcolm.id, { name: 'home', lat: 37.7745, lng: -122.4365, radiusM: 120 })
  await ctx.observations.ingest(malcolm.id, 'manual', [{ kind: 'location', data: { lat: 37.7745, lng: -122.4365, placeName: 'home' } }])
  await ctx.observations.ingest(bob.id, 'manual', [{ kind: 'location', data: { lat: 37.7752, lng: -122.4372 } }])
  const b = ctx.blocks.create(malcolm.id, { kind: 'porchlight', ...at(-5), end: hhmm(60), note: 'tea' }).block
  assert.ok(b, 'made')
  assert.equal(porchlight(ctx, malcolm).state, 'closed', 'not on until cron starts it')
  assert.equal(await ctx.blocks.tick(), 1)
  assert.equal(await ctx.blocks.tick(), 0, 'once')
  const l = porchlight(ctx, malcolm)
  assert.equal(l.state, 'open')
  assert.equal(l.note, 'tea')
  assert.equal(l.by.name, 'Malcolm')
  assert.ok(l.until > new Date(Date.now() + 50 * 60e3).toISOString())
  assert.ok(ctx.db.get(`select 1 from opportunities where kind = 'porchlight' and summary like '%porchlight is open%'`), 'the proximity trigger ran, as for a hand-set light')
  await post(malcolm, { status: { porchlight: 'closed' } })
  assert.equal(porchlight(ctx, malcolm).state, 'closed', 'a hand-set status after the start wins')
  // deleting a live block turns its light off
  ctx.db.run(`delete from observations where kind = 'status' and source_id != 'schedule'`)
  assert.equal(porchlight(ctx, malcolm).state, 'open')
  ctx.blocks.remove(malcolm.id, b.id)
  assert.equal(porchlight(ctx, malcolm).state, 'closed')
})

test('a call me block starts call me; skipping today ends it', async () => {
  const { ctx, malcolm, bob, connect } = await setup()
  connect(malcolm, bob)
  const days = [0, 1, 2, 3, 4, 5, 6]
  const b = ctx.blocks.create(malcolm.id, { kind: 'callme', days, start: hhmm(-1), end: hhmm(30), note: 'on the drive' }).block
  await ctx.blocks.tick()
  const c = callMe(ctx, malcolm)
  assert.equal(c.on, true)
  assert.equal(c.note, 'on the drive')
  assert.equal(ctx.db.all(`select * from opportunities where kind = 'callMe'`).length, 1, 'triggers/callMe ran')
  ctx.blocks.skip(malcolm.id, b.id, localDate(TZ, new Date(Date.now() - 60e3)))
  assert.equal(callMe(ctx, malcolm).on, false, 'not this one')
  assert.equal(await ctx.blocks.tick(), 0, 'and it stays off')
})

test('calendar: an event titled "porchlight …" or "call me …" is a block; settings change the keywords', async () => {
  const { ctx, malcolm } = await setup()
  const at = new Date(Date.now() - 60e3).toISOString(), until = new Date(Date.now() + 2 * 3600e3).toISOString()
  const later = new Date(Date.now() + 2 * 864e5).toISOString(), laterEnd = new Date(Date.now() + 2 * 864e5 + 3 * 3600e3).toISOString()
  await ctx.observations.ingest(malcolm.id, 'googleCalendar', [
    { kind: 'event', at, until, dedupeKey: 'a', data: { title: 'Porchlight: soup', provider: 'google', calendar: 'Home' } },
    { kind: 'event', at: later, until: laterEnd, dedupeKey: 'b', data: { title: 'call me', provider: 'google' } },
    { kind: 'event', at: later, until: laterEnd, dedupeKey: 'c', data: { title: 'Porchlight', provider: 'google', allDay: true } },
    { kind: 'event', at: later, until: laterEnd, dedupeKey: 'd', data: { title: 'Dentist', provider: 'google' } },
  ])
  const occ = ctx.blocks.occurrences(malcolm.id)
  assert.deepEqual(occ.map(o => [o.kind, o.note, o.origin]), [['porchlight', 'soup', 'calendar'], ['callme', null, 'calendar']])
  assert.equal(await ctx.blocks.tick(), 1)
  assert.equal(porchlight(ctx, malcolm).state, 'open')
  assert.equal(porchlight(ctx, malcolm).note, 'soup')
  ctx.people.update(malcolm.id, { policy: { ...ctx.people.policy(malcolm.id), scheduleCalendar: { on: true, porchlight: ['open house'], callme: ['call me'] } } })
  assert.deepEqual(ctx.blocks.occurrences(malcolm.id).map(o => o.kind), ['callme'])
  ctx.people.update(malcolm.id, { policy: { ...ctx.people.policy(malcolm.id), scheduleCalendar: { on: false } } })
  assert.deepEqual(ctx.blocks.occurrences(malcolm.id), [])
})

test('households: a porchlight block is on the shared light, says who made it, and either member edits it', async () => {
  const { ctx, malcolm, jess, connect } = await setup()
  connect(malcolm, jess)
  await link(ctx, malcolm, jess)
  const b = ctx.blocks.create(jess.id, { kind: 'porchlight', ...at(-2), end: hhmm(90) }).block
  ctx.blocks.create(jess.id, { kind: 'callme', date: today(1), start: '10:00', end: '11:00' })
  const mine = ctx.blocks.list(malcolm.id)
  assert.equal(mine.length, 1, 'Jess\'s call me block is hers')
  assert.equal(ctx.blocks.view(mine[0], malcolm.id).by.name, 'Jess')
  assert.ok(ctx.blocks.update(malcolm.id, b.id, { note: 'door open' }).block)
  await ctx.blocks.tick()
  const l = porchlight(ctx, malcolm)
  assert.equal(l.state, 'open')
  assert.equal(l.by.name, 'Jess', 'friends see who scheduled it')
})

test('friends see upcoming blocks as feed-only items, unless the person turns sharing off', async () => {
  const { ctx, malcolm, bob, connect } = await setup()
  connect(malcolm, bob)
  ctx.blocks.create(malcolm.id, { kind: 'porchlight', date: today(2), start: '14:00', end: '17:00', note: 'cards' })
  ctx.blocks.create(malcolm.id, { kind: 'callme', days: [0, 1, 2, 3, 4, 5, 6], start: '07:00', end: '07:30' })
  let s = appState(ctx, bob)
  const up = s.feed.filter(i => i.type === 'upcoming')
  assert.deepEqual(up.map(i => i.kind).sort(), ['callMe', 'porchlight'])
  const pl = up.find(i => i.kind === 'porchlight')
  assert.equal(pl.friend.name, 'Malcolm')
  assert.equal(pl.note, 'cards')
  assert.equal(pl.verdict, 'feed-only')
  assert.ok(up.find(i => i.kind === 'callMe').repeat, 'a weekly block says it repeats')
  assert.equal(ctx.db.all('select * from nudges where person_id = ?', bob.id).length, 0, 'no nudge for an upcoming block')
  const me = appState(ctx, malcolm).me.schedule
  assert.equal(me.blocks.length, 2)
  assert.equal(me.share, true)
  ctx.people.update(malcolm.id, { policy: { ...ctx.people.policy(malcolm.id), shareSchedule: false } })
  s = appState(ctx, bob)
  assert.equal(s.feed.filter(i => i.type === 'upcoming').length, 0)
})

test('the agent makes a block from plain words with schedule_block, and the turn is traced', async () => {
  const { ctx, malcolm } = await setup()
  // a stand-in model: reads "porchlight every Tuesday 7–9pm" and calls the tool the way the real one would
  ctx.llm = { ...ctx.llm, enabled: true, async agent({ messages, tools }) {
    const tool = tools.find(t => t.name === 'schedule_block')
    const input = { kind: 'porchlight', days: [2], start: '19:00', end: '21:00' }
    const result = await tool.run(input)
    return { text: 'Done: porchlight every Tuesday 7–9pm.', messages: [...messages,
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'schedule_block', input }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: JSON.stringify(result) }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Done: porchlight every Tuesday 7–9pm.' }] }] }
  } }
  const reply = await ctx.agent.chat(malcolm.id, 'porchlight every Tuesday 7–9pm')
  assert.match(reply, /Tuesday/)
  const [b] = ctx.blocks.list(malcolm.id)
  assert.deepEqual([b.kind, b.days, b.start, b.end, b.origin], ['porchlight', [2], '19:00', '21:00', 'agent'])
  const [tr] = ctx.traces.recent(malcolm.id, 'agent-chat')
  assert.ok(tr, 'traced')
  assert.ok(ctx.traces.system(tr.system_sha).includes('schedule_block'))
  assert.match(tr.output, /schedule_block/)
  assert.match(tr.input, /every Tuesday/)
  // the tool result reached the model on the local clock, never UTC
  assert.doesNotMatch(JSON.parse(tr.output).turn[1].content[0].content, /\d{2}:\d{2}:\d{2}\.\d{3}Z/)
  const tools = ctx.agent.tools(malcolm)
  const change = tools.find(t => t.name === 'change_block')
  assert.ok(change.run({ id: b.id, action: 'skip', date: '2026-12-22' }).block.skips.includes('2026-12-22'))
  assert.deepEqual(change.run({ id: b.id, action: 'delete' }), { deleted: true })
})
