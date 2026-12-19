import express from 'express'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TIER_DEFAULTS } from '../core/people.js'
import { EFFORTS, LEVELS, VERDICTS, KIND_EFFORT, KIND_LABELS } from '../core/circles.js'
import { isValidTz } from '../core/geo.js'
import { TOOLS, toolUrl } from '../core/tools.js'
import { SERVICES as GOOGLE_SERVICES } from '../core/google.js'
import QRCode from 'qrcode'
import { mountChannelsApi } from './channels.js'
import { mountScheduleApi } from './schedule.js'
import { issueSignIn } from '../channels/email/index.js'

// Web surface: /app (web/app.js) is the whole UI: porchlight, nudges, people, sources, review, map, settings.
// /api/manage/* and /api/app/* are its JSON, authenticated by one token (a manage token or the app's own ingest token).

const here = dirname(fileURLToPath(import.meta.url))
const TIERS = ['acquaintance', 'friend', 'trusted']
const GRANT_KEYS = Object.keys(TIER_DEFAULTS.trusted)
const POLICY_KEYS = ['quietHours', 'maxNudgesPerDay', 'dropinDefault', 'dropinWindows', 'digestHour']
const LOCATION_WINDOW_MS = 3 * 3600e3
const MAX_MULTIPLE = 30     // webhook endpoints per person
const PARTY_MAX_USES = 200   // a leaked flyer can't make more friends than this
const LINK_KINDS = ['print', 'phone']
const HANDOFF_TTL_MS = 10 * 60e3   // a sign-in hand-off code (Safari → the Home Screen app) lives this long, and works once
const isShadow = p => p?.onboarding?.step === 'shadow'

// Generate (or reuse) a manage token for a person.
// Stored twice in kv: manage:<token> → { personId, created } and manage:person:<id> → token.
export function manageToken(ctx, personId) {
  const person = ctx.people.get(personId)
  if (!person) throw new Error('no such person')
  let token = ctx.db.kvGet(`manage:person:${personId}`)
  if (!token || ctx.db.kvGet(`manage:${token}`)?.personId !== personId) {
    token = randomBytes(18).toString('base64url')
    ctx.db.kvSet(`manage:${token}`, { personId, created: new Date().toISOString() })
    ctx.db.kvSet(`manage:person:${personId}`, token)
  }
  return token
}
// The app, signed in: /app?token=<manage token>[#screen]. The app reads ?token= once and keeps it.
export const appUrl = (ctx, personId, hash = '') => `${ctx.people.nodeUrl}/app?token=${manageToken(ctx, personId)}${hash ? `#${hash}` : ''}`
// Legacy name and shape (links already sent out, cron hints): /web/manage?token= redirects to /app?token=.
export const manageUrl = (ctx, personId) => `${ctx.people.nodeUrl}/web/manage?token=${manageToken(ctx, personId)}`

// Resolve a token to a local, non-shadow person: a manage token, or the opportune app's own ingest token.
// Other sources' ingest tokens (OwnTracks, Overland, ...) sit in third-party apps and don't carry manage rights.
export function personForToken(ctx, token) {
  if (!token || typeof token !== 'string' || token.length > 200) return null
  const sc = ctx.sources.byToken(token)
  const personId = ctx.db.kvGet(`manage:${token}`)?.personId || (sc?.source_id === 'opportuneApp' && sc.enabled ? sc.person_id : null)
  if (!personId) return null
  const p = ctx.people.get(personId)
  if (!p || p.remote || isShadow(p)) return null
  return p
}

export async function mountWeb(app, ctx) {
  const L = ctx.log('web')
  const page = name => (_req, res) => res.type('html').send(readFileSync(join(here, name), 'utf8'))
  app.get('/web/map', page('map.html'))
  // the Web Push service worker (web/sw.js), at the root so its scope covers /app
  app.get('/sw.js', (_req, res) => res.type('application/javascript').set('cache-control', 'no-cache').send(readFileSync(join(here, 'sw.js'), 'utf8')))
  app.get('/app', page('app.html'))   // the user-facing app (web/app.js); see docs/APP-BRIDGE.md
  app.get('/app/opjack', page('app.html'))   // one-click opjack: opjack's account page lands here as /app/opjack/#token=<read token>; web/app.js takes it from there
  app.get('/app/print', page('print.html'))   // party flyer + business cards for my party link (web/print.js); signed in with the app's token
  // the old management page is folded into the app; old links (and #people/#review/#sources hashes, which browsers keep across a redirect) still land
  app.get('/web/manage', (req, res) => res.redirect(302, `/app${req.query.token ? `?token=${encodeURIComponent(String(req.query.token))}` : ''}`))

  const auth = (req, res, next) => {
    const token = req.get('x-manage-token') || req.query.token
    const me = personForToken(ctx, token)
    if (!me) return res.status(401).json({ error: 'bad or missing token' })
    req.me = me
    next()
  }
  const api = express.Router()
  api.use(express.json({ limit: '256kb' }))
  api.use(auth)

  const friendView = (me, f) => {
    const mine = { tier: f.tier, travel: f.travel, note: f.note, grants: f.grants || {}, via: f.via || {}, vouch: f.vouch, policy: f.rel_policy || {} }
    const theirs = ctx.people.rel(f.id, me.id)
    const shadow = isShadow(f)
    const out = {
      id: f.id, displayName: f.display_name, remote: !!f.remote, shadow, nodeUrl: f.node_url,
      rel: {
        tier: mine.tier, travel: mine.travel, note: mine.note || '',
        circles: ctx.circles.of(me.id, f.id).map(c => c.id),   // my circles for them: private, never sent to them
        policy: mine.policy,                                    // my per-person override of circle policy: { nudgeUpTo?, kinds?, travel? }
        grants: mine.grants, effectiveGrants: { ...TIER_DEFAULTS[mine.tier], ...mine.grants },
        via: { tier: mine.via.tier || null, openToIntro: !!mine.via.openToIntro }, vouch: !!mine.vouch,
        joined: mine.via.joined ? { label: mine.via.joined.label || null, at: mine.via.joined.at || null } : null,   // how we met, when it was through one of my links
      },
      // their edge toward me: never includes their travel, note or circles
      theirs: theirs ? { tier: theirs.tier, effectiveGrants: theirs.effectiveGrants, vouch: !!theirs.vouch } : null,
      lastLocationAgeMin: null,
    }
    if (theirs?.effectiveGrants?.seeLocationLive) {
      const loc = ctx.observations.latest(f.id, 'location', { within: LOCATION_WINDOW_MS })
      if (loc) out.lastLocationAgeMin = ctx.geo.minutesAgo(loc.at)
    }
    return out
  }
  const manifestView = m => ({ id: m.id, name: m.name, description: m.description, kinds: m.kinds, repo: m.repo, hasIngest: !!m.ingest, hasPoll: !!m.poll, google: m.google || null, multiple: !!m.multiple,
    tool: m.tool ? { id: m.tool, name: TOOLS[m.tool]?.name || m.tool, url: toolUrl(ctx.env, m.tool) } : null, ingestHelp: m.ingestHelp || null,
    setup: (m.setup || []).map(s => ({ key: s.key, type: s.type, label: s.label, choices: s.choices, instructions: s.instructions })) })
  const decisionsFor = (id, limit = 50) => ctx.judge.reviewable(id, null, { limit })
    .map(d => ({ id: d.id, verdict: d.verdict, reasoning: d.reasoning, rating: d.rating, ratingNote: d.rating_note, ratedAt: d.rated_at, createdAt: d.created_at,
      nudgeId: d.nudge_id, opportunity: { summary: d.summary, kind: d.kind, trigger: d.trigger_id, expiresAt: d.expires_at } }))

  api.get('/me', (req, res) => {
    const me = req.me
    const connected = ctx.sources.forPerson(me.id).map(sc => {
      const m = ctx.plugins.sources[sc.source_id]
      // googleWrite: this Google source's grant holds a write scope (the person said yes at the first tap on a write button, or connected before the connect became read only: core/google.js SERVICES)
      return { id: sc.id, sourceId: sc.source_id, name: m?.name || sc.source_id, config: redact(sc.config, m), enabled: !!sc.enabled, lastPollAt: sc.last_poll_at, lastError: sc.last_error, ingestUrl: m?.ingest ? ctx.sources.ingestUrl(sc) : null, ...(m?.google ? { googleWrite: ctx.google.canWrite(me.id, m.google) } : {}) }
    })
    const contacts = ctx.db.get('select count(*) c from contacts where owner_id = ?', me.id)?.c ?? 0
    res.json({
      person: { id: me.id, displayName: me.display_name, tz: me.tz, nodeUrl: me.node_url, contactsSynced: contacts },
      policy: ctx.people.policy(me.id),
      tierDefaults: TIER_DEFAULTS,
      circles: ctx.circles.list(me.id),
      circleSchema: circleSchema(),
      friends: ctx.people.friendsOf(me.id).map(f => friendView(me, f)).sort(byName),
      sources: { connected, available: Object.values(ctx.plugins.sources).map(manifestView) },
      decisions: decisionsFor(me.id),
      nudges: ctx.nudges.recent(me.id, 30).map(n => ({ id: n.id, text: n.text, decisionId: n.decision_id, channel: n.channel, response: n.response, respondedAt: n.responded_at, createdAt: n.created_at })),
    })
  })

  api.patch('/friends/:id', (req, res) => {
    const me = req.me, fid = req.params.id
    const existing = ctx.people.rel(me.id, fid)
    if (!existing || !ctx.people.get(fid)) return res.status(404).json({ error: 'not a friend' })
    const b = req.body || {}, patch = {}
    if ('tier' in b) { if (!TIERS.includes(b.tier)) return res.status(400).json({ error: 'bad tier' }); patch.tier = b.tier }
    if ('circles' in b) {   // replaces my circles for them; [] = in no circle
      if (!Array.isArray(b.circles) || b.circles.some(c => typeof c !== 'string')) return res.status(400).json({ error: 'circles must be an array of circle ids' })
      if (b.circles.some(c => !ctx.circles.get(me.id, c))) return res.status(400).json({ error: 'not one of your circles' })
      patch.circles = b.circles
    }
    if ('policy' in b) {
      if (b.policy !== null && (typeof b.policy !== 'object' || Array.isArray(b.policy))) return res.status(400).json({ error: 'policy must be an object' })
      patch.policy = b.policy === null ? { nudgeUpTo: null, kinds: null } : b.policy   // null = follow my circles again (travel stays)
    }
    if ('vouch' in b) patch.vouch = !!b.vouch
    if ('travel' in b) { const t = Number(b.travel); if (!Number.isInteger(t) || t < 0 || t > 3) return res.status(400).json({ error: 'travel is 0..3' }); patch.travel = t }
    if ('note' in b) { if (typeof b.note !== 'string' || b.note.length > 4000) return res.status(400).json({ error: 'bad note' }); patch.note = b.note }
    if ('grants' in b) {
      if (!b.grants || typeof b.grants !== 'object') return res.status(400).json({ error: 'grants must be an object' })
      const g = { ...(existing.grants || {}) }
      for (const [k, v] of Object.entries(b.grants)) {
        if (!GRANT_KEYS.includes(k)) return res.status(400).json({ error: `unknown grant ${k}` })
        if (v === null) delete g[k]; else g[k] = !!v      // null = back to the tier default
      }
      patch.grants = g
    }
    if ('via' in b) {
      if (!b.via || typeof b.via !== 'object') return res.status(400).json({ error: 'via must be an object' })
      const v = { ...(existing.via || {}) }
      if ('tier' in b.via) { if (b.via.tier != null && !['acquaintance', 'friend'].includes(b.via.tier)) return res.status(400).json({ error: 'via.tier is acquaintance|friend' }); if (b.via.tier == null) delete v.tier; else v.tier = b.via.tier }
      if ('openToIntro' in b.via) v.openToIntro = !!b.via.openToIntro
      patch.via = v
    }
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'nothing to change' })
    try { ctx.people.setRel(me.id, fid, patch) } catch (e) { if (e.status === 400) return res.status(400).json({ error: e.message }); throw e }
    const f = ctx.people.friendsOf(me.id).find(x => x.id === fid)
    res.json({ friend: friendView(me, f) })
  })

  api.post('/friends/:id/invite-link', (req, res) => {
    const me = req.me, fid = req.params.id
    const rel = ctx.people.rel(me.id, fid), f = ctx.people.get(fid)
    if (!rel || !f) return res.status(404).json({ error: 'not a friend' })
    // from a shadow's row: the link carries the shadow's id, so accepting it merges the shadow into whoever joins (core/identities.js)
    const inv = ctx.people.invite(me.id, { inviteeName: f.display_name, circle: ctx.circles.of(me.id, fid)[0]?.id || null, tier: rel.tier, shadowId: isShadow(f) ? f.id : null })
    res.json(inv)
  })

  // Circles: my private groups of friends, each with a nudge policy (core/circles.js). Friends never see them.
  const circleOut = c => c && { ...c, members: ctx.circles.members(c.ownerId, c.id).length }
  api.get('/circles', (req, res) => res.json({ circles: ctx.circles.list(req.me.id), schema: circleSchema() }))
  api.post('/circles', (req, res) => {
    const r = ctx.circles.create(req.me.id, { name: req.body?.name, policy: req.body?.policy })
    if (r.error) return res.status(400).json({ error: r.error })
    res.json({ circle: circleOut(r.circle) })
  })
  api.patch('/circles/:id', (req, res) => {
    const b = req.body || {}
    for (const k of Object.keys(b)) if (!['name', 'policy', 'isDefault', 'position'].includes(k)) return res.status(400).json({ error: `unknown circle key ${k}` })
    const r = ctx.circles.update(req.me.id, req.params.id, b)
    if (r.error) return res.status(r.error === 'no such circle' ? 404 : 400).json({ error: r.error })
    res.json({ circle: circleOut(r.circle) })
  })
  api.delete('/circles/:id', (req, res) => {
    if (!ctx.circles.remove(req.me.id, req.params.id)) return res.status(404).json({ error: 'no such circle' })
    res.json({ ok: true, circles: ctx.circles.list(req.me.id) })
  })

  api.post('/decisions/:id/rate', (req, res) => {
    const { rating, note } = req.body || {}
    if (!['good', 'bad'].includes(rating)) return res.status(400).json({ error: 'rating is good|bad' })
    const d = ctx.db.get('select id from decisions where id = ? and person_id = ?', req.params.id, req.me.id)
    if (!d) return res.status(404).json({ error: 'no such decision' })
    ctx.judge.rate(d.id, rating, typeof note === 'string' ? note.slice(0, 1000) : undefined)
    res.json({ decision: decisionsFor(req.me.id, 500).find(x => x.id === d.id) })
  })

  api.patch('/policy', (req, res) => {
    const b = req.body || {}, patch = {}
    const hour = h => Number.isInteger(h) && h >= 0 && h <= 23
    for (const k of Object.keys(b)) if (!POLICY_KEYS.includes(k)) return res.status(400).json({ error: `unknown policy key ${k}` })
    if ('quietHours' in b) {
      if (b.quietHours === null) patch.quietHours = { start: null, end: null }
      else if (!b.quietHours || !hour(b.quietHours.start) || !hour(b.quietHours.end)) return res.status(400).json({ error: 'quietHours needs start/end 0..23' })
      else patch.quietHours = { start: b.quietHours.start, end: b.quietHours.end }
    }
    if ('maxNudgesPerDay' in b) { const n = Number(b.maxNudgesPerDay); if (!Number.isInteger(n) || n < 0 || n > 50) return res.status(400).json({ error: 'maxNudgesPerDay 0..50' }); patch.maxNudgesPerDay = n }
    if ('dropinDefault' in b) { if (!['open', 'closed', 'ask'].includes(b.dropinDefault)) return res.status(400).json({ error: 'dropinDefault open|closed|ask' }); patch.dropinDefault = b.dropinDefault }
    if ('digestHour' in b) { if (!hour(b.digestHour)) return res.status(400).json({ error: 'digestHour 0..23' }); patch.digestHour = b.digestHour }
    if ('dropinWindows' in b) {
      if (!Array.isArray(b.dropinWindows) || b.dropinWindows.length > 14) return res.status(400).json({ error: 'dropinWindows must be an array' })
      const ws = []
      for (const w of b.dropinWindows) {
        const days = [...new Set((w?.days || []).map(Number))].filter(d => Number.isInteger(d) && d >= 0 && d <= 6).sort()
        if (!days.length || !hour(w.start) || !hour(w.end)) return res.status(400).json({ error: 'each window needs days[], start, end' })
        ws.push({ days, start: w.start, end: w.end })
      }
      patch.dropinWindows = ws
    }
    const merged = { ...ctx.people.policy(req.me.id), ...patch }
    ctx.people.update(req.me.id, { policy: merged })
    res.json({ policy: ctx.people.policy(req.me.id) })
  })

  api.post('/sources', (req, res) => {
    const { sourceId, config } = req.body || {}
    const m = ctx.plugins.sources[sourceId]
    if (!m) return res.status(404).json({ error: 'unknown source' })
    if (config != null && typeof config !== 'object') return res.status(400).json({ error: 'config must be an object' })
    // "Change settings" on a connected source resubmits the form; the API never echoes secrets, so a blank secret means keep the one we have
    // a source a person can have several of (webhooks): no id → a new one; id → change that one
    const id = req.body?.id == null ? null : String(req.body.id)
    const existing = m.multiple ? (id ? ctx.sources.forPerson(req.me.id).find(s => s.id === id && s.source_id === sourceId) : null)
      : ctx.sources.forPerson(req.me.id).find(s => s.source_id === sourceId)
    if (m.multiple && id && !existing) return res.status(404).json({ error: 'not one of yours' })
    if (m.google && !existing?.enabled) return res.status(400).json({ error: 'connect this one with Google (Sources → Connect Google)' })   // its settings can change once it is connected
    const cfg = {}
    for (const step of m.setup || []) {
      let v = config?.[step.key]
      if (v == null || v === '') { if (step.type === 'secret' && existing?.config?.[step.key] != null) cfg[step.key] = existing.config[step.key]; continue }
      if (step.type === 'choice' && !step.choices?.includes(v)) return res.status(400).json({ error: `${step.key}: pick one of ${step.choices.join(', ')}` })
      if (step.parse && typeof v === 'string') { try { v = step.parse(v) } catch (e) { return res.status(400).json({ error: `${step.key}: ${e.message}` }) } }
      cfg[step.key] = v
    }
    if (m.multiple && !existing && ctx.sources.forPerson(req.me.id).filter(s => s.source_id === sourceId).length >= MAX_MULTIPLE) return res.status(400).json({ error: `at most ${MAX_MULTIPLE} of these` })
    const sc = m.multiple ? (existing ? ctx.sources.setConfig(existing.id, cfg) : ctx.sources.add(req.me.id, sourceId, cfg)) : ctx.sources.connect(req.me.id, sourceId, cfg)
    L.info(`${req.me.display_name} ${existing ? 'changed' : 'connected'} ${sourceId} via web`)
    res.json({ id: sc.id, sourceId, config: redact(sc.config, m), ingestUrl: m.ingest ? ctx.sources.ingestUrl(sc) : null })
  })

  // One of my source configs, by id (a webhook endpoint, or any connected source).
  const mySource = (req, res) => {
    const sc = ctx.sources.get(String(req.params.id))
    if (!sc || sc.person_id !== req.me.id) { res.status(404).json({ error: 'not one of your sources' }); return null }
    return sc
  }
  // A new secret URL; the old one stops at once (a leaked webhook URL, or a phone app's).
  api.post('/sources/:id/rotate', (req, res) => {
    const sc = mySource(req, res); if (!sc) return
    const m = ctx.plugins.sources[sc.source_id]
    if (!m?.ingest || sc.source_id === 'opportuneApp') return res.status(400).json({ error: 'this source has no URL to change' })
    const next = ctx.sources.rotate(sc.id)
    L.info(`${req.me.display_name} made a new URL for ${sc.source_id}`)
    res.json({ id: next.id, ingestUrl: ctx.sources.ingestUrl(next) })
  })
  // The last few POSTs to its URL: when, ok or the error, how many observations, the body (cut) and any LLM trace.
  api.get('/sources/:id/deliveries', (req, res) => {
    const sc = mySource(req, res); if (!sc) return
    const limit = Math.min(20, Math.max(1, Number(req.query.limit) || 5))
    res.json({ deliveries: ctx.sources.deliveries(sc.id, { limit }).map(d => ({ id: d.id, at: d.at, status: d.status, error: d.error, inserted: d.inserted, body: d.body, trace: d.trace })) })
  })
  // Disconnect: stop the source and delete what it brought in (core/sources.js purge). The Google sources go through
  // core/google.js, which also takes the token back at Google when the last one goes.
  api.delete('/sources/:id', async (req, res) => {
    const sc = mySource(req, res); if (!sc) return
    if (sc.source_id === 'opportuneApp') return res.status(400).json({ error: 'this is how the app signs you in; sign out on the phone instead' })
    const g = Object.entries(GOOGLE_SERVICES).find(([, v]) => v.sourceId === sc.source_id)
    try {
      if (g) { await ctx.google.disconnect(req.me.id, [g[0]]); L.info(`${req.me.display_name} disconnected Google ${g[0]}`); return res.json({ sourceId: sc.source_id, google: true }) }
      const r = ctx.sources.disconnect(req.me.id, sc.id)
      L.info(`${req.me.display_name} disconnected ${sc.source_id}`)
      res.json(r)
    } catch (e) { L.error(e); res.status(500).json({ error: e.message }) }
  })

  api.get('/map', (req, res) => {
    const me = req.me
    const loc = p => {
      const o = ctx.observations.latest(p.id, 'location', { within: LOCATION_WINDOW_MS })
      return o ? { lat: o.data.lat, lng: o.data.lng, acc: o.data.acc ?? null, placeName: o.data.placeName || null, at: o.at, ageMin: ctx.geo.minutesAgo(o.at) } : null
    }
    const friends = []
    for (const f of ctx.people.friendsOf(me.id)) {
      const theirs = ctx.people.rel(f.id, me.id)
      if (!theirs?.effectiveGrants?.seeLocationLive) continue
      const l = loc(f)
      if (l) friends.push({ id: f.id, displayName: f.display_name, tier: theirs.tier, ...l })
    }
    res.json({ me: { id: me.id, displayName: me.display_name, location: loc(me) }, friends: friends.sort(byName), windowHours: LOCATION_WINDOW_MS / 3600e3 })
  })

  const onError = (err, _req, res, _next) => {
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'bad json' })
    L.error(err)
    res.status(err.status || 500).json({ error: err.message || 'error' })
  }
  api.use(onError)
  app.use('/api/manage', api)

  // ---- /api/app/*: what web/app.js needs beyond /api/app/state (server.js) and the ingest URL. Same token auth. ----
  const appApi = express.Router()
  appApi.use(express.json({ limit: '64kb' }))
  appApi.use(auth)

  // Everything the app needs to start a session: its ingest URL (the credential it POSTs status/home/nudge
  // responses to), whether Telegram/push are bound, and a Telegram deep link if not. A person who arrived with
  // a manage token (Telegram-first) gets an opportuneApp source connected here so the app has somewhere to post.
  appApi.post('/session', (req, res) => {
    const me = req.me
    const tz = req.body?.tz
    if (isValidTz(tz) && tz !== me.tz) { ctx.people.update(me.id, { tz }); me.tz = tz; L.info(`${me.display_name} is now in ${tz}`) }
    const mine = () => ctx.sources.forPerson(me.id)
    let sc = mine().find(s => s.source_id === 'opportuneApp' && s.enabled)
    if (!sc) { sc = ctx.sources.connect(me.id, 'opportuneApp', { device: req.body?.device || {} }); L.info(`${me.display_name} connected the app via /app`) }
    // the phone shell announcing itself sticks: a browser session later doesn't erase that the app is on a phone
    const dev = req.body?.device
    if (dev?.platform && dev.platform !== 'web' && sc.config?.device?.platform !== dev.platform) { ctx.db.run('update source_configs set config = ? where id = ?', JSON.stringify({ ...sc.config, device: dev }), sc.id); sc = ctx.sources.get(sc.id) }
    const appInstalled = !!sc.config?.device?.platform && sc.config.device.platform !== 'web'
    const identities = ctx.people.identities(me.id)
    const telegramLinked = identities.some(i => i.channel === 'telegram')
    const loc = mine().find(s => s.source_id === 'locationPost' && s.enabled)
    res.json({
      me: { id: me.id, displayName: me.display_name, tz: me.tz, nodeUrl: me.node_url || ctx.people.nodeUrl, onboarding: me.onboarding?.step || null,
        email: identities.find(i => i.channel === 'email')?.external_id || null },
      ingestUrl: ctx.sources.ingestUrl(sc),
      manageUrl: appUrl(ctx, me.id),
      declinedSources: declined(me.id),
      telegramLinked,
      telegramLink: telegramLinked ? null : ctx.plugins.channels.telegram?.deepLink?.(ctx, `link-${sc.token}`) || null,
      pushBound: identities.some(i => i.channel === 'fcm'),
      appPlatform: appInstalled ? sc.config.device.platform : null,   // 'android' | 'ios'
      appInstalled,   // the shell has registered from a phone, so location and push are covered from there even when this session is a browser
      locationPostUrl: loc ? ctx.sources.ingestUrl(loc) : null,
      contactsSynced: ctx.db.get('select count(*) c from contacts where owner_id = ?', me.id)?.c ?? 0,
    })
  })

  // Household (core/households.js): people who share one porchlight. POST { with: friendId } asks that friend (they get a
  // nudge with Yes / No); PATCH { name } names it ('' = the members' names); DELETE leaves it. /api/app/state shows it.
  appApi.post('/household', async (req, res) => {
    const id = typeof req.body?.with === 'string' ? req.body.with : ''
    const r = await ctx.households.propose(req.me.id, id)
    if (r.error) return res.status(400).json(r)
    res.json(r)
  })
  appApi.patch('/household', (req, res) => {
    const r = ctx.households.rename(req.me.id, req.body?.name)
    if (r.error) return res.status(400).json(r)
    res.json(r)
  })
  appApi.delete('/household', (req, res) => res.json({ left: ctx.households.leave(req.me.id) }))

  // "Heading over": ask the friend's agent the dropin question on my behalf and relay the structured answer.
  // The dropin query itself enforces their askDropin grant, rate limits, and the veto nudge in the 'ask' state.
  appApi.post('/friends/:id/dropin', async (req, res) => {
    const me = req.me, f = ctx.people.get(req.params.id)
    if (!f || isShadow(f) || !ctx.people.rel(f.id, me.id)) return res.status(404).json({ error: 'not a friend' })
    const text = typeof req.body?.text === 'string' && req.body.text.trim() ? req.body.text.trim().slice(0, 200) : 'heading over now'
    const ans = await ctx.query.ask({ from: me.id, to: f.id, kind: 'dropin', text })
    L.info(`${me.display_name} → ${f.display_name} dropin: ${ans.answer}`)
    res.json({ friend: { id: f.id, name: f.display_name }, answer: ans.answer, reason: ans.reason || null, text: ans.text || null, confidence: ans.confidence ?? null, revealed: ans.revealed || {} })
  })

  // One-click opjack. opjack's account page ("Connect opportune") mints a read token and sends the browser to
  // /app/opjack/#token=<secret>; web/app.js lifts it out of the fragment and posts it here. It is checked with opjack
  // (GET /v1/info) and then saved as the opjack source's token, the same field a pasted token goes into, keeping the
  // url/networks already set. The token is never logged or echoed back. If opjack can't be reached it is saved anyway
  // (checked: false) and the next poll reports any problem, like a pasted one.
  appApi.post('/opjack', async (req, res) => {
    const m = ctx.plugins.sources.opjack
    if (!m?.check) return res.status(404).json({ error: 'this node doesn\'t have the opjack source' })
    const t = typeof req.body?.token === 'string' ? req.body.token.trim() : ''
    if (!t || t.length > 500 || /\s/.test(t)) return res.status(400).json({ error: 'no opjack token came through' })
    const existing = ctx.sources.forPerson(req.me.id).find(s => s.source_id === 'opjack')
    const config = { ...(existing?.config || {}), token: t }
    let who = null
    try { who = await m.check(ctx, config) } catch (e) {
      if (e.code === 'bad_token') return res.status(400).json({ error: e.status === 403 ? 'opjack says that token can\'t read your chats' : 'opjack didn\'t accept that token' })
      L.warn(`${req.me.display_name}: couldn't check an opjack token (${e.message}); saving it anyway`)
    }
    if (who && !who.scopes.includes('read')) return res.status(400).json({ error: 'that opjack token doesn\'t have the "read" scope' })
    const sc = ctx.sources.connect(req.me.id, 'opjack', config)
    if (who) ctx.db.run('update source_configs set last_error = null where id = ?', sc.id)   // a fresh, working token: the old token's error no longer applies
    L.info(`${req.me.display_name} connected opjack via the opjack hand-off${who ? ` (${who.user || 'unknown user'}, ${who.scopes.join('+')})` : ' (unchecked)'}`)
    res.json({ sourceId: 'opjack', checked: !!who, user: who?.user || null, scopes: who?.scopes || null, config: redact(sc.config, m) })
  })

  // Sources the person has said "not for me" to: hidden on the Sources screen and out of the progress denominator. kv, not a column.
  appApi.patch('/me', (req, res) => {
    const b = req.body || {}
    if (!('declinedSources' in b)) return res.status(400).json({ error: 'nothing to change' })
    if (!Array.isArray(b.declinedSources) || b.declinedSources.some(x => typeof x !== 'string')) return res.status(400).json({ error: 'declinedSources must be an array of source ids' })
    const ids = [...new Set(b.declinedSources.filter(x => ctx.plugins.sources[x]))]
    ctx.db.kvSet(`declined:${req.me.id}`, ids)
    res.json({ declinedSources: ids })
  })

  // "+ invite a friend" in the app: a one-time link; accepting it connects us. Same as Telegram's /invite.
  // circle: which of my circles they land in (an id; default: my default circle). The link never says which.
  appApi.post('/invites', (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().replace(/[^\w\s'.-]/g, '').slice(0, 40) : ''
    if (!name) return res.status(400).json({ error: 'a name, so the link can say who it\'s for' })
    const circle = req.body?.circle == null ? null : ctx.circles.get(req.me.id, String(req.body.circle))
    if (req.body?.circle != null && !circle) return res.status(400).json({ error: 'not one of your circles' })
    // shadow: one of my shadows (a friend not on opportune) this link is for; accepting it merges them into whoever joins
    const shadow = req.body?.shadow == null ? null : ctx.people.friendsOf(req.me.id).find(f => f.id === String(req.body.shadow) && isShadow(f))
    if (req.body?.shadow != null && !shadow) return res.status(400).json({ error: 'not one of your friends who is off opportune' })
    const inv = ctx.people.invite(req.me.id, { inviteeName: name, circle: circle?.id || null, shadowId: shadow?.id || null })
    L.info(`${req.me.display_name} made an invite link for ${name} via /app`)
    const lands = circle || ctx.circles.defaultCircle(req.me.id)
    res.json({ name, circle: lands ? { id: lands.id, name: lands.name } : null, ...inv })
  })

  // Already signed in and opened someone's invite (/app?invite=CODE, e.g. scanning a party QR): connect us, no new account.
  appApi.post('/invites/accept', (req, res) => {
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : ''
    const inv = code && ctx.people.peekInvite(code)
    if (!inv) return res.status(404).json({ error: 'that invite has been used up or expired' })
    if (inv.inviter_id === req.me.id) return res.status(400).json({ error: 'that\'s your own invite' })
    const inviter = ctx.people.acceptInvite(code, req.me.id)
    L.info(`${req.me.display_name} accepted ${inviter.display_name}'s ${inv.max_uses > 1 ? 'party link' : 'invite'} via /app`)
    res.json({ inviter: { id: inviter.id, name: inviter.display_name } })
  })

  // Party links: one QR for a flyer or a business card; everyone who joins through it becomes my friend at its tier.
  // The print page (/app/print) makes and lists them; qrSvg is the link as a QR code, ready to drop into the page.
  const partyView = async l => ({ ...l, qrSvg: await QRCode.toString(l.url, { type: 'svg', margin: 0, errorCorrectionLevel: 'M' }) })
  appApi.get('/party-links', async (req, res) => {
    const kind = req.query.kind
    if (kind != null && !LINK_KINDS.includes(kind)) return res.status(400).json({ error: 'kind is print|phone' })
    res.json({ links: await Promise.all(ctx.people.partyLinks(req.me.id, { kind }).map(partyView)) })
  })
  appApi.post('/party-links', async (req, res) => {
    const b = req.body || {}
    const label = typeof b.label === 'string' ? b.label.trim().slice(0, 60) : ''
    if (!label) return res.status(400).json({ error: 'a label, so you can tell your links apart' })
    const days = b.days == null ? 14 : Number(b.days)
    if (!Number.isInteger(days) || days < 1 || days > 730) return res.status(400).json({ error: 'days is 1..730' })
    const tier = b.tier ?? 'friend'
    if (!TIERS.includes(tier)) return res.status(400).json({ error: 'bad tier' })
    const maxUses = b.maxUses == null ? PARTY_MAX_USES : Number(b.maxUses)
    if (!Number.isInteger(maxUses) || maxUses < 2 || maxUses > 1000) return res.status(400).json({ error: 'maxUses is 2..1000' })
    const kind = b.kind ?? 'print'
    if (!LINK_KINDS.includes(kind)) return res.status(400).json({ error: 'kind is print|phone' })
    const circle = b.circle == null ? null : ctx.circles.get(req.me.id, String(b.circle))
    if (b.circle != null && !circle) return res.status(400).json({ error: 'not one of your circles' })
    const { code } = ctx.people.invite(req.me.id, { label, days, tier, circle: circle?.id || null, maxUses, kind })
    L.info(`${req.me.display_name} made a ${kind} link "${label}" (${tier}, ${days}d)`)
    res.json(await partyView(ctx.people.partyLinks(req.me.id).find(l => l.code === code)))
  })
  appApi.delete('/party-links/:code', (req, res) => {
    if (!ctx.people.revokeInvite(req.me.id, req.params.code)) return res.status(404).json({ error: 'not one of your links' })
    res.json({ ok: true })
  })

  // "That's wrong": the person disputes one fact of the belief card. Stored as a 'correction' observation.
  appApi.post('/corrections', async (req, res) => {
    const { belief, correct } = await import('../core/belief.js')
    const b = req.body || {}
    const keys = belief(ctx, req.me).facts.map(f => f.key)
    if (!keys.includes(b.key)) return res.status(400).json({ error: `key must be one of ${keys.join(', ')}` })
    if (b.actually != null && typeof b.actually !== 'string') return res.status(400).json({ error: 'actually must be text' })
    const row = await correct(ctx, req.me, b)
    L.info(`${req.me.display_name} corrected ${b.key}: "${b.believed}" → "${b.actually || '(no detail)'}"`)
    res.json({ id: row.id, ...row.data, at: row.at })
  })
  // "Wrong" on the AI summary ("What I think is going on for you"): rates its trace, files a correction, and the next summary reads it.
  appApi.post('/summary/wrong', async (req, res) => {
    const { wrong } = await import('../core/summary.js')
    const b = req.body || {}
    if (typeof b.traceId !== 'string') return res.status(400).json({ error: 'traceId required' })
    if (b.actually != null && typeof b.actually !== 'string') return res.status(400).json({ error: 'actually must be text' })
    const row = await wrong(ctx, req.me, b)
    if (!row) return res.status(404).json({ error: 'not your summary' })
    L.info(`${req.me.display_name} said the summary was wrong${b.actually ? `: "${b.actually.slice(0, 80)}"` : ''}`)
    res.json({ id: row.id, ...row.data, at: row.at })
  })

  // "Link your accounts?" (core/links.js): my answer to a link after a shadow merged by an email/phone match. POST { yes }
  appApi.post('/links/:id', async (req, res) => {
    if (typeof req.body?.yes !== 'boolean') return res.status(400).json({ error: 'yes must be true or false' })
    const r = await ctx.links.answer(req.me.id, req.params.id, req.body.yes)
    if (r.error) return res.status(404).json(r)
    res.json(r)
  })

  // "Did you meet?" on a nudge I said yes to. POST { met: true|false } → { met, count }
  appApi.post('/nudges/:id/met', (req, res) => {
    if (typeof req.body?.met !== 'boolean') return res.status(400).json({ error: 'met must be true or false' })
    const n = ctx.nudges.setMet(req.me.id, req.params.id, req.body.met)
    if (!n) return res.status(404).json({ error: 'not one of your yeses' })
    res.json({ met: !!n.met, count: ctx.nudges.metCount(req.me.id) })
  })

  appApi.get('/corrections', (req, res) => {
    res.json(ctx.observations.recent(req.me.id, { kinds: ['correction'], limit: 20 }).map(r => ({ id: r.id, ...r.data, at: r.at })))
  })

  // Sign-in hand-off: a signed-in page makes a one-time code (10 min) that another sign-in place redeems with
  // POST /app/claim. The case it is for: an iPhone Home Screen app has its own storage, so the person who added it from
  // Safari is signed out there. Safari shows the code; the Home Screen app's sign-in takes it (it can paste it).
  appApi.post('/handoff', (req, res) => {
    const code = issueSignIn(ctx, req.me, { ttlMs: HANDOFF_TTL_MS, handoff: true })
    L.info(`${req.me.display_name} made a sign-in hand-off code`)
    res.json({ code, expiresAt: new Date(Date.now() + HANDOFF_TTL_MS).toISOString() })
  })

  mountChannelsApi(appApi, ctx)   // Settings → where nudges reach you (web/channels.js)
  mountScheduleApi(appApi, ctx)   // scheduled porchlight / call me blocks (web/schedule.js, core/blocks.js)

  appApi.use(onError)
  app.use('/api/app', appApi)
  L.info('app at /app')

  function declined(personId) { const v = ctx.db.kvGet(`declined:${personId}`); return Array.isArray(v) ? v : [] }
}

const byName = (a, b) => (a.displayName || '').localeCompare(b.displayName || '')
// Hide secret setup values when echoing config back to the browser.
function redact(config, manifest) {
  const out = { ...(config || {}) }
  for (const s of manifest?.setup || []) if (s.type === 'secret' && out[s.key]) out[s.key] = '••••••'
  return out
}

// What the circle editor needs to draw its controls: the effort levels, the verdicts, and each opportunity kind with its default effort.
function circleSchema() {
  return { levels: LEVELS, efforts: EFFORTS, verdicts: VERDICTS, kinds: Object.entries(KIND_EFFORT).map(([kind, effort]) => ({ kind, effort, label: KIND_LABELS[kind] || kind })) }
}
