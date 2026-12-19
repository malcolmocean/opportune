// The demo for Google's OAuth verification, end to end against a stand-in Google: what docs/google-verification tells
// Malcolm to put in the demo Google account (demo-data.json) really makes the app show what the shot list says, and the
// seed script (scripts/seed-google-demo.js) makes the second user's parts happen on cue.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { buildContext } from '../core/context.js'
import { DATA, start, plans, join, status, demoPerson, allowed } from '../scripts/seed-google-demo.js'
import { saveContact, WHICH } from '../sources/googleContacts/index.js'
import { addEvent } from '../sources/googleCalendar/index.js'
import { belief } from '../core/belief.js'

const HOUR = 3600e3
const isShadow = p => p?.onboarding?.step === 'shadow'
let ctx, dana, writes

// The demo Google account, as DEMO-ACCOUNT.md says to fill it: demo-data.json → Calendar and People API answers.
const at = (inDays, hhmm) => { const d = new Date(Date.now() + inDays * 24 * HOUR); const [h, m] = hhmm.split(':').map(Number); d.setHours(h, m, 0, 0); return d.toISOString() }
const calendarItems = () => DATA.calendar.map((e, i) => {
  const [s, u] = e.key === 'now' ? [new Date(Date.now() - HOUR).toISOString(), new Date(Date.now() + 2 * HOUR).toISOString()] : [at(e.inDays, e.start), at(e.inDays, e.end)]
  return { id: `ev${i}`, status: 'confirmed', summary: e.title, location: e.location, start: { dateTime: s }, end: { dateTime: u }, htmlLink: `https://calendar.google.com/e/ev${i}` }
})
const connections = () => DATA.contacts.map((c, i) => ({
  resourceName: `people/c${i}`, names: [{ displayName: c.name }],
  emailAddresses: c.email ? [{ value: c.email }] : [], phoneNumbers: c.phone ? [{ value: c.phone, canonicalForm: c.phone.replace(/[^+\d]/g, '') }] : [],
  memberships: [{ contactGroupMembership: { contactGroupResourceName: 'contactGroups/myContacts' } }, ...(c.starred ? [{ contactGroupMembership: { contactGroupResourceName: 'contactGroups/starred' } }] : []), ...(c.label ? [{ contactGroupMembership: { contactGroupResourceName: 'contactGroups/5f2a9c' } }] : [])],
}))
const fakeGoogle = async (_personId, url, { method = 'GET', body } = {}) => {
  const u = new URL(url)
  if (method !== 'GET') { writes.push({ method, path: u.pathname, body }); return u.pathname.endsWith('people:createContact') ? { resourceName: 'people/c900' } : { id: 'new1', htmlLink: 'https://calendar.google.com/e/new1' } }
  if (u.pathname.endsWith('/calendarList')) return { items: [{ id: 'primary', summary: 'Dana Demo', primary: true, selected: true, timeZone: 'America/Los_Angeles' }] }
  if (u.pathname.endsWith('/events')) return { items: calendarItems() }
  if (u.pathname.endsWith('/people/me/connections')) return { connections: connections() }
  throw new Error(`no stand-in for ${u.pathname}`)
}

before(async () => {
  ctx = await buildContext({ ...process.env, ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '', NODE_URL: 'http://node.test' }, { dbPath: ':memory:' })
  ctx.google.api = fakeGoogle
  writes = []
})

test('the seed runs on staging and on this machine, not on production', () => {
  const on = url => ({ people: { nodeUrl: url } })
  assert.equal(allowed(on('https://staging.opportune.club'), {}), true)
  assert.equal(allowed(on('http://localhost:3400'), {}), true)
  assert.equal(allowed(on('https://opportune.club'), {}), false)
  assert.equal(allowed(on('https://opportune.club'), { GOOGLE_DEMO_SEED: '1' }), true)
})

test('start: the friend is on opportune with call me on, and there is one invite link; again → the same friend and link', async () => {
  const a = await start(ctx)
  assert.equal(a.friend.display_name, DATA.friend.name)
  assert.match(a.invite.url, /^http:\/\/node\.test\/i\/.+/)
  const b = await start(ctx)
  assert.equal(b.friend.id, a.friend.id)
  assert.equal(b.invite.code, a.invite.code)
  assert.equal(ctx.people.all().filter(p => p.display_name === DATA.friend.name).length, 1)
  assert.equal((await plans(ctx)).ok, false, 'nobody joined yet')

  // the demo person signs in with Google through the invite link (web/google.js signIn does these two)
  dana = ctx.people.create({ displayName: DATA.demoAccount.name, tz: 'America/Los_Angeles' })
  ctx.people.update(dana.id, { onboarding: { step: 'done', via: 'google' }, policy: { quietHours: { start: 0, end: 0 } } })   // no quiet hours: the nudges must not wait when the tests run at night
  ctx.people.acceptInvite(a.invite.code, dana.id)
  assert.equal(demoPerson(ctx).id, dana.id)
  assert.equal((await start(ctx)).invite, null, 'the invite is used: no new one while the demo person is there')
  const early = await plans(ctx)
  assert.equal(early.ok, false)
  assert.match(early.missing[0], /"Board games night" is not read yet/)
  assert.match((await join(ctx)).missing[0], /not in Dana Demo's People yet/)
})

test('Connect Google: the demo account\'s calendar and contacts show in the app as the shot list says', async () => {
  ctx.sources.connect(dana.id, 'googleCalendar', {})
  ctx.sources.connect(dana.id, 'googleContacts', { which: WHICH[0] })
  await ctx.sources.pollDue()
  const me = ctx.people.get(dana.id)
  // Contacts: starred and labelled ones are people "not on opportune"; the plain one is not
  const shadows = ctx.people.connections(dana.id).filter(isShadow).map(p => p.display_name).sort()
  assert.deepEqual(shadows, ['Jo Alvarez', 'Priya Nair', 'Sam Rivera'])
  // Calendar: all four events are read; the one that starts with "porchlight" is a block on the Schedule screen
  const titles = ctx.observations.recent(dana.id, { kinds: ['event'], limit: 50 }).map(o => o.data.title).sort()
  assert.deepEqual(titles, DATA.calendar.map(e => e.title).sort())
  const occ = ctx.blocks.occurrences(dana.id).find(o => o.kind === 'porchlight')
  assert.ok(occ, 'the porchlight event is a porchlight block')
  assert.equal(occ.origin, 'calendar')
  assert.equal(occ.note, 'tea on the porch')
  // busy now: the home screen's calendar fact
  assert.match(belief(ctx, me).facts.find(f => f.key === 'calendar').value, /^at Deep work until /)
  assert.deepEqual(status(ctx).notOnOpportune.sort(), shadows)
})

test('plans: the friend has the same event → "both going"; and a nudge to say yes to, for "Add to Google Calendar"', async () => {
  const r = await plans(ctx)
  assert.equal(r.ok, true, JSON.stringify(r.missing))
  const opp = ctx.db.all('select * from opportunities where kind = ?', 'coAttendance').find(o => o.participants.includes(dana.id))
  assert.ok(opp, 'a co-attendance chance with the demo person in it')
  assert.match(opp.summary, /Eileen Park/); assert.match(opp.summary, /Board games night/)
  const nudges = ctx.db.all('select text, actions from nudges where person_id = ?', dana.id)
  assert.ok(nudges.some(n => /Board games night/.test(n.text)), 'the demo person is told')
  const plan = nudges.find(n => n.text === DATA.planNudge.text)
  assert.ok(plan && JSON.parse(plan.actions).some(a => a.key === 'yes'))
  const again = await plans(ctx)
  assert.equal(again.ok, true)
  assert.equal(ctx.db.all('select 1 from nudges where person_id = ? and text = ?', dana.id, DATA.planNudge.text).length, 1, 'no second copy')
  // the write the video shows next: one event, no guests, no invitation mail
  await addEvent(ctx, dana.id, { title: 'Walk with Eileen at Dolores Park', start: new Date(Date.now() + 24 * HOUR).toISOString() })
  assert.deepEqual(writes.at(-1).body.attendees, [])
})

test('join: the starred contact joins → no longer "not on opportune", and the feed asks to link', async () => {
  const sam = DATA.contacts.find(c => c.joins)
  const r = await join(ctx)
  assert.equal(r.ok, true, JSON.stringify(r.missing))
  assert.deepEqual(ctx.people.connections(dana.id).filter(isShadow).map(p => p.display_name).sort(), ['Jo Alvarez', 'Priya Nair'])
  assert.ok(ctx.people.rel(dana.id, r.joiner.id), 'the member took the shadow\'s place among the demo person\'s people')
  assert.ok(ctx.db.all('select * from opportunities where kind = ?', 'contactJoined').some(o => o.participants.includes(r.joiner.id) && o.summary.includes(sam.name)))
  assert.ok(ctx.links.pending(dana.id).some(l => l.with.id === r.joiner.id), 'the feed has the link card')
  assert.equal((await join(ctx)).did[0], `${sam.name} had joined already`)
  assert.equal(demoPerson(ctx).id, dana.id, 'the joiner is not mistaken for the demo person')
})

test('Save to my Google contacts on the friend: a new contact with their name and, while call me is on, their phone', async () => {
  const friend = ctx.people.all().find(p => p.display_name === DATA.friend.name)
  const r = await saveContact(ctx, ctx.people.get(dana.id), friend.id)
  assert.equal(r.created, true)
  const w = writes.at(-1)
  assert.equal(w.path, '/v1/people:createContact')
  assert.deepEqual(w.body.names, [{ unstructuredName: DATA.friend.name }])
  assert.deepEqual(w.body.phoneNumbers, [{ value: DATA.friend.phone }])
})

test('the kit page (docs/google-verification/index.html) names every contact, event and the friend of demo-data.json, and the scopes the code asks for', async () => {
  const { readFileSync } = await import('node:fs')
  const { SERVICES } = await import('../core/google.js')
  const kit = readFileSync(new URL('../docs/google-verification/index.html', import.meta.url), 'utf8')
  for (const c of DATA.contacts) { assert.ok(kit.includes(c.name), c.name); if (c.email) assert.ok(kit.includes(c.email), c.email) }
  for (const e of DATA.calendar) assert.ok(kit.includes(e.title), e.title)
  assert.ok(kit.includes(DATA.friend.name) && kit.includes(DATA.demoAccount.name))
  // the first submission is Calendar and Contacts: each of their scopes has a justification; Gmail's is not asked for
  for (const scope of [...SERVICES.calendar.scopes, ...SERVICES.contacts.scopes]) assert.ok(kit.includes(`…/auth/${scope.split('/auth/')[1]} <button`), scope)
})
