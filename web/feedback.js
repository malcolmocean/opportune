// The feedback mark in the top-right corner, same as laserchat's. Tapping it first grabs a screenshot of the
// screen as it is, then opens a sheet hanging from the top: the screenshot (× drops it), a box, send. Reports go
// to /api/feedback (web/feedback-api.js) with the screen, recent screens and viewport (never the token), and wait
// on this device until they get there. Once resolved they come back marked fixed, with the fixer's note.
// Self-contained: app.html loads it beside app.js; it reads the sign-in token from localStorage.

const KEY = 'opportune.feedback'
const MAX = 40
const BASE = '/api/feedback'
const VERSION = document.querySelector('meta[name=opportune-build]')?.content || null

const ls = {
  get: k => { try { return localStorage.getItem(k) } catch { return null } },
  set: (k, v) => { try { localStorage.setItem(k, v); return true } catch { return false } },
}
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k === 'html') el.innerHTML = v
    else el.setAttribute(k, v === true ? '' : v)
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c)
  return el
}

// ---------- reports kept on this device ----------
let reports = (() => { try { return JSON.parse(ls.get(KEY) || '[]') } catch { return [] } })()
function save() {
  if (ls.set(KEY, JSON.stringify(reports))) return
  // too big for localStorage (screenshots): keep the newest waiting shot, drop older ones
  ls.set(KEY, JSON.stringify(reports.map((r, i) => i > 0 && r.payload?.shot ? { ...r, payload: { ...r.payload, shot: undefined } } : r)))
}
const uid = () => Math.random().toString(36).slice(2, 12).padEnd(10, '0')

// the last screens visited, for the report's context (memory only)
const moves = []
const noteMove = () => { const s = location.hash.slice(1) || 'home'; if (moves.at(-1)?.screen !== s) { moves.push({ t: Date.now(), screen: s }); if (moves.length > 30) moves.shift() } }
addEventListener('hashchange', noteMove); noteMove()

// everything about the moment except the token
function context() {
  const q = new URLSearchParams(location.search); for (const k of ['token', 'claim']) if (q.has(k)) q.set(k, '…')
  const visible = document.querySelector('.screen:not([hidden])')
  return {
    screen: visible?.dataset.screen || null,
    url: location.pathname + (q.size ? `?${q}` : '') + location.hash,
    signedIn: !!ls.get('opportune.token'),
    theme: document.documentElement.dataset.theme || 'system',
    viewport: `${innerWidth}x${innerHeight}@${devicePixelRatio}`, scrollY: Math.round(scrollY),
    standalone: matchMedia('(display-mode: standalone)').matches, shell: window.opportuneNative?.platform || (/ opportune-(android|ios)\//.exec(navigator.userAgent)?.[1] ?? null),
    ua: navigator.userAgent,
    moves: moves.map(m => ({ ago: `${Math.round((Date.now() - m.t) / 1000)}s`, screen: m.screen })),
  }
}

let busy = false
// send everything still waiting, oldest first; stop at the first failure
async function sendWaiting() {
  if (busy) return
  busy = true
  try {
    for (const r of [...reports].reverse().filter(x => !x.sent && x.payload)) {
      try {
        const token = ls.get('opportune.token')
        const res = await fetch(BASE, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { 'x-manage-token': token } : {}) }, body: JSON.stringify(r.payload) })
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `feedback ${res.status}`)
        r.sent = Date.now(); delete r.payload; delete r.error
        save()
      } catch (e) { r.error = e.message; save(); break }
    }
  } finally { busy = false }
}

let checked = 0
// ask what became of the reports sent from here; at most once a minute
async function checkFixed() {
  const ids = reports.filter(r => r.sent && !r.fixed).map(r => r.id)
  if (!ids.length || Date.now() - checked < 60e3) return false
  checked = Date.now()
  try {
    const res = await fetch(`${BASE}?ids=${ids.join(',')}`, { cache: 'no-store' })
    if (!res.ok) return false
    const { status } = await res.json()
    let n = 0
    for (const r of reports) {
      const st = status[r.id]
      if (st?.state === 'fixed') { r.fixed = { at: Date.parse(st.resolvedAt || '') || Date.now(), note: st.note || '' }; n++ }
    }
    if (n) save()
    return n > 0
  } catch { return false }
}

// ---------- screenshot ----------
// The visible part of the page as a JPEG data URL. html-to-image loads only on the first tap.
async function grab() {
  const { toCanvas } = await import('https://esm.sh/html-to-image@1.11.11')
  const body = document.body
  const w = document.documentElement.clientWidth, hgt = innerHeight
  const ratio = Math.min(devicePixelRatio || 1, 2, 720 / w)
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#090b22'
  const full = await toCanvas(body, {
    width: w, height: Math.max(body.scrollHeight, hgt), pixelRatio: ratio, skipFonts: true, backgroundColor: bg,
    filter: n => !(n instanceof HTMLElement && n.dataset.fb !== undefined),
  })
  const out = document.createElement('canvas')
  out.width = Math.round(w * ratio); out.height = Math.round(hgt * ratio)
  out.getContext('2d').drawImage(full, 0, Math.round(scrollY * ratio), out.width, out.height, 0, 0, out.width, out.height)
  return out.toDataURL('image/jpeg', 0.72)
}

// ---------- the mark and the sheet ----------
let snap = null      // { at, context } from the moment the mark was tapped
let shot = null      // null | 'taking' | 'failed' | data URL
let draft = ''
let sheet = null
let view = { past: false, fixed: false, big: false, msg: '' }

const mark = h('button', { class: 'fb-mark', 'data-fb': true, 'aria-label': 'feedback', title: 'feedback · a bug, a tweak', onclick: openSheet,
  html: '<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M4 3.5h12a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 1-1.5 1.5H9l-4 3v-3H4A1.5 1.5 0 0 1 2.5 13V5A1.5 1.5 0 0 1 4 3.5z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M10 6.3v3.6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><circle cx="10" cy="11.9" r=".95" fill="currentColor"/></svg>' })
document.body.append(mark)

function openSheet() {
  if (sheet) return
  snap = { at: Date.now(), context: context() }
  shot = 'taking'
  view = { past: false, fixed: false, big: false, msg: '' }
  sheet = h('div', { class: 'fb-back', 'data-fb': true, onclick: e => { if (e.target === e.currentTarget) close() } })
  document.body.append(sheet)
  addEventListener('keydown', onEsc)
  render(true)
  checkFixed().then(changed => { if (changed && sheet) render() })
  grab().then(s => { if (shot === 'taking') { shot = s; render() } }, e => { console.warn('feedback screenshot:', e); if (shot === 'taking') { shot = 'failed'; render() } })
}
function close() { sheet?.remove(); sheet = null; shot = null; removeEventListener('keydown', onEsc) }
const onEsc = e => { if (e.key === 'Escape') close() }

const when = t => {
  const d = new Date(t), hm = d.toTimeString().slice(0, 5)
  return Date.now() - t < 86400e3 ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`
}
const row = r => h('div', { class: 'fb-row' },
  h('span', { class: 'fb-t' }, when(r.at)),
  h('span', { class: 'fb-tx' }, r.text || h('i', { class: 'muted' }, '(screenshot only)'), r.hadShot && r.text ? ' 📷' : '', r.fixed?.note ? h('small', {}, r.fixed.note) : null),
  h('span', { class: `fb-st${r.fixed ? ' ok' : ''}`, title: r.error || null }, r.fixed ? 'fixed' : r.sent ? 'sent' : 'waiting'))

async function send() {
  const text = draft.trim()
  const pic = shot && shot !== 'taking' && shot !== 'failed' ? shot : undefined
  if ((!text && !pic) || !snap) return
  const id = uid()
  const r = { id, at: snap.at, text, sent: 0, hadShot: !!pic, payload: { id, at: snap.at, text, version: VERSION, context: snap.context, shot: pic } }
  reports = [r, ...reports].slice(0, MAX); save()
  draft = ''; shot = null; view.big = false; view.msg = 'sending…'; render()
  await sendWaiting()
  view.msg = reports.find(x => x.id === id)?.sent ? 'sent — thanks' : 'kept here, sent when it can be'
  snap = { at: Date.now(), context: context() }
  if (sheet) render()
}

function render(focus = false) {
  if (!sheet) return
  const pic = shot && shot !== 'taking' && shot !== 'failed' ? shot : null
  const ta = h('textarea', { class: 'fb-ta', rows: 3, placeholder: 'what to fix or change',
    oninput: e => { draft = e.target.value; btn.disabled = !draft.trim() && !pic },
    onkeydown: e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send() } })
  ta.value = draft
  const btn = h('button', { class: 'btn small', onclick: send }, 'send')
  btn.disabled = !draft.trim() && !pic
  const openOnes = reports.filter(r => !r.fixed), fixed = reports.filter(r => r.fixed)
  const had = document.activeElement?.classList.contains('fb-ta')
  sheet.replaceChildren(h('div', { class: 'fb-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'feedback' },
    h('div', { class: 'fb-head' }, h('span', {}, 'feedback · a bug, a tweak, something to change'), h('button', { onclick: close }, 'close')),
    h('div', { class: 'fb-body' },
      shot === 'taking' ? h('div', { class: 'fb-shot ph' }, 'taking a screenshot…') : null,
      shot === 'failed' ? h('div', { class: 'fb-shot ph' }, 'couldn\'t take a screenshot') : null,
      pic ? h('div', { class: `fb-shot${view.big ? ' big' : ''}` },
        h('img', { src: pic, alt: 'screenshot of the screen you were on', onclick: () => { view.big = !view.big; render() } }),
        h('button', { class: 'fb-x', 'aria-label': 'drop the screenshot', onclick: () => { shot = null; view.big = false; render() } }, '×')) : null,
      ta,
      h('div', { class: 'fb-btns' }, h('span', { class: 'muted' }, view.msg || (pic ? 'the screenshot goes with it' : '')), btn),
      openOnes.length ? (view.past
        ? [h('div', { class: 'fb-lbl' }, 'sent from this device'), h('div', { class: 'fb-list' }, openOnes.map(row))]
        : h('button', { class: 'fb-more', onclick: () => { view.past = true; render() } }, `${openOnes.length} previous`)) : null,
      fixed.length ? (view.fixed
        ? [h('div', { class: 'fb-lbl' }, 'fixed'), h('div', { class: 'fb-list' }, fixed.map(row))]
        : h('button', { class: 'fb-more', onclick: () => { view.fixed = true; render() } }, `+ ${fixed.length} fixed`)) : null)))
  if (focus || had) setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length) }, 30)
}

document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sendWaiting() })
sendWaiting()
