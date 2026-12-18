import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildContext } from '../core/context.js'
import { openDb } from '../core/db.js'

async function setup() {
  const ctx = await buildContext({ ...process.env, ANTHROPIC_API_KEY: '' }, { dbPath: ':memory:' })
  const mk = name => {
    const p = ctx.people.create({ displayName: name })
    ctx.people.update(p.id, { onboarding: { step: 'done' }, policy: { ...ctx.people.policy(p.id), quietHours: null } })
    return ctx.people.get(p.id)
  }
  return { ctx, mk }
}
const tick = () => new Promise(r => setTimeout(r, 30))
const contact = (name, ids, extra = {}) => ({ name, ids, ...extra })

test('v1 identities (channel, external_id) migrate to v2; a typed-in phone is not verified; Maps kv ids become owned identities', () => {
  const dir = mkdtempSync(join(tmpdir(), 'opportune-ids-'))
  const path = join(dir, 'old.db')
  try {
    const old = new DatabaseSync(path)
    old.exec(`create table people (id text primary key, node_url text not null, remote integer not null default 0, display_name text, pubkey text, privkey text,
      tz text default 'America/Los_Angeles', home_place_id text, policy json not null default '{}', onboarding json not null default '{}', created_at text not null);
      create table identities (person_id text not null references people(id), channel text not null, external_id text not null, meta json default '{}', primary key (channel, external_id));
      create table kv (k text primary key, v json);
      insert into people (id, node_url, display_name, created_at) values ('mal', 'x', 'Malcolm', 'now'), ('sam', 'x', 'Sam', 'now');
      insert into identities values ('mal', 'telegram', '42', '{"username":"m"}'), ('mal', 'email', 'mal@example.com', '{}'),
        ('mal', 'phone', '+14155550100', '{"from":"callme"}'), ('sam', 'phone', '+14155550111', '{}');
      insert into kv values ('mapsSharing:mal:g-sam', '"sam"');`)
    old.close()
    const db = openDb(path)
    const rows = db.all('select person_id, kind, value, verified, owner_id from identities order by kind, value')
    assert.deepEqual(rows.map(r => `${r.person_id}:${r.kind}:${r.value}:${r.verified}`), ['mal:email:mal@example.com:1', 'mal:phone:+14155550100:0', 'sam:phone:+14155550111:1', 'mal:telegram:42:1'])
    assert.equal(db.get(`select count(*) c from sqlite_master where name = 'identities_v1'`).c, 0, 'old table dropped')
    db.raw.close()
    // reopening is a no-op
    const again = openDb(path)
    assert.equal(again.get('select count(*) c from identities').c, 4)
    again.raw.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('mapsSharing kv map → owned mapsShareId identities (once, at startup)', async () => {
  const { ctx, mk } = await setup()
  const mal = mk('Malcolm'), sam = mk('Sam')
  ctx.db.kvSet(`mapsSharing:${mal.id}:g-sam`, sam.id)
  ctx.db.run(`delete from kv where k = 'identities:migrated:v2'`)
  ctx.identities.migrate()
  assert.equal(ctx.identities.ownedBy(mal.id, 'mapsShareId', 'g-sam').id, sam.id)
})

test('own identities: bind/identify keep working; an unverified claim does not take over a verified one; identity:bound once', async () => {
  const { ctx, mk } = await setup()
  const a = mk('A'), b = mk('B')
  const bound = []
  ctx.events.on('identity:bound', e => bound.push(e))
  ctx.people.bind(a.id, 'email', 'A@Example.com')
  ctx.people.bind(a.id, 'email', 'a@example.com')
  assert.equal(bound.length, 1)
  assert.equal(bound[0].channel, 'email')
  assert.equal(ctx.people.identify('email', 'A@EXAMPLE.com').id, a.id)
  const row = ctx.people.identities(a.id)[0]
  assert.deepEqual([row.channel, row.external_id, row.kind, row.value, row.verified], ['email', 'a@example.com', 'email', 'a@example.com', true])
  ctx.people.bind(b.id, 'email', 'a@example.com', {}, { verified: false })
  assert.equal(ctx.people.identify('email', 'a@example.com').id, a.id, 'typed-in claim ignored')
  ctx.people.bind(b.id, 'email', 'a@example.com')
  assert.equal(ctx.people.identify('email', 'a@example.com').id, b.id, 'a verified one moves it, as before')
})

test('a source contact with an email becomes a shadow; the friend verifies that email on join → merged, edge kept feed-only → default circle, no grants', async () => {
  const { ctx, mk } = await setup()
  const mal = mk('Malcolm')
  const r = ctx.identities.resolveContact(mal, contact('Eileen Kim', [{ kind: 'email', value: 'Eileen@Example.com' }, { kind: 'googleContactId', value: 'people/c1' }]), { sourceId: 'googleContacts' })
  assert.equal(r.created, true)
  const shadow = r.person
  assert.equal(shadow.onboarding.step, 'shadow')
  assert.deepEqual(ctx.circles.of(mal.id, shadow.id), [], 'a shadow is in no circle')
  assert.equal(ctx.identities.resolveContact(mal, contact('E. Kim', [{ kind: 'googleContactId', value: 'people/c1' }])).person.id, shadow.id, 'found again by id, not name')
  await ctx.observations.ingest(shadow.id, 'mapsSharing', [{ kind: 'location', data: { lat: 1, lng: 2 }, dedupeKey: 'loc@1' }])

  const eileen = mk('Eileen')
  const merges = []
  ctx.events.on('person:merged', e => merges.push(e))
  ctx.people.bind(eileen.id, 'email', 'eileen@example.com')   // verified (a sign-in link)
  assert.equal(merges.length, 1)
  assert.deepEqual({ by: merges[0].by, owners: merges[0].owners }, { by: 'match', owners: [mal.id] })
  assert.equal(ctx.people.get(shadow.id).id, eileen.id, 'the shadow id is an alias now')
  assert.equal(ctx.observations.latest(eileen.id, 'location').data.lat, 1, 'observations moved')
  assert.equal(ctx.identities.ownedBy(mal.id, 'googleContactId', 'people/c1').id, eileen.id, 'owned identities moved')
  const rel = ctx.people.rel(mal.id, eileen.id)
  assert.ok(rel)
  assert.equal(rel.via.shadow.id, shadow.id)
  assert.equal(rel.via.shadow.grantsLocked, true)
  assert.equal(Object.values(rel.effectiveGrants).some(Boolean), false, 'no grants until Malcolm invites her')
  assert.deepEqual(ctx.circles.of(mal.id, eileen.id).map(c => c.key), ['happy'], 'no circles on the shadow → the default circle')
  assert.equal(ctx.people.rel(eileen.id, mal.id), null, 'no edge back: connection starts with an invite')
  assert.equal(ctx.people.connections(mal.id).filter(p => p.id === shadow.id).length, 0)
  const ans = await ctx.query.ask({ from: eileen.id, to: mal.id, kind: 'availability', text: 'free?' })
  assert.equal(ans.answer, 'no')
  await tick()
  const opp = ctx.db.get(`select * from opportunities where kind = 'contactJoined'`)
  assert.ok(opp, 'Malcolm hears that Eileen joined')
  assert.match(opp.summary, /Eileen Kim/)

  // Malcolm then invites her: the edge opens up
  const { code } = ctx.people.invite(mal.id, { inviteeName: 'Eileen' })
  ctx.people.acceptInvite(code, eileen.id)
  const after = ctx.people.rel(mal.id, eileen.id)
  assert.equal(after.via.shadow.grantsLocked, false)
  assert.equal(after.effectiveGrants.askAvailability, true)
  assert.ok(ctx.people.rel(eileen.id, mal.id))
})

test('a merge by match keeps the circles the owner gave the shadow; an existing edge to the member wins and circles join', async () => {
  const { ctx, mk } = await setup()
  const mal = mk('Malcolm'), jo = mk('Jo')
  const s1 = ctx.identities.resolveContact(mal, contact('Sam', [{ kind: 'phone', value: '(415) 555-0100' }])).person
  ctx.circles.set(mal.id, s1.id, ['seek'])
  const s2 = ctx.identities.resolveContact(jo, contact('Sammy', [{ kind: 'email', value: 'sam@example.com' }])).person
  ctx.circles.set(jo.id, s2.id, ['maybe'])
  const sam = mk('Sam R')
  ctx.people.setRel(jo.id, sam.id, { circles: ['happy'] })   // Jo is already connected to the real Sam
  ctx.people.bind(sam.id, 'phone', '+1 415 555 0100')
  ctx.people.bind(sam.id, 'email', 'sam@example.com')
  assert.deepEqual(ctx.circles.of(mal.id, sam.id).map(c => c.key), ['seek'])
  assert.deepEqual(ctx.circles.of(jo.id, sam.id).map(c => c.key).sort(), ['happy', 'maybe'])
  assert.equal(ctx.people.rel(jo.id, sam.id).via.shadow.id, s2.id)
  assert.equal(ctx.people.rel(jo.id, s2.id), null)
  assert.equal(ctx.people.rel(mal.id, s1.id), null)
  assert.equal(ctx.db.get('select count(*) c from relationships where to_id = ?', sam.id).c, 2, 'both owners land on the real person')
})

test('an invite made from a shadow row merges with no guessing; the invite\'s circle applies; grants are open', async () => {
  const { ctx, mk } = await setup()
  const mal = mk('Malcolm')
  const shadow = ctx.identities.resolveContact(mal, contact('Pat', [{ kind: 'mapsShareId', value: 'g-pat' }])).person
  await ctx.observations.ingest(shadow.id, 'mapsSharing', [{ kind: 'location', data: { lat: 3, lng: 4 }, dedupeKey: 'loc@3' }])
  const { code } = ctx.people.invite(mal.id, { inviteeName: 'Pat', shadowId: shadow.id, circle: 'seek' })
  assert.equal(ctx.people.peekInvite(code).shadow_id, shadow.id)
  const pat = mk('Patricia')   // a different name, and no email or phone in common
  ctx.people.acceptInvite(code, pat.id)
  assert.equal(ctx.people.get(shadow.id).id, pat.id)
  assert.equal(ctx.observations.latest(pat.id, 'location').data.lat, 3)
  const rel = ctx.people.rel(mal.id, pat.id)
  assert.deepEqual(ctx.circles.of(mal.id, pat.id).map(c => c.key), ['seek'])
  assert.equal(rel.via.shadow.by, 'invite')
  assert.ok(!rel.via.shadow.grantsLocked)
  assert.ok(rel.via.joined?.invite === code)
  assert.equal(rel.effectiveGrants.askAvailability, true)
  assert.ok(ctx.people.rel(pat.id, mal.id), 'mutual')
  assert.equal(ctx.identities.ownedBy(mal.id, 'mapsShareId', 'g-pat').id, pat.id, 'the next Maps poll lands on Pat')

  // no invite circle: the shadow's circles stay
  const s2 = ctx.identities.resolveContact(mal, contact('Lee', [{ kind: 'mapsShareId', value: 'g-lee' }])).person
  ctx.circles.set(mal.id, s2.id, ['maybe'])
  const inv2 = ctx.people.invite(mal.id, { inviteeName: 'Lee', shadowId: s2.id })
  const lee = mk('Lee')
  ctx.people.acceptInvite(inv2.code, lee.id)
  assert.deepEqual(ctx.circles.of(mal.id, lee.id).map(c => c.key), ['maybe'])

  // an id that is not my shadow is not carried
  const other = mk('Other')
  assert.equal(ctx.people.peekInvite(ctx.people.invite(mal.id, { shadowId: other.id }).code).shadow_id, null)
})

test('ambiguous: two contacts share a landline → two shadows; the joiner verifies it → no merge, I am asked; my answer merges', async () => {
  const { ctx, mk } = await setup()
  const mal = mk('Malcolm')
  ctx.people.bind(mal.id, 'telegram', '1')
  const sent = []
  ctx.plugins.channels.telegram = { send: async (_c, _p, _i, n) => { sent.push(n); return { externalId: 'm' } } }
  const alice = ctx.identities.resolveContact(mal, contact('Alice', [{ kind: 'googleContactId', value: 'c1' }, { kind: 'phone', value: '4155550123' }])).person
  const bob = ctx.identities.resolveContact(mal, contact('Bob', [{ kind: 'googleContactId', value: 'c2' }, { kind: 'phone', value: '415-555-0123' }])).person
  assert.notEqual(alice.id, bob.id, 'a shared landline does not make one person')
  assert.equal(ctx.identities.ownedBy(mal.id, 'phone', '4155550123'), null, 'ambiguous → no single owner match')
  assert.equal(ctx.identities.ownedAll(mal.id, 'phone', '4155550123').length, 2)
  assert.equal(ctx.identities.resolveContact(mal, contact('Bob B', [{ kind: 'googleContactId', value: 'c2' }])).person.id, bob.id)

  const real = mk('Alice A')
  const merges = []
  ctx.events.on('person:merged', e => merges.push(e))
  ctx.people.bind(real.id, 'phone', '+14155550123')   // Telegram's own-contact share
  await tick()
  assert.equal(merges.length, 0, 'never guesses')
  assert.equal(ctx.people.get(alice.id).id, alice.id)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /Alice, Bob/)
  const nudgeId = ctx.db.get('select id from nudges where person_id = ? order by created_at desc', mal.id).id
  assert.ok(sent[0].actions.some(a => a.key === `merge:${alice.id}`))
  ctx.people.bind(real.id, 'phone', '+14155550123')   // again: no second ask
  assert.equal(sent.length, 1)
  await ctx.nudges.respond(nudgeId, `merge:${alice.id}`)
  assert.equal(merges.length, 1)
  assert.equal(merges[0].by, 'owner')
  assert.equal(ctx.people.get(alice.id).id, real.id)
  assert.equal(ctx.people.get(bob.id).id, bob.id, 'Bob stays a shadow')
})

test('a phone typed into the app never merges; the first verified match wins', async () => {
  const { ctx, mk } = await setup()
  const mal = mk('Malcolm')
  const s = ctx.identities.resolveContact(mal, contact('Kim', [{ kind: 'phone', value: '4155550999' }, { kind: 'email', value: 'kim@example.com' }])).person
  const kim = mk('Kim')
  ctx.people.bind(kim.id, 'phone', '4155550999', { from: 'callme' }, { verified: false })
  assert.equal(ctx.people.get(s.id).id, s.id, 'not merged on a typed-in phone')
  ctx.people.bind(kim.id, 'email', 'kim@example.com')
  assert.equal(ctx.people.get(s.id).id, kim.id)
})

test('a source contact whose email a member verified resolves to that member, with a locked edge and no shadow', async () => {
  const { ctx, mk } = await setup()
  const mal = mk('Malcolm'), eileen = mk('Eileen')
  ctx.people.bind(eileen.id, 'email', 'eileen@example.com')
  const before = ctx.people.all().length
  const r = ctx.identities.resolveContact(mal, contact('Eileen K', [{ kind: 'email', value: 'eileen@example.com' }, { kind: 'partifulUserId', value: 'p1' }]), { sourceId: 'partiful' })
  assert.equal(r.person.id, eileen.id)
  assert.equal(r.created, false)
  assert.equal(ctx.people.all().length, before)
  assert.equal(ctx.people.rel(mal.id, eileen.id).via.shadow.grantsLocked, true)
  assert.deepEqual(ctx.circles.of(mal.id, eileen.id), [])
  assert.equal(ctx.identities.ownedBy(mal.id, 'partifulUserId', 'p1').id, eileen.id)
})

test('ingestContacts: observations from the callback land under each person', async () => {
  const { ctx, mk } = await setup()
  const mal = mk('Malcolm')
  const r = await ctx.identities.ingestContacts(mal, [contact('Rae', [{ kind: 'twitter', value: '@Rae' }]), null], {
    sourceId: 'tweets', observations: () => [{ kind: 'mention', data: { text: 'in SF' }, dedupeKey: 't1' }],
  })
  assert.deepEqual({ ingested: r.ingested, skipped: r.skipped, created: r.created }, { ingested: 1, skipped: 1, created: ['Rae'] })
  const rae = ctx.identities.ownedBy(mal.id, 'twitter', 'rae')
  assert.equal(ctx.observations.latest(rae.id, 'mention', { viewer: mal.id }).data.text, 'in SF')
  assert.equal(ctx.observations.latest(rae.id, 'mention'), undefined, 'scoped to Malcolm')
})

test('owner scope: after a merge, the owner\'s Maps fixes of a friend stay the owner\'s only; the owner\'s triggers still use them', async () => {
  const { ctx, mk } = await setup()
  const mal = mk('Malcolm'), jo = mk('Jo')
  ctx.people.addPlace(mal.id, { name: 'office', lat: 37.77, lng: -122.42 })
  const ts = Date.now() - 60e3
  const fix = (id, name, pt) => ({ id, fullName: name, lat: pt.lat, lng: pt.lng, timestamp: ts })
  const { ingestContacts } = await import('../sources/mapsSharing/index.js')
  await ingestContacts(ctx, mal, [fix('g-ei', 'Eileen', { lat: 37.7701, lng: -122.4201 })])
  await ingestContacts(ctx, jo, [fix('g-ei2', 'Eileen', { lat: 37.7701, lng: -122.4201 })])   // Jo shares the same fix of her: kept apart
  const shadow = ctx.identities.ownedBy(mal.id, 'mapsShareId', 'g-ei')
  ctx.identities.upsert(shadow.id, 'email', 'eileen@example.com', { ownerId: mal.id })
  const eileen = mk('Eileen')
  const sam = mk('Sam')   // Eileen's friend, with every grant from her
  ctx.people.setRel(eileen.id, sam.id, { tier: 'trusted' })
  ctx.people.setRel(sam.id, eileen.id, { tier: 'trusted', circles: ['seek'] })
  ctx.people.bind(eileen.id, 'email', 'eileen@example.com')
  assert.equal(ctx.people.get(shadow.id).id, eileen.id, 'merged')

  // stored under Eileen, scoped to Malcolm
  assert.equal(ctx.observations.latest(eileen.id, 'location'), undefined, 'not Eileen\'s own data')
  assert.equal(ctx.observations.recent(eileen.id).length, 0, 'her own agent and Judge see none of it')
  assert.equal(ctx.observations.latest(eileen.id, 'location', { viewer: sam.id }), undefined)
  assert.equal(ctx.observations.latest(eileen.id, 'location', { viewer: mal.id }).owner_id, mal.id)
  // Sam asks Eileen's agent where she is: her grants allow it, but Malcolm's view is not hers to give
  const ans = await ctx.query.ask({ from: sam.id, to: eileen.id, kind: 'whereabouts', text: 'where is she?' })
  assert.equal(ans.answer, 'unsupported')
  assert.equal(ans.revealed, undefined)

  // Sam walks right past the fix: nothing. Malcolm does: he is told, and only he
  await ctx.observations.ingest(sam.id, 'test', [{ kind: 'location', data: { lat: 37.7702, lng: -122.4202 } }])
  assert.equal(ctx.db.all(`select * from opportunities where kind = 'nearby' and participants like ?`, `%${sam.id}%`).length, 0)
  await ctx.observations.ingest(mal.id, 'test', [{ kind: 'location', data: { lat: 37.7703, lng: -122.4203 } }])
  const opps = ctx.db.all(`select * from opportunities where kind = 'nearby'`).map(o => ({ ...o, participants: JSON.parse(o.participants) }))
  assert.equal(opps.length, 1)
  assert.equal(opps[0].primary_id, mal.id)

  // a new Maps fix of Eileen from Malcolm's source fires triggers for Malcolm only, never for Sam
  await ctx.observations.ingest(sam.id, 'test', [{ kind: 'location', data: { lat: 37.7800, lng: -122.4300 } }])
  await ingestContacts(ctx, mal, [{ id: 'g-ei', fullName: 'Eileen', lat: 37.7801, lng: -122.4301, timestamp: Date.now() }])
  const after = ctx.db.all(`select * from opportunities where kind = 'nearby'`).map(o => JSON.parse(o.participants))
  assert.ok(after.every(ps => !ps.includes(sam.id)), 'Sam never hears of it')
  assert.equal(ctx.observations.latest(eileen.id, 'location', { viewer: mal.id }).data.lat, 37.7801, 'lands on Eileen through the alias, still scoped')
  assert.equal(ctx.observations.latest(eileen.id, 'location', { viewer: mal.id }).owner_id, mal.id)
})

test('scopeObservations: older Maps fixes stored under a friend get the owner who collected them', async () => {
  const { ctx, mk } = await setup()
  const mal = mk('Malcolm'), jess = mk('Jess')
  ctx.people.setRel(mal.id, jess.id, {})
  ctx.sources.connect(mal.id, 'mapsSharing', { email: 'm@example.com', cookies: '' })
  const shadow = ctx.identities.makeShadow(mal, { name: 'Pat', sourceId: 'mapsSharing' })
  ctx.observations.insert(jess.id, 'mapsSharing', { kind: 'location', data: { lat: 1, lng: 1 } })
  ctx.observations.insert(shadow.id, 'mapsSharing', { kind: 'location', data: { lat: 2, lng: 2 } })
  ctx.observations.insert(jess.id, 'manual', { kind: 'location', data: { lat: 3, lng: 3 } })   // Jess's own
  ctx.db.run(`delete from kv where k = 'observations:scoped:v1'`)
  ctx.identities.scopeObservations()
  const rows = ctx.db.all('select person_id, source_id, owner_id from observations order by rowid')
  assert.deepEqual(rows.map(r => r.owner_id), [mal.id, mal.id, null])
})
