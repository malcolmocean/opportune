import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildContext } from '../core/context.js'

// No ANTHROPIC_API_KEY → Judge passes everything through, so we can assert on nudges rows.
const env = { ...process.env, ANTHROPIC_API_KEY: '' }
const d = (days, hour = 20) => { const t = new Date(); t.setUTCDate(t.getUTCDate() + days); t.setUTCHours(hour, 0, 0, 0); return t }
const ev = (title, start, hours = 3, extra = {}) => ({ kind: 'event', at: start.toISOString(), until: new Date(start.getTime() + hours * 3600e3).toISOString(), dedupeKey: `${title}@${start.toISOString()}`, data: { title, provider: 'test', ...extra } })
const settle = async ctx => { for (let i = 0; i < 100; i++) { if (!ctx.db.get(`select 1 from opportunities where status = 'pending'`)) return; await new Promise(r => setTimeout(r, 5)) } }
const noLlm = ctx => new Proxy({}, { get(_, k) { if (k === 'enabled') return false; throw new Error(`trigger touched ctx.llm.${String(k)}`) } })

async function setup() {
  const ctx = await buildContext(env, { dbPath: ':memory:' })
  const jess = ctx.people.create({ displayName: 'Jess' })
  const eileen = ctx.people.create({ displayName: 'Eileen' })
  for (const p of [jess, eileen]) ctx.people.update(p.id, { policy: { quietHours: null } })   // tests run at any hour
  ctx.people.setRel(jess.id, eileen.id, { circles: ['seek'] })
  ctx.people.setRel(eileen.id, jess.id, { circles: ['happy'] })
  return { ctx, jess, eileen, trigger: ctx.plugins.triggers.eventInterest }
}

test('eventInterest plugin loads with cron manifest', async () => {
  const { trigger } = await setup()
  assert.ok(trigger, 'triggers/eventInterest discovered by loader')
  assert.equal(trigger.intervalMin, 360)
  assert.equal(typeof trigger.runCron, 'function')
  assert.equal(trigger.on, undefined)
})

test('emits when a friend\'s calendar history shares words with my upcoming event', async () => {
  const { ctx, jess, eileen, trigger } = await setup()
  const show = d(5)
  await ctx.observations.ingest(jess.id, 'test', [
    ev('Vulfpeck at the Fillmore', show, 3, { location: 'The Fillmore, 1805 Geary Blvd, San Francisco, CA', url: 'https://example.com/vulf' }),
    ev('Team standup', d(2, 17), 1),                    // noise title
    ev('Coffee w/ Sam', d(3, 16), 0.5),                 // too short
    ev('Dentist', d(4, 15), 1),                         // noise title
  ])
  await ctx.observations.ingest(eileen.id, 'test', [
    ev('Cory Wong at the Fillmore', d(-40)),
    ev('Lettuce at the Fillmore', d(-90)),
    ev('Vulfpeck live in Oakland', d(-300)),            // outside 180-day window
    ev('Weekly sync', d(-3, 17), 1),
  ])
  ctx.llm = noLlm(ctx)
  const opps = trigger.runCron(ctx)
  ctx.llm = { enabled: false }
  assert.equal(opps.length, 1)
  const o = opps[0]
  assert.equal(o.kind, 'eventInterest')
  assert.deepEqual(o.participants, [jess.id, eileen.id])
  assert.equal(o.primary, jess.id)
  assert.equal(o.dedupeKey, `evint:${jess.id}:https://example.com/vulf`)
  assert.equal(o.expiresAt, show.toISOString())
  assert.ok(o.evidence.overlappingTokens.includes('fillmore'))
  assert.ok(!o.evidence.overlappingTokens.includes('vulfpeck'), 'old event outside window must not count')
  assert.ok(!o.evidence.overlappingTokens.includes('san'), 'address boilerplate is stopworded')
  assert.deepEqual(o.evidence.fPastEventTitles, [], 'a friend\'s event titles are their plans: not shown without their seePlans grant')
  assert.equal(o.evidence.fMatchedEventCount, 2)
  assert.equal(o.evidence.myStatus, 'going')
  assert.equal(o.evidence.guestsMayInvite, 'not known')
  assert.equal(o.evidence.event.title, 'Vulfpeck at the Fillmore')
  assert.match(o.summary, /Jess is going to "Vulfpeck at the Fillmore"/)
  assert.match(o.summary, /Eileen's calendar has had 2 events/)
  assert.ok(!/Cory Wong|Lettuce/.test(o.summary), 'nor in the summary')
  assert.match(o.summary, /Not known if guests may bring others\. Worth inviting Eileen\?/)

  // through the pipeline: opportunity row + pass-through nudge to Jess only
  for (const x of opps) await ctx.opportunities.add(trigger.id, x)
  await settle(ctx)
  const rows = ctx.db.all(`select * from opportunities where kind = 'eventInterest'`)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'judged')
  const nudges = ctx.db.all(`select * from nudges`)
  assert.equal(nudges.length, 1)
  assert.equal(nudges[0].person_id, jess.id)
  // second run is a no-op thanks to dedupeKey
  const again = trigger.runCron(ctx)
  assert.equal(again.length, 1)
  assert.equal(await ctx.opportunities.add(trigger.id, again[0]), null)
  assert.equal(ctx.db.all(`select * from opportunities where kind = 'eventInterest'`).length, 1)
})

test('a stated intent sharing a token is worth +1 on its own', async () => {
  const { ctx, jess, eileen, trigger } = await setup()
  await ctx.observations.ingest(jess.id, 'test', [ev('Funk night at Bottom of the Hill', d(6))])
  await ctx.observations.ingest(eileen.id, 'test', [{ kind: 'intent', data: { text: 'want to catch more funk shows this fall', kind: 'attend' } }])
  const opps = trigger.runCron(ctx)
  assert.equal(opps.length, 1)
  assert.equal(opps[0].evidence.score, 1)
  assert.equal(opps[0].evidence.fIntent, 'want to catch more funk shows this fall')
  assert.deepEqual(opps[0].evidence.fPastEventTitles, [])
  assert.match(opps[0].summary, /Eileen said "want to catch more funk shows this fall"/)
})

test('skips friends already going, friends whose eventInterest policy is never, and caps at 2 events per person', async () => {
  const { ctx, jess, eileen, trigger } = await setup()
  const bob = ctx.people.create({ displayName: 'Bob' })
  ctx.people.setRel(jess.id, bob.id, { circles: ['happy'], policy: { kinds: { eventInterest: 'never' } } })
  ctx.people.setRel(bob.id, jess.id, { circles: ['happy'] })
  const shared = d(2)
  await ctx.observations.ingest(jess.id, 'test', [
    ev('Climbing at Mission Cliffs', shared, 2, { url: 'https://example.com/climb' }),
    ev('Bouldering comp', d(3)), ev('Climbing film night', d(4)), ev('Bouldering social', d(5)), ev('Climbing gym opening', d(6)),
  ])
  await ctx.observations.ingest(eileen.id, 'test', [
    ev('Climbing at Mission Cliffs', shared, 2, { url: 'https://example.com/climb' }),   // same event → coAttendance's territory
    ev('Climbing', d(-10)), ev('Bouldering', d(-20)),
  ])
  await ctx.observations.ingest(bob.id, 'test', [ev('Climbing', d(-10)), ev('Bouldering', d(-20))])
  const opps = trigger.runCron(ctx).filter(o => o.participants[0] === jess.id)
  assert.equal(opps.length, 2, 'at most 2 events per person in a run')
  assert.ok(opps.every(o => o.participants[1] === eileen.id), 'Bob: never')
  assert.ok(!opps.some(o => o.evidence.event.url === 'https://example.com/climb'), 'friend already has that event')
})

test('ignores events further out than 14 days and tokens the friend has on nearly everything', async () => {
  const { ctx, jess, eileen, trigger } = await setup()
  await ctx.observations.ingest(jess.id, 'test', [ev('Zoom book club', d(20)), ev('Zoom poetry reading', d(3))])
  await ctx.observations.ingest(eileen.id, 'test', [1, 2, 3, 4, 5, 6].map(i => ev(`Zoom therapy ${i}`, d(-i * 7))))
  assert.equal(trigger.runCron(ctx).length, 0)
})

test('a friend with seePlans for me lets me read which of their events matched', async () => {
  const { ctx, jess, eileen, trigger } = await setup()
  ctx.people.setRel(eileen.id, jess.id, { grants: { seePlans: true } })
  await ctx.observations.ingest(jess.id, 'test', [ev('Vulfpeck at the Fillmore', d(5))])
  await ctx.observations.ingest(eileen.id, 'test', [ev('Cory Wong at the Fillmore', d(-40))])
  const [o] = trigger.runCron(ctx)
  assert.deepEqual(o.evidence.fPastEventTitles, ['Cory Wong at the Fillmore'])
  assert.match(o.summary, /incl\. "Cory Wong at the Fillmore"/)
})

test('only events I said yes to: invited-not-answered, declined, and Partiful\'s "Location available once RSVP\'d" make nothing', async () => {
  const { ctx, jess, eileen, trigger } = await setup()
  await ctx.observations.ingest(jess.id, 'test', [
    ev('New Year New House | Partiful', d(5), 10, { location: 'Location available once RSVP\'d', url: 'https://partiful.com/e/abc', calendar: 'Partiful' }),   // the calendar feed of an unanswered invite
    ev('Drop-in dinner @ the Scotts', d(3), 3, { rsvpStatus: 'invited', attendees: [{ name: 'Jess' }, { name: 'Scott' }] }),
    ev('Birthday party', d(4), 3, { rsvpStatus: 'declined' }),
    ev('Christmas Day party', d(6), 24, { calendar: 'Holidays in United States' }),
  ])
  await ctx.observations.ingest(eileen.id, 'test', [ev('House party', d(-10)), ev('Dinner', d(-20)), ev('Birthday party', d(-30))])
  assert.deepEqual(trigger.runCron(ctx), [])
})

test('a get-together I am going to needs no word match: one opportunity for the event, other linked friends ride along', async () => {
  const { ctx, jess, eileen, trigger } = await setup()
  const bob = ctx.people.create({ displayName: 'Bob' }), cy = ctx.people.create({ displayName: 'Cy' }), dee = ctx.people.create({ displayName: 'Dee' })
  for (const f of [bob, cy, dee]) { ctx.people.setRel(jess.id, f.id, { circles: ['happy'] }); ctx.people.setRel(f.id, jess.id, { circles: ['happy'] }) }
  const party = d(5)
  await ctx.observations.ingest(jess.id, 'partiful', [ev('Spring potluck', party, 4, {
    provider: 'partiful', url: 'https://partiful.com/e/pot', rsvpStatus: 'going', host: 'Ana', description: 'Come eat! <b>Plus ones welcome</b>, see https://partiful.com/e/pot',
    attendees: [{ name: 'Ana', status: 'hosting', role: 'host' }, { name: 'Cy', status: 'going' }],
  })])
  // Dee is on the guest list as the owner's source saw it (asked by the host, not answered): rows under Dee, scoped to Jess
  await ctx.observations.ingest(dee.id, 'partiful', [ev('Spring potluck', party, 4, { provider: 'partiful', url: 'https://partiful.com/e/pot', rsvpStatus: 'invited', seenOn: 'guest list' })], { ownerId: jess.id })
  const opps = trigger.runCron(ctx).filter(o => o.primary === jess.id)
  assert.equal(opps.length, 1)
  const o = opps[0]
  const name = id => ctx.people.get(id).display_name
  assert.deepEqual([name(o.participants[1]), ...o.evidence.alsoLinked].sort(), ['Bob', 'Eileen'], 'Cy is going and Dee was asked by the host: neither is news')
  assert.equal(o.evidence.alsoLinked.length, 1)
  assert.equal(o.evidence.linkedNotOnIt, 2)
  assert.equal(o.evidence.score, 0)
  assert.equal(o.evidence.guestsMayInvite, 'the description says "Plus ones welcome"')
  assert.equal(o.evidence.event.description, 'Come eat! Plus ones welcome , see')
  assert.match(o.summary, /Jess is going to "Spring potluck".*(Eileen|Bob) is linked and not on it \(also linked and not on it: (Eileen|Bob)\)\. Worth inviting (Eileen|Bob)\?/)
  assert.equal(o.dedupeKey, `evint:${jess.id}:https://partiful.com/e/pot`)
})

test('I host it: guests may come, and the summary says hosting', async () => {
  const { ctx, jess, trigger } = await setup()
  await ctx.observations.ingest(jess.id, 'partiful', [ev('Housewarming', d(5), 4, { provider: 'partiful', url: 'https://partiful.com/e/hw', rsvpStatus: 'hosting' })])
  const [o] = trigger.runCron(ctx)
  assert.equal(o.evidence.guestsMayInvite, 'you host it')
  assert.match(o.summary, /Jess is hosting "Housewarming"/)
})

test('away by my flights: an event at home while I am on a trip makes nothing; one where I will be, or online, still does', async () => {
  const { ctx, jess, trigger } = await setup()
  const flight = (title, from, start, hours = 14) => ev(title, start, hours, { location: from, rsvpStatus: 'going', attendees: [{ name: 'Jess' }] })
  await ctx.observations.ingest(jess.id, 'test', [
    flight('Flight to Sydney (UA 829)', 'San Francisco SFO', d(2, 4)),
    flight('Flight to San Francisco (UA 830)', 'Sydney SYD', d(10, 2)),
    ev('House party', d(5), 4, { location: 'Location TBD' }),
    ev('Beach picnic', d(6), 4, { location: 'Bondi Beach, Sydney NSW' }),
    ev('Online games night', d(7), 3, { location: 'https://us02web.zoom.us/j/1' }),
    ev('Welcome home dinner', d(12), 3),
  ])
  const titles = trigger.runCron(ctx).filter(o => o.primary === jess.id).map(o => o.evidence.event.title).sort()
  assert.deepEqual(titles, ['Beach picnic', 'Online games night'], 'the house party is during the trip; 2 per run, so the dinner after the trip waits')
  const { awayAt } = await import('../core/away.js')
  const me = ctx.people.get(jess.id)
  assert.equal(awayAt(ctx, me, d(5).toISOString()).place, 'Sydney')
  assert.match(awayAt(ctx, me, d(5).toISOString()).basis, /Flight to Sydney \(UA 829\).*Flight to San Francisco \(UA 830\)/)
  assert.equal(awayAt(ctx, me, d(1).toISOString()), null, 'before the flight out')
  assert.equal(awayAt(ctx, me, d(12).toISOString()), null, 'after the flight back')
})

test('a one-way flight with no flight back in sight is "not known", not "away"', async () => {
  const { ctx, jess } = await setup()
  await ctx.observations.ingest(jess.id, 'test', [ev('Flight to San Francisco (UA 830)', d(-3, 2), 14, { location: 'Sydney SYD' })])
  const { awayAt } = await import('../core/away.js')
  assert.equal(awayAt(ctx, ctx.people.get(jess.id), d(2).toISOString()), null)
})

test('the Judge gets the track record, where I will be then, and long calendar entries; its call is kept as a trace on the decision', async () => {
  const { ctx, jess, eileen } = await setup()
  const flight = (title, from, start) => ev(title, start, 14, { location: from, rsvpStatus: 'going', attendees: [{ name: 'Jess' }] })
  await ctx.observations.ingest(jess.id, 'test', [
    flight('Flight to Sydney (UA 829)', 'San Francisco SFO', d(2, 4)), flight('Flight to San Francisco (UA 830)', 'Sydney SYD', d(10, 2)),
    ev('OOO - NYE', d(4, 8), 72), ev('Coffee', d(5, 16), 1),
  ])
  const sent = []
  ctx.llm = { ...ctx.llm, enabled: true, models: { judge: 'test-model' }, async json(req) { sent.push(req); return { verdict: 'suppress', reasoning: 'away then' } } }
  const party = d(5)
  await ctx.opportunities.add('eventInterest', { kind: 'eventInterest', participants: [jess.id, eileen.id], primary: jess.id, summary: 'Jess is going to "House party"; Eileen is linked and not on it. Worth inviting Eileen?',
    evidence: { event: { title: 'House party', at: party.toISOString(), until: null, location: null }, myStatus: 'going', guestsMayInvite: 'not known', alsoLinked: [] }, expiresAt: party.toISOString() })
  await settle(ctx)
  assert.equal(sent.length, 1)
  const input = JSON.parse(sent[0].messages[0].content)
  assert.deepEqual(input.trackRecord, { kind: 'eventInterest', nudgesOfThisKind: 0, saidYes: 0, saidNotNow: 0, saidShouldNotHaveNudged: 0, unanswered: 0 })
  assert.equal(input.personAwayThen.place, 'Sydney')
  assert.deepEqual(input.calendarAroundThen.map(e => e.title), ['OOO - NYE'], 'long entries only: no coffee')
  assert.equal(input.otherParticipants[0].linkedDaysAgo, 0)
  assert.match(sent[0].system, /Say only what the evidence shows/)
  assert.match(sent[0].system, /tentative first try/)
  assert.ok(!/Z"/.test(sent[0].messages[0].content), 'times are local, not UTC')

  const dec = ctx.db.get(`select * from decisions where person_id = ?`, jess.id)
  assert.equal(dec.verdict, 'suppress')
  const trace = ctx.traces.get(dec.trace_id)
  assert.equal(trace.process, 'judge')
  assert.equal(trace.model, 'test-model')
  assert.equal(trace.prompt_version, 'judge-2')
  assert.equal(trace.input, sent[0].messages[0].content)
  assert.deepEqual(JSON.parse(trace.output), { verdict: 'suppress', reasoning: 'away then' })
  assert.equal(ctx.traces.system(trace.system_sha), sent[0].system)

  // an opportunity with no event in it gets no "then" fields
  await ctx.opportunities.add('test', { kind: 'nearby', participants: [jess.id, eileen.id], primary: jess.id, summary: 'Jess and Eileen are 40m apart', evidence: [] })
  await settle(ctx)
  const second = JSON.parse(sent[1].messages[0].content)
  assert.ok(!('personAwayThen' in second) && !('calendarAroundThen' in second))

  // Eileen deletes her account: Jess's decision about her goes, and the trace that names her with it
  await ctx.erase.person(eileen.id)
  assert.equal(ctx.traces.get(dec.trace_id), null)
})

test('the track record counts this kind\'s nudges and their answers', async () => {
  const { ctx, jess, eileen } = await setup()   // no LLM: the stub nudges
  const party = d(5)
  await ctx.opportunities.add('eventInterest', { kind: 'eventInterest', participants: [jess.id, eileen.id], primary: jess.id, summary: 'x', evidence: { event: { title: 'P', at: party.toISOString() } }, expiresAt: party.toISOString() })
  await settle(ctx)
  assert.deepEqual(ctx.judge.trackRecord(jess.id, 'eventInterest'), { kind: 'eventInterest', nudgesOfThisKind: 1, saidYes: 0, saidNotNow: 0, saidShouldNotHaveNudged: 0, unanswered: 1 })
  await ctx.nudges.respond(ctx.db.get('select id from nudges where person_id = ?', jess.id).id, 'yes')
  assert.equal(ctx.judge.trackRecord(jess.id, 'eventInterest').saidYes, 1)
  assert.equal(ctx.judge.trackRecord(jess.id, 'nearby').nudgesOfThisKind, 0)
})

test('someone who is not on opportune (a shadow) is no candidate without a match, and is not counted as linked', async () => {
  const { ctx, jess, eileen, trigger } = await setup()
  const shadows = []
  for (let i = 0; i < 300; i++) { const s = ctx.people.create({ displayName: `Contact ${i}` }); ctx.people.update(s.id, { onboarding: { step: 'shadow', ownerId: jess.id } }); ctx.people.setRel(jess.id, s.id, { circles: ['happy'] }); shadows.push(s) }
  await ctx.observations.ingest(jess.id, 'partiful', [ev('Spring potluck', d(5), 4, { provider: 'partiful', url: 'https://partiful.com/e/pot', rsvpStatus: 'going' })])
  const t0 = Date.now()
  const opps = trigger.runCron(ctx).filter(o => o.primary === jess.id)
  assert.ok(Date.now() - t0 < 1500, `a run with 300 contacts took ${Date.now() - t0} ms`)
  assert.equal(opps.length, 1)
  assert.deepEqual(opps[0].participants, [jess.id, eileen.id])
  assert.deepEqual(opps[0].evidence.alsoLinked, [])
  assert.equal(opps[0].evidence.linkedNotOnIt, 1)
})

test('a meeting with its own guest list is no candidate, and "session" is no match', async () => {
  const { ctx, jess, eileen, trigger } = await setup()
  await ctx.observations.ingest(jess.id, 'test', [
    ev('Jess / Yash coaching session', d(5), 1, { location: 'Zoom', rsvpStatus: 'going', attendees: [{ name: 'Jess' }, { name: 'Yash' }] }),
    ev('Pottery wheel time', d(6), 2, { rsvpStatus: 'going', attendees: [{ name: 'Jess' }, { name: 'Studio' }] }),
    ev('Drawing session', d(7), 2),
  ])
  await ctx.observations.ingest(eileen.id, 'test', [ev('Breathwork session', d(-10)), ev('Pottery wheel basics', d(-20))])
  assert.deepEqual(trigger.runCron(ctx), [])
})

test('a whole-day marker and work words make nothing', async () => {
  const { ctx, jess, eileen, trigger } = await setup()
  const midnight = new Date(d(5)); midnight.setUTCHours(0, 0, 0, 0)
  await ctx.observations.ingest(jess.id, 'test', [ev('Climbing trip', midnight, 24, { allDay: true }), ev('MJ office hours', d(6), 1)])
  await ctx.observations.ingest(eileen.id, 'test', [ev('Climbing', d(-10)), ev('Office hours with Sam', d(-20))])
  assert.deepEqual(trigger.runCron(ctx), [])
})

test('a friend who is away then by their own flights is skipped in silence', async () => {
  const { ctx, jess, eileen, trigger } = await setup()
  const flight = (title, from, start) => ev(title, start, 14, { location: from, rsvpStatus: 'going', attendees: [{ name: 'Eileen' }] })
  await ctx.observations.ingest(eileen.id, 'test', [flight('Flight to Sydney (UA 829)', 'San Francisco SFO', d(2, 4)), flight('Flight to San Francisco (UA 830)', 'Sydney SYD', d(10, 2))])
  await ctx.observations.ingest(jess.id, 'partiful', [
    ev('Spring potluck', d(5), 4, { provider: 'partiful', url: 'https://partiful.com/e/pot', rsvpStatus: 'going' }),
    ev('Welcome back dinner', d(12), 3, { provider: 'partiful', url: 'https://partiful.com/e/back', rsvpStatus: 'going' }),
  ])
  const opps = trigger.runCron(ctx).filter(o => o.primary === jess.id)
  assert.deepEqual(opps.map(o => o.evidence.event.title), ['Welcome back dinner'])
  assert.ok(!/Sydney|away|flight/i.test(JSON.stringify(opps)), 'nothing about where Eileen is')
})
