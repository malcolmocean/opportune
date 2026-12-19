import { randomBytes } from 'node:crypto'
import { seal, open, canSeal } from './secrets.js'
import { now } from './db.js'
import { log } from './log.js'
const L = log('google')

// Google: sign-in and three sources (sources/googleCalendar, googleContacts, googleGmail).
// Each service is its own source with its own connect and disconnect, but a person has one Google account.
// Incremental auth (include_granted_scopes) means adding a service later keeps the others: the token Google hands
// back covers everything granted so far to that OAuth client.
//
// OAuth clients (CLIENTS). `main` does sign-in, Calendar and Contacts. Gmail's scope is "restricted" at Google and an
// OAuth app is verified as a whole, so Gmail can have a client of its own in a second Google Cloud project
// (GOOGLE_GMAIL_CLIENT_ID/SECRET): its own consent, its own token, its own "Google hasn't verified this app" screen.
// Unset → Gmail rides on `main` as before. A service names its client in SERVICES; clientOf() falls back to `main`.
// "Connect Google" for services on two clients is two trips: the first client's consent, then /auth/google/next
// (web/google.js) says what comes next, then the second consent. The state of the first trip carries `next`.
// GOOGLE_SERVICES (comma-separated keys) limits which services this node offers; unset → all.
//
// kv: google:acct:<personId>          → the `main` client's account: { sub, email, name, picture, scopes: [], refresh: sealed, access: sealed, expiresAt, updatedAt }
//     google:acct.<client>:<personId> → the same for another client (google:acct.gmail:…)
//     google:state:<random>           → { mode: 'connect' | 'signin', client, personId?, services, write?, ret?, next?, carry?, invite?, tz?, exp }   (one use, 15 min)
// Tokens are sealed with TOKEN_KEY (core/secrets.js) and never leave the node or reach the browser.
//
// Env: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, TOKEN_KEY; optional GOOGLE_GMAIL_CLIENT_ID, GOOGLE_GMAIL_CLIENT_SECRET,
// GOOGLE_GMAIL_VERIFIED, GOOGLE_SERVICES. Redirect URI (every client): ${NODE_URL}/auth/google/callback.
// globalThis.fetch is read at call time so tests can stub it.

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke'
const STATE_TTL_MS = 15 * 60e3
export const BASE_SCOPES = ['openid', 'email', 'profile']
// The OAuth clients, `main` first. `verifiedEnv`: set to 1 once Google verified that client's app; until then the UI
// tells people about Google's warning screen. `main` needs no such flag: its warning goes away on its own.
export const CLIENTS = {
  main: { idEnv: 'GOOGLE_CLIENT_ID', secretEnv: 'GOOGLE_CLIENT_SECRET' },
  gmail: { idEnv: 'GOOGLE_GMAIL_CLIENT_ID', secretEnv: 'GOOGLE_GMAIL_CLIENT_SECRET', verifiedEnv: 'GOOGLE_GMAIL_VERIFIED' },
}
export const CLIENT_KEYS = Object.keys(CLIENTS)

// The services, in the order the UI lists them. `scopes`: what the connect asks for; all must be granted for the source
// to connect. `also`: other full sets that cover the same calls, for grants made before the scopes changed (they keep
// working; nothing asks for them again). `writeScope`: the one scope that the service's one write needs, asked for
// on its own trip to Google at the first tap on the write button (authUrl({ write: true })), never at connect.
// `write`: the scopes of which any one lets that write through (canWrite): `writeScope`, or a wider one from before.
// `whyWrite`: what the UI says in place of `why` for a person whose grant holds one.
//
// A connect is read only: each service asks for the narrowest scopes that cover its reads (Google's reference lists
// the scopes each method accepts).
//   Calendar: events.list on every calendar the person shows (also a shared one)  → calendar.events.readonly
//             calendarList.list (which calendars are shown, and their time zones) → calendar.calendarlist.readonly
//               (no events scope covers calendarList.list; without it the poll falls back to the primary calendar alone)
//             write, at the tap: events.insert on the person's own primary calendar → calendar.events.owned
//   Contacts: people.connections.list                                             → contacts.readonly
//             write, at the tap: people.createContact, people.updateContact      → contacts
// Without the write scope: "Add to Google Calendar" says that Google will ask once, and it can also open a prefilled
// Google Calendar page (web/app.js: no permission needed); "Save to my Google contacts" says the same and asks.
// December 2026, how it got here: Calendar first asked for calendar.events (read and edit events on every calendar),
// then on the 18th for calendar.events.readonly + calendar.events.owned + calendar.calendarlist.readonly; Contacts asked
// for contacts. A grant from then holds the wider scopes and still works (`also`; the set of the 18th holds today's
// set), and it can write with no further question. Google has no way to narrow a grant in place, and with
// include_granted_scopes a new consent keeps the old scope too: only "Disconnect all of Google" (which revokes) and a
// new connect narrows it.
const A = 'https://www.googleapis.com/auth/'
export const SERVICES = {
  calendar: {
    sourceId: 'googleCalendar', label: 'Calendar', access: 'read only',
    why: 'Your events show when you\'re free or busy and which plans friends share. Read only, unless you tap "Add to Google Calendar": Google then asks if opportune may add events.',
    scopes: [`${A}calendar.events.readonly`, `${A}calendar.calendarlist.readonly`],
    also: [[`${A}calendar.events`, `${A}calendar.calendarlist.readonly`]],
    writeScope: `${A}calendar.events.owned`,
    write: [`${A}calendar.events.owned`, `${A}calendar.events`, `${A}calendar`],
    whyWrite: 'Your events show when you\'re free or busy and which plans friends share. opportune can also add an event to your calendar, only when you tap "Add to Google Calendar".',
    cannot: 'add events to your calendar',
  },
  contacts: {
    sourceId: 'googleContacts', label: 'Contacts', access: 'read only',
    why: 'Friends who aren\'t on opportune yet show up as people, and join up with their account when they sign up. Read only, unless you tap "Save to my Google contacts" on a friend: Google then asks if opportune may add contacts.',
    scopes: [`${A}contacts.readonly`],
    also: [[`${A}contacts`]],
    writeScope: `${A}contacts`,
    write: [`${A}contacts`],
    whyWrite: 'Friends who aren\'t on opportune yet show up as people, and join up with their account when they sign up. opportune can also save a friend to your contacts, only when you tap "Save to my Google contacts".',
    cannot: 'save contacts to your Google contacts',
  },
  gmail: {
    sourceId: 'googleGmail', label: 'Gmail', access: 'read only',
    why: 'Partiful, Luma, Eventbrite and calendar invitation emails become events with guest lists. Never sends or changes mail.',
    scopes: [`${A}gmail.readonly`],
    client: 'gmail',   // its own OAuth client when the node has one (see CLIENTS)
  },
}
// Where in the app (its #hash) a trip for a write scope may come back to; anything else → the first.
export const RETURN_HASHES = ['sources', 'nudges', 'people', 'home']
export const SERVICE_KEYS = Object.keys(SERVICES)
export const serviceForSource = sourceId => SERVICE_KEYS.find(k => SERVICES[k].sourceId === sourceId) || null

export function makeGoogle(ctx) {
  const env = ctx.env || {}
  const acctKey = (id, client = 'main') => client === 'main' ? `google:acct:${id}` : `google:acct.${client}:${id}`
  const nodeUrl = () => ctx.people?.nodeUrl || String(env.NODE_URL || 'http://localhost:3400').replace(/\/+$/, '')
  const has = k => !!String(env[k] || '').trim()
  const cred = client => ({ client_id: String(env[CLIENTS[client].idEnv]).trim(), client_secret: String(env[CLIENTS[client].secretEnv]).trim() })
  const post = async (url, form) => {
    const r = await globalThis.fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() })
    const text = await r.text()
    let body = null; try { body = JSON.parse(text) } catch {}
    if (!r.ok) throw Object.assign(new Error(`google ${body?.error || r.status}: ${body?.error_description || text.slice(0, 200)}`), { status: r.status, code: body?.error || null })
    return body
  }
  const raw = (personId, client) => ctx.db.kvGet(acctKey(personId, client)) || null
  const view = (a, client) => a && { sub: a.sub, email: a.email, name: a.name, picture: a.picture, scopes: a.scopes || [], offline: !!a.refresh && !a.revoked, revoked: !!a.revoked, granted: G.grantedServices(a.scopes, client) }

  const G = {
    SERVICES,
    // The services this node offers (GOOGLE_SERVICES; unset → all), in SERVICES order.
    get keys() {
      const want = String(env.GOOGLE_SERVICES || '').split(',').map(s => s.trim()).filter(Boolean)
      const keys = SERVICE_KEYS.filter(k => want.includes(k))
      return keys.length ? keys : SERVICE_KEYS
    },
    // The OAuth client a service authorises with: its own when the node has that client's id and secret, else `main`.
    hasClient: client => !!CLIENTS[client] && has(CLIENTS[client].idEnv) && has(CLIENTS[client].secretEnv),
    clientOf(service) { const c = SERVICES[service]?.client; return c && G.hasClient(c) ? c : 'main' },
    // True when the service asks on a client that Google has not verified yet (people see Google's warning screen first).
    unverified(service) { const c = CLIENTS[G.clientOf(service)]; return !!c.verifiedEnv && env[c.verifiedEnv] !== '1' },
    // What is missing for Google to work on this node, in words the UI can show as they are.
    config() {
      const missing = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'TOKEN_KEY'].filter(k => k === 'TOKEN_KEY' ? !canSeal(env) : !has(k))
      return { enabled: !missing.length, missing, redirectUri: `${nodeUrl()}/auth/google/callback` }
    },
    get enabled() { return G.config().enabled },

    // The URL to send the browser to. mode 'connect' needs personId and asks for the services' scopes; mode 'signin' asks
    // only for who you are (plus whatever was granted before, by include_granted_scopes). Services on two clients: this
    // URL is for the first client; the rest wait in the state's `next` (see nextStep). `carry`: { ok, missed } of the
    // trips before this one, for the last redirect back to the app.
    // write: a trip for one connected service's write scope (asked at the first tap on its write button, never at
    // connect): the URL asks for that service's scopes and its `writeScope`; `ret` is the app hash to come back to.
    authUrl({ mode = 'connect', personId = null, services = [], invite = null, tz = null, loginHint = null, carry = null, write = false, ret = null } = {}) {
      if (!G.enabled) throw Object.assign(new Error('Google is not set up on this node'), { status: 503 })
      services = G.keys.filter(s => services.includes(s))
      if (mode === 'connect' && (!personId || !services.length)) throw Object.assign(new Error('pick at least one Google service'), { status: 400 })
      if (write && (mode !== 'connect' || services.length !== 1 || !SERVICES[services[0]].writeScope)) throw Object.assign(new Error('pick one Google service that can write'), { status: 400 })
      const client = mode === 'connect' ? CLIENT_KEYS.find(c => services.some(s => G.clientOf(s) === c)) : 'main'
      const mine = services.filter(s => G.clientOf(s) === client), next = services.filter(s => G.clientOf(s) !== client)
      const state = randomBytes(18).toString('base64url')
      const rec = { mode, client, personId, services: mine, next, carry, invite, tz, loginHint, ...(write ? { write: true, ret: RETURN_HASHES.includes(ret) ? ret : RETURN_HASHES[0] } : {}), exp: Date.now() + STATE_TTL_MS }
      ctx.db.kvSet(`google:state:${state}`, rec)
      return G.urlFor(state, rec)
    },
    urlFor(state, rec) {
      const scopes = [...BASE_SCOPES, ...rec.services.flatMap(s => [...SERVICES[s].scopes, ...(rec.write ? [SERVICES[s].writeScope] : [])])]
      const q = new URLSearchParams({
        client_id: cred(rec.client).client_id, redirect_uri: G.config().redirectUri, response_type: 'code', scope: scopes.join(' '),
        access_type: 'offline', include_granted_scopes: 'true', state,
        // connect: consent every time, so Google sends a refresh token that covers the new scopes too
        prompt: rec.mode === 'connect' ? 'consent' : 'select_account',
      })
      const hint = rec.loginHint || (rec.personId && G.account(rec.personId)?.email)
      if (hint) q.set('login_hint', hint)
      return `${AUTH_URL}?${q}`
    },
    // A state that is still good, left in place (the "one more step" page shows it; Google's callback takes it).
    peekState(state) {
      if (!state || typeof state !== 'string' || state.length > 100) return null
      const rec = ctx.db.kvGet(`google:state:${state}`)
      return rec && rec.exp > Date.now() ? rec : null
    },
    // One use. null when unknown or expired.
    takeState(state) {
      const rec = G.peekState(state)
      if (typeof state === 'string' && state.length <= 100 && ctx.db.kvGet(`google:state:${state}`)) ctx.db.kvSet(`google:state:${state}`, null)
      return rec
    },
    // After a trip: when services wait on another client, a fresh state for that trip → { state, services }; else null.
    // `ok` and `missed` are what the trips so far connected and did not.
    nextStep(rec, { ok = [], missed = [] } = {}) {
      if (!rec?.next?.length) return null
      const url = G.authUrl({ mode: 'connect', personId: rec.personId, services: rec.next, carry: { ok: [...(rec.carry?.ok || []), ...ok], missed: [...(rec.carry?.missed || []), ...missed] } })
      const state = new URL(url).searchParams.get('state')
      return { state, services: G.peekState(state).services }
    },
    async exchange(code, client = 'main') {
      return post(TOKEN_URL, { code, ...cred(client), redirect_uri: G.config().redirectUri, grant_type: 'authorization_code' })
    },
    // The id_token came straight from Google's token endpoint over TLS, so its claims can be read without checking the signature.
    claims(tokens) {
      try {
        const c = JSON.parse(Buffer.from(String(tokens?.id_token || '').split('.')[1] || '', 'base64url').toString('utf8'))
        return c?.sub ? { sub: String(c.sub), email: c.email || null, emailVerified: c.email_verified === true || c.email_verified === 'true', name: c.name || c.given_name || null, picture: c.picture || null } : null
      } catch { return null }
    },

    // Store (or update) the person's Google account for one client from a token response. A new refresh token replaces
    // the old one; none (sign-in often sends none) keeps the old one. Scopes: what this response says is granted, which
    // with include_granted_scopes is everything so far on that client.
    saveAccount(personId, tokens, claims, client = 'main') {
      const prev = raw(personId, client)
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
      ctx.db.kvSet(acctKey(personId, client), rec)
      return G.account(personId, client)
    },
    // Public view: never a token. With a client: that client's account. Without: the person's Google account as a
    // whole (the first client that holds one says who it is; `granted` and `revoked` are over every client).
    account(personId, client = null) {
      if (client) return view(raw(personId, client), client)
      const all = CLIENT_KEYS.map(c => view(raw(personId, c), c)).filter(Boolean)
      if (!all.length) return null
      return { ...all[0], granted: SERVICE_KEYS.filter(k => all.some(a => a.granted.includes(k))), revoked: all.some(a => a.revoked), offline: all.every(a => a.offline) }
    },
    // The services these scopes cover (the scopes it asks for, or an older full set: `also`). With a client: only the
    // services that authorise with that client now.
    grantedServices(scopes = [], client = null) {
      const s = new Set(scopes)
      return SERVICE_KEYS.filter(k => (!client || G.clientOf(k) === client) && [SERVICES[k].scopes, ...(SERVICES[k].also || [])].some(set => set.every(x => s.has(x))))
    },
    // Per service, for the UI: does its client hold a grant that works?
    serviceGrant(personId, service) {
      const a = G.account(personId, G.clientOf(service))
      return { granted: !!a?.granted.includes(service), revoked: !!a?.revoked }
    },
    // Can the service's one write go through? Only with a `write` scope (see SERVICES): the person said yes to it at
    // the tap, or holds a wider grant from before. False when Google took the grant back.
    canWrite(personId, service) {
      const a = raw(personId, G.clientOf(service))
      return !!a && !a.revoked && (SERVICES[service]?.write || []).some(x => (a.scopes || []).includes(x))
    },

    // A fresh access token for one client, refreshed when it is about to expire. Google said the grant is gone
    // (invalid_grant) → that account is marked revoked and its sources get an error telling the person to connect again.
    async accessToken(personId, client = 'main') {
      const a = raw(personId, client)
      if (!a) {
        const labels = SERVICE_KEYS.filter(k => G.clientOf(k) === client).map(k => SERVICES[k].label).join(', ')
        throw Object.assign(new Error(client === 'main' ? 'Google is not connected' : `${labels} has its own Google permission now. Connect ${labels} again on the Sources screen.`), { code: 'not_connected' })
      }
      if (a.access && a.expiresAt > Date.now()) return open(env, a.access)
      if (!a.refresh || a.revoked) throw Object.assign(new Error('Google access was removed. Connect Google again on the Sources screen.'), { code: 'revoked' })
      try {
        const t = await post(TOKEN_URL, { ...cred(client), refresh_token: open(env, a.refresh), grant_type: 'refresh_token' })
        ctx.db.kvSet(acctKey(personId, client), { ...a, access: seal(env, t.access_token), expiresAt: Date.now() + ((+t.expires_in || 3600) - 60) * 1e3, scopes: t.scope ? t.scope.split(/\s+/) : a.scopes, updatedAt: now() })
        return t.access_token
      } catch (e) {
        if (e.code === 'invalid_grant') {
          ctx.db.kvSet(acctKey(personId, client), { ...a, revoked: true, access: null })
          L.warn(`${personId}: Google grant revoked (${client})`)
          throw Object.assign(new Error('Google access was removed. Connect Google again on the Sources screen.'), { code: 'revoked' })
        }
        throw e
      }
    },

    // Call a Google API as the person. `service` picks the OAuth client (default: main). JSON in, JSON out; a non-2xx
    // throws with .status and Google's message.
    async api(personId, url, { method = 'GET', query, body, raw = false, service = null } = {}) {
      const tok = await G.accessToken(personId, service ? G.clientOf(service) : 'main')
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
    // address-book rows, and the people it alone added: core/sources.js purge). A client with no service left has its
    // token revoked at Google and forgotten; Google sign-in still works (it asks Google again each time).
    async disconnect(personId, services = SERVICE_KEYS) {
      for (const s of services) {
        const sid = SERVICES[s]?.sourceId
        if (!sid) continue
        const sc = ctx.sources.forPerson(personId).find(x => x.source_id === sid)
        if (sc) ctx.sources.disconnect(personId, sc.id, { keep: true })   // off, settings kept for the next connect
        else ctx.sources.purge(personId, sid)
      }
      const left = SERVICE_KEYS.filter(s => ctx.db.get('select 1 from source_configs where person_id = ? and source_id = ? and enabled = 1', personId, SERVICES[s].sourceId))
      for (const c of CLIENT_KEYS) if (!left.some(s => G.clientOf(s) === c)) await G.forget(personId, c)
      return left
    },
    // Revoke at Google (best effort) and delete the stored tokens: one client's, or every client's.
    async forget(personId, client = null) {
      for (const c of client ? [client] : CLIENT_KEYS) {
        const a = raw(personId, c)
        if (!a) continue
        const tok = a.refresh || a.access
        if (tok) { try { await post(REVOKE_URL, { token: open(env, tok) }) } catch (e) { L.warn(`revoke for ${personId} (${c}): ${e.message}`) } }
        ctx.db.kvSet(acctKey(personId, c), null)
      }
    },
  }
  return G
}
