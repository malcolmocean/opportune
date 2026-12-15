// Cut paper: collage. Every shape is a sheet of painted paper, cut with straight snips and laid with a small hard shadow.
// The lamp is a paper house. off = shutters of dark blue paper, door shut · on = the windows are holes with yellow behind,
// the door stands open and a wedge of yellow lies on the street · fading = a shorter wedge · last call = only the windows
// · ask = the door ajar, one window lit, a sliver of light.
// last call was "only the windows" (door shut); friends read a lit house with a shut door as "go away", so since
// 2026-12-15 the door stays open at last call, with only a stub of light on the step.
// A house is its household's avatar: wall, roof and door colours and the roof's shape come from CSS variables
// (--lk-wall, --lk-roof, --lk-door; --lk-gable / --lk-flat / --lk-hip: inline or none), set per card by the stylesheets.
(() => {
  // a piece of paper: its shadow, then the piece
  const pc = (cls, pts) => `<polygon class="sh" points="${pts}" transform="translate(1.2 1.6)"/><polygon class="${cls}" points="${pts}"/>`
  // a hole in the wall: what is behind it, and the shadow the wall drops into it along the top and the left
  const hole = (cls, [a, b, c, d]) => `<polygon class="${cls}" points="${[a, b, c, d].join(' ')}"/><polygon class="in" points="${a} ${b} ${b[0]},${b[1] + 1.7} ${a[0] + 1.3},${a[1] + 1.7} ${d[0] + 1.3},${d[1]} ${d}"/>`
  const W1 = [[21, 43.5], [32, 43], [32.5, 55], [21, 55.5]], W2 = [[48, 43], [59, 43.5], [59, 55.5], [47.5, 55]]
  const DOOR = [[21, 60], [33, 59.5], [33.5, 77.5], [21, 77.5]]
  const win = (cls, w) => `<g class="win ${cls}">${hole('lit', w)}<g class="shut">${pc('pane', w.join(' '))}</g></g>`
  const HOUSE = `
  <g class="street">${pc('st', '0,75.5 79,74 80,96.5 1.5,98')}</g>
  <polygon class="wedge full" points="21,77 33.5,77 58,95.5 5,97"/>
  <polygon class="wedge half" points="21,77 33.5,77 45,86.5 13,87.5"/>
  <polygon class="wedge stub" points="21,77 33.5,77 37.5,81.5 17.5,82"/>
  <polygon class="wedge sliver" points="29.5,77 33.5,77 44,95 36,95.8"/>
  <g class="v-gable">${pc('wall', '53,17 60.5,16.5 61,34 53,34')}${pc('wall', '14,38 65.5,37 66.5,77 13.5,77.5')}${pc('roof', '6.5,40 39.5,10.5 73.5,39')}</g>
  <g class="v-hip">${pc('wall', '14,38 65.5,37 66.5,77 13.5,77.5')}${pc('roof', '7,40 19,18 61,17 73.5,39')}</g>
  <g class="v-flat">${pc('wall', '15,21 65,20 66.5,77 13.5,77.5')}${pc('roof', '10.5,15 70,14 70.5,22.5 10,23.5')}${pc('pane', '21,27.5 32,27 32.5,37 21,37.5')}${pc('pane', '48,27 59,27.5 59,37.5 47.5,37')}</g>
  ${win('w1', W1)}${win('w2', W2)}
  <g class="door">${hole('glow', DOOR)}
    <g class="leaf is-shut">${pc('dr', DOOR.join(' '))}</g>
    <g class="leaf is-ajar">${pc('dr', '21,60 29.2,59.7 29.5,77.5 21,77.5')}</g>
    <g class="leaf is-open">${pc('dr', '33.5,59.5 41,62.5 41,79.5 33.5,77.5')}</g>
  </g>`
  const FORK = 'M-9.8 -26.4 L-5.2 -27 L-4.9 -1.5 L-3.4 2.8 L0 4.4 L3.5 3 L5 -1.5 L5.3 -26.6 L9.8 -27 L10 1.5 L8.6 7 L5.6 10.4 L2.5 11.8 L2.3 28 L-2.3 28 L-2.5 11.8 L-5.6 10.4 L-8.6 7 L-10 1.5 Z'
  const BASE = 'M-15 26.6 L15.5 25.8 L16 31.4 L-14.5 32.2 Z'
  const leaf = cls => `<i class="cp-leaf ${cls}"></i>`
  window.opportuneLooks.register('cutpaper', {
    label: 'Cut paper',
    themeColor: '#efe2c8',
    fonts: 'https://fonts.googleapis.com/css2?family=Figtree:ital,wght@0,400;0,500;0,600;0,700;1,400&family=Young+Serif&display=swap',
    css: `
.lantern.lk-cutpaper { overflow: visible }
.lk-cutpaper .sh { fill: rgba(74,53,36,.24) }
.lk-cutpaper .in { fill: rgba(74,53,36,.3) }
.lk-cutpaper .st { fill: var(--lk-street, #2f4763) }
.lk-cutpaper .wall { fill: var(--lk-wall, #f4efe2) }
.lk-cutpaper .roof { fill: var(--lk-roof, #c2503a) }
.lk-cutpaper .dr { fill: var(--lk-door, #d9683f) }
.lk-cutpaper .pane { fill: #2f4763 }
.lk-cutpaper .lit, .lk-cutpaper .wedge { fill: #ffd257 }
.lk-cutpaper .glow { fill: #fff1b8 }
.lk-cutpaper .v-gable { display: var(--lk-gable, inline) }
.lk-cutpaper .v-flat { display: var(--lk-flat, none) }
.lk-cutpaper .v-hip { display: var(--lk-hip, none) }
.lk-cutpaper .street { display: var(--lk-street-show, inline) }
.lk-cutpaper .wedge, .lk-cutpaper .is-ajar, .lk-cutpaper .is-open { display: none }
.lk-cutpaper[data-state="open"] .shut, .lk-cutpaper[data-state="open"] .is-shut { display: none }
.lk-cutpaper[data-state="open"] .is-open, .lk-cutpaper[data-state="open"] .wedge.full { display: inline }
.lk-cutpaper[data-state="open"][data-strength="fading"] .wedge.full { display: none }
.lk-cutpaper[data-state="open"][data-strength="fading"] .wedge.half { display: inline }
.lk-cutpaper[data-state="open"][data-strength="last-call"] .wedge.full { display: none }
.lk-cutpaper[data-state="open"][data-strength="last-call"] .wedge.stub { display: inline }
.lk-cutpaper[data-state="ask"] .w1 .shut, .lk-cutpaper[data-state="ask"] .is-shut { display: none }
.lk-cutpaper[data-state="ask"] .is-ajar, .lk-cutpaper[data-state="ask"] .wedge.sliver { display: inline }
.fk-cutpaper { overflow: visible }
.fk-cutpaper .sh { fill: rgba(74,53,36,.24) }
.fk-cutpaper .tines { fill: currentColor }
.fk-cutpaper .base { fill: var(--fk-base, #d9683f) }
.fk-cutpaper .r1 { fill: var(--fk-ring1, #d9683f) }
.fk-cutpaper .r2 { fill: var(--fk-ring2, #c98aa0) }
`,
    artAlt: 'A street of houses cut from coloured paper under a dusk-pink sky. One door stands open and a wedge of yellow light lies across the street.',
    lantern(state, { strength = '', size = 64, cls = '' } = {}) {
      return `<svg class="lantern lk-cutpaper ${cls}" data-state="${state}" data-strength="${strength}" viewBox="0 0 80 100" width="${size}" height="${Math.round(size * 1.25)}" aria-hidden="true" focusable="false">${HOUSE}
</svg>`
    },
    // one piece of dark blue paper, standing on a strip; two short cut strips each side when it rings
    fork({ size = 30 } = {}) {
      return `<svg class="fork-mark fk-cutpaper" viewBox="-22 -30 44 66" height="${size}" aria-hidden="true" focusable="false">
  <polygon class="ring-arc r1" points="-13.2,-23.5 -11.4,-22.6 -13.4,-15 -11.6,-7.4 -13.4,-6.5 -15.8,-15"/><polygon class="ring-arc r2" points="-18.6,-26 -16.8,-25 -19.6,-15 -17,-5 -18.8,-4 -22,-15"/>
  <polygon class="ring-arc r1" points="13.2,-23.5 11.4,-22.6 13.4,-15 11.6,-7.4 13.4,-6.5 15.8,-15"/><polygon class="ring-arc r2" points="18.6,-26 16.8,-25 19.6,-15 17,-5 18.8,-4 22,-15"/>
  <g class="stand"><path class="sh" d="${BASE}" transform="translate(1 1.4)"/><path class="base" d="${BASE}"/></g>
  <path class="sh" d="${FORK}" transform="translate(1 1.4)"/><path class="tines" d="${FORK}"/>
</svg>`
    },
    mount(page) {
      if (page !== 'site') return
      // the plate behind the pitch: sky, a hill, the moon, the street the house stands on, one leaf in the corner
      document.querySelector('.lp-hero')?.insertAdjacentHTML('afterbegin', `<div class="cp-scene" aria-hidden="true"><i class="cp-sky"></i><i class="cp-moon"></i><i class="cp-hill"></i><i class="cp-street"></i>${leaf('cp-leaf-a')}</div>`)
      document.querySelector('.lp-foot')?.insertAdjacentHTML('afterbegin', `<div class="cp-scene" aria-hidden="true">${leaf('cp-leaf-c')}${leaf('cp-leaf-d')}</div>`)
    },
  })
})()
