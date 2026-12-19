// "Delete my account" (core/erase.js, web/erase.js): after it, no table holds the person's id. The test fills every
// table with rows about one person (Dana), deletes her, and scans every table and column for her ids, her aliases' and
// her shadows'. It also checks what must stay (a friend's own rows), the Google revoke on both OAuth clients, the
// /gone message to a friend's node, the confirm step, the admin route, and what Disconnect deletes of the derived rows.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPublicKey, verify, createHash } from 'node:crypto'
import { buildContext } from '../core/context.js'
import { mountWeb, manageToken, personForToken } from '../web/routes.js'
import { mountErase } from '../web/erase.js'
import { mountFeedback } from '../web/feedback-api.js'
import { __recordUsage } from '../core/llm.js'
import { seal } from '../core/secrets.js'
import { uid, now } from '../core/db.js'

const realFetch = globalThis.fetch
const KEY = Buffer.alloc(32, 9).toString('base64')
const ENV = { ...process.env, ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '', NODE_URL: 'http://node.test', ADMIN_TOKEN: 'adm1n', TOKEN_KEY: KEY,
  GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'cs', GOOGLE_GMAIL_CLIENT_ID: 'gcid', GOOGLE_GMAIL_CLIENT_SECRET: 'gcs' }
const dir = mkdtempSync(join(tmpdir(), 'opportune-erase-'))
let ctx, server, base, calls

const member = name => { const p = ctx.people.create({ displayName: name }); ctx.people.update(p.id, { onboarding: { step: 'done' } }); return ctx.people.get(p.id) }
const friends = (a, b) => { ctx.people.setRel(a.id, b.id, { tier: 'friend' }); ctx.people.setRel(b.id, a.id, { tier: 'friend' }) }
const obs = (personId, sourceId, extra = {}) => ctx.db.insert('observations', { id: uid(), person_id: personId, source_id: sourceId, kind: 'event', at: now(), data: { title: 'Board games' }, created_at: now(), ...extra })
// one chance with a decision and a nudge for each of `people`
const chance = (people, extra = {}) => {
  const o = { id: uid(), trigger_id: 'coAttendance', kind: 'coAttendance', participants: people.map(p => p.id), primary_id: people[0].id, summary: `${people.map(p => p.display_name).join(' and ')} are both going to Board games`, evidence: [], status: 'judged', created_at: now(), ...extra }
  ctx.db.insert('opportunities', o)
  const nudges = people.map(p => {
    const d = ctx.judge.record(p.id, o, 'nudge', 'test')
    const n = { id: uid(), person_id: p.id, decision_id: d.id, text: o.summary, actions: [], created_at: now() }
    ctx.db.insert('nudges', n)
    return n
  })
  return { opp: o, nudges }
}
// The test's own scan (not core/erase.js scan): every row of every table, as text.
const holders = ids => {
  const out = []
  for (const { name } of ctx.db.all(`select name from sqlite_master where type = 'table' and name not like 'sqlite_%'`)) {
    for (const row of ctx.db.all(`select * from "${name}"`)) {
      const text = JSON.stringify(row)
      for (const id of ids) if (text.includes(id)) out.push(`${name}: ${text.slice(0, 160)}`)
    }
  }
  return out
}
const post = async (path, body, headers = {}) => {
  const r = await realFetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body || {}) })
  return { status: r.status, body: await r.json().catch(() => null) }
}

before(async () => {
  ctx = await buildContext(ENV, { dbPath: ':memory:' })
  const app = express()
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf.toString() } }))
  mountErase(app, ctx)
  await mountWeb(app, ctx)
  mountFeedback(app, ctx, { env: { FEEDBACK_DIR: dir } })
  await new Promise(r => { server = app.listen(0, r) })
  base = `http://127.0.0.1:${server.address().port}`
  calls = []
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url))
    if (u.hostname === '127.0.0.1') return realFetch(url, init)
    calls.push({ url: u, method: init.method || 'GET', headers: init.headers || {}, body: typeof init.body === 'string' ? init.body : null })
    if (u.hostname === 'down.test') throw new Error('connect ECONNREFUSED')
    return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
  }
})
after(() => { server.close(); globalThis.fetch = realFetch; rmSync(dir, { recursive: true, force: true }) })

test('Delete my account: every table is filled with rows about Dana; after the delete no table holds her id, her aliases\' or her shadows\'', async () => {
  const db = ctx.db
  const dana = member('Dana Demo'), eileen = member('Eileen Park'), pat = member('Pat Partner'), rae = member('Rae Kim')
  friends(dana, eileen); friends(dana, pat); friends(eileen, pat)
  const token = manageToken(ctx, dana.id)

  // identities and channels
  ctx.people.bind(dana.id, 'email', 'dana@example.com')
  ctx.people.bind(dana.id, 'telegram', '555001')
  ctx.people.bind(dana.id, 'whatsapp', '14155550123')
  ctx.people.bind(dana.id, 'google', 'g-dana')
  db.kvSet('whatsapp:in:14155550123', Date.now()); db.kvSet('whatsapp:pending:14155550123', 'n-x')
  ctx.channels.setPrefs(dana.id, { order: ['telegram'] })
  db.insert('waitlist', { email: 'dana@example.com', name: 'Dana', city: 'SF', created_at: now(), updated_at: now() })

  // sources, their tokens, what they brought in
  const cal = ctx.sources.connect(dana.id, 'googleCalendar', {}), con = ctx.sources.connect(dana.id, 'googleContacts', {}), appSc = ctx.sources.connect(dana.id, 'opportuneApp', {})
  const hook = ctx.sources.add(dana.id, 'webhook', { name: 'zap' })
  for (const [client, tok] of [['main', 'main-refresh'], ['gmail', 'gmail-refresh']]) ctx.google.saveAccount(dana.id, { access_token: `${client}-a`, refresh_token: tok, expires_in: 3600, scope: 'openid' }, { sub: 'g-dana', email: 'dana@example.com' }, client)
  obs(dana.id, 'googleCalendar', { source_config_id: cal.id })
  ctx.sources.logDelivery(hook, { body: '{"x":1}' })
  db.kvSet(`googleContacts:${dana.id}:syncToken`, 'abc')
  db.kvSet(`applink:ABC123`, { id: appSc.id, exp: Date.now() + 6e5 })
  ctx.people.addContacts(dana.id, [{ name: 'Sam Rivera', emails: ['sam@example.com'] }], { sourceId: 'googleContacts' })
  ctx.people.addPlace(dana.id, { name: 'home', lat: 37.76, lng: -122.42 })
  db.insert('blocks', { id: uid(), person_id: dana.id, kind: 'porchlight', state: 'open', date: '2026-12-20', start: '16:00', end_time: '18:00', tz: 'America/Los_Angeles', created_at: now(), updated_at: now() })

  // her shadows: Sam (only hers), and one that merged into Rae when Rae joined (an alias row that was her shadow)
  const sam = ctx.identities.resolveContact(dana, { name: 'Sam Rivera', ids: [{ kind: 'googleContactId', value: 'c1' }, { kind: 'email', value: 'sam@example.com' }] }, { sourceId: 'googleContacts' }).person
  obs(sam.id, 'googleContacts', { owner_id: dana.id })
  const raeShadow = ctx.identities.resolveContact(dana, { name: 'Rae K', ids: [{ kind: 'googleContactId', value: 'c2' }] }, { sourceId: 'googleContacts' }).person
  ctx.identities.merge(raeShadow.id, rae.id, { by: 'owner' })
  assert.equal(db.get('select onboarding from people where id = ?', raeShadow.id).onboarding.includes(dana.id), true, 'the alias row names its old owner')

  // a friend's record of her: Eileen's source had a shadow of Dana that merged into her, an email for her, a Maps view of her
  const danaShadow = ctx.identities.resolveContact(eileen, { name: 'Dana D', ids: [{ kind: 'googleContactId', value: 'e1' }] }, { sourceId: 'googleContacts' }).person
  const shadowInvite = ctx.people.invite(eileen.id, { shadowId: danaShadow.id })
  ctx.identities.merge(danaShadow.id, dana.id, { by: 'owner' })
  ctx.identities.upsert(dana.id, 'email', 'dana@example.com', { ownerId: eileen.id, sourceId: 'googleContacts' })
  obs(dana.id, 'mapsSharing', { owner_id: eileen.id, kind: 'location' })
  ctx.people.addContacts(eileen.id, [{ name: 'Dana D', emails: ['dana@example.com'] }], { sourceId: 'googleContacts' })
  ctx.links.open(eileen.id, dana.id, danaShadow.id)

  // circles on both sides, household with Pat, invites
  const mine = ctx.circles.create(dana.id, { name: 'Climbing' }).circle
  assert.ok(ctx.circles.add(dana.id, eileen.id, mine.id))
  const theirs = ctx.circles.create(eileen.id, { name: 'Neighbours' }).circle
  assert.ok(ctx.circles.add(eileen.id, dana.id, theirs.id))
  assert.ok(ctx.households.link(dana.id, pat.id).household)
  ctx.people.invite(dana.id, { inviteeName: 'Jo' })
  const used = ctx.people.invite(eileen.id, { maxUses: 5, label: 'party' })
  db.run('update invites set used_by = ?, uses = 1 where code = ?', dana.id, used.code)

  // chances, decisions, nudges: one with Eileen, one that names her only in the evidence, one of Eileen's that has nothing to do with her
  const shared = chance([dana, eileen])
  const inEvidence = chance([eileen], { evidence: [{ kind: 'callme', who: dana.id }] })
  const unrelated = chance([eileen, pat])
  db.kvSet(`n:${shared.nudges[0].id}:k:1`, 'yes'); db.kvSet(`n:${shared.nudges[1].id}:k:1`, 'yes'); db.kvSet(`n:${unrelated.nudges[0].id}:k:1`, 'yes')
  db.kvSet(`mergeask-nudge:${unrelated.nudges[0].id}`, { ownerId: eileen.id, realId: dana.id, shadowIds: [danaShadow.id] })
  db.kvSet(`household:pending:${eileen.id}`, { id: 'r1', to: dana.id, toName: 'Dana Demo', at: now() })

  // chat, queries, the model's records, spend
  db.insert('chat_log', { id: uid(), person_id: dana.id, role: 'user', content: { text: 'hi' }, created_at: now() })
  db.insert('query_log', { id: uid(), from_id: dana.id, to_id: eileen.id, kind: 'availability', created_at: now() })
  db.insert('query_log', { id: uid(), from_id: eileen.id, to_id: dana.id, kind: 'dropin', created_at: now() })
  const own = ctx.traces.save({ personId: dana.id, process: 'agent-chat', system: 'You are the agent of Dana Demo.', input: 'hi', output: 'hello' })
  const sharedPrompt = ctx.traces.save({ personId: dana.id, process: 'summary', system: 'Write a summary.', input: 'x', output: 'y' })
  ctx.traces.save({ personId: eileen.id, process: 'summary', system: 'Write a summary.', input: 'x', output: 'y' })
  __recordUsage(db, { personId: dana.id, process: 'judge', model: 'm', input_tokens: 10 })
  db.kvSet(`summary:${dana.id}`, { text: 'busy', traceId: sharedPrompt.id })
  db.kvSet(`digest:${dana.id}`, '2026-12-18')
  db.kvSet(`declined:${dana.id}`, ['tweets'])
  db.kvSet('sharedList', [{ id: 'a', by: dana.id }, { id: 'b', by: eileen.id }])
  db.kvSet('sharedMap', { [dana.id]: 1, [eileen.id]: 2 })

  // a feedback report of hers, on disk
  assert.equal((await post('/api/feedback', { id: 'fb0001', at: now(), text: 'a bug', version: 'v' }, { 'x-manage-token': token })).status, 200)
  assert.equal((await post('/api/feedback', { id: 'fb0002', at: now(), text: 'another' }, { 'x-manage-token': manageToken(ctx, eileen.id) })).status, 200)

  // friends on other nodes: Rem (only her friend), Uma (also Eileen's friend), Dov (a node that is down)
  const remote = (name, node) => ctx.people.create({ displayName: name, remote: true, nodeUrl: node, pubkey: 'x' })
  const rem = remote('Rem', 'http://other.test'), uma = remote('Uma', 'http://other.test'), dov = remote('Dov', 'http://down.test')
  friends(dana, rem); friends(dana, uma); friends(eileen, uma); friends(dana, dov)

  const ids = [...ctx.erase.idsOf(dana.id)]
  assert.deepEqual(new Set(ids), new Set([dana.id, sam.id, raeShadow.id, danaShadow.id]), 'Dana, her shadow, and the two alias rows')
  const tables = db.all(`select name from sqlite_master where type = 'table' and name not like 'sqlite_%'`).map(r => r.name)
  const empty = tables.filter(t => !holders(ids).some(h => h.startsWith(`${t}:`)) && !['waitlist', 'households'].includes(t))
  assert.deepEqual(empty, [], 'the fixture puts her id in every table (a new table: add rows for it here)')

  // ---- the confirm step ----
  assert.equal((await post('/api/app/me/delete', { confirm: 'Dana Demo' })).status, 401)
  const wrong = await post('/api/app/me/delete', { confirm: 'Dana' }, { 'x-manage-token': token })
  assert.equal(wrong.status, 400)
  assert.match(wrong.body.error, /Type your name/)
  assert.equal((await post('/api/app/me/delete', {}, { 'x-manage-token': token })).status, 400)
  assert.ok(ctx.people.get(dana.id), 'nothing happened yet')
  const privkey = dana.privkey && dana.pubkey

  const person = ctx.erase.person; let report   // the route's answer has no counts: catch the report
  ctx.erase.person = async (...a) => { const r = await person(...a); if (r?.id === dana.id) report = r; return r }
  const done = await post('/api/app/me/delete', { confirm: '  dana   demo ' }, { 'x-manage-token': token })
  ctx.erase.person = person
  assert.equal(done.status, 200, JSON.stringify(done.body))
  assert.equal(done.body.deleted, true)
  assert.equal(done.body.google, true)
  assert.deepEqual(done.body.nodes.sort((a, b) => a.node.localeCompare(b.node)), [{ node: 'http://down.test', ok: false }, { node: 'http://other.test', ok: true }])

  // ---- nothing holds her ----
  assert.deepEqual(report.scrubbed, { 'kv:sharedList': 1, 'kv:sharedMap': 1 }, 'every table went by its own rule: the last scan had nothing to replace')
  assert.equal(report.kind, 'member'); assert.equal(report.orphans, 2)
  for (const t of ['people', 'identities', 'source_configs', 'observations', 'opportunities', 'decisions', 'nudges', 'relationships', 'circles', 'circle_members', 'blocks', 'places', 'contacts', 'links', 'invites', 'chat_log', 'query_log', 'llm_traces', 'source_deliveries', 'waitlist', 'kv']) assert.ok(report.deleted[t] > 0, `rows deleted from ${t}`)
  assert.deepEqual(holders(ids), [])
  assert.deepEqual(ctx.erase.scan(ids), [])
  assert.equal(JSON.stringify(db.all('select k, v from kv')).includes('14155550123'), false, 'kv rows keyed by her WhatsApp number are gone')
  assert.equal(db.get('select 1 from waitlist where email = ?', 'dana@example.com'), undefined)
  assert.equal(personForToken(ctx, token), null)
  assert.equal((await post('/api/app/me/delete', { confirm: 'Dana Demo' }, { 'x-manage-token': token })).status, 401, 'the token is dead')
  assert.equal(ctx.sources.byToken(appSc.token), undefined)

  // Google: both clients' tokens revoked
  const revoked = calls.filter(c => c.url.href.startsWith('https://oauth2.googleapis.com/revoke')).map(c => new URLSearchParams(c.body).get('token')).sort()
  assert.deepEqual(revoked, ['gmail-refresh', 'main-refresh'])
  assert.ok(seal(ENV, 'x'))

  // other nodes: one signed /gone per node, signed with her key
  const gone = calls.filter(c => c.url.pathname === '/gone')
  assert.deepEqual(gone.map(c => c.url.origin).sort(), ['http://down.test', 'http://other.test'])
  const g = gone.find(c => c.url.origin === 'http://other.test')
  assert.deepEqual(JSON.parse(g.body), { id: dana.id })
  const canon = `POST\n/gone\n${g.headers['x-opportune-ts']}\n${g.headers['x-opportune-nonce']}\n${createHash('sha256').update(g.body).digest('hex')}`
  assert.ok(privkey && verify(null, Buffer.from(canon), createPublicKey({ key: Buffer.from(dana.pubkey, 'base64'), format: 'der', type: 'spki' }), Buffer.from(g.headers['x-opportune-sig'], 'base64')))
  assert.equal(g.headers['x-opportune-from'], dana.id)
  // remote people nobody here knows any more go too; Uma is still Eileen's friend
  assert.equal(ctx.people.get(rem.id), undefined)
  assert.equal(ctx.people.get(dov.id), undefined)
  assert.ok(ctx.people.get(uma.id))

  // ---- what stays: the friends' own rows ----
  assert.equal(ctx.people.rel(eileen.id, dana.id), null)
  assert.deepEqual(ctx.circles.members(eileen.id, theirs.id), [])
  assert.equal(ctx.circles.list(eileen.id).some(c => c.id === theirs.id), true, 'the circle itself is Eileen\'s and stays')
  assert.equal(db.get('select count(*) n from contacts where owner_id = ? and value = ?', eileen.id, 'dana@example.com').n, 1, 'Eileen\'s address book is hers')
  assert.equal(db.get('select count(*) n from identities where owner_id = ?', eileen.id).n, 0, 'what Eileen\'s source recorded about Dana is gone')
  assert.equal(db.get('select 1 from opportunities where id = ?', shared.opp.id), undefined)
  assert.equal(db.get('select 1 from opportunities where id = ?', inEvidence.opp.id), undefined, 'a chance that names her only in the evidence')
  assert.equal(db.get('select 1 from nudges where id = ?', shared.nudges[1].id), undefined, 'Eileen\'s nudge about Dana')
  assert.ok(db.get('select 1 from nudges where id = ?', unrelated.nudges[0].id), 'Eileen\'s other nudge stays')
  assert.equal(db.kvGet(`n:${unrelated.nudges[0].id}:k:1`), 'yes')
  assert.equal(db.kvGet(`n:${shared.nudges[1].id}:k:1`), undefined)
  assert.equal(db.get('select shadow_id from invites where code = ?', shadowInvite.code).shadow_id, null)
  assert.deepEqual({ ...db.get('select used_by, uses from invites where code = ?', used.code) }, { used_by: null, uses: 1 })
  assert.equal(ctx.households.of(pat.id), null, 'a household of one ends')
  assert.ok(ctx.people.rel(eileen.id, pat.id) && ctx.people.rel(rae.id, eileen.id) === null)
  assert.ok(ctx.people.get(rae.id), 'the member her shadow merged into is untouched')
  // lists and maps shared by several people lose only her part
  assert.deepEqual(db.kvGet('sharedList'), [{ id: 'b', by: eileen.id }])
  assert.deepEqual(db.kvGet('sharedMap'), { [eileen.id]: 2 })
  // spend stays without her; the prompt only her traces used is gone, the shared one stays
  assert.equal(db.get(`select count(*) n from llm_usage where process = 'judge' and person_id is null`).n, 1)
  assert.equal(ctx.traces.system(own.system_sha), null)
  assert.equal(ctx.traces.system(sharedPrompt.system_sha), 'Write a summary.')
  // her feedback report and nobody else's
  assert.deepEqual(readdirSync(dir).filter(n => n.endsWith('.json')), ['fb0002.json'])

  // ---- the rule for a friend's source: its next read makes a new "not on opportune" person from the friend's own data ----
  const again = ctx.identities.resolveContact(ctx.people.get(eileen.id), { name: 'Dana D', ids: [{ kind: 'googleContactId', value: 'e1' }, { kind: 'email', value: 'dana@example.com' }] }, { sourceId: 'googleContacts' })
  assert.equal(again.created, true)
  assert.equal(again.person.onboarding.step, 'shadow')
  assert.equal(again.person.display_name, 'Dana D', 'the name Eileen\'s contacts have, not the account\'s')
})

test('a shadow of hers that someone else also holds stays, under that owner', async () => {
  const ann = member('Ann'), bo = member('Bo')
  const s = ctx.identities.resolveContact(ann, { name: 'Shared Shadow', ids: [{ kind: 'googleContactId', value: 's1' }] }, { sourceId: 'googleContacts' }).person
  ctx.people.setRel(bo.id, s.id, { tier: 'friend', circles: [] })
  await ctx.erase.person(ann.id)
  const kept = ctx.people.get(s.id)
  assert.equal(kept.onboarding.ownerId, bo.id)
  assert.ok(ctx.people.rel(bo.id, s.id))
  assert.deepEqual(holders([ann.id]), [])
})

test('a table this module has no rule for: the last scan finds the id in someone else\'s row and replaces it, and the report says so', async () => {
  const zed = member('Zed'), yan = member('Yan')
  ctx.db.raw.exec('create table if not exists future_thing (id text primary key, owner_id text, note json)')
  ctx.db.insert('future_thing', { id: 'f1', owner_id: yan.id, note: { about: zed.id, text: 'kept' } })
  const r = await ctx.erase.person(zed.id)
  assert.deepEqual(r.scrubbed, { 'future_thing.note': 1 })
  assert.deepEqual(JSON.parse(ctx.db.get('select note from future_thing where id = ?', 'f1').note), { about: 'deleted', text: 'kept' })
  assert.deepEqual(holders([zed.id]), [])
  ctx.db.raw.exec('drop table future_thing')
})

test('admin: POST /api/admin/people/:id/delete needs ADMIN_TOKEN and the name or id; an alias row is refused', async () => {
  const vic = member('Vic'), owner = member('Owner')
  assert.equal((await post(`/api/admin/people/${vic.id}/delete`, { confirm: 'Vic' })).status, 401)
  assert.equal((await post(`/api/admin/people/${vic.id}/delete`, { confirm: 'nope' }, { 'x-admin-token': 'adm1n' })).status, 400)
  assert.equal((await post('/api/admin/people/nobody/delete', { confirm: 'x' }, { 'x-admin-token': 'adm1n' })).status, 404)
  const shadow = ctx.identities.resolveContact(owner, { name: 'Alias', ids: [{ kind: 'googleContactId', value: 'a9' }] }, { sourceId: 'googleContacts' }).person
  ctx.identities.merge(shadow.id, vic.id, { by: 'owner' })
  assert.equal((await post(`/api/admin/people/${shadow.id}/delete`, { confirm: shadow.id }, { 'x-admin-token': 'adm1n' })).status, 409)
  const r = await post(`/api/admin/people/${vic.id}/delete`, { confirm: 'vic' }, { 'x-admin-token': 'adm1n' })
  assert.equal(r.status, 200)
  assert.equal(r.body.kind, 'member')
  assert.ok(r.body.deleted.people >= 2, 'the person and the alias')
  assert.deepEqual(r.body.scrubbed, {}, 'every row went by a rule; the last scan found nothing')
  assert.deepEqual(holders([vic.id, shadow.id]), [])
  assert.ok(ctx.people.get(owner.id))
})

test('/gone from a friend\'s node: a signed request by a remote person erases this node\'s copy of them; a local person cannot be erased that way', async () => {
  const other = await buildContext({ ...ENV, NODE_URL: 'http://other.test' }, { dbPath: ':memory:' })
  const rita = other.people.create({ displayName: 'Rita' })   // lives on the other node, with her key there
  const here = member('Local Friend')
  ctx.people.create({ id: rita.id, displayName: 'Rita', remote: true, nodeUrl: 'http://other.test', pubkey: rita.pubkey })
  friends(here, { id: rita.id })
  chance([here, { id: rita.id, display_name: 'Rita' }])
  const send = (person, federation, body) => realFetch(`${base}/gone`, { method: 'POST', headers: federation.signHeaders(person, 'POST', '/gone', body), body })
  assert.equal((await send(rita, other.federation, JSON.stringify({ id: here.id }))).status, 400, 'only about themself')
  assert.equal((await realFetch(`${base}/gone`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401)
  const local = ctx.people.get(here.id)
  assert.equal((await send(local, ctx.federation, JSON.stringify({ id: local.id }))).status, 400, 'a local person deletes their account in the app')
  assert.ok(ctx.people.get(here.id))
  const ok = await send(rita, other.federation, JSON.stringify({ id: rita.id }))
  assert.equal(ok.status, 200)
  assert.equal(ctx.people.get(rita.id), undefined)
  assert.deepEqual(holders([rita.id]), [])
  assert.equal(ctx.people.friendsOf(here.id).length, 0)
})

test('Disconnect deletes what the source\'s data led to: the chances it set off, with their decisions and nudges (also the friend\'s); other chances stay', async () => {
  const db = ctx.db
  const kay = member('Kay'), lee = member('Lee')
  friends(kay, lee)
  // a trigger fired by an observation marks the chance with its origin
  ctx.plugins.triggers.testOrigin = { id: 'testOrigin', on: ['intent'], run: async (_ctx, { observation }) => [{ kind: 'nearby', participants: [observation.person_id], summary: 'test', dedupeKey: `t:${observation.id}`, notBefore: new Date(Date.now() + 864e5).toISOString() }] }
  const sc = ctx.sources.connect(kay.id, 'icsCalendar', { url: 'https://example.com/a.ics' })
  try { await ctx.observations.ingest(kay.id, 'icsCalendar', [{ kind: 'intent', data: { text: 'walk' } }], { sourceConfigId: sc.id }) } finally { delete ctx.plugins.triggers.testOrigin }
  const fired = db.get(`select id, origin from opportunities where trigger_id = 'testOrigin'`)
  assert.deepEqual(JSON.parse(fired.origin), { sourceId: 'icsCalendar', personId: kay.id, ownerId: null, configId: sc.id })

  const mine = chance([kay, lee], { origin: { sourceId: 'icsCalendar', personId: kay.id, ownerId: null, configId: sc.id } })
  const lees = chance([lee, kay], { origin: { sourceId: 'icsCalendar', personId: lee.id, ownerId: null } })      // Lee's own calendar set it off
  const otherSource = chance([kay], { origin: { sourceId: 'partiful', personId: kay.id, ownerId: null } })
  const old = chance([kay])                                                                                       // from before `origin`
  ctx.traces.save({ personId: kay.id, process: 'source:icsCalendar', input: 'a', output: 'b' })
  const summary = ctx.traces.save({ personId: kay.id, process: 'summary', input: 'a', output: 'b' })

  const r = ctx.sources.disconnect(kay.id, sc.id)
  assert.deepEqual(r.derived, { opportunities: 2, decisions: 2, nudges: 2, traces: 1 })   // the fired one was still held: no decision yet
  assert.equal(db.get('select 1 from opportunities where id = ?', fired.id), undefined)
  for (const n of mine.nudges) assert.equal(db.get('select 1 from nudges where id = ?', n.id), undefined, 'also the friend\'s nudge from Kay\'s calendar')
  for (const c of [lees, otherSource, old]) assert.ok(db.get('select 1 from opportunities where id = ?', c.opp.id))
  assert.ok(ctx.traces.get(summary.id), 'the home summary mixes every source: it stays until the account is deleted')
})
