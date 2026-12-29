import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildContext } from '../core/context.js'
import { mountWeb, manageToken } from '../web/routes.js'
import { mountGet, androidRelease, toolLinks, downloadTicket, ticketOk } from '../web/get.js'

let ctx, server, base, me, dir
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'opp-get-'))
  ctx = await buildContext({ ...process.env, ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '', NODE_URL: 'http://node.test', DOWNLOADS_DIR: dir, TOOLS_ORG: '' }, { dbPath: ':memory:' })
  const app = express()
  app.use(express.json())
  mountGet(app, ctx)
  await mountWeb(app, ctx)
  await new Promise(r => { server = app.listen(0, r) })
  base = `http://127.0.0.1:${server.address().port}`
  me = ctx.people.create({ displayName: 'Jess' })
  ctx.people.update(me.id, { onboarding: { step: 'done' } })
})
after(() => { server.close(); rmSync(dir, { recursive: true, force: true }) })

test('no Android release: the page says so, the update check is quiet, the APK is a 404', async () => {
  assert.equal(androidRelease(ctx), null)
  const g = await (await fetch(`${base}/api/get`)).json()
  assert.equal(g.android, null)
  assert.equal(g.androidQrSvg, null)
  assert.match(g.pageQrSvg, /^<svg/)
  const mine = { headers: { 'x-manage-token': manageToken(ctx, me.id) } }
  assert.equal((await fetch(`${base}/app/android/latest`, mine)).status, 204)
  assert.equal((await fetch(`${base}/download/android/opportune.apk`, mine)).status, 404)
})

test('a published release, signed in: version, a link with a ticket, its QR code, update check, download', async () => {
  const mine = { headers: { 'x-manage-token': manageToken(ctx, me.id) } }
  mkdirSync(join(dir, 'android'), { recursive: true })
  writeFileSync(join(dir, 'android', 'release.json'), JSON.stringify({ versionCode: 3, versionName: '0.3', file: 'opportune-0.3.apk' }))
  assert.equal(androidRelease(ctx), null, 'release.json without its file is no release')
  writeFileSync(join(dir, 'android', 'opportune-0.3.apk'), 'PK fake apk')
  const a = androidRelease(ctx)
  assert.equal(a.versionCode, 3)
  assert.equal(a.url, 'http://node.test/download/android/opportune.apk')
  assert.equal(a.size, 11)
  const g = await (await fetch(`${base}/api/get`, mine)).json()
  assert.equal(g.signedIn, true)
  assert.equal(g.android.versionName, '0.3')
  assert.match(g.android.url, /^http:\/\/node\.test\/download\/android\/opportune\.apk\?t=[0-9a-z]+\.[\w-]+$/)
  assert.match(g.androidQrSvg, /^<svg/)
  const latest = await fetch(`${base}/app/android/latest`, mine)
  assert.equal(latest.status, 200)
  const l = await latest.json()
  assert.equal(l.versionCode, 3)
  // the link works with no header: the phone that scans the QR code, the browser the update banner opens
  for (const url of [g.android.url, l.url]) {
    const apk = await fetch(url.replace('http://node.test', base))
    assert.equal(apk.status, 200)
    assert.equal(apk.headers.get('content-type'), 'application/vnd.android.package-archive')
    assert.match(apk.headers.get('content-disposition'), /opportune-0\.3\.apk/)
    assert.equal(await apk.text(), 'PK fake apk')
  }
  assert.equal((await fetch(`${base}/download/android/opportune.apk`, mine)).status, 200, "a person's token works too")
  // a path in "file" can't reach outside the folder
  writeFileSync(join(dir, 'android', 'release.json'), JSON.stringify({ versionCode: 4, file: '../../etc/passwd.apk' }))
  assert.equal(androidRelease(ctx), null)
})

test('not signed in: the page gets the version but no link and no QR code; the update check and the APK are closed', async () => {
  writeFileSync(join(dir, 'android', 'release.json'), JSON.stringify({ versionCode: 3, versionName: '0.3', file: 'opportune-0.3.apk', sha256: 'abc' }))
  for (const opts of [{}, { headers: { 'x-manage-token': 'not-a-token' } }]) {
    const g = await (await fetch(`${base}/api/get`, opts)).json()
    assert.equal(g.signedIn, false)
    assert.equal(g.android.versionName, '0.3')
    assert.equal(g.android.url, undefined)
    assert.equal(g.android.sha256, undefined)
    assert.equal(g.androidQrSvg, null)
    assert.equal((await fetch(`${base}/app/android/latest`, opts)).status, 401)
    const apk = await fetch(`${base}/download/android/opportune.apk`, { ...opts, redirect: 'manual' })
    assert.equal(apk.status, 302)
    assert.equal(apk.headers.get('location'), '/get?signin=1#android')
  }
})

test('a download ticket: good until it expires, and not with a changed time or signature', async () => {
  const closed = async t => (await fetch(`${base}/download/android/opportune.apk?t=${encodeURIComponent(t)}`, { redirect: 'manual' })).status === 302
  const t = downloadTicket(ctx)
  assert.equal(ticketOk(ctx, t), true)
  assert.equal(await closed(t), false)
  const [exp, sig] = t.split('.')
  const later = (parseInt(exp, 36) + 86400e3).toString(36)
  for (const bad of [downloadTicket(ctx, -1000), `${later}.${sig}`, `${exp}.${sig.slice(0, -1)}${sig.at(-1) === 'A' ? 'B' : 'A'}`, exp, `${exp}.`, `${exp}.${sig}.x`, '', 'x'.repeat(500)]) {
    assert.equal(ticketOk(ctx, bad), false, bad.slice(0, 40))
    assert.equal(await closed(bad), true, bad.slice(0, 40))
  }
  assert.equal(ticketOk(ctx, undefined), false)
  assert.equal(ticketOk(ctx, ['a', 'b']), false)
})

test('tool links only with TOOLS_ORG set', () => {
  assert.deepEqual(toolLinks({ TOOLS_ORG: '' }), [])
  const t = toolLinks({ TOOLS_ORG: 'some-org' })
  assert.deepEqual(t.map(x => x.id).sort(), ['mapperwrapper', 'pairtaifail'])
  assert.equal(t.find(x => x.id === 'pairtaifail').url, 'https://github.com/some-org/pairtaifail')
})

test('sign-in hand-off: a signed-in person gets a one-time code for the app source, 10 minutes; no token, no code', async () => {
  const token = manageToken(ctx, me.id)
  const no = await fetch(`${base}/api/app/handoff`, { method: 'POST' })
  assert.equal(no.status, 401)
  const r = await fetch(`${base}/api/app/handoff`, { method: 'POST', headers: { 'x-manage-token': token } })
  assert.equal(r.status, 200)
  const { code, expiresAt } = await r.json()
  assert.match(code, /^[A-Z2-9]{6}$/)
  const rec = ctx.db.kvGet(`applink:${code}`)
  assert.equal(rec.handoff, true)
  assert.equal(ctx.sources.get(rec.id).person_id, me.id)
  assert.equal(ctx.sources.get(rec.id).source_id, 'opportuneApp')
  const left = rec.exp - Date.now()
  assert.ok(left > 9 * 60e3 && left <= 10 * 60e3, `about 10 minutes, got ${left}`)
  assert.ok(Math.abs(new Date(expiresAt) - rec.exp) < 2000)
  // each ask is a new code
  const again = await (await fetch(`${base}/api/app/handoff`, { method: 'POST', headers: { 'x-manage-token': token } })).json()
  assert.notEqual(again.code, code)
})
