// Evening print: the blue hour, and one warm window. After the shin-hanga prints of Kawase Hasui.
// The lamp is a paper lantern, lit from behind.
// on = the whole paper is warm, with a halo · fading = the light has sunk to the lower half · last call = an ember at the foot
// ask = pale paper with one small flame inside and a note tied below (the candle is lit, ask before you come) · closed = unlit paper.
// The fork is white, cut in a vermilion seal; it stands on the sill at the foot of the seal.
// No dark mode: <html data-hour="day|dusk|night"> follows the local hour (?hour=0..23 overrides it).
(() => {
  let n = 0
  const THEME = { day: '#EADFC6', dusk: '#1D2D52', night: '#141C33' }
  const hour = () => {
    const q = new URLSearchParams(location.search).get('hour')
    const h = q != null && /^\d{1,2}$/.test(q) && +q < 24 ? +q : new Date().getHours()
    const part = h >= 7 && h < 17 ? 'day' : (h >= 17 && h < 21) || (h >= 5 && h < 7) ? 'dusk' : 'night'
    document.documentElement.dataset.hour = part
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME[part])
  }
  if (document.documentElement.dataset.look === 'evening') hour()   // before first paint, so the ground does not flash

  // a street of ordinary houses in two blocks (far and near): gables, chimneys, a pole and its wires. One window has the light on.
  const street = () => {
    const W = 2400, B = 96, mid = W / 2
    const row = (seed, lo, hi, far) => {
      let s = seed, d = '', win = ''
      const r = () => (s = (s * 16807) % 2147483647) / 2147483647
      const house = (x, w, wall, roof) => {
        const top = B - wall
        d += `M${x - 5} ${top}L${x + w / 2} ${top - roof}L${x + w + 5} ${top}H${x + w}V${B}H${x}V${top}Z`
        if (r() > .45) { const cx = x + w * (r() > .5 ? .24 : .7); d += `M${cx} ${top - roof * .3 - 9}h7V${top}h-7Z` }
        if (!far && r() > .3) { const wx = x + 9 + r() * (w - 30); win += `M${wx} ${top + 7}h8v9h-8Z` }
        return w
      }
      for (let x = mid + 52, i = 0; x < W + 40; i++) x += house(x, lo + r() * (hi - lo), 20 + r() * 22 + (far ? 16 : 0), 12 + r() * 12) + (r() > .6 ? 10 + r() * 26 : -1)
      for (let x = mid - 52; x > -40;) { const w = lo + r() * (hi - lo); x -= w + (r() > .6 ? 10 + r() * 26 : -1); house(x, w, 20 + r() * 22 + (far ? 16 : 0), 12 + r() * 12) }
      return [d, win]
    }
    const [far] = row(7, 60, 110, true), [near, win] = row(23, 52, 96, false)
    const id = `ev-st-${++n}`
    return `<svg class="ev-street-svg" viewBox="0 0 ${W} ${B}" preserveAspectRatio="xMidYMax slice" aria-hidden="true" focusable="false">
  <defs><radialGradient id="${id}"><stop offset="0" stop-color="#FFD98A" stop-opacity=".75"/><stop offset=".45" stop-color="#F4A94A" stop-opacity=".28"/><stop offset="1" stop-color="#F4A94A" stop-opacity="0"/></radialGradient></defs>
  <path class="ev-far" d="${far}M${mid - 60} ${B}V34L${mid} 12L${mid + 60} 34V${B}Z"/>
  <path class="ev-wire" d="M0 30Q${mid / 2 - 60} 47 ${mid - 118} 33Q${mid + 300} 52 ${W} 26M0 38Q${mid / 2 - 60} 54 ${mid - 118} 40Q${mid + 300} 58 ${W} 34"/>
  <path class="ev-near" d="${near}M${mid - 121} ${B}V22h5V${B}ZM${mid - 131} 31h25v3h-25ZM${mid - 127} 39h17v3h-17ZM${mid - 52} ${B}V50L${mid} 30L${mid + 52} 50V${B}ZM${mid - 59} 51L${mid} 28L${mid + 59} 51ZM${mid + 26} 28h8v14h-8Z"/>
  <path class="ev-win" d="${win}"/>
  <circle class="ev-glow" cx="${mid - 8}" cy="70" r="58" fill="url(#${id})"/>
  <path class="ev-litwin" d="M${mid - 30} 60h44v24h-44Z"/>
  <path class="ev-mullion" d="M${mid - 8} 60v24M${mid - 19} 60v24M${mid + 3} 60v24M${mid - 30} 72h44"/>
  <path class="ev-road" d="M0 ${B - .5}H${W}"/>
</svg>`
  }
  const stamp = (text, cls = '') => `<span class="ev-stamp ${cls}" aria-hidden="true">${text}</span>`

  window.opportuneLooks.register('evening', {
    label: 'Evening print',
    themeColor: '#1D2D52',
    fonts: 'https://fonts.googleapis.com/css2?family=DM+Sans:ital,opsz,wght@0,9..40,400;0,9..40,500;0,9..40,600;0,9..40,700;1,9..40,400&family=Shippori+Mincho:wght@500;600;700;800&display=swap',
    css: `
.lk-evening { overflow: visible; --ev-edge: #141c33; --ev-cap: #141c33 }
.lk-evening .ev-cord { fill: none; stroke: var(--ev-cap); stroke-width: 1.5; stroke-linecap: round }
.lk-evening .ev-cap { fill: var(--ev-cap) }
.lk-evening .ev-paper { fill: #2a3a60; transition: fill .4s }
.lk-evening .ev-edge { fill: none; stroke: var(--ev-edge); stroke-width: 1.3 }
.lk-evening .ev-ribs { fill: none; stroke: #0f1730; stroke-width: 1; opacity: .5; transition: stroke .4s }
.lk-evening :is(.ev-halo, .ev-warm, .ev-low, .ev-ember, .ev-wick, .ev-tag) { opacity: 0; transition: opacity .4s ease, transform .5s ease }
.lk-evening .ev-halo { transform-box: fill-box; transform-origin: 50% 50% }
.lk-evening .ev-wick { fill: #e9912f }
.lk-evening .ev-tag path { fill: none; stroke: var(--ev-edge); stroke-width: 1.1 }
.lk-evening .ev-tag rect { fill: #f4ecd9; stroke: var(--ev-edge); stroke-width: 1.1 }
.lk-evening .ev-tag circle { fill: #c23a26 }
.lk-evening[data-state="open"] .ev-paper { fill: #f4a94a }
.lk-evening[data-state="open"] .ev-warm { opacity: 1 }
.lk-evening[data-state="open"] .ev-halo { opacity: 1; animation: ev-breathe 4.6s ease-in-out infinite }
.lk-evening[data-state="open"] .ev-ribs { stroke: #6b3d17 }
.lk-evening[data-state="open"] .ev-edge { stroke: #4a2c14 }
.lk-evening[data-state="open"][data-strength="fading"] .ev-paper, .lk-evening[data-state="open"][data-strength="last-call"] .ev-paper { fill: #2a3a60 }
.lk-evening[data-state="open"][data-strength="fading"] .ev-warm, .lk-evening[data-state="open"][data-strength="last-call"] .ev-warm { opacity: 0 }
.lk-evening[data-state="open"][data-strength="fading"] .ev-low { opacity: 1 }
.lk-evening[data-state="open"][data-strength="fading"] .ev-halo { opacity: .8; transform: translateY(21%) scale(.62); animation: none }
.lk-evening[data-state="open"][data-strength="fading"] .ev-ribs { stroke: #3a2a2c; opacity: .6 }
.lk-evening[data-state="open"][data-strength="fading"] .ev-edge, .lk-evening[data-state="open"][data-strength="last-call"] .ev-edge { stroke: var(--ev-edge) }
.lk-evening[data-state="open"][data-strength="last-call"] .ev-ember { opacity: 1; animation: ev-ember 1.9s ease-in-out infinite }
.lk-evening[data-state="open"][data-strength="last-call"] .ev-halo { opacity: .55; transform: translateY(31%) scale(.3); animation: none }
.lk-evening[data-state="open"][data-strength="last-call"] .ev-ribs { stroke: #0f1730 }
.lk-evening[data-state="ask"] .ev-paper { fill: #efe3bf }
.lk-evening[data-state="ask"] .ev-ribs { stroke: #6f5a3a; opacity: .45 }
.lk-evening[data-state="ask"] .ev-edge, .lk-evening[data-state="ask"] .ev-tag :is(path, rect) { stroke: #141c33 }
.lk-evening[data-state="ask"] :is(.ev-wick, .ev-tag) { opacity: 1 }
.lk-evening[data-state="ask"] .ev-tassel { opacity: 0 }
@keyframes ev-breathe { 0%, 100% { opacity: .86 } 50% { opacity: 1 } }
@keyframes ev-ember { 0%, 100% { opacity: 1 } 45% { opacity: .62 } 60% { opacity: .9 } }
.fk-evening { overflow: visible }
.fk-evening .ev-seal { fill: #c23a26 }
.fk-evening .ev-fork { fill: none; stroke: #f8f1df; stroke-width: 4.2; stroke-linecap: round }
.fk-evening .ring-arc { fill: none; stroke: #f8f1df; stroke-width: 1.5; stroke-linecap: round }
.ev-stamp { display: grid; place-items: center; width: 38px; height: 38px; background: #c23a26; color: #f8f1df; font: 700 13px/1 "Shippori Mincho", Georgia, serif; letter-spacing: 0; border-radius: 3px 2px 4px 2px / 2px 4px 2px 3px; transform: rotate(4deg); clip-path: polygon(2% 3%, 52% 0, 98% 2%, 100% 50%, 97% 98%, 48% 100%, 3% 97%, 0 48%) }
.ev-stamp.long { font-size: 11px }
.ev-street-svg { display: block; width: 100%; height: 100% }
.ev-street-svg .ev-far { fill: var(--ev-far, #2b406a) }
.ev-street-svg :is(.ev-near, .ev-mullion) { fill: var(--ev-near, #141c33) }
.ev-street-svg .ev-mullion { fill: none; stroke: var(--ev-near, #141c33); stroke-width: 1.3 }
.ev-street-svg .ev-wire { fill: none; stroke: var(--ev-near, #141c33); stroke-width: .9; opacity: .8 }
.ev-street-svg .ev-win { fill: var(--ev-win, #2a3a60) }
.ev-street-svg .ev-litwin { fill: var(--ev-lit, #ffd98a) }
.ev-street-svg .ev-glow { opacity: var(--ev-glow, 1) }
.ev-street-svg .ev-road { fill: none; stroke: var(--ev-near, #141c33); stroke-width: 1.5 }
@media (prefers-reduced-motion: reduce) { .lk-evening * { animation: none !important; transition: none !important } }
`,
    artAlt: 'A print in the manner of a woodblock: an indigo street after rain at the blue hour, one house with lit paper screens and a paper lantern, two people under a red umbrella, a red seal with a white tuning fork.',
    lantern(state, { strength = '', size = 64, cls = '' } = {}) {
      const k = ++n, id = s => `ev-${s}-${k}`
      return `<svg class="lantern lk-evening ${cls}" data-state="${state}" data-strength="${strength}" viewBox="0 0 80 100" width="${size}" height="${Math.round(size * 1.25)}" aria-hidden="true" focusable="false">
  <defs>
    <clipPath id="${id('c')}"><ellipse cx="40" cy="50" rx="25" ry="32"/></clipPath>
    <radialGradient id="${id('h')}"><stop offset="0" stop-color="#ffd98a" stop-opacity=".95"/><stop offset=".42" stop-color="#f4a94a" stop-opacity=".5"/><stop offset="1" stop-color="#f4a94a" stop-opacity="0"/></radialGradient>
    <radialGradient id="${id('w')}" cx=".5" cy=".56" r=".62"><stop offset="0" stop-color="#fff4cf"/><stop offset=".5" stop-color="#ffd98a"/><stop offset="1" stop-color="#f4a94a"/></radialGradient>
    <radialGradient id="${id('l')}"><stop offset="0" stop-color="#ffecb5"/><stop offset=".4" stop-color="#f7b352"/><stop offset=".72" stop-color="#e98f3b" stop-opacity=".75"/><stop offset="1" stop-color="#c8643a" stop-opacity="0"/></radialGradient>
    <radialGradient id="${id('e')}"><stop offset="0" stop-color="#ffd27a"/><stop offset=".38" stop-color="#ee6a2c"/><stop offset=".75" stop-color="#c23a26" stop-opacity=".7"/><stop offset="1" stop-color="#c23a26" stop-opacity="0"/></radialGradient>
  </defs>
  <circle class="ev-halo" cx="40" cy="50" r="47" fill="url(#${id('h')})"/>
  <path class="ev-cord" d="M40 0V13"/>
  <ellipse class="ev-paper" cx="40" cy="50" rx="25" ry="32"/>
  <g clip-path="url(#${id('c')})">
    <ellipse class="ev-warm" cx="40" cy="50" rx="25" ry="32" fill="url(#${id('w')})"/>
    <ellipse class="ev-low" cx="40" cy="74" rx="31" ry="27" fill="url(#${id('l')})"/>
    <ellipse class="ev-ember" cx="40" cy="78" rx="14" ry="9" fill="url(#${id('e')})"/>
    <path class="ev-wick" d="M40 62c-5.4-4.2-5.4-10.2 0-16.4c5.4 6.2 5.4 12.2 0 16.4z"/>
    <path class="ev-ribs" d="M12 27H68M12 35H68M12 43H68M12 50.5H68M12 58H68M12 66H68M12 74H68"/>
  </g>
  <ellipse class="ev-edge" cx="40" cy="50" rx="25" ry="32"/>
  <rect class="ev-cap" x="31" y="13.5" width="18" height="5.5" rx="1"/><rect class="ev-cap" x="32" y="81" width="16" height="5.5" rx="1"/>
  <path class="ev-cord ev-tassel" d="M40 86.5V95"/>
  <g class="ev-tag" transform="rotate(7 40 86)"><path d="M40 86.5V90"/><rect x="35.5" y="89.5" width="9" height="11.5" rx=".6"/><circle cx="40" cy="95.4" r="1.7"/></g>
</svg>`
    },
    // a printer's seal: a small, slightly uneven square of vermilion; the fork is the paper showing through, standing on the sill
    fork({ size = 30 } = {}) {
      return `<svg class="fork-mark fk-evening" viewBox="-28 -29 56 58" height="${size}" aria-hidden="true" focusable="false">
  <g transform="rotate(-2.5)">
    <path class="ev-seal" d="M-24.4 -26.2Q-2 -27.9 23.7 -26.5Q26.5 -26 26.1 -22.2Q27.3 0 25.7 24.2Q25.5 27.3 22 27.1Q0 28.4 -23.4 27.5Q-26.7 27.3 -26.3 23.8Q-27.5 0 -26.1 -23.4Q-26.1 -26 -24.4 -26.2Z"/>
    <path class="ring-arc" d="M-14 -19Q-17.6 -10 -14 -1"/><path class="ring-arc" d="M14 -19Q17.6 -10 14 -1"/>
    <path class="ring-arc" d="M-19.8 -21.5Q-24.4 -10 -19.8 1.5"/><path class="ring-arc" d="M19.8 -21.5Q24.4 -10 19.8 1.5"/>
    <g class="ev-fork"><path d="M-6.6 -19V-2.6A6.6 6.6 0 0 0 6.6 -2.6V-19"/><path d="M0 4V21.6" stroke-linecap="butt"/><path d="M-5.2 22.4H5.2" stroke-width="2.8" stroke-linecap="butt"/></g>
  </g>
</svg>`
    },
    mount(page) {
      hour(); setInterval(hour, 5 * 60e3)
      if (page === 'app') {
        // the street at the foot of the page, behind everything
        document.body.insertAdjacentHTML('beforeend', `<div class="ev-street" aria-hidden="true">${street()}</div>`)
        // the seal stamps the time: how long a friend's light still burns, and the walk a nudge speaks of
        const short = t => t.replace(/less than a minute/, '<1m').replace(/\s+/g, '').replace(/^(\d+h\d+)m$/, '$1').replace(/[^\dhm<]/g, '')
        const put = (el, t) => { if (t && !el.querySelector('.ev-stamp')) el.insertAdjacentHTML('beforeend', stamp(t, t.length > 3 ? 'long' : '')) }
        const mark = () => {
          for (const f of document.querySelectorAll('#s-home .friend[data-state="open"]')) put(f, short((/·\s*([^·]+?)\s+left/.exec(f.querySelector('.state')?.textContent || '') || [])[1] || ''))
          for (const c of document.querySelectorAll('#s-nudges .nudge:not(.done)')) { const m = /(\d+)\s*min(?:ute)?s?\b[^.]*?\b(?:on foot|walk|away)/i.exec(c.querySelector('.text')?.textContent || ''); if (m) put(c, `${m[1]}m`) }
        }
        for (const id of ['s-home', 's-nudges']) { const el = document.getElementById(id); if (el) new MutationObserver(mark).observe(el, { childList: true }) }
        mark()
        return
      }
      // the landing page: the walk on the street, stamped where the page speaks of one; and the street itself at the foot
      const walk = {}
      for (const hs of document.querySelectorAll('.house')) {
        const m = /(\d+) min on foot/.exec(hs.querySelector('.st')?.textContent || '')
        if (m) { walk[hs.querySelector('b').textContent] = `${m[1]}m`; hs.insertAdjacentHTML('beforeend', stamp(`${m[1]}m`)) }
      }
      for (const nd of document.querySelectorAll('.lp-nudges .nudge')) {
        const who = Object.keys(walk).find(k => nd.textContent.includes(`${k}'s`) && /light is on/.test(nd.textContent))
        if (who) nd.insertAdjacentHTML('beforeend', stamp(walk[who]))
      }
      document.querySelector('.lp-foot')?.insertAdjacentHTML('beforeend', `<div class="ev-street" aria-hidden="true">${street()}</div>`)
    },
  })
})()
