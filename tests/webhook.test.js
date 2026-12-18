// Webhook sources (sources/webhook): several endpoints per person, each with a name, tags and its own secret URL; bodies
// in our shape or any JSON; the optional LLM step with its trace on the delivery row; rotate; deliveries.
// And the generic Disconnect (core/sources.js purge): every source stops and deletes what it brought in, including
// the shadows it alone made.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { buildContext } from '../core/context.js'
import { mountWeb, manageUrl } from '../web/routes.js'
import { settle, LLM_CHOICES, PROMPT_VERSION, parseTags, ourShape } from '../sources/webhook/index.js'

const ENV = { ...process.env, ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '', NODE_URL: 'http://node.test', WEBHOOK_LLM_MODEL: 'claude-haiku-5-5' }
let ctx, server, base, jess, token
const j = async (path, { method = 'GET', body, auth = true } = {}) => {
  const r = await fetch(`${base}${path}`, { method, headers: { ...(auth ? { 'x-manage-token': token } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined })
  const text = await r.text()
  let json = null; try { json = JSON.parse(text) } catch {}
  return { status: r.status, body: json }
}
const post = (url, body) => j(new URL(url).pathname, { method: 'POST', body, auth: false })
const obsOf = (personId, sourceId = 'webhook') => ctx.db.all('select * from observations where person_id = ? and source_id = ? order by rowid', personId, sourceId).map(r => ({ ...r, data: JSON.parse(r.data) }))
const make = async (name, tags = '', llm = LLM_CHOICES[0]) => {
  const r = await j('/api/manage/sources', { method: 'POST', body: { sourceId: 'webhook', config: { name, tags, llm } } })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body
}

before(async () => {
  ctx = await buildContext(ENV, { dbPath: ':memory:' })
  const app = express()
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf.toString() } }))
  app.post('/ingest/:source/:token', async (req, res) => {   // as server.js
    try { res.json({ inserted: (await ctx.sources.ingest(req.params.source, req.params.token, req.body, req)).length }) } catch (e) { res.status(e.status || 500).json({ error: e.message }) }
  })
  await mountWeb(app, ctx)
  await new Promise(r => { server = app.listen(0, r) })
  base = `http://127.0.0.1:${server.address().port}`
  jess = ctx.people.create({ displayName: 'Jess', tz: 'America/Los_Angeles' })
  ctx.people.update(jess.id, { onboarding: { step: 'done' } })
  token = new URL(manageUrl(ctx, jess.id)).searchParams.get('token')
})
after(() => server.close())

test('parseTags and ourShape', () => {
  assert.deepEqual(parseTags(' Home, SF events ,home,,x/y '), ['home', 'sf-events', 'x-y'])
  assert.equal(ourShape({ temperature: 20 }), null)
  assert.equal(ourShape([{ kind: 'intent' }, { foo: 1 }]), null, 'a list with an item that has no kind is any JSON')
  assert.equal(ourShape({ observations: [{ kind: 'mention', data: {} }] }).length, 1)
})

test('several endpoints, each with its own URL and tags; our shape lands tagged and about the owner', async () => {
  const ha = await make('Home Assistant', 'home, sensors')
  const zap = await make('Zapier', 'work')
  assert.notEqual(ha.ingestUrl, zap.ingestUrl)
  assert.match(ha.ingestUrl, /^http:\/\/node\.test\/ingest\/webhook\//)
  const me = (await j('/api/manage/me')).body
  assert.equal(me.sources.connected.filter(c => c.sourceId === 'webhook').length, 2)
  assert.equal(me.sources.available.find(m => m.id === 'webhook').multiple, true)

  let r = await post(ha.ingestUrl, { kind: 'status', data: { porchlight: 'open' }, until: new Date(Date.now() + 3600e3).toISOString() })
  assert.deepEqual(r.body, { inserted: 1 })
  r = await post(zap.ingestUrl, { observations: [
    { kind: 'intent', data: { text: 'climbing Saturday' }, tags: ['Climbing'], dedupeKey: 'c1' },
    { kind: 'location', at: 1766000000, data: { lat: 37.77, lng: -122.42 } },
  ] })
  assert.deepEqual(r.body, { inserted: 2 })
  const rows = obsOf(jess.id)
  const status = rows.find(o => o.kind === 'status'), intent = rows.find(o => o.kind === 'intent'), loc = rows.find(o => o.kind === 'location')
  assert.deepEqual(status.data.tags, ['home', 'sensors'])
  assert.equal(status.data.webhook, 'Home Assistant')
  assert.equal(status.source_config_id, ha.id)
  assert.deepEqual(intent.data.tags, ['work', 'climbing'])
  assert.equal(intent.dedupe_key, `wh:${zap.id}:c1`)
  assert.equal(loc.at, new Date(1766000000 * 1000).toISOString(), 'unix seconds are read as a time')
  assert.equal(ctx.observations.latest(jess.id, 'status', { activeOnly: true }).data.porchlight, 'open', 'a webhook can set the porchlight')

  r = await post(zap.ingestUrl, [{ kind: 'intent', data: { text: 'climbing Saturday' }, tags: ['climbing'], dedupeKey: 'c1' }])
  assert.deepEqual(r.body, { inserted: 0 }, 'same dedupeKey and data: nothing new')
})

test('a bad item rejects the POST with the reason, and the delivery shows the error', async () => {
  const w = await make('Bad sender')
  const r = await post(w.ingestUrl, [{ kind: 'location', data: { lat: 'x' } }])
  assert.equal(r.status, 400)
  assert.match(r.body.error, /observations\[0\]: location needs data\.lat/)
  const bad2 = await post(w.ingestUrl, { kind: 'correction', data: {} })
  assert.equal(bad2.status, 400)
  const d = await j(`/api/manage/sources/${w.id}/deliveries`)
  assert.equal(d.body.deliveries.length, 2)
  assert.equal(d.body.deliveries[0].status, 'error')
  assert.match(d.body.deliveries[0].error, /kind must be one of/)
  assert.match(d.body.deliveries[1].body, /"lat":"x"/)
  assert.equal(obsOf(jess.id).filter(o => o.source_config_id === w.id).length, 0)
})

test('any JSON is stored raw; with AI off there is no LLM call', async () => {
  const w = await make('Shortcut', 'phone')
  const r = await post(w.ingestUrl, { event: 'arrived', place: 'Mission Cliffs' })
  assert.deepEqual(r.body, { inserted: 1 })
  const raw = obsOf(jess.id).find(o => o.source_config_id === w.id)
  assert.equal(raw.kind, 'raw')
  assert.deepEqual(JSON.parse(raw.raw), { event: 'arrived', place: 'Mission Cliffs' })
  assert.deepEqual(raw.data.keys, ['event', 'place'])
  const d = (await j(`/api/manage/sources/${w.id}/deliveries`)).body.deliveries[0]
  assert.equal(d.trace, null)
})

test('AI on: mentions and plans come out, after the response, with the full trace on the delivery', async () => {
  const w = await make('Tripit', 'travel', LLM_CHOICES[1])
  const calls = []
  const real = { enabled: ctx.llm.enabled, complete: ctx.llm.complete }
  ctx.llm.enabled = true
  ctx.llm.complete = async (params, meta) => {
    calls.push({ params, meta })
    return JSON.stringify({ items: [
      { kind: 'mention', text: 'Jess flies to Denver on Friday', place: 'Denver', window: { start: '2026-12-25T09:00:00-08:00', end: '2026-12-27T20:00:00-08:00' } },
      { kind: 'intent', text: 'wants dinner with Sam in Denver', intentKind: 'host', window: null, people: ['Sam'] },
      { kind: 'nonsense', text: 'dropped' },
    ] })
  }
  try {
    const r = await post(w.ingestUrl, { trip: { to: 'DEN', departs: '2026-12-25T17:00:00Z' } })
    assert.deepEqual(r.body, { inserted: 1 }, 'the raw row now; the AI rows after the response')
    await settle()
  } finally { Object.assign(ctx.llm, real) }
  assert.equal(calls.length, 1)
  assert.equal(calls[0].params.model, 'claude-haiku-5-5', 'WEBHOOK_LLM_MODEL picks the model')
  assert.deepEqual(calls[0].meta, { personId: jess.id, process: 'source:webhook' })
  assert.ok(!calls[0].params.messages[0].content.includes('17:00:00Z'), 'times reach the model on the local clock')
  const rows = obsOf(jess.id).filter(o => o.source_config_id === w.id)
  assert.deepEqual(rows.map(o => o.kind), ['raw', 'mention', 'intent'])
  const m = rows[1]
  assert.equal(m.data.inferredPlace, 'Denver')
  assert.deepEqual(m.data.tags, ['travel'])
  assert.equal(m.data.via, 'ai')
  assert.equal(m.until, '2026-12-28T04:00:00.000Z')
  assert.deepEqual(rows[2].data.names, ['Sam'])
  const d = (await j(`/api/manage/sources/${w.id}/deliveries`)).body.deliveries[0]
  assert.equal(d.status, 'ok')
  assert.equal(d.inserted, 3)
  assert.equal(d.trace.promptVersion, PROMPT_VERSION)
  assert.match(d.trace.systemSha, /^[0-9a-f]{16}$/)
  assert.equal(d.trace.model, 'claude-haiku-5-5')
  assert.match(d.trace.input, /"Tripit"/)
  assert.match(d.trace.output, /Denver/)
  assert.equal(d.trace.kept, 2)
})

test('AI on but no LLM on this node: the trace says it was skipped', async () => {
  const w = await make('No key', '', LLM_CHOICES[1])
  await post(w.ingestUrl, { hello: 'world' })
  await settle()
  const d = (await j(`/api/manage/sources/${w.id}/deliveries`)).body.deliveries[0]
  assert.match(d.trace.skipped, /no LLM/)
})

test('rename keeps the URL; a new URL kills the old one; only the owner can touch an endpoint', async () => {
  const w = await make('Old name', 'a')
  const r = await j('/api/manage/sources', { method: 'POST', body: { sourceId: 'webhook', id: w.id, config: { name: 'New name', tags: 'b, c' } } })
  assert.equal(r.status, 200)
  assert.equal(r.body.ingestUrl, w.ingestUrl)
  assert.deepEqual(ctx.sources.get(w.id).config, { name: 'New name', tags: ['b', 'c'] })
  const rot = await j(`/api/manage/sources/${w.id}/rotate`, { method: 'POST' })
  assert.notEqual(rot.body.ingestUrl, w.ingestUrl)
  assert.equal((await post(w.ingestUrl, { kind: 'mention', data: { text: 'x' } })).status, 401)
  assert.equal((await post(rot.body.ingestUrl, { kind: 'mention', data: { text: 'x' } })).status, 200)

  const sam = ctx.people.create({ displayName: 'Sam' })
  ctx.people.update(sam.id, { onboarding: { step: 'done' } })
  const other = ctx.sources.add(sam.id, 'webhook', { name: 'Sam\'s' })
  assert.equal((await j(`/api/manage/sources/${other.id}/rotate`, { method: 'POST' })).status, 404)
  assert.equal((await j(`/api/manage/sources/${other.id}`, { method: 'DELETE' })).status, 404)
  assert.equal((await j('/api/manage/sources', { method: 'POST', body: { sourceId: 'webhook', id: other.id, config: { name: 'mine now' } } })).status, 404)
})

test('deleting one webhook deletes only its data; the other endpoints keep theirs', async () => {
  const a = await make('A'), b = await make('B')
  await post(a.ingestUrl, { kind: 'mention', data: { text: 'from a' } })
  await post(b.ingestUrl, { kind: 'mention', data: { text: 'from b' } })
  const r = await j(`/api/manage/sources/${a.id}`, { method: 'DELETE' })
  assert.equal(r.status, 200)
  assert.equal(r.body.observations, 1)
  assert.equal(ctx.sources.get(a.id), undefined)
  assert.equal(ctx.db.get('select count(*) c from source_deliveries where source_config_id = ?', a.id).c, 0)
  const texts = obsOf(jess.id).map(o => o.data.text)
  assert.ok(!texts.includes('from a'))
  assert.ok(texts.includes('from b'))
  assert.equal((await post(a.ingestUrl, { kind: 'mention', data: { text: 'again' } })).status, 401)
})

test('deliveries keep the last 20 per endpoint', async () => {
  const w = await make('Chatty')
  for (let i = 0; i < 25; i++) await post(w.ingestUrl, { kind: 'mention', data: { text: `m${i}` } })
  assert.equal(ctx.db.get('select count(*) c from source_deliveries where source_config_id = ?', w.id).c, 20)
  const d = (await j(`/api/manage/sources/${w.id}/deliveries?limit=3`)).body.deliveries
  assert.equal(d.length, 3)
  assert.match(d[0].body, /m24/)
})

test('generic Disconnect: the source stops; its observations, identities, address book, kv state and the shadows it alone made go', async () => {
  const sid = 'partiful'
  const sc = ctx.sources.connect(jess.id, sid, { mode: 'x' })
  const alone = await ctx.identities.ingestContacts(jess, [
    { name: 'Alone Ana', ids: [{ kind: 'partifulUserId', value: 'p-ana' }, { kind: 'email', value: 'ana@x.test' }] },
    { name: 'Circled Cy', ids: [{ kind: 'partifulUserId', value: 'p-cy' }] },
    { name: 'Shared Sue', ids: [{ kind: 'partifulUserId', value: 'p-sue' }] },
    { name: 'Invited Ivy', ids: [{ kind: 'partifulUserId', value: 'p-ivy' }] },
  ], { sourceId: sid, observations: (p, c) => [{ kind: 'event', data: { title: `party with ${c.name}`, provider: 'partiful' }, dedupeKey: c.name }] })
  assert.equal(alone.created.length, 4)
  const id = n => alone.people.find(x => x.person.display_name === n).person.id
  ctx.circles.set(jess.id, id('Circled Cy'), [ctx.circles.list(jess.id)[0].id])
  ctx.identities.upsert(id('Shared Sue'), 'twitter', 'sue', { ownerId: jess.id, sourceId: 'tweets' })   // another source knows Sue
  ctx.people.invite(jess.id, { inviteeName: 'Ivy', shadowId: id('Invited Ivy') })
  ctx.identities.upsert(jess.id, 'partifulUserId', 'p-jess', { sourceId: sid })
  await ctx.observations.ingest(jess.id, sid, [{ kind: 'event', data: { title: 'my party', provider: 'partiful' } }], { sourceConfigId: sc.id })
  ctx.db.run('insert into contacts (owner_id, kind, value, name, created_at, source_id) values (?,?,?,?,?,?)', jess.id, 'email', 'ana@x.test', 'Ana', new Date().toISOString(), sid)
  ctx.db.kvSet(`${sid}:${jess.id}:cursor`, 'abc')
  ctx.db.kvSet(`${sid}:someone-else:cursor`, 'keep')

  const r = await j(`/api/manage/sources/${sc.id}`, { method: 'DELETE' })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.shadows, 1, 'only the shadow nothing else holds')
  assert.equal(ctx.sources.get(sc.id), undefined, 'the config (and any token in it) is gone')
  assert.equal(ctx.db.get('select count(*) c from observations where source_id = ?', sid).c, 0)
  assert.equal(ctx.db.get('select count(*) c from identities where source_id = ?', sid).c, 0)
  assert.equal(ctx.db.get('select count(*) c from contacts where source_id = ?', sid).c, 0)
  assert.equal(ctx.db.kvGet(`${sid}:${jess.id}:cursor`), undefined)
  assert.equal(ctx.db.kvGet(`${sid}:someone-else:cursor`), 'keep')
  assert.equal(ctx.db.get('select 1 from people where id = ?', id('Alone Ana')), undefined)
  const names = ctx.people.friendsOf(jess.id).map(f => f.display_name)
  for (const n of ['Circled Cy', 'Shared Sue', 'Invited Ivy']) assert.ok(names.includes(n), `${n} stays`)
  assert.ok(!names.includes('Alone Ana'))
})

test('Disconnect refuses the app\'s own source (it is the sign-in)', async () => {
  const sc = ctx.sources.connect(jess.id, 'opportuneApp', {})
  const r = await j(`/api/manage/sources/${sc.id}`, { method: 'DELETE' })
  assert.equal(r.status, 400)
  assert.ok(ctx.sources.get(sc.id))
})
