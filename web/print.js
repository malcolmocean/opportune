// Print a party link: a one-page flyer or a sheet of 10 business cards, each with a QR that makes
// whoever scans it my friend (POST /api/app/party-links; multi-use invites in core/people.js).
// Signed in the same way as /app: ?token= or the token /app already keeps in localStorage.

// ---------- tiny helpers (same shape as web/app.js) ----------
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
const SVG = 'http://www.w3.org/2000/svg'
const svg = (tag, attrs = {}, ...kids) => { const el = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); el.append(...kids); return el }
const fmtDate = iso => new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric', year: new Date(iso).getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined })
const shortUrl = u => u.replace(/^https?:\/\//, '')

let token = null
async function req(url, { method = 'GET', body } = {}) {
  const r = await fetch(url, { method, headers: { 'x-manage-token': token, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
  const data = await r.json().catch(() => ({}))
  if (!r.ok) throw Object.assign(new Error(data.error || r.statusText || `http ${r.status}`), { status: r.status })
  return data
}

// ---------- state ----------
const PREFS = 'opportune.print'
const LINK_DEFAULTS = { flyer: { label: 'party', days: 7 }, cards: { label: 'cards', days: 365 } }
const TIER_HINT = {
  acquaintance: 'they can ask if you\'re free',
  friend: 'they can ask if you\'re free, ask to drop by, and ask where you are',
  trusted: 'all of that, plus your live location and plans',
}
let me = null          // { name }
let links = []         // GET /api/app/party-links
let circles = []       // GET /api/manage/circles: which of my circles joiners land in (private; never printed)
let prefs = { mode: 'flyer', ink: 'bw', code: null, flyer: {}, cards: {} }
try { prefs = { ...prefs, ...JSON.parse(ls.get(PREFS) || '{}') } } catch {}
const save = () => ls.set(PREFS, JSON.stringify(prefs))
const link = () => links.find(l => l.code === prefs.code) || null

const first = () => (me?.name || 'me').split(/\s+/)[0]
const defaults = () => ({
  flyer: {
    headline: `Run into ${first()} more often.`,
    body: `Scan to join me on opportune. It notices when hanging out would be cheap (you're a block from my place and my porchlight's on, we're headed to the same thing, we're both free Thursday) and nudges us both.\nOnly people who opt in to each other. Nothing public.`,
    event: link()?.label || '',
  },
  cards: {
    name: me?.name || '',
    tag: 'Let\'s run into each other more often.\nScan to connect on opportune.',
    extra: '',
  },
})
const text = (mode, key) => prefs[mode][key]?.trim() || defaults()[mode][key]

// ---------- the printed pieces ----------
const fork = size => svg('svg', { class: 'fork', width: size, height: size * 4 / 3, viewBox: '0 0 24 32', 'aria-hidden': 'true' },
  svg('path', { d: 'M6.5 3v11.5a5.5 5.5 0 0 0 11 0V3M12 20v5', 'stroke-width': '2.6', 'stroke-linecap': 'round' }),
  svg('circle', { cx: '12', cy: '27.6', r: '2.3', 'stroke-width': '2.2' }))
const icon = px => h('img', { class: 'icon', src: '/web/icon.png', width: px, height: px, alt: '' })   // color ink only; b&w uses the line fork
const qr = l => (l.qrSvg ? h('div', { class: 'qr', html: l.qrSvg }) : h('div', { class: 'qr placeholder' }, h('span', {}, 'your QR appears once you make a link')))
// what a scan makes the two of you, in words that can sit on a card; the sheet's data-tier colors the rules in color mode
const TIER_WORD = { acquaintance: 'acquaintances', friend: 'friends', trusted: 'close friends' }
// what the sheet shows before a link exists: same layout, dashed QR box, so the page is never a blank sheet
const SAMPLE = { url: `${location.origin}/i/…`, expiresAt: new Date(Date.now() + 7 * 864e5).toISOString(), qrSvg: null, tier: 'friend' }

function flyer(l) {
  const ev = text('flyer', 'event')
  return h('div', { class: 'flyer' },
    h('div', { class: 'brand' }, h('span', {}, icon(26), fork(18), 'opportune'), ev ? h('span', { class: 'event' }, ev) : null),
    h('div', { class: 'rule' }),
    h('h1', {}, text('flyer', 'headline')),
    h('p', { class: 'body' }, text('flyer', 'body')),
    qr(l),
    h('div', { class: 'url' }, shortUrl(l.url)),
    h('div', { class: 'steps' }, h('span', {}, h('b', {}, '1'), 'Scan'), h('span', {}, h('b', {}, '2'), 'Pick a name'), h('span', {}, h('b', {}, '3'), `You and ${first()} are connected`)),
    h('div', { class: 'foot' }, h('span', {}, 'Already on opportune? Same code, it just connects you.'), h('span', {}, `scanning makes us ${TIER_WORD[l.tier]} · works until ${fmtDate(l.expiresAt)}`)))
}

function cards(l) {
  const one = () => h('div', { class: 'card' },
    h('div', { class: 'side' },
      h('div', { class: 'name' }, text('cards', 'name')),
      h('div', { class: 'rule' }),
      h('div', { class: 'tag' }, text('cards', 'tag')),
      text('cards', 'extra') ? h('div', { class: 'extra' }, text('cards', 'extra')) : null,
      h('div', { class: 'brand' }, icon(14), fork(10), 'opportune')),
    h('div', { class: 'qrcol' }, qr(l), h('div', { class: 'scan' }, `scan · ${TIER_WORD[l.tier]}`)))
  const marks = []
  const mark = (x, y, w, hgt) => marks.push(h('div', { class: 'crop', style: `left:${x}in;top:${y}in;width:${w}in;height:${hgt}in` }))
  for (const x of [0.75, 4.25, 7.75]) { mark(x - 0.0035, 0.15, 0.007, 0.25); mark(x - 0.0035, 10.6, 0.007, 0.25) }
  for (let r = 0; r <= 5; r++) { const y = 0.5 + r * 2; mark(0.25, y - 0.0035, 0.35, 0.007); mark(7.9, y - 0.0035, 0.35, 0.007) }
  return [h('div', { class: 'cards' }, Array.from({ length: 10 }, one)), ...marks]
}

// ---------- controls ----------
function seg(options, value, onpick) {
  return h('div', { class: 'seg', role: 'group' }, options.map(([v, label]) =>
    h('button', { type: 'button', 'aria-pressed': String(v === value), onclick: () => onpick(v) }, label)))
}
function field(mode, key, label, { area = false } = {}) {
  const attrs = { placeholder: defaults()[mode][key], oninput: e => { prefs[mode][key] = e.target.value; save(); renderSheet() } }
  const el = area ? h('textarea', attrs) : h('input', { type: 'text', ...attrs })
  el.value = prefs[mode][key] || ''
  return h('label', {}, label, el)
}

function newLinkForm() {
  const d = LINK_DEFAULTS[prefs.mode]
  const label = h('input', { type: 'text', value: d.label, maxlength: 60 })
  const days = h('select', {}, [[1, 'a day'], [7, 'a week'], [30, 'a month'], [365, 'a year']].map(([n, t]) => h('option', { value: n, selected: n === d.days }, t)))
  const tier = h('select', {}, ['acquaintance', 'friend', 'trusted'].map(t => h('option', { value: t, selected: t === 'friend' }, t)))
  const hint = h('p', { class: 'hint' }, `Everyone who joins: ${TIER_HINT.friend}. Change it per person later.`)
  tier.addEventListener('change', () => { hint.textContent = `Everyone who joins: ${TIER_HINT[tier.value]}. Change it per person later.` })
  const circle = h('select', {}, circles.map(c => h('option', { value: c.id, selected: c.isDefault }, c.name)))
  const err = h('div', { class: 'err' })
  const go = h('button', { class: 'btn', type: 'button', onclick: async () => {
    go.disabled = true; err.textContent = ''
    try {
      const l = await req('/api/app/party-links', { method: 'POST', body: { label: label.value, days: Number(days.value), tier: tier.value, ...(circle.value ? { circle: circle.value } : {}) } })
      links.unshift(l); prefs.code = l.code; save(); render()
    } catch (e) { err.textContent = e.message; go.disabled = false }
  } }, 'Make link')
  return h('div', { class: 'newlink' },
    h('p', { class: 'hint', style: 'margin:0 0 4px' }, h('b', { style: 'color:var(--ink)' }, 'Make a link.'), ' One QR, many people. The name is for you: it shows who joined through it, and you can turn it off later.'),
    h('label', {}, 'Name it', label),
    h('div', { class: 'row2' }, h('label', {}, 'Works for', days), h('label', {}, 'Joiners are', tier)),
    hint,
    circles.length ? h('label', {}, 'Joiners go in my circle (only I see it)', circle) : null,
    err, go)
}

function renderControls() {
  const l = link()
  const pick = h('select', { onchange: e => { prefs.code = e.target.value || null; save(); render() } },
    links.map(x => h('option', { value: x.code, selected: x.code === prefs.code }, `${x.label} · ${TIER_WORD[x.tier]} · ${x.uses} joined · until ${fmtDate(x.expiresAt)}`)),
    h('option', { value: '', selected: !l }, '+ New link…'))
  const revoke = l ? h('button', { class: 'btn ghost', type: 'button', onclick: async () => {
    if (!confirm(`Stop "${l.label}" working? Printed copies will show "used or expired".`)) return
    try { await req(`/api/app/party-links/${encodeURIComponent(l.code)}`, { method: 'DELETE' }); links = links.filter(x => x.code !== l.code); prefs.code = links[0]?.code || null; save(); render() } catch (e) { alert(e.message) }
  } }, 'Turn this link off') : null

  const words = prefs.mode === 'flyer'
    ? [field('flyer', 'headline', 'Headline'), field('flyer', 'body', 'Blurb', { area: true }), field('flyer', 'event', 'Event (top right)')]
    : [field('cards', 'name', 'Name'), field('cards', 'tag', 'Line', { area: true }), field('cards', 'extra', 'Extra line (site, handle, email)')]

  return h('aside', { class: 'controls' },
    h('h1', {}, h('a', { href: '/app#people' }, '← app'), 'Print a QR'),
    h('p', { class: 'hint', style: 'font-size:14px' }, 'Everyone who scans it joins opportune (or connects, if they\'re already on it) as your friend.'),
    h('section', {}, h('h2', {}, 'What'), seg([['flyer', 'Party flyer'], ['cards', 'Business cards']], prefs.mode, v => { prefs.mode = v; save(); render() })),
    h('section', {}, h('h2', {}, 'Ink'), seg([['bw', 'Black & white'], ['color', 'Color']], prefs.ink, v => { prefs.ink = v; save(); render() })),
    h('section', {}, h('h2', {}, 'Link'), pick,
      l ? h('p', { class: 'hint' }, `${shortUrl(l.url)} · scanning makes you ${TIER_WORD[l.tier]}${l.circleId && circles.find(c => c.id === l.circleId) ? ` · joiners go in ${circles.find(c => c.id === l.circleId).name}` : ''} · ${l.maxUses - l.uses} uses left`) : newLinkForm(),
      l ? h('p', { class: 'hint' }, l.joiners.length ? `${l.joiners.length} joined through it: ${l.joiners.map(j => j.name).join(', ')}` : 'No one has joined through it yet.') : null,
      l && prefs.mode === 'cards' && new Date(l.expiresAt) - Date.now() < 60 * 864e5 ? h('p', { class: 'err' }, `Cards outlive parties: this link stops working ${fmtDate(l.expiresAt)}. Make a year-long one for cards.`) : null,
      revoke),
    l ? h('section', {}, h('h2', {}, 'Words'), words) : null,
    l ? h('button', { class: 'btn', type: 'button', onclick: async () => { await document.fonts.ready; print() } }, 'Print') : null,
    l ? h('p', { class: 'hint' }, prefs.mode === 'cards'
      ? 'Letter paper, scale 100% ("Actual size"), no margins. Lines up with Avery 8371/5371 card sheets; on plain cardstock, cut along the corner marks.'
      : 'Letter paper, scale 100% ("Actual size"). Turn off headers and footers if your browser adds them.') : null)
}

function renderSheet() {
  const sheet = $('#sheet'), l = link()
  if (!sheet) return
  sheet.dataset.ink = prefs.ink
  sheet.dataset.tier = l?.tier || 'friend'
  sheet.classList.toggle('sample', !l)
  const src = l || SAMPLE
  sheet.replaceChildren(...(prefs.mode === 'flyer' ? [flyer(src)] : cards(src)))
  fit()
}
function fit() {
  const sheet = $('#sheet'), stage = $('.stage')
  if (!sheet || !stage) return
  const avail = stage.clientWidth - 32
  sheet.style.setProperty('--z', String(Math.min(1, avail / (8.5 * 96))))
}

function render() {
  if (prefs.code && !link()) prefs.code = null
  $('#root').replaceChildren(h('div', { class: 'wrap' }, renderControls(), h('div', { class: 'stage' }, h('div', { class: 'sheet', id: 'sheet' }))))
  renderSheet()
}

// ---------- boot ----------
function readToken() {
  const u = new URL(location.href)
  let t = u.searchParams.get('token')
  if (t) { ls.set('opportune.token', t); u.searchParams.delete('token'); history.replaceState(null, '', u.pathname + u.search + u.hash) }
  else t = ls.get('opportune.token')
  return t || null
}
const gate = (title, msg) => $('#root').replaceChildren(h('div', { class: 'gate' }, h('h1', {}, title), h('p', {}, msg, ' ', h('a', { href: '/app' }, 'Open the app'), '.')))

token = readToken()
if (!token) gate('Sign in first', 'This page uses the same sign-in as the app.')
else {
  try {
    const [state, pl, cs] = await Promise.all([req('/api/app/state'), req('/api/app/party-links?kind=print'), req('/api/manage/circles').catch(() => ({ circles: [] }))])   // the app's phone QR links are not for printing
    me = { name: state.me.name }
    links = pl.links
    circles = cs.circles || []
    if (!prefs.code && links.length) prefs.code = links[0].code
    render()
    addEventListener('resize', fit)
  } catch (e) {
    gate(e.status === 401 ? 'Sign in again' : 'Couldn\'t reach your node', e.status === 401 ? 'That sign-in isn\'t valid any more.' : e.message)
  }
}
