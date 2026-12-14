// Limewash: no ornament but the light. The lamp is a small clay lamp on the sill of an arched niche in a plaster wall.
// on = the niche glows and a marigold wash climbs the wall · fading = a shorter, cooler (apricot) wash, a smaller flame ·
// last call = only the inner rim of the niche glows · ask = a dusk-blue shutter is pulled half across, light in the gap (knock first) ·
// closed = a shaded arch that you see by the shadow under its lip.
(() => {
  let n = 0
  const ARCH = 'M23 85 V45 A17 17 0 0 1 57 45 V85 Z'
  // the fork is a working object: dark bronze, standing in a turned foot on a stone ledge, with its shadow on the wall
  const TINES = 'M-7.4 -29 V-3 A7.4 7.4 0 0 0 7.4 -3 V-29 M0 4.4 V26'
  const FOOT = 'M-7.5 30 L-6 27.4 L-2.6 25.4 H2.6 L6 27.4 L7.5 30 Z'
  const TIME = /^(.*?)(?:\s*·\s*)?(\d+h(?: \d+m)?|\d+ ?m(?:in)?)\s+(left|on foot)\s*$/
  window.opportuneLooks.register('limewash', {
    label: 'Limewash',
    themeColor: '#c9bcb0',
    fonts: 'https://fonts.googleapis.com/css2?family=Instrument+Sans:ital,wght@0,400;0,500;0,600;1,400&family=Instrument+Serif:ital@0;1&display=swap',
    css: `
.lk-limewash { overflow: visible }
.lk-limewash .wash { opacity: 0; transform-box: fill-box; transform-origin: 50% 78%; transition: opacity .6s, transform .6s }
.lk-limewash .w0 { stop-color: #ffc874; stop-opacity: .95 }
.lk-limewash .w1 { stop-color: #ffc874; stop-opacity: .58 }
.lk-limewash .w2 { stop-color: #ffc874; stop-opacity: 0 }
.lk-limewash .hollow { fill: #bcada1 }
.lk-limewash .lit { opacity: 0; transition: opacity .5s }
.lk-limewash .lip { fill: none; stroke: #3a2620; stroke-width: 11; opacity: .46; transition: opacity .5s }
.lk-limewash .rim { fill: none; stroke: #f29f3d; stroke-width: 3.4; opacity: 0; transition: opacity .5s }
.lk-limewash .rim.soft { stroke: #ffc874; stroke-width: 7; }
.lk-limewash .clay { fill: #8a6a5b; transition: fill .5s }
.lk-limewash .fl { opacity: 0; transform-box: fill-box; transform-origin: 50% 100%; transition: opacity .4s, transform .4s }
.lk-limewash .fl path { fill: #fff3c0; stroke: #f29f3d; stroke-width: 1.7; stroke-linejoin: round; transform-box: fill-box; transform-origin: 50% 100% }
.lk-limewash[data-state="open"] .fl path { animation: lw-flame 3.2s ease-in-out infinite }
@keyframes lw-flame { 0%, 100% { transform: none } 50% { transform: scale(.96, 1.06) } }
.lk-limewash .shutter { opacity: 0 }
.lk-limewash .sill { fill: #f3e8d6; transition: fill .5s }
.lk-limewash .under { fill: #8a7768 }
.lk-limewash .cast { fill: #3a2620; opacity: .34 }
.lk-limewash[data-state="open"] .wash { opacity: 1 }
.lk-limewash[data-state="open"] .lit { opacity: 1 }
.lk-limewash[data-state="open"] .lip { stroke: #8a4a1c; opacity: .42 }
.lk-limewash[data-state="open"] .clay { fill: #a9573a }
.lk-limewash[data-state="open"] .fl { opacity: 1 }
.lk-limewash[data-state="open"] .sill { fill: #ffeccb }
.lk-limewash[data-state="open"][data-strength="fading"] .wash { transform: scale(.7, .56) }
.lk-limewash[data-state="open"][data-strength="fading"] :is(.w0, .w1, .w2) { stop-color: #f5ad74 }
.lk-limewash[data-state="open"][data-strength="fading"] .lit { opacity: .62 }
.lk-limewash[data-state="open"][data-strength="fading"] .fl { transform: scale(.72) }
.lk-limewash[data-state="open"][data-strength="fading"] .sill { fill: #f6dcc0 }
.lk-limewash[data-state="open"][data-strength="last-call"] .wash { opacity: 0 }
.lk-limewash[data-state="open"][data-strength="last-call"] .lit { opacity: 0 }
.lk-limewash[data-state="open"][data-strength="last-call"] .hollow { fill: #a39389 }
.lk-limewash[data-state="open"][data-strength="last-call"] .lip { stroke: #3a2620; opacity: .5 }
.lk-limewash[data-state="open"][data-strength="last-call"] .rim { opacity: 1 }
.lk-limewash[data-state="open"][data-strength="last-call"] .rim.soft { opacity: .45 }
.lk-limewash[data-state="open"][data-strength="last-call"] .fl { transform: scale(.34); opacity: .9 }
.lk-limewash[data-state="open"][data-strength="last-call"] .clay { fill: #8f5a44 }
.lk-limewash[data-state="open"][data-strength="last-call"] .sill { fill: #f3e8d6 }
.lk-limewash[data-state="ask"] .shutter { opacity: 1 }
.lk-limewash[data-state="ask"] .lit { opacity: .92 }
.lk-limewash[data-state="ask"] .lip { opacity: .3 }
.lk-limewash[data-state="ask"] .wash { opacity: .5; transform: translate(14%, 8%) scale(.34, .46) }
.fk-limewash { overflow: visible }
.fk-limewash .shadow { fill: none; stroke: #3a2620; stroke-width: 3.4; opacity: .26 }
.fk-limewash .shadow.f { fill: #3a2620; stroke: none }
.fk-limewash .bronze { fill: none; stroke: #33241b; stroke-width: 3.4 }
.fk-limewash .bronze.f { fill: #33241b; stroke: none }
.fk-limewash .edge { fill: none; stroke: #f2a44a; stroke-width: 1.05 }
.fk-limewash .ring-arc { fill: none; stroke: #3a2620; stroke-width: 1.3; stroke-linecap: round }
.fk-limewash .slab { fill: #f3e8d6 }
.fk-limewash .slab-u { fill: #8a7768 }
.fk-limewash .slab-s { fill: #3a2620; opacity: .36 }
:root[data-look] .struck .fk-limewash { animation: none }
:root[data-look] .struck .fk-limewash .body { animation: lk-hum .5s ease-out 3; transform-origin: 0 30px }
@media (prefers-reduced-motion: reduce) { .lk-limewash * { transition: none !important; animation: none !important } :root[data-look] .struck .fk-limewash .body { animation: none } }
`,
    artAlt: 'A painted study: a pale limewashed wall at dusk. A small lamp burns in an arched niche and its light climbs the plaster. A bronze tuning fork stands on a stone ledge and throws its shadow on the wall. In an earth-red wall to the right, somebody in a lit doorway raises a hand.',
    lantern(state, { strength = '', size = 64, cls = '' } = {}) {
      const k = ++n, w = `lw-w-${k}`, g = `lw-g-${k}`, c = `lw-c-${k}`
      return `<svg class="lantern lk-limewash ${cls}" data-state="${state}" data-strength="${strength}" viewBox="0 0 80 100" width="${size}" height="${Math.round(size * 1.25)}" aria-hidden="true" focusable="false">
  <defs>
    <radialGradient id="${w}" cx="50%" cy="70%" r="62%" fx="50%" fy="78%"><stop class="w0" offset="0"/><stop class="w1" offset=".45"/><stop class="w2" offset="1"/></radialGradient>
    <radialGradient id="${g}" cx="50%" cy="82%" r="80%"><stop offset="0" stop-color="#fff5cf"/><stop offset=".42" stop-color="#ffcf80"/><stop offset="1" stop-color="#ee9838"/></radialGradient>
    <clipPath id="${c}"><path d="${ARCH}"/></clipPath>
  </defs>
  <ellipse class="wash" cx="40" cy="40" rx="48" ry="58" fill="url(#${w})"/>
  <path class="hollow" d="${ARCH}"/>
  <path class="lit" d="${ARCH}" fill="url(#${g})"/>
  <g clip-path="url(#${c})">
    <path class="lip" d="${ARCH}" transform="translate(3 5.5)"/>
    <path class="rim soft" d="M24.6 86 V45 A15.4 15.4 0 0 1 55.4 45 V86"/>
    <path class="rim" d="M24.6 86 V45 A15.4 15.4 0 0 1 55.4 45 V86"/>
    <path class="clay" d="M32.6 85 L31 79 L35.8 75.2 H44.2 L49 79 L47.4 85 Z"/>
    <g class="fl"><path d="M40 75.2 C34.6 69.4 38.5 64.4 40 57 C41.5 64.4 45.4 69.4 40 75.2 Z"/></g>
    <g class="shutter"><rect x="23" y="27" width="22.4" height="58" fill="#2f4a66"/><path d="M30.4 29 V85 M37.9 28 V85" fill="none" stroke="#223950" stroke-width="1"/><rect x="44" y="27" width="1.6" height="58" fill="#1c2f43"/><circle cx="40.6" cy="62" r="1.7" fill="none" stroke="#ffc874" stroke-width="1.1"/></g>
  </g>
  <path class="cast" d="M12.5 92.2 H65 L62 97.4 H9.5 Z"/>
  <rect class="sill" x="15" y="85" width="50" height="4.7"/>
  <rect class="under" x="15" y="89.7" width="50" height="2.6"/>
</svg>`
    },
    fork({ size = 30 } = {}) {
      return `<svg class="fork-mark fk-limewash" viewBox="-24 -32 48 70" height="${size}" aria-hidden="true" focusable="false">
  <g class="wallshadow"><path class="shadow" d="${TINES}" transform="translate(-7.4 1.4)"/><path class="shadow f" d="${FOOT}" transform="translate(-7.4 1.4)"/></g>
  <path class="ring-arc" d="M-13.5 -26 Q-17.5 -17 -13.5 -8"/><path class="ring-arc" d="M13.5 -26 Q17.5 -17 13.5 -8"/>
  <path class="ring-arc" d="M-18.5 -29 Q-24.5 -17 -18.5 -5"/><path class="ring-arc" d="M18.5 -29 Q24.5 -17 18.5 -5"/>
  <g class="body"><path class="bronze" d="${TINES}"/><path class="bronze f" d="${FOOT}"/><path class="edge" d="M8.55 -28.4 V-4 M-6.25 -28.4 V-4 M1.15 6.4 V24.8"/></g>
  <g class="ledge"><path class="slab-s" d="M-20 34.4 H16 L14 37.6 H-22 Z"/><rect class="slab" x="-17" y="30" width="34" height="2.8"/><rect class="slab-u" x="-17" y="32.8" width="34" height="1.7"/></g>
</svg>`
    },
    mount(page) {
      // Walk times and time left are set large, like house numbers. The words stay the same; the number gets its own element.
      const number = (el, cls) => {
        if (!el || el.childElementCount) return
        const m = TIME.exec(el.textContent); if (!m) return
        const what = document.createElement('span'), num = document.createElement('span')
        what.className = 'lw-what'; what.textContent = m[1]
        num.className = cls; num.innerHTML = '<b></b> <i></i>'; num.firstChild.textContent = m[2]; num.lastChild.textContent = m[3]
        el.replaceChildren(what, num)
      }
      if (page === 'site') { for (const st of document.querySelectorAll('.house .st')) number(st, 'lw-num'); return }
      // the app draws its screens again whenever something changes, so watch the home screen and do the same to each friend's state line
      const home = document.getElementById('s-home'); if (!home) return
      const pass = () => { for (const st of home.querySelectorAll('.friend[data-state="open"] .state')) number(st, 'lw-num') }
      new MutationObserver(pass).observe(home, { childList: true }); pass()
    },
  })
})()
