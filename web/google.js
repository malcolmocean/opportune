import express from 'express'
import { SERVICES, SERVICE_KEYS } from '../core/google.js'
import { personForToken } from './routes.js'
import { issueSignIn } from '../channels/email/index.js'
import { isValidTz } from '../core/geo.js'
import { addEvent } from '../sources/googleCalendar/index.js'
import { saveContact, WHICH } from '../sources/googleContacts/index.js'

// Google routes (core/google.js does OAuth and tokens):
//   GET  /app/google/config           public: is Google set up here, and which services exist
//   POST /app/google/signin           public: { invite?, tz? } → { url } to send the browser to ("Continue with Google")
//   GET  /api/app/google              my Google account and each service's state
//   POST /api/app/google/connect      { services: ['calendar', 'contacts', 'gmail'] } → { url }
//   POST /api/app/google/disconnect   { services } or { all: true } → state; deletes what those sources brought in
//   POST /api/app/google/calendar/events   { title, start, end?, location?, description? } → { id, htmlLink }
//   POST /api/app/google/contacts/save     { friendId } → { created, added, url }
//   GET  /auth/google/callback        Google sends the browser back here; then on to /app, or to /auth/google/next
//   GET  /auth/google/next?state=     "one more step": the services that ask on another OAuth client (Gmail). &skip=1 leaves them for later
// The browser never sees a Google token. Sign-in ends as an email sign-in does: /app?claim=CODE.

const isShadow = p => p?.onboarding?.step === 'shadow'

export function mountGoogle(app, ctx) {
  const L = ctx.log('google')
  const G = ctx.google
  // separate: asks on its own OAuth client, so it is a trip to Google of its own. unverified: Google shows its warning screen first.
  const services = () => G.keys.map(key => ({ key, label: SERVICES[key].label, access: SERVICES[key].access, why: SERVICES[key].why, sourceId: SERVICES[key].sourceId, separate: G.clientOf(key) !== 'main', unverified: G.unverified(key) }))
  const labels = keys => keys.map(k => SERVICES[k]?.label || k).join(', ')
  const publicConfig = () => { const c = G.config(); return { enabled: c.enabled, missing: c.missing, services: services() } }
  const back = (params, hash = 'sources') => `/app?${new URLSearchParams(params)}#${hash}`
  const fail = (res, e) => res.status(e.status || 500).json({ error: e.message })

  app.get('/app/google/config', (_req, res) => res.json(publicConfig()))
  app.post('/app/google/signin', express.json(), (req, res) => {
    try {
      const invite = typeof req.body?.invite === 'string' ? req.body.invite.trim().slice(0, 40) || null : null
      const tz = isValidTz(req.body?.tz) ? req.body.tz : null
      res.json({ url: G.authUrl({ mode: 'signin', invite, tz }) })
    } catch (e) { fail(res, e) }
  })

  const api = express.Router()
  api.use(express.json())
  api.use((req, res, next) => {
    const me = personForToken(ctx, req.get('x-manage-token') || req.query.token)
    if (!me) return res.status(401).json({ error: 'bad or missing token' })
    req.me = me
    next()
  })
  const state = me => {
    const acct = G.account(me.id)
    const mine = ctx.sources.forPerson(me.id)
    return {
      ...publicConfig(),
      account: acct && { email: acct.email, name: acct.name, picture: acct.picture, revoked: acct.revoked, granted: acct.granted },
      services: services().map(s => {
        const sc = mine.find(x => x.source_id === s.sourceId)
        const on = !!sc?.enabled
        const grant = G.serviceGrant(me.id, s.key)
        // reconnect: the source is on but its OAuth client holds no grant that works (taken back at Google, or the service moved to a client of its own)
        return { ...s, connected: on, granted: grant.granted, reconnect: on && (!grant.granted || grant.revoked), lastPollAt: on ? sc.last_poll_at : null, lastError: on ? sc.last_error : null, config: on ? sc.config : null }
      }),
    }
  }
  api.get('/', (req, res) => res.json(state(req.me)))
  api.post('/connect', (req, res) => {
    const want = Array.isArray(req.body?.services) ? req.body.services.filter(s => SERVICES[s]) : []
    try { res.json({ url: G.authUrl({ mode: 'connect', personId: req.me.id, services: want }) }) } catch (e) { fail(res, e) }
  })
  api.post('/disconnect', async (req, res) => {
    const which = req.body?.all ? SERVICE_KEYS : (Array.isArray(req.body?.services) ? req.body.services.filter(s => SERVICES[s]) : [])
    if (!which.length) return res.status(400).json({ error: 'which services?' })
    try {
      await G.disconnect(req.me.id, which)
      L.info(`${req.me.display_name} disconnected Google ${which.join(', ')}`)
      res.json(state(req.me))
    } catch (e) { fail(res, e) }
  })
  const needs = (key, fn) => async (req, res) => {
    const sc = ctx.sources.forPerson(req.me.id).find(s => s.source_id === SERVICES[key].sourceId && s.enabled)
    if (!sc) return res.status(409).json({ error: `connect Google ${SERVICES[key].label} first` })
    try { res.json(await fn(req)) } catch (e) { L.warn(`${req.me.display_name}: ${key} write failed: ${e.message}`); fail(res, e) }
  }
  // Only these fields: guests and invitation mail are not something the app does (the privacy page says so).
  api.post('/calendar/events', needs('calendar', req => { const { title, start, end, location, description } = req.body || {}; return addEvent(ctx, req.me.id, { title, start, end, location, description }) }))
  api.post('/contacts/save', needs('contacts', async req => {
    const r = await saveContact(ctx, req.me, String(req.body?.friendId || ''))
    return { ...r, url: `https://contacts.google.com/person/${encodeURIComponent(String(r.resourceName || '').replace(/^people\//, ''))}` }
  }))
  app.use('/api/app/google', api)

  // ---- Google sends the browser back here ----
  app.get('/auth/google/callback', async (req, res) => {
    const rec = G.takeState(String(req.query.state || ''))
    if (!rec) return res.redirect(302, back({ google_error: 'That Google sign-in link expired or was already used. Try again.' }, 'home'))
    const hash = rec.mode === 'signin' ? 'home' : 'sources'
    // what the trips before this one connected still counts (rec.carry)
    const carried = rec.carry?.ok?.length ? { google: rec.carry.ok.join(','), ...(rec.carry.missed?.length ? { google_missed: rec.carry.missed.join(',') } : {}) } : {}
    const what = carried.google ? `${labels(rec.services)} was not connected` : 'nothing was connected'
    if (req.query.error || !req.query.code) {
      const msg = req.query.error === 'access_denied' ? `You said no on Google\'s page, so ${what}.` : `Google said: ${String(req.query.error || 'no code').slice(0, 100)}`
      return res.redirect(302, back({ ...carried, google_error: msg }, hash))
    }
    try {
      const tokens = await G.exchange(String(req.query.code), rec.client || 'main')
      const claims = G.claims(tokens)
      if (!claims) throw new Error('Google didn\'t say who you are')
      if (rec.mode === 'signin') return res.redirect(302, await signIn(rec, tokens, claims))
      return res.redirect(302, await connect(rec, tokens, claims))
    } catch (e) {
      L.warn(`callback (${rec.mode}) failed: ${e.message}`)
      res.redirect(302, back({ ...carried, google_error: e.userMessage || 'Google sign-in didn\'t work. Try again.' }, hash))
    }
  })

  // "One more step": some of the services asked for use another OAuth client (Gmail has its own), so Google has to ask
  // again. This page says so before the second consent, and lets the person leave it for later.
  app.get('/auth/google/next', (req, res) => {
    const state = String(req.query.state || '')
    const rec = req.query.skip ? G.takeState(state) : G.peekState(state)
    if (!rec || rec.mode !== 'connect') return res.redirect(302, back({ google_error: 'That Google link expired or was already used. Try again.' }))
    const ok = rec.carry?.ok || [], missed = rec.carry?.missed || []
    if (req.query.skip) return res.redirect(302, back({ google: ok.join(','), ...(missed.length ? { google_missed: missed.join(',') } : {}), google_skipped: rec.services.join(',') }))
    res.type('html').send(nextPage({ state, rec, ok, missed }))
  })
  const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
  function nextPage({ state, rec, ok, missed }) {
    const name = labels(rec.services)
    const warn = rec.services.some(s => G.unverified(s))
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>opportune · one more step for ${esc(name)}</title><link rel="icon" type="image/png" sizes="32x32" href="/web/favicon-32.png">
<style>
  :root { color-scheme: light dark; --bg: #f6efe0; --ink: #2a2118; --muted: #6d5f4e; --line: #dccfb5; --card: #fffaf0; --accent: #b4532a }
  @media (prefers-color-scheme: dark) { :root { --bg: #1b1814; --ink: #efe6d6; --muted: #b3a690; --line: #3a332a; --card: #24201b; --accent: #e39a6b } }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 17px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif }
  main { max-width: 560px; margin: 0 auto; padding: 40px 20px }
  h1 { font-size: 1.6rem; line-height: 1.2; margin: 0 0 12px }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 14px 18px; margin: 14px 0 }
  .muted { color: var(--muted) } .ok { font-weight: 600 }
  .btn { display: block; text-align: center; background: var(--accent); color: #fff; text-decoration: none; font-weight: 600; padding: 13px 16px; border-radius: 12px; margin: 20px 0 10px }
  .later { display: block; text-align: center; color: var(--muted); padding: 8px }
</style></head><body><main>
<h1 data-pid="next-title">One more step: ${esc(name)}</h1>
${ok.length ? `<p class="ok" data-pid="next-done">${esc(labels(ok))} ${ok.length > 1 ? 'are' : 'is'} connected.</p>` : ''}
${missed.length ? `<p class="muted">Google didn't give access to ${esc(labels(missed))}: its box wasn't ticked. You can add it again later.</p>` : ''}
<p>${esc(name)} has a Google permission of its own, so Google asks you one more time.</p>
${rec.services.map(s => `<div class="card"><b>${esc(SERVICES[s].label)}</b> (${esc(SERVICES[s].access)})<br>${esc(SERVICES[s].why)}</div>`).join('')}
${warn ? `<p data-pid="next-warning">Google has not finished its review of this part of opportune. So Google first shows a page that says <b>"Google hasn't verified this app"</b>. To go on, choose <b>Advanced</b> there, then <b>"Go to opportune (unsafe)"</b>. Google writes "unsafe" for every app that it has not reviewed yet.</p>` : ''}
<a class="btn" data-pid="next-continue" href="${esc(G.urlFor(state, rec))}">Continue to ${esc(name)}</a>
<a class="later" data-pid="next-skip" href="/auth/google/next?state=${encodeURIComponent(state)}&amp;skip=1">Not now. Go back to opportune.</a>
<p class="muted" style="font-size:.9rem"><a href="/privacy" style="color:inherit">What Google data opportune keeps</a></p>
</main></body></html>`
  }

  // Your Google account is you: the Google id is a verified identity; its email too, when Google verified it and no one else holds it.
  function bindGoogle(p, claims) {
    ctx.people.bind(p.id, 'google', claims.sub, { email: claims.email })
    if (claims.email && claims.emailVerified) {
      const other = ctx.people.identify('email', claims.email)
      if (!other || other.id === p.id) ctx.people.bind(p.id, 'email', claims.email, { via: 'google' })
    }
    if (claims.picture && p.avatar_source !== 'custom') ctx.people.update(p.id, { avatarUrl: claims.picture, avatarSource: 'google' })
  }

  async function connect(rec, tokens, claims) {
    const me = ctx.people.get(rec.personId)
    if (!me || me.remote || isShadow(me)) throw new Error('no such person')
    const holder = ctx.people.identify('google', claims.sub)
    if (holder && holder.id !== me.id) throw Object.assign(new Error('google account belongs to another person'), { userMessage: `${claims.email || 'That Google account'} is already linked to another opportune account. Sign in to that one, or pick a different Google account.` })
    const client = rec.client || 'main'
    const prev = G.account(me.id)
    if (prev && prev.sub !== claims.sub) {
      // a person has one Google account. A service with a client of its own must use the account the main client holds.
      const main = G.account(me.id, 'main')
      if (client !== 'main' && main) throw Object.assign(new Error('another Google account on the second client'), { userMessage: `${labels(rec.services)} has to use the same Google account as the rest: ${main.email || 'the one you connected first'}. Try again and pick that account.` })
      await G.disconnect(me.id, SERVICE_KEYS)   // a different Google account: drop the old one and its services
      L.info(`${me.display_name} switched Google accounts`)
    }
    const acct = G.saveAccount(me.id, tokens, claims, client)
    bindGoogle(me, claims)
    const ok = rec.services.filter(s => acct.granted.includes(s)), missed = rec.services.filter(s => !acct.granted.includes(s))
    for (const s of ok) {
      const sid = SERVICES[s].sourceId
      const ex = ctx.sources.forPerson(me.id).find(x => x.source_id === sid)
      const sc = ctx.sources.connect(me.id, sid, ex?.config && Object.keys(ex.config).length ? ex.config : s === 'contacts' ? { which: WHICH[0] } : {})
      ctx.db.run('update source_configs set last_poll_at = null, last_error = null where id = ?', sc.id)   // poll on the next cron tick
    }
    L.info(`${me.display_name} connected Google ${ok.join(', ') || '(nothing)'}${missed.length ? `; not granted: ${missed.join(', ')}` : ''}`)
    // services that ask on another client wait in rec.next: on to the "one more step" page
    const step = G.nextStep(rec, { ok, missed })
    if (step) return `/auth/google/next?state=${encodeURIComponent(step.state)}`
    const allOk = [...(rec.carry?.ok || []), ...ok], allMissed = [...(rec.carry?.missed || []), ...missed]
    return back({ google: allOk.join(','), ...(allMissed.length ? { google_missed: allMissed.join(',') } : {}) })
  }

  async function signIn(rec, tokens, claims) {
    let p = ctx.people.identify('google', claims.sub)
    if (!p && claims.email && claims.emailVerified) {
      const row = ctx.identities.get('email', claims.email)
      if (row?.verified) p = ctx.people.get(row.person_id)
    }
    if (p && (p.remote || isShadow(p))) p = null
    let created = false
    if (!p) {   // a new account, as /app/register makes one
      if (ctx.people.joinBlocked(rec.invite)) throw Object.assign(new Error('invite-only: no live invite'), { userMessage: rec.invite ? 'That invite has been used up or expired. Ask your friend for a fresh one, then continue with Google.' : 'No opportune account uses that Google account yet. opportune is invite-only for now: open the invite link a friend sent you, then continue with Google.' })
      const inv = rec.invite && ctx.people.peekInvite(rec.invite)
      p = ctx.people.create({ displayName: claims.name || inv?.invitee_name || (claims.email || '').split('@')[0] || 'New person', tz: rec.tz || undefined })
      ctx.people.update(p.id, { onboarding: { step: 'done', via: 'google', pendingInvite: inv ? rec.invite : null } })
      if (inv) ctx.people.acceptInvite(rec.invite, p.id)
      created = true
    }
    bindGoogle(p, claims)
    if (G.account(p.id, 'main')?.sub === claims.sub) G.saveAccount(p.id, tokens, claims, 'main')   // keeps the stored refresh token unless Google sent a new one
    L.info(`${p.display_name} ${created ? 'joined' : 'signed in'} with Google`)
    return `/app?claim=${issueSignIn(ctx, p)}${created ? '&google_new=1' : ''}#home`
  }
}
