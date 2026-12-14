// Comments that visitors leave on the looks pages (site/looks.html, site/look.html, and the app demo at
// /app?demo=1; the page side is web/looks/comments.js). Anyone who has the page may leave one: a name, a few
// words, and which part of which look they mean. Everyone who has the page sees the comments on it, as in a
// shared document. The admin has one page with all of them (GET /looks/comments?token=…) and may delete.
// Kept in kv, like the flow-page comments in server.js.
const KEY = 'lookComments'
const MAX_KEPT = 3000                    // the route is open, so the list has a ceiling
const PER_ADDRESS = [20, 10 * 60e3]      // 20 comments per 10 minutes from one address
const PAGE = /^\/[\w.\/-]{0,79}$/, LOOK = /^[a-z]{1,24}$/
const open = ({ id, at, name, text, path, label, quote, view }) => ({ id, at, name, text, path, label, quote, view: view || '' })   // what other visitors get
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, max)
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

export function mountLookComments(app, ctx, admin) {
  const L = ctx.log('lookComments')
  const hits = new Map()   // address -> times of its recent comments (in memory; a restart forgets)
  const clientIp = req => (req.get('x-forwarded-for') || '').split(',')[0].trim() || req.ip || 'unknown'   // Caddy fronts the node
  const allow = ip => {
    const [n, ms] = PER_ADDRESS, t = Date.now(), recent = (hits.get(ip) || []).filter(x => t - x < ms)
    if (recent.length >= n) { hits.set(ip, recent); return false }
    recent.push(t); hits.set(ip, recent)
    if (hits.size > 5000) for (const [k, v] of hits) if (!v.some(x => t - x < ms)) hits.delete(k)
    return true
  }
  const all = () => ctx.db.kvGet(KEY) || []

  app.post('/api/look-comments', (req, res) => {
    const b = req.body || {}
    const text = clean(b.text, 2000), name = clean(b.name, 40)
    if (!text || !name) return res.status(400).json({ error: 'name and text required' })
    if (!allow(clientIp(req))) return res.status(429).json({ error: 'that is a lot of comments; try again in a few minutes' })
    const list = all()
    if (list.length >= MAX_KEPT) return res.status(507).json({ error: 'the comment box is full' })
    const c = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), at: new Date().toISOString(), name, text,
      page: PAGE.test(String(b.page)) ? String(b.page) : '', look: LOOK.test(String(b.look)) ? String(b.look) : '',   // which page, in which look (the reading page links to it, so only plain paths)
      view: LOOK.test(String(b.view)) ? String(b.view) : '',       // in the app: which screen (home, nudges, …)
      path: clean(b.path, 300), label: clean(b.label, 140),        // which part: a CSS path, and its first words
      quote: clean(b.quote, 400),                                  // the text they had selected, if any
      vw: Number.isFinite(+b.vw) ? Math.round(+b.vw) : null,       // window width: phone or desktop
    }
    list.push(c); ctx.db.kvSet(KEY, list)
    L.info(`${name} on ${c.look || 'no look'} ${c.page}: ${text.slice(0, 80)}`)
    res.json({ ok: true, comment: open(c) })
  })

  // with ?page= (and ?look=): the comments on that page, for anyone. Without: all of them, for the admin.
  app.get('/api/look-comments', (req, res) => {
    if (req.query.page == null) return admin(req, res, () => res.json(all()))
    const page = String(req.query.page), look = String(req.query.look || '')
    res.json(all().filter(c => c.page === page && c.look === look).map(open))
  })
  app.delete('/api/look-comments/:id', admin, (req, res) => { ctx.db.kvSet(KEY, all().filter(c => c.id !== req.params.id)); res.json({ ok: true }) })

  // the reading page: newest first, grouped by look
  app.get('/looks/comments', admin, (req, res) => {
    const list = all().slice().reverse(), token = clean(req.query.token, 200)
    const groups = new Map()
    for (const c of list) { const k = c.look || '(chooser)'; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(c) }
    const card = c => `<article data-id="${esc(c.id)}">
      <header><b>${esc(c.name)}</b><button type="button" title="delete">×</button><small><time datetime="${esc(c.at)}">${esc(c.at.slice(0, 16).replace('T', ' '))}</time>${c.vw ? ' · ' + (c.vw < 700 ? 'phone' : 'desktop') + ', ' + c.vw + ' px wide' : ''}</small></header>
      <p class="on">on <a href="${esc(c.page || '/')}?${c.page === '/app' ? 'demo=1&' : ''}look=${esc(c.look || 'none')}${c.view ? '#' + esc(c.view) : ''}" target="_blank" rel="noopener">${c.view ? esc(c.view) + ': ' : ''}${esc(c.label || c.path || 'the page')}</a></p>
      ${c.quote ? `<blockquote>${esc(c.quote)}</blockquote>` : ''}
      <p class="text">${esc(c.text)}</p>
    </article>`
    res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Comments on the looks</title>
<style>
:root{--bg:#f4efe6;--fg:#25211d;--mu:#6d645a;--ln:#dcd2c2;--cd:#fbf8f1}
@media (prefers-color-scheme:dark){:root{--bg:#1c1a17;--fg:#eee6d8;--mu:#a59a8b;--ln:#3a342d;--cd:#25221e}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 ui-sans-serif,system-ui,sans-serif}
main{max-width:1100px;margin:0 auto;padding:32px 20px 80px}h1{font:600 32px/1.1 ui-serif,Georgia,serif;margin:0 0 4px}.sub{color:var(--mu);margin:0 0 26px}
h2{font:600 22px/1.1 ui-serif,Georgia,serif;margin:30px 0 12px;border-top:2px solid var(--fg);padding-top:14px}h2 small{font:400 14px ui-sans-serif,system-ui,sans-serif;color:var(--mu);margin-left:8px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:14px}
article{background:var(--cd);border:1px solid var(--ln);border-radius:8px;padding:14px 16px}
article header{display:grid;grid-template-columns:1fr auto;gap:0 10px;align-items:baseline;color:var(--mu)}article header b{font-size:16px;color:var(--fg)}article header small{grid-column:1 / -1;font-size:13px}
article button{border:0;background:none;color:var(--mu);font-size:18px;cursor:pointer;line-height:1}
.on{margin:6px 0 0;font-size:13px;color:var(--mu)}.on a{color:inherit}blockquote{margin:8px 0 0;padding-left:10px;border-left:3px solid var(--ln);color:var(--mu);font-style:italic}
.text{margin:8px 0 0;white-space:pre-wrap;overflow-wrap:anywhere}.none{color:var(--mu)}
</style></head><body><main>
<h1>Comments on the looks</h1><p class="sub">${list.length} comment${list.length === 1 ? '' : 's'}, newest first.</p>
${list.length ? [...groups].map(([k, cs]) => `<h2>${esc(k)}<small>${cs.length}</small></h2><div class="grid">${cs.map(card).join('')}</div>`).join('') : '<p class="none">No comments yet.</p>'}
</main><script>
for (const t of document.querySelectorAll('time')) t.textContent = new Date(t.dateTime).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
const token = ${JSON.stringify(token).replace(/</g, '\\u003c')}
document.addEventListener('click', async e => {
  const b = e.target.closest('article button'); if (!b) return
  const a = b.closest('article'); if (!confirm('Delete this comment?')) return
  const r = await fetch('/api/look-comments/' + encodeURIComponent(a.dataset.id), { method: 'DELETE', headers: { 'x-admin-token': token } })
  if (r.ok) a.remove(); else alert('could not delete')
})
</script></body></html>`)
  })
}
