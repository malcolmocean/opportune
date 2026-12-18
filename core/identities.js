import { now, parseRow } from './db.js'
import { normEmail, normPhone, normName, TIER_DEFAULTS } from './people.js'
import { log } from './log.js'
const L = log('identities')

// Identities: who is who, across channels and sources. One table, two kinds of row.
//
// - Own (owner_id null): the person's own handle. Channels find people by these (telegram, fcm, email, phone).
//   One person per (kind, value). `verified` = the person proved it: a sign-in link, Telegram's own-contact share,
//   a channel token. A typed-in phone is not verified.
// - Owned (owner_id set): what one owner's source saw for someone in their world: a Maps share id, a Google contact's
//   email, a Partiful user id. These are how shadow people are found again. Usually one person per (owner, kind, value),
//   but two contacts can share one (a family landline, a couple's email): then each has a row, and nothing guesses.
//
// Shadow people are friends who are not on opportune: a person row with onboarding.step = 'shadow' and an edge from
// the owner in none of their circles (feed only: nothing nudges until the owner acts). Each owner has their own shadow.
//
// A shadow merges into a real person (merge()):
// - when an invite made from the shadow's row is accepted (invites.shadow_id; no guessing), or
// - when the real person holds a verified email, phone or Partiful user id (MERGE_KINDS) that an owner's source recorded
//   for exactly one shadow.
//   Several shadows of one owner match (a shared landline), or the shadow also matches a different member → ask the
//   owner; never guess.
// The shadow row stays as an alias (onboarding.step = 'merged', mergedInto); people.get(aliasId) returns the real person.
// Observations an owner's source collected about the shadow move with it but keep their owner_id: only that owner sees them.

// only verified identities of these kinds merge shadows. partifulUserId is verified only when this node read it with the
// member's own Partiful token (sources/partiful poll), so it is as strong a proof as a sign-in link.
export const MERGE_KINDS = ['email', 'phone', 'partifulUserId']

export const norm = (kind, value) => {
  if (value == null) return null
  if (kind === 'email') return normEmail(String(value))
  if (kind === 'phone') return normPhone(String(value))
  if (kind === 'twitter') return String(value).trim().replace(/^@/, '').toLowerCase() || null
  return String(value).trim() || null
}

export const isShadow = p => p?.onboarding?.step === 'shadow'

// every key a grant can have, all off: an owner's edge that came from a shadow merge with no invite gives the new person
// nothing until the owner invites them or sets grants (connection starts when an invite is accepted)
const LOCKED_GRANTS = Object.fromEntries(Object.keys(TIER_DEFAULTS.trusted).map(k => [k, false]))

export function makeIdentities(db, ctx) {
  const rawPerson = id => parseRow(db.get('select * from people where id = ?', id), ['onboarding'])
  // rows keep the v1 names too (channel, external_id): channels and older code read those
  const out = r => r && { ...parseRow(r, ['meta']), channel: r.kind, external_id: r.value, verified: !!r.verified }

  const I = {
    norm,
    isShadow,

    // Record an identity. Own: { ownerId: null } (default). Owned: { ownerId }. Returns the row, or null when the value is empty
    // or an unverified claim met someone else's verified one (it does not take it over).
    // A newly verified own email/phone runs matchShadows; a new owned email/phone on a shadow checks for a member who verified it.
    // Emits 'identity:bound' { personId, kind, value, channel, externalId } when an own identity is new for this person.
    upsert(personId, kind, value, { verified = false, sourceId = null, ownerId = null, meta } = {}) {
      const v = norm(kind, value)
      if (!v || !personId || !kind) return null
      const ver = verified ? 1 : 0
      const at = now()
      if (!ownerId) {
        const ex = db.get('select * from identities where kind = ? and value = ? and owner_id is null', kind, v)
        if (ex && ex.person_id !== personId && ex.verified && !ver) return out(ex)
        const isNew = !ex || ex.person_id !== personId
        const nowVerified = ver && (isNew || !ex.verified)
        if (!ex) db.insert('identities', { person_id: personId, kind, value: v, verified: ver, source_id: sourceId, owner_id: null, meta: meta || {}, created_at: at })
        else db.run('update identities set person_id = ?, verified = ?, source_id = coalesce(?, source_id), meta = ? where kind = ? and value = ? and owner_id is null',
          personId, isNew ? ver : Math.max(ver, ex.verified), sourceId, meta ? JSON.stringify(meta) : isNew ? '{}' : ex.meta, kind, v)
        if (nowVerified && MERGE_KINDS.includes(kind)) I.matchShadows(personId)
        if (isNew) ctx.events?.emit('identity:bound', { personId, kind, value: v, channel: kind, externalId: v })
        return I.get(kind, v)
      }
      db.run(`insert into identities (person_id, kind, value, verified, source_id, owner_id, meta, created_at) values (?,?,?,?,?,?,?,?)
              on conflict(owner_id, kind, value, person_id) where owner_id is not null do update set verified = max(verified, excluded.verified),
              meta = case when ? then excluded.meta else meta end`,
        personId, kind, v, ver, sourceId, ownerId, JSON.stringify(meta || {}), at, meta ? 1 : 0)
      if (MERGE_KINDS.includes(kind) && isShadow(rawPerson(personId))) {
        const member = I.personFor(kind, v, { verified: true })
        if (member && member.id !== ownerId && !member.remote && !isShadow(member)) I.matchShadows(member.id, { ownerId })
      }
      return out(db.get('select * from identities where owner_id = ? and kind = ? and value = ? and person_id = ?', ownerId, kind, v, personId))
    },
    // the own identity row; with { ownerId }, the first of that owner's rows (see ownedAll for all of them)
    get(kind, value, { ownerId = null } = {}) {
      const v = norm(kind, value)
      return out(ownerId ? db.get('select * from identities where owner_id = ? and kind = ? and value = ? order by created_at', ownerId, kind, v)
        : db.get('select * from identities where owner_id is null and kind = ? and value = ?', kind, v))
    },
    // the person who holds this own identity (follows merges); { verified: true } → only a proved one
    personFor(kind, value, { verified = false } = {}) {
      const r = I.get(kind, value)
      if (!r || (verified && !r.verified)) return null
      return ctx.people.get(r.person_id)
    },
    // the person this owner's sources know by this identity; null when none, or when several share it
    ownedBy(ownerId, kind, value) {
      const all = I.ownedAll(ownerId, kind, value)
      return all.length === 1 ? all[0] : null
    },
    // every person this owner's sources know by this identity (aliases followed, no repeats)
    ownedAll(ownerId, kind, value) {
      const seen = new Map()
      for (const r of db.all('select person_id from identities where owner_id = ? and kind = ? and value = ? order by created_at', ownerId, kind, norm(kind, value))) {
        const p = ctx.people.get(r.person_id)
        if (p && !seen.has(p.id)) seen.set(p.id, p)
      }
      return [...seen.values()]
    },
    // a person's identities: own only (default), one owner's view of them ({ ownerId }), or all ({ all: true })
    of(personId, { ownerId, all = false } = {}) {
      const rows = all ? db.all('select * from identities where person_id = ? order by created_at', personId)
        : ownerId ? db.all('select * from identities where person_id = ? and owner_id = ? order by created_at', personId, ownerId)
        : db.all('select * from identities where person_id = ? and owner_id is null order by created_at', personId)
      return rows.map(out)
    },
    remove(kind, value, { ownerId = null } = {}) {
      const v = norm(kind, value)
      return (ownerId ? db.run('delete from identities where owner_id = ? and kind = ? and value = ?', ownerId, kind, v)
        : db.run('delete from identities where owner_id is null and kind = ? and value = ?', kind, v)).changes > 0
    },

    // ---------- contacts → people (every source makes shadows this way) ----------

    // A shadow for this owner: a person row plus the owner's edge, in none of their circles.
    makeShadow(owner, { name, sourceId, pictureUrl = null, note = '', extra = {} } = {}) {
      const p = ctx.people.create({ displayName: (name || '').trim() || 'Someone', tz: owner.tz })
      ctx.people.update(p.id, { onboarding: { step: 'shadow', via: sourceId || null, ownerId: owner.id, pictureUrl, ...extra } })
      ctx.people.setRel(owner.id, p.id, { tier: 'friend', circles: [], note })
      return ctx.people.get(p.id)
    },

    // contact: { name, nickname?, pictureUrl?, ids: [{ kind, value }], note?, fallbackName?, shadowExtra? }. → { person, created }
    // Order: (1) a source id this owner's sources already recorded (mapsShareId, googleContactId, ...); (2) an email or phone
    // this owner recorded for exactly one person, who has no other id of the same kind as the contact's source ids (so two
    // contacts sharing a landline stay two people); (3) a member who verified one of the contact's emails or phones (the
    // owner gets an edge to them, like a merge: no circle, no grants); (4) a friend whose display name matches the name, then
    // the nickname; (5) a new shadow. Then every id is recorded as the owner's view of that person.
    // create: false → only people the owner already has an edge to (no new shadow, no new edge); { person: null } when none.
    resolveContact(owner, contact, { sourceId = null, create = true } = {}) {
      const ids = (contact.ids || []).map(i => ({ kind: i.kind, value: norm(i.kind, i.value) })).filter(i => i.kind && i.value)
      const sourceIds = ids.filter(i => !MERGE_KINDS.includes(i.kind))
      let person = null, created = false
      for (const i of sourceIds) { person = I.ownedBy(owner.id, i.kind, i.value); if (person) break }
      if (!person) {
        for (const i of ids.filter(i => MERGE_KINDS.includes(i.kind))) {
          const p = I.ownedBy(owner.id, i.kind, i.value)
          const other = p && sourceIds.some(s => I.of(p.id, { ownerId: owner.id }).some(r => r.kind === s.kind && r.value !== s.value))
          if (p && !other) { person = p; break }
        }
      }
      if (!person) {
        for (const i of ids.filter(i => MERGE_KINDS.includes(i.kind))) {
          const m = I.personFor(i.kind, i.value, { verified: true })
          if (m && m.id !== owner.id && !m.remote && !isShadow(m) && (create || ctx.people.rel(owner.id, m.id))) { person = m; break }
        }
        if (person && !ctx.people.rel(owner.id, person.id)) {
          ctx.people.setRel(owner.id, person.id, { tier: 'friend', circles: [], grants: LOCKED_GRANTS, note: contact.note || '', via: { shadow: { id: null, by: 'match', at: now(), grantsLocked: true } } })
        }
      }
      if (!person) {
        const friends = ctx.people.friendsOf(owner.id)
        person = friends.find(f => sameName(f.display_name, contact.name)) || friends.find(f => contact.nickname && sameName(f.display_name, contact.nickname)) || null
        if (person) person = ctx.people.get(person.id)
      }
      if (!person && !create) return { person: null, created: false }
      if (!person) {
        person = I.makeShadow(owner, { name: contact.name || contact.nickname || contact.fallbackName, sourceId, pictureUrl: contact.pictureUrl || null, note: contact.note || '', extra: contact.shadowExtra || {} })
        created = true
      }
      for (const i of ids) I.upsert(person.id, i.kind, i.value, { ownerId: owner.id, sourceId })
      return { person: ctx.people.get(person.id), created }   // re-read: an upsert above may have merged the new shadow into a member
    },

    // For each contact: resolve to a person, then ingest what `observations(person, contact)` returns under that person's id,
    // scoped to the owner (only the owner and the owner's triggers see it; see core/observations.js).
    // → { ingested, skipped, created: [names], matched: [names], people: [{ person, created }] }
    // create: false → contacts that match no one the owner knows are skipped (see resolveContact).
    async ingestContacts(owner, contacts = [], { sourceId, observations = () => [], create = true } = {}) {
      const summary = { ingested: 0, skipped: 0, created: [], matched: [], people: [] }
      for (const c of contacts) {
        if (!c) { summary.skipped++; continue }
        const { person, created } = I.resolveContact(owner, c, { sourceId, create })
        if (!person) { summary.skipped++; continue }
        summary[created ? 'created' : 'matched'].push(person.display_name)
        summary.people.push({ person, created })
        const obs = (await observations(person, c)) || []
        if (!obs.length) { summary.skipped++; continue }
        // about someone else: scoped to this owner (core/observations.js), so a merge never shows it to the person's other friends
        const rows = await ctx.observations.ingest(person.id, sourceId, obs, { ownerId: person.id === owner.id ? null : owner.id })
        if (rows.length) summary.ingested++
        else summary.skipped++
      }
      return summary
    },

    // ---------- merging ----------

    // Shadows that this member's verified emails/phones point at, per owner → Map(ownerId → [shadow ids])
    candidates(realId, { ownerId } = {}) {
      const mine = db.all(`select kind, value from identities where person_id = ? and owner_id is null and verified = 1 and kind in (${MERGE_KINDS.map(() => '?').join(',')})`, realId, ...MERGE_KINDS)
      const byOwner = new Map()
      for (const { kind, value } of mine) {
        const rows = ownerId ? db.all('select person_id, owner_id from identities where owner_id = ? and kind = ? and value = ? order by rowid', ownerId, kind, value)
          : db.all('select person_id, owner_id from identities where owner_id is not null and kind = ? and value = ? order by rowid', kind, value)
        for (const r of rows) {
          if (r.owner_id === realId || r.person_id === realId || !isShadow(rawPerson(r.person_id))) continue
          const list = byOwner.get(r.owner_id) || []
          if (!list.includes(r.person_id)) list.push(r.person_id)
          byOwner.set(r.owner_id, list)
        }
      }
      return byOwner
    },
    // Another member (not realId) who verified one of the emails/phones this owner recorded for the shadow.
    otherMember(ownerId, shadowId, realId) {
      for (const r of db.all(`select kind, value from identities where person_id = ? and owner_id = ? and kind in (${MERGE_KINDS.map(() => '?').join(',')})`, shadowId, ownerId, ...MERGE_KINDS)) {
        const m = I.personFor(r.kind, r.value, { verified: true })
        if (m && m.id !== realId && !isShadow(m)) return m
      }
      return null
    },
    // Merge the shadows this member's verified emails/phones point at. One clear shadow per owner → merge; else ask that owner.
    matchShadows(realId, { ownerId } = {}) {
      const real = ctx.people.get(realId)
      const res = { merged: [], asked: [] }
      if (!real || real.remote || isShadow(real) || real.id !== realId) return res
      for (const [owner, shadows] of I.candidates(realId, { ownerId })) {
        const clash = shadows.some(s => I.otherMember(owner, s, realId))
        if (shadows.length === 1 && !clash) { I.merge(shadows[0], realId, { by: 'match' }); res.merged.push(shadows[0]) }
        else { I.askOwner(owner, realId, shadows); res.asked.push({ ownerId: owner, shadows }) }
      }
      return res
    },
    // "Which of these is them?" to the owner. Answer keys: merge:<shadowId> | merge:none. Asked once per (owner, member).
    askOwner(ownerId, realId, shadowIds) {
      const key = `mergeask:${ownerId}:${realId}`
      if (db.kvGet(key)) return null
      const real = ctx.people.get(realId)
      const names = shadowIds.map(id => rawPerson(id)?.display_name || 'someone')
      db.kvSet(key, { shadowIds, at: now() })
      L.info(`ambiguous match for ${real.display_name}: asking ${ownerId} (${names.join(', ')})`)
      const send = ctx.nudges?.send(ownerId, {
        text: `${real.display_name} just joined opportune. Their email, phone or Partiful account matches ${shadowIds.length > 1 ? 'more than one person' : 'someone'} you know from your connected sources (${names.join(', ')}). Which one is ${real.display_name}? I won't guess.`,
        actions: [...shadowIds.map((id, i) => ({ key: `merge:${id}`, label: names[i] })), { key: 'merge:none', label: 'None of these' }],
      })
      Promise.resolve(send).then(n => n?.id && db.kvSet(`mergeask-nudge:${n.id}`, { ownerId, realId, shadowIds })).catch(e => L.warn('merge ask failed', e.message))
      return send
    },
    // the owner's answer to askOwner
    answer(nudgeId, actionKey, { personId } = {}) {
      const q = db.kvGet(`mergeask-nudge:${nudgeId}`)
      if (!q || !String(actionKey).startsWith('merge:') || q.answered) return null
      if (personId && personId !== q.ownerId) return null   // only the owner who was asked
      const pick = String(actionKey).slice(6)
      db.kvSet(`mergeask-nudge:${nudgeId}`, { ...q, answered: pick, at: now() })
      if (pick === 'none' || !q.shadowIds.includes(pick)) return null
      return I.merge(pick, q.realId, { by: 'owner' })
    },

    // Move everything about a shadow to the real person. by: 'invite' | 'match' | 'owner'.
    // - Each owner's edge to the shadow becomes their edge to the real person (an edge already there wins; circles join).
    //   Circles: the shadow's; with none, the owner's default circle (for 'invite', acceptInvite applies the invite's circle).
    //   Not by invite: the edge gives no grants until the owner invites them (via.shadow.grantsLocked).
    // - Observations, identities, circle memberships, opportunities, decisions, nudges, query and chat logs move.
    // - The shadow row stays as an alias. Emits 'person:merged' { shadowId, realId, by, owners }.
    merge(shadowId, realId, { by = 'match' } = {}) {
      const shadow = rawPerson(shadowId)
      const real = ctx.people.get(realId)
      if (!isShadow(shadow) || !real || real.id === shadowId || isShadow(real) || real.remote) return null
      const at = now()
      const owners = []
      const raw = db.raw
      raw.exec('savepoint merge_shadow')
      try {
        for (const edge of db.all('select * from relationships where to_id = ?', shadowId).map(r => parseRow(r, ['via', 'grants']))) {
          const owner = edge.from_id
          if (owner === realId) {   // they had a shadow of themself
            db.run('delete from circle_members where person_id = ? and circle_id in (select id from circles where owner_id = ?)', shadowId, owner)
            db.run('delete from relationships where from_id = ? and to_id = ?', owner, shadowId)
            continue
          }
          owners.push(owner)
          const had = ctx.circles.of(owner, shadowId).map(c => c.id)
          const ex = ctx.people.rel(owner, realId)
          const mark = { id: shadowId, by, at }
          if (ex) {
            db.run('update relationships set via = ? where from_id = ? and to_id = ?', JSON.stringify({ ...(ex.via || {}), shadow: mark }), owner, realId)
            db.run('delete from relationships where from_id = ? and to_id = ?', owner, shadowId)
          } else {
            const lock = by !== 'invite'
            db.run('update relationships set to_id = ?, via = ?, grants = ? where from_id = ? and to_id = ?', realId,
              JSON.stringify({ ...(edge.via || {}), shadow: lock ? { ...mark, grantsLocked: true } : mark }), JSON.stringify(lock ? LOCKED_GRANTS : edge.grants || {}), owner, shadowId)
          }
          for (const c of had) db.run('insert or ignore into circle_members (circle_id, person_id, created_at) values (?,?,?)', c, realId, at)
          if (!had.length && !ex && by !== 'invite') ctx.circles.place(owner, realId)
        }
        db.run('delete from relationships where from_id = ? or to_id = ?', shadowId, shadowId)
        db.run('delete from circle_members where person_id = ?', shadowId)
        db.run('update or ignore identities set person_id = ? where person_id = ?', realId, shadowId)
        db.run('delete from identities where person_id = ?', shadowId)
        db.run('update or ignore observations set person_id = ? where person_id = ?', realId, shadowId)
        db.run('delete from observations where person_id = ?', shadowId)
        db.run('update or ignore observations set owner_id = null where person_id = ? and owner_id = ?', realId, realId)   // their own shadow of themself
        const q = `"${shadowId}"`, r = `"${realId}"`
        db.run(`update opportunities set participants = replace(participants, ?, ?) where instr(participants, ?) > 0`, q, r, q)
        db.run('update opportunities set primary_id = ? where primary_id = ?', realId, shadowId)
        for (const [t, c] of [['decisions', 'person_id'], ['nudges', 'person_id'], ['query_log', 'from_id'], ['query_log', 'to_id'], ['chat_log', 'person_id'], ['places', 'owner_id']]) {
          db.run(`update ${t} set ${c} = ? where ${c} = ?`, realId, shadowId)
        }
        db.run('update or ignore contacts set owner_id = ? where owner_id = ?', realId, shadowId)
        db.run('delete from contacts where owner_id = ?', shadowId)
        db.run('update people set onboarding = ? where id = ?', JSON.stringify({ step: 'merged', mergedInto: realId, by, at, was: shadow.onboarding }), shadowId)
        raw.exec('release merge_shadow')
      } catch (e) {
        raw.exec('rollback to merge_shadow'); raw.exec('release merge_shadow')
        throw e
      }
      L.info(`merged shadow ${shadow.display_name} (${shadowId}) into ${real.display_name} (${realId}) by ${by}; owners: ${owners.length}`)
      ctx.events?.emit('person:merged', { shadowId, realId, by, owners })
      return { shadowId, realId, by, owners }
    },

    // once: mapsSharing's kv map (mapsSharing:<owner>:<google id> → person id) becomes owned mapsShareId identities
    migrate() {
      if (db.kvGet('identities:migrated:v2')) return
      for (const row of db.all(`select k, v from kv where k like 'mapsSharing:%:%'`)) {
        const [, ownerId, ...rest] = row.k.split(':')
        const gid = rest.join(':'), personId = JSON.parse(row.v)
        if (!gid || typeof personId !== 'string' || !rawPerson(personId) || !rawPerson(ownerId)) continue
        db.run(`insert or ignore into identities (person_id, kind, value, verified, source_id, owner_id, meta, created_at) values (?,?,?,0,?,?,'{}',?)`, personId, 'mapsShareId', gid, 'mapsSharing', ownerId, now())
      }
      db.kvSet('identities:migrated:v2', now())
    },
    // once: observations that a source collected about someone other than the person who connected it (Maps views of
    // friends, from before owner scope) get that owner. A shadow's owner is onboarding.ownerId; for anyone else, the first
    // person who has that source connected and an edge to them. Rows where the person has the same source are left alone.
    scopeObservations() {
      if (db.kvGet('observations:scoped:v1')) return
      for (const p of db.all(`select id, onboarding from people where json_extract(onboarding, '$.step') = 'shadow'`).map(r => parseRow(r, ['onboarding']))) {
        if (p.onboarding.ownerId) db.run('update observations set owner_id = ? where person_id = ? and owner_id is null', p.onboarding.ownerId, p.id)
      }
      const by = `select sc.person_id from source_configs sc join relationships r on r.from_id = sc.person_id and r.to_id = observations.person_id
                  where sc.source_id = observations.source_id and sc.person_id != observations.person_id order by sc.created_at limit 1`
      db.run(`update observations set owner_id = (${by}) where owner_id is null and exists (${by})
              and not exists (select 1 from source_configs s2 where s2.person_id = observations.person_id and s2.source_id = observations.source_id)`)
      db.kvSet('observations:scoped:v1', now())
    },
  }

  // the owner's answer to "which one is them?"
  ctx.events?.on('nudge:response', ({ nudge, actionKey }) => {
    try { I.answer(nudge.id, actionKey, { personId: nudge.person_id }) } catch (e) { L.error('merge answer failed', e) }
  })
  return I
}

const sameName = (a, b) => !!normName(a) && normName(a) === normName(b)
