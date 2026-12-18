import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildContext } from '../core/context.js'
import { mountWeb, manageToken } from '../web/routes.js'
import { mountGet, androidRelease, toolLinks } from '../web/get.js'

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
  assert.equal((await fetch(`${base}/app/android/latest`)).status, 204)
  assert.equal((await fetch(`${base}/download/android/opportune.apk`)).status, 404)
})

test('a published release: version, QR code to the stable APK URL, update check, download', async () => {
  mkdirSync(join(dir, 'android'), { recursive: true })
  writeFileSync(join(dir, 'android', 'release.json'), JSON.stringify({ versionCode: 3, versionName: '0.3', file: 'opportune-0.3.apk' }))
  assert.equal(androidRelease(ctx), null, 'release.json without its file is no release')
  writeFileSync(join(dir, 'android', 'opportune-0.3.apk'), 'PK fake apk')
  const a = androidRelease(ctx)
  assert.equal(a.versionCode, 3)
  assert.equal(a.url, 'http://node.test/download/android/opportune.apk')
  assert.equal(a.size, 11)
  const g = await (await fetch(`${base}/api/get`)).json()
  assert.equal(g.android.versionName, '0.3')
  assert.match(g.androidQrSvg, /^<svg/)
  const latest = await fetch(`${base}/app/android/latest`)
  assert.equal(latest.status, 200)
  assert.equal((await latest.json()).versionCode, 3)
  const apk = await fetch(`${base}/download/android/opportune.apk`)
  assert.equal(apk.status, 200)
  assert.equal(apk.headers.get('content-type'), 'application/vnd.android.package-archive')
  assert.match(apk.headers.get('content-disposition'), /opportune-0\.3\.apk/)
  // a path in "file" can't reach outside the folder
  writeFileSync(join(dir, 'android', 'release.json'), JSON.stringify({ versionCode: 4, file: '../../etc/passwd.apk' }))
  assert.equal(androidRelease(ctx), null)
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
