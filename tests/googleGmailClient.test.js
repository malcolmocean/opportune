// Gmail on an OAuth client of its own (GOOGLE_GMAIL_CLIENT_ID/SECRET, core/google.js CLIENTS): "Connect Google" for all
// three is two trips (main consent, the "one more step" page, Gmail's consent), each client keeps its own token, the
// Gmail source reads with Gmail's token, disconnect revokes per client, and a Gmail connection from before the split
// asks to connect again. Also GOOGLE_SERVICES, which limits the services a node offers. Google is a stub on fetch.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { buildContext } from '../core/context.js'
import { mountWeb, manageUrl } from '../web/routes.js'
import { mountGoogle } from '../web/google.js'
import { SERVICES } from '../core/google.js'
import gmail from '../sources/googleGmail/index.js'
import calendar from '../sources/googleCalendar/index.js'

const realFetch = globalThis.fetch
const KEY = Buffer.alloc(32, 9).toString('base64')
const MAIN = 'main-cid.apps.googleusercontent.com', GMAIL = 'gmail-cid.apps.googleusercontent.com'
const ENV = { ...process.env, ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '', NODE_URL: 'http://node.test', GOOGLE_CLIENT_ID: MAIN, GOOGLE_CLIENT_SECRET: 'main-secret', GOOGLE_GMAIL_CLIENT_ID: GMAIL, GOOGLE_GMAIL_CLIENT_SECRET: 'gmail-secret', GOOGLE_GMAIL_VERIFIED: '', GOOGLE_SERVICES: '', TOKEN_KEY: KEY }
const scopesFor = keys => ['openid', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile', ...keys.flatMap(k => SERVICES[k].scopes)].join(' ')
const idToken = claims => `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`
const JESS = { sub: 'g-jess', email: 'jess@gmail.com', email_verified: true, name: 'Jess Doe' }
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

let calls, grant   // grant[clientId] = { scope, claims }: what "Google" answers for that client's code
// A node with its own database and web server. → { ctx, base, person(name) → { p, j }, close }
async function node(env = ENV) {
  const ctx = await buildContext(env, { dbPath: ':memory:' })
  const app = express(); app.use(express.json()); await mountWeb(app, ctx); mountGoogle(app, ctx)
  const server = await new Promise(r => { const s = app.listen(0, () => r(s)) })
  const base = `http://127.0.0.1:${server.address().port}`
  const person = name => {
    const p = ctx.people.create({ displayName: name }); ctx.people.update(p.id, { onboarding: { step: 'done' } })
    const token = new URL(manageUrl(ctx, p.id)).searchParams.get('token')
    const j = async (path, { method = 'GET', body } = {}) => {
      const r = await realFetch(`${base}${path}`, { method, redirect: 'manual', headers: { 'x-manage-token': token, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
      const text = await r.text()
      let parsed = null; try { parsed = JSON.parse(text) } catch {}
      return { status: r.status, body: parsed, text, location: r.headers.get('location') }
    }
    return { p, j }
  }
  return { ctx, base, person, close: () => server.close() }
}
const params = loc => new URL(loc, 'http://x').searchParams
// Ask the app for the Google URL, then come back to the callback as Google would. → { url, back }
const trip = async (j, services) => {
  const s = await j('/api/app/google/connect', { method: 'POST', body: { services } })
  assert.equal(s.status, 200, JSON.stringify(s.body))
  const url = new URL(s.body.url)
  return { url, back: await j(`/auth/google/callback?code=c0de&state=${url.searchParams.get('state')}`) }
}
// From the "one more step" page: the Continue link's Google URL.
const continueUrl = text => new URL(text.match(/data-pid="next-continue" href="([^"]+)"/)[1].replace(/&#38;/g, '&'))

let n
before(async () => {
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url))
    if (u.hostname === '127.0.0.1') return realFetch(url, init)
    const form = typeof init.body === 'string' && !init.headers?.['content-type']?.includes('json') ? Object.fromEntries(new URLSearchParams(init.body)) : null
    calls.push({ url: u, method: init.method || 'GET', auth: init.headers?.authorization || null, form })
    if (u.href === 'https://oauth2.googleapis.com/token') {
      const which = form.client_id === GMAIL ? 'gmail' : 'main'
      assert.equal(form.client_secret, `${which}-secret`, 'each client uses its own secret')
      if (form.grant_type === 'refresh_token') return json({ access_token: `${which}-access-2`, expires_in: 3600 })
      const g = grant[form.client_id]
      return json({ access_token: `${which}-access`, refresh_token: `${which}-refresh`, expires_in: 3600, scope: g.scope, id_token: idToken(g.claims) })
    }
    if (u.href.startsWith('https://oauth2.googleapis.com/revoke')) return json({})
    if (u.hostname === 'gmail.googleapis.com') return json({ messages: [] })
    if (u.pathname.endsWith('/calendarList')) return json({ items: [] })
    if (u.pathname.endsWith('/events')) return json({ items: [] })
    return json({ error: { message: `no stub for ${u.pathname}` } }, 404)
  }
  n = await node()
})
after(() => { n.close(); globalThis.fetch = realFetch })
beforeEach(() => { calls = []; grant = { [MAIN]: { scope: scopesFor(['calendar', 'contacts']), claims: JESS }, [GMAIL]: { scope: scopesFor(['gmail']), claims: JESS } } })

test('the node says which services ask on their own: Gmail is separate and not verified yet', async () => {
  const { j } = n.person('Cfg')
  const c = (await j('/app/google/config')).body
  assert.deepEqual(c.services.map(s => [s.key, s.separate, s.unverified]), [['calendar', false, false], ['contacts', false, false], ['gmail', true, true]])
  assert.equal(n.ctx.google.clientOf('gmail'), 'gmail')
  assert.equal(n.ctx.google.clientOf('calendar'), 'main')
})

test('Connect Google for all three: main consent without the Gmail scope, the "one more step" page, then Gmail\'s own consent and token', async () => {
  const { p, j } = n.person('Jess')
  const { url, back } = await trip(j, ['calendar', 'contacts', 'gmail'])
  assert.equal(url.searchParams.get('client_id'), MAIN)
  assert.ok(!url.searchParams.get('scope').includes('gmail'), 'the main client never asks for Gmail')
  assert.ok(url.searchParams.get('scope').includes('auth/contacts.readonly') && url.searchParams.get('scope').includes('calendar.events.readonly') && !url.searchParams.get('scope').includes('calendar.events.owned'), 'the connect is read only')
  assert.ok(!url.searchParams.get('scope').split(' ').includes('https://www.googleapis.com/auth/calendar.events'), 'the wide Calendar scope is not asked for')
  assert.equal(back.status, 302)
  assert.match(back.location, /^\/auth\/google\/next\?state=/)
  assert.deepEqual(n.ctx.sources.forPerson(p.id).filter(s => s.enabled).map(s => s.source_id).sort(), ['googleCalendar', 'googleContacts'], 'the first trip already counts')

  const page = await j(back.location)
  assert.equal(page.status, 200)
  assert.match(page.text, /One more step: Gmail/)
  assert.match(page.text, /Calendar, Contacts are connected/)
  assert.match(page.text, /Google hasn&#39;t verified this app|Google hasn't verified this app/)
  assert.match(page.text, /Never sends or changes mail/)
  assert.equal((await j(back.location)).status, 200, 'the page can be loaded again: it does not use up the state')
  const u2 = continueUrl(page.text)
  assert.equal(u2.searchParams.get('client_id'), GMAIL)
  assert.equal(u2.searchParams.get('scope'), ['openid', 'email', 'profile', ...SERVICES.gmail.scopes].join(' '))
  assert.equal(u2.searchParams.get('login_hint'), 'jess@gmail.com', 'steers Google to the same account')
  assert.equal(u2.searchParams.get('redirect_uri'), 'http://node.test/auth/google/callback')

  const done = await j(`/auth/google/callback?code=c0de2&state=${u2.searchParams.get('state')}`)
  assert.equal(done.location, '/app?google=calendar%2Ccontacts%2Cgmail#sources')
  assert.deepEqual(calls.filter(c => c.form?.grant_type === 'authorization_code').map(c => c.form.client_id), [MAIN, GMAIL])
  assert.deepEqual(n.ctx.google.account(p.id, 'main').granted, ['calendar', 'contacts'])
  assert.deepEqual(n.ctx.google.account(p.id, 'gmail').granted, ['gmail'])
  assert.deepEqual(n.ctx.google.account(p.id).granted, ['calendar', 'contacts', 'gmail'])
  const st = (await j('/api/app/google')).body
  assert.deepEqual(st.services.map(s => [s.key, s.connected, s.granted, s.reconnect]), [['calendar', true, true, false], ['contacts', true, true, false], ['gmail', true, true, false]])
  assert.ok(!JSON.stringify(st).includes('-access') && !JSON.stringify(st).includes('-refresh'), 'no token reaches the browser')

  // each source reads with its own client's token
  calls = []
  await gmail.poll(n.ctx, n.ctx.people.get(p.id), {}, null)
  await calendar.poll(n.ctx, n.ctx.people.get(p.id), {})
  assert.ok(calls.filter(c => c.url.hostname === 'gmail.googleapis.com').every(c => c.auth === 'Bearer gmail-access'))
  assert.ok(calls.filter(c => c.url.hostname === 'www.googleapis.com').every(c => c.auth === 'Bearer main-access'))
  assert.ok(calls.some(c => c.url.hostname === 'gmail.googleapis.com') && calls.some(c => c.url.hostname === 'www.googleapis.com'))

  // disconnect Gmail: only Gmail's token is taken back at Google
  calls = []
  await j('/api/app/google/disconnect', { method: 'POST', body: { services: ['gmail'] } })
  assert.deepEqual(calls.filter(c => c.url.href.includes('/revoke')).map(c => c.form.token), ['gmail-refresh'])
  assert.equal(n.ctx.google.account(p.id, 'gmail'), null)
  assert.ok(n.ctx.google.account(p.id, 'main'), 'Calendar and Contacts keep their token')
  // the rest: the main token goes too
  calls = []
  await j('/api/app/google/disconnect', { method: 'POST', body: { all: true } })
  assert.deepEqual(calls.filter(c => c.url.href.includes('/revoke')).map(c => c.form.token), ['main-refresh'])
  assert.equal(n.ctx.google.account(p.id), null)
})

test('"Not now" on the one-more-step page keeps what the first trip connected and leaves Gmail off', async () => {
  const { p, j } = n.person('Skip')
  grant[MAIN].claims = grant[GMAIL].claims = { ...JESS, sub: 'g-skip', email: 'skip@gmail.com' }
  const { back } = await trip(j, ['calendar', 'contacts', 'gmail'])
  const page = await j(back.location)
  const skip = page.text.match(/data-pid="next-skip" href="([^"]+)"/)[1].replace(/&amp;/g, '&')
  const r = await j(skip)
  assert.equal(r.location, '/app?google=calendar%2Ccontacts&google_skipped=gmail#sources')
  assert.ok(!n.ctx.sources.forPerson(p.id).some(s => s.source_id === 'googleGmail' && s.enabled))
  assert.match(params((await j(skip)).location).get('google_error'), /expired or was already used/, 'the state is used up')
})

test('saying no on Gmail\'s consent, or picking another Google account there, keeps the first trip and says why', async () => {
  const { p, j } = n.person('No')
  grant[MAIN].claims = { ...JESS, sub: 'g-no', email: 'no@gmail.com' }
  const first = await trip(j, ['calendar', 'gmail'])
  const u2 = continueUrl((await j(first.back.location)).text)
  const denied = await j(`/auth/google/callback?error=access_denied&state=${u2.searchParams.get('state')}`)
  assert.equal(params(denied.location).get('google'), 'calendar')
  assert.match(params(denied.location).get('google_error'), /You said no on Google's page, so Gmail was not connected/)

  // Gmail alone later: straight to Gmail's consent, no page in between; another Google account there is refused
  grant[GMAIL].claims = { ...JESS, sub: 'g-elsewhere', email: 'elsewhere@gmail.com' }   // not the account Calendar uses
  const { url, back } = await trip(j, ['gmail'])
  assert.equal(url.searchParams.get('client_id'), GMAIL)
  assert.match(params(back.location).get('google_error'), /same Google account as the rest: no@gmail\.com/)
  assert.equal(n.ctx.google.account(p.id, 'gmail'), null)
  assert.ok(!n.ctx.sources.forPerson(p.id).some(s => s.source_id === 'googleGmail' && s.enabled))
  grant[GMAIL].claims = grant[MAIN].claims
  assert.equal((await trip(j, ['gmail'])).back.location, '/app?google=gmail#sources')
})

test('Gmail connected before the split: the source says to connect Gmail again, and the app gets reconnect: true', async () => {
  const { p, j } = n.person('Old')
  const claims = { ...JESS, sub: 'g-old', email: 'old@gmail.com' }
  // as it was with one client: the main account holds the Gmail scope and the Gmail source is on
  n.ctx.google.saveAccount(p.id, { access_token: 'main-access', refresh_token: 'main-refresh', expires_in: 3600, scope: scopesFor(['calendar', 'gmail']) }, claims, 'main')
  n.ctx.sources.connect(p.id, 'googleCalendar', {}); n.ctx.sources.connect(p.id, 'googleGmail', {})
  await assert.rejects(gmail.poll(n.ctx, n.ctx.people.get(p.id), {}, null), /Gmail has its own Google permission now\. Connect Gmail again/)
  assert.ok(!calls.some(c => c.url.hostname === 'gmail.googleapis.com'), 'the main token is not used for mail any more')
  const st = (await j('/api/app/google')).body
  assert.deepEqual(st.services.map(s => [s.key, s.connected, s.reconnect]), [['calendar', true, false], ['contacts', false, false], ['gmail', true, true]])
  grant[MAIN].claims = grant[GMAIL].claims = claims
  assert.equal((await trip(j, ['gmail'])).back.location, '/app?google=gmail#sources')
  assert.equal((await j('/api/app/google')).body.services.find(s => s.key === 'gmail').reconnect, false)
})

test('no Gmail client: Gmail rides on the main client as before; GOOGLE_GMAIL_VERIFIED=1 drops the warning', async () => {
  const one = await node({ ...ENV, GOOGLE_GMAIL_CLIENT_ID: '', GOOGLE_GMAIL_CLIENT_SECRET: '' })
  const ver = await node({ ...ENV, GOOGLE_GMAIL_VERIFIED: '1' })
  try {
    const a = one.person('One')
    grant[MAIN] = { scope: scopesFor(['calendar', 'contacts', 'gmail']), claims: { ...JESS, sub: 'g-one' } }
    const { url, back } = await trip(a.j, ['calendar', 'contacts', 'gmail'])
    assert.ok(url.searchParams.get('scope').includes('gmail.readonly'))
    assert.equal(back.location, '/app?google=calendar%2Ccontacts%2Cgmail#sources')
    assert.deepEqual((await a.j('/app/google/config')).body.services.map(s => s.separate), [false, false, false])

    const b = ver.person('Ver')
    grant[MAIN] = { scope: scopesFor(['calendar']), claims: { ...JESS, sub: 'g-ver' } }
    const page = await b.j((await trip(b.j, ['calendar', 'gmail'])).back.location)
    assert.match(page.text, /One more step: Gmail/)
    assert.ok(!page.text.includes('verified this app'))
    assert.equal((await b.j('/app/google/config')).body.services.find(s => s.key === 'gmail').unverified, false)
  } finally { one.close(); ver.close() }
})

test('GOOGLE_SERVICES limits what the node offers: with calendar,contacts there is no Gmail to ask for', async () => {
  const two = await node({ ...ENV, GOOGLE_SERVICES: 'calendar, contacts' })
  try {
    const { j } = two.person('Two')
    assert.deepEqual((await j('/app/google/config')).body.services.map(s => s.key), ['calendar', 'contacts'])
    const { url, back } = await trip(j, ['calendar', 'contacts', 'gmail'])
    assert.ok(!url.searchParams.get('scope').includes('gmail'))
    assert.equal(back.location, '/app?google=calendar%2Ccontacts#sources', 'no second trip')
    assert.equal((await j('/api/app/google/connect', { method: 'POST', body: { services: ['gmail'] } })).status, 400)
  } finally { two.close() }
})
