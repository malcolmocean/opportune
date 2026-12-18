// A home feed to look at: "Malcolm" with friends who have things on, a friend off opportune, a link prompt after a merge
// by email match, a "did you meet?", and a Partiful event that also came by mail (only one copy shows).
// Use its own database:  DB_PATH=/tmp/opportune-feed.db ANTHROPIC_API_KEY= node scripts/seed-feed.js
// Then run the node on that database and open the printed URL.
import { buildContext } from '../core/context.js'
import { manageUrl } from '../web/routes.js'

const ctx = await buildContext({ ...process.env, ANTHROPIC_API_KEY: '' })
const HOME = { lat: 37.7745, lng: -122.4365 }
const near = (m, dLat = 0.0009) => ({ lat: m.lat + dLat, lng: m.lng })
const person = (name, story = '') => {
  const p = ctx.people.all().find(x => x.display_name === name) || ctx.people.create({ displayName: name, tz: 'America/Los_Angeles' })
  ctx.people.update(p.id, { onboarding: { step: 'done' }, ...(story ? { story } : {}) })
  return ctx.people.get(p.id)
}
const befriend = (a, b, circle = 'seek') => { ctx.people.setRel(a.id, b.id, { tier: 'friend', circles: [circle] }); ctx.people.setRel(b.id, a.id, { tier: 'friend', circles: [circle] }) }
const iso = ms => new Date(Date.now() + ms).toISOString()

const me = person('Malcolm', 'Up for walks most evenings. Calls are great while driving.')
const eileen = person('Eileen'), sam = person('Sam'), ana = person('Ana'), theo = person('Theo')
befriend(me, eileen); befriend(me, sam, 'happy'); befriend(me, ana, 'maybe'); befriend(me, theo, 'happy')
ctx.people.addPlace(me.id, { name: 'home', ...HOME, radiusM: 120 })
ctx.people.addPlace(sam.id, { name: 'home', ...near(HOME, 0.004), radiusM: 120 })
await ctx.observations.ingest(me.id, 'manual', [{ kind: 'location', data: { ...HOME, placeName: 'home' } }])
await ctx.observations.ingest(sam.id, 'manual', [{ kind: 'location', data: { ...near(HOME, 0.004), placeName: 'home' } }, { kind: 'status', until: iso(2 * 3600e3), data: { porchlight: 'open', note: 'tea on the stoop' } }])
await ctx.observations.ingest(eileen.id, 'manual', [{ kind: 'callme', until: iso(40 * 60e3), data: { on: true, note: 'walking to the bart' } }])

// a Partiful event I go to, by mail and from Partiful: one copy shows
const sat = new Date(); sat.setDate(sat.getDate() + 2); sat.setHours(19, 0, 0, 0)
const party = { title: 'Rooftop dumplings', location: 'Mission', url: 'https://partiful.com/e/seedfeed1', attendees: [{ name: 'Theo', status: 'going' }, { name: 'Priya', status: 'going' }] }
const priya = ctx.identities.makeShadow(me, { name: 'Priya', sourceId: 'partiful' })
await ctx.observations.ingest(theo.id, 'manual', [{ kind: 'event', at: sat.toISOString(), until: iso(sat - Date.now() + 3 * 3600e3), dedupeKey: 'seed-feed-party', data: { ...party, attendees: [] } }])
await ctx.observations.ingest(me.id, 'gmailRsvp', [{ kind: 'event', at: sat.toISOString(), until: iso(sat - Date.now() + 3 * 3600e3), dedupeKey: 'seed-mail', data: { ...party, provider: 'partiful' } }])
await ctx.observations.ingest(me.id, 'partiful', [{ kind: 'event', at: sat.toISOString(), until: iso(sat - Date.now() + 3 * 3600e3), dedupeKey: 'partiful:seedfeed1', data: party }])

// a shadow from my contacts who joined and verified the same email: merged by match, so a link prompt for both
const dana = ctx.identities.makeShadow(me, { name: 'Dana K', sourceId: 'googleContacts' })
ctx.identities.upsert(dana.id, 'email', 'dana@example.com', { ownerId: me.id, sourceId: 'googleContacts' })
const danaReal = person('Dana')
ctx.identities.upsert(danaReal.id, 'email', 'dana@example.com', { verified: true })
ctx.identities.makeShadow(me, { name: 'Jo (neighbour)', sourceId: 'mapsSharing' })

// I said yes to a nudge two hours ago: "did you meet?"
const opp = await ctx.opportunities.add('dev', { kind: 'nearby', participants: [me.id, ana.id], primary: me.id, summary: 'Malcolm and Ana are 300 m apart right now.', dedupeKey: `seed-met-${Date.now()}` })
const nudgeFor = () => ctx.db.get('select n.id from nudges n join decisions d on d.id = n.decision_id where d.opportunity_id = ?', opp?.id)
for (let i = 0; i < 50 && opp && !nudgeFor(); i++) await new Promise(r => setTimeout(r, 20))   // the Judge runs in the background
const n = nudgeFor()
if (n) ctx.db.run(`update nudges set response = 'yes', responded_at = ? where id = ?`, iso(-2 * 3600e3), n.id)

// scheduled blocks (core/blocks.js): mine on the Schedule screen and Home; Sam's and Eileen's in my feed as "coming up"
const ymd = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(d)
const satDate = (() => { const d = new Date(); d.setDate(d.getDate() + ((6 - d.getDay() + 7) % 7 || 7)); return ymd(d) })()
for (const p of [me, sam, eileen]) ctx.db.run('delete from blocks where person_id = ?', p.id)
ctx.blocks.create(me.id, { kind: 'porchlight', days: [2], start: '19:00', end: '21:00', note: 'board games' })
ctx.blocks.create(me.id, { kind: 'callme', date: satDate, start: '10:00', end: '11:00', note: 'on the drive to Tahoe' }, { origin: 'agent' })
ctx.blocks.create(sam.id, { kind: 'porchlight', date: satDate, start: '14:00', end: '17:00', note: 'soup on the stove' })
ctx.blocks.create(eileen.id, { kind: 'callme', days: [0, 3], start: '18:30', end: '19:30' })

console.log(JSON.stringify({ me: me.id, app: manageUrl(ctx, me.id).replace('/web/manage', '/app'), dana: manageUrl(ctx, danaReal.id).replace('/web/manage', '/app') }, null, 2))
