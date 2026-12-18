// /api/app/schedule: scheduled porchlight and call me blocks (core/blocks.js). Same token auth as the rest of /api/app.
//   GET                      → { blocks, upcoming, share, calendar } (what /api/app/state has as me.schedule)
//   POST     { kind, state?, date? | days?, start, end, note?, untilDate? }  → { block }
//   PATCH    /:id { any of those but kind }                                  → { block }
//   DELETE   /:id                                                            → { deleted }
//   POST     /:id/skip { date, skip? }   one date of a weekly block off (skip false: back on) → { block }
//   POST     /:id/change { date, start?, end?, note? }   one date of a weekly block at another time → { block }
//   PUT      /settings { share?, calendar?: { on?, porchlight?: [words], callme?: [words] } } → the settings
import { scheduleOf } from './appState.js'

const KEYWORDS_MAX = 5, KEYWORD_LEN = 40

export function mountScheduleApi(appApi, ctx) {
  const send = (res, r) => (r?.error ? res.status(400).json(r) : res.json(r))
  appApi.get('/schedule', (req, res) => res.json(scheduleOf(ctx, req.me)))
  appApi.post('/schedule', (req, res) => send(res, ctx.blocks.create(req.me.id, req.body || {}, { origin: 'app' })))
  appApi.patch('/schedule/:id', (req, res) => send(res, ctx.blocks.update(req.me.id, req.params.id, req.body || {})))
  appApi.delete('/schedule/:id', (req, res) => {
    const ok = ctx.blocks.remove(req.me.id, req.params.id)
    return ok ? res.json({ deleted: true }) : res.status(404).json({ error: 'no such block' })
  })
  appApi.post('/schedule/:id/skip', (req, res) => send(res, ctx.blocks.skip(req.me.id, req.params.id, req.body?.date, req.body?.skip !== false)))
  appApi.post('/schedule/:id/change', (req, res) => { const { date, ...change } = req.body || {}; send(res, ctx.blocks.except(req.me.id, req.params.id, date, change)) })
  appApi.put('/schedule/settings', (req, res) => {
    const b = req.body || {}
    const pol = ctx.people.policy(req.me.id)
    const patch = {}
    if ('share' in b) { if (typeof b.share !== 'boolean') return res.status(400).json({ error: 'share is true or false' }); patch.shareSchedule = b.share }
    if ('calendar' in b) {
      const c = b.calendar || {}, cur = ctx.blocks.calendarSettings(req.me.id), next = { ...cur }
      if ('on' in c) { if (typeof c.on !== 'boolean') return res.status(400).json({ error: 'calendar.on is true or false' }); next.on = c.on }
      for (const k of ['porchlight', 'callme']) {
        if (!(k in c)) continue
        const words = (Array.isArray(c[k]) ? c[k] : String(c[k] || '').split(',')).map(w => String(w).trim().replace(/\s+/g, ' ').slice(0, KEYWORD_LEN)).filter(Boolean)
        if (!words.length) return res.status(400).json({ error: `at least one word for ${k}` })
        next[k] = [...new Set(words)].slice(0, KEYWORDS_MAX)
      }
      patch.scheduleCalendar = next
    }
    ctx.people.update(req.me.id, { policy: { ...pol, ...patch } })
    res.json({ share: ctx.people.policy(req.me.id).shareSchedule !== false, calendar: ctx.blocks.calendarSettings(req.me.id) })
  })
}
