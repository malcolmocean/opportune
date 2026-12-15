// Looks: visual styles for the app (/app) and the landing page (/look.html), tried side by side.
// A look is three files in this folder: <id>.js (the lamp and the fork, registered below), <id>.css (the app),
// <id>.site.css (the landing page). Pick one with ?look=<id>; it is remembered on this device. ?look=none
// goes back to the shipped style. With no look chosen this script changes nothing.
// Loaded as a plain script in <head>, after the page's own stylesheet, so a look's rules come later and win.
(() => {
  const IDS = ['soundboard', 'cutpaper', 'athome', 'evening', 'limewash']
  const LABELS = { soundboard: 'Soundboard', cutpaper: 'Cut paper', athome: 'At Home', evening: 'Evening print', limewash: 'Limewash' }
  const KEY = 'opportune.look'
  const get = k => { try { return localStorage.getItem(k) } catch { return null } }
  const set = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v) } catch {} }
  // Cut paper is the main look (2026-12-15): it is what you get when you have not chosen. ?look=none, kept as
  // 'none', still gives the old shipped style. A page with <html data-look-fixed="<id>"> (the homepage) always
  // wears that look, whatever this device chose.
  const DEFAULT = 'cutpaper'
  const u = new URL(location.href), asked = u.searchParams.get('look')
  if (asked != null) { set(KEY, IDS.includes(asked) || asked === 'none' ? asked : null); set(KEY + '.picker', '1') }
  const fixed = document.documentElement.dataset.lookFixed
  const stored = get(KEY)
  const id = IDS.includes(fixed) ? fixed : IDS.includes(asked) ? asked : asked === 'none' || stored === 'none' ? null : IDS.includes(stored) ? stored : DEFAULT
  const page = document.documentElement.dataset.page || 'app'
  const registry = {}
  const api = window.opportuneLooks = {
    ids: IDS, labels: LABELS, current: IDS.includes(id) ? id : null, active: null, page,
    // def.css: the styles of the lamp and the fork, used on every page that shows them (app and landing)
    register(name, def) {
      registry[name] = def
      if (name !== api.current) return
      api.active = def
      if (def.css) { const st = document.createElement('style'); st.dataset.look = name; st.textContent = def.css; document.head.append(st) }
    },
    // go to another look (null = the shipped style), keeping the page and its hash
    go(next) { const n = new URL(location.href); n.searchParams.set('look', next || 'none'); location.href = n.toString() },
  }
  // /app?demo=1: sample data answered in the browser (demo.js). It must load here, before the app starts.
  if (page === 'app' && u.searchParams.has('demo')) document.write(`<script src="/web/looks/demo.js?v=${Date.now()}"><\/script>`)
  if (!api.current) return
  const root = document.documentElement
  root.dataset.look = api.current
  const v = '?v=' + (window.OPPORTUNE_LOOKS_V || Date.now())
  document.write(`<link rel="stylesheet" href="/web/looks/base.css${v}">`)
  document.write(`<link rel="stylesheet" href="/web/looks/${api.current}${page === 'site' ? '.site' : ''}.css${v}">`)
  document.write(`<script src="/web/looks/${api.current}.js${v}"><\/script>`)

  document.addEventListener('DOMContentLoaded', () => {
    const L = api.active
    if (!L) return
    if (L.fonts) { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = L.fonts; document.head.append(l) }
    if (L.themeColor) document.querySelector('meta[name="theme-color"]')?.setAttribute('content', L.themeColor)
    // the brand: the fork as this look draws it, in place of the icon. A tap strikes it.
    for (const img of document.querySelectorAll('.brand img')) {
      const s = document.createElement('span'); s.className = 'brand-fork'; s.innerHTML = L.fork({ size: 30 }); img.replaceWith(s)
    }
    document.addEventListener('click', e => {
      const f = e.target.closest?.('.brand-fork, [data-strike]'); if (!f) return
      f.classList.remove('struck'); void f.offsetWidth; f.classList.add('struck')
    })
    // a picker, for whoever has asked for a look once on this device
    if (get(KEY + '.picker') && !IDS.includes(fixed)) {
      const sel = document.createElement('select'); sel.className = 'look-pick'; sel.setAttribute('aria-label', 'look')
      sel.innerHTML = IDS.map(i => `<option value="${i}"${i === api.current ? ' selected' : ''}>${LABELS[i]}</option>`).join('') + '<option value="none">(shipped style)</option>'
      sel.onchange = () => api.go(sel.value)
      document.body.append(sel)
    }
    L.mount?.(page)
  })
})()
