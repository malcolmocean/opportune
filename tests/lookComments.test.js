// core/lookComments: visitors leave comments on the looks pages and see the ones on their page; only the admin sees all and deletes.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { buildContext } from '../core/context.js'
import { adminOk } from '../core/admin.js'
import { mountLookComments } from '../core/lookComments.js'

let ctx, server, base
const call = async (path, { method = 'GET', body, token, ip } = {}) => {
  const r = await fetch(`${base}${path}`, { method, headers: { ...(token ? { 'x-admin-token': token } : {}), ...(ip ? { 'x-forwarded-for': ip } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
  const text = await r.text(); let json = null; try { json = JSON.parse(text) } catch {}
  return { status: r.status, body: json, text }
}

before(async () => {
  ctx = await buildContext({ ...process.env, ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '', NODE_URL: 'http://node.test', NODE_ENV: 'production', ADMIN_TOKEN: 'adm1n' }, { dbPath: ':memory:' })
  const app = express()
  app.use(express.json())
  mountLookComments(app, ctx, (req, res, next) => (adminOk(ctx, req) ? next() : res.status(401).json({ error: 'admin token required' })))
  await new Promise(r => { server = app.listen(0, r) })
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())

test('a visitor leaves a comment; name and text are required', async () => {
  assert.equal((await call('/api/look-comments', { method: 'POST', body: { text: 'no name' } })).status, 400)
  assert.equal((await call('/api/look-comments', { method: 'POST', body: { name: 'Rosa' } })).status, 400)
  const r = await call('/api/look-comments', { method: 'POST', body: { name: ' Rosa ', text: 'The lamp is lovely', page: '/look.html', look: 'evening', path: '#how > ol > li:nth-of-type(2)', label: 'Your people see it', quote: 'five minutes away', vw: 412.4 } })
  assert.equal(r.status, 200); assert.ok(r.body.comment.id); assert.equal(r.body.comment.vw, undefined)
  const [c] = ctx.db.kvGet('lookComments')
  assert.deepEqual({ name: c.name, text: c.text, page: c.page, look: c.look, quote: c.quote, vw: c.vw }, { name: 'Rosa', text: 'The lamp is lovely', page: '/look.html', look: 'evening', quote: 'five minutes away', vw: 412 })
})

test('anyone reads the comments on one page in one look, and only those', async () => {
  await call('/api/look-comments', { method: 'POST', body: { name: 'Jo', text: 'on the app home', page: '/app', look: 'evening', view: 'home', path: '#s-home > div' } })
  await call('/api/look-comments', { method: 'POST', body: { name: 'Jo', text: 'on another look', page: '/look.html', look: 'athome' } })
  const here = (await call('/api/look-comments?page=/look.html&look=evening')).body
  assert.deepEqual(here.map(c => [c.name, c.text]), [['Rosa', 'The lamp is lovely']])
  assert.deepEqual(Object.keys(here[0]).sort(), ['at', 'id', 'label', 'name', 'path', 'quote', 'text', 'view'])
  assert.equal((await call('/api/look-comments?page=/app&look=evening')).body[0].view, 'home')
  assert.deepEqual((await call('/api/look-comments?page=/nowhere')).body, [])
})

test('only the admin gets the whole list or deletes; the reading page escapes what visitors wrote', async () => {
  await call('/api/look-comments', { method: 'POST', body: { name: '<b>Sam</b>', text: '<script>alert(1)</script>', page: 'javascript:alert(1)', look: 'Not A Look', label: '"><img src=x>' } })
  assert.equal((await call('/api/look-comments')).status, 401)
  assert.equal((await call('/looks/comments')).status, 401)
  const list = (await call('/api/look-comments', { token: 'adm1n' })).body
  assert.equal(list.length, 4)
  assert.deepEqual([list[3].page, list[3].look], ['', ''], 'a page that is not a plain path, and a look that is not an id, are dropped')
  const html = (await call('/looks/comments?token=adm1n')).text
  assert.ok(html.includes('The lamp is lovely') && html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.ok(!html.includes('<script>alert(1)') && !html.includes('<img src=x>') && !html.includes('javascript:alert'))
  assert.equal((await call(`/api/look-comments/${list[3].id}`, { method: 'DELETE' })).status, 401)
  assert.equal((await call(`/api/look-comments/${list[3].id}`, { method: 'DELETE', token: 'adm1n' })).status, 200)
  assert.equal(ctx.db.kvGet('lookComments').length, 3)
})

test('one address is held to 20 comments per 10 minutes; another address is not affected', async () => {
  let last
  for (let i = 0; i < 21; i++) last = await call('/api/look-comments', { method: 'POST', ip: '203.0.113.9', body: { name: 'Bot', text: `spam ${i}` } })
  assert.equal(last.status, 429)
  assert.equal((await call('/api/look-comments', { method: 'POST', ip: '203.0.113.10', body: { name: 'Jo', text: 'hello' } })).status, 200)
})
