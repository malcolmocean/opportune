import { subscribe, unsubscribe, publicKey } from '../channels/webpush/index.js'
import { linkCode as whatsappLink, unlink as whatsappUnlink, WEBHOOK_PATH } from '../channels/whatsapp/index.js'

// /api/app/channels*: Settings → "Where nudges reach you" (core/channels.js). Mounted on the app router (token auth done).
//   GET    /channels               → { urgentTwo, channels: [{ id, name, ready, missing, absent, linked, on, detail }], webpush: { publicKey }, telegramLink }
//   PUT    /channels               { order?, off?, urgentTwo? } → the same shape
//   POST   /channels/:id/test      a test nudge through that channel only
//   DELETE /channels/:id           unlink (telegram, whatsapp, webpush: every device)
//   POST   /webpush                { subscription } (PushSubscription.toJSON())   DELETE /webpush { endpoint }
//   POST   /whatsapp/link          → { code, url, number }
const UNLINKABLE = ['telegram', 'whatsapp', 'webpush']

export function mountChannelsApi(appApi, ctx) {
  const L = ctx.log('channels')
  const view = req => {
    const me = req.me
    const ids = ctx.people.identities(me.id)
    const sc = ctx.sources.forPerson(me.id).find(s => s.source_id === 'opportuneApp' && s.enabled)
    return {
      ...ctx.channels.overview(me.id),
      webpush: { publicKey: publicKey(ctx) },
      whatsappWebhook: `${ctx.people.nodeUrl}${WEBHOOK_PATH}`,
      telegramLink: ids.some(i => i.channel === 'telegram') || !sc ? null : ctx.plugins.channels.telegram?.deepLink?.(ctx, `link-${sc.token}`) || null,
    }
  }
  appApi.get('/channels', (req, res) => res.json(view(req)))
  appApi.put('/channels', (req, res) => {
    const b = req.body || {}
    if ('order' in b && !Array.isArray(b.order)) return res.status(400).json({ error: 'order must be a list of channel ids' })
    if ('off' in b && !Array.isArray(b.off)) return res.status(400).json({ error: 'off must be a list of channel ids' })
    if ('urgentTwo' in b && typeof b.urgentTwo !== 'boolean') return res.status(400).json({ error: 'urgentTwo must be true or false' })
    ctx.channels.setPrefs(req.me.id, b)
    res.json(view(req))
  })
  appApi.post('/channels/:id/test', async (req, res) => {
    const id = req.params.id, plugin = ctx.plugins.channels[id]
    const mine = ctx.people.identities(req.me.id).filter(i => i.channel === id)
    if (!plugin?.send) return res.status(404).json({ error: 'no such channel on this node' })
    if (!mine.length) return res.status(400).json({ error: 'not linked yet' })
    const nudge = { id: `test-${Date.now()}`, text: 'A test from opportune: nudges can reach you here.', actions: [], expires_at: null }
    const errors = []
    let ok = 0
    for (const ident of plugin.fanout ? mine : mine.slice(-1)) {
      try { await plugin.send(ctx, req.me, ident, nudge); ok++ } catch (e) { errors.push(e.message) }
    }
    if (!ok) return res.status(502).json({ error: errors[0] || 'it did not go through' })
    res.json({ ok, errors })
  })
  appApi.delete('/channels/:id', (req, res) => {
    const id = req.params.id
    if (!UNLINKABLE.includes(id)) return res.status(400).json({ error: 'that one can\'t be unlinked here' })
    let n = 0
    if (id === 'whatsapp') n = whatsappUnlink(ctx, req.me.id)
    else for (const i of ctx.people.identities(req.me.id).filter(i => i.channel === id)) if (ctx.identities.remove(id, i.external_id)) n++
    L.info(`${req.me.display_name} unlinked ${id} (${n})`)
    res.json({ removed: n, ...view(req) })
  })

  appApi.post('/webpush', (req, res) => {
    if (!publicKey(ctx)) return res.status(503).json({ error: 'Web Push is not set up on this node' })
    const r = subscribe(ctx, req.me.id, req.body?.subscription, req.get('user-agent'))
    if (r.error) return res.status(400).json(r)
    L.info(`${req.me.display_name} turned on Web Push on a device`)
    res.json({ ok: true })
  })
  appApi.delete('/webpush', (req, res) => res.json({ removed: unsubscribe(ctx, req.me.id, String(req.body?.endpoint || '')) }))

  appApi.post('/whatsapp/link', (req, res) => {
    const st = ctx.channels.status('whatsapp')
    if (!st.ready) return res.status(503).json({ error: `WhatsApp is not set up on this node (missing ${st.missing.join(', ') || 'the channel'})`, missing: st.missing })
    res.json(whatsappLink(ctx, req.me.id))
  })
}
