// Google: OAuth connect per service (one trip for all, or only some), sign-in with Google, sealed tokens and refresh,
// the three sources (Calendar read, Contacts → address book + shadows, Gmail → the gmailRsvp parsers), the read-only
// connect and the two writes that need a write scope (calendar event, save contact), disconnect (deletes what came in;
// revokes when nothing is left), and the not-set-up state.
// Google itself is a stub on globalThis.fetch.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { buildContext } from '../core/context.js'
import { mountWeb, manageUrl } from '../web/routes.js'
import { mountGoogle } from '../web/google.js'
import { seal, open } from '../core/secrets.js'
import { SERVICES } from '../core/google.js'
import calendar, { addEvent } from '../sources/googleCalendar/index.js'
import contacts from '../sources/googleContacts/index.js'
import gmail from '../sources/googleGmail/index.js'

const realFetch = globalThis.fetch
const KEY = Buffer.alloc(32, 7).toString('base64')
const ENV = { ...process.env, ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '', NODE_URL: 'http://node.test', GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'csecret', TOKEN_KEY: KEY }
const ALL_SCOPES = ['openid', 'email', 'profile', ...Object.values(SERVICES).flatMap(s => s.scopes)]
const scopesFor = keys => ['openid', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile', ...keys.flatMap(k => SERVICES[k].scopes)].join(' ')
const idToken = claims => `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`

let ctx, server, base, jess, token, calls, google
const j = async (path, { method = 'GET', body, auth = true } = {}) => {
  const r = await realFetch(`${base}${path}`, { method, redirect: 'manual', headers: { ...(auth ? { 'x-manage-token': token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
  const text = await r.text()
  let json = null; try { json = JSON.parse(text) } catch {}
  return { status: r.status, body: json, location: r.headers.get('location') }
}
// One round trip to Google: ask for the URL, "consent", come back to the callback with the code.
const roundTrip = async (startPath, startBody, { scope, claims, refresh = 'r-tok', auth = true } = {}) => {
  const s = await j(startPath, { method: 'POST', body: startBody, auth })
  assert.equal(s.status, 200, JSON.stringify(s.body))
  const u = new URL(s.body.url)
  google.token = { access_token: 'a-tok', expires_in: 3600, scope, id_token: idToken(claims), ...(refresh ? { refresh_token: refresh } : {}) }
  return { url: u, back: await j(`/auth/google/callback?code=c0de&state=${u.searchParams.get('state')}`, { auth: false }) }
}
const claimPerson = loc => {
  const code = new URL(loc, 'http://x').searchParams.get('claim')
  const rec = ctx.db.kvGet(`applink:${code}`)
  return ctx.people.get(ctx.sources.get(rec.id).person_id)
}
const errOf = loc => new URL(loc, 'http://x').searchParams.get('google_error') || ''
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

before(async () => {
  ctx = await buildContext(ENV, { dbPath: ':memory:' })
  const app = express()
  app.use(express.json())
  await mountWeb(app, ctx)
  mountGoogle(app, ctx)
  await new Promise(r => { server = app.listen(0, r) })
  base = `http://127.0.0.1:${server.address().port}`
  jess = ctx.people.create({ displayName: 'Jess' })
  ctx.people.update(jess.id, { onboarding: { step: 'done' } })
  token = new URL(manageUrl(ctx, jess.id)).searchParams.get('token')
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url))
    if (u.hostname === '127.0.0.1') return realFetch(url, init)
    const form = typeof init.body === 'string' && !init.headers?.['content-type']?.includes('json') ? Object.fromEntries(new URLSearchParams(init.body)) : null
    calls.push({ url: u, method: init.method || 'GET', auth: init.headers?.authorization || null, form, body: init.body && !form ? JSON.parse(init.body) : null })
    if (u.href === 'https://oauth2.googleapis.com/token') {
      if (form.grant_type === 'authorization_code') return json(google.token)
      if (google.refreshError) return json({ error: google.refreshError, error_description: 'Token has been expired or revoked.' }, 400)
      return json({ access_token: 'a-tok-2', expires_in: 3600, scope: google.token?.scope })
    }
    if (u.href.startsWith('https://oauth2.googleapis.com/revoke')) return json({})
    const handler = google.api[`${init.method || 'GET'} ${u.origin}${u.pathname}`]
    if (!handler) return json({ error: { message: `no stub for ${u.pathname}` } }, 404)
    return json(handler(u, init.body ? JSON.parse(init.body) : null))
  }
})
after(() => { server.close(); globalThis.fetch = realFetch })
beforeEach(() => { calls = []; google = { api: {} } })

test('secrets: sealed values open again, are not plain text, and need TOKEN_KEY', () => {
  const s = seal(ENV, 'refresh-123')
  assert.match(s, /^v1:/)
  assert.ok(!s.includes('refresh-123'))
  assert.equal(open(ENV, s), 'refresh-123')
  assert.throws(() => seal({}, 'x'), /TOKEN_KEY/)
  assert.throws(() => open({ TOKEN_KEY: Buffer.alloc(32, 1).toString('base64') }, s))   // another key can't open it
})

test('the three Google sources load as plugins, each its own source', () => {
  for (const id of ['googleCalendar', 'googleContacts', 'googleGmail']) assert.equal(ctx.plugins.sources[id]?.id, id)
  assert.deepEqual([calendar.google, contacts.google, gmail.google], ['calendar', 'contacts', 'gmail'])
})

test('a connect asks for read-only scopes; grants from before still connect and can write; half a grant does not connect', async () => {
  const A = 'https://www.googleapis.com/auth/'
  const read = [`${A}calendar.events.readonly`, `${A}calendar.calendarlist.readonly`]
  assert.deepEqual(SERVICES.calendar.scopes, read)
  assert.deepEqual(SERVICES.contacts.scopes, [`${A}contacts.readonly`])
  assert.deepEqual(Object.values(SERVICES).map(x => x.access), ['read only', 'read only', 'read only'])
  const p = ctx.people.create({ displayName: 'Old Grant' })
  const asked = new URL(ctx.google.authUrl({ mode: 'connect', personId: p.id, services: ['calendar', 'contacts'] })).searchParams.get('scope').split(' ')
  assert.deepEqual(asked, ['openid', 'email', 'profile', ...read, `${A}contacts.readonly`])
  for (const w of [...SERVICES.calendar.write, ...SERVICES.contacts.write]) assert.ok(!asked.includes(w), `${w} is never asked for at connect`)
  assert.deepEqual([SERVICES.calendar.writeScope, SERVICES.contacts.writeScope, SERVICES.gmail.writeScope], [`${A}calendar.events.owned`, `${A}contacts`, undefined])
  assert.throws(() => ctx.google.authUrl({ mode: 'connect', personId: p.id, services: ['calendar', 'contacts'], write: true }), /one Google service that can write/)
  assert.throws(() => ctx.google.authUrl({ mode: 'connect', personId: p.id, services: ['gmail'], write: true }), /one Google service that can write/)
  const G = ctx.google
  assert.deepEqual(G.grantedServices(read), ['calendar'])
  assert.deepEqual(G.grantedServices([...read, `${A}calendar.events.owned`]), ['calendar'], 'the grant of 18 December 2026')
  assert.deepEqual(G.grantedServices([`${A}calendar.events`, `${A}calendar.calendarlist.readonly`]), ['calendar'], 'the grant from before that')
  assert.deepEqual(G.grantedServices([`${A}calendar.events.readonly`]), [], 'the calendar list left unticked: not connected')
  assert.deepEqual(G.grantedServices([`${A}calendar.events.readonly`, `${A}calendar.events.owned`]), [])
  assert.deepEqual(G.grantedServices([`${A}calendar.events`]), [])
  assert.deepEqual(G.grantedServices([`${A}contacts.readonly`]), ['contacts'])
  assert.deepEqual(G.grantedServices([`${A}contacts`]), ['contacts'], 'the read and write grant from before')
  // canWrite: only a grant that holds a write scope of that service
  const key = `google:acct:${p.id}`
  const grant = scope => G.saveAccount(p.id, { access_token: 'old-a', refresh_token: 'old-r', expires_in: 3600, scope: `openid ${scope}` }, { sub: 'g-old', email: 'old@example.com' })
  assert.equal(G.canWrite(p.id, 'calendar'), false, 'no Google account')
  grant(`${read.join(' ')} ${A}contacts.readonly`)
  assert.deepEqual(['calendar', 'contacts', 'gmail'].map(k => G.canWrite(p.id, k)), [false, false, false], 'what a connect gives')
  for (const w of SERVICES.calendar.write) { grant(`${read.join(' ')} ${w}`); assert.deepEqual([G.canWrite(p.id, 'calendar'), G.canWrite(p.id, 'contacts')], [true, false], w) }
  grant(`${read.join(' ')} ${A}contacts`)
  assert.deepEqual([G.canWrite(p.id, 'calendar'), G.canWrite(p.id, 'contacts')], [false, true])
  // a person who connected before: the source stays on, nothing asks them to connect again, and both calls go out with their token
  grant(`${A}calendar.events ${A}calendar.calendarlist.readonly`)
  ctx.sources.connect(p.id, 'googleCalendar', {})
  assert.deepEqual(G.serviceGrant(p.id, 'calendar'), { granted: true, revoked: false })
  assert.equal(G.canWrite(p.id, 'calendar'), true)
  google.api['GET https://www.googleapis.com/calendar/v3/users/me/calendarList'] = () => ({ items: [{ id: 'primary', primary: true, selected: true }] })
  google.api['GET https://www.googleapis.com/calendar/v3/calendars/primary/events'] = () => ({ items: [{ id: 'e1', summary: 'Lunch', start: { dateTime: '2026-12-20T20:00:00Z' }, end: { dateTime: '2026-12-20T21:00:00Z' } }] })
  google.api['POST https://www.googleapis.com/calendar/v3/calendars/primary/events'] = () => ({ id: 'n1', htmlLink: null })
  assert.equal((await calendar.poll(ctx, ctx.people.get(p.id), {})).length, 1)
  assert.equal((await addEvent(ctx, p.id, { title: 'Walk', start: '2026-12-21T18:00:00Z' })).id, 'n1')
  assert.ok(calls.filter(c => c.url.hostname === 'www.googleapis.com').every(c => c.auth === 'Bearer old-a'))
  // only the three calls the scopes cover: calendarList.list, events.list, events.insert on primary
  assert.deepEqual(calls.filter(c => c.url.hostname === 'www.googleapis.com').map(c => `${c.method} ${c.url.pathname}`), ['GET /calendar/v3/users/me/calendarList', 'GET /calendar/v3/calendars/primary/events', 'POST /calendar/v3/calendars/primary/events'])
  // Google took the grant back: no write
  ctx.db.kvSet(key, { ...ctx.db.kvGet(key), revoked: true })
  assert.equal(G.canWrite(p.id, 'calendar'), false)
  ctx.sources.disconnect(p.id, ctx.sources.forPerson(p.id)[0].id)
  ctx.db.kvSet(key, null)
})

test('config: public, lists the services; the generic setup form refuses a Google source that is not connected', async () => {
  const c = await j('/app/google/config', { auth: false })
  assert.equal(c.body.enabled, true)
  assert.deepEqual(c.body.services.map(s => s.key), ['calendar', 'contacts', 'gmail'])
  assert.equal(c.body.services.find(s => s.key === 'gmail').access, 'read only')
  const r = await j('/api/manage/sources', { method: 'POST', body: { sourceId: 'googleCalendar', config: {} } })
  assert.equal(r.status, 400)
  assert.match(r.body.error, /Google/)
})

test('not set up: config says what is missing in plain names, and connect/sign-in answer 503', async () => {
  const bare = await buildContext({ ...ENV, GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '', TOKEN_KEY: '' }, { dbPath: ':memory:' })
  const app = express(); app.use(express.json()); await mountWeb(app, bare); mountGoogle(app, bare)
  const srv = await new Promise(r => { const s = app.listen(0, () => r(s)) })
  const b = `http://127.0.0.1:${srv.address().port}`
  try {
    const c = await (await realFetch(`${b}/app/google/config`)).json()
    assert.equal(c.enabled, false)
    assert.deepEqual(c.missing, ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'TOKEN_KEY'])
    const p = bare.people.create({ displayName: 'P' }); bare.people.update(p.id, { onboarding: { step: 'done' } })
    const t = new URL(manageUrl(bare, p.id)).searchParams.get('token')
    const r = await realFetch(`${b}/api/app/google/connect`, { method: 'POST', headers: { 'x-manage-token': t, 'content-type': 'application/json' }, body: JSON.stringify({ services: ['calendar'] }) })
    assert.equal(r.status, 503)
    assert.match((await r.json()).error, /not set up/)
    assert.equal((await realFetch(`${b}/app/google/signin`, { method: 'POST' })).status, 503)
  } finally { srv.close() }
})

test('connect: one trip asks for every scope with incremental auth; only the services Google granted connect', async () => {
  const { url, back } = await roundTrip('/api/app/google/connect', { services: ['calendar', 'contacts', 'gmail'] }, {
    scope: scopesFor(['calendar', 'gmail']),   // contacts' box left unticked on Google's page
    claims: { sub: 'g-jess', email: 'Jess@Gmail.com', email_verified: true, name: 'Jess Doe', picture: 'https://lh3.googleusercontent.com/jess' },
  })
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
  assert.equal(url.searchParams.get('include_granted_scopes'), 'true')
  assert.equal(url.searchParams.get('access_type'), 'offline')
  assert.equal(url.searchParams.get('redirect_uri'), 'http://node.test/auth/google/callback')
  assert.deepEqual(url.searchParams.get('scope').split(' ').sort(), [...ALL_SCOPES].sort())
  assert.equal(back.status, 302)
  assert.equal(back.location, '/app?google=calendar%2Cgmail&google_missed=contacts#sources')
  const ex = calls.find(c => c.form?.grant_type === 'authorization_code')
  assert.equal(ex.form.client_secret, 'csecret')
  assert.equal(ex.form.redirect_uri, 'http://node.test/auth/google/callback')

  const on = ctx.sources.forPerson(jess.id).filter(s => s.enabled).map(s => s.source_id).sort()
  assert.deepEqual(on, ['googleCalendar', 'googleGmail'])
  // tokens sealed at rest, never echoed to the browser
  const raw = JSON.stringify(ctx.db.kvGet(`google:acct:${jess.id}`))
  assert.ok(!raw.includes('r-tok') && !raw.includes('a-tok'))
  const st = await j('/api/app/google')
  assert.ok(!JSON.stringify(st.body).includes('tok'))
  assert.equal(st.body.account.email, 'Jess@Gmail.com')
  assert.deepEqual(st.body.services.map(s => [s.key, s.connected]), [['calendar', true], ['contacts', false], ['gmail', true]])
  // the Google account is a verified identity, the verified email too; the picture becomes the avatar
  assert.equal(ctx.people.identify('google', 'g-jess')?.id, jess.id)
  assert.equal(ctx.people.identify('email', 'jess@gmail.com')?.id, jess.id)
  assert.equal(ctx.people.get(jess.id).avatar_url, 'https://lh3.googleusercontent.com/jess')
})

test('a state is good once; a refused consent says so plainly', async () => {
  const s = await j('/api/app/google/connect', { method: 'POST', body: { services: ['contacts'] } })
  const state = new URL(s.body.url).searchParams.get('state')
  const no = await j(`/auth/google/callback?error=access_denied&state=${state}`, { auth: false })
  assert.match(errOf(no.location), /You said no/)
  const again = await j(`/auth/google/callback?code=x&state=${state}`, { auth: false })
  assert.match(errOf(again.location), /expired or was already used/)
})

test('adding a service later keeps the others; the access token refreshes; a revoked grant says "connect again"', async () => {
  const { back } = await roundTrip('/api/app/google/connect', { services: ['contacts'] }, { scope: scopesFor(['calendar', 'contacts', 'gmail']), claims: { sub: 'g-jess', email: 'Jess@Gmail.com', email_verified: true } })
  assert.equal(back.location, '/app?google=contacts#sources')
  assert.deepEqual(ctx.sources.forPerson(jess.id).filter(s => s.enabled).map(s => s.source_id).sort(), ['googleCalendar', 'googleContacts', 'googleGmail'])
  assert.deepEqual(ctx.sources.forPerson(jess.id).find(s => s.source_id === 'googleContacts').config, { which: 'Starred and labelled contacts' })

  const acct = ctx.db.kvGet(`google:acct:${jess.id}`)
  ctx.db.kvSet(`google:acct:${jess.id}`, { ...acct, expiresAt: 0 })
  assert.equal(await ctx.google.accessToken(jess.id), 'a-tok-2')
  assert.equal(calls.find(c => c.form?.grant_type === 'refresh_token').form.refresh_token, 'r-tok')
  assert.equal(await ctx.google.accessToken(jess.id), 'a-tok-2')   // cached now
  assert.equal(calls.filter(c => c.form?.grant_type === 'refresh_token').length, 1)

  ctx.db.kvSet(`google:acct:${jess.id}`, { ...ctx.db.kvGet(`google:acct:${jess.id}`), expiresAt: 0 })
  google.refreshError = 'invalid_grant'
  await assert.rejects(ctx.google.accessToken(jess.id), /Connect Google again/)
  assert.equal(ctx.google.account(jess.id).revoked, true)
  // connecting again clears it
  await roundTrip('/api/app/google/connect', { services: ['calendar'] }, { scope: scopesFor(['calendar', 'contacts', 'gmail']), claims: { sub: 'g-jess', email: 'Jess@Gmail.com', email_verified: true } })
  assert.equal(ctx.google.account(jess.id).revoked, false)
})

test('calendar: selected calendars → event observations; declined is not busy; all-day uses the calendar\'s zone', async () => {
  google.api['GET https://www.googleapis.com/calendar/v3/users/me/calendarList'] = () => ({ items: [
    { id: 'jess@gmail.com', summary: 'Jess', primary: true, selected: true, timeZone: 'America/Los_Angeles' },
    { id: 'hidden@group', summary: 'Hidden', selected: false },
  ] })
  google.api['GET https://www.googleapis.com/calendar/v3/calendars/jess%40gmail.com/events'] = u => {
    assert.equal(u.searchParams.get('singleEvents'), 'true')
    return { items: [
      { id: 'e1', status: 'confirmed', summary: 'Dinner at Nopa', location: 'Nopa', start: { dateTime: '2026-12-20T19:00:00-08:00' }, end: { dateTime: '2026-12-20T21:00:00-08:00' },
        attendees: [{ email: 'jess@gmail.com', self: true, responseStatus: 'accepted' }, { email: 'bob@example.com', displayName: 'Bob Li', responseStatus: 'tentative' }, { email: 'room@resource', resource: true }] },
      { id: 'e2', status: 'confirmed', summary: 'Party', start: { dateTime: '2026-12-21T20:00:00-08:00' }, end: { dateTime: '2026-12-21T23:00:00-08:00' }, attendees: [{ email: 'jess@gmail.com', self: true, responseStatus: 'declined' }] },
      { id: 'e3', status: 'confirmed', summary: 'Trip', start: { date: '2026-12-24' }, end: { date: '2026-12-26' }, transparency: 'transparent' },
      { id: 'e4', status: 'cancelled' },
    ] }
  }
  const obs = await calendar.poll(ctx, ctx.people.get(jess.id), {})
  assert.equal(obs.length, 3)
  const [dinner, party, trip] = obs
  assert.equal(dinner.at, '2026-12-21T03:00:00.000Z')
  assert.equal(dinner.dedupeKey, 'jess@gmail.com:e1')
  assert.deepEqual(dinner.data.attendees.map(a => a.email), ['jess@gmail.com', 'bob@example.com'])
  assert.equal(dinner.data.busy, true)
  assert.equal(dinner.data.rsvpStatus, 'going')
  assert.equal(party.data.busy, false)
  assert.equal(party.data.rsvpStatus, 'declined')
  assert.equal(trip.data.allDay, true)
  assert.equal(trip.at, '2026-12-24T08:00:00.000Z')
  assert.equal(trip.data.busy, false)
  assert.ok(calls.every(c => c.auth === 'Bearer a-tok'))
})

test('a read-only grant (what a connect gives): the two write routes answer 403 and nothing goes to Google; the app is told (canWrite, googleWrite)', async () => {
  google.api['POST https://www.googleapis.com/calendar/v3/calendars/primary/events'] = () => ({ id: 'never' })
  google.api['POST https://people.googleapis.com/v1/people:createContact'] = () => ({ resourceName: 'people/never' })
  assert.deepEqual(['calendar', 'contacts'].map(k => ctx.google.canWrite(jess.id, k)), [false, false])
  const cal = await j('/api/app/google/calendar/events', { method: 'POST', body: { title: 'Walk with Eileen', start: '2026-12-20T18:00:00.000Z' } })
  assert.equal(cal.status, 403)
  assert.deepEqual(cal.body, { error: 'opportune can read your Google Calendar but has no permission to change it', readOnly: true })
  const con = await j('/api/app/google/contacts/save', { method: 'POST', body: { friendId: 'anyone' } })
  assert.equal(con.status, 403)
  assert.match(con.body.error, /can read your Google Contacts but has no permission to change it/)
  assert.equal(calls.length, 0, 'no call to Google')
  const st = (await j('/api/app/google')).body.services
  assert.deepEqual(st.map(s => [s.key, s.access, s.canWrite]), [['calendar', 'read only', false], ['contacts', 'read only', false], ['gmail', 'read only', false]])
  // the rows the app draws its buttons from (web/app.js googleCanWrite)
  const rows = (await j('/api/manage/me')).body.sources.connected
  assert.deepEqual(['googleCalendar', 'googleContacts', 'googleGmail'].map(id => rows.find(r => r.sourceId === id).googleWrite), [false, false, false])
})

test('the write scope is asked for at the first tap, on a trip of its own: the URL, a no, a box left unticked, another account, a yes; nothing else changes', async () => {
  const A = 'https://www.googleapis.com/auth/'
  const claims = { sub: 'g-jess', email: 'Jess@Gmail.com', email_verified: true }
  const all = scopesFor(['calendar', 'contacts', 'gmail'])
  const canWrite = () => ['calendar', 'contacts', 'gmail'].map(k => ctx.google.canWrite(jess.id, k))
  const rows = () => ctx.db.all('select source_id, enabled, last_poll_at, config from source_configs where person_id = ? order by source_id', jess.id)
  ctx.db.run('update source_configs set last_poll_at = ? where person_id = ?', '2026-12-18T00:00:00.000Z', jess.id)
  const before = rows()
  const loc = l => { const u = new URL(l, 'http://x'); return { hash: u.hash, ...Object.fromEntries(u.searchParams) } }

  // only a service that has a write, and only when it is connected
  assert.equal((await j('/api/app/google/write', { method: 'POST', body: { service: 'gmail' } })).status, 400)
  assert.equal((await j('/api/app/google/write', { method: 'POST', body: {} })).status, 400)
  const other = ctx.people.create({ displayName: 'No Calendar' })
  ctx.people.update(other.id, { onboarding: { step: 'done' } })
  const t = token
  token = new URL(manageUrl(ctx, other.id)).searchParams.get('token')
  try {
    const r = await j('/api/app/google/write', { method: 'POST', body: { service: 'calendar' } })
    assert.equal(r.status, 409)
    assert.match(r.body.error, /connect Google Calendar first/)
  } finally { token = t }
  // a plain connect still asks read only
  const plain = new URL((await j('/api/app/google/connect', { method: 'POST', body: { services: ['calendar', 'contacts'] } })).body.url).searchParams.get('scope').split(' ')
  assert.deepEqual(plain, ['openid', 'email', 'profile', ...SERVICES.calendar.scopes, ...SERVICES.contacts.scopes])
  assert.ok(!plain.includes(`${A}calendar.events.owned`) && !plain.includes(`${A}contacts`))

  // the URL: the service's own scopes and its one write scope; the state says it is a write trip and where to come back to
  const s = await j('/api/app/google/write', { method: 'POST', body: { service: 'calendar', ret: 'nudges' } })
  const u = new URL(s.body.url)
  assert.deepEqual(u.searchParams.get('scope').split(' '), ['openid', 'email', 'profile', ...SERVICES.calendar.scopes, `${A}calendar.events.owned`])
  assert.equal(u.searchParams.get('include_granted_scopes'), 'true')
  assert.equal(u.searchParams.get('prompt'), 'consent')
  assert.equal(u.searchParams.get('login_hint'), 'Jess@Gmail.com')
  const state = u.searchParams.get('state')
  const rec = ctx.db.kvGet(`google:state:${state}`)
  assert.deepEqual([rec.mode, rec.write, rec.ret, rec.services, rec.next], ['connect', true, 'nudges', ['calendar'], []])
  // a no on Google's page
  const no = loc((await j(`/auth/google/callback?error=access_denied&state=${state}`, { auth: false })).location)
  assert.deepEqual(no, { hash: '#nudges', google_write_missed: 'calendar', google_error: 'You said no on Google\'s page, so opportune still cannot add events to your calendar. Nothing else changed.' })
  // the write box left unticked on Google's page
  const missed = await roundTrip('/api/app/google/write', { service: 'contacts', ret: 'people' }, { scope: all, claims })
  assert.deepEqual(missed.url.searchParams.get('scope').split(' '), ['openid', 'email', 'profile', ...SERVICES.contacts.scopes, `${A}contacts`])
  assert.equal(missed.back.location, '/app?google_write_missed=contacts#people')
  assert.deepEqual(canWrite(), [false, false, false])
  // another Google account than the connected one: refused, and the connected one stays (a place the app does not know → Sources)
  const wrong = await roundTrip('/api/app/google/write', { service: 'calendar', ret: 'https://evil.example' }, { scope: `${all} ${A}calendar.events.owned`, claims: { sub: 'g-other', email: 'other@example.com', email_verified: true } })
  assert.deepEqual(loc(wrong.back.location), { hash: '#sources', google_write_missed: 'calendar', google_error: 'Use the same Google account as the one you connected: Jess@Gmail.com. Nothing changed.' })
  assert.equal(ctx.google.account(jess.id).sub, 'g-jess')
  assert.equal(ctx.people.identify('google', 'g-other'), null)
  assert.deepEqual(canWrite(), [false, false, false])
  // a yes: that service can write, the other still cannot
  const yes = await roundTrip('/api/app/google/write', { service: 'calendar', ret: 'nudges' }, { scope: `${all} ${A}calendar.events.owned`, claims })
  assert.equal(yes.back.location, '/app?google_write=calendar#nudges')
  assert.deepEqual(canWrite(), [true, false, false])
  const yes2 = await roundTrip('/api/app/google/write', { service: 'contacts', ret: 'people' }, { scope: `${all} ${A}calendar.events.owned ${A}contacts`, claims })
  assert.equal(yes2.back.location, '/app?google_write=contacts#people')
  assert.deepEqual(canWrite(), [true, true, false])
  // nothing else changed: no source connected again, polled again or disconnected; nothing revoked; no data call to Google
  assert.deepEqual(rows(), before)
  assert.ok(calls.every(c => c.url.href === 'https://oauth2.googleapis.com/token'), 'only token exchanges')
  assert.equal(ctx.google.account(jess.id).revoked, false)
})

test('calendar write, once the write scope is granted: POST /api/app/google/calendar/events puts one event on the primary calendar, no invitation mail', async () => {
  assert.deepEqual(['calendar', 'contacts', 'gmail'].map(k => ctx.google.canWrite(jess.id, k)), [true, true, false])
  const st = (await j('/api/app/google')).body.services
  assert.deepEqual(st.map(s => [s.key, s.access, s.canWrite]), [['calendar', 'read and write', true], ['contacts', 'read and write', true], ['gmail', 'read only', false]])
  assert.match(st[0].why, /opportune can also add an event to your calendar, only when you tap "Add to Google Calendar"\.$/)
  const rows = (await j('/api/manage/me')).body.sources.connected
  assert.deepEqual(['googleCalendar', 'googleContacts', 'googleGmail'].map(id => rows.find(r => r.sourceId === id).googleWrite), [true, true, false])
  assert.equal((await j('/app/google/config', { auth: false })).body.services[0].access, 'read only', 'what a connect asks for stays read only')
  calls = []
  google.api['POST https://www.googleapis.com/calendar/v3/calendars/primary/events'] = (u, body) => ({ id: 'new1', htmlLink: 'https://calendar.google.com/e/new1', echo: body, sendUpdates: u.searchParams.get('sendUpdates') })
  const r = await j('/api/app/google/calendar/events', { method: 'POST', body: { title: 'Walk with Eileen', start: '2026-12-20T18:00:00.000Z', location: 'Dolores Park' } })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual(r.body, { id: 'new1', htmlLink: 'https://calendar.google.com/e/new1' })
  const c = calls.find(x => x.method === 'POST' && x.url.pathname.endsWith('/events'))
  assert.equal(c.url.searchParams.get('sendUpdates'), 'none')
  assert.equal(c.body.summary, 'Walk with Eileen')
  assert.equal(c.body.end.dateTime, '2026-12-20T19:00:00.000Z')   // an hour by default
  assert.equal((await j('/api/app/google/calendar/events', { method: 'POST', body: { title: 'x' } })).status, 400)
  // guests and invitation mail are not something the route does, whatever the request says
  calls = []
  await j('/api/app/google/calendar/events', { method: 'POST', body: { title: 'Sneaky', start: '2026-12-20T18:00:00.000Z', attendees: ['bob@example.com'], notify: true } })
  const c2 = calls.find(x => x.method === 'POST' && x.url.pathname.endsWith('/events'))
  assert.equal(c2.url.searchParams.get('sendUpdates'), 'none')
  assert.deepEqual(c2.body.attendees, [])
})

test('contacts: every contact goes into the address book; starred or labelled ones become shadow people; the rest only match people I know', async () => {
  const eileen = ctx.people.create({ displayName: 'Eileen' })
  ctx.people.update(eileen.id, { onboarding: { step: 'done' } })
  ctx.people.setRel(jess.id, eileen.id, { tier: 'friend', circles: ['seek'] })
  google.api['GET https://people.googleapis.com/v1/people/me/connections'] = u => {
    assert.match(u.searchParams.get('personFields'), /memberships/)
    return { connections: [
      { resourceName: 'people/c1', names: [{ displayName: 'Sam Starred' }], emailAddresses: [{ value: 'sam@example.com' }], memberships: [{ contactGroupMembership: { contactGroupResourceName: 'contactGroups/starred' } }], photos: [{ url: 'https://p/sam', default: false }] },
      { resourceName: 'people/c2', names: [{ displayName: 'Lee Labelled' }], phoneNumbers: [{ value: '(415) 555-0102', canonicalForm: '+14155550102' }], memberships: [{ contactGroupMembership: { contactGroupResourceName: 'contactGroups/7a1b2c' } }] },
      { resourceName: 'people/c3', names: [{ displayName: 'Plain Pat' }], emailAddresses: [{ value: 'pat@example.com' }], memberships: [{ contactGroupMembership: { contactGroupResourceName: 'contactGroups/myContacts' } }] },
      { resourceName: 'people/c4', names: [{ displayName: 'Eileen' }], emailAddresses: [{ value: 'eileen@example.com' }] },
    ] }
  }
  const obs = await contacts.poll(ctx, ctx.people.get(jess.id), { which: 'Starred and labelled contacts' })
  assert.deepEqual(obs, [])
  const book = ctx.db.all('select kind, value, source_id from contacts where owner_id = ? order by value', jess.id)
  assert.deepEqual(book.map(r => r.value), ['+14155550102', 'eileen@example.com', 'pat@example.com', 'sam@example.com'])
  assert.ok(book.every(r => r.source_id === 'googleContacts'))
  const names = ctx.people.friendsOf(jess.id).map(f => f.display_name).sort()
  assert.ok(names.includes('Sam Starred') && names.includes('Lee Labelled'))
  assert.ok(!names.includes('Plain Pat'), 'a plain contact makes no shadow')
  const sam = ctx.identities.ownedBy(jess.id, 'googleContactId', 'people/c1')
  assert.equal(sam.onboarding.step, 'shadow')
  assert.equal(sam.onboarding.pictureUrl, 'https://p/sam')
  assert.equal(ctx.identities.ownedBy(jess.id, 'googleContactId', 'people/c4')?.id, eileen.id, 'a plain contact still attaches to a friend I have')
  // nothing new on a second poll
  const before = ctx.people.friendsOf(jess.id).length
  await contacts.poll(ctx, ctx.people.get(jess.id), { which: 'Starred and labelled contacts' })
  assert.equal(ctx.people.friendsOf(jess.id).length, before)
})

test('contacts write, once the write scope is granted: save a friend → a new Google contact with what my sources know; again → only what is missing', async () => {
  const eileen = ctx.identities.ownedBy(jess.id, 'googleContactId', 'people/c4')
  const kai = ctx.people.create({ displayName: 'Kai' })
  ctx.people.update(kai.id, { onboarding: { step: 'done' } })
  ctx.people.setRel(jess.id, kai.id, { tier: 'friend' })
  ctx.identities.upsert(kai.id, 'email', 'kai@example.com', { ownerId: jess.id, sourceId: 'gmailRsvp' })
  ctx.people.bind(kai.id, 'phone', '+14155550199')   // Kai's own phone: not shared while call me is off
  google.api['POST https://people.googleapis.com/v1/people:createContact'] = (_u, body) => ({ resourceName: 'people/new9', echo: body })
  const r = await j('/api/app/google/contacts/save', { method: 'POST', body: { friendId: kai.id } })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.created, true)
  const body = calls.find(c => c.url.pathname.endsWith('people:createContact')).body
  assert.deepEqual(body.emailAddresses, [{ value: 'kai@example.com' }])
  assert.deepEqual(body.phoneNumbers, [])
  assert.equal(ctx.identities.ownedBy(jess.id, 'googleContactId', 'people/new9')?.id, kai.id)

  ctx.identities.upsert(eileen.id, 'phone', '+14155550111', { ownerId: jess.id, sourceId: 'mapsSharing' })
  google.api['GET https://people.googleapis.com/v1/people/c4'] = () => ({ etag: 'E1', emailAddresses: [{ value: 'eileen@example.com' }] })
  google.api['PATCH https://people.googleapis.com/v1/people/c4:updateContact'] = (_u, b) => ({ resourceName: 'people/c4', echo: b })
  const r2 = await j('/api/app/google/contacts/save', { method: 'POST', body: { friendId: eileen.id } })
  assert.deepEqual(r2.body, { resourceName: 'people/c4', created: false, added: { emails: 0, phones: 1 }, url: 'https://contacts.google.com/person/c4' })   // url: where the app links to ("Open in Google Contacts")
  const patch = calls.find(c => c.method === 'PATCH').body
  assert.equal(patch.etag, 'E1')
  assert.deepEqual(patch.phoneNumbers, [{ value: '+14155550111' }])
  assert.equal((await j('/api/app/google/contacts/save', { method: 'POST', body: { friendId: 'nobody' } })).status, 404)
})

test('gmail: matching mail through the Gmail API → the gmailRsvp parsers → events', async () => {
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'DTSTART:20261219T020000Z', 'DTEND:20261219T040000Z', 'DTSTAMP:20261208T170000Z',
    'ORGANIZER;CN=Bob Li:mailto:bob@example.com', 'UID:gm1@google.com', 'ATTENDEE;PARTSTAT=ACCEPTED;CN=Bob Li:mailto:bob@example.com',
    'ATTENDEE;PARTSTAT=NEEDS-ACTION;CN=jess@gmail.com:mailto:jess@gmail.com', 'SUMMARY:Board games', 'LOCATION:Bob\'s place', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')
  const raw = ['From: Bob Li <bob@example.com>', 'Sender: Google Calendar <calendar-notification@google.com>', 'To: jess@gmail.com',
    'Subject: Invitation: Board games @ Fri Dec 18, 2026 6pm - 8pm (PST) (jess@gmail.com)', 'Date: Tue, 08 Dec 2026 09:00:00 -0800', 'Message-ID: <gm-1@google.com>', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="B"', '', '--B', 'Content-Type: text/plain; charset=UTF-8', '', 'Board games', '--B', 'Content-Type: text/calendar; charset=UTF-8; method=REQUEST', '', ics, '--B--', ''].join('\r\n')
  google.api['GET https://gmail.googleapis.com/gmail/v1/users/me/messages'] = u => {
    assert.match(u.searchParams.get('q'), /from:partiful\.com/)
    assert.match(u.searchParams.get('q'), /after:\d+/)
    return { messages: [{ id: 'm1' }] }
  }
  google.api['GET https://gmail.googleapis.com/gmail/v1/users/me/messages/m1'] = u => { assert.equal(u.searchParams.get('format'), 'raw'); return { id: 'm1', raw: Buffer.from(raw).toString('base64url') } }
  const obs = await gmail.poll(ctx, ctx.people.get(jess.id), {}, null)
  assert.equal(obs.length, 1)
  assert.equal(obs[0].data.title, 'Board games')
  assert.equal(obs[0].at, '2026-12-19T02:00:00.000Z')
  assert.ok(obs[0].data.attendees.some(a => a.email === 'bob@example.com'))
  assert.ok(calls.every(c => c.method === 'GET'), 'read only')
})

test('sign in with Google: a known Google account signs in; a new one makes an account (with the invite) and an avatar; custom avatars stay', async () => {
  const known = await roundTrip('/app/google/signin', {}, { auth: false, refresh: null, scope: 'openid email profile', claims: { sub: 'g-jess', email: 'Jess@Gmail.com', email_verified: true, picture: 'https://lh3/jess2' } })
  assert.equal(known.url.searchParams.get('prompt'), 'select_account')
  assert.equal(known.url.searchParams.get('scope'), 'openid email profile')
  assert.match(known.back.location, /^\/app\?claim=[A-Z0-9]{6}#home$/)
  assert.equal(claimPerson(known.back.location).id, jess.id)
  assert.ok(ctx.db.kvGet(`google:acct:${jess.id}`).refresh, 'a sign-in with no refresh token keeps the stored one')

  ctx.people.update(jess.id, { avatarUrl: 'https://me/custom.png', avatarSource: 'custom' })
  await roundTrip('/app/google/signin', {}, { auth: false, refresh: null, scope: 'openid email profile', claims: { sub: 'g-jess', email: 'Jess@Gmail.com', email_verified: true, picture: 'https://lh3/jess3' } })
  assert.equal(ctx.people.get(jess.id).avatar_url, 'https://me/custom.png')

  const inv = ctx.people.invite(jess.id, { inviteeName: 'Rae' })
  const fresh = await roundTrip('/app/google/signin', { invite: inv.code, tz: 'Europe/London' }, { auth: false, refresh: null, scope: 'openid email profile', claims: { sub: 'g-rae', email: 'rae@example.com', email_verified: true, name: 'Rae Kim', picture: 'https://lh3/rae' } })
  assert.match(fresh.back.location, /google_new=1/)
  const rae = claimPerson(fresh.back.location)
  assert.equal(rae.display_name, 'Rae Kim')
  assert.equal(rae.tz, 'Europe/London')
  assert.equal(rae.avatar_url, 'https://lh3/rae')
  assert.ok(ctx.people.rel(jess.id, rae.id), 'the invite connected them')
  assert.equal(ctx.people.identify('email', 'rae@example.com')?.id, rae.id)
  assert.equal(ctx.google.account(rae.id), null, 'sign-in alone keeps no Google token')
})

test('sign in with Google is invite-only: a new Google account with no live invite makes no account', async () => {
  const before = ctx.people.all().length
  const none = await roundTrip('/app/google/signin', {}, { auth: false, refresh: null, scope: 'openid email profile', claims: { sub: 'g-gate', email: 'gate@example.com', email_verified: true, name: 'Gate Crasher' } })
  assert.match(errOf(none.back.location), /invite-only/)
  const dead = await roundTrip('/app/google/signin', { invite: 'nope-not-a-code' }, { auth: false, refresh: null, scope: 'openid email profile', claims: { sub: 'g-gate', email: 'gate@example.com', email_verified: true, name: 'Gate Crasher' } })
  assert.match(errOf(dead.back.location), /used up or expired/)
  assert.equal(ctx.people.all().length, before, 'nobody new')
  assert.equal(ctx.people.identify('google', 'g-gate'), null)
})

test('one Google account, one opportune account: connecting it to a second person is refused', async () => {
  const other = ctx.people.create({ displayName: 'Other' })
  ctx.people.update(other.id, { onboarding: { step: 'done' } })
  const t = token
  token = new URL(manageUrl(ctx, other.id)).searchParams.get('token')
  try {
    const { back } = await roundTrip('/api/app/google/connect', { services: ['calendar'] }, { scope: scopesFor(['calendar']), claims: { sub: 'g-jess', email: 'Jess@Gmail.com', email_verified: true } })
    assert.match(errOf(back.location), /already linked to another opportune account/)
    assert.ok(!ctx.sources.forPerson(other.id).some(s => s.source_id === 'googleCalendar'))
  } finally { token = t }
})

test('disconnect: one service stops and its data goes; the last one revokes the token at Google', async () => {
  ctx.db.insert('observations', { id: 'o-cal', person_id: jess.id, source_id: 'googleCalendar', kind: 'event', at: '2026-12-20T00:00:00Z', data: {}, created_at: '2026-12-18T00:00:00Z' })
  const r = await j('/api/app/google/disconnect', { method: 'POST', body: { services: ['calendar'] } })
  assert.equal(r.status, 200)
  assert.equal(r.body.services.find(s => s.key === 'calendar').connected, false)
  assert.equal(ctx.db.get('select 1 from observations where id = ?', 'o-cal'), undefined)
  assert.ok(ctx.google.account(jess.id), 'others still on: the token stays')
  assert.ok(!calls.some(c => c.url.href.includes('/revoke')))

  const shadows = () => ctx.db.all(`select id from people where json_extract(onboarding, '$.step') = 'shadow' and json_extract(onboarding, '$.ownerId') = ? and json_extract(onboarding, '$.via') = 'googleContacts'`, jess.id).map(r => r.id)
  const before = shadows()
  assert.ok(before.length > 0, 'Contacts made shadows earlier in this file')
  await j('/api/app/google/disconnect', { method: 'POST', body: { all: true } })
  const kept = shadows()
  assert.ok(kept.length < before.length, 'the shadows Contacts alone made are gone')
  for (const id of kept) assert.equal(ctx.sources.shadowAlone(jess.id, id), false, 'a kept one is held by something else (a circle, another source, an invite)')
  assert.equal(ctx.db.get('select count(*) n from contacts where owner_id = ? and source_id = ?', jess.id, 'googleContacts').n, 0)
  assert.equal(ctx.db.get('select count(*) n from identities where owner_id = ? and source_id = ?', jess.id, 'googleContacts').n, 0)
  assert.equal(calls.find(c => c.url.href.includes('/revoke')).form.token, 'r-tok')
  assert.equal(ctx.google.account(jess.id), null)
  assert.ok(ctx.people.identify('google', 'g-jess'), 'Google sign-in still works after a disconnect')
})
