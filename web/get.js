// "Get opportune" (site/get.html at /get): the Android app as an APK with a QR code (for signed-in people), the iPhone Home Screen app, and
// the power-user tools under TOOLS_ORG. Also the Android app's update check (web/app.js asks GET /app/android/latest
// inside the shell and offers the new APK when its versionCode is higher).
//
// The APK is not in git and not in the deploy (deploy.sh ships git HEAD and keeps data/). scripts/release-android.sh
// builds it and copies it to <DOWNLOADS_DIR>/android/ on the node with a release.json next to it:
//   { versionCode, versionName, file: 'opportune-0.3.apk', sha256?, size?, notes?, publishedAt }
// DOWNLOADS_DIR defaults to data/downloads. No release.json → the page says "not out yet" and the update check is quiet.
//
// The APK is for signed-in people only. /get and the update check send the person's token (x-manage-token) and get a
// download link with a ticket (?t=…) that is good for TICKET_TTL_MS. The ticket is there because the download itself
// has no header: the QR code is scanned by a phone that is not signed in, the update banner opens the phone's
// browser, and Android's download manager asks for the file again by itself. A ticket opens the APK and nothing else.

import { readFileSync, statSync } from 'node:fs'
import { join, resolve, basename } from 'node:path'
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto'
import QRCode from 'qrcode'
import { TOOLS, toolsOrg, toolUrl } from '../core/tools.js'
import { personForToken } from './routes.js'

const APK_TYPE = 'application/vnd.android.package-archive'
export const LATEST_APK_PATH = '/download/android/opportune.apk'   // stable path of the newest APK; it needs a ticket or a person's token
export const TICKET_TTL_MS = 30 * 60e3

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

// A download ticket: "<expiry, base 36>.<HMAC of the expiry>", signed with a secret this node makes once and keeps in kv.
// It names no person and there is no row for each ticket: it only says "a signed-in person asked, until then".
function ticketSecret(ctx) {
  let s = ctx.db.kvGet('apk:ticketSecret')
  if (!s) { s = randomBytes(32).toString('base64url'); ctx.db.kvSet('apk:ticketSecret', s) }
  return s
}
const ticketSig = (ctx, exp) => createHmac('sha256', ticketSecret(ctx)).update(`apk.${exp}`).digest('base64url')
export function downloadTicket(ctx, ttlMs = TICKET_TTL_MS) {
  const exp = (Date.now() + ttlMs).toString(36)
  return `${exp}.${ticketSig(ctx, exp)}`
}
export function ticketOk(ctx, ticket) {
  if (typeof ticket !== 'string' || ticket.length > 120) return false
  const [exp, sig, ...rest] = ticket.split('.')
  if (!exp || !sig || rest.length || !/^[0-9a-z]+$/.test(exp)) return false
  const want = Buffer.from(ticketSig(ctx, exp)), given = Buffer.from(sig)
  return given.length === want.length && timingSafeEqual(given, want) && parseInt(exp, 36) > Date.now()
}
// The download link for a signed-in person: the stable URL with a fresh ticket.
export const downloadUrl = (ctx, ttlMs) => `${ctx.people.nodeUrl}${LATEST_APK_PATH}?t=${downloadTicket(ctx, ttlMs)}`

// Tools for the page: only with TOOLS_ORG set (they are in a pseudonymous org; no org → no links, the page hides them).
export function toolLinks(env) {
  if (!toolsOrg(env)) return []
  return Object.entries(TOOLS).map(([id, t]) => ({ id, name: t.name, what: t.what, url: toolUrl(env, id) }))
}

export function mountGet(app, ctx) {
  const personOf = req => personForToken(ctx, req.get('x-manage-token') || req.query.token)

  app.get('/get', (_req, res) => res.sendFile('get.html', { root: 'site' }))

  // What the page shows. Anyone sees that there is an app and its version. A signed-in person (the page sends the
  // app's token from localStorage) also gets the download link and its QR code, for a laptop visitor to scan with the phone.
  app.get('/api/get', async (req, res) => {
    const signedIn = !!personOf(req)
    const rel = androidRelease(ctx)
    const url = rel && signedIn ? downloadUrl(ctx) : null
    const android = rel && { versionCode: rel.versionCode, versionName: rel.versionName, size: rel.size, notes: rel.notes, publishedAt: rel.publishedAt, ...(url ? { url, sha256: rel.sha256 } : {}) }
    res.set('cache-control', 'no-store')
    res.json({
      nodeUrl: ctx.people.nodeUrl,
      signedIn,
      android,
      linkMinutes: TICKET_TTL_MS / 60e3,
      androidQrSvg: url ? await QRCode.toString(url, { type: 'svg', margin: 0, errorCorrectionLevel: 'M' }) : null,
      pageQrSvg: await QRCode.toString(`${ctx.people.nodeUrl}/get`, { type: 'svg', margin: 0, errorCorrectionLevel: 'M' }),
      tools: toolLinks(ctx.env),
    })
  })

  // The Android shell's update check (web/app.js), with the person's token: 204 when there is no release yet. The web
  // app asks again at the tap on "Download it", so the link it opens in the browser is fresh.
  app.get('/app/android/latest', (req, res) => {
    res.set('cache-control', 'no-store')
    if (!personOf(req)) return res.status(401).json({ error: 'bad or missing token' })
    const a = androidRelease(ctx)
    if (!a) return res.status(204).end()
    res.json({ ...a, url: downloadUrl(ctx) })
  })

  // The APK: with a ticket (or a person's token). Without one, a browser goes to /get, which says to sign in.
  app.get(LATEST_APK_PATH, (req, res) => {
    res.set('cache-control', 'no-store')
    if (!ticketOk(ctx, req.query.t) && !personOf(req)) return res.redirect(302, '/get?signin=1#android')
    const a = androidRelease(ctx)
    if (!a) return res.status(404).type('text').send('No Android release on this node yet.')
    res.type(APK_TYPE).download(join(downloadsDir(ctx.env), 'android', a.file), `opportune-${a.versionName}.apk`)
  })
}
