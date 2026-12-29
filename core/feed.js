// The home feed: "what's going on with others", the moment the app opens. One ranked list of:
// - friend: a friend (or household) with "call me" on or the porchlight open, live from their state (web/appState.js
//   rows). A porchlight opportunity for me (I am a block from their lit house) folds into its row as `near`.
// - opportunity: my live opportunities (pending or judged, not expired): feed-only ones (circle policy), nudges, and the
//   ones the Judge kept quiet about. Not: ones my own policy says never about, or that I waved off (no / bad).
// - upcoming: a friend's scheduled block that has not started ("light on Saturday 2–5"), from appState's rows
//   (core/blocks.js; only friends who share their schedule). Feed-only: it never nudges. When it starts it is a
//   light like any other, and the friend row and the triggers take over.
// - link: "Eileen joined opportune: link your accounts?" (core/links.js)
// - met: "Did you meet?" on a nudge I said yes to, once its time has passed (core/nudges.js setMet)
// Ranked by how cheap and how soon: effort rank × EFFORT_STEP_MIN + minutes until it starts (live = 0). Links go first.
// Deterministic, no LLM. Nothing here reveals more than the person could already see: friend rows are what /api/app/state
// shows, and opportunity text is the nudge text or the summary written for this person.
import { EFFORTS, KIND_LABELS, effortOf } from './circles.js'
import { isShadow } from './identities.js'
import { NOT_SUPPORTED } from './judge.js'

export const EFFORT_STEP_MIN = 90        // one step of effort weighs as much as 90 minutes of waiting
const LOOKBACK_MS = 3 * 864e5            // opportunities made in the last 3 days
const HORIZON_MIN = 7 * 24 * 60
const MET_AFTER_MS = 60 * 60e3           // ask "did you meet?" an hour after the yes (or after the event starts)
const MET_WINDOW_MS = 4 * 864e5          // and only for yeses in the last 4 days
const MAX_OPPS = 40
const HIDDEN_GATES = ['gate: never', 'gate: no relationship', 'gate: neither side', NOT_SUPPORTED]
const NO_MEET_KINDS = ['contactJoined', 'messageElevation']
const DISTANCE_EFFORT = { 'a block away': 'very-cheap', nearby: 'very-cheap', 'across town': 'cheap', far: 'some' }

const effortRank = e => Math.max(0, EFFORTS.indexOf(e))
const minutesUntil = iso => (iso ? Math.max(0, Math.round((new Date(iso) - Date.now()) / 60e3)) : 0)
const rankOf = (effort, startsAt) => effortRank(effort) * EFFORT_STEP_MIN + Math.min(HORIZON_MIN, minutesUntil(startsAt))

// friendRows: appState's rows (one per friend household). → { items, shadows }
export function feed(ctx, me, friendRows = []) {
  const items = []

  // links first: they are the one thing only the person can unblock
  for (const l of ctx.links?.pending(me.id) || []) items.push({ id: `link:${l.with.id}`, type: 'link', kind: 'link', rank: -1, ...l })

  // friends with something on now
  const live = new Map()
  for (const f of friendRows) {
    const calling = !!f.callme?.on, open = f.porchlight?.state === 'open'
    if (!calling && !open) continue
    const effort = calling ? 'very-cheap' : DISTANCE_EFFORT[f.distanceBand] || 'cheap'
    const it = { id: `friend:${f.id}`, type: 'friend', kind: calling ? 'callMe' : 'porchlight', effort, live: true, rank: rankOf(effort), friend: f, memberIds: (f.members || [{ id: f.id }]).map(m => m.id) }
    items.push(it)
    for (const id of it.memberIds) live.set(id, it)
  }

  // friends' upcoming blocks: one item per (friend row, kind), the soonest
  for (const f of friendRows) {
    const firsts = new Map()
    for (const u of f.upcoming || []) if (!firsts.has(u.kind)) firsts.set(u.kind, u)
    for (const u of firsts.values()) {
      const kind = u.kind === 'callme' ? 'callMe' : 'porchlight'
      const effort = kind === 'callMe' ? 'very-cheap' : DISTANCE_EFFORT[f.distanceBand] || 'cheap'
      items.push({ id: `upcoming:${f.id}:${u.key}`, type: 'upcoming', kind, effort, live: false, rank: rankOf(effort, u.start), startsAt: u.start, endsAt: u.end,
        state: u.state, note: u.note, repeat: u.repeat, by: u.by, verdict: 'feed-only',
        friend: { id: f.id, name: f.name, avatarUrl: f.avatarUrl, household: f.household, distanceBand: f.distanceBand } })
    }
  }

  // my opportunities
  const nowIso = new Date().toISOString()
  const opps = ctx.db.all(`select * from opportunities where (primary_id = ? or (primary_id is null and instr(participants, ?) > 0))
      and status in ('pending', 'judged') and (expires_at is null or expires_at > ?) and created_at > ? order by created_at desc limit ?`,
    me.id, `"${me.id}"`, nowIso, new Date(Date.now() - LOOKBACK_MS).toISOString(), MAX_OPPS * 2)
    .map(r => ({ ...r, participants: JSON.parse(r.participants), evidence: evidenceList(safe(r.evidence)), caps: safe(r.caps) }))
  const linked = new Set((ctx.links?.pending(me.id) || []).map(l => l.with.id))
  const seen = new Set()
  for (const o of opps) {
    if (items.filter(i => i.type === 'opportunity').length >= MAX_OPPS) break
    if (o.kind === 'callMe') continue   // the friend row says it, live
    const others = o.participants.filter(id => id !== me.id)
    if (o.kind === 'contactJoined' && others.some(id => linked.has(id))) continue   // the link card says it
    const d = ctx.db.get('select * from decisions where person_id = ? and opportunity_id = ? order by created_at desc, rowid desc limit 1', me.id, o.id)
    if (d && HIDDEN_GATES.some(g => d.reasoning?.startsWith(g))) continue
    if (!d && !visible(ctx, me, o, others)) continue
    const n = d?.verdict === 'nudge' ? ctx.db.get('select * from nudges where decision_id = ? and person_id = ?', d.id, me.id) : null
    if (n && ['no', 'bad'].includes(n.response)) continue
    if (o.kind === 'porchlight') {
      const host = o.evidence.find(e => e.kind === 'porchlight')?.who
      const row = host && live.get(host)
      if (row) { row.near = { opportunityId: o.id, text: youText(n?.text || o.summary, me.display_name) }; continue }
      continue   // the light is off now: stale
    }
    const ev = o.evidence.find(e => e.kind === 'event')
    const startsAt = ev?.at || o.evidence.find(e => e.window?.start)?.window?.start || o.evidence.find(e => e.slot?.start)?.slot?.start || null
    const effort = o.effort || effortOf(o.kind)
    const key = `${o.kind}:${ev?.url || ev?.title || ''}:${others.sort().join(',')}`   // one event, one row (two triggers can find it)
    if (ev && seen.has(key)) continue
    seen.add(key)
    items.push({
      id: `opp:${o.id}`, type: 'opportunity', kind: o.kind, label: KIND_LABELS[o.kind] || o.kind, effort, live: !startsAt || new Date(startsAt) <= Date.now(),
      rank: rankOf(effort, startsAt), startsAt, endsAt: o.expires_at, opportunityId: o.id,
      text: youText(n?.text || o.summary, me.display_name),
      people: people(ctx, me, o),
      url: ev?.url || null,
      verdict: n ? 'nudged' : !d ? 'pending' : d.reasoning?.startsWith('feed-only') ? 'feed-only' : 'quiet',
      nudge: n ? { id: n.id, response: n.response || null, actions: safe(n.actions) || [] } : null,
    })
  }

  // "did you meet?" on my yeses; the card takes the place of the opportunity it came from
  const asks = meetAsks(ctx, me)
  const asked = new Set(asks.map(m => m.nudgeId))
  for (let i = items.length - 1; i >= 0; i--) if (items[i].nudge && asked.has(items[i].nudge.id)) items.splice(i, 1)
  items.push(...asks)

  items.sort((a, b) => a.rank - b.rank)
  return { items, shadows: shadows(ctx, me), metCount: ctx.nudges.metCount(me.id) }
}

// an opportunity with no decision for me yet (pending, or held for quiet hours): would my policy show it at all?
function visible(ctx, me, o, others) {
  if (o.kind !== 'contactJoined' && others.some(id => !ctx.people.rel(me.id, id))) return false
  return ctx.judge.policy(me, o).verdict !== 'never'
}

// everyone in it but me, shadows marked "not on opportune" (with their id, for the invite that merges them)
function people(ctx, me, o) {
  const out = []
  for (const id of o.participants) {
    if (id === me.id) continue
    const p = ctx.people.get(id)
    if (p) out.push({ id: p.id, name: p.display_name, avatarUrl: p.avatar_url || null, shadow: isShadow(p) })
  }
  for (const e of o.evidence) {   // a guest-list match of someone off opportune (triggers/coAttendance)
    if (e.kind !== 'attendee' || !e.shadowId || out.some(x => x.id === e.shadowId)) continue
    const p = ctx.people.get(e.shadowId)
    if (p && isShadow(p) && ctx.people.rel(me.id, p.id)) out.push({ id: p.id, name: p.display_name, avatarUrl: p.avatar_url || null, shadow: true })
  }
  return out
}

function meetAsks(ctx, me) {
  const since = new Date(Date.now() - MET_WINDOW_MS).toISOString()
  const rows = ctx.db.all(`select n.id, n.text, n.responded_at, o.kind, o.evidence from nudges n join decisions d on d.id = n.decision_id
      left join opportunities o on o.id = d.opportunity_id
      where n.person_id = ? and n.response = 'yes' and n.met is null and n.responded_at > ? order by n.responded_at desc limit 10`, me.id, since)
  const out = []
  for (const r of rows) {
    if (NO_MEET_KINDS.includes(r.kind)) continue
    const ev = evidenceList(safe(r.evidence)).find(e => e.kind === 'event')
    const after = Math.max(new Date(r.responded_at).getTime(), ev?.at ? new Date(ev.at).getTime() : 0) + MET_AFTER_MS
    if (after > Date.now()) continue
    out.push({ id: `met:${r.id}`, type: 'met', kind: r.kind, rank: EFFORT_STEP_MIN / 2, nudgeId: r.id, text: youText(r.text, me.display_name), at: r.responded_at })
  }
  return out
}

// "Not on opportune yet": my shadows with something recent, newest first, for an invite that carries the shadow id
function shadows(ctx, me, limit = 6) {
  const rows = ctx.db.all(`select p.id, p.display_name, p.avatar_url, p.onboarding,
      (select max(at) from observations o where o.person_id = p.id and (o.owner_id is null or o.owner_id = ?)) last_at
      from relationships r join people p on p.id = r.to_id
      where r.from_id = ? and json_extract(p.onboarding, '$.step') = 'shadow'
      order by last_at is null, last_at desc limit ?`, me.id, me.id, limit)
  return rows.map(r => ({ id: r.id, name: r.display_name, avatarUrl: r.avatar_url || null, via: safe(r.onboarding)?.via || null, lastAt: r.last_at || null }))
}

// Opportunity summaries are written about the people in them, for the Judge ("Malcolm and Eileen are both going…").
// The feed shows them to one of those people, so their own name becomes "you".
const VERBS = { lives: 'live', wants: 'want', likes: 'like', says: 'say', said: 'said', goes: 'go', does: 'do', tweeted: 'tweeted', turned: 'turned', joined: 'joined', hosts: 'host', loves: 'love' }
export function youText(summary, name) {
  if (!summary || !name) return summary || ''
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return summary
    .replace(new RegExp(`\\b${n}'s\\b`, 'g'), 'your')
    .replace(new RegExp(`^${n} and `, ''), 'You and ')
    .replace(new RegExp(`\\b${n} is\\b`, 'g'), 'you are')
    .replace(new RegExp(`\\b${n} has\\b`, 'g'), 'you have')
    .replace(new RegExp(`\\b${n} was\\b`, 'g'), 'you were')
    .replace(new RegExp(`\\b${n} (${Object.keys(VERBS).join('|')})\\b`, 'g'), (_, v) => `you ${VERBS[v]}`)
    .replace(new RegExp(`\\b${n}\\b`, 'g'), 'you')
    .replace(/^you\b/, 'You')
    .replace(/([.!?]\s+)you\b/g, '$1You')
}

// evidence is a list of items, except for two triggers that store one object (eventInterest's { event }, standingSlot's { slot })
function evidenceList(ev) {
  if (Array.isArray(ev)) return ev
  if (!ev || typeof ev !== 'object') return []
  return [ev, ...(ev.event ? [{ kind: 'event', ...ev.event }] : [])]
}
const safe = v => { if (v == null || typeof v !== 'string') return v ?? null; try { return JSON.parse(v) } catch { return null } }
