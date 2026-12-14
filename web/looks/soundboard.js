// Soundboard: a fork needs wood under its foot to be heard. Spruce ground, blued steel ink, an oak lantern with amber glass.
// off = cold grey-green glass · on = amber, brightest in the middle · fading = the bright core shrinks ·
// last call = a small ember in a ring of red felt · ask = a felt damper drawn over the glass, light below it.
(() => {
  let n = 0
  window.opportuneLooks.register('soundboard', {
    label: 'Soundboard',
    themeColor: '#efe2c6',
    fonts: 'https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600&family=Newsreader:ital,opsz,wght@0,6..72,400;0,6..72,500;0,6..72,600;1,6..72,400;1,6..72,500&display=swap',
    css: `
.lk-soundboard { overflow: visible }
.lk-soundboard .sb-oak { fill: #5a3a1f }
.lk-soundboard .sb-oak-lt { fill: #8a5f33 }
.lk-soundboard .sb-dark { fill: #2c1a0d }
.lk-soundboard .sb-peg { fill: #140c06 }
.lk-soundboard .sb-glass { fill: #8e9a8b }
.lk-soundboard .sb-sheen { fill: #fff; opacity: .2; transition: opacity .5s ease }
.lk-soundboard :is(.sb-halo, .sb-amber, .sb-core, .sb-ember, .sb-ring, .sb-felt) { opacity: 0; transition: opacity .5s ease, transform .5s ease }
.lk-soundboard :is(.sb-halo, .sb-core) { transform-box: fill-box; transform-origin: center }
.lk-soundboard .sb-ember { fill: #f6bb4e }
.lk-soundboard .sb-ring { fill: none; stroke: #9e342a; stroke-width: 3.4 }
.lk-soundboard .sb-felt rect { fill: #59675d }
.lk-soundboard .sb-felt .sb-under { fill: #9e342a }
.lk-soundboard[data-state="open"] :is(.sb-halo, .sb-amber, .sb-core) { opacity: 1 }
.lk-soundboard[data-state="open"] .sb-sheen, .lk-soundboard[data-state="ask"] .sb-sheen { opacity: 0 }
.lk-soundboard[data-state="open"][data-strength="fading"] .sb-amber { opacity: .74 }
.lk-soundboard[data-state="open"][data-strength="fading"] .sb-core { transform: scale(.45) }
.lk-soundboard[data-state="open"][data-strength="fading"] .sb-halo { opacity: .5; transform: scale(.8) }
.lk-soundboard[data-state="open"][data-strength="last-call"] .sb-amber { opacity: .34 }
.lk-soundboard[data-state="open"][data-strength="last-call"] .sb-core { opacity: 0; transform: scale(.2) }
.lk-soundboard[data-state="open"][data-strength="last-call"] .sb-halo { opacity: .28; transform: scale(.5) }
.lk-soundboard[data-state="open"][data-strength="last-call"] :is(.sb-ember, .sb-ring) { opacity: 1 }
.lk-soundboard[data-state="open"][data-strength="last-call"] .sb-ember { animation: sb-ember 2.8s ease-in-out infinite }
.lk-soundboard[data-state="ask"] :is(.sb-amber, .sb-felt) { opacity: 1 }
.lk-soundboard[data-state="ask"] .sb-halo { opacity: .34; transform: translateY(16%) scale(.62) }
@keyframes sb-ember { 50% { opacity: .62 } }
@media (prefers-reduced-motion: reduce) { .lk-soundboard * { animation: none !important; transition: none !important } }
.fk-soundboard { overflow: visible; --fk-steel: #2f3e52; --fk-warm: #e9a23b; --fk-wood: #e4cb93; --fk-edge: #76552a; --fk-ring: #9a6414 }
.fk-soundboard .fk-steel { stroke: var(--fk-steel); stroke-width: 4.7; stroke-linejoin: round }
.fk-soundboard .fk-warm { stroke: var(--fk-warm); stroke-width: 1 }
.fk-soundboard .fk-wood { fill: var(--fk-wood); stroke: var(--fk-edge); stroke-width: .85; stroke-linejoin: round }
.fk-soundboard .fk-top { fill: #f1dfb2 }
.fk-soundboard .fk-end { fill: #d3b77e }
.fk-soundboard .fk-label { fill: #fbf4e1; stroke: var(--fk-edge); stroke-width: .35 }
.fk-soundboard .fk-grain { stroke: var(--fk-edge); stroke-width: .5; opacity: .4 }
.fk-soundboard .fk-hole { fill: #36261a }
.fk-soundboard .fk-collar { fill: #c9a05a; stroke: var(--fk-edge); stroke-width: .5; stroke-linejoin: round }
.fk-soundboard .ring-arc { stroke: var(--fk-ring); stroke-width: 1.2; stroke-linecap: round }
`,
    artAlt: 'A painted still life: a blued steel tuning fork standing in a spruce resonator box, a felt striker on the table, and an oak lantern with glowing amber glass.',
    // an oak lantern in the Greene & Greene manner: wide flat cap, a cloud-lift rail, square ebony pegs at the joints
    lantern(state, { strength = '', size = 64, cls = '' } = {}) {
      const k = ++n
      return `<svg class="lantern lk-soundboard ${cls}" data-state="${state}" data-strength="${strength}" viewBox="0 0 80 100" width="${size}" height="${Math.round(size * 1.25)}" aria-hidden="true" focusable="false">
  <defs>
    <radialGradient id="sb-h-${k}"><stop offset="0" stop-color="#f6bd5a" stop-opacity=".7"/><stop offset=".45" stop-color="#e9a23b" stop-opacity=".3"/><stop offset="1" stop-color="#e9a23b" stop-opacity="0"/></radialGradient>
    <radialGradient id="sb-c-${k}"><stop offset="0" stop-color="#fff8de"/><stop offset=".45" stop-color="#ffe6a3" stop-opacity=".9"/><stop offset="1" stop-color="#f3b44d" stop-opacity="0"/></radialGradient>
    <linearGradient id="sb-a-${k}" x1="0" x2="1" y1="0" y2="0"><stop offset="0" stop-color="#dd8d27"/><stop offset=".5" stop-color="#eeab43"/><stop offset="1" stop-color="#dd8d27"/></linearGradient>
  </defs>
  <circle class="sb-halo" cx="40" cy="55" r="52" fill="url(#sb-h-${k})"/>
  <rect class="sb-dark" x="38.6" y="0" width="2.8" height="13"/>
  <rect class="sb-glass" x="19" y="22" width="42" height="64"/>
  <path class="sb-sheen" d="M23 62 L37 26 H44 L27 70 Z"/>
  <rect class="sb-amber" x="19" y="22" width="42" height="64" fill="url(#sb-a-${k})"/>
  <ellipse class="sb-core" cx="40" cy="57" rx="18" ry="28" fill="url(#sb-c-${k})"/>
  <circle class="sb-ring" cx="40" cy="61" r="8.8"/>
  <circle class="sb-ember" cx="40" cy="61" r="4.4"/>
  <g class="sb-felt"><rect x="19" y="22" width="42" height="39"/><rect class="sb-under" x="19" y="61" width="42" height="3.6"/></g>
  <path class="sb-oak-lt" d="M13 12 H67 V16.4 H13 Z"/>
  <path class="sb-oak" d="M6.5 23.4 H73.5 L67 16 H13 Z"/>
  <rect class="sb-oak" x="15" y="21" width="5" height="69"/><rect class="sb-oak" x="60" y="21" width="5" height="69"/>
  <path class="sb-oak" d="M20 31 H30 L33 34 H47 L50 31 H60 V34.8 H51.5 L48.5 37.8 H31.5 L28.5 34.8 H20 Z"/>
  <rect class="sb-oak" x="38.7" y="37" width="2.6" height="49"/>
  <rect class="sb-oak" x="12.5" y="85" width="55" height="5.6"/><rect class="sb-dark" x="17" y="90.6" width="46" height="2.8"/>
  <path class="sb-peg" d="M15.8 31.2 h3.4 v3.4 h-3.4 Z M60.8 31.2 h3.4 v3.4 h-3.4 Z M15.8 86.1 h3.4 v3.4 h-3.4 Z M60.8 86.1 h3.4 v3.4 h-3.4 Z"/>
</svg>`
    },
    // the real object: flat blued steel, one warm line down the lamp side, standing in its spruce resonator box
    fork({ size = 30 } = {}) {
      return `<svg class="fork-mark fk-soundboard" viewBox="-22 -36 44 70" height="${size}" aria-hidden="true" focusable="false" fill="none">
  <path class="ring-arc" d="M-13.5 -31 Q-17.5 -22 -13.5 -13"/><path class="ring-arc" d="M13.5 -31 Q17.5 -22 13.5 -13"/>
  <path class="ring-arc" d="M-18 -33.5 Q-23.5 -22 -18 -10.5"/><path class="ring-arc" d="M18 -33.5 Q23.5 -22 18 -10.5"/>
  <g class="fk-box">
    <path class="fk-wood fk-end" d="M12 17 L20 13 V28.5 L12 32.5 Z"/>
    <path class="fk-hole" d="M13.7 18.9 L18.3 16.6 V27.2 L13.7 29.5 Z"/>
    <path class="fk-wood fk-top" d="M-20 17 H12 L20 13 H-12 Z"/>
    <path class="fk-wood" d="M-20 17 H12 V32.5 H-20 Z"/>
    <path class="fk-grain" d="M-18 20.8 H10 M-18 24.6 H10 M-18 28.6 H10"/>
    <path class="fk-label" d="M-16.5 23.6 H-8 V29.2 H-16.5 Z"/>
  </g>
  <path class="fk-steel" d="M-7 -34 V-8 A7 7 0 0 0 7 -8 V-34 M0 -1 V14.4"/>
  <path class="fk-warm" d="M7.8 -33.4 V-9.4"/>
  <path class="fk-collar" d="M-3.4 13.4 H3.4 V16 H-3.4 Z"/>
</svg>`
    },
    mount(page) {
      if (page !== 'site') return
      // the hero is a two-light oak frame: the still life in one, the lamp you can try in the other
      document.querySelector('.lp-hero')?.insertAdjacentHTML('beforeend', '<div class="sb-frame" aria-hidden="true"></div><div class="sb-mullion" aria-hidden="true"></div>')
    },
  })
})()
