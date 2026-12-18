// Party links: multi-use invites behind one printed QR (core/people.js invite({ maxUses })),
// /api/app/party-links (web/routes.js), /api/app/invites/accept for people already signed in, and /app/print.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import express from 'express'
import { buildContext } from '../core/context.js'
import { mountWeb, manageUrl } from '../web/routes.js'

let ctx, server, base, me, other, token, otherToken
const j = async (path, { method = 'GET', body, token: t = token, raw = false } = {}) => {
  const r = await fetch(`${base}${path}`, { method, headers: { ...(t ? { 'x-manage-token': t } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, body: raw ? await r.text() : await r.json() }
}
const tokenFor = p => new URL(manageUrl(ctx, p.id)).searchParams.get('token')

before(async () => {
  ctx = await buildContext({ ...process.env, ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '', NODE_URL: 'http://node.test' }, { dbPath: ':memory:' })
  const app = express()
  app.use(express.json())
  await mountWeb(app, ctx)
  await new Promise(r => { server = app.listen(0, r) })
  base = `http://127.0.0.1:${server.address().port}`
  me = ctx.people.create({ displayName: 'Malcolm Ocean' })
  other = ctx.people.create({ displayName: 'Sam' })
  for (const p of [me, other]) ctx.people.update(p.id, { onboarding: { step: 'done' } })
  token = tokenFor(me); otherToken = tokenFor(other)
})
after(() => server.close())

test('a party link takes many people, each becomes a friend at its tier, and runs out at maxUses', () => {
  const { code } = ctx.people.invite(me.id, { label: 'party', tier: 'acquaintance', maxUses: 3 })
  const guests = ['A', 'B', 'C', 'D'].map(n => ctx.people.create({ displayName: n }))
  for (const g of guests.slice(0, 3)) assert.equal(ctx.people.acceptInvite(code, g.id)?.id, me.id)
  assert.equal(ctx.people.acceptInvite(code, guests[3].id), null, 'used up')
  assert.equal(ctx.people.peekInvite(code), null)
  for (const g of guests.slice(0, 3)) {
    assert.equal(ctx.people.rel(me.id, g.id).tier, 'acquaintance')
    assert.deepEqual(ctx.circles.of(me.id, g.id).map(c => c.key), ['happy'])
    assert.equal(ctx.people.rel(g.id, me.id).tier, 'acquaintance')
  }
})

test('rescanning a party link, or scanning your own, spends nothing and changes no existing edge', () => {
  const { code } = ctx.people.invite(me.id, { label: 'party', tier: 'acquaintance', maxUses: 5 })
  const g = ctx.people.create({ displayName: 'G' })
  ctx.people.setRel(me.id, g.id, { tier: 'trusted', circles: ['seek'] })
  ctx.people.acceptInvite(code, g.id); ctx.people.acceptInvite(code, g.id)
  assert.equal(ctx.people.rel(me.id, g.id).tier, 'trusted', 'a party link never downgrades a friend')
  assert.equal(ctx.people.rel(g.id, me.id).tier, 'acquaintance', 'the missing direction is filled in')
  assert.equal(ctx.people.acceptInvite(code, me.id), null)
  assert.equal(ctx.people.partyLinks(me.id).find(l => l.code === code).uses, 0)
})

test('one-time invites are unchanged, including rows used before the uses column existed', () => {
  const { code } = ctx.people.invite(me.id, { inviteeName: 'Pat' })
  const pat = ctx.people.create({ displayName: 'Pat' })
  assert.ok(ctx.people.acceptInvite(code, pat.id))
  assert.equal(ctx.people.peekInvite(code), null)
  const old = ctx.people.invite(me.id, { inviteeName: 'Old' })
  ctx.db.run('update invites set used_by = ?, uses = 0 where code = ?', pat.id, old.code)
  assert.equal(ctx.people.peekInvite(old.code), null, 'used_by alone still means used')
  assert.ok(!ctx.people.partyLinks(me.id).some(l => l.code === code), 'one-time invites are not party links')
})

test('POST/GET/DELETE /api/app/party-links: make, list with a QR, turn off', async () => {
  assert.equal((await j('/api/app/party-links', { token: null })).status, 401)
  assert.equal((await j('/api/app/party-links', { method: 'POST', body: {} })).status, 400)
  assert.equal((await j('/api/app/party-links', { method: 'POST', body: { label: 'x', tier: 'boss' } })).status, 400)
  assert.equal((await j('/api/app/party-links', { method: 'POST', body: { label: 'x', days: 0 } })).status, 400)
  let r = await j('/api/app/party-links', { method: 'POST', body: { label: ' Saturday party ', days: 7, tier: 'friend' } })
  assert.equal(r.status, 200)
  assert.equal(r.body.label, 'Saturday party')
  assert.equal(r.body.tier, 'friend'); assert.equal(r.body.circleId, null); assert.equal(r.body.maxUses, 200); assert.equal(r.body.uses, 0)
  assert.match(r.body.url, /^http:\/\/node\.test\/i\/[\w-]{8}$/)
  assert.match(r.body.qrSvg, /^<svg[^>]*viewBox/)
  const code = r.body.code
  r = await j('/api/app/party-links')
  assert.ok(r.body.links.some(l => l.code === code && l.qrSvg))
  assert.ok(!(await j('/api/app/party-links', { token: otherToken })).body.links.some(l => l.code === code), 'only mine')
  assert.equal((await j(`/api/app/party-links/${code}`, { method: 'DELETE', token: otherToken })).status, 404)
  assert.equal((await j(`/api/app/party-links/${code}`, { method: 'DELETE' })).status, 200)
  assert.equal(ctx.people.peekInvite(code), null)
})

test('link kinds: phone links (the app\'s QR sheet) never show up among print links, and vice versa', async () => {
  const print = (await j('/api/app/party-links', { method: 'POST', body: { label: 'cards' } })).body
  const phone = (await j('/api/app/party-links', { method: 'POST', body: { label: 'phone', kind: 'phone', tier: 'acquaintance', days: 365 } })).body
  assert.equal(print.kind, 'print'); assert.equal(phone.kind, 'phone')
  assert.equal((await j('/api/app/party-links', { method: 'POST', body: { label: 'x', kind: 'fax' } })).status, 400)
  assert.equal((await j('/api/app/party-links?kind=fax')).status, 400)
  const codes = async q => (await j(`/api/app/party-links${q}`)).body.links.map(l => l.code)
  assert.ok((await codes('?kind=print')).includes(print.code) && !(await codes('?kind=print')).includes(phone.code))
  assert.ok((await codes('?kind=phone')).includes(phone.code) && !(await codes('?kind=phone')).includes(print.code))
  assert.ok((await codes('')).includes(phone.code) && (await codes('')).includes(print.code), 'no filter lists both')
  assert.equal(ctx.people.invite(me.id, { inviteeName: 'one-time' }).kind, undefined)
  assert.equal(ctx.db.get('select kind from invites where inviter_id = ? and max_uses = 1 order by created_at desc limit 1', me.id).kind, null, 'one-time invites have no kind')
})

test('POST /api/app/invites/accept connects someone already signed in', async () => {
  const seek = ctx.circles.byKey(me.id, 'seek').id
  assert.equal((await j('/api/app/party-links', { method: 'POST', body: { label: 'cards', circle: 'nope' } })).status, 400)
  const { body: l } = await j('/api/app/party-links', { method: 'POST', body: { label: 'cards', days: 365, circle: seek } })
  assert.equal(l.circleId, seek)
  assert.equal((await j('/api/app/invites/accept', { method: 'POST', body: { code: l.code } })).status, 400, 'my own link')
  assert.equal((await j('/api/app/invites/accept', { method: 'POST', token: otherToken, body: { code: 'nope' } })).status, 404)
  const r = await j('/api/app/invites/accept', { method: 'POST', token: otherToken, body: { code: l.code } })
  assert.equal(r.status, 200)
  assert.deepEqual(r.body, { inviter: { id: me.id, name: 'Malcolm Ocean' } })
  assert.deepEqual(ctx.circles.of(me.id, other.id).map(c => c.key), ['seek'])
  assert.deepEqual(ctx.circles.of(other.id, me.id).map(c => c.key), ['happy'])
  assert.ok(ctx.people.mutual(me.id, other.id))
  assert.equal(ctx.people.rel(me.id, other.id).via.joined.label, 'cards', 'my edge remembers which link they came through')
  assert.deepEqual(ctx.people.partyLinks(me.id).find(x => x.code === l.code).joiners.map(x => ({ ...x })), [{ id: other.id, name: "Sam" }])
  const sam = (await j('/api/manage/me')).body.friends.find(f => f.id === other.id)
  assert.equal(sam.rel.joined.label, 'cards')
})

test('GET /app/print serves the print page; its script parses', async () => {
  const r = await j('/app/print', { raw: true, token: null })
  assert.equal(r.status, 200)
  assert.match(r.body, /\/web\/print\.js/)
  assert.match(r.body, /@page \{ size: letter/)
  execFileSync(process.execPath, ['--check', 'web/print.js'])
})
