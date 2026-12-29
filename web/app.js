// The opportune app. One page: onboarding → home (my controls, then the feed of what's going on with others) → nudges,
// people, sources, the judge's calls, the map (map.js) and settings. All native screens over
// /api/app/* and /api/manage/* with the one token. Works in any browser; inside the Android shell
// it uses window.opportuneNative (web/app/bridge.js).
import { fetchMap, mountMap } from '/web/map.js'
import { lanternEl } from '/web/app/lantern.js'
import { isNative, platform, bridge, currentLocation, browserPermissions, onPermissions, onResume, onNudge } from '/web/app/bridge.js'

// ---------- tiny helpers ----------
const $ = (sel, root = document) => root.querySelector(sel)
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue
    if (k === 'class') el.className = v
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k === 'html') el.innerHTML = v
    else el.setAttribute(k, v === true ? '' : v)
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k.nodeType ? k : document.createTextNode(k))
  return el
}
const ls = {
  get: k => { try { return localStorage.getItem(k) } catch { return null } },
  set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v) } catch {} },
}
const ss = {   // sessionStorage: this tab only, gone when it closes
  get: k => { try { return sessionStorage.getItem(k) } catch { return null } },
  set: (k, v) => { try { v == null ? sessionStorage.removeItem(k) : sessionStorage.setItem(k, v) } catch {} },
}
const KEY = 'opportune.token'
const deviceTz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null } catch { return null } }
let toastT
const toast = msg => { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true }, 2200) }
const fail = e => toast(e?.message || 'something went wrong')
const fmtMin = m => (m == null ? '' : m < 1 ? 'less than a minute' : m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`)
const ago = m => (m == null ? '' : m < 1 ? 'just now' : m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`)
const when = iso => {
  const d = new Date(iso), diff = (Date.now() - d) / 60e3
  if (diff < 1) return 'just now'
  if (diff < 60) return `${Math.round(diff)}m ago`
  if (diff < 24 * 60) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })
}
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms) } }

// ---------- state ----------
let token = null       // the one credential: a source token (tail of ingestUrl) or a manage token
let session = null     // POST /api/app/session
let state = null       // GET /api/app/state
let manage = null      // GET /api/manage/me: friends, sources, decisions, nudges, policy (loaded lazily, then kept fresh)
let perms = null       // native permissions, or the browser's best guess
let extraNudges = []   // pushed in by the shell while open (onNativeNudge), until the next refresh has them
let mapHandle = null, refreshT = null
let appUpdate = null    // a newer Android APK than this shell (checkAppUpdate), shown on Home

async function req(url, { method = 'GET', body, auth = true } = {}) {
  const r = await fetch(url, { method, headers: { ...(auth && token ? { 'x-manage-token': token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
  const data = await r.json().catch(() => ({}))
  if (!r.ok) throw Object.assign(new Error(data.error || r.statusText || `http ${r.status}`), { status: r.status })
  return data
}
const api = (path, opts) => req(`/api/manage${path}`, opts)
// POST to my ingest URL (same shapes the Android shell posts). Relative, so dev nodes with a different NODE_URL still work.
const ingest = body => req(new URL(session.ingestUrl, location.href).pathname, { method: 'POST', body, auth: false })
async function loadManage() { manage = await api('/me'); return manage }

// ---------- theme ----------
const themePref = () => ls.get('opportune.theme') || 'system'
const isDark = () => themePref() === 'dark' || (themePref() !== 'light' && !matchMedia('(prefers-color-scheme: light)').matches)
function applyTheme() {
  const p = themePref()
  if (p === 'system') delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = p
  $('meta[name=theme-color]')?.setAttribute('content', isDark() ? '#090b22' : '#f6f5ff')
}
matchMedia('(prefers-color-scheme: light)').addEventListener?.('change', applyTheme)

// ---------- screens & tabs ----------
const TABS = ['home', 'nudges', 'people', 'map', 'settings']
const SCREEN = { onboard: 's-onboard', perms: 's-perms', home: 's-home', schedule: 's-schedule', nudges: 's-nudges', review: 's-review', people: 's-people', sources: 's-sources', windows: 's-windows', map: 's-map', settings: 's-settings' }
const PARENT = { review: 'nudges', sources: 'settings', windows: 'settings', schedule: 'home' }   // sub-screens light up their tab
let current = null
function show(name) {
  if (!(name in SCREEN)) name = 'home'
  current = name
  for (const s of document.querySelectorAll('.screen')) s.hidden = s.id !== SCREEN[name]
  const tab = PARENT[name] || name
  for (const b of document.querySelectorAll('#tabbar [role=tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === tab))
  if (!['onboard', 'perms'].includes(name) && location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`)
  if (name === 'map') renderMap()
  else if (mapHandle) setTimeout(() => mapHandle.map.invalidateSize(), 0)
  if (name === 'people') withManage(renderPeople)
  if (name === 'review') withManage(renderReview)
  if (name === 'sources') withManage(renderSources)
  if (name === 'windows') withManage(renderWindows)
  if (name === 'settings') renderSettings()
  if (name === 'schedule') renderSchedule()
  window.scrollTo({ top: 0 })
}
const tabFromHash = () => { const t = location.hash.slice(1); return TABS.includes(t) || t in PARENT ? t : 'home' }
$('#tabbar').addEventListener('click', e => { const b = e.target.closest('[role=tab]'); if (b) show(b.dataset.tab) })
window.addEventListener('hashchange', () => { if (state) show(tabFromHash()) })
// Screens built from /api/manage/me: render what we have at once (if anything), then again with fresh data.
function withManage(render) {
  const name = current
  if (manage) render()
  else { const root = $(`#${SCREEN[name]}`); root.replaceChildren(h('div', { class: 'empty' }, 'Loading…')) }
  loadManage().then(() => { if (current === name) render() }).catch(e => { if (!manage) $(`#${SCREEN[name]}`).replaceChildren(h('div', { class: 'card empty' }, e.message)) })
}
const head = (title, back, right) => h('div', { class: 'screen-head' }, h('div', {}, back && h('button', { class: 'back', onclick: () => show(back[1]) }, back[0]), h('h2', {}, title)), right)

// ---------- bottom sheet ----------
function openSheet(...kids) {
  const body = $('#sheetBody'); body.replaceChildren(h('div', { class: 'grip' }), ...kids.filter(k => k != null && k !== false && k !== ''))   // `cond && el` kids: no "null" text
  $('#sheet').hidden = false
}
const closeSheet = () => { $('#sheet').hidden = true }
$('#scrim').addEventListener('click', closeSheet)
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeSheet() })

// ======================================================================
// Onboarding (no token yet)
// ======================================================================
function renderOnboard(msg) {
  $('#tabbar').hidden = true; $('#who').textContent = ''
  const root = $('#s-onboard'); root.replaceChildren()
  const u = new URL(location.href)
  const invite = (u.searchParams.get('invite') || '').trim()
  const nodeHost = location.host

  root.append(h('h1', {}, 'Hanging out ', h('em', {}, 'should be cheap.')),
    h('p', { class: 'lede' }, 'opportune notices when it is: a friend a block away with the porchlight on, the same party on Saturday, both free Thursday. Only people who opt in to each other. Nothing public.'))
  const club = h('p', { class: 'club', 'data-pid': 'invite-only' }, h('b', {}, 'Invite-only.'), ' Get in with a link from a friend who\'s in. Then you can bring your own people. ',
    h('a', { href: FOLLOWS_SEARCH, target: '_blank', rel: 'noopener', 'data-pid': 'follows-search' }, 'See who you follow on Twitter talking about it'), '.')
  root.append(club)
  if (msg) root.append(h('div', { class: 'banner' }, msg))
  if (googleResult) { root.append(h('div', { class: 'banner' }, googleResult.text)); googleResult = null }
  root.append(googleSignInButton(invite))
  if (opjackPending()) root.append(h('div', { class: 'banner' }, 'Sign in or join below to finish connecting opjack. If you sign in from an email link that opens in another tab, press "Connect opportune" on your opjack account page again once you\'re in.'))

  const ways = []
  const way = (id, title, sub, form) => {
    const btn = h('button', { class: 'way', 'aria-expanded': 'false', onclick: () => open(id) }, h('b', {}, title), h('span', {}, sub))
    const box = h('div', { class: 'way-form' }, form); box.hidden = true
    ways.push({ id, btn, box }); root.append(btn, box)
  }
  const open = id => { for (const w of ways) { const on = w.id === id; w.btn.setAttribute('aria-expanded', String(on)); w.box.hidden = !on; if (on) w.box.querySelector('input')?.focus() } }
  const err = () => h('div', { class: 'err' })
  const submit = (form, errEl, fn) => async e => {
    e.preventDefault(); errEl.textContent = ''
    const b = form.querySelector('button[type=submit]'); b.disabled = true
    try { await fn() } catch (ex) { errEl.textContent = ex.message } finally { b.disabled = false }
  }

  // 1. invite code
  { const e = err(), code = h('input', { type: 'text', class: 'code', name: 'code', placeholder: 'invite code', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', maxlength: 24 })
    code.value = invite
    const name = h('input', { type: 'text', name: 'name', placeholder: 'What should friends call you?', autocomplete: 'name' })
    const form = h('form', {}, code, name, e, h('button', { type: 'submit', class: 'btn block' }, 'Join'))
    form.addEventListener('submit', submit(form, e, () => register({ inviteCode: code.value.trim(), displayName: name.value.trim() })))
    way('invite', 'I have an invite code', 'A friend invited you. Joining connects you two.', form) }
  // 2. fresh
  { const e = err(), name = h('input', { type: 'text', name: 'name', placeholder: 'What should friends call you?', autocomplete: 'name' })
    const form = h('form', {}, name, e, h('button', { type: 'submit', class: 'btn block' }, 'Start'))
    form.addEventListener('submit', submit(form, e, () => register({ displayName: name.value.trim() })))
    way('fresh', 'Start fresh', 'No code. Invite people once you\'re in.', form) }
  // 2b. no invite: the waitlist (core/waitlist.js), with their city so invites can go out place by place
  { const e = err(), inp = (name, placeholder, extra = {}) => h('input', { type: 'text', name, placeholder, ...extra })
    const name = inp('name', 'Your name', { autocomplete: 'name' }), email = inp('email', 'you@example.com', { type: 'email', autocomplete: 'email', inputmode: 'email' })
    const city = inp('city', 'Your city', { autocomplete: 'address-level2' }), note = inp('note', 'Who do you know who\'s in? (optional)')
    const trap = h('input', { type: 'text', name: 'website', tabindex: '-1', autocomplete: 'off', 'aria-hidden': 'true', style: 'position:absolute;left:-9999px' })
    const form = h('form', { 'data-pid': 'waitlist-form' }, name, email, city, note, trap, e, h('button', { type: 'submit', class: 'btn block' }, 'Request an invite'))
    form.addEventListener('submit', submit(form, e, async () => {
      if (!city.value.trim()) throw new Error('which city are you in?')
      await req('/app/waitlist', { method: 'POST', body: { name: name.value, email: email.value, city: city.value, note: note.value, website: trap.value }, auth: false })
      form.replaceWith(h('p', { class: 'small', style: 'margin:0', 'data-pid': 'waitlist-done' }, h('b', {}, 'You\'re on the list.'), ` We open opportune city by city, and friend by friend. We'll write to ${email.value.trim()} when there's room in ${city.value.trim()}.`))
    }))
    way('waitlist', 'Request an invite', 'No invite yet? Leave your city and we\'ll write when there\'s room.', form) }
  // invite-only nodes (the default) have no "Start fresh"; it shows only when the node says sign-up is open
  const fresh = ways.find(w => w.id === 'fresh'); fresh.btn.hidden = true
  const wait = ways.find(w => w.id === 'waitlist')
  loadJoinCfg().then(c => { if (!c.inviteOnly) { fresh.btn.hidden = false; club.hidden = true; wait.btn.hidden = true; wait.box.hidden = true } })
  // 3. email sign-in (an existing person on this node; the link lands back here as /app?claim=CODE)
  { const e = err(), email = h('input', { type: 'email', name: 'email', placeholder: 'you@example.com', autocomplete: 'email', inputmode: 'email' })
    const form = h('form', {}, h('p', { class: 'small muted', style: 'margin:0' }, 'Already on this node? A one-time sign-in link goes to the email on your account.'), email, e, h('button', { type: 'submit', class: 'btn block ghost' }, 'Send me a link'))
    form.addEventListener('submit', submit(form, e, async () => {
      const v = email.value.trim()
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw new Error('that doesn\'t look like an email address')
      try { await req('/app/email/request', { method: 'POST', body: { email: v }, auth: false }) } catch (ex) { throw ex.status === 404 ? new Error('email sign-in isn\'t set up on this node yet') : ex }
      // Sent. Tapping the link lands back here; the 6-letter code from the same mail is the way in when it doesn't.
      const ce = err(), code = h('input', { type: 'text', class: 'code', name: 'code', placeholder: '6 letters from the email', autocomplete: 'one-time-code', autocapitalize: 'characters', spellcheck: 'false', maxlength: 6 })
      const codeForm = h('form', {}, h('p', { style: 'margin:0' }, h('b', {}, 'Check your mail.'), ` A sign-in link is on its way to ${v}. Tap it on this device, or type the code it shows:`), code, ce, h('button', { type: 'submit', class: 'btn block' }, 'Sign in'))
      codeForm.addEventListener('submit', submit(codeForm, ce, () => claim(code.value.trim(), { typed: true })))
      form.replaceWith(codeForm)
      code.focus()
    }))
    way('email', 'Sign in with email', 'A link in your inbox, no password.', form) }
  // 4. a code from a device that is signed in (POST /api/app/handoff there): the way in for the iPhone Home Screen app
  { const e = err(), code = h('input', { type: 'text', class: 'code', name: 'code', placeholder: '6 letters', autocomplete: 'one-time-code', autocapitalize: 'characters', spellcheck: 'false', maxlength: 6 })
    const paste = navigator.clipboard?.readText && h('button', { type: 'button', class: 'btn small ghost', onclick: async () => {
      try { const t = (await navigator.clipboard.readText()).trim().toUpperCase(); if (/^[A-Z0-9]{6}$/.test(t)) { code.value = t; form.requestSubmit() } else e.textContent = 'no code on the clipboard' } catch { e.textContent = 'type the code instead' }
    } }, 'Paste')
    const form = h('form', {}, h('p', { class: 'small muted', style: 'margin:0' }, isIos() && isStandalone() ? 'In Safari, open opportune, go to Settings → You → Sign in on another device, and copy the code.' : 'Where you are signed in, go to Settings → You → Sign in on another device. It shows a code.'),
      h('div', { style: 'display:flex;gap:8px;align-items:center' }, code, paste), e, h('button', { type: 'submit', class: 'btn block' }, 'Sign in'))
    form.addEventListener('submit', submit(form, e, () => claim(code.value.trim(), { typed: true })))
    way('handoff', 'I\'m signed in somewhere else', isIos() && isStandalone() ? 'In Safari, say. It gives you a code for here.' : 'On another phone, a laptop or Safari: it gives you a code.', form) }
  // 5. telegram claim
  { const e = err(), code = h('input', { type: 'text', class: 'code', name: 'code', placeholder: '6 letters', autocomplete: 'one-time-code', autocapitalize: 'characters', spellcheck: 'false', maxlength: 6 })
    const form = h('form', {}, h('p', { class: 'small muted', style: 'margin:0' }, 'Send ', h('code', {}, '/sources'), ' to the bot, pick the app, and type the code it shows. It lasts 15 minutes.'), code, e, h('button', { type: 'submit', class: 'btn block ghost' }, 'Link'))
    form.addEventListener('submit', submit(form, e, () => claim(code.value.trim(), { typed: true })))
    way('telegram', 'I already use the Telegram bot', 'Same person, now with a porchlight on your phone.', form) }

  open(invite ? 'invite' : u.searchParams.get('join') === 'waitlist' ? 'waitlist' : isIos() && isStandalone() && !isNative ? 'handoff' : 'invite')   // the Home Screen app: its person is almost always signed in in Safari
  root.append(h('div', { class: 'nodeline' }, `node: ${nodeHost} · `, h('button', { class: 'link', onclick: () => {
    const v = prompt('Your node\'s address (your friends\' invites tell you theirs):', `https://${nodeHost}`)
    if (!v) return
    try { const nu = new URL(/^https?:/.test(v) ? v : `https://${v}`); location.href = `${nu.origin}/app${invite ? `?invite=${encodeURIComponent(invite)}` : ''}` } catch { toast('that doesn\'t look like a URL') }
  } }, 'different node')))
  show('onboard')
}

// people you follow on Twitter who mention opportune.club: the likeliest people to ask for an invite
const FOLLOWS_SEARCH = 'https://twitter.com/search?q=' + encodeURIComponent('filter:follows opportune.club') + '&f=live'
let joinCfg = null   // GET /app/config (public): { inviteOnly }
const loadJoinCfg = async () => joinCfg ||= await req('/app/config', { auth: false }).catch(() => ({ inviteOnly: true }))
async function register({ inviteCode, displayName }) {
  if (!displayName) throw new Error('a name, so friends know who\'s there')
  if (inviteCode === '') inviteCode = undefined
  const r = await req('/app/register', { method: 'POST', body: { inviteCode, displayName, device: bridge.deviceInfo(), tz: deviceTz() }, auth: false })
  await finishOnboarding(r)
}
// A code from the Telegram bot (6 chars, typed) or from an email sign-in link (/app?claim=CODE, any shape): same route, same bundle back.
async function claim(code, { typed = false } = {}) {
  if (typed && !/^[A-Za-z0-9]{6}$/.test(code)) throw new Error('the code is 6 letters or digits')
  if (!code) throw new Error('no code')
  const r = await req('/app/claim', { method: 'POST', body: { code: typed ? code.toUpperCase() : code }, auth: false })
  await finishOnboarding(r)
}
async function finishOnboarding(bundle) {
  token = bundle.ingestUrl.split('/').pop()
  ls.set(KEY, token); ls.set('opportune.signedOut', null)
  ls.set('opportune.telegramLink', bundle.telegramLink || null)
  ls.set('opportune.hello', bundle.inviter ? `You and ${bundle.inviter} are connected. Flip your porchlight on when you're around.`
    : googleNew ? 'You\'re in. Connect Google on the Sources screen (Settings), then invite someone from People.'
    : bundle.displayName ? null : 'You\'re in. Set your porchlight, then invite someone from People.')   // a returning sign-in needs no banner; the name is in the header
  bridge.setIngestUrl(bundle.ingestUrl)   // the shell starts its services; location only if already granted, so we ask next
  const u = new URL(location.href); for (const k of ['invite', 'token', 'claim']) u.searchParams.delete(k); history.replaceState(null, '', u.pathname + u.search + '#home')
  await start()
  if (isNative && !perms?.location) renderPerms()
}

// Native only: one line of why, then requestLocation() runs the shell's permission chain; onNativePermissions moves us on.
function renderPerms() {
  const root = $('#s-perms'); root.replaceChildren()
  const lamp = h('div', { class: 'lamp' }, lanternEl('open', { size: 110 }))
  root.append(h('div', { class: 'card perm' }, lamp,
    h('h1', {}, 'Let it see where you are'),
    h('p', {}, 'Location is for the bumping-into part: noticing when you and a friend are near each other, or when you pass someone who\'s up for company. It stays on your node. Friends see "home" or "a block away", never a pin.'),
    h('p', { class: 'small muted' }, 'Your porchlight is a separate thing. It says whether you\'re open to drop-ins right now, and only you flip it.'),
    h('button', { class: 'btn', onclick: () => { bridge.requestLocation(); toast('answer the system prompt') } }, 'Allow location'),
    h('button', { class: 'btn ghost', onclick: () => show('home') }, 'Not now')))
  $('#tabbar').hidden = true
  show('perms')
}
// The shell reports permissions once after load and after every prompt; keep `perms` current and move on.
onPermissions(p => {
  perms = p
  if (current === 'perms' && p?.location) { $('#tabbar').hidden = false; show('home') }
  else if (current === 'settings') renderSettings()
})

// ======================================================================
// Home: my controls, what I think is going on for me, the feed of what's going on with others
// ======================================================================
const STRENGTH_WORDS = { steady: 'on', strong: 'strong', fading: 'fading', 'last-call': 'last call' }
const modeWord = m => ({ open: 'on', ask: 'ask me first', closed: 'off' }[m] || 'your default')
const clock = iso => { const d = new Date(iso), t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); return d.toDateString() === new Date().toDateString() ? t : `${t} ${d.toLocaleDateString([], { weekday: 'short' })}` }

// "Jess turned the light on, 4:10" / "You set ask me first, 9:02"
const SET_WORDS = { open: 'turned the light on', ask: 'set "ask me first"', closed: 'turned the light off' }
function setByWords(pl, myId) {
  if (!pl.by) return ''
  const who = pl.by.id === myId ? 'You' : pl.by.name
  return `${who} ${SET_WORDS[pl.state] || `set ${pl.state}`}${pl.since ? `, ${clock(pl.since)}` : ''}`
}
// A status set to start later: "On at 6:00 for 2h (Jess)"
function nextWords(n, myId) {
  const len = n.until ? Math.round((new Date(n.until) - new Date(n.at)) / 60000) : null
  const what = { open: 'On', ask: '"Ask me first"', closed: 'Off' }[n.state] || n.state
  return `${what} at ${clock(n.at)}${len ? ` for ${fmtMin(len)}` : ''}${n.by && n.by.id !== myId ? ` (${n.by.name})` : ''}`
}
// When a porchlight or call me starts: now, or in N minutes. Returns [chips element, () => minutes | 0].
function startChips(initial = 0) {
  let startIn = initial
  const opts = [['Now', 0], ['in 15 min', 15], ['in 30 min', 30], ['in 1h', 60], ['in 2h', 120]]
  const el = h('div', { class: 'chips', 'data-pid': 'start-chips' })
  const draw = () => el.replaceChildren(...opts.map(([label, m]) => h('button', { class: `chip${m === startIn ? ' on' : ''}`, onclick: () => { startIn = m; draw() } }, label)))
  draw()
  return [el, () => startIn]
}
// My household: the others share my porchlight; their call me and home/out show here. Hidden when I have none.
function householdCard() {
  const hh = state.me.household
  if (!hh) return null
  return h('div', { class: 'card household', 'data-pid': 'household-card' },
    h('div', { class: 'small muted' }, hh.name ? hh.name : 'Your household'),
    ...hh.members.map(m => h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', {}, m.name), h('span', {}, [m.atHome ? 'home' : 'out',
      m.callme?.on ? `call me on · ${fmtMin(m.callme.remainingMin)} left` : m.callme?.next ? `call me at ${clock(m.callme.next.at)}` : null].filter(Boolean).join(' · '))))))
}

// Home: my controls (a small row), what I think is going on for me, then the feed of what's going on with others
// (state.feed, core/feed.js): cheapest and soonest first. The porchlight is one control among a few, not the centre.
function renderHome() {
  const root = $('#s-home'); root.replaceChildren()
  const me = state.me, pl = me.porchlight
  const hello = ls.get('opportune.hello')
  if (hello) root.append(h('div', { class: 'banner' }, hello, h('button', { class: 'x', 'aria-label': 'dismiss', onclick: e => { ls.set('opportune.hello', null); e.target.closest('.banner').remove() } }, '×')))
  if (appUpdate && ls.get('opportune.updateSkip') !== String(appUpdate.versionCode)) root.append(h('div', { class: 'banner', 'data-pid': 'app-update' },
    h('span', {}, `A new version of the app is out (${appUpdate.versionName}). `, appUpdate.notes ? h('span', { class: 'small muted' }, appUpdate.notes, ' ') : null,
      h('button', { class: 'link', onclick: openAppUpdate }, 'Download it'), ', then open the file to install.'),
    h('button', { class: 'x', 'aria-label': 'not now', onclick: e => { ls.set('opportune.updateSkip', String(appUpdate.versionCode)); e.target.closest('.banner').remove() } }, '×')))
  root.append(...[controlsRow(), scheduleCard(), householdCard(), summaryCard()].filter(Boolean))

  if (isNative && !perms?.notifications) {
    root.append(h('div', { class: 'card' }, h('h3', {}, 'Let nudges reach you'),
      h('p', { class: 'muted' }, 'A nudge is a notification with yes and veto buttons. Without it the app can only tell you when you open it.'),
      h('button', { class: 'btn volt', onclick: () => { bridge.requestNotifications(); toast(perms?.notifications === false ? 'turn notifications on in the settings page' : 'answer the system prompt') } }, perms?.notifications === false ? 'Open notification settings' : 'Allow notifications')))
  }
  if (!me.hasHome) root.append(homeCard())
  else if (!(me.householdHome ?? me.atHome) && pl.state === 'open') {
    root.append(h('p', { class: 'small muted', style: 'margin:-4px 0 12px 4px' }, 'You\'re out right now, so drop-ins read "unlikely" until you\'re back.'))
  }

  // the feed
  const items = state.feed || []
  root.append(h('h2', { 'data-pid': 'feed-head' }, 'What\'s going on with others'))
  if (me.metCount) root.append(h('p', { class: 'small muted', style: 'margin:-4px 0 12px 4px', 'data-pid': 'met-count' }, me.metCount === 1 ? 'You met up once through opportune.' : `You met up ${me.metCount} times through opportune.`))
  const feedEl = h('div', { class: 'feed', 'data-pid': 'feed' })
  for (const it of items) {
    const el = it.type === 'friend' ? friendCard(it.friend, it.near) : it.type === 'link' ? linkCard(it) : it.type === 'met' ? metCard(it) : it.type === 'opportunity' ? oppCard(it) : it.type === 'upcoming' ? upcomingCard(it) : null
    if (el) feedEl.append(el)
  }
  if (!items.length) feedEl.append(h('div', { class: 'card empty' }, state.friends.length || state.shadows?.length
    ? 'Nothing going on right now. When a friend turns on a light or "call me", or you are both near the same thing, it shows here.'
    : ['No one is here with you yet. ', h('button', { class: 'link', onclick: openInviteSheet }, 'Invite someone'), ', or connect a source so friends who aren\'t on opportune show up.']))
  root.append(feedEl)

  const shadowsEl = shadowsBox()
  if (shadowsEl) root.append(shadowsEl)
  // sources progress, until everything is connected or declined (then it lives in Settings only); under the feed, not before it
  if (manage) { const { done, total } = sourceModel(); if (done < total) root.append(progressCard()) }

  // everyone else: friends with nothing on right now
  const inFeed = new Set(items.filter(i => i.type === 'friend').map(i => i.friend.id))
  const rest = state.friends.filter(f => !inFeed.has(f.id))
  if (rest.length) {
    const d = h('details', { class: 'others', 'data-pid': 'others' }, h('summary', {}, `Everyone else · ${rest.length}`))
    for (const f of rest) d.append(friendCard(f))
    root.append(d)
  }
}

// My controls: porchlight, call me, and "later" (either one, starting later). Small tiles side by side.
const CLOCK_SVG = '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 7.5V12l3 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>'
const LIGHT_WORDS = { open: 'Light on', ask: 'Ask first', closed: 'Light off' }
function controlsRow() {
  const me = state.me, pl = me.porchlight, c = me.callme || { on: false }
  const tile = (pid, label, icon, word, sub, attrs, onclick) => h('button', { class: 'ctl', 'data-pid': pid, 'aria-label': label, onclick, ...attrs }, icon, h('b', {}, word), h('span', { class: 'sub' }, sub))
  const plSub = pl.next ? nextWords(pl.next, me.id) : pl.state === 'open' && pl.remainingMin != null ? `${fmtMin(pl.remainingMin)} left` : pl.by && pl.by.id !== me.id ? `${pl.by.name}${pl.since ? `, ${clock(pl.since)}` : ''}` : pl.until ? `until ${clock(pl.until)}` : pl.source === 'default' ? 'your default' : 'until you change it'
  const cSub = c.on ? `${fmtMin(c.remainingMin)} left` : c.next ? `at ${clock(c.next.at)}` : 'off'
  return h('div', { class: 'controls', 'data-pid': 'controls' },
    tile('ctl-porch', 'change my porchlight', h('span', { class: 'icon lamp-mini' }, lanternEl(pl.state, { strength: pl.strength, size: 40 })), LIGHT_WORDS[pl.state] || pl.state, plSub, { 'data-state': pl.state }, () => openPorchSheet()),
    tile('ctl-call', 'change call me', h('span', { class: 'icon', html: PHONE_SVG }), c.on ? 'Call me on' : 'Call me', cSub, { 'data-on': c.on ? 'on' : 'off' }, () => openCallSheet()),
    tile('ctl-later', 'start something later', h('span', { class: 'icon', html: CLOCK_SVG }), 'Later', nextBlockWords() || 'later today, or a schedule', {}, openLaterSheet))
}
function openLaterSheet() {
  openSheet(h('h3', {}, 'Later'), h('p', { class: 'small muted', style: 'margin:0 0 12px' }, 'Set something to start in a while. Friends see it when it starts.'),
    h('div', { class: 'chips' },
      h('button', { class: 'chip', 'data-pid': 'later-porch', onclick: () => openPorchSheet({ startIn: 60 }) }, 'Porchlight later'),
      h('button', { class: 'chip', 'data-pid': 'later-call', onclick: () => openCallSheet({ startIn: 60 }) }, 'Call me later')),
    h('div', { class: 'lbl' }, 'Another day, or every week'),
    h('div', { class: 'chips' },
      h('button', { class: 'chip', 'data-pid': 'later-block-porch', onclick: () => openBlockSheet(null, { kind: 'porchlight' }) }, 'Schedule the porchlight'),
      h('button', { class: 'chip', 'data-pid': 'later-block-call', onclick: () => openBlockSheet(null, { kind: 'callme' }) }, 'Schedule call me'),
      h('button', { class: 'chip', 'data-pid': 'later-schedule', onclick: () => { closeSheet(); show('schedule') } }, 'My schedule')),
    h('div', { class: 'foot' }, h('button', { class: 'btn ghost small', onclick: closeSheet }, 'Cancel')))
}

// ======================================================================
// Schedule: porchlight and call me blocks (core/blocks.js, /api/app/schedule). A block on a day ("Saturday 2–5pm") or
// every week ("Tuesdays 7–9pm"), on my own clock. When one starts, the light goes on as if I turned it on then.
// state.me.schedule: { blocks, upcoming, share, calendar }. Calendar events whose title starts with a keyword are blocks too.
// ======================================================================
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const KIND_WORDS = { porchlight: 'Porchlight', callme: 'Call me' }
const sched = () => state?.me?.schedule || { blocks: [], upcoming: [], share: true, calendar: { on: false, porchlight: [], callme: [] } }
const localYmd = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
// "2–5pm", "11am–1:30pm"
function span(startIso, endIso) {
  const t = iso => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).toLowerCase().replace(':00', '').replace(' ', '')
  const a = t(startIso), b = t(endIso)
  return `${a.slice(-2) === b.slice(-2) ? a.slice(0, -2) : a}–${b}`
}
// "today", "tomorrow", "Sat 19 Dec"
function dayWords(iso) {
  const d = new Date(iso), t = new Date(), tm = new Date(Date.now() + 864e5)
  if (d.toDateString() === t.toDateString()) return 'today'
  if (d.toDateString() === tm.toDateString()) return 'tomorrow'
  return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })
}
const hhmmWords = s => { const [h, m] = s.split(':').map(Number); const ap = h < 12 ? 'am' : 'pm'; return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''}${ap}` }
const daysWords = days => (days.length === 7 ? 'every day' : days.join() === '1,2,3,4,5' ? 'weekdays' : days.join() === '0,6' ? 'weekends' : days.map(d => DAY_NAMES[d].slice(0, 3)).join(', '))
// "Porchlight · Tuesdays 7–9pm" / "Call me · Sat 19 Dec, 2–5pm"
function blockWords(b) {
  const when = b.days ? `${b.days.length === 1 ? `${DAY_NAMES[b.days[0]]}s` : daysWords(b.days)} ${hhmmWords(b.start)}–${hhmmWords(b.end)}`
    : `${b.next ? dayWords(b.next.start) : b.date}, ${hhmmWords(b.start)}–${hhmmWords(b.end)}`
  return `${KIND_WORDS[b.kind]}${b.kind === 'porchlight' && b.state === 'ask' ? ' (ask first)' : ''} · ${when}`
}
// the Later tile: "Sat 2–5pm" for the next block that has not started
function nextBlockWords() {
  const o = sched().upcoming.find(u => !u.live)
  return o ? `${o.kind === 'callme' ? 'call me' : 'light'} ${dayWords(o.start)} ${span(o.start, o.end)}` : ''
}
const occWords = o => `${o.live ? 'on now' : dayWords(o.start)}, ${span(o.start, o.end)}`

// Home: the next few, under the controls. Hidden when nothing is scheduled.
function scheduleCard() {
  const up = sched().upcoming.slice(0, 3)
  if (!up.length) return null
  return h('div', { class: 'card schedule', 'data-pid': 'schedule-card' },
    h('div', { class: 'head-row' }, h('div', { class: 'small muted' }, 'Scheduled'), h('button', { class: 'link small', 'data-pid': 'schedule-all', onclick: () => show('schedule') }, 'All')),
    ...up.map(o => occRow(o)))
}
function occRow(o, { skip } = {}) {
  const b = o.blockId && sched().blocks.find(x => x.id === o.blockId)
  const who = o.by && !o.by.me ? ` · ${o.by.name}` : ''
  const from = o.origin === 'calendar' ? ` · from ${o.calendar || 'your calendar'}` : ''
  return h('div', { class: `row occ${o.live ? ' live' : ''}`, 'data-kind': o.kind, 'data-pid': 'occ' },
    h('span', { class: `kdot k-${o.kind}` }),
    h('div', { class: 'lbl' }, h('b', {}, `${KIND_WORDS[o.kind]}${o.state === 'ask' ? ' (ask first)' : ''}`), h('span', {}, `${occWords(o)}${who}${from}`), o.note && h('span', { class: 'note' }, `“${o.note}”`)),
    skip && b?.days ? h('button', { class: 'btn small ghost', 'data-pid': 'occ-skip', onclick: () => skipDate(b, o.date, true) }, 'Skip') : null,
    b ? h('button', { class: 'btn small ghost', 'data-pid': 'occ-edit', onclick: () => openBlockSheet(b) }, 'Edit') : null)
}
async function skipDate(b, date, skip) {
  try { await req(`/api/app/schedule/${b.id}/skip`, { method: 'POST', body: { date, skip } }); toast(skip ? `skipped ${new Date(`${date}T12:00`).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}` : 'back on'); await refresh(); if (current === 'schedule') renderSchedule() } catch (e) { fail(e) }
}

// A friend's upcoming block, in the feed: "Sam's light is on Sat 2–5pm". Feed-only; it never nudges.
function upcomingCard(it) {
  const f = it.friend, who = f.household && it.by ? `${it.by.name}` : f.name
  const what = it.kind === 'callMe' ? `${who} is up for a call` : `${f.name}${f.household ? '' : '\u2019s'} ${f.household ? 'porchlight is' : 'light is'} ${it.state === 'ask' ? 'on (ask first)' : 'on'}`
  const rep = it.repeat ? (it.repeat.length === 7 ? 'every day' : `every ${it.repeat.length === 1 ? DAY_NAMES[it.repeat[0]] : daysWords(it.repeat)}`) : null
  return h('div', { class: 'card feed-item upcoming', 'data-pid': 'upcoming-card', 'data-kind': it.kind },
    h('div', { class: 'meta small' }, h('span', { class: 'tag kind' }, it.kind === 'callMe' ? 'Call me' : 'Porchlight'), h('span', { class: 'tag' }, 'scheduled'), rep && h('span', { class: 'muted' }, rep)),
    h('div', { class: 'text' }, `${what} ${dayWords(it.startsAt)}, ${span(it.startsAt, it.endsAt)}.`),
    it.note && h('div', { class: 'note' }, `“${it.note}”`),
    f.household && it.by ? h('div', { class: 'small muted' }, `${it.by.name} scheduled it`) : null)
}

// Make or change a block. b: a block from state.me.schedule.blocks, or null for a new one.
function openBlockSheet(b, { kind = 'porchlight' } = {}) {
  const v = b ? { ...b, days: b.days ? [...b.days] : null } : { kind, state: 'open', date: null, days: null, start: kind === 'callme' ? '19:00' : '14:00', end: kind === 'callme' ? '20:00' : '17:00', note: '' }
  let weekly = !!v.days
  if (!v.days) v.days = [new Date().getDay()]
  if (!v.date) { const d = new Date(); if (d.getHours() >= 17) d.setDate(d.getDate() + 1); v.date = localYmd(d) }
  const hh = state.me.household
  const body = h('div', { class: 'block-form' })
  const draw = () => {
    const kindSeg = h('div', { class: 'seg', 'data-pid': 'block-kind' }, ['porchlight', 'callme'].map(k => h('button', { 'aria-pressed': String(v.kind === k), disabled: b && v.kind !== k ? true : null, onclick: () => { if (b) return; v.kind = k; draw() } }, KIND_WORDS[k])))
    const stateSeg = v.kind === 'porchlight' && h('div', { class: 'seg', 'data-pid': 'block-state' }, [['open', 'Light on'], ['ask', 'Ask me first']].map(([k, l]) => h('button', { 'aria-pressed': String(v.state === k), onclick: () => { v.state = k; draw() } }, l)))
    const repSeg = h('div', { class: 'seg', 'data-pid': 'block-repeat' }, [[false, 'Once'], [true, 'Every week']].map(([k, l]) => h('button', { 'aria-pressed': String(weekly === k), onclick: () => { weekly = k; draw() } }, l)))
    const date = h('input', { type: 'date', value: v.date, min: localYmd(), 'aria-label': 'date', onchange: e => { v.date = e.target.value } })
    const days = h('div', { class: 'days', 'data-pid': 'block-days' }, DAYS.map((d, di) => h('button', { 'aria-pressed': String(v.days.includes(di)), 'aria-label': DAY_NAMES[di], onclick: () => { v.days = v.days.includes(di) ? v.days.filter(x => x !== di) : [...v.days, di].sort(); draw() } }, d)))
    const time = (k, label) => h('input', { type: 'time', value: v[k], step: 900, 'aria-label': label, onchange: e => { v[k] = e.target.value } })
    const note = h('input', { type: 'text', value: v.note || '', maxlength: 140, placeholder: v.kind === 'callme' ? 'e.g. “on the drive home”' : 'e.g. “soup on the stove”', 'aria-label': 'note for friends', oninput: e => { v.note = e.target.value } })
    const skips = b?.days ? skipList(b) : null
    body.replaceChildren(...[
      h('div', { class: 'lbl' }, 'What'), kindSeg, stateSeg,
      h('div', { class: 'lbl' }, 'When'), repSeg, weekly ? days : date,
      h('div', { class: 'inline times' }, time('start', 'from'), h('span', { class: 'muted' }, 'to'), time('end', 'until')),
      h('div', { class: 'lbl' }, 'Note'), note,
      skips,
      h('p', { class: 'small muted', style: 'margin:8px 0 0' }, `On your clock (${session?.me?.tz || 'this device'}). When it starts, friends see it as if you turned it on then${v.kind === 'porchlight' && hh ? ', with your name' : ''}.${sched().share ? ' Friends who see your light also see it coming up.' : ''}`),
      b && !b.by.me ? h('p', { class: 'small muted', style: 'margin:4px 0 0' }, `${b.by.name} scheduled this. You share the light, so you can change it too.`) : null].filter(Boolean))
  }
  draw()
  const save = async () => {
    const payload = { kind: v.kind, start: v.start, end: v.end, note: v.note || '', ...(v.kind === 'porchlight' ? { state: v.state } : {}), ...(weekly ? { days: v.days } : { date: v.date }) }
    try {
      await req(b ? `/api/app/schedule/${b.id}` : '/api/app/schedule', { method: b ? 'PATCH' : 'POST', body: b ? (({ kind, ...rest }) => rest)(payload) : payload })
      closeSheet(); toast(b ? 'saved' : 'scheduled'); await refresh(); if (current === 'schedule') renderSchedule()
    } catch (e) { fail(e) }
  }
  const del = async () => {
    try { await req(`/api/app/schedule/${b.id}`, { method: 'DELETE' }); closeSheet(); toast('deleted'); await refresh(); if (current === 'schedule') renderSchedule() } catch (e) { fail(e) }
  }
  openSheet(h('h3', {}, b ? 'Change the block' : v.kind === 'callme' ? 'Schedule call me' : hh ? 'Schedule the porchlight for your home' : 'Schedule your porchlight'), body,
    h('div', { class: 'foot', style: 'gap:8px' }, b && h('button', { class: 'btn ghost small', 'data-pid': 'block-delete', onclick: del }, 'Delete'), h('button', { class: 'btn ghost small', onclick: closeSheet }, 'Cancel'), h('button', { class: 'btn small', 'data-pid': 'block-save', onclick: save }, b ? 'Save' : 'Schedule')))
}
// A weekly block's next dates, each with Skip (or Skipped · undo)
function skipList(b) {
  const dates = []
  for (let i = 0; i < 28 && dates.length < 4; i++) { const d = new Date(Date.now() + i * 864e5); if (b.days.includes(d.getDay())) dates.push(localYmd(d)) }
  return h('div', { class: 'skips', 'data-pid': 'block-skips' }, h('div', { class: 'lbl' }, 'Next dates'),
    ...dates.map(d => {
      const off = b.skips?.includes(d), label = new Date(`${d}T12:00`).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })
      return h('div', { class: `row${off ? ' off' : ''}` }, h('div', { class: 'lbl' }, h('b', {}, label), h('span', {}, off ? 'skipped' : b.changes?.[d] ? `${hhmmWords(b.changes[d].start || b.start)}–${hhmmWords(b.changes[d].end || b.end)} this time` : `${hhmmWords(b.start)}–${hhmmWords(b.end)}`)),
        h('button', { class: 'btn small ghost', onclick: async () => { await skipDate(b, d, !off); const nb = sched().blocks.find(x => x.id === b.id); if (nb) openBlockSheet(nb) } }, off ? 'Undo' : 'Skip'))
    }))
}

// The Schedule screen: what is coming up, my blocks, and the settings (friends see it; calendar keywords).
function renderSchedule() {
  const root = $('#s-schedule'); root.replaceChildren()
  if (!state) return
  const s = sched()
  root.append(head('Schedule', ['Home', 'home'], h('button', { class: 'btn small', 'data-pid': 'schedule-new', onclick: () => openBlockSheet(null) }, '+ Block')))
  const up = h('div', { class: 'card', 'data-pid': 'schedule-upcoming' })
  if (s.upcoming.length) up.append(...s.upcoming.map(o => occRow(o, { skip: true })))
  else up.append(h('div', { class: 'empty small muted' }, 'Nothing scheduled. Add a block: the porchlight on Saturday 2–5pm, or call me on Tuesdays 7–9pm.'))
  root.append(h('h2', {}, 'Coming up'), up)
  const list = h('div', { class: 'card', 'data-pid': 'schedule-blocks' })
  if (s.blocks.length) for (const b of s.blocks) list.append(h('div', { class: 'row', 'data-kind': b.kind },
    h('span', { class: `kdot k-${b.kind}` }),
    h('div', { class: 'lbl' }, h('b', {}, blockWords(b)), h('span', {}, [b.days ? (b.next ? `next ${dayWords(b.next.start)}` : 'no dates left') : null, b.skips?.length ? `${b.skips.length} skipped` : null, !b.by.me ? `${b.by.name} scheduled it` : null, b.origin === 'agent' ? 'made in chat' : null].filter(Boolean).join(' · ')), b.note && h('span', { class: 'note' }, `“${b.note}”`)),
    h('button', { class: 'btn small ghost', onclick: () => openBlockSheet(b) }, 'Edit')))
  else list.append(h('div', { class: 'empty small muted' }, 'No blocks yet.'))
  root.append(h('h2', {}, 'Blocks'), list)

  const saveSettings = async patch => { try { const r = await req('/api/app/schedule/settings', { method: 'PUT', body: patch }); state.me.schedule = { ...s, ...r }; toast('saved'); await refresh(); renderSchedule() } catch (e) { fail(e) } }
  const toggle = (on, label, fn) => h('button', { class: 'toggle', role: 'switch', 'aria-checked': String(!!on), 'aria-label': label, onclick: fn })
  const words = k => {
    const inp = h('input', { type: 'text', value: (s.calendar[k] || []).join(', '), 'aria-label': `calendar words for ${KIND_WORDS[k]}` })
    inp.onchange = () => saveSettings({ calendar: { [k]: inp.value } })
    return inp
  }
  const row = (title, sub, right) => h('div', { class: 'row', style: 'flex-wrap:wrap' }, h('div', { class: 'lbl' }, h('b', {}, title), sub && h('span', {}, sub)), right)
  root.append(h('h2', {}, 'Settings'), h('div', { class: 'card', 'data-pid': 'schedule-settings' },
    row('Friends see what is coming up', 'friends who see your light see "light on Saturday 2–5" in their feed. It never nudges them.', toggle(s.share, 'friends see upcoming blocks', () => saveSettings({ share: !s.share }))),
    row('Blocks from your calendar', 'an event whose title starts with one of these words is a block; the rest of the title is its note', toggle(s.calendar.on, 'blocks from your calendar', () => saveSettings({ calendar: { on: !s.calendar.on } }))),
    s.calendar.on && h('div', { class: 'cal-words' },
      h('div', { class: 'lbl' }, 'Porchlight words'), words('porchlight'),
      h('div', { class: 'lbl' }, 'Call me words'), words('callme'),
      h('p', { class: 'small muted', style: 'margin:6px 0 0' }, 'E.g. an event “Porchlight: soup on” from 6 to 9pm. Separate words with commas. All-day events do not count.'))))
}

// "What I think is going on for you": the AI summary (state.me.summary, core/summary.js, cached on the node), with a
// "wrong" button that rates it; the facts it came from fold out underneath, each with its own "wrong" (or the fix,
// when a source is missing). Corrections land on the Review screen and in the next summary.
const corrected = new Map()   // key → the believed value the person disputed; the "corrected" tag stays while the belief still says that
const FACT_LABEL = { where: 'where', moving: 'moving', porchlight: 'porchlight', calendar: 'calendar', summary: 'summary' }
let factsOpen = false
function summaryCard() {
  const s = state.me.summary, b = state.me.belief
  if (!s?.text && !b?.facts?.length) return null
  const card = h('div', { class: 'card belief summary', 'data-pid': 'summary-card' }, h('h3', {}, 'What I think is going on for you'))
  if (s?.text) {
    if (corrected.has('summary') && corrected.get('summary') !== s.text) corrected.delete('summary')
    const right = !s.ai || !s.traceId ? null : corrected.has('summary') ? h('span', { class: 'tag' }, 'corrected')
      : h('button', { class: 'wrong', 'data-pid': 'summary-wrong', 'aria-label': 'the summary is wrong', onclick: () => openWrongSheet({ key: 'summary', value: s.text, basis: 'a summary of what it knows' }, { url: '/api/app/summary/wrong', body: a => ({ traceId: s.traceId, actually: a }) }) }, 'wrong')
    card.append(h('div', { class: 'gist-row' }, h('p', { class: 'gist', 'data-pid': 'summary-text' }, s.text), right))
  }
  if (b?.facts?.length) {
    const facts = h('div', { class: 'facts', hidden: !factsOpen })
    const toggle = h('button', { class: 'link small', 'data-pid': 'facts-toggle', 'aria-expanded': String(factsOpen), onclick: () => { factsOpen = !factsOpen; facts.hidden = !factsOpen; toggle.setAttribute('aria-expanded', String(factsOpen)); toggle.textContent = factsOpen ? 'hide what it\'s based on' : 'what it\'s based on' } }, factsOpen ? 'hide what it\'s based on' : 'what it\'s based on')
    for (const f of b.facts) facts.append(factRow(f))
    card.append(toggle, facts)
  }
  return card
}
function factRow(f) {
  const fix = f => {
    if (f.key === 'calendar' && f.value === 'no calendar connected') return ['connect', () => show('sources')]
    if (f.key === 'where' && f.value === 'no home set') return ['set home', () => { const c = $('#s-home .home-card'); c ? c.scrollIntoView({ block: 'center', behavior: 'smooth' }) : show('settings') }]
    if (f.key === 'where' && f.basis === 'no location from your phone yet') return ['allow location', () => show('settings')]
    return null
  }
  if (corrected.has(f.key) && corrected.get(f.key) !== f.value) corrected.delete(f.key)   // the belief moved on
  const fx = fix(f)
  const right = fx ? h('button', { class: 'link small', onclick: fx[1] }, fx[0])
    : corrected.has(f.key) ? h('span', { class: 'tag' }, 'corrected')
      : h('button', { class: 'wrong', 'aria-label': `${FACT_LABEL[f.key] || f.key}: that's wrong`, onclick: () => openWrongSheet(f) }, 'wrong')
  return h('div', { class: 'fact', 'data-key': f.key }, h('span', { class: 'k' }, FACT_LABEL[f.key] || f.key),
    h('div', { class: 'v' }, h('b', {}, f.value), h('span', { class: 'basis' }, f.basis)), right)
}
// post: where the correction goes; default the belief facts' /api/app/corrections
function openWrongSheet(f, post = { url: '/api/app/corrections', body: a => ({ key: f.key, believed: f.value, actually: a }) }) {
  const ta = h('textarea', { rows: 2, maxlength: 500, placeholder: 'optional: what is actually going on' })
  const btn = h('button', { class: 'btn block', onclick: async () => {
    btn.disabled = true
    try {
      const actually = ta.value.trim()
      await req(post.url, { method: 'POST', body: post.body(actually || undefined) })
      corrected.set(f.key, f.value); closeSheet(); toast('noted'); renderHome()
    } catch (e) { fail(e); btn.disabled = false }
  } }, 'Send')
  const what = f.key === 'summary' ? h('p', { class: 'small muted', style: 'margin:0' }, 'It thinks: ', h('i', {}, `“${f.value}”`))
    : h('p', { class: 'small muted', style: 'margin:0' }, `It thinks ${FACT_LABEL[f.key] || f.key} is `, h('b', {}, f.value), ` (${f.basis}).`)
  openSheet(h('h3', {}, 'What\'s actually going on?'), what,
    h('div', { class: 'lbl' }, 'Actually'), ta, h('p', { class: 'small muted', style: 'margin:8px 0 12px' }, 'Corrections land under Review, so you can see what it keeps getting wrong. The next summary reads them.'), btn,
    h('div', { class: 'foot' }, h('button', { class: 'btn ghost small', onclick: closeSheet }, 'Cancel')))
  setTimeout(() => ta.focus(), 50)
}

// ---- feed cards ----
const EFFORT_TAG = { 'very-cheap': 'easy', cheap: 'a little effort', some: 'a plan' }
// "Eileen joined opportune: link your accounts?" (role owner) / "Malcolm knows you: link?" (role person). Both must say yes.
function linkCard(it) {
  const name = it.with.name
  const title = it.role === 'owner' ? `${name} joined opportune` : `${name} knows you`
  const body = it.role === 'owner'
    ? `You had ${name} in your sources, and now they are here. Link your accounts? Then you can see each other's porchlight and ask each other things, as your settings allow.`
    : `${name} had you in their contacts or sources before you joined. Link your accounts? Nothing is shared until you both say yes.`
  const card = h('div', { class: 'card feed-item link-ask', 'data-pid': 'link-card', 'data-id': it.with.id }, h('h3', {}, title), h('p', { class: 'small' }, body))
  const answer = async yes => {
    for (const b of card.querySelectorAll('button')) b.disabled = true
    try {
      const r = await req(`/api/app/links/${it.with.id}`, { method: 'POST', body: { yes } })
      toast(r.linked ? `linked with ${name}` : r.waiting ? `asked ${name}` : 'ok')
      await refresh()
    } catch (e) { fail(e); for (const b of card.querySelectorAll('button')) b.disabled = false }
  }
  if (it.mine === 'yes') card.append(h('p', { class: 'small muted', style: 'margin:0' }, `You said yes. Waiting for ${name}.`))
  else card.append(h('div', { class: 'acts' }, h('button', { class: 'btn small volt', 'data-pid': 'link-yes', onclick: () => answer(true) }, it.theirs === 'yes' ? `Yes, link with ${name}` : 'Link'), h('button', { class: 'btn small ghost', onclick: () => answer(false) }, 'No')))
  return card
}
// one opportunity: what, when, who (friends off opportune get an Invite), and the nudge's buttons if it is still open
function oppCard(it) {
  const soon = it.startsAt && new Date(it.startsAt) > Date.now() ? `starts ${clock(it.startsAt)}` : it.live ? 'now' : null
  const card = h('div', { class: 'card feed-item opp', 'data-pid': 'opp-card', 'data-kind': it.kind, 'data-effort': it.effort, 'data-id': it.opportunityId },
    h('div', { class: 'meta small' }, h('span', { class: 'tag kind' }, it.label), EFFORT_TAG[it.effort] && h('span', { class: 'tag effort' }, EFFORT_TAG[it.effort]), soon && h('span', { class: 'muted' }, soon)),
    h('div', { class: 'text' }, it.text))
  const ppl = (it.people || []).filter(p => p.shadow)
  if (ppl.length) card.append(h('div', { class: 'people' }, ...ppl.map(p => h('span', { class: 'who' }, h('b', {}, p.name), h('span', { class: 'tag off' }, 'not on opportune'),
    h('button', { class: 'link small', 'data-pid': 'invite-shadow', onclick: () => inviteShadow(p) }, 'Invite')))))
  if (it.url) card.append(h('a', { class: 'link small', href: it.url, target: '_blank', rel: 'noopener' }, 'open the event'))
  const n = it.nudge
  if (n && !n.response && n.actions?.length) {
    card.append(h('div', { class: 'acts' }, n.actions.filter(a => a.key !== 'bad').map((a, i) => h('button', { class: `btn small${i === 0 ? '' : ' ghost'}`, onclick: async () => {
      for (const b of card.querySelectorAll('button')) b.disabled = true
      try { await ingest({ nudgeResponse: { nudgeId: n.id, key: a.key } }); toast('sent'); await refresh() } catch (e) { fail(e); for (const b of card.querySelectorAll('button')) b.disabled = false }
    } }, a.label || a.key))))
  } else if (n?.response === 'yes') card.append(h('div', { class: 'small muted' }, 'you said yes'))
  return card
}
// "Did you meet?" on a nudge I said yes to; the count shows above the feed
function metCard(it) {
  const card = h('div', { class: 'card feed-item met', 'data-pid': 'met-card' }, h('h3', {}, 'Did you meet?'), h('div', { class: 'text small muted' }, it.text))
  const say = async met => {
    for (const b of card.querySelectorAll('button')) b.disabled = true
    try { const r = await req(`/api/app/nudges/${it.nudgeId}/met`, { method: 'POST', body: { met } }); toast(met ? (r.count === 1 ? 'your first one' : `that's ${r.count}`) : 'noted'); await refresh() } catch (e) { fail(e); for (const b of card.querySelectorAll('button')) b.disabled = false }
  }
  card.append(h('div', { class: 'acts' }, h('button', { class: 'btn small', 'data-pid': 'met-yes', onclick: () => say(true) }, 'Yes, we met'), h('button', { class: 'btn small ghost', onclick: () => say(false) }, 'No')))
  return card
}
// friends from my sources who are not on opportune: an invite made from their row merges them when they join
const VIA_WORDS = { googleContacts: 'from your Google contacts', partiful: 'from Partiful', mapsSharing: 'shares Maps location with you', mapperWrapper: 'shares Maps location with you', gmailRsvp: 'from your mail', googleGmail: 'from your mail' }
function shadowsBox() {
  const list = state.shadows || []
  if (!list.length) return null
  return h('div', { class: 'card shadows', 'data-pid': 'shadows' }, h('h3', {}, 'Not on opportune yet'),
    ...list.map(p => h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', {}, p.name), h('span', {}, VIA_WORDS[p.via] || 'from your sources')),
      h('button', { class: 'btn small ghost', 'data-pid': 'invite-shadow', onclick: () => inviteShadow(p) }, 'Invite'))))
}
async function inviteShadow(p) {
  try {
    const inv = await req('/api/app/invites', { method: 'POST', body: { name: p.name, shadow: p.id } })
    openSheet(h('h3', {}, `Invite ${p.name}`), h('p', { class: 'small muted', style: 'margin:0' }, `A one-time link for ${p.name}. It lasts two weeks. When they join with it, what your sources know about them becomes theirs, and you are connected.`),
      shareRow(inv.url, p.name), h('div', { class: 'foot' }, h('button', { class: 'btn ghost small', onclick: closeSheet }, 'Done')))
  } catch (e) { fail(e) }
}

function friendCard(f, near = null) {
  const pl = f.porchlight
  const stateLine = (pl.state === 'open'
    ? `Porchlight on${pl.strength && pl.strength !== 'steady' ? ` · ${STRENGTH_WORDS[pl.strength]}` : ''}${pl.remainingMin != null ? ` · ${fmtMin(pl.remainingMin)} left` : ''}`
    : pl.state === 'ask' ? 'Ask first' : 'Porchlight off')
    + (pl.by && f.household ? ` · ${pl.by.name}${pl.since ? `, ${clock(pl.since)}` : ''}` : pl.since && pl.state === 'open' ? ` · since ${clock(pl.since)}` : '')
  const whereWords = { home: 'home', out: 'out', unknown: f.hasHome ? 'not sure if home' : 'no home set' }
  const where = [f.distanceBand, whereWords[f.home]].filter(Boolean).join(' · ')
  const call = f.callme || { on: false }
  // a household row lists its members who share with me, each with their own call me; a single friend is a list of one
  const callers = (f.members || [{ id: f.id, name: f.name, callme: call }]).filter(m => m.callme?.on)
  const card = h('div', { class: 'card friend', 'data-state': pl.state, 'data-call': call.on ? 'on' : 'off', 'data-id': f.id },
    lanternEl(pl.state, { strength: pl.strength, size: 52 }),
    h('div', {}, h('div', { class: 'name' }, h('span', { style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, f.name), f.circles?.length ? h('span', { class: 'tag', title: 'your circles for them (private)' }, f.circles.join(' · ')) : null),
      ...callers.map(m => h('div', { class: 'callme-line' }, `${f.household ? `${m.name}: c` : 'C'}all me on${m.callme.remainingMin != null ? ` · ${fmtMin(m.callme.remainingMin)} left` : ''}`, m.callme.note && h('span', { class: 'note' }, ` “${m.callme.note}”`))),
      h('div', { class: 'state' }, stateLine), pl.next && h('div', { class: 'small muted' }, nextWords(pl.next)),
      where && h('div', { class: 'where' }, where), near && h('div', { class: 'near small', 'data-pid': 'near' }, near.text), pl.note && h('div', { class: 'note' }, `“${pl.note}”`), f.story && storyEl(f.story)))
  const act = h('div', { class: 'act' })
  for (const m of callers) act.append(m.callme.phone
    ? h('a', { class: 'btn small volt', href: `tel:${m.callme.phone.replace(/[^\d+]/g, '')}`, 'data-pid': 'call-friend' }, `Call ${m.name}`)
    : h('span', { class: 'small muted', style: 'flex-basis:100%' }, `${m.name} hasn't shared a phone number. Reach them on your usual app.`))
  if (pl.state === 'open') {
    const btn = h('button', { class: 'btn small', onclick: async () => {
      btn.disabled = true; btn.textContent = 'asking…'
      try {
        const a = await req(`/api/app/friends/${f.id}/dropin`, { method: 'POST', body: { text: 'heading over now' } })
        act.querySelector('.answer')?.remove()
        act.append(h('div', { class: `answer ${a.answer}` }, h('b', {}, answerWords(a, f)), a.reason ? ` — ${a.reason}` : ''))
      } catch (e) { fail(e) } finally { btn.disabled = false; btn.textContent = 'Heading over' }
    } }, 'Heading over')
    act.append(btn, h('span', { class: 'small muted' }, 'asks their agent first'))
  }
  if (act.children.length) card.append(act)
  return card
}
// A friend's story (what they're generally up for and when), clamped to two lines with a "more" toggle when longer.
function storyEl(text) {
  const el = h('div', { class: 'story' }, text)
  if (text.length <= 110 && !text.includes('\n')) return el
  const more = h('button', { class: 'link small more', onclick: () => { const open = el.classList.toggle('open'); more.textContent = open ? 'less' : 'more' } }, 'more')
  return h('div', {}, el, more)
}
const answerWords = (a, f) => ({ yes: 'Come on by', likely: 'Probably fine, they\'re being asked', unlikely: 'Not a great moment', no: 'Not now', unsupported: 'Their agent can\'t say' }[a.answer] || a.answer)

// "Call me": a second signal beside the porchlight. It says "I'm up for a phone call right now", from anywhere.
// POSTs { callme: { on, minutes?, note?, phone? } } to the ingest URL. Friends see it at the top of their home screen,
// with a Call button (tel:) while it is on. The phone number only goes to friends while it is on.
const PHONE_SVG = '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path fill="currentColor" d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1A17 17 0 0 1 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.3 0 .7-.2 1z"/></svg>'
function openCallSheet({ startIn: startAt = 0 } = {}) {
  const c = state.me.callme || { on: false }
  const note = h('input', { type: 'text', placeholder: 'e.g. “walking the dog”', maxlength: 140, 'aria-label': 'note for friends' })
  note.value = c.on && c.note ? c.note : ''
  const phone = state.me.hasPhone ? null : h('input', { type: 'tel', placeholder: '+1 555 123 4567', autocomplete: 'tel', 'aria-label': 'your phone number' })
  const [starts, startIn] = startChips(startAt)
  const go = minutes => setCall({ on: true, minutes, startIn: startIn() || undefined, note: note.value.trim() || undefined, phone: phone?.value.trim() || undefined })
  const chip = (label, min) => h('button', { class: 'chip', onclick: () => go(min) }, label)
  openSheet(h('h3', {}, 'Call me'), h('p', { class: 'small muted', style: 'margin:0' }, 'Friends see that you are up for a call, with a button that calls your phone. It turns off by itself.'),
    h('div', { class: 'lbl' }, 'Starts'), starts,
    h('div', { class: 'lbl' }, 'On for'),
    h('div', { class: 'chips' }, chip('20 min', 20), chip('1h', 60), chip('2h', 120)),
    h('div', { class: 'lbl' }, 'Note'), note,
    phone && h('div', { class: 'lbl' }, 'Your phone number'), phone,
    phone && h('p', { class: 'small muted', style: 'margin:4px 0 0' }, 'Friends get it only while "call me" is on. Leave it blank and they see that you are free, but must reach you some other way.'),
    h('div', { class: 'foot', style: 'gap:8px' }, (c.on || c.next) && h('button', { class: 'btn ghost small', onclick: () => setCall({ on: false }) }, c.on ? 'Turn off' : 'Cancel the start'), h('button', { class: 'btn ghost small', onclick: closeSheet }, 'Cancel')))
}
async function setCall(body) {
  try {
    await ingest({ callme: body })
    closeSheet(); toast(body.on ? (body.startIn ? `call me at ${clock(new Date(Date.now() + body.startIn * 60e3).toISOString())}` : 'call me on') : 'call me off')
    await refresh()
  } catch (e) { fail(e) }
}

// Set / change my porchlight. POSTs { status } to the ingest URL; the server picks the window.
function openPorchSheet({ startIn: startAt = 0 } = {}) {
  const pl = state.me.porchlight, dn = state.me.defaultNote || ''
  // a note typed here is for this status only; blank keeps the standing note (shown as the placeholder)
  const note = h('input', { type: 'text', placeholder: dn || 'e.g. “come by the back”', maxlength: 140, 'aria-label': 'note for this time' })
  note.value = pl.source === 'status' && pl.note && pl.note !== dn ? pl.note : ''
  const [starts, startIn] = startChips(startAt)
  const chip = (label, cls, status, on) => h('button', { class: `chip ${cls}${on ? ' on' : ''}`, onclick: () => setPorch({ ...status(), startIn: startIn() }, note.value.trim()) }, label)
  const tonight = () => {
    const d = new Date(); const until = new Date(d); until.setHours(23, 30, 0, 0)
    if (until - d < 45 * 60e3) until.setDate(until.getDate() + 1), until.setHours(2, 0, 0, 0)
    return { porchlight: 'open', until: until.toISOString(), hours: Math.max(1, (until - d) / 3600e3) }
  }
  const hh = state.me.household
  openSheet(h('h3', {}, hh ? `Porchlight for you & ${hh.members.map(m => m.name).join(' & ')}` : 'Your porchlight'), h('p', { class: 'small muted', style: 'margin:0' }, `Open means friends nearby can just come by. Ask means you get a yes-or-veto nudge first.${hh ? ' Either of you can change it; friends see who did.' : ''}`),
    pl.next && h('p', { class: 'small', style: 'margin:0' }, `Set to start: ${nextWords(pl.next, state.me.id)}. A new choice replaces it.`),
    h('div', { class: 'lbl' }, 'Starts'), starts,
    h('div', { class: 'lbl' }, 'Open for'),
    h('div', { class: 'chips' }, chip('1h', '', () => ({ porchlight: 'open', hours: 1 })), chip('2h', '', () => ({ porchlight: 'open', hours: 2 })), chip('4h', '', () => ({ porchlight: 'open', hours: 4 })), chip('tonight', '', tonight)),
    h('div', { class: 'lbl' }, 'Or'),
    h('div', { class: 'chips' }, chip('Ask me', 'volt', () => ({ porchlight: 'ask' }), pl.state === 'ask'), chip('Closed', 'dark', () => ({ porchlight: 'closed' }), pl.state === 'closed' && !pl.until), chip('Closed for the night', 'dark', () => ({ porchlight: 'closed', until: 'morning' }), pl.state === 'closed' && !!pl.until)),
    h('p', { class: 'small muted', style: 'margin:0' }, 'Ask me and Closed hold until you change them. For the night ends when your quiet hours do.'),
    h('div', { class: 'lbl' }, 'Note for this time'), note,
    h('div', { class: 'standing small muted' }, dn ? ['Standing note: ', h('i', {}, `“${dn}”`), ' · '] : 'No standing note yet · ', h('button', { class: 'link', onclick: openDefaultNoteSheet }, dn ? 'change' : 'set one')),
    h('div', { class: 'foot' }, h('button', { class: 'btn ghost small', onclick: closeSheet }, 'Cancel')))
}
// The standing drop-in note: shown with the porchlight whenever a status has no note of its own (never under a closed one).
function openDefaultNoteSheet() {
  const dn = state.me.defaultNote || ''
  const inp = h('input', { type: 'text', placeholder: '“come round the back, door\'s open”', maxlength: 500, 'aria-label': 'standing note' })
  inp.value = dn
  const save = async v => {
    try { await ingest({ defaultNote: v }); toast(v ? 'standing note saved' : 'standing note cleared'); await refresh(); openPorchSheet() } catch (e) { fail(e) }
  }
  openSheet(h('h3', {}, 'Standing note'), h('p', { class: 'small muted', style: 'margin:0' }, 'Friends see this with your porchlight unless you give a status its own note. It stays after one-time notes expire.'),
    h('div', { class: 'lbl' }, 'Note'), inp,
    h('div', { class: 'foot', style: 'gap:8px' }, dn && h('button', { class: 'btn ghost small', onclick: () => save('') }, 'Clear'), h('button', { class: 'btn ghost small', onclick: openPorchSheet }, 'Back'), h('button', { class: 'btn small', onclick: () => save(inp.value.trim()) }, 'Save')))
  setTimeout(() => inp.focus(), 50)
}
async function setPorch(status, note) {
  try {
    const payload = { porchlight: status.porchlight }
    if (note) payload.note = note   // only when typed: blank keeps the standing note
    if (status.until) payload.until = status.until; else if (status.hours) payload.hours = status.hours
    if (status.startIn) payload.startIn = status.startIn   // "starting in N minutes": the length counts from the start
    await ingest({ status: payload })
    closeSheet(); toast(status.startIn ? `set for ${clock(new Date(Date.now() + status.startIn * 60e3).toISOString())}` : status.porchlight === 'open' ? 'porchlight on' : status.porchlight === 'ask' ? 'they\'ll ask first' : status.until === 'morning' ? 'porchlight off for the night' : 'porchlight off')
    await refresh()
  } catch (e) { fail(e) }
}
// "Set home to 123 Main St": find the phone first, name the place, then one tap confirms. If location isn't
// allowed yet the button asks for it first. Friends never see the address; it's only to confirm the fix is right.
function homeCard() {
  const btn = h('button', { class: 'btn volt' }, 'Finding where you are…')
  const sub = h('p', { class: 'muted' }, 'Your porchlight shines from home. Friends only ever see "home" or "out", never where that is.')
  let fix = null
  const arm = () => { btn.disabled = false; btn.onclick = async () => { btn.disabled = true; try { await ingest({ home: { lat: fix.lat, lng: fix.lng } }); toast('home set'); await refresh() } catch (e) { fail(e); btn.disabled = false } } }
  const locate = async () => {
    btn.disabled = true; btn.textContent = 'Finding where you are…'
    try {
      fix = await currentLocation()
      btn.textContent = 'Set home here'; arm()
      const addr = await reverseGeocode(fix).catch(() => null)
      if (addr) btn.textContent = `Set home to ${addr}`
    } catch (e) {
      btn.textContent = 'Use my location'; btn.disabled = false; btn.onclick = () => { locate() }
      if (e?.code !== 1) fail(e)   // 1 = permission denied; the button already says what to do
    }
  }
  if (perms?.location) locate()
  else { btn.textContent = 'Use my location'; btn.disabled = false; btn.onclick = () => { locate() } }
  return h('div', { class: 'card home-card' }, h('h3', {}, 'Where\'s home?'), sub, btn)
}
async function reverseGeocode({ lat, lng }) {
  const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&lat=${lat}&lon=${lng}`, { headers: { accept: 'application/json' } })
  if (!r.ok) throw new Error('no address')
  const a = (await r.json()).address || {}
  const street = [a.house_number, a.road || a.pedestrian || a.footway].filter(Boolean).join(' ')
  const town = a.city || a.town || a.village || a.suburb || a.neighbourhood
  return [street, town].filter(Boolean).join(', ') || null
}

// ======================================================================
// Nudges
// ======================================================================
const allNudges = () => { const seen = new Set(); return [...extraNudges, ...(state?.nudges || [])].filter(n => n?.id && !seen.has(n.id) && seen.add(n.id)) }
function renderNudges() {
  const root = $('#s-nudges'); root.replaceChildren()
  root.append(h('div', { class: 'screen-head' }, h('h2', {}, 'Nudges'), h('button', { class: 'link small', onclick: () => show('review') }, 'what it kept quiet about →')))
  const list = allNudges()
  if (!list.length) root.append(h('div', { class: 'card empty' }, 'Nothing yet. When something is worth a buzz, it lands here and on your phone.'))
  for (const n of list) root.append(nudgeCard(n))
  const open = list.filter(n => !n.response && !expired(n) && Date.now() - new Date(n.created_at) < 24 * 3600e3).length
  const badge = $('#nudgeBadge'); badge.hidden = !open; badge.textContent = open
}
const expired = n => n.expires_at && new Date(n.expires_at) < Date.now()
function nudgeCard(n) {
  const done = !!n.response, gone = !done && expired(n)
  let actions = Array.isArray(n.actions) ? n.actions : []
  if (n.decision_id && !actions.some(a => a.key === 'bad')) actions = [...actions, { key: 'bad', label: 'Shouldn\'t have bugged me', quiet: true }]
  const card = h('div', { class: `card nudge${done || gone ? ' done' : ''}${n.fresh ? ' fresh' : ''}` },
    h('div', { class: 'text' }, n.text), h('div', { class: 'when' }, `${when(n.created_at)}${n.channel ? ` · ${n.channel}` : ''}${gone ? ' · expired' : ''}`))
  if (done) {
    const a = actions.find(x => x.key === n.response)
    card.append(h('div', { class: `you${n.response === 'bad' ? ' bad' : ''}` }, `you: ${a?.label || n.response}`))
    if (n.response === 'yes' && googleOn('googleCalendar')) {
      const slot = h('div', { 'data-pid': 'nudge-calendar' })
      // with the write permission, opportune adds the event; without, the sheet says that Google asks once, and can also open Google Calendar with the plan filled in
      const add = label => h('button', { class: 'link small', onclick: () => openCalendarSheet(n.text, r => { googleWrites.set(`cal:${n.id}`, r); paint() }, { direct: googleCanWrite('googleCalendar'), nudgeId: n.id }) }, label)
      const paint = () => {
        const w = googleWrites.get(`cal:${n.id}`)
        slot.replaceChildren(!w ? add('Add to Google Calendar')
          : w.opened ? h('div', { class: 'gdone', role: 'status', 'data-pid': 'nudge-calendar-opened' }, 'Google Calendar opened with the plan filled in. Save it there.', add('Open it again'))
          : googleDone('Added to your Google Calendar.', w.htmlLink, 'Open it in Google Calendar'))
      }
      paint(); card.append(slot)
    }
  } else if (!gone && actions.length) {
    card.append(h('div', { class: 'acts' }, actions.map((a, i) => h('button', { class: `btn small${i === 0 && !a.quiet ? '' : ' ghost'}`, onclick: async e => {
      for (const b of card.querySelectorAll('button')) b.disabled = true
      try {
        await ingest({ nudgeResponse: { nudgeId: n.id, key: a.key } })
        n.response = a.key; n.responded_at = new Date().toISOString(); n.fresh = false
        card.replaceWith(nudgeCard(n)); toast(a.key === 'bad' ? 'noted, adjusting' : 'sent'); renderNudges()
      } catch (err) { fail(err); for (const b of card.querySelectorAll('button')) b.disabled = false }
    } }, a.label || a.key))))
  }
  return card
}
// A push arrived while open: { nudgeId, text, actions: [{key,label}] } (actions already parsed; tolerate a string anyway).
onNudge(n => {
  if (!n?.nudgeId) return
  let actions = n.actions; if (typeof actions === 'string') { try { actions = JSON.parse(actions) } catch { actions = [] } }
  extraNudges.unshift({ id: n.nudgeId, text: n.text, actions: actions || [], created_at: new Date().toISOString(), fresh: true })
  if (state) renderNudges()
  if (current !== 'nudges') toast(n.text)
})

// ======================================================================
// Review: the judge's calls, including what it kept quiet about (reachable from Nudges)
// ======================================================================
let quietOnly = false
function renderReview() {
  const root = $('#s-review'); root.replaceChildren()
  root.append(head('The judge\'s calls', ['Nudges', 'nudges']), correctionsBox())
  const cb = h('input', { type: 'checkbox', id: 'quietOnly', onchange: e => { quietOnly = e.target.checked; renderReview() } })
  cb.checked = quietOnly
  root.append(h('label', { class: 'filter' }, cb, 'only the quiet ones (things it decided not to tell me)'))
  const list = manage.decisions.filter(d => !quietOnly || d.verdict === 'suppress')
  if (!list.length) return root.append(h('div', { class: 'card empty' }, manage.decisions.length ? 'Nothing quiet lately.' : 'No judgement calls yet. They show up here, including the ones it keeps to itself.'))
  for (const d of list) root.append(decisionCard(d))
}
// What you told it was wrong (the belief card's "wrong" buttons): GET /api/app/corrections, newest first. Hidden when empty.
function correctionsBox() {
  const box = h('div', { class: 'card corrections' })
  box.hidden = true
  req('/api/app/corrections').then(list => {
    if (!list.length) return
    box.append(h('h3', {}, 'You corrected'))
    for (const c of list) box.append(h('div', { class: 'c' }, h('span', { class: 'k' }, FACT_LABEL[c.key] || c.key), h('span', {}, h('b', {}, c.believed || '(blank)'), ' → ', c.actually ? h('b', {}, c.actually) : h('span', { class: 'muted' }, 'wrong, no detail')), h('span', { class: 'when' }, when(c.at))))
    box.hidden = false
  }).catch(() => {})
  return box
}
function decisionCard(d) {
  const card = h('div', { class: 'card decision' })
  const rate = async rating => {
    let note
    if (rating === 'bad' && d.verdict !== 'suppress') note = prompt('Why was this a bad call? (optional)') || undefined
    try { const r = await api(`/decisions/${d.id}/rate`, { method: 'POST', body: { rating, note } }); Object.assign(d, r.decision); card.replaceWith(decisionCard(d)); toast(rating === 'good' ? 'thanks' : 'noted, adjusting') } catch (e) { fail(e) }
  }
  const icon = d.verdict === 'suppress' ? '🤫' : d.verdict === 'ask' ? '🙋' : '🔔'
  const nudge = d.nudgeId && manage.nudges.find(n => n.id === d.nudgeId)
  // for a suppression, 👍 means "right to stay quiet" and 👎 means "should have told me"
  const goodLbl = d.verdict === 'suppress' ? '👍 right to stay quiet' : '👍 good call'
  const badLbl = d.verdict === 'suppress' ? '👎 should have told me' : '👎 shouldn\'t have'
  card.append(h('div', { class: 'icon', title: d.verdict }, icon), h('div', {},
    h('div', { class: 'summary' }, d.opportunity.summary || `(${d.verdict})`),
    nudge && h('div', { class: 'small', style: 'margin-top:4px' }, '→ ', nudge.text, nudge.response ? h('span', { class: 'muted' }, ` · you: ${nudge.response}`) : null),
    h('div', { class: 'reason' }, d.reasoning),
    h('div', { class: 'when' }, `${when(d.createdAt)} · ${d.opportunity.kind || ''}`),
    h('div', { class: 'rate' },
      h('button', { 'aria-pressed': String(d.rating === 'good'), onclick: () => rate('good') }, goodLbl),
      h('button', { 'aria-pressed': String(d.rating === 'bad'), onclick: () => rate('bad') }, badLbl),
      d.ratingNote && h('span', { class: 'note' }, d.ratingNote))))
  return card
}

// ======================================================================
// People: tiers, grants, notes, and inviting someone new
// ======================================================================
const GRANTS = [
  ['askAvailability', 'Ask if I\'m free', 'Their agent can ask mine whether I\'m free; it answers from my calendar.'],
  ['askDropin', 'Ask to drop by', 'They can ask if dropping in right now is welcome.'],
  ['autoYesDropin', 'Auto-yes drop-ins', 'My agent says yes to their drop-ins without checking with me (within my windows).'],
  ['askWhereabouts', 'Ask where I am', 'They can ask roughly where I am (neighbourhood, not a pin).'],
  ['seeLocationLive', 'See my live location', 'They see my current location on their map, no asking.'],
  ['seePlans', 'See my plans', 'They can see what\'s on my calendar, not just whether I\'m busy.'],
]
const TIERS = ['acquaintance', 'friend', 'trusted']
const TRAVEL = ['not out of my way', 'a few blocks', 'across town', 'a real trip']
const THEIRS = { askAvailability: 'I can ask if they\'re free', askDropin: 'I can ask to drop by', autoYesDropin: 'auto-yes to my drop-ins', askWhereabouts: 'I can ask where they are', seeLocationLive: 'they share live location', seePlans: 'I can see their plans' }

// Circles (core/circles.js): my private groups of friends, each with a nudge policy. Friends never see them.
const LEVEL_WORDS = { some: 'anything worth it', cheap: 'cheap things', 'very-cheap': 'very cheap things only', none: 'nothing (feed only)' }
const EFFORT_WORDS = { 'very-cheap': 'very cheap', cheap: 'cheap', some: 'some effort' }
const VERDICT_WORDS = { nudge: 'nudge me', 'feed-only': 'feed only', never: 'never' }
let circleFilter = null   // a circle id: People shows only its members
const circleName = id => manage.circles?.find(c => c.id === id)?.name
function recountCircles() {
  for (const c of manage.circles || []) c.members = manage.friends.filter(f => f.rel.circles?.includes(c.id)).length
}

function renderPeople() {
  const root = $('#s-people'); root.replaceChildren()
  const fs = manage.friends
  if (circleFilter && !circleName(circleFilter)) circleFilter = null
  const inFilter = f => !circleFilter || f.rel.circles?.includes(circleFilter)
  const on = fs.filter(f => !f.shadow && inFilter(f)), shadow = fs.filter(f => f.shadow && inFilter(f))
  root.append(h('div', { class: 'screen-head' }, h('h2', {}, `People${fs.length ? ` · ${fs.filter(f => !f.shadow).length}` : ''}`),
    h('span', { style: 'display:flex;gap:8px' }, qrPicker(), h('button', { class: 'btn small', onclick: openInviteSheet }, '+ Invite'))))
  if (fs.length) {
    recountCircles()
    const noCircle = fs.filter(f => !f.rel.circles?.length).length
    root.append(h('div', { class: 'chips small', role: 'group', 'aria-label': 'circles', 'data-pid': 'people-circles', style: 'margin:0 0 12px' },
      (manage.circles || []).map(c => h('button', { class: `chip${circleFilter === c.id ? ' on' : ''}`, 'aria-pressed': String(circleFilter === c.id), title: `show only ${c.name}`, onclick: () => { circleFilter = circleFilter === c.id ? null : c.id; renderPeople() } }, `${c.name} · ${c.members}`)),
      noCircle ? h('span', { class: 'chip', style: 'opacity:.7', title: 'in no circle: they show in your feed and never nudge you' }, `no circle · ${noCircle}`) : null,
      h('button', { class: 'chip', 'data-pid': 'edit-circles', onclick: openCircleEditor }, 'Edit circles…')),
      h('p', { class: 'small muted', style: 'margin:-4px 0 12px 4px' }, 'Circles are yours only. Each one says what is worth a nudge; a friend can be in several, and the most eager one wins.'))
  }
  if (!fs.length) root.append(h('div', { class: 'card empty' }, 'No one yet. An invite is a one-time link; when they accept, you two are connected.', h('div', { style: 'margin-top:12px' }, h('button', { class: 'btn', onclick: openInviteSheet }, 'Invite a friend'))))
  for (const f of on) root.append(personCard(f))
  if (shadow.length) {
    root.append(h('h2', {}, 'Not on opportune yet'), h('p', { class: 'small muted', style: 'margin:-4px 0 10px' }, 'People from your sources (your Google contacts, Google Maps location sharing, guest lists) who are not on opportune. An invite brings them in.'))
    for (const f of shadow) root.append(personCard(f))
  }
}

function personCard(f, openState = []) {
  const card = h('div', { class: 'card person', 'data-id': f.id })
  const patch = async (body, okMsg) => {
    try {
      const { friend } = await api(`/friends/${f.id}`, { method: 'PATCH', body })
      Object.assign(f, friend)
      if ('circles' in body) { renderPeople(); return }   // the circle counts and filter at the top change too
      card.replaceWith(personCard(f, [...card.querySelectorAll('details')].map(d => d.open)))   // keep whichever sections were expanded
      if (okMsg) toast(okMsg)
    } catch (e) { fail(e) }
  }
  const tags = h('div', { class: 'tags' })
  if (f.shadow) tags.append(h('span', { class: 'tag' }, 'not on opportune'))
  if (f.remote) tags.append(h('span', { class: 'tag' }, 'other node'))
  if (f.lastLocationAgeMin != null) tags.append(h('span', { class: 'tag on' }, `● seen ${ago(f.lastLocationAgeMin)}`))
  if (f.rel.joined?.label) tags.append(h('span', { class: 'tag', title: f.rel.joined.at ? `joined ${when(f.rel.joined.at)}` : '' }, `via "${f.rel.joined.label}"`))
  card.append(h('div', { class: 'head' }, h('div', { class: 'name' }, f.displayName || '(unnamed)', tags.childElementCount ? tags : null)))

  if (f.shadow) {
    const out = h('div')
    card.append(h('button', { class: 'btn small', style: 'margin-top:8px', onclick: async e => {
      e.target.disabled = true
      try { const inv = await api(`/friends/${f.id}/invite-link`, { method: 'POST' }); out.replaceChildren(shareRow(inv.url, f.displayName)) } catch (err) { fail(err) } finally { e.target.disabled = false }
    } }, 'Make invite link'), out)
  }

  if (!f.remote && googleOn('googleContacts')) {
    const slot = h('div', { style: 'margin-top:6px', 'data-pid': 'friend-save-contact' })
    const paint = () => {
      const done = googleWrites.get(`contact:${f.id}`)
      slot.replaceChildren(done ? googleDone(done.text, done.url, 'Open it in Google Contacts') : h('button', { class: 'link small', onclick: async e => {
        if (!googleCanWrite('googleContacts')) return openContactsWriteSheet(f)   // the connect is read only: Google asks once for this
        e.target.disabled = true
        try {
          const r = await req('/api/app/google/contacts/save', { method: 'POST', body: { friendId: f.id } })
          const n = r.added.emails + r.added.phones
          googleWrites.set(`contact:${f.id}`, { url: r.url || null, text: r.created ? 'Saved to your Google contacts.' : n ? `Added ${n} detail${n === 1 ? '' : 's'} to their Google contact.` : 'Already in your Google contacts.' })
          paint()
        } catch (err) { fail(err); e.target.disabled = false }
      } }, 'Save to my Google contacts'))
    }
    paint(); card.append(slot)
  }

  // circles: mine only. Tap to put them in or take them out; several at once is fine.
  const mine = new Set(f.rel.circles || [])
  const toggle = id => { const next = new Set(mine); next.has(id) ? next.delete(id) : next.add(id); patch({ circles: (manage.circles || []).map(c => c.id).filter(x => next.has(x)) }) }
  card.append(h('div', { class: 'row', style: 'display:block' },
    h('div', { class: 'lbl' }, h('b', {}, 'Circles'), h('span', {}, mine.size ? 'private: they never see this' : 'in no circle: they show in your feed, never in a nudge')),
    h('div', { class: 'chips small', role: 'group', 'aria-label': 'circles', 'data-pid': 'friend-circles', style: 'padding-top:6px' },
      (manage.circles || []).map(c => h('button', { class: `chip${mine.has(c.id) ? ' on' : ''}`, 'aria-pressed': String(mine.has(c.id)), onclick: () => toggle(c.id) }, c.name)))))

  // per-person override of what the circles say
  const pol = f.rel.policy || {}
  const own = h('details', {}, h('summary', {}, `Nudges about ${f.displayName || 'them'}${pol.nudgeUpTo || Object.keys(pol.kinds || {}).length ? ' · custom' : ''}`))
  const level = h('select', { 'aria-label': 'nudge me about', 'data-pid': 'friend-nudge-level', onchange: e => patch({ policy: { nudgeUpTo: e.target.value || null } }) },
    h('option', { value: '' }, 'what their circles say'), Object.entries(LEVEL_WORDS).map(([v, t]) => h('option', { value: v, selected: pol.nudgeUpTo === v }, t)))
  own.append(h('div', { class: 'row', style: 'flex-wrap:wrap' }, h('div', { class: 'lbl' }, h('b', {}, 'Nudge me about'), h('span', {}, 'this beats their circles')), level))
  own.append(kindOverrides(pol.kinds || {}, kinds => patch({ policy: { kinds } }), 'what their circles say'))
  card.append(own)

  // tier
  const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'tier' }, TIERS.map(t => h('button', { 'aria-pressed': String(f.rel.tier === t), onclick: () => f.rel.tier !== t && patch({ tier: t }) }, t)))
  card.append(h('div', { class: 'row', style: 'flex-wrap:wrap' }, h('div', { class: 'lbl' }, h('b', {}, 'Tier'), h('span', {}, 'sets the default grants below')), seg))

  // travel
  const out = h('output', {}, TRAVEL[f.rel.travel ?? 1])
  const range = h('input', { type: 'range', min: 0, max: 3, step: 1, value: f.rel.travel ?? 1, 'aria-label': 'how far out of my way', oninput: e => { out.textContent = TRAVEL[e.target.value] }, onchange: e => patch({ travel: Number(e.target.value) }) })
  const ownTravel = Number.isInteger(f.rel.policy?.travel)
  card.append(h('div', { class: 'row', style: 'flex-wrap:wrap' }, h('div', { class: 'lbl' }, h('b', {}, 'How far out of my way', ownTravel && h('button', { class: 'custom', title: 'back to what their circles say', onclick: () => patch({ travel: null }) }, 'custom · reset')), h('span', {}, ownTravel ? 'private: they never see this' : 'private; from their circles until you move it')), h('div', { class: 'slider' }, range, out)))

  // grants
  const grants = h('details', {}, h('summary', {}, 'What they may do with my data'))
  for (const [k, label, why] of GRANTS) {
    const eff = !!f.rel.effectiveGrants[k], custom = k in f.rel.grants
    grants.append(h('div', { class: 'row' },
      h('div', { class: 'lbl' }, h('b', {}, label, custom && h('button', { class: 'custom', title: 'back to tier default', onclick: () => patch({ grants: { [k]: null } }) }, 'custom · reset')), h('span', {}, why)),
      h('button', { class: 'toggle', role: 'switch', 'aria-checked': String(eff), 'aria-label': label, onclick: () => patch({ grants: { [k]: !eff } }) })))
  }
  card.append(grants)

  // what they've given me
  if (f.theirs) {
    const chips = Object.entries(THEIRS).filter(([k]) => f.theirs.effectiveGrants?.[k]).map(([, t]) => h('span', { class: 'chip on' }, t))
    card.append(h('details', {}, h('summary', {}, `What ${f.displayName || 'they'} lets me do`), h('div', { class: 'chips small', style: 'padding:4px 0 8px' }, chips.length ? chips : h('span', { class: 'chip' }, 'nothing yet'), h('span', { class: 'chip' }, `they rate me ${f.theirs.tier}`))))
  }

  // via
  const via = h('details', {}, h('summary', {}, `Friends of ${f.displayName || 'them'}`))
  const viaSeg = h('div', { class: 'seg' }, [[null, 'nothing'], ['acquaintance', 'acquaintance'], ['friend', 'friend']].map(([v, l]) => h('button', { 'aria-pressed': String((f.rel.via.tier || null) === v), onclick: () => patch({ via: { tier: v } }) }, l)))
  via.append(h('div', { class: 'row', style: 'flex-wrap:wrap' }, h('div', { class: 'lbl' }, h('b', {}, 'Extend to people they vouch for'), h('span', {}, 'what their friends get from me before we\'ve met')), viaSeg))
  via.append(h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', {}, 'Open to intros'), h('span', {}, 'their friend is nearby and they bless it → I\'d hear about it')),
    h('button', { class: 'toggle', role: 'switch', 'aria-checked': String(f.rel.via.openToIntro), 'aria-label': 'open to intros', onclick: () => patch({ via: { openToIntro: !f.rel.via.openToIntro } }) })))
  via.append(h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', {}, 'Vouch for them'), h('span', {}, 'I\'m willing to be the path from them to my friends')),
    h('button', { class: 'toggle', role: 'switch', 'aria-checked': String(f.rel.vouch), 'aria-label': 'vouch for them', onclick: () => patch({ vouch: !f.rel.vouch }) })))
  card.append(via)

  // note
  const saved = h('div', { class: 'saved' })
  const save = debounce(async v => {
    try { const { friend } = await api(`/friends/${f.id}`, { method: 'PATCH', body: { note: v } }); f.rel.note = friend.rel.note; saved.textContent = 'saved' } catch (e) { saved.textContent = 'not saved'; fail(e) }
  }, 600)
  const ta = h('textarea', { placeholder: 'Note for my agent: lives near GO, hates mornings, has a kid…', rows: 2, oninput: e => { saved.textContent = '…'; save(e.target.value) } })
  ta.value = f.rel.note || ''
  card.append(h('div', { class: 'row', style: 'display:block' }, ta, saved))
  card.querySelectorAll('details').forEach((d, i) => { if (openState[i]) d.open = true })
  return card
}

// "+ Invite a friend": a name, which of my circles they land in, then a one-time link to share however you like.
function openInviteSheet() {
  const name = h('input', { type: 'text', placeholder: 'Their name', autocomplete: 'off', maxlength: 40 })
  const circles = manage?.circles || []
  const circle = h('select', { 'aria-label': 'their circle', 'data-pid': 'invite-circle' }, circles.map(c => h('option', { value: c.id, selected: c.isDefault }, c.name)))
  const out = h('div'), err = h('div', { class: 'err small', style: 'color:var(--ember)' })
  const btn = h('button', { class: 'btn block', onclick: async () => {
    err.textContent = ''
    const n = name.value.trim(); if (!n) { err.textContent = 'a name, so the link can say who it\'s for'; name.focus(); return }
    btn.disabled = true
    try {
      const inv = await req('/api/app/invites', { method: 'POST', body: { name: n, ...(circle.value ? { circle: circle.value } : {}) } })
      out.replaceChildren(h('p', { class: 'small muted', style: 'margin:12px 0 0' }, `One-time link for ${inv.name}. It lasts two weeks. When they accept, you're connected${inv.circle ? ` and they're in ${inv.circle.name}` : ''}.`), shareRow(inv.url, inv.name))
      btn.textContent = 'Another'; name.value = ''
      if (manage) loadManage().catch(() => {})
    } catch (e) { err.textContent = e.message } finally { btn.disabled = false }
  } }, 'Make the link')
  openSheet(h('h3', {}, 'Invite a friend'), h('p', { class: 'small muted', style: 'margin:0' }, 'They get a link that brings them in and connects you two. Nothing public, no directory.'),
    h('div', { class: 'lbl' }, 'Name'), name,
    circles.length ? h('div', { class: 'row', style: 'flex-wrap:wrap' }, h('div', { style: 'flex:1' }, h('b', {}, 'Their circle'), h('div', { class: 'small muted' }, 'private: the link never says which')), circle) : null,
    err, btn, out,
    h('div', { class: 'foot' }, h('button', { class: 'btn ghost small', onclick: closeSheet }, 'Done')))
  setTimeout(() => name.focus(), 50)
}
// "My QR": a QR to hold up in person. The button opens a sheet that first asks what a scan makes the two of you
// (acquaintances, friends, close friends), then shows only the QR, so the person scanning can't read the tier
// off your screen. (It was a <select> dressed as a button: its menu was a bare list of tier words, with no sign
// that picking one is what shows the QR.) One long-lived link per tier, kind 'phone', made on first use; never
// listed on the print page.
const TIER_WORD = { acquaintance: 'acquaintances', friend: 'friends', trusted: 'close friends' }
const qrPicker = () => h('button', { class: 'btn small ghost', 'data-pid': 'my-qr', onclick: openQrSheet }, 'My QR')
function openQrSheet() {
  openSheet(h('h3', {}, 'My QR'), h('p', { class: 'small muted', style: 'margin:0 0 14px' }, 'A QR for someone to scan off your screen. First: what should scanning make the two of you?'),
    ...TIERS.map(t => h('button', { class: 'way', 'data-pid': `my-qr-${t}`, onclick: () => showQr(t) }, h('b', {}, TIER_WORD[t][0].toUpperCase() + TIER_WORD[t].slice(1)))),
    h('div', { class: 'foot' }, h('button', { class: 'btn ghost small', onclick: closeSheet }, 'Cancel')))
}
async function showQr(tier) {
  const box = h('div', { class: 'qr-big' }, h('div', { class: 'muted small', style: 'padding:40px 0;text-align:center' }, '…'))
  const line = h('p', { class: 'small muted', style: 'margin:8px 0 0;text-align:center' })
  openSheet(h('h3', {}, 'My QR'), h('p', { class: 'small muted', style: 'margin:0' }, 'Let them scan it. They join opportune (or connect, if they\'re on it already) and the two of you are linked.'),
    box, line,
    h('div', { class: 'foot' }, h('a', { class: 'btn ghost small', href: '/app/print', style: 'text-decoration:none' }, 'Print a flyer or cards'), h('button', { class: 'btn ghost small', onclick: closeSheet }, 'Done')))
  try {
    const { links } = await req('/api/app/party-links?kind=phone')
    let l = links.find(x => x.tier === tier && x.uses < x.maxUses)
    if (!l) l = await req('/api/app/party-links', { method: 'POST', body: { label: 'phone', kind: 'phone', days: 365, tier } })
    box.replaceChildren(h('div', { html: l.qrSvg }))
    line.replaceChildren(h('code', {}, l.url.replace(/^https?:\/\//, '')))   // the url and nothing else: no tier on screen
  } catch (e) { box.replaceChildren(h('div', { class: 'err small', style: 'color:var(--ember)' }, e.message)) }
}
// Per-kind overrides, for a circle or for one friend: each opportunity kind with its effort, and a choice of
// nudge me / feed only / never, or nothing (inherit). onChange gets { kind: value | null }.
function kindOverrides(kinds, onChange, inheritLabel) {
  const box = h('details', {}, h('summary', {}, `By kind${Object.keys(kinds).length ? ` · ${Object.keys(kinds).length} set` : ''}`))
  for (const k of manage?.circleSchema?.kinds || []) {
    const sel = h('select', { 'aria-label': k.label, onchange: e => onChange({ [k.kind]: e.target.value || null }) },
      h('option', { value: '' }, inheritLabel), Object.entries(VERDICT_WORDS).reverse().map(([v, t]) => h('option', { value: v, selected: kinds[k.kind] === v }, t)))
    box.append(h('div', { class: 'row', style: 'flex-wrap:wrap' }, h('div', { class: 'lbl' }, h('b', {}, k.label), h('span', {}, EFFORT_WORDS[k.effort] || k.effort)), sel))
  }
  return box
}

// The circle editor: rename, what each circle nudges about, per-kind overrides, the default for new friends, delete, add.
function openCircleEditor() {
  const list = h('div', { 'data-pid': 'circle-editor' })
  const refresh = async () => {
    const r = await api('/circles')
    manage.circles = r.circles; manage.circleSchema = r.schema
    draw()
    if (!$('#s-people').hidden) renderPeople()
  }
  const call = async (path, opts) => { try { await api(path, opts); await refresh() } catch (e) { fail(e) } }
  const draw = () => list.replaceChildren(...(manage.circles || []).map(c => {
    const open = list.querySelector(`[data-circle="${c.id}"] details`)?.open
    const name = h('input', { type: 'text', value: c.name, maxlength: 40, 'aria-label': 'circle name', style: 'flex:1;min-width:0', onchange: e => e.target.value.trim() && call(`/circles/${c.id}`, { method: 'PATCH', body: { name: e.target.value } }) })
    const level = h('select', { 'aria-label': `${c.name}: nudge me about`, onchange: e => call(`/circles/${c.id}`, { method: 'PATCH', body: { policy: { nudgeUpTo: e.target.value } } }) },
      Object.entries(LEVEL_WORDS).map(([v, t]) => h('option', { value: v, selected: (c.policy.nudgeUpTo || 'none') === v }, t)))
    const kinds = kindOverrides(c.policy.kinds || {}, k => call(`/circles/${c.id}`, { method: 'PATCH', body: { policy: { kinds: k } } }), `as above (${LEVEL_WORDS[c.policy.nudgeUpTo || 'none']})`)
    if (open) kinds.open = true
    const del = h('button', { class: 'btn ghost small', onclick: () => confirm(`Delete "${c.name}"? ${c.members ? `Its ${c.members} ${c.members === 1 ? 'person stays' : 'people stay'} your friends; they just leave this circle.` : ''}`) && call(`/circles/${c.id}`, { method: 'DELETE' }) }, 'Delete')
    const def = c.isDefault ? h('span', { class: 'tag on' }, 'new friends land here')
      : h('button', { class: 'btn ghost small', onclick: () => call(`/circles/${c.id}`, { method: 'PATCH', body: { isDefault: true } }) }, 'Make default')
    return h('div', { class: 'card', 'data-circle': c.id, style: 'margin:10px 0;padding:12px' },
      h('div', { class: 'row', style: 'gap:8px' }, name, h('span', { class: 'small muted' }, `${c.members} ${c.members === 1 ? 'person' : 'people'}`)),
      h('div', { class: 'row', style: 'flex-wrap:wrap' }, h('div', { class: 'lbl' }, h('b', {}, 'Nudge me about'), h('span', {}, 'the rest shows in the feed')), level),
      kinds, h('div', { class: 'row', style: 'gap:8px;justify-content:flex-end' }, def, del))
  }))
  const newName = h('input', { type: 'text', placeholder: 'New circle: neighbours, SF events…', maxlength: 40, style: 'flex:1;min-width:0' })
  const add = h('button', { class: 'btn small', onclick: async () => {
    if (!newName.value.trim()) { newName.focus(); return }
    await call('/circles', { method: 'POST', body: { name: newName.value, policy: { nudgeUpTo: 'cheap' } } }); newName.value = ''
  } }, 'Add')
  draw()
  openSheet(h('h3', {}, 'Circles'),
    h('p', { class: 'small muted', style: 'margin:0' }, 'Your own groups of friends. Use them as levels (seek out, happy to see) or as groups (neighbours, SF events). Each says what is worth a nudge: very cheap (they\'re a block away), cheap (same party), or some effort (a plan). A friend in several circles gets the most eager one. Only you see them.'),
    list, h('div', { class: 'row', style: 'gap:8px' }, newName, add),
    h('div', { class: 'foot' }, h('button', { class: 'btn ghost small', onclick: closeSheet }, 'Done')))
}

// A link with Share (where the OS has a share sheet) and Copy.
function shareRow(url, forName) {
  const text = `${session?.me?.displayName || 'A friend'} invited you to opportune: ${url}`
  const copy = async () => { try { await navigator.clipboard.writeText(url); toast('copied') } catch { toast('long-press to copy') } }
  const share = navigator.share ? h('button', { class: 'btn small', onclick: () => navigator.share({ title: `An invite for ${forName || 'you'}`, text, url }).catch(() => {}) }, 'Share') : null
  return h('div', { class: 'copy', style: 'flex-wrap:wrap' }, h('code', {}, url), share, h('button', { class: 'btn small ghost', onclick: copy }, 'Copy'))
}

// ======================================================================
// Sources: what the agent can see. Progress card (Home + Settings) → this screen.
// ======================================================================
// Each available source → { m, sc, kind: 'connected' | 'covered' | 'available', declined }.
// Inside the shell the app itself is the location source, so locationPost is "covered" (no setup to do).
// The opportuneApp source is connected for everyone using /app (the server does that), but it only means
// something once the Android app is on a phone: in a browser without one it's a step, not a tick.
function sourceModel() {
  const { connected, available } = manage.sources
  const declined = new Set(session.declinedSources || [])
  const items = available.map(m => {
    const sc = connected.find(c => c.sourceId === m.id && c.enabled)
    let kind = sc ? 'connected' : 'available'
    if (m.id === 'opportuneApp') kind = isNative || session.pushBound || session.appInstalled ? 'connected' : 'available'
    else if (m.id === 'locationPost' && (isNative || session.appInstalled)) kind = 'covered'
    return { m, sc, kind, declined: kind === 'available' && declined.has(m.id) }
  })
  const counted = items.filter(i => !i.declined)
  return { items, done: counted.filter(i => i.kind !== 'available').length, total: counted.length }
}
function progressCard() {
  const { done, total } = sourceModel()
  const all = done >= total
  const go = () => show('sources')
  return h('div', { class: `card progress${all ? ' done' : ''}`, role: 'button', tabindex: '0', 'aria-label': 'sources', onclick: go, onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go() } } },
    h('b', {}, all ? 'All sources connected' : `${done} of ${total} sources connected`),
    h('span', { class: 'arrow' }, '›'),
    h('div', { class: 'sub' }, all ? 'calendar, location, event mail… tap to check on them' : 'the more it can see, the more it can notice. Tap to add one.'),
    h('div', { class: 'bar' }, h('i', { style: `width:${total ? Math.round(100 * done / total) : 0}%` })))
}
function renderSources() {
  const root = $('#s-sources'); root.replaceChildren()
  root.append(head('Sources', ['Settings', 'settings']))
  if (opjackResult) root.append(h('div', { class: 'banner', role: 'status', style: opjackResult.ok ? null : 'border-color:var(--ember)' }, h('span', {}, opjackResult.text), h('button', { class: 'x', 'aria-label': 'dismiss', onclick: () => { opjackResult = null; renderSources() } }, '×')))
  root.append(progressCard(),
    h('p', { class: 'small muted', style: 'margin:-4px 0 14px 4px' }, 'Everything stays on your node. Friends\' agents only ever get answers ("likely free Thursday"), never the data.'))
  if (googleResult) root.append(h('div', { class: 'banner', role: 'status', style: googleResult.ok ? null : 'border-color:var(--ember)' }, h('span', {}, googleResult.text), h('button', { class: 'x', 'aria-label': 'dismiss', onclick: () => { googleResult = null; renderSources() } }, '×')))
  const { items: all } = sourceModel()
  const google = all.filter(i => i.m.google), items = all.filter(i => !i.m.google)   // the Google sources live in one card of their own
  if (google.length) root.append(googleCard(google))
  const on = items.filter(i => i.kind !== 'available'), todo = items.filter(i => i.kind === 'available' && !i.declined), declined = items.filter(i => i.declined)
  if (on.length) { root.append(h('h2', {}, 'Connected')); for (const i of on) root.append(sourceCard(i)) }
  if (todo.length) { root.append(h('h2', {}, on.length ? 'Add one' : 'Pick one to start')); for (const i of todo) root.append(sourceCard(i)) }
  if (declined.length) {
    const d = h('details', { style: 'border:0;margin-top:14px' }, h('summary', { class: 'small muted' }, `Not for me (${declined.length})`))
    for (const i of declined) d.append(h('div', { class: 'row' }, h('div', { class: 'lbl' }, h('b', {}, i.m.name), h('span', {}, i.m.description)), h('button', { class: 'btn small ghost', onclick: () => setDeclined(i.m.id, false) }, 'Undo')))
    root.append(d)
  }
}
async function setDeclined(id, on) {
  const cur = new Set(session.declinedSources || []); on ? cur.add(id) : cur.delete(id)
  try { const r = await req('/api/app/me', { method: 'PATCH', body: { declinedSources: [...cur] } }); session.declinedSources = r.declinedSources; toast(on ? 'hidden; undo at the bottom' : 'back in the list'); renderSources(); if (state) renderHome() } catch (e) { fail(e) }
}
// non-secret config at a glance (the API redacts secrets to bullets; those are left out)
const cfgSummary = sc => Object.entries(sc?.config || {}).filter(([k, v]) => k !== 'device' && k !== 'installed' && v !== '••••••').map(([k, v]) => `${k}: ${Array.isArray(v) ? `${v.length} item${v.length === 1 ? '' : 's'}` : String(v)}`).join(' · ')
function sourceCard({ m, sc, kind }) {
  const card = h('div', { class: 'card src', 'data-source': m.id })
  const tag = kind === 'covered' ? h('span', { class: 'tag on' }, 'covered by this app')
    : kind === 'connected' ? (sc?.lastError ? h('span', { class: 'tag err' }, 'error') : h('span', { class: 'tag on' }, m.id === 'opportuneApp' ? (isNative ? 'this phone' : session.appInstalled ? 'your phone' : 'on') : 'on')) : null
  card.append(h('div', { class: 'head' }, h('div', { class: 'name' }, m.name), tag))

  if (m.id === 'opportuneApp') {
    if (kind === 'connected') card.append(h('p', { class: 'desc' }, isNative ? 'Location, notifications and contacts come through this app. Nothing to paste anywhere.' : `Your ${session.appPlatform === 'ios' ? 'iPhone' : 'phone'} has the app, for background location and nudges.`))
    else card.append(h('p', { class: 'desc' }, isIos() ? 'The iPhone app is not out yet. Put opportune on your Home Screen for nudges; for location in the background, use Overland below.' : 'Background location and nudges with yes/veto buttons, from your pocket. This browser already counts as the app for everything else.'),
      h('div', { class: 'foot' }, h('button', { class: 'btn small', onclick: () => bridge.openExternal(`${location.origin}/get`) }, isIos() ? 'How to get it' : 'Get the app'), declineBtn(m.id)))
    return card
  }
  if (kind === 'covered') { card.append(h('p', { class: 'desc' }, 'Your location already arrives through this app. Overland and OwnTracks are for iPhones and browsers.')); return card }
  if (m.multiple) return multiCard(card, m, kind)

  card.append(h('p', { class: 'desc' }, m.description))
  if (m.tool?.url) card.append(h('div', { class: 'cfg' }, 'Runs on your own computer: ', h('a', { href: m.tool.url, target: '_blank', rel: 'noopener' }, `get ${m.tool.name}`)))
  if (kind === 'connected') {
    const summary = cfgSummary(sc)
    if (summary) card.append(h('div', { class: 'cfg' }, summary))
    if (sc.lastPollAt) card.append(h('div', { class: 'cfg' }, `last checked ${when(sc.lastPollAt)}`))
    if (sc.lastError) card.append(h('div', { class: 'err' }, sc.lastError))
    if (sc.ingestUrl) {
      const step = (m.setup || []).find(s => s.type === 'choice' && s.instructions?.[sc.config?.[s.key]])
      const instr = step?.instructions?.[sc.config[step.key]] || m.ingestHelp
      card.append(h('div', { class: 'cfg', style: 'margin-top:8px' }, instr ? `${instr.replace(/the URL below/i, 'this URL')}` : 'Point the app at this URL:'), copyRow(sc.ingestUrl))
    }
    card.append(h('details', {}, h('summary', {}, 'Change settings'), setupForm(m, sc)), h('div', { class: 'foot' }, disconnectBtn(m, sc)))
  } else {
    card.append(h('details', {}, h('summary', {}, 'Set up'), setupForm(m, null)), h('div', { class: 'foot' }, declineBtn(m.id)))
  }
  return card
}
const declineBtn = id => h('button', { class: 'link small', onclick: () => setDeclined(id, true) }, 'Not for me')
// Disconnect: the server stops the source and deletes what it brought in (core/sources.js purge). Ask first: it can't be undone.
function disconnectBtn(m, sc, label = 'Disconnect') {
  return h('button', { class: 'link small', onclick: async () => {
    const what = m.multiple ? `"${sc.config?.name || 'this webhook'}"` : m.name
    if (!confirm(`Disconnect ${what}? It stops, and what it brought in is deleted from your node: its events, locations and other data, and the people it alone added to People. This can't be undone.`)) return
    try { await api(`/sources/${sc.id}`, { method: 'DELETE' }); toast(`${m.multiple ? sc.config?.name || 'webhook' : m.name} disconnected`); await loadManage(); renderSources(); if (state) renderHome() } catch (e) { fail(e) }
  } }, label)
}
// A source a person can have several of (webhooks): one row per endpoint, each with its URL, settings, a new URL, delete,
// and its last few deliveries; then "+ New".
function multiCard(card, m, kind) {
  const mine = manage.sources.connected.filter(c => c.sourceId === m.id)
  card.append(h('p', { class: 'desc' }, m.description))
  for (const sc of mine) {
    const tags = Array.isArray(sc.config?.tags) ? sc.config.tags : []
    const ai = (m.setup || []).find(s => s.key === 'llm')?.choices?.[1] === sc.config?.llm
    const box = h('div', { class: 'endpoint', 'data-sc': sc.id },
      h('div', { class: 'head' }, h('b', {}, sc.config?.name || 'Unnamed'), ...tags.map(t => h('span', { class: 'tag' }, t)), ai && h('span', { class: 'tag' }, 'AI reads it')),
      sc.lastError && h('div', { class: 'err' }, sc.lastError))
    if (sc.ingestUrl) box.append(copyRow(sc.ingestUrl))
    const log = h('div', { class: 'deliveries' })
    box.append(
      h('details', { ontoggle: e => { if (e.currentTarget.open) loadDeliveries(sc, log) } }, h('summary', {}, 'Last deliveries'), log),
      h('details', {}, h('summary', {}, 'Rename or change tags'), setupForm(m, sc)),
      h('div', { class: 'foot' },
        h('button', { class: 'link small', onclick: async () => {
          if (!confirm(`Make a new URL for "${sc.config?.name || 'this webhook'}"? The old URL stops working at once, so update whatever sends to it.`)) return
          try { await api(`/sources/${sc.id}/rotate`, { method: 'POST' }); toast('new URL made'); await loadManage(); renderSources() } catch (e) { fail(e) }
        } }, 'New URL'),
        disconnectBtn(m, sc, 'Delete')))
    card.append(box)
  }
  if (mine.length) card.append(h('div', { class: 'cfg', style: 'margin-top:8px' }, m.ingestHelp || ''))
  card.append(h('details', { open: !mine.length && kind !== 'available' ? '' : null }, h('summary', {}, mine.length ? '+ New webhook' : 'Set up'), setupForm(m, null),
    h('p', { class: 'small muted' }, 'Send opportune\'s shape, e.g. ', h('code', {}, '{"kind":"intent","data":{"text":"climbing Saturday, anyone?"}}'), ', or any JSON.')))
  if (!mine.length) card.append(h('div', { class: 'foot' }, declineBtn(m.id)))
  return card
}
async function loadDeliveries(sc, el) {
  el.replaceChildren(h('div', { class: 'cfg' }, 'loading…'))
  try {
    const { deliveries } = await api(`/sources/${sc.id}/deliveries?limit=5`)
    if (!deliveries.length) return el.replaceChildren(h('div', { class: 'cfg' }, 'Nothing has come in yet.'))
    el.replaceChildren(...deliveries.map(d => {
      const t = d.trace
      const aiLine = !t ? null : t.skipped ? `AI: skipped (${t.skipped})` : t.error ? `AI: failed (${t.error})` : t.output != null ? `AI kept ${t.kept ?? 0}` : 'AI: reading…'
      return h('div', { class: 'delivery' },
        h('div', {}, h('span', { class: `tag ${d.status === 'ok' ? 'on' : 'err'}` }, d.status), ' ', when(d.at), ` · ${d.inserted} saved`, aiLine ? ` · ${aiLine}` : ''),
        d.error && h('div', { class: 'err' }, d.error),
        d.body && h('details', {}, h('summary', { class: 'small muted' }, 'body'), h('pre', {}, d.body)),
        t?.output && h('details', {}, h('summary', { class: 'small muted' }, 'what the AI said'), h('pre', {}, t.output)))
    }))
  } catch (e) { el.replaceChildren(h('div', { class: 'err' }, e.message)) }
}
// The manifest's setup steps as a form. Prefilled from the (redacted) config when reconnecting; a blank secret keeps the stored one.
function setupForm(m, sc) {
  const form = h('form', { onsubmit: async e => {
    e.preventDefault()
    const config = {}
    for (const s of m.setup || []) { const el = form.elements[s.key]; if (el && el.value !== '') config[s.key] = el.value }
    const btn = form.querySelector('button[type=submit]'); btn.disabled = true
    try {
      const r = await api('/sources', { method: 'POST', body: { sourceId: m.id, config, ...(m.multiple && sc ? { id: sc.id } : {}) } })
      toast(`${m.name} ${sc ? 'updated' : 'connected'}`)
      await loadManage(); renderSources(); if (state) renderHome()
      if (r.ingestUrl) $(`#s-sources [data-source="${m.id}"]${m.multiple ? ` [data-sc="${r.id}"]` : ''}`)?.scrollIntoView({ block: 'center' })
    } catch (err) { fail(err); btn.disabled = false }
  } })
  for (const s of m.setup || []) {
    if (s.type === 'install-app') continue
    const id = `${m.id}-${sc?.id || 'new'}-${s.key}`, cur = sc?.config?.[s.key]
    const field = h('div', { class: 'field' }, h('label', { for: id }, s.label))
    if (s.type === 'choice') {
      const instr = h('div', { class: 'instr' })
      const sel = h('select', { name: s.key, id, onchange: () => { instr.textContent = s.instructions?.[sel.value] || ''; instr.hidden = !instr.textContent } }, (s.choices || []).filter(c => c !== 'opportune Android app').map(c => h('option', { value: c }, c)))   // the Android app has its own source now
      if (cur && s.choices?.includes(cur)) sel.value = cur
      field.append(sel, instr); setTimeout(() => sel.dispatchEvent(new Event('change')), 0)
    } else if (s.type === 'secret') {
      // opjack: one click instead of pasting. Its account page mints a read token and sends it back to /app/opjack (see opjackHandoff below).
      if (m.id === 'opjack' && s.key === 'token') field.append(h('div', { class: 'form-foot', style: 'margin:4px 0 8px' },
        h('a', { class: 'btn small', href: opjackAccountUrl(sc?.config?.url), onclick: e => { e.currentTarget.href = opjackAccountUrl(form.elements.url?.value || sc?.config?.url) } }, 'Connect with opjack'),
        h('span', { class: 'small muted' }, 'or paste a token (read, plus send if you want opportune to send for you):')))
      field.append(h('input', { type: 'password', name: s.key, id, autocomplete: 'off', placeholder: sc && cur ? 'unchanged' : '' }))
    } else {
      const inp = h('input', { type: s.type === 'url' ? 'url' : 'text', name: s.key, id, autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' })
      if (cur != null) inp.value = Array.isArray(cur) ? cur.join(cur.every(x => /^https?:/.test(String(x))) ? ' ' : ', ') : String(cur)
      field.append(inp)
    }
    form.append(field)
  }
  form.append(h('div', { class: 'form-foot' }, h('button', { type: 'submit', class: 'btn small' }, sc ? 'Save' : 'Connect'), m.repo && h('a', { class: 'small', href: m.repo, target: '_blank', rel: 'noopener' }, 'about this source')))
  return form
}

// ======================================================================
// Google (web/google.js): one button asks for Calendar, Contacts and Gmail at once; "Add only some Google services"
// asks for the ones ticked. Google's page is a full-page visit (in the Android shell: the system browser, and the
// callback's /app link opens the shell again). Tokens stay on the node; the page only ever gets { url } and state.
// ======================================================================
const GOOGLE_NAMES = { calendar: 'Calendar', contacts: 'Contacts', gmail: 'Gmail' }
const GOOGLE_PARAMS = ['google', 'google_missed', 'google_skipped', 'google_error', 'google_new', 'google_write', 'google_write_missed']
let googleCfg = null      // GET /app/google/config (public)
let gstate = null         // GET /api/app/google
let googleResult = null   // { ok, text }: how the trip to Google went; shown on Sources, or on onboarding
let googleNew = false     // this sign-in made a new account
const googleOn = sourceId => !!manage?.sources?.connected?.some(c => c.sourceId === sourceId && c.enabled)
// A connect asks Google for read-only scopes. The write scope of a service is asked for at the first tap on its write
// button (goGoogleWrite); /api/manage/me says on the source's row if the grant holds one.
const googleCanWrite = sourceId => !!manage?.sources?.connected?.some(c => c.sourceId === sourceId && c.enabled && c.googleWrite)
// The trip to Google for a write scope is a full-page visit. What the person was doing is kept in this tab (30 min) and
// taken once on the way back: { service: 'calendar', nudgeId, text, values } or { service: 'contacts', friendId, name }.
const GOOGLE_WRITE_KEY = 'opportune.googleWrite'
const GOOGLE_WRITE_TTL_MS = 30 * 60e3
let googleWriteBack = null   // { service, ok, error }: how a write trip went; read once the app has started (googleWriteReturn)
const keepGoogleWrite = what => ss.set(GOOGLE_WRITE_KEY, JSON.stringify({ ...what, exp: Date.now() + GOOGLE_WRITE_TTL_MS }))
const takeGoogleWrite = service => {
  let k = null; try { k = JSON.parse(ss.get(GOOGLE_WRITE_KEY)) } catch {}
  ss.set(GOOGLE_WRITE_KEY, null)
  return k && k.service === service && k.exp > Date.now() ? k : null
}
async function goGoogleWrite(what, ret) {
  keepGoogleWrite(what)
  try { await goGoogle('/api/app/google/write', { service: what.service, ret }) } catch (e) { ss.set(GOOGLE_WRITE_KEY, null); throw e }
}
// What this page wrote to Google ('cal:<nudgeId>' → { id, htmlLink }, or { opened: true } when it only opened Google
// Calendar with the plan filled in; 'contact:<friendId>' → { text, url }): each write leaves a note that stays on its
// card, with a link to the thing in Google, until the page is loaded again.
const googleWrites = new Map()
const googleDone = (text, url, linkText) => h('div', { class: 'gdone', role: 'status' }, h('span', {}, `✓ ${text}`), url ? h('a', { class: 'small', href: url, target: '_blank', rel: 'noopener' }, linkText) : null)
async function loadGoogleCfg() {
  if (!googleCfg) { try { googleCfg = await req('/app/google/config', { auth: false }) } catch { googleCfg = { enabled: false, missing: [], services: [], unreachable: true } } }
  return googleCfg
}
// Google sends the browser back to /app?google=calendar,gmail[&google_missed=contacts][&google_skipped=gmail]#sources,
// ?google_error=… (with google=… when an earlier trip did connect something), or (sign-in) /app?claim=CODE&google_new=1.
// A trip for a write scope comes back to /app?google_write=calendar#nudges, or ?google_write_missed=calendar (with
// google_error when it failed or the person said no). Read it once, then take it out of the address bar.
function googleReturn() {
  const u = new URL(location.href), p = u.searchParams
  if (!GOOGLE_PARAMS.some(k => p.has(k))) return
  const names = v => (v || '').split(',').filter(Boolean).map(k => GOOGLE_NAMES[k] || k)
  const ok = names(p.get('google')), missed = names(p.get('google_missed')), skipped = names(p.get('google_skipped')), error = p.get('google_error')
  const wrote = p.get('google_write'), notWrote = p.get('google_write_missed')
  if (wrote || notWrote) googleWriteBack = { service: wrote || notWrote, ok: !!wrote, error }
  else if (error || p.has('google')) googleResult = { ok: ok.length > 0 && !error, text: [
    ok.length ? `Google ${ok.join(', ')} connected. The first read happens within a few minutes.` : error ? '' : 'Nothing from Google was connected.',
    missed.length ? `Google didn't give access to ${missed.join(', ')}: its box wasn't ticked on Google's page. Add it again and tick the box.` : '',
    skipped.length ? `${skipped.join(', ')} is left for later: add it here when you want.` : '',
    error || ''].filter(Boolean).join(' ') }
  googleNew = p.has('google_new')
  for (const k of GOOGLE_PARAMS) p.delete(k)
  history.replaceState(null, '', u.pathname + u.search + u.hash)
}
async function goGoogle(path, body, auth = true) {
  const r = await req(path, { method: 'POST', body, auth })
  if (isNative) bridge.openExternal(r.url); else location.href = r.url
}
function googleSignInButton(invite) {
  const note = h('p', { class: 'small muted', style: 'margin:6px 2px 14px' }, invite ? 'Makes your account with this invite, or signs you in. Calendar, contacts and Gmail are separate: add them later if you want.' : 'Signs you in. New here? Open your friend\'s invite link first.')
  const btn = h('button', { class: 'btn block', 'data-pid': 'google-signin', disabled: true, onclick: async () => {
    btn.disabled = true
    try { await goGoogle('/app/google/signin', { invite: invite || null, tz: deviceTz() }, false) } catch (e) { note.textContent = e.message; btn.disabled = false }
  } }, 'Continue with Google')
  loadGoogleCfg().then(c => {
    if (c.enabled) btn.disabled = false
    else note.textContent = c.unreachable ? 'Couldn\'t check whether Google sign-in works here. Use another way below.' : `Google sign-in isn't set up on this node yet${c.missing?.length ? ` (it needs ${c.missing.join(', ')})` : ''}. Use another way below.`
  })
  return h('div', {}, btn, note)
}
function googleCard(items) {
  const card = h('div', { class: 'card src', 'data-source': 'google', 'data-pid': 'google-card' })
  const tag = h('span', { class: 'tag' })
  card.append(h('div', { class: 'head' }, h('div', { class: 'name' }, 'Google'), tag))
  const body = h('div', {}, h('p', { class: 'desc' }, 'loading…'))
  card.append(body)
  const redraw = async () => { await loadManage(); renderSources(); if (state) renderHome() }
  const draw = g => {
    body.replaceChildren()
    if (!g.enabled) {
      tag.textContent = 'not set up'
      body.append(h('p', { class: 'desc' }, 'Google isn\'t set up on this node yet, so Calendar, Contacts and Gmail can\'t connect. The person who runs this node needs to add ', h('b', {}, (g.missing || []).join(', ') || 'the Google settings'), ' to its .env.'),
        h('p', { class: 'small muted' }, 'Until then: a calendar\'s secret ICS link and a Gmail app password (below) do part of the same job.'))
      return
    }
    const on = g.services.filter(s => s.connected), off = g.services.filter(s => !s.connected)
    tag.className = `tag${on.length ? ' on' : ''}`; tag.textContent = on.length ? `${on.length} of ${g.services.length} on` : ''
    if (g.account) body.append(h('div', { class: 'cfg' }, `Google account: ${g.account.email || g.account.name || 'connected'}`))
    if (g.account?.revoked) body.append(h('div', { class: 'err' }, 'Google access was removed (from your Google account page, or it expired). Connect again to keep these working.'))
    for (const s of g.services) body.append(serviceRow(s, items.find(i => i.m.id === s.sourceId)))
    if (off.length) {
      const all = off.map(s => s.key)
      body.append(h('button', { class: 'btn block', style: 'margin-top:10px', 'data-pid': 'google-connect-all', onclick: e => connect(e.target, all) }, on.length ? `Add ${off.map(s => s.label).join(' and ')}` : 'Connect Google'),
        h('p', { class: 'small muted', style: 'margin:6px 2px 0', 'data-pid': 'google-trips' }, `${tripsText(off)} ${on.length ? 'What you already connected stays.' : 'Each one is separate: you can turn any of them off later.'}`))
      if (off.length > 1) {
        const boxes = off.map(s => ({ s, cb: h('input', { type: 'checkbox', id: `g-${s.key}`, checked: true }) }))
        const go = h('button', { class: 'btn small', onclick: e => { const pick = boxes.filter(b => b.cb.checked).map(b => b.s.key); if (!pick.length) return toast('tick at least one'); connect(e.target, pick) } }, 'Connect these')
        body.append(h('details', { 'data-pid': 'google-some' }, h('summary', { class: 'small' }, 'Add only some Google services'),
          boxes.map(({ s, cb }) => h('label', { for: cb.id, style: 'display:flex;gap:8px;align-items:flex-start;margin:8px 0' }, cb, h('span', {}, h('b', {}, s.label), ` (${s.access})`))), h('div', { class: 'form-foot' }, go)))
      }
    }
    body.append(h('div', { class: 'foot', style: 'gap:12px' },
      on.length > 1 && h('button', { class: 'link small', 'data-pid': 'google-disconnect-all', onclick: () => disconnect(null) }, 'Disconnect all of Google'),
      h('a', { class: 'small', href: '/privacy', target: '_blank', rel: 'noopener' }, 'what Google data opportune keeps')))
  }
  // A service with an OAuth client of its own (Gmail) is a second trip to Google, after the others.
  const tripsText = off => {
    const lab = list => list.map(s => s.label).join(', ')
    const main = off.filter(s => !s.separate), own = off.filter(s => s.separate)
    return main.length && own.length ? `Two trips to Google: first ${lab(main)}, then ${lab(own)}, which has a Google permission of its own.` : `One trip to Google for ${lab(off)}.`
  }
  const serviceRow = (s, item) => {
    const row = h('div', { class: 'row', style: 'display:block', 'data-pid': `google-${s.key}` },
      h('div', { class: 'lbl' }, h('b', {}, s.label, ' ', h('span', { class: `tag${s.connected ? (s.lastError || s.reconnect ? ' err' : ' on') : ''}`, style: 'display:inline-block;width:auto;margin-left:6px;vertical-align:middle' }, s.connected ? (s.lastError || s.reconnect ? 'error' : 'on') : s.access)), h('span', {}, s.why)))
    // Google has not reviewed this service's part of opportune yet: say what its warning page looks like before they meet it
    if (s.unverified && (!s.connected || s.reconnect)) row.append(h('div', { class: 'cfg', 'data-pid': `google-${s.key}-unverified` }, `Google has not finished its review of the ${s.label} part. So Google first shows a page that says "Google hasn't verified this app": choose Advanced there, then "Go to opportune".`))
    if (s.reconnect) row.append(h('div', { class: 'err' }, `${s.label} needs your OK at Google again. Nothing is deleted.`),
      h('button', { class: 'btn small', style: 'margin-top:6px', 'data-pid': `google-${s.key}-reconnect`, onclick: e => connect(e.target, [s.key]) }, `Connect ${s.label} again`))
    if (!s.connected) return row
    // s.access: "read only", or "read and write" once the person let opportune write (asked at the first tap on a write button, not here)
    row.append(h('div', { class: 'cfg', 'data-pid': `google-${s.key}-access` }, `${s.access} · ${s.lastPollAt ? `last checked ${when(s.lastPollAt)}` : 'first read coming up'}`))
    if (s.lastError && !s.reconnect) row.append(h('div', { class: 'err' }, s.lastError))
    if (item?.m?.setup?.length) row.append(h('details', {}, h('summary', {}, 'Change settings'), setupForm(item.m, item.sc)))
    row.append(h('div', { class: 'foot' }, h('button', { class: 'link small', 'data-pid': `google-${s.key}-disconnect`, onclick: () => disconnect([s.key]) }, `Disconnect ${s.label}`)))
    return row
  }
  const connect = async (btn, services) => {
    btn.disabled = true
    try { await goGoogle('/api/app/google/connect', { services }) } catch (e) { fail(e); btn.disabled = false }
  }
  const disconnect = async keys => {
    const what = keys ? keys.map(k => GOOGLE_NAMES[k]).join(', ') : 'all of Google'
    if (!confirm(`Disconnect ${what}? What it brought in (events, contacts' details, and the people it alone added to People) is deleted from your node.`)) return
    try { gstate = await req('/api/app/google/disconnect', { method: 'POST', body: keys ? { services: keys } : { all: true } }); toast(`${what} disconnected`); await redraw() } catch (e) { fail(e) }
  }
  if (gstate) draw(gstate)
  req('/api/app/google').then(g => { const changed = JSON.stringify(g) !== JSON.stringify(gstate); gstate = g; if (changed) draw(g) }).catch(e => { body.replaceChildren(h('div', { class: 'err' }, `couldn't load Google: ${e.message}`)) })
  return card
}
// After a yes: put the plan on my Google Calendar. Only on this tap; nobody gets an invitation email.
// direct (the grant holds the write scope): "Add" writes the event → onAdded({ id, htmlLink }).
// Else (the connect is read only): "Add" keeps what the sheet holds and goes to Google, which asks once if opportune may
// add events; back from there the sheet opens again (googleWriteReturn) and the write still waits for a tap on "Add".
// The second way needs no permission: "Open in Google Calendar instead" opens Google Calendar with the event filled
// in, for the person to save there → onAdded({ opened: true }); opportune cannot know if they saved it.
// values: what the sheet held before a trip to Google. notice: a line at the top (how that trip went).
const googleCalendarUrl = ({ title, start, end, location, details }) => {
  const stamp = d => d.toISOString().replace(/[-:]|\.\d{3}/g, '')   // 20261220T180000Z
  return `https://calendar.google.com/calendar/render?${new URLSearchParams({ action: 'TEMPLATE', text: title, dates: `${stamp(start)}/${stamp(end)}`, ...(location ? { location } : {}), ...(details ? { details } : {}) })}`
}
function openCalendarSheet(text, onAdded, { direct = true, nudgeId = null, values = null, notice = null } = {}) {
  const pad = n => String(n).padStart(2, '0')
  const d = new Date(Date.now() + 3600e3); d.setMinutes(0, 0, 0)
  const local = x => `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}T${pad(x.getHours())}:${pad(x.getMinutes())}`
  const title = h('input', { type: 'text', maxlength: 200, 'aria-label': 'title' }); title.value = values?.title ?? String(text || '').split(/[.!?\n]/)[0].slice(0, 120)
  const start = h('input', { type: 'datetime-local', 'aria-label': 'start', value: values?.start || local(d) })
  const dur = h('select', { 'aria-label': 'how long' }, [[30, '30 min'], [60, '1 hour'], [120, '2 hours'], [180, '3 hours']].map(([v, l]) => h('option', { value: v, selected: v === (Number(values?.dur) || 60) }, l)))
  const where = h('input', { type: 'text', maxlength: 200, placeholder: 'where (optional)', 'aria-label': 'where' }); where.value = values?.where || ''
  const err = h('div', { class: 'err' })
  const read = () => {
    const s = new Date(start.value)
    if (isNaN(s)) throw new Error('pick a start time')
    return { title: title.value.trim() || 'Plan', start: s, end: new Date(s.getTime() + Number(dur.value) * 60e3), location: where.value.trim() || undefined }
  }
  const save = h('button', { class: 'btn small', 'data-pid': 'calendar-add', onclick: async () => {
    err.textContent = ''; save.disabled = true
    try {
      const ev = read()
      if (!direct) {   // Google asks first; the sheet comes back with these values
        await goGoogleWrite({ service: 'calendar', nudgeId, text, values: { title: title.value, start: start.value, dur: dur.value, where: where.value } }, current)
        setTimeout(() => { save.disabled = false }, 2000)   // the native shell stays on this page (Google opens in the browser); so does a browser after "back"
        return
      }
      const r = await req('/api/app/google/calendar/events', { method: 'POST', body: { title: ev.title, start: ev.start.toISOString(), end: ev.end.toISOString(), location: ev.location, description: text } })
      closeSheet(); toast(r.htmlLink ? 'on your Google Calendar' : 'added'); onAdded?.(r)
    } catch (e) { err.textContent = e.message; save.disabled = false }
  } }, 'Add')
  const instead = h('button', { class: 'link small', 'data-pid': 'calendar-open', onclick: () => {
    err.textContent = ''
    try { bridge.openExternal(googleCalendarUrl({ ...read(), details: text })); closeSheet(); onAdded?.({ opened: true }) } catch (e) { err.textContent = e.message }   // no await before it: the new page opens on the tap itself
  } }, 'Open in Google Calendar instead')
  openSheet(h('h3', {}, 'Add to Google Calendar'),
    notice && h('div', { class: 'banner', role: 'status', 'data-pid': 'calendar-notice' }, notice),
    h('div', { class: 'lbl' }, 'What'), title, h('div', { class: 'lbl' }, 'When'), start, dur, h('div', { class: 'lbl' }, 'Where'), where, err,
    direct ? null : h('p', { class: 'small muted', 'data-pid': 'calendar-ask-note' }, '"Add": Google asks you once to let opportune add events to your calendars. Then you come back here.'),
    h('div', { class: 'foot', style: 'gap:8px' }, h('button', { class: 'btn ghost small', onclick: closeSheet }, 'Cancel'), save),
    direct ? null : h('p', { class: 'small muted', style: 'margin:10px 2px 0' }, instead, ': no permission needed. You save the event in Google Calendar yourself.'))
}
// "Save to my Google contacts" with a read-only grant: say that Google asks once, then go.
function openContactsWriteSheet(f) {
  const err = h('div', { class: 'err' })
  const go = h('button', { class: 'btn small', 'data-pid': 'contacts-ask', onclick: async () => {
    err.textContent = ''; go.disabled = true
    try { await goGoogleWrite({ service: 'contacts', friendId: f.id, name: f.displayName || null }, 'people'); setTimeout(() => { go.disabled = false }, 2000) } catch (e) { err.textContent = e.message; go.disabled = false }
  } }, 'Continue to Google')
  openSheet(h('h3', {}, 'Save to my Google contacts'),
    h('p', {}, 'opportune reads your Google contacts and cannot change them yet. Google asks you once to let opportune add contacts. Then you come back here.'),
    h('p', { class: 'small muted' }, `opportune adds a contact only when you tap "Save to my Google contacts"${f.displayName ? `, such as now for ${f.displayName}` : ''}.`), err,
    h('div', { class: 'foot', style: 'gap:8px' }, h('button', { class: 'btn ghost small', onclick: closeSheet }, 'Cancel'), go))
}
// Back from a trip for a write scope (googleReturn read the address). The write itself still waits for a tap.
function googleWriteReturn() {
  const b = googleWriteBack; googleWriteBack = null
  if (!b) return
  const kept = takeGoogleWrite(b.service)
  const why = b.error || 'Google didn\'t give the permission: its box wasn\'t ticked on Google\'s page.'
  if (b.service === 'calendar') {
    const repaint = r => { googleWrites.set(`cal:${kept.nudgeId}`, r); if (current === 'nudges') renderNudges() }
    if (kept) openCalendarSheet(kept.text, repaint, { direct: b.ok, nudgeId: kept.nudgeId, values: kept.values, notice: b.ok ? 'opportune can now add events to your Google Calendar. Tap "Add".' : `${why} "Open in Google Calendar instead" still works.` })
    else openSheet(h('h3', {}, 'Google Calendar'), h('p', { 'data-pid': 'calendar-notice' }, b.ok ? 'opportune can now add events to your Google Calendar. Tap "Add to Google Calendar" on the plan again.' : `${why} "Add to Google Calendar" can still open Google Calendar with the plan filled in.`), h('div', { class: 'foot' }, h('button', { class: 'btn small', onclick: closeSheet }, 'OK')))
    return
  }
  // contacts: the People screen; the button is on the friend's card
  const find = () => kept?.friendId && document.querySelector(`#${SCREEN.people} .card.person[data-id="${CSS.escape(kept.friendId)}"]`)
  const toFriend = () => { closeSheet(); find()?.scrollIntoView({ block: 'center' }) }
  openSheet(h('h3', {}, 'Google Contacts'),
    h('p', { 'data-pid': 'contacts-notice' }, b.ok ? `opportune can now add contacts. Tap "Save to my Google contacts"${kept?.name ? ` on ${kept.name}` : ''} again.` : `${why} Your contacts stay read only.`),
    h('div', { class: 'foot' }, h('button', { class: 'btn small', onclick: toFriend }, 'OK')))
}

// One-click opjack. opjack's account page ("Connect opportune") mints a read token and lands on
// /app/opjack/#token=<secret>. The fragment never reaches a server; we take it out of the address bar at once,
// hold it in this tab's sessionStorage only until someone is signed in, then POST it to /api/app/opjack.
const OPJACK_KEY = 'opportune.opjackToken'
const OPJACK_TTL_MS = 30 * 60e3
let opjackResult = null   // { ok, text }: shown at the top of Sources after a hand-off
const opjackAccountUrl = url => {
  let b = String(url || 'https://client.opjack.com').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//.test(b)) b = `https://${b}`
  return `${b}/account?app=opportune`
}
function opjackPending() {
  try { const p = JSON.parse(ss.get(OPJACK_KEY)); if (p?.token && p.exp > Date.now()) return p.token } catch {}
  ss.set(OPJACK_KEY, null); return null
}
function opjackHandoff() {
  if (location.pathname.replace(/\/+$/, '') !== '/app/opjack') return
  const t = (new URLSearchParams(location.hash.slice(1)).get('token') || '').trim()
  history.replaceState(null, '', `/app${location.search}#sources`)
  if (t) ss.set(OPJACK_KEY, JSON.stringify({ token: t, exp: Date.now() + OPJACK_TTL_MS }))
  else opjackResult = { ok: false, text: 'opjack didn\'t hand over a token. Try "Connect opportune" on your opjack account page again, or paste a token on the opjack card below.' }
}
// After start(): someone is signed in, so save the pending token as their opjack source's token and show how it went.
async function finishOpjack() {
  if (!token) return   // start() can end signed out (a dead link); keep the token for the next sign-in
  const t = opjackPending()
  if (!t) return
  ss.set(OPJACK_KEY, null)
  try {
    const r = await req('/api/app/opjack', { method: 'POST', body: { token: t } })
    opjackResult = { ok: true, text: r.checked ? `opjack is connected${r.user ? ` as ${r.user}` : ''}. Your DMs get checked every 3 minutes.` : 'opjack token saved, but opjack couldn\'t be reached to check it just now. If it doesn\'t work, the opjack card below will say so after the next check.' }
  } catch (e) { opjackResult = { ok: false, text: `Couldn't connect opjack: ${e.message}. Try "Connect opportune" on your opjack account page again, or paste a token on the opjack card below.` } }
  show('sources')
}

// ======================================================================
// Drop-in windows, quiet hours, max nudges, digest hour (PATCH /api/manage/policy)
// ======================================================================
const DAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S']
function renderWindows() {
  const root = $('#s-windows'); root.replaceChildren()
  root.append(head('Nudges & drop-ins', ['Settings', 'settings']))
  const pol = structuredClone(manage.policy)
  const hourSel = (val, onchange, label) => h('select', { class: 'auto', 'aria-label': label, onchange: e => onchange(Number(e.target.value)) }, Array.from({ length: 24 }, (_, i) => { const o = h('option', { value: i }, `${i}:00`); if (i === val) o.selected = true; return o }))
  const save = async patch => { try { const { policy } = await api('/policy', { method: 'PATCH', body: patch }); manage.policy = policy; toast('saved') } catch (e) { fail(e) } }
  const row = (title, sub, right) => h('div', { class: 'row', style: 'flex-wrap:wrap' }, h('div', { class: 'lbl' }, h('b', {}, title), sub && h('span', {}, sub)), right)

  root.append(h('h2', {}, 'Nudges'), h('div', { class: 'card' },
    row('Quiet hours', 'no nudges between these', h('div', { class: 'inline' }, hourSel(pol.quietHours?.start ?? 23, v => { pol.quietHours = { ...pol.quietHours, start: v }; save({ quietHours: pol.quietHours }) }, 'quiet from'), '–', hourSel(pol.quietHours?.end ?? 8, v => { pol.quietHours = { ...pol.quietHours, end: v }; save({ quietHours: pol.quietHours }) }, 'quiet until'))),
    row('Max nudges per day', null, h('input', { type: 'number', min: 0, max: 50, value: pol.maxNudgesPerDay ?? 6, 'aria-label': 'max nudges per day', onchange: e => save({ maxNudgesPerDay: Number(e.target.value) }) })),
    row('Morning digest at', 'what happened, and what it stayed quiet about', hourSel(pol.digestHour ?? 9, v => save({ digestHour: v }), 'digest hour'))))

  const drop = h('div', { class: 'card' })
  const seg = h('div', { class: 'seg' }, ['open', 'ask', 'closed'].map(v => h('button', { 'aria-pressed': String(pol.dropinDefault === v), onclick: () => { pol.dropinDefault = v; save({ dropinDefault: v }).then(renderWindows) } }, v)))
  drop.append(h('div', { class: 'row', style: 'display:block' }, h('div', { class: 'lbl' }, h('b', {}, 'Drop-ins by default'), h('span', { style: 'margin-bottom:8px' }, 'open = my agent says yes within the windows below; ask = it checks with me')), seg))
  const windows = h('div')
  const drawWindows = () => {
    windows.replaceChildren()
    pol.dropinWindows.forEach((w, i) => {
      const days = h('div', { class: 'days' }, DAYS.map((d, di) => h('button', { 'aria-pressed': String(w.days.includes(di)), 'aria-label': ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][di], onclick: () => { w.days = w.days.includes(di) ? w.days.filter(x => x !== di) : [...w.days, di].sort(); save({ dropinWindows: pol.dropinWindows }); drawWindows() } }, d)))
      windows.append(h('div', { class: 'window' }, days, hourSel(w.start, v => { w.start = v; save({ dropinWindows: pol.dropinWindows }) }, 'from'), '–', hourSel(w.end, v => { w.end = v; save({ dropinWindows: pol.dropinWindows }) }, 'until'),
        h('button', { class: 'x', title: 'remove', 'aria-label': 'remove window', onclick: () => { pol.dropinWindows.splice(i, 1); save({ dropinWindows: pol.dropinWindows }); drawWindows() } }, '×')))
    })
    windows.append(h('button', { class: 'btn small ghost', style: 'margin-top:8px', onclick: () => { pol.dropinWindows.push({ days: [1, 2, 3, 4, 5], start: 18, end: 22 }); save({ dropinWindows: pol.dropinWindows }); drawWindows() } }, '+ window'))
  }
  drawWindows()
  drop.append(h('div', { class: 'row', style: 'display:block' }, h('div', { class: 'lbl' }, h('b', {}, 'Drop-in windows'), h('span', {}, 'when "open" applies without you saying so')), windows))
  root.append(h('h2', {}, 'Drop-ins'), drop)
}

// ======================================================================
// Map (trusted-tier live locations; map.js owns Leaflet)
// ======================================================================
async function renderMap() {
  const el = $('#mapEl'), legend = $('#mapLegend')
  try {
    const data = await fetchMap(token)
    if (!mapHandle) mapHandle = await mountMap(el, data, { legendEl: legend })
    else { mapHandle.update(data); mapHandle.map.invalidateSize() }
  } catch (e) { legend.textContent = e.message }
}

// ======================================================================
// Settings. Sections in the order a later onboarding pass can lift them: sources, you, permissions, people, nudges.
// ======================================================================
// Settings → Household (core/households.js): share one porchlight with a partner or housemates. The other person says yes
// on a nudge. Nothing else is shared: circles, location and settings stay each person's own.
function householdSettings(friends, row) {
  const hh = state?.me?.household, pending = state?.me?.householdRequest
  const card = h('div', { class: 'card', 'data-pid': 'household-settings' })
  const redo = async () => { await refresh(); renderSettings() }
  if (hh) {
    const name = h('input', { type: 'text', maxlength: 60, placeholder: hh.label, 'aria-label': 'household name' })
    name.value = hh.name || ''
    card.append(row(`With ${hh.members.map(m => m.name).join(' & ')}`, 'one porchlight for your home; either of you turns it on or off, and friends see who did',
      h('button', { class: 'btn small ghost', 'data-pid': 'household-leave', onclick: async () => {
        if (!confirm('Leave the household? You get your own porchlight again.')) return
        try { await req('/api/app/household', { method: 'DELETE' }); toast('left the household'); await redo() } catch (e) { fail(e) }
      } }, 'Leave')),
    row('Name', 'friends see it in place of your names', h('span', { style: 'display:flex;gap:6px' }, name, h('button', { class: 'btn small ghost', onclick: async () => {
      try { await req('/api/app/household', { method: 'PATCH', body: { name: name.value } }); toast('saved'); await redo() } catch (e) { fail(e) }
    } }, 'Save'))))
  }
  const pick = h('select', { 'aria-label': 'who to share with', 'data-pid': 'household-pick' }, h('option', { value: '' }, 'Pick a friend'),
    ...friends.filter(f => !hh?.members.some(m => m.id === f.id)).map(f => h('option', { value: f.id }, f.displayName)))
  card.append(row(hh ? 'Add someone' : 'Share a porchlight', pending ? `asked ${pending.to.name}; waiting for their yes` : 'with a partner or housemates. They get a nudge to say yes. Your circles, location and settings stay your own.',
    h('span', { style: 'display:flex;gap:6px' }, pick, h('button', { class: 'btn small', onclick: async () => {
      if (!pick.value) return toast('pick a friend first')
      try { const r = await req('/api/app/household', { method: 'POST', body: { with: pick.value } }); toast(r.requested ? `asked ${r.requested.to.name}` : 'done'); await redo() } catch (e) { fail(e) }
    } }, 'Ask'))))
  return card
}

async function renderSettings() {
  const root = $('#s-settings'); root.replaceChildren()
  if (!isNative) perms = await browserPermissions()
  else perms = bridge.permissions() || perms
  const me = session.me
  const row = (title, sub, right, icon) => h('div', { class: 'row' }, icon && ico(icon), h('div', { class: 'lbl' }, h('b', {}, title), sub && h('span', {}, sub)), right)
  const status = (ok, onLabel = 'allowed', offLabel = 'not yet') => h('span', { class: 'small muted' }, h('i', { class: `dot ${ok ? 'on' : ok === false ? 'off' : ''}` }), ok ? onLabel : ok === false ? offLabel : 'unknown')
  const goBtn = (label, to) => h('button', { class: 'btn small ghost', onclick: () => show(to) }, label)

  // sources: the thing that makes everything else work (the people section below also needs /api/manage/me; re-render once it's here)
  if (manage) root.append(progressCard())
  else { const ph = h('div', { class: 'card progress' }, h('b', {}, 'Sources'), h('span', { class: 'arrow' }, '›'), h('div', { class: 'sub' }, 'loading…')); root.append(ph); loadManage().then(() => { if (current === 'settings') renderSettings() }).catch(() => { ph.querySelector('.sub').textContent = 'couldn\'t load'; ph.onclick = () => show('sources') }) }

  // me
  root.append(h('h2', {}, 'You'), h('div', { class: 'card' },
    row(me.displayName || '(unnamed)', null),
    row('Email', me.email ? 'for sign-in links on a new device' : 'so you can sign in on another device', me.email ? h('span', { class: 'small muted' }, me.email) : emailForm()),
    row('Sign in on another device', isIos() && !isStandalone() && !isNative ? 'such as opportune on your Home Screen: it has its own sign-in' : 'a one-time code for a phone, a laptop or the Home Screen app', h('button', { class: 'btn small ghost', onclick: openHandoffSheet }, 'Show a code')),
    row('Timezone', 'from this device; quiet hours and digests follow it', h('span', { class: 'small muted' }, me.tz)),
    storyRow(),
    row('Node', null, h('code', {}, new URL(me.nodeUrl || location.origin).host)),
    row('Delete my account', 'everything about you on this node, for good', h('button', { class: 'btn small ghost', 'data-pid': 'delete-account', onclick: openDeleteSheet }, 'Delete…'))))

  // permissions
  const permCard = h('div', { class: 'card' })
  if (isNative) {
    const p = perms || {}
    const ask = (label, fn) => h('button', { class: 'btn small ghost', onclick: () => { fn(); toast('answer the system prompt') } }, label)
    // notifications === false also covers "turned off in system settings"; requestNotifications() then opens that page
    const notif = p.notifications ? status(true) : h('span', { style: 'display:flex;align-items:center;gap:8px' }, h('span', { class: 'small muted' }, h('i', { class: 'dot off' }), 'off'), ask(p.notifications === false ? 'Open settings' : 'Allow', bridge.requestNotifications))
    permCard.append(
      row('Notifications', 'nudges as heads-up notifications with yes/veto', notif, 'bell'),
      row('Location', 'so it notices you\'re near a friend', p.location ? status(true) : ask('Allow', bridge.requestLocation), 'pin'),
      row('Background location', `"${platform === 'ios' ? 'Always' : 'all the time'}": the whole point, while the phone\'s in your pocket`, p.backgroundLocation ? status(true) : ask('Allow', bridge.requestLocation), 'pocket'),
      row('Physical activity', 'walking vs driving, so a drive-by isn\'t a drop-in', p.activity ? status(true) : ask('Allow', bridge.requestLocation), 'walk'),
      row('Share contacts', `names on guest lists get recognised. ${session.contactsSynced ? `${session.contactsSynced} synced.` : 'Synced daily, stays on your node.'}`,
        h('button', { class: 'toggle', role: 'switch', 'aria-checked': String(!!p.contacts), 'aria-label': 'share contacts', onclick: () => {
          if (p.contacts) { bridge.stopContacts(); toast('contacts sharing off'); perms = { ...p, contacts: false }; renderSettings() }
          else { bridge.requestContacts(); toast('answer the system prompt') }
        } }), 'people'),
      platform === 'ios'
        ? row('Push', 'no push in the iPhone app yet: nudges show when the app checks in, and through the channels under Where nudges reach you', h('button', { class: 'btn small ghost', onclick: () => $('#channels')?.scrollIntoView({ behavior: 'smooth' }) }, 'Channels'), 'push')
        : row('Push', null, status(session.pushBound, 'registered', 'waiting for the app to register'), 'push'))
  } else {
    permCard.append(
      row('Location (this browser)', 'one-off fixes for "set home" and "heading over"', perms?.location ? status(true) : h('button', { class: 'btn small ghost', onclick: async () => { try { await currentLocation(); renderSettings() } catch (e) { fail(e) } } }, 'Allow'), 'pin'),
      row('Background location', isIos() ? 'browsers can\'t. On iPhone, Overland or MapperWrapper can send it: see Sources.' : 'browsers can\'t. The Android app does it; on iPhone, Overland does. See Sources.', goBtn('Sources', 'sources'), 'pocket'),
      row('Push', 'notifications from this browser, or from opportune on your Home Screen', h('button', { class: 'btn small ghost', onclick: () => $('#channels')?.scrollIntoView({ behavior: 'smooth' }) }, 'Set up'), 'push'))
  }
  root.append(h('h2', {}, isNative ? 'Permissions' : 'This device'), permCard)

  // people
  const fs = manage?.friends || [], onF = fs.filter(f => !f.shadow)
  root.append(h('h2', {}, 'People'), h('div', { class: 'card' },
    row(onF.length ? `${onF.length} ${onF.length === 1 ? 'person' : 'people'}` : 'No one yet', onF.length ? 'circles, tiers, grants and notes' : 'invite someone to get started', goBtn('People', 'people')),
    row('Circles', (manage?.circles || []).map(c => c.name).join(' · ') || 'none yet', h('button', { class: 'btn small ghost', onclick: openCircleEditor }, 'Edit')),
    row('Invite a friend', 'a one-time link; when they accept, you two are connected', h('button', { class: 'btn small', onclick: openInviteSheet }, '+ Invite')),
    row('Party flyer & cards', 'one QR for a room full of people; everyone who scans it becomes your friend', h('a', { class: 'btn small ghost', href: '/app/print', style: 'text-decoration:none' }, 'Print'))))

  root.append(h('h2', {}, 'Household'), householdSettings(onF, row))

  // nudges
  root.append(h('h2', {}, 'Nudges'), h('div', { class: 'card' },
    row('Drop-in windows & quiet hours', 'when "open" applies by default; max nudges a day; digest time', goBtn('Open', 'windows')),
    row('Schedule', 'porchlight and call me on chosen days; from your calendar too', goBtn('Open', 'schedule')),
    row('The judge\'s calls', 'every nudge and every time it stayed quiet; rate them', goBtn('Review', 'review'))))

  // where nudges reach you (core/channels.js): order, on/off, link each channel. Filled in once /api/app/channels answers.
  const chCard = h('div', { class: 'card', 'data-pid': 'channels' }, h('span', { class: 'small muted' }, 'loading…'))
  root.append(h('h2', { id: 'channels' }, 'Where nudges reach you'), chCard)
  channelsCard(chCard, row).catch(e => chCard.replaceChildren(h('span', { class: 'small muted' }, `couldn't load: ${e.message}`)))

  // appearance
  const seg = h('div', { class: 'seg' }, ['system', 'dark', 'light'].map(v => h('button', { 'aria-pressed': String(themePref() === v), onclick: () => { ls.set('opportune.theme', v === 'system' ? null : v); applyTheme(); renderSettings() } }, v)))
  root.append(h('h2', {}, 'Appearance'), h('div', { class: 'card' }, seg))

  // sign out
  root.append(h('div', { class: 'card', style: 'margin-top:20px' },
    row('Sign out', isNative ? 'forgets this sign-in and stops sharing location from this phone' : 'forgets the token in this browser', h('button', { class: 'btn small ghost', onclick: signOut }, 'Sign out'))))
}
// ---------- Settings → Where nudges reach you ----------
// GET/PUT /api/app/channels. Nudges go to the first channel that works, in this order; an urgent one also goes to the next.
const isIos = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const isStandalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches
const iosVersion = () => { const m = navigator.userAgent.match(/OS (\d+)_(\d+)/); return m ? Number(m[1]) + Number(m[2]) / 100 : null }
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
const b64u = s => { const p = '='.repeat((4 - s.length % 4) % 4), b = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(b, c => c.charCodeAt(0)) }
async function currentPushSub() {
  if (!pushSupported()) return null
  const reg = await navigator.serviceWorker.getRegistration('/')
  return reg ? reg.pushManager.getSubscription() : null
}
// Ask for permission, subscribe this browser, and tell the node. Throws with a plain message.
async function enableWebPush(publicKey) {
  if (!pushSupported()) throw new Error(isIos() ? 'add opportune to your Home Screen first' : 'this browser can\'t do push notifications')
  const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' })
  await navigator.serviceWorker.ready
  const perm = await Notification.requestPermission()
  if (perm !== 'granted') throw new Error('notifications are blocked for this site; allow them in the browser\'s site settings')
  let sub = await reg.pushManager.getSubscription()
  const key = b64u(publicKey)
  if (sub && sub.options?.applicationServerKey && new Uint8Array(sub.options.applicationServerKey).join() !== key.join()) { await sub.unsubscribe(); sub = null }
  sub = sub || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
  await req('/api/app/webpush', { method: 'POST', body: { subscription: sub.toJSON() } })
}
async function disableWebPush() {
  const sub = await currentPushSub()
  if (!sub) return
  await req('/api/app/webpush', { method: 'DELETE', body: { endpoint: sub.endpoint } }).catch(() => {})
  await sub.unsubscribe().catch(() => {})
}
// On start: a browser that already has a subscription tells the node again (the node may have dropped a stale copy).
async function refreshWebPush() {
  try { const sub = await currentPushSub(); if (sub && Notification.permission === 'granted') await req('/api/app/webpush', { method: 'POST', body: { subscription: sub.toJSON() } }) } catch {}
}
// /app?nudge=<id>&act=<key>: a tap on a Web Push action button (web/sw.js). Answer it, then clean the address bar.
async function answerNudgeParam() {
  const u = new URL(location.href), id = u.searchParams.get('nudge'), act = u.searchParams.get('act')
  if (!id) return
  u.searchParams.delete('nudge'); u.searchParams.delete('act'); history.replaceState(null, '', u.pathname + u.search + u.hash)
  if (!act) return
  try { await ingest({ nudgeResponse: { nudgeId: id, key: act } }); toast('sent'); await refresh() } catch (e) { fail(e) }
}

async function channelsCard(card, row) {
  let data = await req('/api/app/channels')
  const pushSub = await currentPushSub().catch(() => null)
  const redraw = d => { data = d || data; draw() }
  const save = async body => { try { redraw(await req('/api/app/channels', { method: 'PUT', body })) } catch (e) { fail(e) } }
  const muted = t => h('span', { class: 'small muted' }, t)
  const btn = (label, fn, ghost = true) => h('button', { class: `btn small${ghost ? ' ghost' : ''}`, onclick: async e => { e.target.disabled = true; try { await fn() } catch (err) { fail(err) } finally { e.target.disabled = false } } }, label)
  const notSetUp = c => `not set up on this node yet${c.missing?.length ? ` (missing ${c.missing.join(', ')})` : ''}`
  const test = id => btn('Test', async () => { await req(`/api/app/channels/${id}/test`, { method: 'POST' }); toast('sent a test') })
  const unlink = (id, what) => btn('Unlink', async () => { if (!confirm(`Stop nudges in ${what}?`)) return; redraw(await req(`/api/app/channels/${id}`, { method: 'DELETE' })); toast(`${what} unlinked`) })

  function controls(c) {
    if (c.id === 'fcm') return c.linked ? [muted(c.detail || 'linked')] : [platform === 'ios' || isIos() ? muted('Android only') : btn('Get it', () => bridge.openExternal(`${location.origin}/get`))]
    if (c.id === 'webpush') {
      if (!c.ready) return [muted(notSetUp(c))]
      if (isNative) return [muted(c.linked ? c.detail : 'from a browser, not in the app')]
      if (isIos() && !isStandalone()) return [btn('How', openHomeScreenGuide, false)]
      if (!pushSupported()) return [muted('this browser can\'t')]
      if (pushSub) return [test('webpush'), btn('Turn off here', async () => { await disableWebPush(); toast('off on this device'); redraw(await req('/api/app/channels')) })]
      return [btn('Turn on here', async () => { await enableWebPush(data.webpush.publicKey); toast('on for this device'); renderSettings() }, false)]
    }
    if (c.id === 'whatsapp') {
      if (!c.ready) return [muted(notSetUp(c))]
      if (c.linked) return [test('whatsapp'), unlink('whatsapp', 'WhatsApp')]
      return [btn('Link', openWhatsAppLink, false)]
    }
    if (c.id === 'telegram') {
      if (!c.ready) return [muted('no bot on this node')]
      if (c.linked) return [test('telegram'), unlink('telegram', 'Telegram')]
      const link = data.telegramLink || session.telegramLink || ls.get('opportune.telegramLink')
      return link ? [btn('Link', () => bridge.openExternal(link), false)] : [muted('not linked')]
    }
    if (c.id === 'email') return [muted(c.linked ? c.detail : c.ready ? 'add your email under You' : 'email is off on this node')]
    return [muted(c.ready ? (c.linked ? 'linked' : 'not linked') : notSetUp(c))]
  }
  function sub(c) {
    if (c.id === 'webpush') {
      if (isIos() && !isStandalone() && !isNative) return iosVersion() && iosVersion() < 16.4 ? 'on iPhone this needs iOS 16.4 or later, from the Home Screen' : 'on iPhone: add opportune to your Home Screen, then turn it on there'
      return c.linked ? `${c.detail}${pushSub ? ', this one included' : ''}` : 'no app needed'
    }
    if (c.id === 'whatsapp') return c.linked ? `${c.detail}: buttons to answer; send "stop" to turn off` : 'nudges with buttons to answer'
    if (c.id === 'telegram') return c.linked ? `${c.detail ? `${c.detail}: ` : ''}nudges, and chat with your agent` : 'nudges, and chat with your agent'
    if (c.id === 'email') return 'the last resort: plain mail, answer in the app'
    if (c.id === 'fcm') return 'heads-up notifications with buttons'
    return null
  }
  function draw() {
    const list = data.channels.filter(c => !c.absent)
    const move = (i, d) => { const ids = list.map(c => c.id); [ids[i], ids[i + d]] = [ids[i + d], ids[i]]; save({ order: ids }) }
    const toggle = c => h('button', { class: 'toggle', role: 'switch', 'aria-checked': String(c.on), 'aria-label': `nudges by ${c.name}`, onclick: () => save({ off: c.on ? [...data.channels.filter(x => !x.on).map(x => x.id), c.id] : data.channels.filter(x => !x.on && x.id !== c.id).map(x => x.id) }) })
    const arrows = i => h('span', { class: 'ch-move' },
      h('button', { class: 'btn small ghost', 'aria-label': 'earlier', disabled: i === 0 || null, onclick: () => move(i, -1) }, '↑'),
      h('button', { class: 'btn small ghost', 'aria-label': 'later', disabled: i === list.length - 1 || null, onclick: () => move(i, 1) }, '↓'))
    card.replaceChildren(
      h('p', { class: 'small muted', style: 'margin:0 0 4px' }, 'A nudge goes to the first one here that works. Turn one off to skip it.'),
      ...list.map((c, i) => h('div', { class: `ch-row${c.on ? '' : ' off'}`, 'data-pid': `channel-${c.id}` },
        h('span', { class: 'ch-n' }, String(i + 1)),
        h('div', { class: 'lbl' }, h('b', {}, c.name), sub(c) && h('span', {}, sub(c))),
        toggle(c),
        h('div', { class: 'ch-ctl' }, ...controls(c), h('span', { class: 'grow' }), arrows(i)))),
      row('Urgent nudges', 'also go to the next channel in the list', h('button', { class: 'toggle', role: 'switch', 'aria-checked': String(data.urgentTwo), 'aria-label': 'urgent nudges to two channels', onclick: () => save({ urgentTwo: !data.urgentTwo }) })))
  }
  async function openWhatsAppLink() {
    const r = await req('/api/app/whatsapp/link', { method: 'POST' })
    const msg = `link ${r.code}`
    openSheet(h('h3', {}, 'Link WhatsApp'),
      h('p', { class: 'small muted', style: 'margin:0' }, 'Send one message from your WhatsApp. It proves the number is yours. You can send "stop" at any time to turn it off.'),
      r.url ? h('a', { class: 'btn block', href: r.url, target: '_blank', rel: 'noopener', onclick: e => { if (isNative) { e.preventDefault(); bridge.openExternal(r.url) } } }, 'Open WhatsApp and send') : null,
      h('div', { class: 'lbl' }, r.url ? 'Or send this message' : `Send this message to opportune on WhatsApp${r.number ? ` (${r.number})` : ''}`), copyRow(msg),
      h('p', { class: 'small muted' }, 'The code works for 30 minutes. When it arrives, WhatsApp shows up here as linked.'),
      h('div', { class: 'foot' }, h('button', { class: 'btn ghost small', onclick: async () => { closeSheet(); redraw(await req('/api/app/channels')) } }, 'Done')))
  }
  draw()
}

// iPhone: Web Push works only from a Home Screen install (iOS 16.4+). A short guide with the Share icon drawn in.
function openHomeScreenGuide() {
  const share = '<svg viewBox="0 0 24 24" width="18" height="18" style="vertical-align:-3px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round"><path d="M12 3v12"/><path d="M8 7l4-4 4 4"/><path d="M6 11H5v10h14V11h-1"/></svg>'
  const v = iosVersion()
  const step = (n, html) => h('li', { html: `<b>${n}.</b> ${html}` })
  openSheet(h('h3', {}, 'Get notifications on iPhone'),
    h('p', { class: 'small muted', style: 'margin:0' }, 'iPhone shows notifications from a website only after you add it to your Home Screen.'),
    v && v < 16.4 ? h('p', { class: 'small', style: 'color:var(--ember)' }, `This iPhone has iOS ${Math.floor(v)}.${Math.round((v % 1) * 100)}. You need iOS 16.4 or later: update in Settings → General → Software Update.`) : null,
    h('ol', { class: 'guide' },
      step(1, 'Open this page in <b>Safari</b>.'),
      step(2, `Tap the Share button ${share} in the toolbar.`),
      step(3, 'Scroll down and tap <b>Add to Home Screen</b>, then <b>Add</b>.'),
      step(4, 'Open <b>opportune</b> from your Home Screen. It has its own sign-in: tap <b>I\'m signed in somewhere else</b> and paste this code.'),
      handoffBox(),
      step(5, 'In opportune, go to Settings → Where nudges reach you, and tap <b>Turn on here</b>. Tap <b>Allow</b>.')),
    h('div', { class: 'foot' }, h('button', { class: 'btn ghost small', onclick: closeSheet }, 'Got it')))
}

// Sign-in hand-off (POST /api/app/handoff): a one-time code, 10 minutes, that another device's sign-in takes ("I'm signed in
// somewhere else"). Made on a tap, not on open, so a code exists only when someone asks for one. Tap the code to copy it.
function handoffBox() {
  const box = h('div', { class: 'handoff' })
  const make = async () => {
    box.replaceChildren(h('span', { class: 'small muted' }, 'Making a code…'))
    try {
      const r = await req('/api/app/handoff', { method: 'POST' })
      const code = h('button', { class: 'handoff-code', 'aria-label': `sign-in code ${r.code.split('').join(' ')}, tap to copy`, onclick: async () => { try { await navigator.clipboard.writeText(r.code); toast('copied') } catch { toast('select it and copy') } } }, r.code)
      box.replaceChildren(code, h('span', { class: 'small muted' }, 'Tap it to copy. It works once, for 10 minutes. ', h('button', { class: 'link', onclick: make }, 'New code')))
    } catch (e) { box.replaceChildren(h('span', { class: 'small', style: 'color:var(--ember)' }, e.message), h('button', { class: 'btn small ghost', onclick: make }, 'Try again')) }
  }
  box.append(h('button', { class: 'btn small', onclick: make }, 'Show my sign-in code'))
  return box
}
function openHandoffSheet() {
  openSheet(h('h3', {}, 'Sign in on another device'),
    h('p', { class: 'small muted', style: 'margin:0' }, 'On the other device, open opportune and tap ', h('b', {}, 'I\'m signed in somewhere else'), '. Then type or paste this code. Anyone with the code can sign in as you, so do not send it to anyone.'),
    handoffBox(),
    h('div', { class: 'foot' }, h('button', { class: 'btn ghost small', onclick: closeSheet }, 'Done')))
}

// Settings → You → Delete my account: POST /api/app/me/delete { confirm: my name } (web/erase.js, core/erase.js).
// The confirm step: the button stays off until the person types their name (no name on the account: the word "delete").
function openDeleteSheet() {
  const word = (session.me.displayName || '').trim() || 'delete'
  const flat = s => s.trim().replace(/\s+/g, ' ').toLowerCase()
  const input = h('input', { type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: word, 'aria-label': `type ${word} to confirm`, 'data-pid': 'delete-confirm' })
  const btn = h('button', { class: 'btn block', disabled: true, 'data-pid': 'delete-go', onclick: async () => {
    btn.disabled = true; btn.textContent = 'Deleting…'
    try {
      const r = await req('/api/app/me/delete', { method: 'POST', body: { confirm: input.value } })
      try { await (await currentPushSub())?.unsubscribe() } catch {}   // this browser stops being a place for nudges
      closeSheet()
      ss.set(OPJACK_KEY, null)
      const missed = (r.nodes || []).filter(n => !n.ok).map(n => { try { return new URL(n.node).host } catch { return n.node } })
      signOut(`Your account is deleted.${missed.length ? ` One thing is left: ${missed.join(', ')} could not be reached, so ${missed.length > 1 ? 'those nodes still have' : 'that node still has'} your name on a friend's list. Ask your friend there to remove you.` : ''}`)
    } catch (e) { fail(e); btn.disabled = !same(); btn.textContent = 'Delete my account for good' }
  } }, 'Delete my account for good')
  const same = () => flat(input.value) === flat(word)
  input.addEventListener('input', () => { btn.disabled = !same() })
  openSheet(h('h3', {}, 'Delete my account'),
    h('p', { class: 'small', style: 'margin:0' }, 'This deletes everything about you on this node: your sources and what they brought in, their passwords and tokens, your friends list and circles, your place on your friends\' lists, your nudges, your chat with your agent, and the records of the AI model. opportune also gives its Google permission back to Google. It can\'t be undone.'),
    h('p', { class: 'small muted', style: 'margin:8px 0 0' }, 'Your friends are not told. If a friend\'s own contacts or guest lists have you in them, that friend can still see you as "not on opportune", as they would see anyone. ', h('a', { href: '/privacy#delete', target: '_blank', rel: 'noopener' }, 'What is deleted, and what is not')),
    h('label', { class: 'small', style: 'display:block;margin:12px 0 4px' }, 'To confirm, type ', h('b', {}, word)),
    input, btn,
    h('div', { class: 'foot' }, h('button', { class: 'btn ghost small', onclick: closeSheet }, 'Keep my account')))
}

// Settings → You → "What you're generally up for": state.me.story, plain text friends and agents read. ingest({ story }); '' clears.
const STORY_HINT = 'Usually free weeknights after 8, love a walk, hate phone calls…'
function storyRow() {
  const story = state?.me?.story || ''
  const sub = h('span', { class: story ? 'story' : 'story muted' }, story || STORY_HINT)
  return h('div', { class: 'row', role: 'button', tabindex: '0', style: 'cursor:pointer', onclick: openStorySheet, onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openStorySheet() } } },
    h('div', { class: 'lbl' }, h('b', {}, 'What you\'re generally up for'), sub), h('span', { class: 'arrow muted' }, '›'))
}
function openStorySheet() {
  const ta = h('textarea', { rows: 5, maxlength: 2000, placeholder: STORY_HINT, 'aria-label': 'what you\'re generally up for' })
  ta.value = state?.me?.story || ''
  const btn = h('button', { class: 'btn block', onclick: async () => {
    btn.disabled = true
    try { await ingest({ story: ta.value.trim() }); closeSheet(); toast('saved'); await refresh(); if (current === 'settings') renderSettings() } catch (e) { fail(e); btn.disabled = false }
  } }, 'Save')
  openSheet(h('h3', {}, 'What you\'re generally up for'), h('p', { class: 'small muted', style: 'margin:0' }, 'Plain text, in your words: when you\'re usually free, what you\'re up for, what you\'d rather not. Friends can read it, and your agent weighs it.'),
    h('div', { class: 'lbl' }, 'Your story'), ta, btn,
    h('div', { class: 'foot' }, h('button', { class: 'btn ghost small', onclick: closeSheet }, 'Cancel')))
  setTimeout(() => ta.focus(), 50)
}
// Settings → You → Email: POST /api/app/email { email } sends a verification link; the address shows once it's confirmed.
function emailForm() {
  const inp = h('input', { type: 'email', placeholder: 'you@example.com', autocomplete: 'email', inputmode: 'email', 'aria-label': 'email', style: 'min-height:40px;padding:6px 12px;border-radius:10px' })
  const btn = h('button', { class: 'btn small ghost', onclick: async () => {
    const v = inp.value.trim()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return toast('that doesn\'t look like an email address')
    btn.disabled = true
    try { await req('/api/app/email', { method: 'POST', body: { email: v } }); toast(`check ${v} for a verification link`) }
    catch (e) { toast(e.status === 404 ? 'email sign-in isn\'t set up on this node yet' : e.message) } finally { btn.disabled = false }
  } }, 'Add')
  return h('div', { style: 'display:flex;gap:6px;align-items:center;max-width:60%' }, inp, btn)
}
// Small line icons for settings rows, same stroke style as the tab bar.
const ICONS = {
  bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  pin: '<path d="M12 21s-6-5.5-6-11a6 6 0 0 1 12 0c0 5.5-6 11-6 11z"/><circle cx="12" cy="10" r="2.2"/>',
  pocket: '<rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M10 18h4"/><path d="M12 7.5s-2 2-2 3.6a2 2 0 0 0 4 0c0-1.6-2-3.6-2-3.6z"/>',
  walk: '<circle cx="13" cy="4.5" r="1.8"/><path d="M10 21l2-6-2-2 1-5 3 1 2 3"/><path d="M11 8l-3 3 1 3"/><path d="M14 13l2 2 1 6"/>',
  people: '<circle cx="9" cy="8" r="3"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><circle cx="17" cy="9" r="2.2"/><path d="M15.5 19a4.5 4.5 0 0 1 5.5-4"/>',
  push: '<path d="M4 12a8 8 0 0 1 16 0"/><path d="M7 12a5 5 0 0 1 10 0"/><circle cx="12" cy="12" r="1.5"/><path d="M12 13.5V21"/>',
}
const ico = name => h('span', { class: 'ico', 'aria-hidden': 'true', html: `<svg viewBox="0 0 24 24">${ICONS[name] || ''}</svg>` })
function copyRow(text) {
  return h('div', { class: 'copy' }, h('code', {}, text), h('button', { class: 'btn small ghost', onclick: async () => { try { await navigator.clipboard.writeText(text); toast('copied') } catch { toast('long-press to copy') } } }, 'Copy'))
}
function signOut(msg) {
  if (!msg && !confirm('Sign out on this device?')) return
  if (!msg) ss.set(OPJACK_KEY, null)   // signing out on purpose drops a half-finished opjack hand-off; a stale link (msg) keeps it for the next sign-in
  for (const k of [KEY, 'opportune.telegramLink', 'opportune.hello', 'opportune.porch.total']) ls.set(k, null)
  ls.set('opportune.signedOut', '1')
  token = null; session = null; state = null; manage = null; extraNudges = []
  clearInterval(refreshT)
  if (isNative) bridge.signOut()   // clears the ingest URL and stops the location service
  history.replaceState(null, '', location.pathname)
  renderOnboard(msg)
}

// ======================================================================
// Boot
// ======================================================================
async function refresh() {
  try {
    const s = await req('/api/app/state')
    state = s
    extraNudges = extraNudges.filter(x => !s.nudges.some(n => n.id === x.id))
    $('#who').replaceChildren(...(s.me.avatarUrl ? [h('img', { src: s.me.avatarUrl, alt: '', width: 22, height: 22, referrerpolicy: 'no-referrer', style: 'border-radius:50%;vertical-align:middle;margin-right:6px' })] : []), s.me.name || '')
    if (manage) loadManage().catch(() => {})   // keep source status / people fresh for the next time those screens open
    renderHome(); renderNudges()
  } catch (e) {
    if (e.status === 401) return signOut('That link isn\'t valid any more. Sign in again.')
    if (!state) throw e
    toast('offline? couldn\'t refresh')
  }
}
async function start() {
  session = await req('/api/app/session', { method: 'POST', body: { device: bridge.deviceInfo(), tz: deviceTz() } })
  if (isNative && !bridge.ingestUrl()) bridge.setIngestUrl(session.ingestUrl)
  perms = isNative ? bridge.permissions() : await browserPermissions()
  loadManage().then(() => { if (state && current === 'home') renderHome() }).catch(() => {})   // the sources progress card on Home
  await refresh()
  $('#tabbar').hidden = false
  show(tabFromHash())
  clearInterval(refreshT); refreshT = setInterval(() => { if (document.visibilityState === 'visible') refresh().catch(() => {}) }, 60e3)
  await finishOpjack()
  refreshWebPush()
  checkAppUpdate()
}

// Android shell: is a newer APK out on this node (GET /app/android/latest, web/get.js)? Home shows a banner until it is
// installed or the person closes it for that version. The shell's versionCode comes from getDeviceInfo().
// Asked at start, and again when the app comes back to the front (at most once an hour): the shell can stay open for days.
let appUpdateAt = 0
async function checkAppUpdate() {
  if (!isNative || platform !== 'android') return
  const have = Number(bridge.deviceInfo()?.versionCode)
  if (!have) return
  appUpdateAt = Date.now()
  try {
    const latest = await latestApk()
    if (latest && Number(latest.versionCode) > have) { appUpdate = latest; if (current === 'home') renderHome() }
  } catch {}
}
// The APK is for signed-in people: the node answers with a download link that works for half an hour (web/get.js).
async function latestApk() {
  const r = await fetch('/app/android/latest', { cache: 'no-store', headers: token ? { 'x-manage-token': token } : {} })
  return r.status === 200 ? r.json() : null
}
// The tap on "Download it" can come hours after the check, so it asks for a fresh link, then opens it in the browser.
async function openAppUpdate() {
  let url = appUpdate?.url
  try { url = (await latestApk())?.url || url } catch {}
  if (url) bridge.openExternal(url)
}

// Signed in and opened someone's invite (a party QR, a link a friend sent): connect us instead of showing onboarding.
async function acceptInviteParam() {
  const u = new URL(location.href), code = (u.searchParams.get('invite') || '').trim()
  if (!code) return
  u.searchParams.delete('invite'); history.replaceState(null, '', u.pathname + u.search + u.hash)
  try {
    const r = await req('/api/app/invites/accept', { method: 'POST', body: { code } })
    toast(`You and ${r.inviter.name} are connected.`)
    if (manage) loadManage().catch(() => {})
    refresh().catch(() => {})
  } catch (e) { toast(e.message) }
}

function readToken() {
  const u = new URL(location.href)
  let t = u.searchParams.get('token')
  if (t) { ls.set(KEY, t); ls.set('opportune.signedOut', null); u.searchParams.delete('token'); history.replaceState(null, '', u.pathname + u.search + u.hash) }
  else t = ls.get(KEY)
  if (!t && isNative && !ls.get('opportune.signedOut')) { const iu = bridge.ingestUrl(); if (iu) { t = iu.split('/').pop(); ls.set(KEY, t) } }
  return t || null
}

applyTheme()
opjackHandoff()
googleReturn()
const claimCode = new URL(location.href).searchParams.get('claim')
if (claimCode) {
  // a sign-in link (email) or a code someone pasted into the URL: claim it, then carry on as that person
  const u = new URL(location.href); u.searchParams.delete('claim'); history.replaceState(null, '', u.pathname + u.search + u.hash)
  try { await claim(claimCode.trim()) } catch (e) { renderOnboard(e.status === 404 ? 'That sign-in link has been used or expired. Ask for a fresh one.' : e.message) }
} else {
  token = readToken()
  if (!token) renderOnboard()
  else {
    try { await start(); await acceptInviteParam(); await answerNudgeParam(); googleWriteReturn() } catch (e) {
      if (e.status === 401) signOut('That link isn\'t valid any more. Sign in again.')
      else { $('#s-onboard').hidden = false; $('#s-onboard').replaceChildren(h('div', { class: 'gate' }, h('h1', {}, 'Couldn\'t reach your node'), h('p', { class: 'muted' }, e.message), h('button', { class: 'btn', onclick: () => location.reload() }, 'Try again'))) }
    }
  }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && state) refresh().then(() => { if (current === 'map') renderMap() }).catch(() => {}) })
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && state && Date.now() - appUpdateAt > 3600e3) checkAppUpdate() })
// foreground, or a nudge answered from a notification action while we're open: state + nudges again
onResume(() => { if (state) refresh().then(() => { if (current === 'map') renderMap() }).catch(() => {}) })
