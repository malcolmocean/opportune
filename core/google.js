import { randomBytes } from 'node:crypto'
import { seal, open, canSeal } from './secrets.js'
import { now } from './db.js'
import { log } from './log.js'
const L = log('google')

// Google: one OAuth client for sign-in and for three sources (sources/googleCalendar, googleContacts, googleGmail).
// Each service is its own source with its own connect and disconnect, but they share one Google account per person
// and one refresh token. Incremental auth (include_granted_scopes) means adding a service later keeps the others:
// the token Google hands back covers everything granted so far.
//
// kv: google:acct:<personId> → { sub, email, name, picture, scopes: [], refresh: sealed, access: sealed, expiresAt, updatedAt }
//     google:state:<random>  → { mode: 'connect' | 'signin', personId?, services, invite?, tz?, exp }   (one use, 15 min)
// Tokens are sealed with TOKEN_KEY (core/secrets.js) and never leave the node or reach the browser.
//
// Env: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, TOKEN_KEY. Redirect URI: ${NODE_URL}/auth/google/callback.
// globalThis.fetch is read at call time so tests can stub it.

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke'
const STATE_TTL_MS = 15 * 60e3
export const BASE_SCOPES = ['openid', 'email', 'profile']

// The services, in the order the UI lists them. `scopes`: all must be granted for the source to connect.
export const SERVICES = {
  calendar: {
    sourceId: 'googleCalendar', label: 'Calendar', access: 'read and write',
    why: 'Your events show when you\'re free or busy and which plans friends share. Writes only when you ask (adding a plan you said yes to).',
    scopes: ['https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar.calendarlist.readonly'],
  },
  contacts: {
    sourceId: 'googleContacts', label: 'Contacts', access: 'read and write',
    why: 'Friends who aren\'t on opportune yet show up as people, and join up with their account when they sign up. Writes only when you ask ("save to my contacts").',
    scopes: ['https://www.googleapis.com/auth/contacts'],
  },
  gmail: {
    sourceId: 'googleGmail', label: 'Gmail', access: 'read only',
    why: 'Partiful, Luma, Eventbrite and calendar invitation emails become events with guest lists. Never sends or changes mail.',
    scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
  },
}
export const SERVICE_KEYS = Object.keys(SERVICES)
export const serviceForSource = sourceId => SERVICE_KEYS.find(k => SERVICES[k].sourceId === sourceId) || null

export function makeGoogle(ctx) {
  const env = ctx.env || {}
  const acctKey = id => `google:acct:${id}`
  const nodeUrl = () => ctx.people?.nodeUrl || String(env.NODE_URL || 'http://localhost:3400').replace(/\/+$/, '')
  const post = async (url, form) => {
    const r = await globalThis.fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() })
    const text = await r.text()
    let body = null; try { body = JSON.parse(text) } catch {}
    if (!r.ok) throw Object.assign(new Error(`google ${body?.error || r.status}: ${body?.error_description || text.slice(0, 200)}`), { status: r.status, code: body?.error || null })
    return body
  }

  const G = {
    SERVICES,
    // What is missing for Google to work on this node, in words the UI can show as they are.
    config() {
      const missing = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'TOKEN_KEY'].filter(k => k === 'TOKEN_KEY' ? !canSeal(env) : !String(env[k] || '').trim())
      return { enabled: !missing.length, missing, redirectUri: `${nodeUrl()}/auth/google/callback` }
    },
    get enabled() { return G.config().enabled },

    // The URL to send the browser to. mode 'connect' needs personId and asks for the services' scopes; mode 'signin' asks
    // only for who you are (plus whatever was granted before, by include_granted_scopes).
    authUrl({ mode = 'connect', personId = null, services = [], invite = null, tz = null, loginHint = null } = {}) {
      if (!G.enabled) throw Object.assign(new Error('Google is not set up on this node'), { status: 503 })
      services = [...new Set(services)].filter(s => SERVICES[s])
      if (mode === 'connect' && (!personId || !services.length)) throw Object.assign(new Error('pick at least one Google service'), { status: 400 })
      const state = randomBytes(18).toString('base64url')
      ctx.db.kvSet(`google:state:${state}`, { mode, personId, services, invite, tz, exp: Date.now() + STATE_TTL_MS })
      const scopes = [...BASE_SCOPES, ...services.flatMap(s => SERVICES[s].scopes)]
      const q = new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID, redirect_uri: G.config().redirectUri, response_type: 'code', scope: scopes.join(' '),
        access_type: 'offline', include_granted_scopes: 'true', state,
        // connect: consent every time, so Google sends a refresh token that covers the new scopes too
        prompt: mode === 'connect' ? 'consent' : 'select_account',
      })
      const hint = loginHint || (personId && ctx.db.kvGet(acctKey(personId))?.email)
      if (hint) q.set('login_hint', hint)
      return `${AUTH_URL}?${q}`
    },
    // One use. null when unknown or expired.
    takeState(state) {
      if (!state || typeof state !== 'string' || state.length > 100) return null
      const rec = ctx.db.kvGet(`google:state:${state}`)
      if (rec) ctx.db.kvSet(`google:state:${state}`, null)
      return rec && rec.exp > Date.now() ? rec : null
    },
    async exchange(code) {
      return post(TOKEN_URL, { code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: G.config().redirectUri, grant_type: 'authorization_code' })
    },
    // The id_token came straight from Google's token endpoint over TLS, so its claims can be read without checking the signature.
    claims(tokens) {
      try {
        const c = JSON.parse(Buffer.from(String(tokens?.id_token || '').split('.')[1] || '', 'base64url').toString('utf8'))
        return c?.sub ? { sub: String(c.sub), email: c.email || null, emailVerified: c.email_verified === true || c.email_verified === 'true', name: c.name || c.given_name || null, picture: c.picture || null } : null
      } catch { return null }
    },

    // Store (or update) the person's Google account from a token response. A new refresh token replaces the old one;
    // none (sign-in often sends none) keeps the old one. Scopes: what this response says is granted, which with
    // include_granted_scopes is everything so far.
    saveAccount(personId, tokens, claims) {
      const prev = ctx.db.kvGet(acctKey(personId)) || null
      const same = prev && prev.sub === claims.sub
      const scopes = String(tokens.scope || '').split(/\s+/).filter(Boolean)
      const rec = {
        sub: claims.sub, email: claims.email, name: claims.name, picture: claims.picture,
        scopes: same && !scopes.length ? prev.scopes : scopes,
        refresh: tokens.refresh_token ? seal(env, tokens.refresh_token) : same ? prev.refresh : null,
        access: tokens.access_token ? seal(env, tokens.access_token) : null,
        expiresAt: tokens.access_token ? Date.now() + ((+tokens.expires_in || 3600) - 60) * 1e3 : 0,
        revoked: false, updatedAt: now(),
      }
      ctx.db.kvSet(acctKey(personId), rec)
      return G.account(personId)
    },
    // Public view: never a token.
    account(personId) {
      const a = ctx.db.kvGet(acctKey(personId))
      if (!a) return null
      return { sub: a.sub, email: a.email, name: a.name, picture: a.picture, scopes: a.scopes || [], offline: !!a.refresh && !a.revoked, revoked: !!a.revoked, granted: G.grantedServices(a.scopes) }
    },
    grantedServices(scopes = []) { const s = new Set(scopes); return SERVICE_KEYS.filter(k => SERVICES[k].scopes.every(x => s.has(x))) },

    // A fresh access token, refreshed when it is about to expire. Google said the grant is gone (invalid_grant) → the
    // account is marked revoked and every Google source gets an error telling the person to connect again.
    async accessToken(personId) {
      const a = ctx.db.kvGet(acctKey(personId))
      if (!a) throw Object.assign(new Error('Google is not connected'), { code: 'not_connected' })
      if (a.access && a.expiresAt > Date.now()) return open(env, a.access)
      if (!a.refresh || a.revoked) throw Object.assign(new Error('Google access was removed. Connect Google again on the Sources screen.'), { code: 'revoked' })
      try {
        const t = await post(TOKEN_URL, { client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: open(env, a.refresh), grant_type: 'refresh_token' })
        ctx.db.kvSet(acctKey(personId), { ...a, access: seal(env, t.access_token), expiresAt: Date.now() + ((+t.expires_in || 3600) - 60) * 1e3, scopes: t.scope ? t.scope.split(/\s+/) : a.scopes, updatedAt: now() })
        return t.access_token
      } catch (e) {
        if (e.code === 'invalid_grant') {
          ctx.db.kvSet(acctKey(personId), { ...a, revoked: true, access: null })
          L.warn(`${personId}: Google grant revoked`)
          throw Object.assign(new Error('Google access was removed. Connect Google again on the Sources screen.'), { code: 'revoked' })
        }
        throw e
      }
    },

    // Call a Google API as the person. JSON in, JSON out; a non-2xx throws with .status and Google's message.
    async api(personId, url, { method = 'GET', query, body, raw = false } = {}) {
      const tok = await G.accessToken(personId)
      const u = new URL(url)
      for (const [k, v] of Object.entries(query || {})) if (v != null) [].concat(v).forEach(x => u.searchParams.append(k, String(x)))
      const r = await globalThis.fetch(u, { method, headers: { authorization: `Bearer ${tok}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
      if (raw) return r
      const text = await r.text()
      let json = null; try { json = text ? JSON.parse(text) : null } catch {}
      if (!r.ok) throw Object.assign(new Error(`Google ${r.status}: ${json?.error?.message || text.slice(0, 200)}`), { status: r.status })
      return json
    },

    // Stop one or more services: the source is turned off and what it brought in is deleted (events, contacts' identities,
    // address-book rows). People it made stay in your People list as names. When no Google service is left, the token is
    // revoked at Google and forgotten; Google sign-in still works (it asks Google again each time).
    async disconnect(personId, services = SERVICE_KEYS) {
      for (const s of services) {
        const sid = SERVICES[s]?.sourceId
        if (!sid) continue
        ctx.db.run('update source_configs set enabled = 0 where person_id = ? and source_id = ?', personId, sid)
        ctx.db.run('delete from observations where source_id = ? and (person_id = ? and owner_id is null or owner_id = ?)', sid, personId, personId)
        ctx.db.run('delete from identities where source_id = ? and owner_id = ?', sid, personId)
        ctx.db.run('delete from contacts where owner_id = ? and source_id = ?', personId, sid)
      }
      const left = SERVICE_KEYS.filter(s => ctx.db.get('select 1 from source_configs where person_id = ? and source_id = ? and enabled = 1', personId, SERVICES[s].sourceId))
      if (!left.length) await G.forget(personId)
      return left
    },
    // Revoke at Google (best effort) and delete the stored tokens.
    async forget(personId) {
      const a = ctx.db.kvGet(acctKey(personId))
      if (!a) return
      const tok = a.refresh || a.access
      if (tok) { try { await post(REVOKE_URL, { token: open(env, tok) }) } catch (e) { L.warn(`revoke for ${personId}: ${e.message}`) } }
      ctx.db.kvSet(acctKey(personId), null)
    },
  }
  return G
}
