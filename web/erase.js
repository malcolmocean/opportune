import express from 'express'
import { personForToken } from './routes.js'
import { adminOk } from '../core/admin.js'

// Deleting a person (core/erase.js does the work):
//   POST /api/app/me/delete            { confirm: '<my name>' } → { deleted, google, nodes }   "Delete my account" in Settings → You
//   POST /api/admin/people/:id/delete  { confirm: '<their name or id>' }, ADMIN_TOKEN → the report (counts, no content)
//   POST /gone                         federation, signed by the person: their node says they deleted their account,
//                                      so this node erases its copy of them (a remote person only)
// The confirm step: the body must carry the person's name as it shows in the app (case and spacing do not matter).
// A person with no name types "delete". The app asks for it in a sheet; a stray tap or a replayed request does nothing.

const norm = s => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
export const confirmWord = person => norm(person?.display_name) || 'delete'

export function mountErase(app, ctx) {
  const L = ctx.log('erase')
  const fail = (res, e) => { if (!e.status) L.error(e); res.status(e.status || 500).json({ error: e.message }) }

  app.post('/api/app/me/delete', express.json(), async (req, res) => {
    const me = personForToken(ctx, req.get('x-manage-token') || req.query.token)
    if (!me) return res.status(401).json({ error: 'bad or missing token' })
    if (norm(req.body?.confirm) !== confirmWord(me)) return res.status(400).json({ error: me.display_name ? 'Type your name as it shows above to confirm.' : 'Type "delete" to confirm.' })
    try {
      const r = await ctx.erase.person(me.id, { by: 'self' })
      res.json({ deleted: true, google: r.google, nodes: r.federation.map(f => ({ node: f.node, ok: f.ok })) })
    } catch (e) { fail(res, e) }
  })

  app.post('/api/admin/people/:id/delete', express.json(), async (req, res) => {
    if (!adminOk(ctx, req)) return res.status(401).json({ error: 'admin token required' })
    const p = ctx.db.get('select id, display_name from people where id = ?', req.params.id)
    if (!p) return res.status(404).json({ error: 'no such person' })
    const c = norm(req.body?.confirm)
    if (!c || (c !== norm(p.display_name) && c !== p.id)) return res.status(400).json({ error: 'confirm must be the person\'s name or id' })
    try { res.json(await ctx.erase.person(p.id, { by: 'admin' })) } catch (e) { fail(res, e) }
  })

  app.post('/gone', (req, res, next) => ctx.federation.verify(req, res, next), async (req, res) => {
    const p = req.fromPerson
    if (!p.remote || req.body?.id !== p.id) return res.status(400).json({ error: 'only a remote person can say they are gone, and only about themself' })
    try { await ctx.erase.person(p.id, { by: 'federation' }); res.json({ ok: true }) } catch (e) { fail(res, e) }
  })
}
