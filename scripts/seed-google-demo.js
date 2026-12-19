// The second user for the Google verification demo (docs/google-verification/): a friend who is on opportune, so that
// "you are both going", "a contact joined", "Add to Google Calendar" and "Save to my Google contacts" happen on cue.
// Names and events come from docs/google-verification/demo-data.json. Every step can run again: it finds what it made.
//
//   node --env-file=.env scripts/seed-google-demo.js start    before the demo person signs up: makes the friend and prints the invite link
//   node --env-file=.env scripts/seed-google-demo.js plans    after Connect Google and the first read: the shared event, and a nudge to say yes to
//   node --env-file=.env scripts/seed-google-demo.js join     the starred contact joins opportune (run it while the video shows People)
//   node --env-file=.env scripts/seed-google-demo.js status   what is there
//
// It runs beside the node, on the node's database (as scripts/seed-feed.js does). It refuses to run on a node whose
// host name does not start with "staging." (or is not this machine), unless GOOGLE_DEMO_SEED=1.
// The Judge here is the stub (no model call), so each chance becomes a nudge at once. Nudges still wait for the end of
// the person's quiet hours (23:00 to 08:00): record in the daytime.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const DATA = JSON.parse(readFileSync(new URL('../docs/google-verification/demo-data.json', import.meta.url), 'utf8'))
const KV = 'googleDemo'   // { friendId, inviteCode, joinerId, planNudgeId }
const isShadow = p => p?.onboarding?.step === 'shadow'
const sleep = ms => new Promise(r => setTimeout(r, ms))
// The Judge and the channels work in the background: wait until `fn` gives something, or give up.
const until = async (fn, ms = 3000) => { for (let t = 0; t < ms; t += 25) { const v = fn(); if (v) return v; await sleep(25) } return fn() }

export function allowed(ctx, env = process.env) {
  const host = new URL(ctx.people.nodeUrl).hostname
  return env.GOOGLE_DEMO_SEED === '1' || host.startsWith('staging.') || ['localhost', '127.0.0.1', 'node.test'].includes(host)
}

// The friend (made once) and a live invite from them. → { friend, invite: { code, url }, friendApp }
export async function start(ctx, data = DATA) {
  const st = ctx.db.kvGet(KV) || {}
  let friend = st.friendId && ctx.people.get(st.friendId)
  if (!friend) {
    friend = ctx.people.create({ displayName: data.friend.name, tz: 'America/Los_Angeles' })
    ctx.people.update(friend.id, { onboarding: { step: 'done', via: 'demo' }, story: data.friend.story })
    ctx.people.bind(friend.id, 'phone', data.friend.phone)   // their own, verified: goes into "Save to my Google contacts" while call me is on
  }
  // call me on for the next hours: that is when a friend offers their number
  await ctx.observations.ingest(friend.id, 'manual', [{ kind: 'callme', until: new Date(Date.now() + 8 * 3600e3).toISOString(), data: { on: true, note: data.friend.callMeNote } }])
  let code = st.inviteCode && ctx.people.peekInvite(st.inviteCode) ? st.inviteCode : null
  if (!code && !demoPerson(ctx, { ...st, friendId: friend.id })) code = ctx.people.invite(friend.id, { inviteeName: data.demoAccount.firstName, circle: 'seek' }).code
  ctx.db.kvSet(KV, { ...st, friendId: friend.id, inviteCode: code || st.inviteCode || null })
  const { appUrl } = await import('../web/routes.js')
  return { friend: ctx.people.get(friend.id), invite: code ? { code, url: `${ctx.people.nodeUrl}/i/${code}` } : null, friendApp: appUrl(ctx, friend.id) }
}

// The demo person: whoever joined with the friend's invite (the friend's one friend who is a member and is not the joiner we made).
export function demoPerson(ctx, st = ctx.db.kvGet(KV) || {}) {
  if (!st.friendId) return null
  return ctx.people.friendsOf(st.friendId).map(f => ctx.people.get(f.id)).find(p => p && !p.remote && !isShadow(p) && p.id !== st.joinerId) || null
}

// After the demo person connected Google and the calendar was read: the friend gets the same event (→ "you are both
// going"), and the demo person gets a nudge to say yes to (→ "Add to Google Calendar"). → { ok, missing: [], did: [] }
export async function plans(ctx, data = DATA) {
  const st = ctx.db.kvGet(KV) || {}
  const me = demoPerson(ctx, st), friend = st.friendId && ctx.people.get(st.friendId)
  if (!friend) return { ok: false, missing: ['run "start" first'], did: [] }
  if (!me) return { ok: false, missing: [`nobody has joined with ${friend.display_name}'s invite yet: open the invite link and sign in with the demo Google account`], did: [] }
  const did = [], missing = []
  // each is in the other's "Seek out" circle, so chances with them may nudge
  for (const [a, b] of [[me, friend], [friend, me]]) if (!ctx.circles.of(a.id, b.id).some(c => c.key === 'seek')) { ctx.people.setRel(a.id, b.id, { circles: ['seek'] }); did.push(`${b.display_name} is in ${a.display_name}'s Seek out circle`) }

  const want = data.calendar.find(e => e.key === 'shared')
  const mine = ctx.observations.recent(me.id, { kinds: ['event'], limit: 200 }).find(o => o.source_id === 'googleCalendar' && o.data?.title === want.title && new Date(o.at) > new Date())
  if (!mine) missing.push(`the Google Calendar event "${want.title}" is not read yet: connect Google Calendar, wait for "last checked" on the Sources screen, and run this again`)
  else if (ctx.observations.recent(friend.id, { kinds: ['event'], limit: 50 }).some(o => o.data?.title === mine.data.title && o.at === mine.at)) did.push(`${friend.display_name} already had "${want.title}" (nothing new)`)
  else {
    const before = ctx.db.get('select count(*) n from opportunities where kind = ?', 'coAttendance').n
    await ctx.observations.ingest(friend.id, 'manual', [{ kind: 'event', at: mine.at, until: mine.until, dedupeKey: 'google-demo-shared', data: { title: mine.data.title, start: mine.at, end: mine.until, location: mine.data.location || want.location || null, provider: 'demo', busy: true, attendees: [] } }])
    const made = await until(() => ctx.db.get('select count(*) n from opportunities where kind = ?', 'coAttendance').n > before)
    if (made) did.push(`${friend.display_name} has "${want.title}" too: ${me.display_name} is told that they are both going`)
    else missing.push(`${friend.display_name} got "${want.title}" but no "both going" came of it: look at the node's log`)
  }
  if (!st.planNudgeId || !ctx.db.get('select 1 from nudges where id = ?', st.planNudgeId)) {
    const n = await ctx.nudges.send(me.id, { text: data.planNudge.text, actions: data.planNudge.actions })
    ctx.db.kvSet(KV, { ...(ctx.db.kvGet(KV) || {}), planNudgeId: n.id })
    did.push('a nudge to say yes to (then "Add to Google Calendar" shows under it)')
  }
  return { ok: !missing.length, missing, did, me, friend }
}

// The starred contact joins opportune: a new member with the contact's email address, verified. The demo person's
// "not on opportune" row for them becomes this member, and their feed says so. → { ok, missing: [], did: [], joiner }
export async function join(ctx, data = DATA) {
  const st = ctx.db.kvGet(KV) || {}
  const me = demoPerson(ctx, st)
  const c = data.contacts.find(x => x.joins)
  if (!me) return { ok: false, missing: ['nobody has joined with the invite yet'], did: [] }
  if (st.joinerId && ctx.people.get(st.joinerId)) return { ok: true, missing: [], did: [`${c.name} had joined already`], joiner: ctx.people.get(st.joinerId) }
  const shadow = ctx.identities.ownedBy(me.id, 'email', c.email)
  if (!shadow || !isShadow(shadow)) return { ok: false, missing: [`"${c.name}" (${c.email}, starred) is not in ${me.display_name}'s People yet: connect Google Contacts, wait for "last checked", and run this again`], did: [] }
  const joiner = ctx.people.create({ displayName: c.name, tz: me.tz })
  ctx.people.update(joiner.id, { onboarding: { step: 'done', via: 'demo' } })
  ctx.db.kvSet(KV, { ...st, joinerId: joiner.id })
  ctx.identities.upsert(joiner.id, 'email', c.email, { verified: true })   // a verified address that matches the contact: the shadow merges into the member
  const merged = await until(() => !ctx.people.get(shadow.id) || !isShadow(ctx.people.get(shadow.id)))
  await until(() => ctx.db.get('select 1 from opportunities where kind = ? and participants like ?', 'contactJoined', `%${joiner.id}%`))
  return { ok: !!merged, missing: merged ? [] : ['the contact did not merge: is the email address in the Google contact the same as in demo-data.json?'], did: [`${c.name} joined opportune: ${me.display_name}'s feed asks to link accounts, and People no longer says "not on opportune"`], joiner }
}

export function status(ctx, data = DATA) {
  const st = ctx.db.kvGet(KV) || {}
  const me = demoPerson(ctx, st)
  const sources = me ? ctx.sources.forPerson(me.id).filter(s => s.enabled).map(s => `${s.source_id}${s.last_poll_at ? ` (last checked ${s.last_poll_at})` : ' (not read yet)'}`) : []
  return {
    node: ctx.people.nodeUrl, friend: st.friendId ? ctx.people.get(st.friendId)?.display_name : null,
    invite: st.inviteCode ? (ctx.people.peekInvite(st.inviteCode) ? `${ctx.people.nodeUrl}/i/${st.inviteCode}` : 'used') : null,
    demoPerson: me ? me.display_name : null, sources,
    events: me ? ctx.observations.recent(me.id, { kinds: ['event'], limit: 200 }).filter(o => o.source_id === 'googleCalendar').map(o => o.data.title) : [],
    notOnOpportune: me ? ctx.people.connections(me.id).filter(isShadow).map(p => p.display_name) : [],
    joined: st.joinerId ? ctx.people.get(st.joinerId)?.display_name : null,
    wanted: { events: data.calendar.map(e => e.title), contacts: data.contacts.map(c => c.name) },
  }
}

// ---- command line ----
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { buildContext } = await import('../core/context.js')
  const step = process.argv[2] || 'status'
  const ctx = await buildContext({ ...process.env, ANTHROPIC_API_KEY: '' })   // the stub Judge: no model call, every chance nudges
  if (!allowed(ctx)) { console.error(`This node is ${ctx.people.nodeUrl}. The demo seed runs on staging only (set GOOGLE_DEMO_SEED=1 to run it here).`); process.exit(1) }
  const run = { start, plans, join, status }[step]
  if (!run) { console.error('steps: start | plans | join | status'); process.exit(1) }
  const r = await run(ctx)
  // plain lines after a marker: the node's own log lines share this output
  const say = lines => console.log(['', `== demo seed: ${step} ==`, ...lines].join('\n'))
  if (step === 'start') say([`friend on opportune: ${r.friend.display_name}`, `invite link for the demo Google account: ${r.invite?.url || '(used already)'}`, `the friend's app, to show their side: ${r.friendApp}`])
  else if (step === 'status') say(Object.entries(r).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`))
  else say([...r.did.map(d => `done: ${d}`), ...r.missing.map(m => `MISSING: ${m}`), r.ok ? 'ok' : 'not ready: fix what is missing, then run this step again'])
  await sleep(300)   // let background sends finish
  process.exit(r.ok === false ? 2 : 0)
}
