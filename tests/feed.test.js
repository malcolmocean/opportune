// The home feed (core/feed.js), account links after a merge by match (core/links.js), "did you meet?" (core/nudges.js),
// the AI summary with its trace and cache (core/summary.js, core/traces.js), and Gmail/Partiful duplicates (core/observations.js).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { buildContext } from '../core/context.js'
import { feed, youText, EFFORT_STEP_MIN } from '../core/feed.js'
import { summary, settle, refresh, inputs, MIN_REFRESH_MS } from '../core/summary.js'
import { appState } from '../web/appState.js'
import { mountWeb, manageUrl } from '../web/routes.js'

async function setup(env = {}) {
  const ctx = await buildContext({ ...process.env, ANTHROPIC_API_KEY: '', ...env }, { dbPath: ':memory:' })
  const mk = name => {
    const p = ctx.people.create({ displayName: name })
    ctx.people.update(p.id, { onboarding: { step: 'done' }, policy: { ...ctx.people.policy(p.id), quietHours: null } })
    return ctx.people.get(p.id)
  }
  const friends = (a, b, circle = 'seek') => { ctx.people.setRel(a.id, b.id, { tier: 'friend', circles: [circle] }); ctx.people.setRel(b.id, a.id, { tier: 'friend', circles: [circle] }) }
  return { ctx, mk, friends }
}
const tick = () => new Promise(r => setTimeout(r, 30))
const iso = ms => new Date(Date.now() + ms).toISOString()
async function judged(ctx, opp) { for (let i = 0; i < 50; i++) { if (ctx.opportunities.get(opp.id).status !== 'pending') return; await tick() } }

test('youText: the reader\'s own name becomes "you"', () => {
  assert.equal(youText('Malcolm and Eileen are both going to "X".', 'Malcolm'), 'You and Eileen are both going to "X".')
  assert.equal(youText('Sam is 80 m from Malcolm\'s place.', 'Malcolm'), 'Sam is 80 m from your place.')
  assert.equal(youText('Malcolm is near. Malcolm has a plan.', 'Malcolm'), 'You are near. You have a plan.')
  assert.equal(youText('Priya is hosting.', 'Malcolm'), 'Priya is hosting.')
})

test('feed: friends with call me or a light on, live; feed-only opportunities show; never and waved-off ones do not; cheap and soon first', async () => {
  const { ctx, mk, friends } = await setup()
  const me = mk('Malcolm'), eileen = mk('Eileen'), sam = mk('Sam'), ana = mk('Ana')
  friends(me, eileen); friends(me, sam, 'maybe'); friends(me, ana)
  await ctx.observations.ingest(eileen.id, 'manual', [{ kind: 'callme', until: iso(30 * 60e3), data: { on: true } }])
  // feed-only: Sam is in If it comes up (nudges only very-cheap); an inTown is cheap
  const inTown = await ctx.opportunities.add('dev', { kind: 'inTown', participants: [sam.id, me.id], primary: me.id, summary: 'Sam tweeted they\'re in SF this week. Malcolm lives in SF.', evidence: [{ kind: 'mention', who: sam.id, window: { start: iso(26 * 3600e3) } }] })
  await judged(ctx, inTown)
  // a coAttendance soon (very-cheap) with Ana: nudged by the stub Judge
  const co = await ctx.opportunities.add('dev', { kind: 'coAttendance', participants: [me.id, ana.id], primary: me.id, summary: 'Malcolm and Ana are both going to "Dumplings".', evidence: [{ kind: 'event', title: 'Dumplings', at: iso(3 * 3600e3), url: 'https://partiful.com/e/abc' }], expiresAt: iso(3 * 3600e3) })
  await judged(ctx, co)
  // never: my own per-person setting for Ana says never about nearby
  ctx.people.setRel(me.id, ana.id, { policy: { kinds: { nearby: 'never' } } })
  const nb = await ctx.opportunities.add('dev', { kind: 'nearby', participants: [me.id, ana.id], primary: me.id, summary: 'Malcolm and Ana are 300 m apart.' })
  await judged(ctx, nb)
  // waved off: a nudge I answered "no"
  const other = await ctx.opportunities.add('dev', { kind: 'coAttendance', participants: [me.id, eileen.id], primary: me.id, summary: 'Malcolm and Eileen are both going to "Talk".', evidence: [{ kind: 'event', title: 'Talk', at: iso(5 * 3600e3) }], expiresAt: iso(5 * 3600e3) })
  await judged(ctx, other)
  const n = ctx.db.get('select n.id from nudges n join decisions d on d.id = n.decision_id where d.opportunity_id = ?', other.id)
  await ctx.nudges.respond(n.id, 'no')

  const st = appState(ctx, me)
  const items = st.feed
  const kinds = items.map(i => `${i.type}:${i.kind}`)
  assert.deepEqual(kinds, ['friend:callMe', 'opportunity:coAttendance', 'opportunity:inTown'], 'live call me first, then the very-cheap event in 3h, then the cheap thing tomorrow')
  const it = items.find(i => i.kind === 'inTown')
  assert.equal(it.verdict, 'feed-only')
  assert.match(it.text, /You live in SF/)
  const c = items.find(i => i.kind === 'coAttendance')
  assert.equal(c.verdict, 'nudged')
  assert.equal(c.text, 'You and Ana are both going to "Dumplings".')
  assert.ok(c.rank < it.rank && c.rank >= 170 && c.rank <= 181, `rank is minutes until start for very-cheap (${c.rank})`)
  assert.ok(it.rank >= EFFORT_STEP_MIN, 'one effort step up')
  assert.equal(c.url, 'https://partiful.com/e/abc')
  assert.ok(st.me.summary.text && st.me.summary.ai === false, 'no LLM: a plain summary')
})

test('feed: a porchlight opportunity folds into the lit friend\'s row; shadows are marked and listed for an invite', async () => {
  const { ctx, mk, friends } = await setup()
  const me = mk('Malcolm'), sam = mk('Sam')
  friends(me, sam)
  const HOME = { lat: 37.77, lng: -122.43 }
  ctx.people.addPlace(sam.id, { name: 'home', ...HOME })
  await ctx.observations.ingest(sam.id, 'manual', [{ kind: 'location', data: HOME }, { kind: 'status', until: iso(3600e3), data: { porchlight: 'open' } }])
  const op = await ctx.opportunities.add('dev', { kind: 'porchlight', participants: [me.id, sam.id], primary: me.id, summary: 'Malcolm is 80 m from Sam\'s place and Sam is home.', evidence: [{ kind: 'porchlight', who: sam.id, state: 'open' }] })
  await judged(ctx, op)
  const priya = ctx.identities.makeShadow(me, { name: 'Priya', sourceId: 'partiful' })
  const g = await ctx.opportunities.add('dev', { kind: 'coAttendance', participants: [me.id], primary: me.id, summary: 'Priya (not on Opportune yet) is on the guest list for "Dumplings".', evidence: [{ kind: 'event', title: 'Dumplings', at: iso(5 * 3600e3) }, { kind: 'attendee', attendee: { name: 'Priya' }, matchedVia: 'shadow', shadowId: priya.id }], expiresAt: iso(5 * 3600e3) })
  await judged(ctx, g)
  const st = appState(ctx, me)
  const row = st.feed.find(i => i.type === 'friend')
  assert.equal(row.friend.id, sam.id)
  assert.match(row.near.text, /You are 80 m from Sam's place/)
  assert.equal(st.feed.filter(i => i.kind === 'porchlight').length, 1, 'one row, not two')
  const opp = st.feed.find(i => i.type === 'opportunity')
  assert.deepEqual(opp.people, [{ id: priya.id, name: 'Priya', avatarUrl: null, shadow: true }])
  assert.deepEqual(st.shadows.map(s => [s.name, s.via]), [['Priya', 'partiful']])
})

test('links: after a merge by match both sides see "link?"; the first yes nudges the other; both yes opens the grants; an invite needs no link', async () => {
  const { ctx, mk } = await setup()
  const me = mk('Malcolm')
  const shadow = ctx.identities.makeShadow(me, { name: 'Dana K', sourceId: 'googleContacts' })
  ctx.identities.upsert(shadow.id, 'email', 'dana@example.com', { ownerId: me.id, sourceId: 'googleContacts' })
  const dana = mk('Dana')
  ctx.identities.upsert(dana.id, 'email', 'dana@example.com', { verified: true })
  assert.equal(ctx.people.get(shadow.id).id, dana.id, 'merged')
  assert.equal(ctx.people.rel(me.id, dana.id).via.shadow.grantsLocked, true)
  await tick()

  assert.deepEqual(ctx.links.pending(me.id).map(l => [l.with.name, l.role, l.mine]), [['Dana', 'owner', null]])
  assert.deepEqual(ctx.links.pending(dana.id).map(l => [l.with.name, l.role]), [['Malcolm', 'person']])
  assert.equal(appState(ctx, me).feed[0].type, 'link', 'a link card heads the feed')
  assert.ok(!appState(ctx, me).feed.some(i => i.kind === 'contactJoined'), 'the contactJoined opportunity folds into the link card')

  const r1 = await ctx.links.answer(dana.id, me.id, true)
  assert.deepEqual(r1, { waiting: true, nudged: true })
  const ask = ctx.nudges.recent(me.id).find(n => n.actions.some(a => a.key === `link:yes:${dana.id}`))
  assert.ok(ask, 'Malcolm got a nudge with Link / No')
  assert.equal(ctx.links.pending(dana.id)[0].mine, 'yes')
  assert.equal(ctx.people.rel(dana.id, me.id), null, 'nothing opens one-sided')

  await ctx.nudges.respond(ask.id, `link:yes:${dana.id}`)
  await tick()
  const edge = ctx.people.rel(me.id, dana.id)
  assert.equal(edge.via.shadow.grantsLocked, false)
  assert.ok(edge.effectiveGrants.askDropin, 'tier defaults again')
  assert.ok(ctx.people.rel(dana.id, me.id), 'Dana has an edge back')
  assert.deepEqual(ctx.links.pending(me.id), [])
  assert.deepEqual(ctx.links.pending(dana.id), [])

  // no closes it for both, quietly
  const s2 = ctx.identities.makeShadow(me, { name: 'Lee', sourceId: 'googleContacts' })
  ctx.identities.upsert(s2.id, 'phone', '+14155550123', { ownerId: me.id })
  const lee = mk('Lee')
  ctx.identities.upsert(lee.id, 'phone', '+14155550123', { verified: true })
  await tick()
  assert.deepEqual(await ctx.links.answer(me.id, lee.id, false), { closed: true })
  assert.deepEqual(ctx.links.pending(lee.id), [])
  assert.equal(ctx.people.rel(me.id, lee.id).via.shadow.grantsLocked, true)
  assert.deepEqual((await ctx.links.answer(lee.id, me.id, true)).error, 'nothing to link')

  // a merge by invite is the owner's yes and the joiner's: no link
  const s3 = ctx.identities.makeShadow(me, { name: 'Ro', sourceId: 'partiful' })
  const { code } = ctx.people.invite(me.id, { inviteeName: 'Ro', shadowId: s3.id })
  const ro = mk('Ro')
  ctx.people.acceptInvite(code, ro.id)
  await tick()
  assert.ok(!ctx.links.pending(ro.id).length && !ctx.links.pending(me.id).some(l => l.with.id === ro.id))
})

test('did you meet: an hour after a yes the feed asks; the answer counts', async () => {
  const { ctx, mk, friends } = await setup()
  const me = mk('Malcolm'), ana = mk('Ana')
  friends(me, ana)
  const op = await ctx.opportunities.add('dev', { kind: 'nearby', participants: [me.id, ana.id], primary: me.id, summary: 'Malcolm and Ana are 300 m apart.' })
  await judged(ctx, op)
  const n = ctx.db.get('select n.id from nudges n join decisions d on d.id = n.decision_id where d.opportunity_id = ?', op.id)
  await ctx.nudges.respond(n.id, 'yes')
  assert.ok(!feed(ctx, me).items.some(i => i.type === 'met'), 'not yet: it just happened')
  assert.equal(feed(ctx, me).items.filter(i => i.type === 'opportunity').length, 1)
  ctx.db.run('update nudges set responded_at = ? where id = ?', iso(-2 * 3600e3), n.id)
  const f = feed(ctx, me)
  const met = f.items.find(i => i.type === 'met')
  assert.equal(met.text, 'You and Ana are 300 m apart.')
  assert.ok(!f.items.some(i => i.type === 'opportunity'), 'the question takes the opportunity\'s place')
  assert.equal(ctx.nudges.setMet(ana.id, n.id, true), null, 'only mine')
  ctx.nudges.setMet(me.id, n.id, true)
  assert.equal(ctx.nudges.metCount(me.id), 1)
  assert.ok(!feed(ctx, me).items.some(i => i.type === 'met'))
  assert.equal(appState(ctx, me).me.metCount, 1)
})

test('summary: cached, refreshed in the background with a full trace, never per open; "wrong" rates it and the next one reads the correction', async () => {
  const { ctx, mk } = await setup()
  const me = mk('Malcolm')
  const calls = []
  ctx.llm.enabled = true
  ctx.llm.complete = async (params, meta) => { calls.push({ params, meta }); return JSON.stringify({ text: `Quiet day at home (${calls.length}).`, confidence: 'medium' }) }
  const s1 = summary(ctx, me)
  assert.equal(s1.ai, false, 'the first open does not wait for the LLM')
  assert.equal(s1.refreshing, true)
  await settle()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].meta.process, 'summary')
  assert.match(calls[0].params.messages[0].content, /"clock"/)
  const s2 = summary(ctx, me)
  assert.equal(s2.text, 'Quiet day at home (1).')
  assert.equal(s2.ai, true)
  await settle()
  assert.equal(calls.length, 1, 'same inputs: no new call')
  const tr = ctx.traces.get(s2.traceId)
  assert.equal(tr.process, 'summary')
  assert.equal(tr.prompt_version, 'home-summary/1')
  assert.match(tr.input, /"facts"/)
  assert.match(tr.output, /Quiet day/)
  assert.match(ctx.traces.system(tr.system_sha), /What I think is going on for you/, 'the system prompt is kept once, by sha')

  // changed inputs refresh only after MIN_REFRESH_MS
  await ctx.observations.ingest(me.id, 'manual', [{ kind: 'event', at: iso(3600e3), until: iso(7200e3), data: { title: 'Dentist' } }])
  summary(ctx, me); await settle()
  assert.equal(calls.length, 1, 'too soon')
  const c = ctx.db.kvGet(`summary:${me.id}`)
  ctx.db.kvSet(`summary:${me.id}`, { ...c, at: new Date(Date.now() - MIN_REFRESH_MS - 1000).toISOString() })
  summary(ctx, me); await settle()
  assert.equal(calls.length, 2)
  assert.match(calls[1].params.messages[0].content, /Dentist/)

  // wrong
  const { wrong } = await import('../core/summary.js')
  const s3 = summary(ctx, me)
  const row = await wrong(ctx, me, { traceId: s3.traceId, actually: 'I am at the office' })
  assert.equal(row.data.key, 'summary')
  assert.equal(ctx.traces.get(s3.traceId).rating, 'wrong')
  assert.equal(summary(ctx, me).stale, true)
  await settle()
  assert.equal(calls.length, 3, 'a wrong summary refreshes at once')
  assert.match(calls[2].params.messages[0].content, /I am at the office/)
  const other = mk('Other')
  assert.equal(await wrong(ctx, other, { traceId: s3.traceId }), null, 'not their trace')

  // an LLM error is traced and keeps the old text
  ctx.llm.complete = async () => { throw new Error('overloaded') }
  const { data, hash } = inputs(ctx, me)
  assert.equal(await refresh(ctx, me, data, hash), null)
  assert.equal(ctx.traces.recent(me.id, 'summary')[0].error, 'overloaded')
  assert.equal(summary(ctx, me).text, 'Quiet day at home (3).')
})

test('a Partiful event that also came by mail shows once (the Partiful copy)', async () => {
  const { ctx, mk } = await setup()
  const me = mk('Malcolm')
  const at = iso(2 * 864e5), until = iso(2 * 864e5 + 3 * 3600e3)
  await ctx.observations.ingest(me.id, 'gmailRsvp', [{ kind: 'event', at, until, dedupeKey: 'm1', data: { title: 'Dumplings!', url: 'https://partiful.com/e/abc123' } }])
  assert.equal(ctx.observations.eventsIn(me.id, iso(0), iso(3 * 864e5)).length, 1, 'mail alone shows')
  await ctx.observations.ingest(me.id, 'partiful', [{ kind: 'event', at, until, dedupeKey: 'partiful:abc123', data: { title: 'Dumplings', url: 'https://partiful.com/e/abc123' } }])
  const evs = ctx.observations.eventsIn(me.id, iso(0), iso(3 * 864e5))
  assert.deepEqual(evs.map(e => e.source_id), ['partiful'])
  assert.deepEqual(ctx.observations.recent(me.id, { kinds: ['event'] }).map(e => e.source_id), ['partiful'])
  assert.deepEqual(ctx.observations.eventsMatching(ctx.observations.recent(me.id, { kinds: ['event'] }).find(e => e.data.url === 'https://partiful.com/e/abc123')).map(e => e.source_id), ['partiful'])
  await ctx.observations.ingest(me.id, 'googleGmail', [{ kind: 'event', at, until, dedupeKey: 'g1', data: { title: 'Other', url: 'https://partiful.com/e/zzz999' } }])
  assert.equal(ctx.observations.eventsIn(me.id, iso(0), iso(3 * 864e5)).length, 2, 'a different event by mail still shows')
})

test('routes: /api/app/links/:id, /api/app/nudges/:id/met, /api/app/summary/wrong', async () => {
  const { ctx, mk, friends } = await setup({ NODE_URL: 'http://node.test' })
  const app = express(); app.use(express.json()); await mountWeb(app, ctx)
  const server = await new Promise(r => { const s = app.listen(0, () => r(s)) })
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const me = mk('Malcolm'), ana = mk('Ana')
    friends(me, ana)
    const token = new URL(manageUrl(ctx, me.id)).searchParams.get('token')
    const post = async (path, body) => { const r = await fetch(base + path, { method: 'POST', headers: { 'x-manage-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() } }
    assert.equal((await post(`/api/app/links/${ana.id}`, { yes: 'y' })).status, 400)
    assert.equal((await post(`/api/app/links/${ana.id}`, { yes: true })).status, 404, 'no link with a friend from an invite')
    const op = await ctx.opportunities.add('dev', { kind: 'nearby', participants: [me.id, ana.id], primary: me.id, summary: 'near' })
    await judged(ctx, op)
    const n = ctx.db.get('select n.id from nudges n join decisions d on d.id = n.decision_id where d.opportunity_id = ?', op.id)
    assert.equal((await post(`/api/app/nudges/${n.id}/met`, { met: true })).status, 404, 'not a yes yet')
    await ctx.nudges.respond(n.id, 'yes')
    assert.deepEqual((await post(`/api/app/nudges/${n.id}/met`, { met: true })).body, { met: true, count: 1 })
    assert.equal((await post('/api/app/summary/wrong', {})).status, 400)
    assert.equal((await post('/api/app/summary/wrong', { traceId: 'nope' })).status, 404)
    const tr = ctx.traces.save({ personId: me.id, process: 'summary', output: '{"text":"At home."}' })
    const r = await post('/api/app/summary/wrong', { traceId: tr.id, actually: 'out' })
    assert.equal(r.status, 200)
    assert.equal(r.body.believed, 'At home.')
  } finally { server.close() }
})
