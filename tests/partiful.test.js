import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildContext } from '../core/context.js'
import partiful, { SOURCE_ID, MODES, WHICH, sealToken, unsealToken } from '../sources/partiful/index.js'
import { normalize, slimEvent } from '../sources/partiful/snapshot.js'
import { makeClient } from '../sources/partiful/client.js'
import { toolUrl, toolsOrg } from '../core/tools.js'

const KEY = 'k'.repeat(43)
const ME = 'uidMe000000000000000000000'
const T0 = Math.floor(Date.now() / 3600e3) * 3600e3
const day = n => new Date(T0 + n * 864e5).toISOString()

async function setup(env = {}) {
  const ctx = await buildContext({ ...process.env, ANTHROPIC_API_KEY: '', TOKEN_KEY: KEY, ...env }, { dbPath: ':memory:' })
  const mk = name => {
    const p = ctx.people.create({ displayName: name })
    ctx.people.update(p.id, { onboarding: { step: 'done' }, policy: { ...ctx.people.policy(p.id), quietHours: null } })
    return ctx.people.get(p.id)
  }
  return { ctx, mk }
}

// shaped like getMyUpcomingEventsForHomePage items (trimmed) and getGuests rows / Firestore guest docs
const event = (id, title, start, extra = {}) => ({ id, title, startDate: start, endDate: null, timezone: 'America/Los_Angeles', status: 'PUBLISHED', ownerIds: ['uidHost'], location: '1 Party St', guestStatusCounts: { GOING: 3 }, ...extra })
const guestView = (userId, name, status, extra = {}) => ({ id: `g-${userId}`, status, count: 1, name, userId, user: { id: userId, name, photo: { url: `https://img.example/${userId}` }, socials: extra.twitter ? { twitter: { value: extra.twitter } } : undefined }, rsvpHistory: [{ status }] })
const hostView = (userId, name, status) => ({ id: `h-${userId}`, name, status, user: `users/${userId}`, count: 1, _invitationMetadata: {} })

const snapshot = () => ({
  source: 'pairtaifail', version: 1, at: new Date().toISOString(), me: { uid: ME },
  events: [
    slimEvent(event('evHost', 'My Dinner', day(3), { ownerIds: [ME] }), [hostView(ME, 'Me Myself', 'GOING'), hostView('uidAva', 'Ava Lim', 'GOING'), hostView('uidBen', 'Ben Ortiz', 'SENT'), hostView('uidCat', 'Cat Ng', 'DECLINED')]),
    slimEvent(event('evGo', 'Board Games', day(5), { guest: { status: 'GOING', userId: ME } }), [guestView(ME, 'Me Myself', 'GOING'), guestView('uidAva', 'Ava Lim', 'MAYBE', { twitter: 'ava_l' }), guestView('uidHost', 'Hana Host', 'GOING'), guestView('uidDan', 'Dan Park', 'GOING')]),
    slimEvent(event('evPast', 'Old Picnic', day(-10), { guest: { status: 'GOING', userId: ME } }), [guestView('uidDan', 'Dan Park', 'GOING')]),
    slimEvent(event('evDraft', 'Draft', day(9), { ownerIds: [ME], status: 'UNSAVED' }), []),
  ],
})

test('normalize reads both guest shapes, leaves me out, maps statuses, marks hosts, skips drafts', () => {
  const { me, events } = normalize(snapshot())
  assert.equal(me.uid, ME)
  assert.deepEqual(events.map(e => [e.id, e.myStatus]), [['evHost', 'hosting'], ['evGo', 'going'], ['evPast', 'going']])
  const host = events[0]
  assert.deepEqual(host.guests.map(g => [g.userId, g.status]), [['uidAva', 'going'], ['uidBen', 'invited'], ['uidCat', 'declined']])
  const go = events[1]
  assert.equal(go.url, 'https://partiful.com/e/evGo')
  assert.equal(go.host, 'Hana Host')
  assert.deepEqual(go.guests.find(g => g.userId === 'uidAva'), { userId: 'uidAva', name: 'Ava Lim', photo: 'https://img.example/uidAva', twitter: 'ava_l', status: 'maybe', host: false })
  assert.throws(() => normalize({ nope: 1 }), /not a Partiful snapshot/)
})

test('a push: my events with attendees for me; a guest at 2 of my events becomes a shadow, a one-off only if I know them', async () => {
  const { ctx, mk } = await setup()
  const me = mk('Me Myself')
  const hana = mk('Hana Host')
  ctx.people.setRel(me.id, hana.id, { tier: 'friend', circles: ['happy'] })
  const sc = ctx.sources.connect(me.id, SOURCE_ID, { mode: MODES[0], which: WHICH[0] })

  const rows = await ctx.sources.ingest(SOURCE_ID, sc.token, snapshot())
  assert.equal(rows.length, 3)
  const mine = ctx.observations.eventsIn(me.id, day(2), day(6))
  const dinner = mine.find(e => e.data.title === 'My Dinner')
  assert.equal(dinner.data.rsvpStatus, 'hosting')
  assert.deepEqual(dinner.data.attendees.map(a => a.name), ['Ava Lim'], 'going, maybe or hosting only: not the invited or declined')
  assert.equal(dinner.data.provider, 'partiful')

  // Ava: dinner + board games → 2 events together → a shadow, with her twitter as my view of her
  const ava = ctx.identities.ownedBy(me.id, 'partifulUserId', 'uidAva')
  assert.ok(ava && ctx.identities.isShadow(ava))
  assert.equal(ctx.identities.ownedBy(me.id, 'twitter', 'ava_l').id, ava.id)
  assert.equal(ctx.observations.eventsIn(ava.id, day(2), day(6)).length, 0, 'my guest lists about Ava are mine only')
  assert.equal(ctx.observations.eventsIn(ava.id, day(2), day(6), { viewer: me.id }).length, 2)
  // Dan: board games + a past picnic → 2 → shadow. Hana: one event, but my friend by name → matched, not a new person
  assert.ok(ctx.identities.ownedBy(me.id, 'partifulUserId', 'uidDan'))
  assert.equal(ctx.identities.ownedBy(me.id, 'partifulUserId', 'uidHost').id, hana.id)
  const hanaGames = ctx.observations.eventsIn(hana.id, day(4), day(6), { viewer: me.id })
  assert.equal(hanaGames[0].owner_id, me.id)
  assert.equal(hanaGames[0].data.rsvpStatus, 'hosting')
  // Ben (invited only) and Cat (declined) share no event with me → no person
  assert.equal(ctx.identities.ownedBy(me.id, 'partifulUserId', 'uidBen'), null)
  assert.equal(ctx.people.friendsOf(me.id).length, 3)
  // my own Partiful id: recorded, not verified (a push can claim any id)
  assert.equal(ctx.identities.get('partifulUserId', ME).verified, false)

  // a repeat push changes nothing
  assert.equal((await ctx.sources.ingest(SOURCE_ID, sc.token, snapshot())).length, 0)
  assert.equal(ctx.people.friendsOf(me.id).length, 3)
  await assert.rejects(ctx.sources.ingest(SOURCE_ID, sc.token, { people: [] }), /not a pairtaifail snapshot/)
})

test('"Only people I already have" makes no shadows; "Everyone" makes one for each co-guest', async () => {
  for (const [which, n] of [[WHICH[2], 0], [WHICH[1], 3]]) {
    const { ctx, mk } = await setup()
    const me = mk('Me Myself')
    const sc = ctx.sources.connect(me.id, SOURCE_ID, { mode: MODES[0], which })
    await ctx.sources.ingest(SOURCE_ID, sc.token, snapshot())
    assert.equal(ctx.people.friendsOf(me.id).length, n, which)
  }
})

test('poll: the sealed token reads Partiful, a rotated token is kept, my id is verified and merges another owner\'s shadow of me', async () => {
  const { ctx, mk } = await setup()
  const owner = mk('Owner'), me = mk('Me Myself')
  // Owner's guest lists had me twice → Owner has a shadow of me
  const osc = ctx.sources.connect(owner.id, SOURCE_ID, { mode: MODES[0], which: WHICH[0] })
  const s = snapshot()
  s.me.uid = 'uidOwner'
  await ctx.sources.ingest(SOURCE_ID, osc.token, s)
  const shadow = ctx.identities.ownedBy(owner.id, 'partifulUserId', ME)
  assert.ok(shadow && ctx.identities.isShadow(shadow))

  const sealed = sealToken('r'.repeat(60), ctx.env)
  assert.ok(sealed.startsWith('v1:'))
  const sc = ctx.sources.connect(me.id, SOURCE_ID, { mode: MODES[1], refreshToken: sealed, which: WHICH[0] })
  let gotToken = null
  const fake = ({ refreshToken }) => { gotToken = refreshToken; return { refreshToken: 'n'.repeat(60), snapshot: async () => snapshot() } }
  const obs = await partiful.poll.call({ client: fake }, ctx, me, sc.config)
  assert.equal(gotToken, 'r'.repeat(60))
  assert.equal(obs.length, 3)
  assert.equal(ctx.identities.get('partifulUserId', ME).verified, true)
  assert.equal(unsealToken(ctx.env, ctx.sources.get(sc.id).config.refreshToken), 'n'.repeat(60), 'rotated token stored, sealed')
  assert.equal(ctx.people.get(shadow.id).id, me.id, 'Owner\'s shadow of me merged into me')
  assert.ok(ctx.people.rel(owner.id, me.id))

  // push mode never polls
  assert.deepEqual(await partiful.poll.call({ client: () => { throw new Error('should not run') } }, ctx, me, { mode: MODES[0], refreshToken: sealed }), [])
})

test('sealToken takes pairtaifail\'s export line and refuses junk or a node with no TOKEN_KEY', () => {
  const env = { TOKEN_KEY: KEY }
  assert.equal(unsealToken(env, sealToken(`export PARTIFUL_REFRESH_TOKEN="${'a'.repeat(50)}"`, env)), 'a'.repeat(50))
  assert.throws(() => sealToken('short', env), /does not look like/)
  assert.throws(() => sealToken('a'.repeat(50), {}), /no TOKEN_KEY/)
})

test('the client only reads: get* functions and Firestore GETs; a write function is refused', async () => {
  const calls = []
  const reply = body => ({ ok: true, status: 200, json: async () => body })
  const fetch = async (url, init) => {
    const u = new URL(url)
    calls.push({ host: u.host, path: u.pathname, method: init?.method })
    if (u.host === 'securetoken.googleapis.com') return reply({ id_token: 'id', refresh_token: 'same', user_id: ME, expires_in: '3600' })
    if (u.pathname === '/getMyUpcomingEventsForHomePage') return reply({ result: { data: { upcomingEvents: [event('evHost', 'My Dinner', day(3), { ownerIds: [ME] })], initialPastEvents: [event('evOld', 'Long Ago', day(-200))] } } })
    if (u.pathname === '/getGuests') {
      const { data } = JSON.parse(init.body)
      if (data.params.eventId === 'evHost') return reply({ error: { status: 'FAILED_PRECONDITION', message: 'User is host' } })
      return reply({ result: { data: [guestView('uidAva', 'Ava Lim', 'GOING')] } })
    }
    if (u.host === 'firestore.googleapis.com') return reply({ documents: [{ name: 'projects/getpartiful/databases/(default)/documents/events/evHost/guests/x1', fields: { name: { stringValue: 'Ava Lim' }, status: { stringValue: 'GOING' }, user: { referenceValue: 'projects/getpartiful/databases/(default)/documents/users/uidAva' } } }] })
    throw new Error(`unexpected ${url}`)
  }
  const c = makeClient({ refreshToken: 'r'.repeat(60), fetch })
  const snap = await c.snapshot()
  assert.deepEqual(snap.events.map(e => e.id), ['evHost'], 'past events older than 60 days are left out')
  assert.deepEqual(snap.events[0].guests, [{ status: 'GOING', name: 'Ava Lim', userId: 'uidAva', photo: null, twitter: null }])
  for (const x of calls.filter(x => x.host === 'api.partiful.com')) assert.match(x.path, /^\/get[A-Z]/)
  for (const x of calls.filter(x => x.host === 'firestore.googleapis.com')) assert.equal(x.method, 'GET')
  await assert.rejects(c.call('addGuest', { eventId: 'evHost' }), /only reads/)
})

test('a guest list match tells me "X is going too" through coAttendance', async () => {
  const { ctx, mk } = await setup()
  const me = mk('Me Myself')
  const sc = ctx.sources.connect(me.id, SOURCE_ID, { mode: MODES[0], which: WHICH[0] })
  await ctx.sources.ingest(SOURCE_ID, sc.token, snapshot())
  const opps = ctx.db.all("select * from opportunities where kind = 'coAttendance'")
  assert.ok(opps.some(o => /Ava Lim/.test(o.summary) && /Board Games/.test(o.summary)), opps.map(o => o.summary).join('\n'))
})

test('TOOLS_ORG: links to the tool repos only when set', () => {
  assert.equal(toolUrl({}, 'pairtaifail'), null)
  assert.equal(toolsOrg({ TOOLS_ORG: 'some-org' }), 'https://github.com/some-org')
  assert.equal(toolUrl({ TOOLS_ORG: 'github.com/some-org/' }, 'mapperwrapper'), 'https://github.com/some-org/mapperwrapper')
  assert.equal(toolUrl({ TOOLS_ORG: 'https://git.example/x' }, 'pairtaifail'), 'https://git.example/x/pairtaifail')
  assert.equal(toolUrl({ TOOLS_ORG: 'x' }, 'nope'), null)
})
