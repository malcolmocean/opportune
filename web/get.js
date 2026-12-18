// "Get opportune" (site/get.html at /get): the Android app as an APK with a QR code, the iPhone Home Screen app, and
// the power-user tools under TOOLS_ORG. Also the Android app's update check (web/app.js asks GET /app/android/latest
// inside the shell and offers the new APK when its versionCode is higher).
//
// The APK is not in git and not in the deploy (deploy.sh ships git HEAD and keeps data/). scripts/release-android.sh
// builds it and copies it to <DOWNLOADS_DIR>/android/ on the node with a release.json next to it:
//   { versionCode, versionName, file: 'opportune-0.3.apk', sha256?, size?, notes?, publishedAt }
// DOWNLOADS_DIR defaults to data/downloads. No release.json → the page says "not out yet" and the update check is quiet.

import { readFileSync, statSync } from 'node:fs'
import { join, resolve, basename } from 'node:path'
import QRCode from 'qrcode'
import { TOOLS, toolsOrg, toolUrl } from '../core/tools.js'

const APK_TYPE = 'application/vnd.android.package-archive'
export const LATEST_APK_PATH = '/download/android/opportune.apk'   // stable URL of the newest APK: the QR code points here

const downloadsDir = env => resolve(env?.DOWNLOADS_DIR || 'data/downloads')

// → { versionCode, versionName, url, file, size, sha256, notes, publishedAt } or null when there is no (good) release
export function androidRelease(ctx) {
  const dir = join(downloadsDir(ctx.env), 'android')
  let rel
  try { rel = JSON.parse(readFileSync(join(dir, 'release.json'), 'utf8')) } catch { return null }
  const file = basename(String(rel?.file || ''))
  const versionCode = Number(rel?.versionCode)
  if (!file.endsWith('.apk') || !Number.isInteger(versionCode)) return null
  let size = Number(rel.size) || null
  try { size = statSync(join(dir, file)).size } catch { return null }   // the file must be there
  return {
    versionCode, versionName: String(rel.versionName || versionCode), file, size,
    sha256: rel.sha256 || null, notes: rel.notes || '', publishedAt: rel.publishedAt || null,
    url: `${ctx.people.nodeUrl}${LATEST_APK_PATH}`,
  }
}

// Tools for the page: only with TOOLS_ORG set (they are in a pseudonymous org; no org → no links, the page hides them).
export function toolLinks(env) {
  if (!toolsOrg(env)) return []
  return Object.entries(TOOLS).map(([id, t]) => ({ id, name: t.name, what: t.what, url: toolUrl(env, id) }))
}

export function mountGet(app, ctx) {
  app.get('/get', (_req, res) => res.sendFile('get.html', { root: 'site' }))

  // What the page shows. The QR code is the APK's stable URL, for a laptop visitor to scan with the phone.
  app.get('/api/get', async (_req, res) => {
    const android = androidRelease(ctx)
    res.json({
      nodeUrl: ctx.people.nodeUrl,
      android,
      androidQrSvg: android ? await QRCode.toString(android.url, { type: 'svg', margin: 0, errorCorrectionLevel: 'M' }) : null,
      pageQrSvg: await QRCode.toString(`${ctx.people.nodeUrl}/get`, { type: 'svg', margin: 0, errorCorrectionLevel: 'M' }),
      tools: toolLinks(ctx.env),
    })
  })

  // The Android shell's update check (web/app.js): 204 when there is no release yet.
  app.get('/app/android/latest', (_req, res) => {
    const a = androidRelease(ctx)
    res.set('cache-control', 'no-cache')
    if (!a) return res.status(204).end()
    res.json(a)
  })

  app.get(LATEST_APK_PATH, (_req, res) => {
    const a = androidRelease(ctx)
    if (!a) return res.status(404).type('text').send('No Android release on this node yet.')
    res.set('cache-control', 'no-cache')
    res.type(APK_TYPE).download(join(downloadsDir(ctx.env), 'android', a.file), `opportune-${a.versionName}.apk`)
  })
}
