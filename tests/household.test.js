// Households (core/households.js): one porchlight for a home, either member flips it, friends see one light with who
// set it. Plus "starting in N minutes" for porchlight and call me, and call me nudges by circle policy (triggers/callMe).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildContext } from '../core/context.js'
import { handleAppPayload } from '../channels/fcm/index.js'
import { porchlight, callMe } from '../queries/dropin/porchlight.js'
import { appState } from '../web/appState.js'
import { householdNames } from '../sources/opjack/index.js'

const HOME = { lat: 37.7745, lng: -122.4365 }
const NEAR = { lat: 37.7738, lng: -122.4372, placeName: 'Grocery Outlet' }
const tick = () => new Promise(r => setTimeout(r, 60))

const setup = async (env = {}) => {
  const ctx = await buildContext({ ...process.env, ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '', FIREBASE_SERVICE_ACCOUNT_JSON: '', ...env }, { dbPath: ':memory:' })
  const mk = name => { const p = ctx.people.create({ displayName: name }); ctx.people.update(p.id, { onboarding: { step: 'done' }, policy: { quietHours: { start: 99, end: 99 }, dropinDefault: 'closed' } }); return ctx.people.get(p.id) }
  const [malcolm, jess, bob, carl] = ['Malcolm', 'Jess', 'Bob', 'Carl'].map(mk)
  const connect = (a, b, ab = 'seek', ba = 'seek') => { ctx.people.setRel(a.id, b.id, { tier: 'friend', circles: [ab] }); ctx.people.setRel(b.id, a.id, { tier: 'friend', circles: [ba] }) }
  const post = async (p, body) => ctx.observations.ingest(p.id, 'opportuneApp', await handleAppPayload(ctx, p, body))
  return { ctx, malcolm, jess, bob, carl, connect, post }
}
const link = async (ctx, a, b) => {
  const r = await ctx.households.propose(a.id, b.id)
  assert.ok(r.requested, JSON.stringify(r))
  const n = ctx.db.get(`select * from nudges where person_id = ? and actions like '%household:yes%'`, b.id)
  assert.ok(n, 'the asked person gets a nudge')
  await ctx.nudges.respond(n.id, `household:yes:${r.requested.id}`)
}
const wipe = ctx => { ctx.db.run('delete from nudges where decision_id is not null'); ctx.db.run('delete from decisions'); ctx.db.run('delete from opportunities') }
const opps = (ctx, kind) => ctx.db.all('select * from opportunities where kind = ?', kind).map(r => ({ ...r, participants: JSON.parse(r.participants), caps: JSON.parse(r.caps || 'null') }))

test('linking needs a yes from the other person; leaving dissolves a household of two', async () => {
  const { ctx, malcolm, jess, bob, connect } = await setup()
  assert.equal((await ctx.households.propose(malcolm.id, jess.id)).error, 'only someone you are connected with')
  connect(malcolm, jess)
  const r = await ctx.households.propose(malcolm.id, jess.id)
  assert.deepEqual(ctx.households.pendingFrom(malcolm.id), { id: r.requested.id, to: { id: jess.id, name: 'Jess' } })
  assert.equal(ctx.households.respond(r.requested.id, bob.id, true).error, 'that request has ended', 'only the asked person answers')
  assert.equal(ctx.households.of(malcolm.id), null)
  const n = ctx.db.get(`select * from nudges where person_id = ? and actions like '%household:yes%'`, jess.id)
  await ctx.nudges.respond(n.id, `household:yes:${r.requested.id}`)
  const h = ctx.households.of(jess.id)
  assert.deepEqual(h.members.map(m => m.name), ['Malcolm', 'Jess'])
  assert.equal(h.label, 'Malcolm & Jess')
  assert.deepEqual(ctx.households.memberIds(jess.id), [jess.id, malcolm.id])
  assert.equal(ctx.households.pendingFrom(malcolm.id), null)
  assert.ok(ctx.db.get(`select 1 from nudges where person_id = ? and text like '%said yes%'`, malcolm.id), 'the asker hears the yes')
  assert.equal(ctx.households.rename(malcolm.id, '  The Ocean house ').household.label, 'The Ocean house')
  assert.ok(ctx.households.leave(jess.id))
  assert.equal(ctx.households.of(malcolm.id), null, 'one member left: no household')
})

test('one porchlight: either member turns it on or off, and it says who and when', async () => {
  const { ctx, malcolm, jess, connect, post } = await setup()
  connect(malcolm, jess)
  await link(ctx, malcolm, jess)
  ctx.people.setProfile(malcolm.id, { dropinNote: 'ring twice' })
  assert.equal(porchlight(ctx, jess).state, 'closed')
  await post(jess, { status: { porchlight: 'open', hours: 2 } })
  let l = porchlight(ctx, malcolm)
  assert.equal(l.state, 'open')
  assert.deepEqual(l.by, { id: jess.id, name: 'Jess' })
  assert.ok(l.since)
  assert.equal(l.note, 'ring twice', 'a member\'s standing note shows when the setter has none')
  await post(malcolm, { status: { porchlight: 'closed' } })
  l = porchlight(ctx, jess)
  assert.equal(l.state, 'closed')
  assert.equal(l.by.name, 'Malcolm')
  // a member's open window opens the household's light; the most open default wins
  ctx.db.run(`delete from observations where kind = 'status'`)
  ctx.people.update(jess.id, { policy: { ...ctx.people.policy(jess.id), dropinDefault: 'ask' } })
  assert.equal(porchlight(ctx, malcolm).state, 'ask')
  assert.equal(porchlight(ctx, malcolm).source, 'default')
})

test('friends of either member see one light with the names; members see each other in their household block', async () => {
  const { ctx, malcolm, jess, bob, carl, connect, post } = await setup()
  connect(malcolm, jess); connect(malcolm, bob); connect(jess, bob); connect(jess, carl)
  await link(ctx, malcolm, jess)
  await post(jess, { status: { porchlight: 'open', hours: 2 } })
  await post(malcolm, { callme: { on: true, minutes: 30 } })
  const b = appState(ctx, bob)
  assert.equal(b.friends.length, 1, 'one row for the household')
  const row = b.friends[0]
  assert.equal(row.name, 'Malcolm & Jess')
  assert.deepEqual(row.household.names, ['Malcolm', 'Jess'])
  assert.equal(row.porchlight.state, 'open')
  assert.equal(row.porchlight.by.name, 'Jess')
  assert.equal(row.members.length, 2)
  assert.equal(row.callme.on, true)
  assert.equal(row.callme.who, 'Malcolm')
  const c = appState(ctx, carl)
  assert.equal(c.friends.length, 1)
  assert.equal(c.friends[0].name, 'Malcolm & Jess', 'the names of members I don\'t know too')
  assert.deepEqual(c.friends[0].members.map(m => m.name), ['Jess'], 'but only the members who share with me, with their call me')
  assert.equal(c.friends[0].callme.on, false, 'Malcolm\'s call me is not for Carl')
  const m = appState(ctx, malcolm)
  assert.equal(m.me.porchlight.by.name, 'Jess')
  assert.deepEqual(m.me.household.members.map(x => x.name), ['Jess'])
  assert.ok(!m.friends.some(f => f.id === jess.id), 'my household is not in my friends list')
})

test('a friend of both gets one porchlight opportunity; a friend of one member gets one too; someone home is enough', async () => {
  const { ctx, malcolm, jess, bob, carl, connect, post } = await setup()
  connect(malcolm, jess); connect(malcolm, bob); connect(jess, bob); connect(jess, carl)
  await link(ctx, malcolm, jess)
  ctx.people.addPlace(malcolm.id, { name: 'home', ...HOME })
  ctx.people.addPlace(jess.id, { name: 'home', ...HOME })
  await ctx.observations.ingest(malcolm.id, 'manual', [{ kind: 'location', data: { ...HOME, placeName: 'home' } }])   // Malcolm home, Jess out
  await post(jess, { status: { porchlight: 'open', hours: 2 } })
  await ctx.observations.ingest(bob.id, 'manual', [{ kind: 'location', data: NEAR }])
  await ctx.observations.ingest(carl.id, 'manual', [{ kind: 'location', data: NEAR }])
  await tick()
  const all = opps(ctx, 'porchlight')
  const forBob = all.filter(o => o.primary_id === bob.id), forCarl = all.filter(o => o.primary_id === carl.id)
  assert.equal(forBob.length, 1, 'one, not two')
  assert.deepEqual(forBob[0].participants.sort(), [bob.id, malcolm.id, jess.id].sort())
  assert.match(forBob[0].summary, /Malcolm & Jess's place/)
  assert.match(forBob[0].summary, /Malcolm is home/)
  assert.match(forBob[0].summary, /Jess set it/)
  assert.equal(forCarl.length, 1)
  assert.deepEqual(forCarl[0].participants.sort(), [carl.id, jess.id].sort(), 'Carl knows only Jess')
  // Bob moves again: the same household in the same bucket is not a second opportunity
  await ctx.observations.ingest(bob.id, 'manual', [{ kind: 'location', data: { ...NEAR, lat: NEAR.lat + 0.0001 } }])
  await tick()
  assert.equal(opps(ctx, 'porchlight').filter(o => o.primary_id === bob.id).length, 1)
})

test('each member\'s own circles decide for their own friends: the host side caps, the most eager member wins', async () => {
  const { ctx, malcolm, jess, bob, carl, connect, post } = await setup()
  connect(malcolm, jess); connect(malcolm, bob); connect(jess, bob); connect(jess, carl)
  await link(ctx, malcolm, jess)
  ctx.people.addPlace(jess.id, { name: 'home', ...HOME })
  await ctx.observations.ingest(jess.id, 'manual', [{ kind: 'location', data: { ...HOME, placeName: 'home' } }])
  // Jess: Carl's porchlight is feed-only. Bob: Malcolm says feed-only but Jess says nudge, so the most eager (nudge) wins.
  ctx.people.setRel(jess.id, carl.id, { policy: { kinds: { porchlight: 'feed-only' } } })
  ctx.people.setRel(malcolm.id, bob.id, { policy: { kinds: { porchlight: 'feed-only' } } })
  await ctx.observations.ingest(bob.id, 'manual', [{ kind: 'location', data: NEAR }])
  await ctx.observations.ingest(carl.id, 'manual', [{ kind: 'location', data: NEAR }])
  await post(malcolm, { status: { porchlight: 'open', hours: 2 } })
  await tick()
  const all = opps(ctx, 'porchlight')
  const bobO = all.find(o => o.primary_id === bob.id), carlO = all.find(o => o.primary_id === carl.id)
  assert.equal(bobO.caps[bob.id], 'nudge')
  assert.equal(carlO.caps[carl.id], 'feed-only')
  const d = ctx.db.get('select * from decisions where opportunity_id = ? and person_id = ?', carlO.id, carl.id)
  assert.equal(d.verdict, 'suppress')
  assert.match(d.reasoning, /feed-only/)
  assert.doesNotMatch(d.reasoning, /Jess|circle|setting/i, 'Carl never learns where Jess put him')
  assert.ok(ctx.db.get('select 1 from nudges where person_id = ? and decision_id is not null', bob.id), 'Bob is nudged')
  // a host's 'never' means no opportunity at all
  wipe(ctx); ctx.db.run('delete from observations where kind = ?', 'status')
  ctx.people.setRel(jess.id, carl.id, { policy: { kinds: { porchlight: 'never' } } })
  await post(jess, { status: { porchlight: 'open', hours: 2 } })
  await tick()
  assert.equal(opps(ctx, 'porchlight').filter(o => o.primary_id === carl.id).length, 0)
})

test('porchlight "starting in N minutes, for M minutes": not on yet, says when, fires its triggers when it starts', async () => {
  const { ctx, malcolm, bob, connect, post } = await setup()
  connect(malcolm, bob)
  ctx.people.addPlace(malcolm.id, { name: 'home', ...HOME })
  await ctx.observations.ingest(malcolm.id, 'manual', [{ kind: 'location', data: { ...HOME, placeName: 'home' } }])
  await ctx.observations.ingest(bob.id, 'manual', [{ kind: 'location', data: NEAR }])
  await post(malcolm, { status: { porchlight: 'open', startIn: 30, minutes: 90 } })
  await tick()
  let l = porchlight(ctx, malcolm)
  assert.equal(l.state, 'closed')
  assert.equal(l.next.state, 'open')
  const len = (new Date(l.next.until) - new Date(l.next.at)) / 60000
  assert.ok(Math.abs(len - 90) < 1, String(len))
  assert.ok(Math.abs((new Date(l.next.at) - Date.now()) / 60000 - 30) < 1)
  const lit = () => opps(ctx, 'porchlight').filter(o => o.dedupe_key.endsWith(':open'))
  assert.equal(lit().length, 0, 'nothing fires for the light before it starts')
  // time passes: the start is now
  ctx.db.run(`update observations set at = ?, created_at = ? where kind = 'status'`, new Date(Date.now() - 1000).toISOString(), new Date(Date.now() - 31 * 60e3).toISOString())
  l = porchlight(ctx, malcolm)
  assert.equal(l.state, 'open')
  assert.equal(l.next, undefined)
  assert.equal(await ctx.observations.releaseStarted(), 1)
  assert.equal(await ctx.observations.releaseStarted(), 0, 'once')
  await tick()
  assert.equal(lit().length, 1)
  assert.match(lit()[0].summary, /porchlight is open/)
})

test('a new status replaces a scheduled one, by either member', async () => {
  const { ctx, malcolm, jess, connect, post } = await setup()
  connect(malcolm, jess)
  await link(ctx, malcolm, jess)
  await post(jess, { status: { porchlight: 'open', startIn: 60 } })
  assert.equal(porchlight(ctx, malcolm).next.state, 'open')
  await post(malcolm, { status: { porchlight: 'closed' } })
  assert.equal(porchlight(ctx, jess).next, undefined)
})

test('call me "starting in N minutes": off with a next until it starts', async () => {
  const { ctx, malcolm, post } = await setup()
  await post(malcolm, { callme: { on: true, startIn: 15, minutes: 20, note: 'on the drive' } })
  const c = callMe(ctx, malcolm)
  assert.equal(c.on, false)
  assert.equal(c.next.minutes, 20)
  assert.equal(c.next.note, 'on the drive')
  await post(malcolm, { callme: { on: false } })
  assert.deepEqual(callMe(ctx, malcolm), { on: false }, 'off drops the scheduled one')
})

test('call me nudges follow circle policy: Seek out is nudged, Happy to see sees it in the feed, household is left out', async () => {
  const { ctx, malcolm, jess, bob, carl, connect, post } = await setup()
  connect(malcolm, jess); connect(malcolm, bob, 'seek', 'seek'); connect(malcolm, carl, 'happy', 'seek')
  await link(ctx, malcolm, jess)
  await post(malcolm, { callme: { on: true, minutes: 30, note: 'walking' } })
  await tick()
  const all = opps(ctx, 'callMe')
  assert.deepEqual(all.map(o => o.primary_id).sort(), [bob.id, carl.id].sort(), 'not Jess')
  const bobO = all.find(o => o.primary_id === bob.id), carlO = all.find(o => o.primary_id === carl.id)
  assert.equal(bobO.effort, 'very-cheap')
  assert.match(bobO.summary, /Malcolm turned on "call me" for 30 min: "walking"/)
  assert.ok(ctx.db.get('select 1 from nudges where person_id = ? and decision_id is not null', bob.id), 'Seek out: nudged')
  assert.equal(carlO.caps[carl.id], 'feed-only', 'Malcolm has Carl in Happy to see')
  assert.equal(ctx.db.get('select verdict from decisions where opportunity_id = ?', carlO.id).verdict, 'suppress')
  assert.equal(ctx.db.get('select count(*) n from nudges where person_id = ? and decision_id is not null', carl.id).n, 0)
  // the friend's own side counts too: Bob puts Malcolm in Happy to see → feed-only for Bob
  wipe(ctx)
  ctx.people.setRel(bob.id, malcolm.id, { circles: ['happy'] })
  await post(malcolm, { callme: { on: true, minutes: 45 } })
  await tick()
  const again = opps(ctx, 'callMe').find(o => o.primary_id === bob.id)
  assert.equal(ctx.db.get('select verdict from decisions where opportunity_id = ?', again.id).verdict, 'suppress')
})

test('migrateKinds: dropin → porchlight in overrides and stored opportunities; starter circles get call me feed-only', async () => {
  const { ctx, malcolm, bob, connect } = await setup()
  connect(malcolm, bob)
  const happy = ctx.circles.byKey(malcolm.id, 'happy')
  ctx.db.run('update circles set policy = ? where id = ?', JSON.stringify({ nudgeUpTo: 'cheap', kinds: { dropin: 'never' } }), happy.id)
  ctx.db.run('update relationships set policy = ? where from_id = ? and to_id = ?', JSON.stringify({ kinds: { dropin: 'nudge' } }), malcolm.id, bob.id)
  await ctx.opportunities.add('porchlightProximity', { kind: 'dropin', participants: [malcolm.id, bob.id], summary: 'old', dedupeKey: `dropin:${malcolm.id}:${bob.id}:1`, expiresAt: new Date(Date.now() - 1000).toISOString() })
  ctx.db.kvSet('migrated:kinds:porchlight', null)
  assert.ok(ctx.circles.migrateKinds() >= 3)
  assert.deepEqual(ctx.circles.get(malcolm.id, happy.id).policy.kinds, { porchlight: 'never', callMe: 'feed-only' })
  assert.deepEqual(ctx.people.rel(malcolm.id, bob.id).policy.kinds, { porchlight: 'nudge' })
  const o = ctx.db.get('select kind, dedupe_key from opportunities')
  assert.equal(o.kind, 'porchlight')
  assert.equal(o.dedupe_key, `porchlight:${malcolm.id}:${bob.id}:1`)
  assert.equal(ctx.circles.migrateKinds(), 0, 'once')
})

test('opjack counts the opportune household as household', async () => {
  const { ctx, malcolm, jess, connect } = await setup()
  assert.deepEqual(householdNames(ctx, malcolm), [])
  connect(malcolm, jess)
  await link(ctx, malcolm, jess)
  assert.deepEqual(householdNames(ctx, malcolm), ['Jess'])
})
