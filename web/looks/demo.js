// The open demo of the app: /app?demo=1 (web/looks/looks.js loads this before the app starts). Sample data
// (demo-data.json: "Alex" and six friends), answered here in the browser. Nothing reaches the node: every call the
// app would make is answered from memory, and the app's storage is a throwaway copy, so a real sign-in on this
// device is neither read nor changed. Reload, and the demo starts again.
(() => {
  const MIN = 60e3, SAY = 'This is a demo. That part is switched off here.'

  // ---- storage: in memory, so the demo never sees or touches a real sign-in. The look choice still goes to the real one. ----
  const real = (() => { try { return window.localStorage } catch { return null } })()
  const mem = new Map([['opportune.token', 'demo']])
  const through = k => /^opportune\.look/.test(k)
  const fake = {
    getItem: k => (through(k) ? real?.getItem(k) ?? null : mem.has(String(k)) ? mem.get(String(k)) : null),
    setItem: (k, v) => { through(k) ? real?.setItem(k, v) : mem.set(String(k), String(v)) },
    removeItem: k => { through(k) ? real?.removeItem(k) : mem.delete(String(k)) },
    clear: () => mem.clear(), key: i => [...mem.keys()][i] ?? null, get length() { return mem.size },
  }
  try { Object.defineProperty(window, 'localStorage', { configurable: true, get: () => fake }) } catch {}

  // ---- the sample data, with its times moved to now ----
  const realFetch = window.fetch.bind(window)
  const data = realFetch('/web/looks/demo-data.json').then(r => r.json()).then(d => {
    d = JSON.parse(JSON.stringify(d).replaceAll('__ORIGIN__', location.origin))
    const shift = Date.now() - Date.parse(d.recordedAt), iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/
    const walk = v => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') for (const k in v) { if (typeof v[k] === 'string' && iso.test(v[k])) v[k] = new Date(Date.parse(v[k]) + shift).toISOString(); else walk(v[k]) } }
    walk(d)
    return d
  })
  let mine = null        // my porchlight, when I set one: { state, until (ms) | null, note }
  let myCall = null      // my "call me", when it is on: { until (ms), note, phone }
  const corrections = []
  const strength = (state, left) => (state !== 'open' ? null : left == null ? 'steady' : left > 45 ? 'strong' : left > 10 ? 'fading' : 'last-call')   // as server.js
  const myLight = d => {
    if (mine?.until && mine.until <= Date.now()) mine = null
    if (!mine) return { state: 'ask', source: 'default', until: null, then: null, remainingMin: null, strength: null, note: null }
    const left = mine.until ? Math.max(0, Math.ceil((mine.until - Date.now()) / MIN)) : null
    return { state: mine.state, source: 'status', until: mine.until ? new Date(mine.until).toISOString() : null, then: mine.until ? 'ask' : null, remainingMin: left, strength: strength(mine.state, left), note: mine.note || d.state.me.defaultNote || null }
  }
  const stateNow = d => {
    d.state.now = new Date().toISOString(); d.state.me.porchlight = myLight(d)
    // the friends' lights do not run down: each keeps the time it had left
    for (const f of d.state.friends) if (f.porchlight?.remainingMin != null) f.porchlight.until = new Date(Date.now() + f.porchlight.remainingMin * MIN).toISOString()
    for (const f of d.state.friends) if (f.callme?.remainingMin != null) f.callme.until = new Date(Date.now() + f.callme.remainingMin * MIN).toISOString()
    const lit = f => (f.callme?.on ? 0 : 2) + (f.porchlight?.state === 'open' ? 0 : 1)   // as server.js: "call me" first, then open porchlights
    d.state.friends.sort((a, b) => lit(a) - lit(b))
    if (myCall?.until <= Date.now()) myCall = null
    d.state.me.callme = myCall ? { on: true, until: new Date(myCall.until).toISOString(), remainingMin: Math.max(0, Math.ceil((myCall.until - Date.now()) / MIN)), note: myCall.note } : { on: false, until: null, remainingMin: null, note: null }
    if (myCall?.phone) d.state.me.hasPhone = true
    // the home feed (core/feed.js on a node): here only the friends with something on, lit first, plus a summary
    d.state.feed = d.state.friends.filter(f => f.callme?.on || f.porchlight?.state === 'open').map(f => ({ id: `friend:${f.id}`, type: 'friend', kind: f.callme?.on ? 'callMe' : 'porchlight', effort: 'very-cheap', live: true, rank: 0, friend: f }))
    d.state.shadows = d.state.shadows || []
    const on = d.state.feed.map(i => i.friend.name)
    d.state.me.summary = { text: `You look to be home, with a quiet evening ahead.${on.length ? ` ${on.slice(0, 2).join(' and ')} ${on.length === 1 ? 'has' : 'have'} something on right now, if you feel like company.` : ''}`, ai: true, traceId: 'demo', at: d.state.now }
    return d.state
  }
  const untilOf = s => {
    if (s.hours) return Date.now() + s.hours * 60 * MIN
    if (s.until === 'morning') { const t = new Date(); t.setHours(8, 0, 0, 0); if (t <= Date.now()) t.setDate(t.getDate() + 1); return +t }
    const t = Date.parse(s.until); return Number.isFinite(t) ? t : null
  }

  // ---- the calls ----
  const no = { status: 403, body: { error: SAY } }
  async function answer(method, path, body) {
    const d = await data, m = (re) => path.match(re)
    let x
    if (path === '/api/app/session') return { body: d.session }
    if (path === '/api/app/state') return { body: stateNow(d) }
    if (path === '/api/manage/me') return { body: d.manage }
    if (path === '/api/manage/map') return { body: d.map }
    if (path === '/api/app/corrections') { if (method === 'POST') corrections.unshift({ ...body, at: new Date().toISOString() }); return { body: method === 'POST' ? { ok: true } : corrections } }
    if (path === '/api/app/summary/wrong') { corrections.unshift({ key: 'summary', believed: d.state.me.summary?.text, actually: body?.actually || null, at: new Date().toISOString() }); return { body: { ok: true } } }
    if (path === '/api/app/party-links' && method === 'GET') return { body: { links: [] } }
    if (path === '/api/app/me' && method === 'PATCH') { d.session.declinedSources = body.declinedSources || []; return { body: { declinedSources: d.session.declinedSources } } }
    if (path === '/api/manage/policy' && method === 'PATCH') { Object.assign(d.manage.policy, body); return { body: { policy: d.manage.policy } } }
    if ((x = m(/^\/api\/manage\/decisions\/([\w-]+)\/rate$/))) {
      const dec = d.manage.decisions.find(c => c.id === x[1]); if (!dec) return { status: 404, body: { error: 'not found' } }
      Object.assign(dec, { rating: body.rating, ratingNote: body.note || null, ratedAt: new Date().toISOString() }); return { body: { decision: dec } }
    }
    if ((x = m(/^\/api\/manage\/friends\/([\w-]+)$/)) && method === 'PATCH') {
      const f = d.manage.friends.find(c => c.id === x[1]); if (!f) return { status: 404, body: { error: 'not found' } }
      const { grants, ...rest } = body || {}
      Object.assign(f.rel, rest); if (grants) { f.rel.grants = { ...f.rel.grants, ...grants }; f.rel.effectiveGrants = { ...f.rel.effectiveGrants, ...grants } }
      const sf = d.state.friends.find(c => c.id === f.id); if (sf && 'circles' in rest) sf.circles = rest.circles.map(id => d.manage.circles.find(c => c.id === id)?.name).filter(Boolean)
      if ('policy' in rest) f.rel.policy = rest.policy || {}
      return { body: { friend: f } }
    }
    // circles: kept in the page only (a reload starts over), like everything else in the demo
    const circleOut = c => ({ ...c, members: d.manage.friends.filter(f => f.rel.circles?.includes(c.id)).length })
    if (path === '/api/manage/circles' && method === 'GET') return { body: { circles: d.manage.circles.map(circleOut), schema: d.manage.circleSchema } }
    if (path === '/api/manage/circles' && method === 'POST') {
      const c = { id: `demo-${Date.now()}`, key: null, name: String(body?.name || '').trim().slice(0, 40) || 'New circle', position: d.manage.circles.length, isDefault: false, policy: body?.policy || {} }
      d.manage.circles.push(c); return { body: { circle: circleOut(c) } }
    }
    if ((x = m(/^\/api\/manage\/circles\/([\w-]+)$/))) {
      const c = d.manage.circles.find(c => c.id === x[1]); if (!c) return { status: 404, body: { error: 'no such circle' } }
      if (method === 'DELETE') { d.manage.circles = d.manage.circles.filter(y => y !== c); for (const f of d.manage.friends) f.rel.circles = (f.rel.circles || []).filter(id => id !== c.id); return { body: { ok: true, circles: d.manage.circles.map(circleOut) } } }
      if (body?.name) c.name = String(body.name).trim().slice(0, 40)
      if (body?.isDefault) for (const y of d.manage.circles) y.isDefault = y === c
      if (body?.policy) { const p = { ...c.policy, kinds: { ...(c.policy.kinds || {}) } }; for (const [k, v] of Object.entries(body.policy)) { if (k === 'kinds') for (const [kk, vv] of Object.entries(v || {})) { if (vv == null) delete p.kinds[kk]; else p.kinds[kk] = vv } else if (v == null) delete p[k]; else p[k] = v } c.policy = p }
      return { body: { circle: circleOut(c) } }
    }
    if ((x = m(/^\/api\/app\/friends\/([\w-]+)\/dropin$/))) {
      const f = d.state.friends.find(c => c.id === x[1]), pl = f?.porchlight?.state
      return { body: { ...d.dropin, friend: { id: f?.id, name: f?.name }, answer: pl === 'open' ? 'yes' : pl === 'closed' ? 'no' : 'likely', reason: pl === 'open' ? 'porchlight is open' : pl === 'closed' ? 'porchlight is off' : 'they get a yes-or-veto nudge', revealed: {} } }
    }
    if (path.startsWith('/ingest/')) {
      const b = body || {}
      if (b.callme) myCall = b.callme.on ? { until: Date.now() + (b.callme.minutes || 60) * MIN, note: b.callme.note || null, phone: b.callme.phone || null } : null
      if (b.status) mine = { state: b.status.porchlight, until: untilOf(b.status), note: b.status.note || null }
      if (b.nudgeResponse) for (const list of [d.state.nudges, d.manage.nudges]) { const n = list.find(c => c.id === b.nudgeResponse.nudgeId); if (n) Object.assign(n, { response: b.nudgeResponse.key, responded_at: new Date().toISOString() }) }
      if ('defaultNote' in b) d.state.me.defaultNote = b.defaultNote || ''
      if ('story' in b) d.state.me.story = b.story || ''
      return { body: { ok: true } }
    }
    return method === 'GET' ? { status: 404, body: { error: 'not in the demo' } } : no
  }
  // Everything the app could send to the node is answered here. Only files (/web, /site pages) and the comment tool go out.
  const ours = u => u.origin === location.origin && !u.pathname.startsWith('/web/') && !u.pathname.startsWith('/api/look-comments') && (/^\/(api|app|ingest|i|q|friend|nudge|suggest)(\/|$)/.test(u.pathname))
  window.fetch = async (input, init = {}) => {
    const u = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href)
    const method = String(init.method || (typeof input === 'object' && input.method) || 'GET').toUpperCase()
    if (!ours(u)) { if (u.origin === location.origin && method !== 'GET' && !u.pathname.startsWith('/api/look-comments')) return new Response(JSON.stringify({ error: SAY }), { status: 403, headers: { 'content-type': 'application/json' } }); return realFetch(input, init) }
    let body = null; try { body = init.body ? JSON.parse(init.body) : null } catch {}
    await new Promise(r => setTimeout(r, 90))
    const a = await answer(method, u.pathname, body)
    return new Response(JSON.stringify(a.body), { status: a.status || 200, headers: { 'content-type': 'application/json' } })
  }
  navigator.sendBeacon = () => false

  // ---- on the page: say that it is a demo, drop the app's own feedback mark, bring the comment tool ----
  document.documentElement.dataset.demo = ''
  document.addEventListener('DOMContentLoaded', () => {
    const st = document.createElement('style')
    st.textContent = '.fb-mark { display: none !important } #who::after { content: " · demo"; opacity: .75 }'
    document.head.append(st)
    const s = document.createElement('script'); s.src = '/web/looks/comments.js'; document.body.append(s)
  })
})()
