import express from 'express'
import { readFileSync } from 'node:fs'
import { buildContext } from './core/context.js'
import { mountAdmin, devOk } from './core/admin.js'
import { startCron } from './core/cron.js'
import { log } from './core/log.js'
import { isValidTz } from './core/geo.js'
import { mountEmail } from './channels/email/index.js'
import { mountGoogle } from './web/google.js'
import { mountLookComments } from './core/lookComments.js'

const L = log('server')
const ctx = await buildContext()
const app = express()
app.use(express.json({ limit: '2mb', verify: (req, _res, buf) => { req.rawBody = buf.toString() } }))
app.use(express.urlencoded({ extended: true }))
app.use('/web', express.static('web'))
app.use('/', express.static('site', { index: 'index.html' }))   // landing page, if present
app.get('/privacy', (_req, res) => res.sendFile('privacy.html', { root: 'site' }))   // Google's consent screen links here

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
  const inv = inviteCode && ctx.people.peekInvite(inviteCode)
  const p = ctx.people.create({ displayName: displayName || inv?.invitee_name || 'New person', tz: isValidTz(tz) ? tz : undefined })
  ctx.people.update(p.id, { onboarding: { step: 'done', via: 'app', pendingInvite: inv ? inviteCode : null } })   // the app is their source; digests and suggestions are gated on 'done'
  if (inv) ctx.people.acceptInvite(inviteCode, p.id)
  const sc = ctx.sources.connect(p.id, 'opportuneApp', { device: device || {} })
  const { appUrl } = await import('./web/routes.js')
  const tg = ctx.plugins.channels.telegram?.deepLink?.(ctx, `link-${sc.token}`)
  res.json({ personId: p.id, ingestUrl: ctx.sources.ingestUrl(sc), manageUrl: appUrl(ctx, p.id), telegramLink: tg, inviter: inv ? ctx.people.get(inv.inviter_id)?.display_name : null })
})

// ---- app state for the web app: my porchlight (with remaining time) and my friends' porchlights, strong vs fading.
// Auth: a source token (the app's ingest token) or a manage token. Reveals state + remaining + distance band, never coordinates.
app.get('/api/app/state', async (req, res) => {
  const { personForToken } = await import('./web/routes.js')
  const me = personForToken(ctx, req.query.token || req.get('x-manage-token') || '')
  if (!me) return res.status(401).json({ error: 'token required' })
  const { porchlight, presence, callMe } = await import('./queries/dropin/porchlight.js')
  const { belief } = await import('./core/belief.js')
  const remaining = l => (l.until ? Math.max(0, Math.round((new Date(l.until) - Date.now()) / 60000)) : null)
  const strength = l => (l.state !== 'open' ? null : l.until == null ? 'steady' : remaining(l) > 45 ? 'strong' : remaining(l) > 10 ? 'fading' : 'last-call')
  const mine = porchlight(ctx, me), myPres = presence(ctx, me.id)
  // a friend's phone number goes out only while their "call me" is on: that is the invitation to use it
  const phoneOf = id => ctx.people.identities(id).find(i => i.channel === 'phone')?.external_id || null
  const callView = (c, id, withPhone) => ({ on: c.on, until: c.until || null, remainingMin: c.on ? c.remainingMin : null, note: c.note || null, ...(withPhone ? { phone: c.on ? phoneOf(id) : null } : {}) })
  // sorted by open-first then distance server-side; the exact metres never leave (a band is enough, and it would let a friend triangulate a home)
  const friends = ctx.people.connections(me.id).filter(f => !f.remote && f.onboarding?.step !== 'shadow').map(f => {
    const rel = f.incoming   // what they let me do
    if (!rel?.effectiveGrants?.askDropin) return null
    const l = porchlight(ctx, f), pres = presence(ctx, f.id), call = callMe(ctx, f)
    const d = myPres.loc && pres.home ? ctx.geo.distanceM(myPres.loc.data, pres.home) : null
    // circles: MY circles for them (private to me); never anything about how they rate me
    return { d, row: { id: f.id, name: f.display_name, avatarUrl: f.avatar_url || null, circles: ctx.circles.of(me.id, f.id).map(c => c.name), story: f.story || null,
      porchlight: { state: l.state, source: l.source, until: l.until || null, remainingMin: remaining(l), strength: strength(l), note: l.note || null },
      callme: callView(call, f.id, true),
      home: pres.isHome ? 'home' : pres.loc ? 'out' : 'unknown', hasHome: !!pres.home,
      distanceBand: d == null ? null : d < 500 ? 'a block away' : d < 2000 ? 'nearby' : d < 8000 ? 'across town' : 'far' } }
  }).filter(Boolean)
  // lit first: "call me" on, then porchlight open, then by distance
  const lit = r => (r.callme.on ? 0 : 2) + (r.porchlight.state === 'open' ? 0 : 1)
  friends.sort((a, b) => lit(a.row) - lit(b.row) || (a.d ?? 1e9) - (b.d ?? 1e9))
  const friendRows = friends.map(x => x.row)
  res.json({ me: { id: me.id, name: me.display_name, avatarUrl: me.avatar_url || null, hasHome: !!myPres.home, atHome: myPres.isHome, onboarding: me.onboarding?.step || null,
      story: me.story || '', defaultNote: me.dropin_note || '',   // ingest { story } / { defaultNote } to set; porchlight.note below is the resolved one (status note, else defaultNote)
      belief: belief(ctx, me),   // { facts: [{ key, value, basis }], at }: what the node thinks is going on, for the home screen's "wrong" buttons
      porchlight: { state: mine.state, source: mine.source, until: mine.until || null, then: mine.then || null, remainingMin: remaining(mine), strength: strength(mine), note: mine.note || null },
      callme: callView(callMe(ctx, me), me.id, false), hasPhone: !!phoneOf(me.id) },
    friends: friendRows, nudges: ctx.nudges.recent(me.id, 20), now: new Date().toISOString() })
})

// ---- app link code: Telegram shows a short code; the app claims it and gets the same bundle as /app/register ----
app.post('/app/claim', async (req, res) => {
  const code = String(req.body?.code || '').trim().toUpperCase()
  const scId = code && ctx.db.kvGet(`applink:${code}`)
  const sc = scId && ctx.sources.get(scId.id || scId)
  if (!sc || (scId.exp && scId.exp < Date.now())) return res.status(404).json({ error: 'code not found or expired; ask for a fresh sign-in link or code' })
  ctx.db.kvSet(`applink:${code}`, null)
  const p = ctx.people.get(sc.person_id)
  const { appUrl } = await import('./web/routes.js')
  res.json({ personId: p.id, displayName: p.display_name, ingestUrl: ctx.sources.ingestUrl(sc), manageUrl: appUrl(ctx, p.id), telegramLink: null, inviter: null })
})

// ---- email magic-link sign-in and address verification (channels/email): /app/email/request, /app/email/verify/:code, /api/app/email ----
mountEmail(app, ctx)

// ---- Google: sign-in and the Google sources (web/google.js, core/google.js): /app/google/*, /api/app/google/*, /auth/google/callback ----
mountGoogle(app, ctx)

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
  if (!inv) return res.status(404).send('This invite has been used or expired.')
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
