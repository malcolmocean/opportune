// At Home: a card in the door frame. The lamp is a small engraving; its light is one flat ochre disc.
// on = the disc · fading = three bands of it · last call = one band · ask = a dashed ring (knock first) · closed = outline only.
(() => {
  let n = 0
  const rays = Array.from({ length: 14 }, (_, i) => { const a = (i / 14) * Math.PI * 2 + 0.22, r0 = 34, r1 = i % 2 ? 38.5 : 42; return Math.sin(a) < -0.86 ? '' : `M${(40 + Math.cos(a) * r0).toFixed(1)} ${(54 + Math.sin(a) * r0).toFixed(1)} L${(40 + Math.cos(a) * r1).toFixed(1)} ${(54 + Math.sin(a) * r1).toFixed(1)}` }).join(' ')
  window.opportuneLooks.register('athome', {
    label: 'At Home',
    themeColor: '#21433d',
    fonts: 'https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,500;0,600;1,500;1,600&family=Josefin+Sans:wght@400;600&family=Newsreader:ital,opsz,wght@0,6..72,400;0,6..72,500;0,6..72,600;1,6..72,400&display=swap',
    css: `
.lk-athome { color: #2b2a32; overflow: visible }
.lk-athome .ink { fill: none; stroke: currentColor; stroke-width: 2.2; stroke-linejoin: round; stroke-linecap: round }
.lk-athome .hood { fill: currentColor }
.lk-athome .glass { fill: #f6f0e2 }
.lk-athome .disc, .lk-athome .band { fill: #d99a31; opacity: 0; transition: opacity .35s }
.lk-athome .rays { fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; opacity: 0; transition: opacity .35s }
.lk-athome .knock { fill: none; stroke: #d99a31; stroke-width: 2.4; stroke-dasharray: 3.2 5; opacity: 0 }
.lk-athome .blind { stroke-width: 1.1; opacity: 0 }
.lk-athome[data-state="open"] .disc, .lk-athome[data-state="open"] .rays { opacity: 1 }
.lk-athome[data-state="open"] .glass { fill: #fff3cf }
.lk-athome[data-state="open"][data-strength="fading"] :is(.disc, .rays), .lk-athome[data-state="open"][data-strength="last-call"] :is(.disc, .rays) { opacity: 0 }
.lk-athome[data-state="open"][data-strength="fading"] .band, .lk-athome[data-state="open"][data-strength="last-call"] .band.mid { opacity: 1 }
.lk-athome[data-state="ask"] .knock { opacity: 1 }
.lk-athome[data-state="closed"] .blind { opacity: .8 }
.lk-athome[data-state="closed"] { opacity: .78 }
.fk-athome { overflow: visible }
`,
    artAlt: 'A painted green front door with an enamel number, a brass bell, and a card that reads: At Home, Saturdays 9 to 12.',
    lantern(state, { strength = '', size = 64, cls = '' } = {}) {
      const id = `ah-clip-${++n}`
      return `<svg class="lantern lk-athome ${cls}" data-state="${state}" data-strength="${strength}" viewBox="0 0 80 100" width="${size}" height="${Math.round(size * 1.25)}" aria-hidden="true" focusable="false">
  <defs><clipPath id="${id}"><circle cx="40" cy="54" r="30"/></clipPath></defs>
  <circle class="disc" cx="40" cy="54" r="30"/>
  <g class="bands" clip-path="url(#${id})"><rect class="band" x="8" y="33" width="64" height="8"/><rect class="band mid" x="8" y="50" width="64" height="9"/><rect class="band" x="8" y="68" width="64" height="8"/></g>
  <circle class="knock" cx="40" cy="54" r="29"/>
  <path class="rays" d="${rays}"/>
  <g class="ink">
    <path class="glass" d="M28 42 H52 L49 72 H31 Z"/>
    <path class="blind" d="M30 48 L36 42 M30.5 56 L44 42 M31 64 L51 43 M32 71 L50 52 M39 72 L49.5 61"/>
    <path class="hood" d="M22.5 42 L40 28.5 L57.5 42 Z"/>
    <path d="M40 28.5 V17 M36 17 H44 M30 77 H50"/>
  </g>
</svg>`
    },
    // a printer's ornament: one weight, slightly flared ends, standing on a short rule
    fork({ size = 30 } = {}) {
      return `<svg class="fork-mark fk-athome" viewBox="-22 -30 44 66" height="${size}" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-linecap="round">
  <path class="ring-arc" d="M-15 -22 Q-19 -14 -15 -6" stroke-width="1.6"/><path class="ring-arc" d="M15 -22 Q19 -14 15 -6" stroke-width="1.6"/>
  <path class="ring-arc" d="M-20 -25 Q-26 -14 -20 -3" stroke-width="1.6"/><path class="ring-arc" d="M20 -25 Q26 -14 20 -3" stroke-width="1.6"/>
  <path d="M-8 -26 V0 A8 8 0 0 0 8 0 V-26 M0 8 V25" stroke-width="3.4"/>
  <path d="M-10.2 -26 H-5.8 M5.8 -26 H10.2" stroke-width="2.2"/>
  <circle cx="0" cy="27" r="3" fill="currentColor" stroke="none"/>
  <path class="stand" d="M-13 33 H13" stroke-width="1.6"/>
</svg>`
    },
    mount(page) {
      if (page !== 'site') return
      // the door furniture: an enamel number and a brass bell, either side of the cards
      const hero = document.querySelector('.lp-hero')
      hero.insertAdjacentHTML('beforeend', '<div class="ah-plate" aria-hidden="true"><span>26</span></div><div class="ah-bell" aria-hidden="true"><i></i><small>Press</small></div>')
    },
  })
})()
