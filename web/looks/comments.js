// Comments on the looks pages (site/looks.html, site/look.html). A visitor presses "Comment", taps a part of the
// page (or selects some text first), and writes a few words. The first time, it asks their name and keeps it in a
// cookie. Comments go to POST /api/look-comments (core/lookComments.js); the visitor's own ones are also kept on
// the device and shown as small numbered marks. The whole thing lives in a shadow root, so no look can restyle it.
(() => {
  const COOKIE = 'opportune_name', OWN = 'opportune.lookComments'
  const getName = () => { const m = document.cookie.match(/(?:^|; )opportune_name=([^;]*)/); try { return m ? decodeURIComponent(m[1]) : '' } catch { return '' } }
  const setName = n => { document.cookie = `${COOKIE}=${encodeURIComponent(n)}; max-age=31536000; path=/; samesite=lax` }
  const own = () => { try { return JSON.parse(localStorage.getItem(OWN)) || [] } catch { return [] } }
  const keepOwn = c => { try { localStorage.setItem(OWN, JSON.stringify([...own(), c].slice(-200))) } catch {} }
  const look = () => document.documentElement.dataset.look || ''
  const page = () => location.pathname

  const host = document.createElement('div'); host.id = 'look-comments'
  const root = host.attachShadow({ mode: 'open' })
  root.innerHTML = `<style>
    :host { all: initial }
    * { box-sizing: border-box; font-family: ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif }
    .start { position: fixed; right: 14px; bottom: 14px; z-index: 2147483000; display: flex; align-items: center; gap: 8px; border: 0; border-radius: 99px; padding: 10px 16px 10px 13px; background: #211d1a; color: #f6efe2; font-size: 15px; font-weight: 600; cursor: pointer; box-shadow: 0 3px 14px rgba(0,0,0,.35), 0 0 0 1.5px rgba(255,255,255,.35) }
    .start svg { width: 18px; height: 18px }
    .start[aria-pressed="true"] { background: #f2c14e; color: #211d1a }
    .tip { position: fixed; right: 14px; bottom: 64px; z-index: 2147483000; max-width: 250px; background: #211d1a; color: #f6efe2; font-size: 14px; line-height: 1.35; padding: 9px 13px; border-radius: 10px; box-shadow: 0 3px 14px rgba(0,0,0,.35) }
    .box { position: fixed; z-index: 2147482990; pointer-events: none; border: 2px solid #f2c14e; border-radius: 4px; background: rgba(242,193,78,.14); box-shadow: 0 0 0 1.5px rgba(33,29,26,.7) }
    .box.fixed { border-style: solid; background: rgba(242,193,78,.2) }
    .panel { position: fixed; left: 50%; bottom: 12px; transform: translateX(-50%); z-index: 2147483001; width: min(430px, calc(100vw - 20px)); background: #fbf7ee; color: #25211d; border-radius: 14px; padding: 14px 16px 14px; box-shadow: 0 10px 40px rgba(0,0,0,.45), 0 0 0 1px rgba(0,0,0,.2); font-size: 15px; line-height: 1.4 }
    .panel .about { display: flex; gap: 8px; align-items: baseline; margin: 0 0 8px; font-size: 13px; color: #6d645a }
    .panel .about b { flex: 1; min-width: 0; color: #25211d; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
    .panel .quote { margin: 0 0 8px; padding-left: 9px; border-left: 3px solid #d9cfbe; color: #6d645a; font-style: italic; font-size: 13.5px; max-height: 3.9em; overflow: hidden }
    .link { border: 0; background: none; padding: 0; color: #8a4b12; font-size: 13px; text-decoration: underline; cursor: pointer; white-space: nowrap }
    label { display: block; font-size: 13px; color: #6d645a; margin: 0 0 3px }
    input, textarea { display: block; width: 100%; border: 1.5px solid #cfc4b1; border-radius: 8px; background: #fff; color: #25211d; font-size: 16px; line-height: 1.35; padding: 8px 10px; margin: 0 0 9px }
    textarea { min-height: 84px; resize: vertical }
    input:focus, textarea:focus { outline: 2px solid #f2c14e; outline-offset: 1px; border-color: #8a6a1c }
    .as { font-size: 13px; color: #6d645a; margin: 0 0 9px }
    .row { display: flex; gap: 8px; justify-content: flex-end; align-items: center }
    .err { flex: 1; color: #b3261e; font-size: 13px }
    .btn { border: 1.5px solid #25211d; border-radius: 8px; padding: 8px 16px; font-size: 15px; font-weight: 600; cursor: pointer; background: #25211d; color: #fbf7ee }
    .btn.plain { background: none; color: #25211d }
    .btn[disabled] { opacity: .5; cursor: default }
    .mark { position: fixed; z-index: 2147482995; width: 24px; height: 24px; border-radius: 50% 50% 50% 4px; border: 0; background: #f2c14e; color: #211d1a; font-size: 12px; font-weight: 700; cursor: pointer; box-shadow: 0 1px 6px rgba(0,0,0,.4), 0 0 0 1.5px #211d1a; padding: 0 }
    .mine p { margin: 0 0 8px; white-space: pre-wrap; overflow-wrap: anywhere }
    .mine time { display: block; font-size: 12px; color: #6d645a }
    [hidden] { display: none !important }
    @media (prefers-color-scheme: dark) {
      .panel { background: #26221e; color: #eee6d8 } .panel .about b { color: #eee6d8 } .panel .about, label, .as, .mine time { color: #a59a8b } .link { color: #f2c14e }
      input, textarea { background: #1c1a17; color: #eee6d8; border-color: #4a4239 } .btn { background: #eee6d8; color: #1c1a17; border-color: #eee6d8 } .btn.plain { background: none; color: #eee6d8 }
    }
  </style>
  <div class="box" hidden></div>
  <div class="tip" hidden></div>
  <button class="start" type="button" aria-pressed="false"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg><span>Comment</span></button>
  <form class="panel" hidden>
    <p class="about"><span>On:</span><b></b><button class="link wider" type="button">a larger part</button></p>
    <p class="quote" hidden></p>
    <div class="who"><label for="lc-name">Your name</label><input id="lc-name" name="name" maxlength="40" autocomplete="given-name"></div>
    <p class="as" hidden>As <b></b> · <button class="link rename" type="button">not you?</button></p>
    <label for="lc-text">Your comment</label><textarea id="lc-text" name="text" maxlength="2000"></textarea>
    <div class="row"><span class="err" role="alert"></span><button class="btn plain cancel" type="button">Cancel</button><button class="btn send" type="submit">Send</button></div>
  </form>
  <div class="panel mine" hidden><p class="about"><span>You said, on:</span><b></b></p><div class="list"></div><div class="row"><button class="btn plain close" type="button">Close</button></div></div>`
  const $ = s => root.querySelector(s)
  const box = $('.box'), tip = $('.tip'), start = $('.start'), panel = $('form.panel'), mine = $('.mine')
  let picking = false, target = null, quote = '', tipTimer = 0

  // ---- which part of the page: the element, a path to find it again, and its first words ----
  const big = el => { const r = el.getBoundingClientRect(); return r.width >= 90 && r.height >= 28 }
  const whole = el => !el || el === document.body || el === document.documentElement
  const pick = el => { while (el && !whole(el) && !big(el)) el = el.parentElement; return whole(el) ? document.body : el }
  const pathOf = el => {
    if (whole(el)) return 'body'
    const parts = []
    for (let e = el; e && !whole(e) && parts.length < 9; e = e.parentElement) {
      if (e.id && /^[A-Za-z][\w-]*$/.test(e.id)) { parts.unshift('#' + e.id); return parts.join(' > ') }
      const same = [...e.parentElement.children].filter(c => c.tagName === e.tagName)
      parts.unshift(e.tagName.toLowerCase() + (same.length > 1 ? `:nth-of-type(${same.indexOf(e) + 1})` : ''))
    }
    return 'body > ' + parts.join(' > ')
  }
  const labelOf = el => {
    if (whole(el)) return 'the whole page'
    const t = (el.getAttribute('aria-label') || el.innerText || '').replace(/\s+/g, ' ').trim()
    return t ? (t.length > 70 ? t.slice(0, 70) + '…' : t) : el.tagName.toLowerCase() + (el.classList[0] ? '.' + el.classList[0] : '')
  }
  const frame = (el, fixed) => {
    if (!el) { box.hidden = true; return }
    const r = whole(el) ? { left: 4, top: 4, width: innerWidth - 8, height: innerHeight - 8 } : el.getBoundingClientRect()
    Object.assign(box.style, { left: r.left - 3 + 'px', top: r.top - 3 + 'px', width: r.width + 6 + 'px', height: r.height + 6 + 'px' })
    box.classList.toggle('fixed', !!fixed); box.hidden = false
  }
  const say = (text, ms = 0) => { clearTimeout(tipTimer); tip.textContent = text; tip.hidden = !text; if (ms) tipTimer = setTimeout(() => { tip.hidden = true }, ms) }

  // ---- picking ----
  const setPicking = on => {
    picking = on; start.setAttribute('aria-pressed', String(on)); start.querySelector('span').textContent = on ? 'Cancel' : 'Comment'
    document.documentElement.style.cursor = on ? 'crosshair' : ''
    if (on) say('Tap the part of the page that you want to comment on.'); else { say(''); if (panel.hidden) frame(null) }
  }
  const ours = e => e.composedPath().includes(host)
  const openPanel = (el, q = '') => {
    target = el; quote = q; setPicking(false); mine.hidden = true
    panel.querySelector('.about b').textContent = labelOf(el)
    panel.querySelector('.wider').hidden = whole(el)
    const qe = panel.querySelector('.quote'); qe.textContent = q ? '“' + q + '”' : ''; qe.hidden = !q
    const name = getName()
    panel.querySelector('.who').hidden = !!name; panel.querySelector('.as').hidden = !name; panel.querySelector('.as b').textContent = name
    panel.querySelector('.err').textContent = ''; panel.hidden = false; frame(el, true)
    ;(name ? panel.elements.text : panel.elements.name).focus({ preventScroll: true })
  }
  const closePanel = () => { panel.hidden = true; mine.hidden = true; target = null; frame(null) }
  document.addEventListener('mousemove', e => { if (picking && !ours(e)) frame(pick(e.target)) }, true)
  document.addEventListener('click', e => {
    if (!picking || ours(e)) return
    e.preventDefault(); e.stopPropagation(); openPanel(pick(e.target))
  }, true)
  document.addEventListener('keydown', e => { if (e.key === 'Escape') { if (picking) setPicking(false); else if (!panel.hidden || !mine.hidden) closePanel() } })
  start.addEventListener('mousedown', e => e.preventDefault())   // keep a text selection alive through the press
  start.addEventListener('click', () => {
    if (picking) return setPicking(false)
    const sel = getSelection(), text = sel && !sel.isCollapsed ? String(sel).replace(/\s+/g, ' ').trim() : ''
    if (text) { const n = sel.getRangeAt(0).commonAncestorContainer; return openPanel(pick(n.nodeType === 1 ? n : n.parentElement), text.slice(0, 400)) }
    closePanel(); setPicking(true)
  })
  panel.querySelector('.wider').addEventListener('click', () => { if (target && !whole(target)) openPanel(pick(target.parentElement) === target ? document.body : pick(target.parentElement), quote) })
  panel.querySelector('.cancel').addEventListener('click', closePanel)
  panel.querySelector('.rename').addEventListener('click', () => { panel.querySelector('.who').hidden = false; panel.querySelector('.as').hidden = true; panel.elements.name.value = getName(); panel.elements.name.focus() })
  mine.querySelector('.close').addEventListener('click', closePanel)
  panel.elements.text.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) panel.requestSubmit() })

  // ---- sending ----
  panel.addEventListener('submit', async e => {
    e.preventDefault()
    const err = panel.querySelector('.err'), send = panel.querySelector('.send')
    const asking = !panel.querySelector('.who').hidden
    const name = (asking ? panel.elements.name.value : getName()).trim(), text = panel.elements.text.value.trim()
    if (!name) { err.textContent = 'Please give your name.'; return panel.elements.name.focus() }
    if (!text) { err.textContent = 'Please write a comment.'; return panel.elements.text.focus() }
    const c = { name, text, page: page(), look: look(), path: pathOf(target), label: labelOf(target), quote, vw: innerWidth }
    send.disabled = true; err.textContent = ''
    try {
      const r = await fetch('/api/look-comments', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(c) })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(j.error || 'could not save')
      setName(name); keepOwn({ ...c, id: j.id, at: j.at || new Date().toISOString() })
      panel.elements.text.value = ''; closePanel(); marks(); say(`Saved. Thank you, ${name}.`, 3500)
    } catch (x) { err.textContent = x.message === 'Failed to fetch' ? 'No connection. Try again.' : x.message }
    send.disabled = false
  })

  // ---- the visitor's own comments on this page, as small marks ----
  let placed = []
  const find = p => { try { return p === 'body' ? document.body : document.querySelector(p) } catch { return null } }
  const marks = () => {
    for (const m of placed) m.btn.remove()
    const here = own().filter(c => c.page === page() && c.look === look()), byPath = new Map()
    for (const c of here) { if (!byPath.has(c.path)) byPath.set(c.path, []); byPath.get(c.path).push(c) }
    placed = []; let n = 0
    for (const [p, cs] of byPath) {
      const el = find(p); if (!el) continue
      const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'mark'; btn.textContent = String(n += cs.length); btn.setAttribute('aria-label', `your comment${cs.length > 1 ? 's' : ''} here`)
      btn.addEventListener('click', () => {
        panel.hidden = true; setPicking(false)
        mine.querySelector('.about b').textContent = labelOf(el)
        mine.querySelector('.list').replaceChildren(...cs.map(c => { const d = document.createElement('p'); d.textContent = c.text; const t = document.createElement('time'); t.textContent = new Date(c.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); d.append(t); return d }))
        target = el; mine.hidden = false; frame(el, true)
      })
      root.append(btn); placed.push({ el, btn })
    }
    place()
  }
  const place = () => {
    for (const { el, btn } of placed) {
      const r = whole(el) ? { right: innerWidth - 8, top: 8, bottom: innerHeight } : el.getBoundingClientRect()
      btn.hidden = !whole(el) && (r.bottom < 0 || r.top > innerHeight)
      Object.assign(btn.style, { left: Math.max(4, Math.min(innerWidth - 28, r.right - 20)) + 'px', top: Math.max(4, r.top - 8) + 'px' })
    }
    if (target && (!panel.hidden || !mine.hidden)) frame(target, true)
  }
  let queued = false
  const later = () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; place() }) } }
  addEventListener('scroll', later, { passive: true, capture: true }); addEventListener('resize', later)

  const mount = () => { document.body.append(host); setTimeout(marks, 600) }   // after the look has arranged the page
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount)
})()
