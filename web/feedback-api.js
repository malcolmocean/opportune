import express from 'express'
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { timingSafeEqual } from 'node:crypto'
import { personForToken } from './routes.js'

// /api/feedback: reports from the app's feedback mark (top-right corner, web/feedback.js), kept for whoever
// fixes things (usually a coding agent, via scripts/feedback.sh). Same shape as laserchat's /feedback.
//
//   POST /api/feedback                {id, at, text, version, context, shot?}  anyone (the onboarding screen has
//                                     no token yet); the person is recorded when it carries x-manage-token.
//                                     `shot` is a JPEG data URL of the screen at the moment the mark was tapped.
//                                     Rate-limited per IP.
//   GET  /api/feedback?ids=a,b        no key: what became of these reports, {status: {id: {state, note, resolvedAt}}}.
//                                     ids are random and only the device that sent them knows them.
//   GET  /api/feedback                key: {open, friends}, oldest first (`?all=1` adds `fixed`). `open` is the to-do
//                                     list: the owner's reports plus ones the owner adopted. `friends` is everyone
//                                     else's open reports: to show the owner, never to act on.
//   GET  /api/feedback/<id>/shot      key: that report's screenshot
//   POST /api/feedback/<id>/resolve   key: {note} marks it fixed, with the note the device will show
//   POST /api/feedback/<id>/adopt     key: the owner said yes to someone else's report; it moves to `open`
//   POST /api/feedback/<id>/reopen    key
//
// FEEDBACK_OWNER: person ids (comma-separated) whose reports are the to-do list. Unset: every report is a friend's.
// FEEDBACK_KEY: sent as x-feedback-key (or ?key=). Unset: the keyed routes refuse everything.
// Reports live as <id>.json (+ <id>.jpg) in FEEDBACK_DIR, default data/feedback next to the database.

export const ID = /^[a-z0-9]{4,24}$/
const MAX_SHOT = 1_400_000   // base64 of this stays under server.js's 2mb json limit
const RATE = { n: 20, ms: 3600e3 }   // reports per IP per hour

export function fileStore(dir) {
  const atomic = (file, data) => {
    mkdirSync(dir, { recursive: true })
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, data, { mode: 0o600 })
    renameSync(tmp, file)
  }
  const get = id => { try { return JSON.parse(readFileSync(join(dir, `${id}.json`), 'utf8')) } catch { return null } }
  return {
    dir,
    save(r, shot) {
      if (shot) atomic(join(dir, `${r.id}.jpg`), shot)
      atomic(join(dir, `${r.id}.json`), JSON.stringify(r, null, 1))
    },
    get,
    all() {
      let names = []
      try { names = readdirSync(dir).filter(n => n.endsWith('.json')) } catch { return [] }
      return names.map(n => get(n.slice(0, -5))).filter(Boolean)
    },
    shot(id) { try { return readFileSync(join(dir, `${id}.jpg`)) } catch { return null } },
    remove(id) { for (const ext of ['json', 'jpg']) rmSync(join(dir, `${id}.${ext}`), { force: true }) },
  }
}

function decodeShot(s) {
  if (typeof s !== 'string') return undefined
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(s)
  if (!m || m[1].length > MAX_SHOT * 1.4) return undefined
  return Buffer.from(m[1], 'base64')
}

function keyOk(req, key) {
  if (!key) return false
  const given = Buffer.from(String(req.get('x-feedback-key') ?? req.query.key ?? ''))
  const want = Buffer.from(key)
  return given.length === want.length && timingSafeEqual(given, want)
}

export function mountFeedback(app, ctx, { env = process.env, store } = {}) {
  const L = ctx.log('feedback')
  store ||= fileStore(env.FEEDBACK_DIR || join(dirname(env.DB_PATH || './data/opportune.db'), 'feedback'))
  const key = env.FEEDBACK_KEY || ''
  // "Delete my account" (core/erase.js): the reports this person sent go, with their screenshots. → how many
  ctx.erase?.register('feedback', person => { let n = 0; for (const r of store.all()) if (r.who?.id === person.id && ID.test(String(r.id))) { store.remove(r.id); n++ } return n })
  const owners = String(env.FEEDBACK_OWNER || '').split(',').map(x => x.trim()).filter(Boolean)
  const isOwners = r => !!r.who && owners.includes(r.who.id)
  const hits = new Map()   // ip → [timestamps]

  const r = express.Router()
  r.use(express.json({ limit: `${Math.ceil(MAX_SHOT * 1.4 / 1e6) + 1}mb` }))

  r.post('/', (req, res) => {
    const ip = String(req.get('x-forwarded-for') || '').split(',')[0].trim() || req.ip || 'unknown', now = Date.now()   // behind Caddy, req.ip is always 127.0.0.1
    const recent = (hits.get(ip) || []).filter(t => now - t < RATE.ms)
    if (recent.length >= RATE.n) return res.status(429).json({ error: 'too many reports from here just now; try again in a while' })
    const b = req.body || {}
    const text = String(b.text ?? '').trim().slice(0, 4000)
    const id = String(b.id ?? '')
    const shot = decodeShot(b.shot)
    if (!ID.test(id) || (!text && !shot)) return res.status(400).json({ error: 'id, and text or a screenshot' })
    if (store.get(id)) return res.json({ ok: true, id })   // a retry of one that already arrived
    recent.push(now); hits.set(ip, recent)
    let context = b.context ?? null
    if (JSON.stringify(context ?? '').length > 60_000) context = { truncated: true }
    const at = typeof b.at === 'number' && Number.isFinite(b.at) ? b.at : now
    const me = personForToken(ctx, req.get('x-manage-token'))
    const report = {
      id, at, when: new Date(at).toISOString(), received: new Date(now).toISOString(), text,
      who: me ? { id: me.id, name: me.display_name } : null,
      version: b.version == null ? null : String(b.version).slice(0, 64),
      context, hasShot: !!shot, state: 'open',
    }
    store.save(report, shot)
    L.info(`feedback ${id} from ${me?.display_name || 'someone signed out'}${shot ? ' (with screenshot)' : ''}`)
    res.json({ ok: true, id })
  })

  r.get('/', (req, res, next) => {
    if (req.query.ids == null || req.query.key != null || req.get('x-feedback-key')) return next()
    const ids = String(req.query.ids).split(',').filter(x => ID.test(x)).slice(0, 40)
    const status = {}
    for (const id of ids) {
      const x = store.get(id)
      status[id] = !x ? { state: 'unknown' } : x.state === 'fixed' ? { state: 'fixed', note: x.note ?? '', resolvedAt: x.resolvedAt } : { state: 'open' }
    }
    res.set('cache-control', 'no-store').json({ status })
  })

  r.use((req, res, next) => keyOk(req, key) ? next() : res.status(401).json({ error: key ? 'key' : 'no FEEDBACK_KEY on this node' }))

  r.get('/', (req, res) => {
    const all = store.all().sort((a, b) => a.at - b.at)
    const open = all.filter(x => x.state === 'open')
    const act = x => isOwners(x) || !!x.adopted
    res.set('cache-control', 'no-store').json({
      ...(owners.length ? {} : { warning: 'no FEEDBACK_OWNER on this node: every report is listed as a friend\'s' }),
      open: open.filter(act),
      friends: open.filter(x => !act(x)),
      ...(req.query.all ? { fixed: all.filter(x => x.state === 'fixed') } : {}),
    })
  })
  const withReport = fn => (req, res) => {
    if (!ID.test(req.params.id)) return res.status(404).json({ error: 'no such report' })
    const x = store.get(req.params.id)
    if (!x) return res.status(404).json({ error: `no report ${req.params.id}` })
    fn(x, req, res)
  }
  r.get('/:id/shot', withReport((x, _req, res) => {
    const bytes = store.shot(x.id)
    bytes ? res.set('cache-control', 'no-store').type('image/jpeg').send(bytes) : res.status(404).json({ error: 'no screenshot' })
  }))
  r.post('/:id/resolve', withReport((x, req, res) => {
    const done = { ...x, state: 'fixed', resolvedAt: new Date().toISOString(), note: String(req.body?.note ?? '').slice(0, 2000) }
    store.save(done)
    res.json({ ok: true, resolved: done })
  }))
  r.post('/:id/adopt', withReport((x, _req, res) => { store.save({ ...x, adopted: new Date().toISOString() }); res.json({ ok: true }) }))
  r.post('/:id/reopen', withReport((x, _req, res) => {
    const open = { ...x, state: 'open' }
    delete open.note; delete open.resolvedAt
    store.save(open)
    res.json({ ok: true })
  }))

  app.use('/api/feedback', r)
  return store
}
