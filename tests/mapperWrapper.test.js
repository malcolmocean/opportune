import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildContext } from '../core/context.js'
import { SOURCE_ID, toContact } from '../sources/mapperWrapper/index.js'
import { resolveContact } from '../sources/mapsSharing/index.js'

const HOME = { lat: 37.7745, lng: -122.4365 }

async function setup() {
  const ctx = await buildContext({ ...process.env, ANTHROPIC_API_KEY: '' }, { dbPath: ':memory:' })
  const mal = ctx.people.create({ displayName: 'Malcolm' })
  ctx.people.update(mal.id, { onboarding: { step: 'done' } })
  ctx.people.addPlace(mal.id, { name: 'home', ...HOME, radiusM: 120 })
  const jess = ctx.people.create({ displayName: 'Jess' })
  ctx.people.setRel(mal.id, jess.id, { tier: 'friend', circles: ['seek'] })
  const sc = ctx.sources.connect(mal.id, SOURCE_ID, {})
  return { ctx, mal, jess, sc }
}

// shaped like MapperWrapper's fetchLocations() people
const person = (id, fullName, pt, ts, extra = {}) => ({
  id, photoUrl: `https://example.com/${id}.jpg`, fullName, nickname: fullName.split(' ')[0], isSelf: false,
  latitude: pt.lat, longitude: pt.lng, timestampMs: ts, accuracyMeters: 15, address: '1 Some St', countryCode: 'US',
  batteryCharging: true, batteryLevel: 64, ...extra,
})
const self = (pt, ts) => ({ id: 'self', photoUrl: null, fullName: 'You', nickname: 'You', isSelf: true, latitude: pt.lat, longitude: pt.lng, timestampMs: ts, accuracyMeters: 10, batteryCharging: null, batteryLevel: null })
const body = people => ({ source: 'mapperwrapper', profile: 'default', at: new Date().toISOString(), people })

test('a push ingests contacts under their people and the self fix under the owner, deduped on repeat', async () => {
  const { ctx, mal, jess, sc } = await setup()
  const ts = Date.now() - 60e3
  const payload = body([self(HOME, ts), person('g1', 'Jess', HOME, ts), person('g2', 'Sam Who', { lat: 1, lng: 2 }, ts)])

  const inserted = await ctx.sources.ingest(SOURCE_ID, sc.token, payload)
  assert.equal(inserted.length, 1, 'the owner fix is what core ingests')
  const own = ctx.observations.latest(mal.id, 'location')
  assert.equal(own.source_id, SOURCE_ID)
  assert.equal(own.data.placeName, 'home')

  assert.equal(ctx.observations.latest(jess.id, 'location'), undefined, 'Malcolm\'s Maps view of Jess is his only')
  const j = ctx.observations.latest(jess.id, 'location', { viewer: mal.id })
  assert.equal(j.owner_id, mal.id)
  assert.equal(j.source_id, SOURCE_ID)
  assert.equal(j.data.battery, 64)
  assert.equal(j.data.charging, true)
  assert.equal(j.at, new Date(ts).toISOString())

  const sam = resolveContact(ctx, mal, { id: 'g2', fullName: 'Sam Who' })
  assert.equal(sam.created, false, 'shadow person made on first push, remembered by google id')
  assert.equal(ctx.observations.latest(sam.person.id, 'location', { viewer: mal.id }).data.lat, 1)

  assert.equal((await ctx.sources.ingest(SOURCE_ID, sc.token, payload)).length, 0, 'same fix twice is skipped')
})

test('bad token is rejected; empty or odd bodies ingest nothing', async () => {
  const { ctx, sc } = await setup()
  await assert.rejects(ctx.sources.ingest(SOURCE_ID, 'nope', body([])), /bad token/)
  assert.equal((await ctx.sources.ingest(SOURCE_ID, sc.token, {})).length, 0)
  assert.equal((await ctx.sources.ingest(SOURCE_ID, sc.token, body([person('g3', 'No Fix', { lat: null, lng: null }, null)]))).length, 0)
})

test('toContact maps MapperWrapper fields to the mapsSharing contact shape', () => {
  const c = toContact(person('g1', 'Jess Q', HOME, 5))
  assert.deepEqual(
    { id: c.id, lat: c.lat, lng: c.lng, acc: c.acc, timestamp: c.timestamp, pictureUrl: c.pictureUrl, battery: c.battery, charging: c.charging, isSelf: c.isSelf },
    { id: 'g1', lat: HOME.lat, lng: HOME.lng, acc: 15, timestamp: 5, pictureUrl: 'https://example.com/g1.jpg', battery: 64, charging: true, isSelf: false },
  )
})

test('the owner\'s own phone (isSelf) is the owner\'s location; an older self fix never moves them back in time', async () => {
  const { ctx, mal, sc } = await setup()
  const t1 = Date.now() - 10 * 60e3
  await ctx.sources.ingest(SOURCE_ID, sc.token, body([self(HOME, t1)]))
  const first = ctx.observations.latest(mal.id, 'location')
  assert.equal(first.at, new Date(t1).toISOString())
  assert.equal(first.source_id, SOURCE_ID)
  assert.equal(first.owner_id, null, 'the owner\'s own data is not owner-scoped')

  // the phone app reports a newer fix; then Google's own-location report, older than that, arrives
  await ctx.observations.ingest(mal.id, 'locationPost', [{ kind: 'location', at: new Date(t1 + 5 * 60e3).toISOString(), data: { lat: 1, lng: 1 } }])
  assert.equal((await ctx.sources.ingest(SOURCE_ID, sc.token, body([self({ lat: 2, lng: 2 }, t1 + 2 * 60e3)]))).length, 0)
  assert.equal(ctx.observations.latest(mal.id, 'location').data.lat, 1)
  // a newer self fix lands
  assert.equal((await ctx.sources.ingest(SOURCE_ID, sc.token, body([self({ lat: 3, lng: 3 }, t1 + 8 * 60e3)]))).length, 1)
  assert.equal(ctx.observations.latest(mal.id, 'location').data.lat, 3)
})
