import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { buildContext } from '../core/context.js'
import { mountWeb, manageUrl } from '../web/routes.js'
import { normPolicy, verdictOf, effortOf, STARTER_CIRCLES } from '../core/circles.js'

const env = { ...process.env, ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '', NODE_URL: 'http://node.test' }
const mk = async () => {
  const ctx = await buildContext(env, { dbPath: ':memory:' })
  const jess = ctx.people.create({ displayName: 'Jess' }), eileen = ctx.people.create({ displayName: 'Eileen' }), bob = ctx.people.create({ displayName: 'Bob' })
  for (const p of [jess, eileen, bob]) ctx.people.update(p.id, { onboarding: { step: 'done' }, policy: { quietHours: { start: 99, end: 99 } } })
  return { ctx, jess, eileen, bob }
}
const oppRow = (ctx, kind, participants, primary, effort) => ({ id: 'o' + Math.random(), trigger_id: 'test', kind, participants, primary_id: primary, summary: `${kind} test`, evidence: [], effort, expires_at: new Date(Date.now() + 3600e3).toISOString() })

test('starter circles: made once per person, in order, Happy to see is the default; deleting them all does not bring them back', async () => {
  const { ctx, jess } = await mk()
  const list = ctx.circles.list(jess.id)
  assert.deepEqual(list.map(c => [c.key, c.name, c.isDefault]), STARTER_CIRCLES.map(s => [s.key, s.name, !!s.isDefault]))
  assert.equal(ctx.circles.defaultCircle(jess.id).key, 'happy')
  for (const c of list) ctx.circles.remove(jess.id, c.id)
  assert.deepEqual(ctx.circles.list(jess.id), [])
  assert.equal(ctx.circles.defaultCircle(jess.id), null)
})

test('policy helpers: effort ladder, kind overrides, validation', () => {
  assert.equal(verdictOf({ nudgeUpTo: 'cheap' }, 'nearby', 'very-cheap'), 'nudge')
  assert.equal(verdictOf({ nudgeUpTo: 'cheap' }, 'standingSlot', 'some'), 'feed-only')
  assert.equal(verdictOf({ nudgeUpTo: 'none' }, 'nearby', 'very-cheap'), 'feed-only')
  assert.equal(verdictOf({ nudgeUpTo: 'some', kinds: { nearby: 'never' } }, 'nearby', 'very-cheap'), 'never')
  assert.equal(verdictOf({}, 'nearby', 'very-cheap'), null, 'an empty policy says nothing')
  assert.equal(effortOf('porchlight'), 'very-cheap')
  assert.equal(effortOf('someFutureTrigger'), 'some', 'a new trigger needs no new setting')
  assert.deepEqual(normPolicy({ nudgeUpTo: 'cheap', kinds: { nearby: 'never' }, travel: 2, junk: 1 }).policy, { nudgeUpTo: 'cheap', kinds: { nearby: 'never' }, travel: 2 })
  assert.deepEqual(normPolicy({ kinds: { nearby: null }, nudgeUpTo: null }, { nudgeUpTo: 'some', kinds: { nearby: 'never' } }).policy, {})
  assert.ok(normPolicy({ nudgeUpTo: 'always' }).error)
  assert.ok(normPolicy({ travel: 4 }).error)
  assert.ok(normPolicy({ kinds: { 'x; drop': 'nudge' } }).error)
  assert.ok(normPolicy('nudge').error)
})

test('resolve: effort vs circle, most eager circle wins, per-person override beats circles, no circle is feed-only', async () => {
  const { ctx, jess, eileen, bob } = await mk()
  const r = (kind, effort) => ctx.circles.resolve(jess.id, eileen.id, { kind, effort })
  assert.equal(ctx.circles.resolve(jess.id, eileen.id, { kind: 'nearby' }).source, 'no relationship')
  assert.equal(ctx.circles.resolve(jess.id, eileen.id, { kind: 'nearby' }).verdict, 'never')
  ctx.people.setRel(jess.id, eileen.id, {})
  assert.deepEqual(r('nearby').circles, ['Happy to see'], 'a new edge lands in the default circle')
  assert.equal(r('nearby').verdict, 'nudge')            // very-cheap ≤ cheap
  assert.equal(r('standingSlot').verdict, 'feed-only')  // some > cheap
  assert.equal(r('standingSlot', 'cheap').verdict, 'nudge', 'a trigger may set the effort itself')
  ctx.people.setRel(jess.id, eileen.id, { circles: ['maybe'] })
  assert.equal(r('inTown').verdict, 'feed-only')
  // in two circles: the most eager wins
  ctx.circles.add(jess.id, eileen.id, 'seek')
  assert.equal(r('standingSlot').verdict, 'nudge')
  assert.deepEqual(r('standingSlot').circles, ['Seek out', 'If it comes up'])
  // a circle's kind override: never in one, but Seek out still nudges → nudge
  ctx.circles.update(jess.id, ctx.circles.byKey(jess.id, 'maybe').id, { policy: { kinds: { nearby: 'never' } } })
  assert.equal(r('nearby').verdict, 'nudge')
  ctx.circles.drop(jess.id, eileen.id, 'seek')
  assert.equal(r('nearby').verdict, 'never')
  // per-person override beats circles
  ctx.people.setRel(jess.id, eileen.id, { policy: { kinds: { nearby: 'nudge' } } })
  assert.equal(r('nearby').verdict, 'nudge'); assert.equal(r('nearby').source, 'person')
  ctx.people.setRel(jess.id, eileen.id, { policy: { nudgeUpTo: 'none' } })
  assert.equal(r('inTown').verdict, 'feed-only', 'per-person level beats the circle level')
  assert.equal(r('nearby').verdict, 'nudge', 'per-person kind still wins over per-person level')
  // in no circle
  ctx.people.setRel(jess.id, bob.id, { circles: [] })
  assert.equal(ctx.circles.resolve(jess.id, bob.id, { kind: 'porchlight' }).verdict, 'feed-only')
  assert.equal(ctx.circles.resolve(jess.id, bob.id, { kind: 'porchlight' }).source, 'no circle')
  // friendsFor drops never, keeps feed-only, most eager first
  ctx.people.setRel(jess.id, bob.id, { circles: ['seek'] })
  ctx.people.setRel(jess.id, eileen.id, { policy: { kinds: { coAttendance: 'never', eventInterest: 'feed-only' } } })
  assert.deepEqual(ctx.circles.friendsFor(jess.id, 'coAttendance').map(f => f.id), [bob.id])
  assert.deepEqual(ctx.circles.friendsFor(jess.id, 'eventInterest').map(f => f.id), [bob.id, eileen.id])
})

test('travel: per-person beats circles; across circles the highest wins; rel().travel is the resolved value', async () => {
  const { ctx, jess, eileen } = await mk()
  ctx.people.setRel(jess.id, eileen.id, { circles: ['maybe'] })
  assert.equal(ctx.people.rel(jess.id, eileen.id).travel, 0)
  ctx.circles.add(jess.id, eileen.id, 'seek')
  assert.equal(ctx.people.rel(jess.id, eileen.id).travel, 2)
  ctx.people.setRel(jess.id, eileen.id, { travel: 3 })
  assert.equal(ctx.people.rel(jess.id, eileen.id).travel, 3)
  assert.equal(ctx.people.friendsOf(jess.id)[0].travel, 3)
  ctx.people.setRel(jess.id, eileen.id, { travel: null })
  assert.equal(ctx.people.rel(jess.id, eileen.id).travel, 2, 'null: back to the circles')
  assert.throws(() => ctx.people.setRel(jess.id, eileen.id, { travel: 5 }), /travel is 0..3/)
})

test('circle editor: create, rename, set default, delete (members fall out, default moves)', async () => {
  const { ctx, jess, eileen } = await mk()
  assert.ok(ctx.circles.create(jess.id, { name: '   ' }).error)
  const { circle: sf } = ctx.circles.create(jess.id, { name: '  SF   events ', policy: { nudgeUpTo: 'none', kinds: { coAttendance: 'nudge' } } })
  assert.equal(sf.name, 'SF events'); assert.equal(sf.key, null); assert.equal(sf.position, 3)
  ctx.people.setRel(jess.id, eileen.id, { circles: [sf.id] })
  assert.equal(ctx.circles.resolve(jess.id, eileen.id, { kind: 'coAttendance' }).verdict, 'nudge')
  assert.equal(ctx.circles.resolve(jess.id, eileen.id, { kind: 'nearby' }).verdict, 'feed-only')
  const happy = ctx.circles.byKey(jess.id, 'happy')
  assert.equal(ctx.circles.update(jess.id, happy.id, { name: 'Glad to' }).circle.key, 'happy', 'the key survives a rename')
  assert.equal(ctx.circles.find(jess.id, 'glad to').id, happy.id, 'find by name, any case')
  ctx.circles.update(jess.id, sf.id, { isDefault: true })
  assert.equal(ctx.circles.defaultCircle(jess.id).id, sf.id)
  assert.ok(ctx.circles.update(jess.id, sf.id, { policy: { nudgeUpTo: 'maybe' } }).error)
  assert.equal(ctx.circles.remove(jess.id, sf.id), true)
  assert.deepEqual(ctx.circles.of(jess.id, eileen.id), [])
  assert.equal(ctx.circles.defaultCircle(jess.id).key, 'seek', 'the default moves to the first circle left')
  const { eileen: _, ...other } = await mk()
  assert.equal(ctx.circles.get(other.jess.id, happy.id), null, 'circles are owner-scoped')
})

test('migration: want_more 1 → Seek out, 0 → Happy to see; travel other than 1 becomes per-person; runs once', async () => {
  const { ctx, jess, eileen, bob } = await mk()
  const t = new Date().toISOString()
  ctx.db.insert('relationships', { from_id: jess.id, to_id: eileen.id, tier: 'friend', want_more: 1, travel: 3, note: '', grants: {}, via: {}, vouch: 0, created_at: t })
  ctx.db.insert('relationships', { from_id: jess.id, to_id: bob.id, tier: 'friend', want_more: 0, travel: 1, note: '', grants: {}, via: {}, vouch: 0, created_at: t })
  ctx.db.insert('relationships', { from_id: eileen.id, to_id: jess.id, tier: 'friend', want_more: 0, travel: 0, note: '', grants: {}, via: {}, vouch: 0, created_at: t })
  ctx.db.kvSet('migrated:circles', null)
  assert.equal(ctx.circles.migrate(), 3)
  assert.deepEqual(ctx.circles.of(jess.id, eileen.id).map(c => c.key), ['seek'])
  assert.deepEqual(ctx.circles.of(jess.id, bob.id).map(c => c.key), ['happy'])
  assert.equal(ctx.people.rel(jess.id, eileen.id).travel, 3)
  assert.equal(ctx.people.rel(jess.id, bob.id).travel, 1)
  assert.deepEqual(ctx.people.rel(jess.id, bob.id).policy, {})
  assert.equal(ctx.people.rel(eileen.id, jess.id).travel, 0)
  assert.equal(ctx.circles.migrate(), 0, 'once')
})

test('invites: the inviter picks a circle; an open invite from before circles with want_more set lands in Seek out; a remote owner gets no circles', async () => {
  const { ctx, jess } = await mk()
  const a = ctx.people.create({ displayName: 'A' }), b = ctx.people.create({ displayName: 'B' }), c = ctx.people.create({ displayName: 'C' })
  ctx.people.acceptInvite(ctx.people.invite(jess.id, { circle: 'maybe' }).code, a.id)
  assert.deepEqual(ctx.circles.of(jess.id, a.id).map(x => x.key), ['maybe'])
  assert.deepEqual(ctx.circles.of(a.id, jess.id).map(x => x.key), ['happy'], 'the joiner: their own default')
  const { code } = ctx.people.invite(jess.id, {})
  ctx.db.run('update invites set want_more = 1 where code = ?', code)   // as an invite made before circles
  ctx.people.acceptInvite(code, b.id)
  assert.deepEqual(ctx.circles.of(jess.id, b.id).map(x => x.key), ['seek'])
  ctx.people.acceptInvite(ctx.people.invite(jess.id, {}).code, c.id)
  assert.deepEqual(ctx.circles.of(jess.id, c.id).map(x => x.key), ['happy'])
  const far = ctx.people.create({ id: 'far', displayName: 'Far', remote: true, nodeUrl: 'http://far.test', pubkey: 'K' })
  ctx.people.setRel(far.id, jess.id, {})
  assert.equal(ctx.db.get('select count(*) n from circles where owner_id = ?', far.id).n, 0)
})

test('opportunities carry an effort: the trigger\'s, else the kind default', async () => {
  const { ctx, jess, eileen } = await mk()
  ctx.people.setRel(jess.id, eileen.id, {}); ctx.people.setRel(eileen.id, jess.id, {})
  const a = await ctx.opportunities.add('test', { kind: 'nearby', participants: [jess.id, eileen.id], primary: jess.id, summary: 'a' })
  const b = await ctx.opportunities.add('test', { kind: 'nearby', participants: [jess.id, eileen.id], primary: jess.id, summary: 'b', effort: 'some' })
  const c = await ctx.opportunities.add('test', { kind: 'brandNew', participants: [jess.id, eileen.id], primary: jess.id, summary: 'c', effort: 'whatever' })
  assert.equal(a.effort, 'very-cheap'); assert.equal(b.effort, 'some'); assert.equal(c.effort, 'some')
})

test('judge: feed-only is logged with no LLM call and stays reviewable; never is a gate; nudge reaches the model with my circles only', async () => {
  const { ctx, jess, eileen } = await mk()
  ctx.people.setRel(jess.id, eileen.id, { circles: ['maybe'] })
  ctx.people.setRel(eileen.id, jess.id, { circles: ['seek'] })
  const calls = []
  ctx.llm.enabled = true
  ctx.llm.json = async (req, meta) => { calls.push({ req, meta }); return { verdict: 'suppress', reasoning: 'model said no' } }
  // inTown is cheap; Jess has Eileen in If it comes up (very-cheap only) → feed-only, no model call
  const o1 = oppRow(ctx, 'inTown', [eileen.id, jess.id], jess.id)
  ctx.db.insert('opportunities', { ...o1, status: 'pending', created_at: new Date().toISOString() })
  await ctx.judge.consider(o1)
  assert.equal(calls.length, 0)
  const d1 = ctx.db.get('select * from decisions where opportunity_id = ?', o1.id)
  assert.equal(d1.verdict, 'suppress')
  assert.equal(d1.reasoning, 'feed-only: inTown (cheap); Eileen is in If it comes up')
  assert.ok(ctx.judge.reviewable(jess.id).some(d => d.id === d1.id), 'feed-only shows in review, so "should have told me" works')
  // nearby is very-cheap → the model decides, and it sees Jess's circles for Eileen, never Eileen's for Jess
  const o2 = oppRow(ctx, 'nearby', [jess.id, eileen.id], jess.id)
  ctx.db.insert('opportunities', { ...o2, status: 'pending', created_at: new Date().toISOString() })
  await ctx.judge.consider(o2)
  assert.equal(calls.length, 1)
  const prompt = calls[0].req.messages[0].content
  const sent = JSON.parse(prompt)
  assert.deepEqual(sent.otherParticipants[0].myCircles, ['If it comes up'])
  assert.deepEqual(sent.circlePolicy, { verdict: 'nudge', kind: 'nearby', effort: 'very-cheap', circles: { Eileen: ['If it comes up'] }, why: 'nearby (very-cheap); Eileen is in If it comes up' })
  assert.ok(!prompt.includes('Seek out'), 'Eileen\'s circle for Jess never reaches Jess\'s prompt')
  assert.ok(!/wantMore/.test(prompt))
  assert.match(calls[0].req.system, /never mention a circle name in the nudge text/)
  // never → gate, no model call, kept out of review
  ctx.people.setRel(jess.id, eileen.id, { policy: { kinds: { nearby: 'never' } } })
  const o3 = oppRow(ctx, 'nearby', [jess.id, eileen.id], jess.id)
  ctx.db.insert('opportunities', { ...o3, status: 'pending', created_at: new Date().toISOString() })
  await ctx.judge.consider(o3)
  assert.equal(calls.length, 1)
  const d3 = ctx.db.get('select * from decisions where opportunity_id = ?', o3.id)
  assert.equal(d3.reasoning, 'gate: never: nearby (very-cheap); your setting for Eileen')
  assert.ok(!ctx.judge.reviewable(jess.id).some(d => d.id === d3.id))
})

test('porchlight drive-by reads travel from circles: Seek out (2) fires in a car, Happy to see (1) does not', async () => {
  const { ctx, jess, eileen } = await mk()
  const trigger = ctx.plugins.triggers.porchlightProximity
  ctx.people.setRel(jess.id, eileen.id, { circles: ['happy'] }); ctx.people.setRel(eileen.id, jess.id, {})
  ctx.people.addPlace(eileen.id, { name: 'home', lat: 37.7745, lng: -122.4365 })
  await ctx.observations.ingest(eileen.id, 'manual', [{ kind: 'location', data: { lat: 37.7745, lng: -122.4365 } }])
  const fix = { kind: 'location', at: new Date().toISOString(), data: { lat: 37.7752, lng: -122.4370, speed: 12 } }
  const [row] = await ctx.observations.ingest(jess.id, 'manual', [{ ...fix, data: { ...fix.data } }])
  assert.deepEqual(trigger.run(ctx, { observation: row, person: ctx.people.get(jess.id) }), [])
  ctx.people.setRel(jess.id, eileen.id, { circles: ['seek'] })
  const out = trigger.run(ctx, { observation: row, person: ctx.people.get(jess.id) })
  assert.equal(out.length, 1)
  assert.equal(out[0].evidence[0].arrivedBy, 'car')
})

// ---- the web API ----
let wctx, server, base, me, pal, token
const j = async (path, { method = 'GET', body } = {}) => {
  const r = await fetch(`${base}${path}`, { method, headers: { 'x-manage-token': token, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, body: await r.json() }
}
before(async () => {
  wctx = await buildContext(env, { dbPath: ':memory:' })
  const app = express(); app.use(express.json()); await mountWeb(app, wctx)
  await new Promise(r => { server = app.listen(0, r) })
  base = `http://127.0.0.1:${server.address().port}`
  me = wctx.people.create({ displayName: 'Jess' }); pal = wctx.people.create({ displayName: 'Eileen' })
  wctx.people.update(me.id, { onboarding: { step: 'done' } })
  wctx.people.setRel(me.id, pal.id, {})
  token = new URL(manageUrl(wctx, me.id)).searchParams.get('token')
})
after(() => server.close())

test('/api/manage/circles: list, create, rename and set policy, delete; only my own', async () => {
  let r = await j('/api/manage/circles')
  assert.equal(r.status, 200)
  assert.deepEqual(r.body.circles.map(c => [c.name, c.members]), [['Seek out', 0], ['Happy to see', 1], ['If it comes up', 0]])
  assert.deepEqual(r.body.schema.levels, ['none', 'very-cheap', 'cheap', 'some'])
  assert.equal((await j('/api/manage/circles', { method: 'POST', body: { name: '' } })).status, 400)
  r = await j('/api/manage/circles', { method: 'POST', body: { name: 'neighbours', policy: { nudgeUpTo: 'very-cheap', kinds: { dropin: 'nudge' } } } })
  assert.equal(r.status, 200)
  const id = r.body.circle.id
  assert.deepEqual(r.body.circle.policy, { nudgeUpTo: 'very-cheap', kinds: { porchlight: 'nudge' } })   // an old client's 'dropin' is the renamed kind
  r = await j(`/api/manage/circles/${id}`, { method: 'PATCH', body: { name: 'Neighbours', policy: { kinds: { dropin: null, nearby: 'never' } } } })
  assert.deepEqual(r.body.circle.policy, { nudgeUpTo: 'very-cheap', kinds: { nearby: 'never' } })
  assert.equal(r.body.circle.name, 'Neighbours')
  assert.equal((await j(`/api/manage/circles/${id}`, { method: 'PATCH', body: { owner_id: pal.id } })).status, 400)
  assert.equal((await j(`/api/manage/circles/${id}`, { method: 'PATCH', body: { policy: { nudgeUpTo: 'lots' } } })).status, 400)
  const theirs = wctx.circles.list(pal.id)[0].id
  assert.equal((await j(`/api/manage/circles/${theirs}`, { method: 'PATCH', body: { name: 'mine now' } })).status, 404)
  assert.equal((await j(`/api/manage/circles/${theirs}`, { method: 'DELETE' })).status, 404)
  r = await j(`/api/manage/circles/${id}`, { method: 'DELETE' })
  assert.equal(r.status, 200)
  assert.ok(!r.body.circles.some(c => c.id === id))
})
