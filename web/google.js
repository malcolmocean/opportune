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
//   POST /api/app/google/contacts/save     { friendId } → { created, added }
//   GET  /auth/google/callback        Google sends the browser back here; then on to /app
// The browser never sees a Google token. Sign-in ends as an email sign-in does: /app?claim=CODE.

const isShadow = p => p?.onboarding?.step === 'shadow'

export function mountGoogle(app, ctx) {
  const L = ctx.log('google')
  const G = ctx.google
  const services = () => SERVICE_KEYS.map(key => ({ key, label: SERVICES[key].label, access: SERVICES[key].access, why: SERVICES[key].why, sourceId: SERVICES[key].sourceId }))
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
        return { ...s, connected: on, granted: !!acct?.granted.includes(s.key), lastPollAt: on ? sc.last_poll_at : null, lastError: on ? sc.last_error : null, config: on ? sc.config : null }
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
  api.post('/calendar/events', needs('calendar', req => addEvent(ctx, req.me.id, req.body || {})))
  api.post('/contacts/save', needs('contacts', req => saveContact(ctx, req.me, String(req.body?.friendId || ''))))
  app.use('/api/app/google', api)

  // ---- Google sends the browser back here ----
  app.get('/auth/google/callback', async (req, res) => {
    const rec = G.takeState(String(req.query.state || ''))
    if (!rec) return res.redirect(302, back({ google_error: 'That Google sign-in link expired or was already used. Try again.' }, 'home'))
    const hash = rec.mode === 'signin' ? 'home' : 'sources'
    if (req.query.error || !req.query.code) {
      const msg = req.query.error === 'access_denied' ? 'You said no on Google\'s page, so nothing was connected.' : `Google said: ${String(req.query.error || 'no code').slice(0, 100)}`
      return res.redirect(302, back({ google_error: msg }, hash))
    }
    try {
      const tokens = await G.exchange(String(req.query.code))
      const claims = G.claims(tokens)
      if (!claims) throw new Error('Google didn\'t say who you are')
      if (rec.mode === 'signin') return res.redirect(302, await signIn(rec, tokens, claims))
      return res.redirect(302, await connect(rec, tokens, claims))
    } catch (e) {
      L.warn(`callback (${rec.mode}) failed: ${e.message}`)
      res.redirect(302, back({ google_error: e.userMessage || 'Google sign-in didn\'t work. Try again.' }, hash))
    }
  })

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
    const prev = G.account(me.id)
    if (prev && prev.sub !== claims.sub) {   // a different Google account: drop the old one and its services
      await G.disconnect(me.id, SERVICE_KEYS)
      L.info(`${me.display_name} switched Google accounts`)
    }
    const acct = G.saveAccount(me.id, tokens, claims)
    bindGoogle(me, claims)
    const ok = rec.services.filter(s => acct.granted.includes(s)), missed = rec.services.filter(s => !acct.granted.includes(s))
    for (const s of ok) {
      const sid = SERVICES[s].sourceId
      const ex = ctx.sources.forPerson(me.id).find(x => x.source_id === sid)
      const sc = ctx.sources.connect(me.id, sid, ex?.config && Object.keys(ex.config).length ? ex.config : s === 'contacts' ? { which: WHICH[0] } : {})
      ctx.db.run('update source_configs set last_poll_at = null, last_error = null where id = ?', sc.id)   // poll on the next cron tick
    }
    L.info(`${me.display_name} connected Google ${ok.join(', ') || '(nothing)'}${missed.length ? `; not granted: ${missed.join(', ')}` : ''}`)
    return back({ google: ok.join(','), ...(missed.length ? { google_missed: missed.join(',') } : {}) })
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
    if (G.account(p.id)?.sub === claims.sub) G.saveAccount(p.id, tokens, claims)   // keeps the stored refresh token unless Google sent a new one
    L.info(`${p.display_name} ${created ? 'joined' : 'signed in'} with Google`)
    return `/app?claim=${issueSignIn(ctx, p)}${created ? '&google_new=1' : ''}#home`
  }
}
