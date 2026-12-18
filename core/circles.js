import { uid, now, parseRow } from './db.js'
import { log } from './log.js'
const L = log('circles')

// Circles: groups a person makes of their friends, each with a nudge policy. Private: a friend never
// sees which circles they are in, and nothing here crosses federation or goes into another person's
// Judge prompt. A friend can be in several circles; one person may use them as tiers ("Seek out",
// "Happy to see"), another as clusters ("neighbours", "SF events"). Nothing here assumes either.
//
// Policy shape (a circle's, or the per-person override on a relationship edge):
//   { nudgeUpTo?: 'none'|'very-cheap'|'cheap'|'some',   // the highest effort that still nudges
//     kinds?: { [opportunityKind]: 'nudge'|'feed-only'|'never' },   // per-kind overrides
//     travel?: 0..3 }                                   // how far out of my way (private), see DESIGN.md
// Every opportunity has a kind and an effort, so a new trigger needs no new setting: it gets an
// effort (its own, or KIND_EFFORT, or 'some') and the levels above already cover it.
//
// Resolution for (me → friend, kind, effort):
//   1. the per-person override on my edge: kinds[kind], else nudgeUpTo
//   2. else each circle the friend is in gives a verdict (kinds[kind], else effort vs nudgeUpTo);
//      the most eager wins (nudge > feed-only > never)
//   3. a friend in no circle: 'feed-only' (it can show in the home feed, never nudges)

export const EFFORTS = ['very-cheap', 'cheap', 'some']
export const LEVELS = ['none', ...EFFORTS]                  // nudgeUpTo values, least to most eager
export const VERDICTS = ['never', 'feed-only', 'nudge']      // least to most eager
export const NO_CIRCLE = 'feed-only'

// Default effort per opportunity kind. A trigger may set `effort` on an opportunity to override it.
// 'porchlight': a friend a block from a lit porchlight (the household's). It was 'dropin' until Dec 2026; migrateKinds()
// renamed stored rows and policy overrides. The query kind for "ok to drop by?" is still 'dropin' (queries/dropin).
export const KIND_EFFORT = {
  porchlight: 'very-cheap', callMe: 'very-cheap', nearby: 'very-cheap', coAttendance: 'very-cheap',
  contactJoined: 'very-cheap', messageElevation: 'very-cheap',
  inTown: 'cheap', eventInterest: 'cheap',
  standingSlot: 'some',
}
export const KIND_LABELS = {
  porchlight: 'A block from their place, porchlight on', callMe: '"Call me" is on', nearby: 'Near each other right now',
  coAttendance: 'Going to the same thing', inTown: 'In town', eventInterest: 'They might like my event',
  standingSlot: 'Both free for a standing plan', contactJoined: 'Joined opportune', messageElevation: 'Messages worth a look',
}
export const effortOf = kind => KIND_EFFORT[kind] || 'some'

// Starter circles, made the first time a person needs circles. `key` stays fixed across renames so code
// (migration, defaults) can find them; user-made circles have key null.
// "Call me" goes out to all of a host's friends at once, so only Seek out nudges by default; the rest see it in the feed.
export const STARTER_CIRCLES = [
  { key: 'seek', name: 'Seek out', policy: { nudgeUpTo: 'some', travel: 2 } },
  { key: 'happy', name: 'Happy to see', policy: { nudgeUpTo: 'cheap', travel: 1, kinds: { callMe: 'feed-only' } }, isDefault: true },
  { key: 'maybe', name: 'If it comes up', policy: { nudgeUpTo: 'very-cheap', travel: 0, kinds: { callMe: 'feed-only' } } },
]
// Kinds renamed after policies were stored: { old: new }. migrateKinds() moves overrides, opportunities and decisions' kinds.
export const KIND_RENAMES = { dropin: 'porchlight' }
export const NAME_MAX = 40

const rank = (list, v) => list.indexOf(v)
const eager = (a, b) => (rank(VERDICTS, a) >= rank(VERDICTS, b) ? a : b)
export const mostEager = vs => vs.reduce((a, b) => (a ? eager(a, b) : b), null)
export const leastEager = vs => vs.reduce((a, b) => (a ? (rank(VERDICTS, a) <= rank(VERDICTS, b) ? a : b) : b), null)

// Clean a policy patch from a client or an LLM tool call. Unknown keys and bad values are dropped.
// A value of null removes that key (back to the circle / default). Returns { policy, error }.
export function normPolicy(input, base = {}) {
  if (input == null) return { policy: { ...base } }
  if (typeof input !== 'object' || Array.isArray(input)) return { error: 'policy must be an object' }
  const out = { ...base, kinds: { ...(base.kinds || {}) } }
  if ('nudgeUpTo' in input) {
    if (input.nudgeUpTo === null) delete out.nudgeUpTo
    else if (LEVELS.includes(input.nudgeUpTo)) out.nudgeUpTo = input.nudgeUpTo
    else return { error: `nudgeUpTo is one of ${LEVELS.join(', ')}` }
  }
  if ('travel' in input) {
    if (input.travel === null) delete out.travel
    else if (Number.isInteger(input.travel) && input.travel >= 0 && input.travel <= 3) out.travel = input.travel
    else return { error: 'travel is 0..3' }
  }
  if ('kinds' in input) {
    if (input.kinds === null) out.kinds = {}
    else if (typeof input.kinds !== 'object' || Array.isArray(input.kinds)) return { error: 'kinds must be an object' }
    else for (let [k, v] of Object.entries(input.kinds)) {
      if (!/^[A-Za-z][\w-]{0,40}$/.test(k)) return { error: `bad kind ${k}` }
      k = KIND_RENAMES[k] || k   // an old client's 'dropin' means 'porchlight'
      if (v === null) delete out.kinds[k]
      else if (VERDICTS.includes(v)) out.kinds[k] = v
      else return { error: `kinds.${k} is one of ${VERDICTS.join(', ')}` }
    }
  }
  if (!Object.keys(out.kinds).length) delete out.kinds
  return { policy: out }
}

// One policy's verdict for (kind, effort), or null when the policy says nothing (no nudgeUpTo, no kind override).
export function verdictOf(policy, kind, effort) {
  const k = policy?.kinds?.[kind]
  if (k) return k
  if (!policy?.nudgeUpTo) return null
  return rank(LEVELS, effort) <= rank(LEVELS, policy.nudgeUpTo) ? 'nudge' : 'feed-only'
}

export function makeCircles(db) {
  const view = r => {
    if (!r) return null
    parseRow(r, ['policy'])
    return { id: r.id, ownerId: r.owner_id, key: r.key || null, name: r.name, position: r.position, isDefault: !!r.is_default, policy: r.policy || {}, createdAt: r.created_at }
  }
  const edge = (from, to) => parseRow(db.get('select * from relationships where from_id = ? and to_id = ?', from, to), ['policy'])
  const C = {
    // Starter circles, once per person (kv flag), so a person who deletes them all doesn't get them back.
    ensure(ownerId) {
      const flag = `circles:seeded:${ownerId}`
      if (db.kvGet(flag)) return
      db.kvSet(flag, now())
      if (db.get('select 1 from circles where owner_id = ?', ownerId)) return
      STARTER_CIRCLES.forEach((s, i) => db.insert('circles', { id: uid(), owner_id: ownerId, key: s.key, name: s.name, position: i, is_default: s.isDefault ? 1 : 0, policy: s.policy, created_at: now() }))
    },
    list(ownerId) {
      C.ensure(ownerId)
      return db.all(`select c.*, (select count(*) from circle_members m where m.circle_id = c.id) members from circles c where owner_id = ? order by position, created_at`, ownerId)
        .map(r => ({ ...view(r), members: r.members }))
    },
    get(ownerId, circleId) { return view(db.get('select * from circles where id = ? and owner_id = ?', circleId, ownerId)) },
    byKey(ownerId, key) { C.ensure(ownerId); return view(db.get('select * from circles where owner_id = ? and key = ?', ownerId, key)) },
    defaultCircle(ownerId) {
      C.ensure(ownerId)
      return view(db.get('select * from circles where owner_id = ? and is_default = 1 order by position limit 1', ownerId))
    },
    // A circle ref from code, a client or an LLM: an id, a starter key ('seek'), or a name (case-insensitive).
    find(ownerId, ref) {
      if (!ref) return null
      if (typeof ref === 'object') ref = ref.id
      C.ensure(ownerId)
      const s = String(ref)
      return view(db.get('select * from circles where owner_id = ? and id = ?', ownerId, s)
        || db.get('select * from circles where owner_id = ? and key = ?', ownerId, s)
        || db.get('select * from circles where owner_id = ? and lower(name) = lower(?) order by position limit 1', ownerId, s.trim()))
    },
    create(ownerId, { name, policy } = {}) {
      C.ensure(ownerId)
      const n = cleanName(name)
      if (!n) return { error: 'a circle needs a name' }
      const p = normPolicy(policy || { nudgeUpTo: 'cheap' })
      if (p.error) return p
      const pos = (db.get('select max(position) m from circles where owner_id = ?', ownerId)?.m ?? -1) + 1
      const row = { id: uid(), owner_id: ownerId, key: null, name: n, position: pos, is_default: 0, policy: p.policy, created_at: now() }
      db.insert('circles', row)
      return { circle: C.get(ownerId, row.id) }
    },
    // patch: { name?, policy? (merged; null keys clear), isDefault?: true, position? }
    update(ownerId, circleId, patch = {}) {
      const c = C.get(ownerId, circleId)
      if (!c) return { error: 'no such circle' }
      if ('name' in patch) {
        const n = cleanName(patch.name)
        if (!n) return { error: 'a circle needs a name' }
        db.run('update circles set name = ? where id = ?', n, c.id)
      }
      if ('policy' in patch) {
        const p = normPolicy(patch.policy, c.policy)
        if (p.error) return p
        db.run('update circles set policy = ? where id = ?', JSON.stringify(p.policy), c.id)
      }
      if (patch.isDefault === true) {
        db.run('update circles set is_default = 0 where owner_id = ?', ownerId)
        db.run('update circles set is_default = 1 where id = ?', c.id)
      }
      if (Number.isInteger(patch.position)) db.run('update circles set position = ? where id = ?', patch.position, c.id)
      return { circle: C.get(ownerId, c.id) }
    },
    // Members fall out of it; a friend left in no circle resolves to NO_CIRCLE. The default moves to the first circle left.
    remove(ownerId, circleId) {
      const c = C.get(ownerId, circleId)
      if (!c) return false
      db.run('delete from circle_members where circle_id = ?', c.id)
      db.run('delete from circles where id = ?', c.id)
      if (c.isDefault) {
        const next = db.get('select id from circles where owner_id = ? order by position, created_at limit 1', ownerId)
        if (next) db.run('update circles set is_default = 1 where id = ?', next.id)
      }
      return true
    },

    // membership: always owner-scoped
    of(ownerId, personId) {
      return db.all(`select c.* from circle_members m join circles c on c.id = m.circle_id where c.owner_id = ? and m.person_id = ? order by c.position, c.created_at`, ownerId, personId).map(view)
    },
    members(ownerId, circleId) {
      return db.all(`select m.person_id from circle_members m join circles c on c.id = m.circle_id where c.owner_id = ? and c.id = ?`, ownerId, circleId).map(r => r.person_id)
    },
    add(ownerId, personId, ref) {
      const c = C.find(ownerId, ref)
      if (!c) return false
      db.run('insert or ignore into circle_members (circle_id, person_id, created_at) values (?,?,?)', c.id, personId, now())
      return true
    },
    drop(ownerId, personId, ref) {
      const c = C.find(ownerId, ref)
      if (!c) return false
      return db.run('delete from circle_members where circle_id = ? and person_id = ?', c.id, personId).changes > 0
    },
    // Replace a friend's circles with these refs (ids, keys or names). [] = in no circle. Unknown refs are skipped.
    set(ownerId, personId, refs = []) {
      const ids = [...new Set(refs.map(r => C.find(ownerId, r)?.id).filter(Boolean))]
      db.run(`delete from circle_members where person_id = ? and circle_id in (select id from circles where owner_id = ?)`, personId, ownerId)
      for (const id of ids) db.run('insert or ignore into circle_members (circle_id, person_id, created_at) values (?,?,?)', id, personId, now())
      return C.of(ownerId, personId)
    },
    // A new connection lands in the owner's default circle (Happy to see), unless refs say otherwise.
    place(ownerId, personId, refs) {
      if (Array.isArray(refs)) return C.set(ownerId, personId, refs)
      const d = refs ? C.find(ownerId, refs) : C.defaultCircle(ownerId)
      if (d) C.add(ownerId, personId, d.id)
      return C.of(ownerId, personId)
    },

    // What my policy says about an opportunity of this kind and effort with this friend.
    // → { verdict: 'nudge'|'feed-only'|'never', kind, effort, circles: [names], source: 'person'|'circles'|'no circle'|'no relationship', travel }
    resolve(ownerId, otherId, { kind, effort } = {}) {
      kind = KIND_RENAMES[kind] || kind
      effort = EFFORTS.includes(effort) ? effort : effortOf(kind)
      const r = edge(ownerId, otherId)
      if (!r) return { verdict: 'never', kind, effort, circles: [], source: 'no relationship', travel: 0 }
      const mine = C.of(ownerId, otherId)
      const names = mine.map(c => c.name)
      const travel = C.travel(ownerId, otherId, { edgeRow: r, circles: mine })
      const own = verdictOf(r.policy, kind, effort)
      if (own) return { verdict: own, kind, effort, circles: names, source: 'person', travel }
      if (!mine.length) return { verdict: NO_CIRCLE, kind, effort, circles: [], source: 'no circle', travel }
      let v = null
      for (const c of mine) { const x = verdictOf(c.policy, kind, effort) || NO_CIRCLE; v = v ? eager(v, x) : x }
      return { verdict: v, kind, effort, circles: names, source: 'circles', travel }
    },
    allows(ownerId, otherId, kind, effort) { return C.resolve(ownerId, otherId, { kind, effort }).verdict !== 'never' },
    // How far out of my way for them (0..3, private). The per-person value beats circles; across circles the most eager (highest) wins; default 1.
    travel(ownerId, otherId, { edgeRow, circles } = {}) {
      const r = edgeRow || edge(ownerId, otherId)
      if (Number.isInteger(r?.policy?.travel)) return r.policy.travel
      const ts = (circles || C.of(ownerId, otherId)).map(c => c.policy?.travel).filter(Number.isInteger)
      return ts.length ? Math.max(...ts) : 1
    },
    // My friends (outgoing edges) for whom this kind is not 'never'. Triggers use it as their prefilter;
    // feed-only friends stay in, so the opportunity exists for the home feed. Sorted most eager first.
    friendsFor(ownerId, kind, friends) {
      return (friends || db.all('select to_id id from relationships where from_id = ?', ownerId))
        .map(f => ({ f, v: C.resolve(ownerId, f.id, { kind }).verdict }))
        .filter(x => x.v !== 'never')
        .sort((a, b) => rank(VERDICTS, b.v) - rank(VERDICTS, a.v))
        .map(x => x.f)
    },

    // Boot migration from want_more: each local person with friends gets the starter circles, and each friend
    // goes into Seek out (want_more = 1) or Happy to see (want_more = 0). A travel other than the old default 1
    // becomes the per-person travel. Runs once (kv flag), before anyone reads circles.
    migrate() {
      if (db.kvGet('migrated:circles')) return 0
      let n = 0
      const owners = db.all('select distinct r.from_id id from relationships r join people p on p.id = r.from_id where p.remote = 0')
      for (const { id } of owners) {
        const fresh = !db.get('select 1 from circles where owner_id = ?', id)
        C.ensure(id)
        if (!fresh) continue
        for (const r of db.all('select to_id, want_more, travel, policy from relationships where from_id = ?', id)) {
          if (C.of(id, r.to_id).length) continue
          C.add(id, r.to_id, r.want_more ? 'seek' : 'happy')
          if (r.travel != null && r.travel !== 1) {
            const pol = { ...(parseRow({ p: r.policy }, ['p']).p || {}), travel: r.travel }
            db.run('update relationships set policy = ? where from_id = ? and to_id = ?', JSON.stringify(pol), id, r.to_id)
          }
          n++
        }
      }
      db.kvSet('migrated:circles', now())
      if (n) L.info(`migrated ${n} relationships from want_more to circles`)
      return n
    },
    // Once: renamed kinds (KIND_RENAMES) in circle and per-person overrides and in stored opportunities; and the starter
    // circles made before call me nudged get its default (Happy to see, If it comes up: feed-only) unless set already.
    migrateKinds() {
      if (db.kvGet('migrated:kinds:porchlight')) return 0
      let n = 0
      const fix = (pol, starterKey) => {
        if (!pol || typeof pol !== 'object') return null
        let changed = false
        const kinds = { ...(pol.kinds || {}) }
        for (const [o, nw] of Object.entries(KIND_RENAMES)) if (o in kinds) { if (!(nw in kinds)) kinds[nw] = kinds[o]; delete kinds[o]; changed = true }
        if (starterKey && !('callMe' in kinds) && STARTER_CIRCLES.find(s => s.key === starterKey)?.policy.kinds?.callMe) { kinds.callMe = 'feed-only'; changed = true }
        return changed ? { ...pol, kinds } : null
      }
      for (const r of db.all('select id, key, policy from circles')) {
        const p = fix(parseRow({ p: r.policy }, ['p']).p, r.key)
        if (p) { db.run('update circles set policy = ? where id = ?', JSON.stringify(p), r.id); n++ }
      }
      for (const r of db.all(`select from_id, to_id, policy from relationships where policy like '%"kinds"%'`)) {
        const p = fix(parseRow({ p: r.policy }, ['p']).p, null)
        if (p) { db.run('update relationships set policy = ? where from_id = ? and to_id = ?', JSON.stringify(p), r.from_id, r.to_id); n++ }
      }
      for (const [o, nw] of Object.entries(KIND_RENAMES)) {
        n += db.run('update opportunities set kind = ? where kind = ?', nw, o).changes
        n += db.run(`update opportunities set dedupe_key = ? || substr(dedupe_key, ?) where dedupe_key like ?`, `${nw}:`, o.length + 2, `${o}:%`).changes
      }
      db.kvSet('migrated:kinds:porchlight', now())
      if (n) L.info(`migrated ${n} rows to the renamed kinds`)
      return n
    },
  }
  return C
}

const cleanName = s => (typeof s === 'string' ? s.trim().replace(/\s+/g, ' ').slice(0, NAME_MAX) : '')
