import express from 'express'
import { readFileSync } from 'node:fs'
import { buildContext } from './core/context.js'
import { mountAdmin, devOk } from './core/admin.js'
import { startCron } from './core/cron.js'
import { log } from './core/log.js'
import { isValidTz } from './core/geo.js'
import { mountEmail } from './channels/email/index.js'
import { mountWaitlist } from './core/waitlist.js'
import { mountWhatsApp } from './channels/whatsapp/index.js'
import { mountGoogle } from './web/google.js'
import { mountLookComments } from './core/lookComments.js'
import { mountGet } from './web/get.js'
import { mountPrivacy } from './web/privacy.js'
import { mountErase } from './web/erase.js'

const L = log('server')
const ctx = await buildContext()
const app = express()
app.set('trust proxy', 'loopback')   // Caddy (deploy/Caddyfile) is on localhost: req.ip is the visitor's address, for the /app/claim limit
app.use(express.json({ limit: '2mb', verify: (req, _res, buf) => { req.rawBody = buf.toString() } }))
app.use(express.urlencoded({ extended: true }))
app.use('/web', express.static('web'))
mountPrivacy(app)   // /privacy (Google's consent screen links here), with PRIVACY_EMAIL as the contact address; before the static site so /privacy.html gets it too
app.use('/', express.static('site', { index: 'index.html' }))   // landing page, if present
mountGet(app, ctx)   // /get (site/get.html), /api/get, the Android APK and its update check (web/get.js)

// ---- federation surface ----
app.get('/.well-known/opportune', (_req, res) => res.json(ctx.federation.wellKnown()))
// Android App Links: with the signing cert fingerprint(s) here, Android opens https://<this host>/app... links
// (sign-in and email-verify mails) in the shell instead of the browser. ANDROID_CERT_SHA256 is comma-separated
// (debug cert now, release cert later, both while they overlap); unset → 404 and links open in the browser.
app.get('/.well-known/assetlinks.json', (_req, res) => {
  const prints = String(process.env.ANDROID_CERT_SHA256 || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
  if (!prints.length) return res.status(404).json({ error: 'no ANDROID_CERT_SHA256 configured' })
  res.json([{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: process.env.ANDROID_APP_ID || 'club.opportune.app', sha256_cert_fingerprints: prints } }])
})
app.post('/friend/accept', (req, res) => { const r = ctx.federation.acceptIncoming(req.body); res.status(r.error ? 400 : 200).json(r) })   // signed by a not-yet-known key, so verified by invite code instead
app.post('/q', (req, res, next) => ctx.federation.verify(req, res, next), async (req, res) => {
  const { to, kind, text, window, context } = req.body
  res.json(await ctx.query.answerLocal({ from: req.fromPerson.id, to, kind, text, window, context }))
})
app.post('/nudge', (req, res, next) => ctx.federation.verify(req, res, next), async (req, res) => {
  const { to, text, actions, expiresAt } = req.body
  const target = ctx.people.get(to)
  if (!target || target.remote) return res.status(404).json({ error: 'not here' })
  res.json({ ok: true, id: (await ctx.nudges.send(to, { text: `${req.fromPerson.display_name}'s node: ${text}`, actions, expiresAt })).id })
})
app.post('/suggest', (req, res, next) => ctx.federation.verify(req, res, next), async (req, res) => {
  const { to, plugin, repo, setup, why } = req.body
  ctx.events.emit('federation:suggest', { from: req.fromPerson, to: ctx.people.get(to), suggest: { plugin, repo, setup }, why })
  res.json({ ok: true })
})
app.post('/observe', (req, res, next) => ctx.federation.verify(req, res, next), async (req, res) => {
  // a remote node pushing observations its person granted us (e.g. trusted-tier live location)
  const { observations } = req.body
  res.json({ inserted: (await ctx.observations.ingest(req.fromPerson.id, `remote:${req.fromPerson.node_url}`, observations)).length })
})

// ---- data ingest from sources / native apps ----
app.post('/ingest/:source/:token', async (req, res) => {
  try { res.json({ inserted: (await ctx.sources.ingest(req.params.source, req.params.token, req.body, req)).length }) }
  catch (e) { res.status(e.status || 500).json({ error: e.message }) }
})
app.get('/ingest/:source/:token', (req, res) => res.json({ ok: true, source: req.params.source }))   // for apps that probe

// ---- app-first start: the Android app registers itself, optionally with an invite code ----
// Returns the ingest URL (which is the app's credential), a manage link, and a Telegram deep link that binds chat to the same person.
app.post('/app/register', async (req, res) => {
  const { inviteCode, displayName, device, tz } = req.body || {}
  const blocked = ctx.people.joinBlocked(inviteCode)
  if (blocked) return res.status(403).json({ error: inviteCode ? 'that invite has been used up or expired. Ask your friend for a fresh one.' : blocked, inviteOnly: true })
  const inv = inviteCode && ctx.people.peekInvite(inviteCode)
  const p = ctx.people.create({ displayName: displayName || inv?.invitee_name || 'New person', tz: isValidTz(tz) ? tz : undefined })
  ctx.people.update(p.id, { onboarding: { step: 'done', via: 'app', pendingInvite: inv ? inviteCode : null } })   // the app is their source; digests and suggestions are gated on 'done'
  if (inv) ctx.people.acceptInvite(inviteCode, p.id)
  const sc = ctx.sources.connect(p.id, 'opportuneApp', { device: device || {} })
  const { appUrl } = await import('./web/routes.js')
  const tg = ctx.plugins.channels.telegram?.deepLink?.(ctx, `link-${sc.token}`)
  res.json({ personId: p.id, ingestUrl: ctx.sources.ingestUrl(sc), manageUrl: appUrl(ctx, p.id), telegramLink: tg, inviter: inv ? ctx.people.get(inv.inviter_id)?.display_name : null })
})

// public: what the sign-up screen needs to know before anyone is signed in
app.get('/app/config', (_req, res) => res.json({ inviteOnly: ctx.people.inviteOnly }))
// no invite: leave a name, email and city (core/waitlist.js); the admin page lists them
mountWaitlist(app, ctx)

// ---- app state for the web app: my porchlight (with remaining time) and my friends' porchlights, strong vs fading.
// Auth: a source token (the app's ingest token) or a manage token. Reveals state + remaining + distance band, never coordinates.
app.get('/api/app/state', async (req, res) => {
  const { personForToken } = await import('./web/routes.js')
  const me = personForToken(ctx, req.query.token || req.get('x-manage-token') || '')
  if (!me) return res.status(401).json({ error: 'token required' })
  const { appState } = await import('./web/appState.js')
  res.json(appState(ctx, me))
})

// ---- app link code: Telegram shows a short code; the app claims it and gets the same bundle as /app/register ----
// Codes are short (6 chars), so wrong guesses are limited per address: CLAIM_MISSES in CLAIM_WINDOW_MS, then 429.
const claimMisses = new Map()   // ip → [times of wrong codes]
const CLAIM_MISSES = 20, CLAIM_WINDOW_MS = 10 * 60e3
app.post('/app/claim', async (req, res) => {
  const ip = req.ip || req.socket?.remoteAddress || '?'
  const recent = (claimMisses.get(ip) || []).filter(t => t > Date.now() - CLAIM_WINDOW_MS)
  if (recent.length >= CLAIM_MISSES) return res.status(429).json({ error: 'too many wrong codes; wait a few minutes' })
  const code = String(req.body?.code || '').trim().toUpperCase()
  const scId = code && ctx.db.kvGet(`applink:${code}`)
  const sc = scId && ctx.sources.get(scId.id || scId)
  if (!sc || (scId.exp && scId.exp < Date.now())) {
    recent.push(Date.now()); claimMisses.set(ip, recent)
    if (claimMisses.size > 5000) claimMisses.clear()   // a crude cap on memory
    return res.status(404).json({ error: 'code not found or expired; ask for a fresh sign-in link or code' })
  }
  ctx.db.kvSet(`applink:${code}`, null)
  const p = ctx.people.get(sc.person_id)
  const { appUrl } = await import('./web/routes.js')
  res.json({ personId: p.id, displayName: p.display_name, ingestUrl: ctx.sources.ingestUrl(sc), manageUrl: appUrl(ctx, p.id), telegramLink: null, inviter: null })
})

// ---- email magic-link sign-in and address verification (channels/email): /app/email/request, /app/email/verify/:code, /api/app/email ----
mountEmail(app, ctx)

// ---- WhatsApp Cloud API webhook (channels/whatsapp): GET verify handshake, POST inbound messages (signed) ----
mountWhatsApp(app, ctx)

// ---- Google: sign-in and the Google sources (web/google.js, core/google.js): /app/google/*, /api/app/google/*, /auth/google/callback ----
mountGoogle(app, ctx)

// ---- delete a person (web/erase.js, core/erase.js): "Delete my account", the admin route, and /gone from a friend's node ----
mountErase(app, ctx)

// ---- dev / admin-only routes: open when NODE_ENV !== 'production', else need the admin token (?token= or x-admin-token) ----
const dev = (req, res, next) => (devOk(ctx, req) ? next() : res.status(401).json({ error: 'admin token required' }))

// inline comments for the onboarding flow page (site/onboarding.html); kv-backed. The page forwards ?token= as x-admin-token.
// flow-page comments use a shared low-stakes word (COMMENT_TOKEN, default "commentplz"), not the admin token
const commentOk = (req, res, next) => (req.get('x-comment-token') || req.query.ctoken) === (process.env.COMMENT_TOKEN || 'commentplz') ? next() : res.status(401).json({ error: 'comment token required' })
app.get('/api/flow-comments', commentOk, (_req, res) => res.json(ctx.db.kvGet('flowComments') || []))
app.post('/api/flow-comments', commentOk, (req, res) => {
  const list = ctx.db.kvGet('flowComments') || []
  const { node, text, author } = req.body || {}
  if (!node || !text) return res.status(400).json({ error: 'node and text required' })
  const c = { id: Date.now().toString(36), node, text: String(text).slice(0, 2000), author: String(author || 'anon').slice(0, 40), at: new Date().toISOString() }
  list.push(c); ctx.db.kvSet('flowComments', list); res.json(c)
})
app.delete('/api/flow-comments/:id', commentOk, (req, res) => { ctx.db.kvSet('flowComments', (ctx.db.kvGet('flowComments') || []).filter(c => c.id !== req.params.id)); res.json({ ok: true }) })

// comments that visitors leave on the looks pages (/looks.html, /look.html): open to write, admin-only to read at /looks/comments
mountLookComments(app, ctx, dev)

// ---- invites land here; hand off to a channel's onboarding ----
app.get('/i/:code', (req, res) => {
  const inv = ctx.people.peekInvite(req.params.code)
  if (!inv) return res.status(404).type('html').send(readFileSync('web/invite-gone.html', 'utf8'))
  const inviter = ctx.people.get(inv.inviter_id)
  const tg = ctx.plugins.channels.telegram?.deepLink?.(ctx, req.params.code)
  const who = esc(inviter.display_name || 'A friend')
  const headline = `${who} invited you to opportune.`
  res.type('html').send(readFileSync('web/invite.html', 'utf8')
    .replaceAll('{{headline}}', headline).replaceAll('{{inviter}}', who)
    .replaceAll('{{app}}', `/app?invite=${encodeURIComponent(req.params.code)}`).replaceAll('{{tgDisplay}}', tg ? '' : 'display:none')
    .replaceAll('{{tg}}', tg || '#').replaceAll('{{code}}', esc(req.params.code)).replaceAll('{{node}}', esc(ctx.people.nodeUrl)))
})
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)

// ---- admin overview (people, connectors, token spend): core/admin.js. ADMIN_TOKEN in .env. ----
mountAdmin(app, ctx)

// ---- local/debug API ----
app.get('/api/health', (_req, res) => res.json({ ok: true, people: ctx.people.all().length, llm: ctx.llm.enabled }))
app.get('/api/people', dev, (_req, res) => res.json(ctx.people.all().map(p => ({ id: p.id, name: p.display_name, friends: ctx.people.friendsOf(p.id).length }))))
app.post('/api/dev/opportunity', dev, async (req, res) => res.json(await ctx.opportunities.add('dev', req.body)))

// ---- web management UI (web/routes.js is built as an addon; optional) ----
try { const { mountWeb } = await import('./web/routes.js'); await mountWeb(app, ctx) } catch (e) { if (e.code !== 'ERR_MODULE_NOT_FOUND') L.error('web routes failed:', e.message) }
// feedback from the app's top-right mark (web/feedback.js → web/feedback-api.js; read with scripts/feedback.sh)
try { const { mountFeedback } = await import('./web/feedback-api.js'); mountFeedback(app, ctx) } catch (e) { L.error('feedback routes failed:', e.message) }

// ---- channels start (telegram long-polls; fcm just needs creds) ----
for (const ch of Object.values(ctx.plugins.channels)) {
  try { await ch.start?.(ctx) } catch (e) { L.error(`channel ${ch.id} failed to start:`, e.message) }
}
try { const { warnIfBroken } = await import('./channels/fcm/index.js'); await warnIfBroken(ctx) } catch (e) { L.warn('push-broken check failed:', e.message) }
startCron(ctx)

const port = Number(process.env.PORT || 3400)
app.listen(port, () => L.info(`opportune node at ${ctx.people.nodeUrl} (port ${port}), llm ${ctx.llm.enabled ? 'on' : 'OFF'}`))
