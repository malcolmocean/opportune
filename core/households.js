import { uid, now } from './db.js'
import { log } from './log.js'
const L = log('households')

// Households: two or more people who share one porchlight (a couple, housemates). The porchlight belongs to the
// household: either member turns it on or off, and friends of either member see one light with the members' names
// and who last set it (queries/dropin/porchlight.js). Nothing else is shared: each member keeps their own circles,
// grants, location and sources. "Call me" stays per person (a call goes to one phone).
//
// Linking needs both people: one asks (propose), the other says yes on a nudge. Either member can leave at any time;
// a household left with one member is dissolved. One household per person.
//
// The opjack source's `household` setting (names as they appear in chats) is the same idea: members' display names
// count as household there too (sources/opjack poll), so the setting is only needed for names chats spell differently.

const REQ_TTL_MS = 7 * 864e5
const reqKey = id => `household:req:${id}`
const nudgeKey = nudgeId => `household:nudge:${nudgeId}`
export const NAME_MAX = 60

export function makeHouseholds(db, ctx) {
  const person = id => ctx.people.get(id)
  const H = {
    // → { id, name, label, members: [{ id, name, avatarUrl }] } | null. label: the name, else "Jess & Malcolm".
    of(personId) {
      const row = db.get('select h.* from household_members m join households h on h.id = m.household_id where m.person_id = ?', personId)
      if (!row) return null
      const members = db.all('select person_id from household_members where household_id = ? order by rowid', row.id)
        .map(r => person(r.person_id)).filter(Boolean)
        .map(p => ({ id: p.id, name: p.display_name || 'Someone', avatarUrl: p.avatar_url || null }))
      return { id: row.id, name: row.name || null, label: row.name || joinNames(members.map(m => m.name)), members }
    },
    // The ids that share this person's porchlight: the household's members, else just the person. The person comes first.
    memberIds(personId) {
      const row = db.get('select household_id from household_members where person_id = ?', personId)
      if (!row) return [personId]
      const rest = db.all('select person_id from household_members where household_id = ? and person_id != ? order by rowid', row.household_id, personId).map(r => r.person_id)
      return [personId, ...rest]
    },
    // A key that is the same for every member: the household id, else the person's id.
    keyOf(personId) { return db.get('select household_id from household_members where person_id = ?', personId)?.household_id || personId },
    sameHousehold(a, b) { return a === b || (H.keyOf(a) === H.keyOf(b) && H.keyOf(a) !== a) },

    // Put b into a's household (made if a has none). Both must be local, real (not shadows) and not in another household.
    // Code paths only; people link through propose → accept. → { household } | { error }
    link(aId, bId) {
      const a = person(aId), b = person(bId)
      if (!a || !b || a.id === b.id) return { error: 'two different people' }
      for (const p of [a, b]) if (p.remote || p.onboarding?.step === 'shadow') return { error: `${p.display_name || 'they'} can't join a household here` }
      const ha = H.keyOf(a.id) !== a.id ? H.keyOf(a.id) : null, hb = H.keyOf(b.id) !== b.id ? H.keyOf(b.id) : null
      if (ha && ha === hb) return { household: H.of(a.id) }
      if (hb) return { error: `${b.display_name} is already in a household; they leave it first` }
      let hid = ha
      if (!hid) {
        hid = uid()
        db.insert('households', { id: hid, name: null, created_at: now() })
        db.insert('household_members', { household_id: hid, person_id: a.id, created_at: now() })
      }
      db.insert('household_members', { household_id: hid, person_id: b.id, created_at: now() })
      L.info(`${b.display_name} joined ${a.display_name}'s household`)
      ctx.events?.emit('household:changed', { householdId: hid })
      return { household: H.of(a.id) }
    },
    leave(personId) {
      const hid = H.keyOf(personId)
      if (hid === personId) return false
      db.run('delete from household_members where person_id = ?', personId)
      const left = db.all('select person_id from household_members where household_id = ?', hid)
      if (left.length < 2) { db.run('delete from household_members where household_id = ?', hid); db.run('delete from households where id = ?', hid) }
      L.info(`${personId} left household ${hid}`)
      ctx.events?.emit('household:changed', { householdId: hid })
      return true
    },
    rename(personId, name) {
      const hid = H.keyOf(personId)
      if (hid === personId) return { error: 'not in a household' }
      const n = typeof name === 'string' ? name.trim().replace(/\s+/g, ' ').slice(0, NAME_MAX) : ''
      db.run('update households set name = ? where id = ?', n || null, hid)
      return { household: H.of(personId) }
    },

    // I ask a friend to share my porchlight. They get a nudge with Yes / No; Yes links us. Only between connected people.
    async propose(fromId, toId) {
      const from = person(fromId), to = person(toId)
      if (!from || !to || from.id === to.id) return { error: 'no such person' }
      if (!ctx.people.rel(from.id, to.id) && !ctx.people.rel(to.id, from.id)) return { error: 'only someone you are connected with' }
      if (to.remote || to.onboarding?.step === 'shadow') return { error: `${to.display_name} is not on this node yet` }
      if (H.sameHousehold(from.id, to.id)) return { household: H.of(from.id) }
      if (H.keyOf(to.id) !== to.id) return { error: `${to.display_name} is already in a household; they leave it first` }
      const id = uid()
      const rec = { id, from: from.id, to: to.id, at: now(), expiresAt: new Date(Date.now() + REQ_TTL_MS).toISOString() }
      db.kvSet(reqKey(id), rec)
      db.kvSet(`household:pending:${from.id}`, { id, to: to.id, toName: to.display_name, at: rec.at })
      const mine = H.of(from.id)
      const nudge = await ctx.nudges.send(to.id, {
        text: `${from.display_name} wants to share a porchlight with you${mine ? ` (with ${joinNames(mine.members.filter(m => m.id !== from.id).map(m => m.name))})` : ''}: one light for your home, which either of you turns on or off. Friends of either of you see it, with who turned it on. Nothing else is shared: your circles, location and settings stay your own.`,
        actions: [{ key: `household:yes:${id}`, label: 'Share a porchlight' }, { key: `household:no:${id}`, label: 'No' }],
        expiresAt: rec.expiresAt,
      }, { from: from.id })
      if (nudge?.id) db.kvSet(nudgeKey(nudge.id), id)
      return { requested: { id, to: { id: to.id, name: to.display_name } } }
    },
    pendingFrom(personId) {
      const p = db.kvGet(`household:pending:${personId}`)
      const rec = p && db.kvGet(reqKey(p.id))
      return rec && rec.expiresAt > now() ? { id: rec.id, to: { id: rec.to, name: p.toName } } : null
    },
    // The asked person said yes (or no). byId must be the person asked.
    respond(reqId, byId, yes) {
      const rec = db.kvGet(reqKey(reqId))
      if (!rec || rec.to !== byId || rec.expiresAt < now()) return { error: 'that request has ended' }
      db.kvSet(reqKey(reqId), null)
      if (db.kvGet(`household:pending:${rec.from}`)?.id === reqId) db.kvSet(`household:pending:${rec.from}`, null)
      const to = person(rec.to)
      if (!yes) {
        ctx.nudges.send(rec.from, { text: `${to?.display_name || 'They'} said no to sharing a porchlight.`, actions: [] }, { from: rec.to }).catch(() => {})
        return { declined: true }
      }
      const r = H.link(rec.from, rec.to)
      if (r.household) ctx.nudges.send(rec.from, { text: `${to?.display_name || 'They'} said yes: you share a porchlight now. Either of you turns it on or off.`, actions: [] }, { from: rec.to }).catch(() => {})
      return r
    },
  }

  ctx.events?.on('nudge:response', ({ nudge, actionKey }) => {
    const m = /^household:(yes|no):(.+)$/.exec(actionKey || '')
    if (!m) return
    const r = H.respond(m[2], nudge.person_id, m[1] === 'yes')
    if (r.error) L.info(`household response ignored: ${r.error}`)
  })
  return H
}

export const joinNames = names => (names.length <= 1 ? names[0] || '' : names.length === 2 ? `${names[0]} & ${names[1]}` : `${names.slice(0, -1).join(', ')} & ${names.at(-1)}`)
