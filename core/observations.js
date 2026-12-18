import { uid, now, parseRow } from './db.js'
import { log } from './log.js'

const L = log('obs')

// Insert observations from a source, then fire triggers subscribed to their kinds.
//
// Owner scope: an observation with owner_id was collected by that owner's source about someone else (their Google Maps
// view of a friend). The friend shared it with the owner, not with opportune or the friend's other friends. So:
// - every read below leaves scoped rows out, unless the caller passes { viewer } and is that owner;
// - triggers fired by a scoped row may tell only the owner (fire() drops anything else);
// - a merge (core/identities.js) moves the rows to the real person and keeps owner_id.
const scope = (viewer, p) => { if (viewer) { p.push(viewer); return '(owner_id is null or owner_id = ?)' } return 'owner_id is null' }

export function makeObservations(db, ctx) {
  const O = {
    // sourceConfigId: which of the person's source configs brought it in (core/sources.js sets it; a disconnect deletes by it)
    insert(personId, sourceId, obs, { ownerId = null, sourceConfigId = null } = {}) {
      if (ownerId === personId) ownerId = null
      const row = {
        id: uid(), person_id: personId, source_id: sourceId, kind: obs.kind, at: obs.at || now(), until: obs.until || null,
        data: obs.data, raw: obs.raw ?? null, dedupe_key: obs.dedupeKey || null, owner_id: ownerId, created_at: now(),
      }
      if (sourceConfigId) row.source_config_id = sourceConfigId
      if (row.dedupe_key) {
        const ex = db.get(`select id, data from observations where person_id = ? and source_id = ? and coalesce(owner_id, '') = ? and dedupe_key = ?`, personId, sourceId, ownerId || '', row.dedupe_key)
        if (ex) {
          if (ex.data === JSON.stringify(obs.data)) return null   // unchanged, nothing to fire
          db.run('update observations set data = ?, at = ?, until = ?, raw = ? where id = ?', JSON.stringify(obs.data), row.at, row.until, JSON.stringify(row.raw), ex.id)
          row.id = ex.id
          return { ...row, updated: true }
        }
      }
      db.insert('observations', row)
      return row
    },
    // ownerId: the owner whose source saw this about personId (see owner scope above); null for the person's own data
    async ingest(personId, sourceId, list, { ownerId = null, sourceConfigId = null } = {}) {
      const inserted = []
      for (const o of list || []) { const r = O.insert(personId, sourceId, o, { ownerId, sourceConfigId }); if (r) inserted.push(r) }
      if (inserted.length) L.info(`${sourceId}: ${inserted.length} new obs for ${personId}`)
      for (const row of inserted) await O.fire(row)
      return inserted
    },
    async fire(row) {
      const person = ctx.people.get(row.person_id)
      for (const t of Object.values(ctx.plugins.triggers)) {
        if (!t.on?.includes(row.kind)) continue
        try {
          const opps = await t.run(ctx, { observation: row, person })
          for (const o of opps || []) {
            if (row.owner_id && !onlyFor(o, row.owner_id, row.person_id)) continue   // scoped data: only its owner hears of it
            await ctx.opportunities.add(t.id, o)
          }
        } catch (e) { L.error(`trigger ${t.id} failed:`, e) }
      }
    },
    // activeOnly: only rows whose `until` is null or in the future (statuses, events). rowid breaks same-ms ties.
    // viewer: also include rows that viewer's own sources collected about this person (owner scope)
    latest(personId, kind, { within, activeOnly, viewer } = {}) {
      const p = [personId, kind]
      const conds = ['person_id = ?', 'kind = ?', scope(viewer, p)]
      if (within) { conds.push('at > ?'); p.push(new Date(Date.now() - within).toISOString()) }
      if (activeOnly) { conds.push('(until is null or until > ?)'); p.push(now()) }
      return parseRow(db.get(`select * from observations where ${conds.join(' and ')} order by at desc, rowid desc limit 1`, ...p), ['data', 'raw'])
    },
    recent(personId, { kinds, since, until, limit = 50, viewer } = {}) {
      const p = [personId]
      const conds = ['person_id = ?', scope(viewer, p)]
      if (kinds?.length) { conds.push(`kind in (${kinds.map(() => '?').join(',')})`); p.push(...kinds) }
      if (since) { conds.push('(until >= ? or at >= ?)'); p.push(since, since) }
      if (until) { conds.push('at <= ?'); p.push(until) }
      return db.all(`select * from observations where ${conds.join(' and ')} order by at desc, rowid desc limit ?`, ...p, limit).map(r => parseRow(r, ['data', 'raw']))   // rowid breaks same-ms ties (a motion + its fix)
    },
    // events overlapping a window, for availability/plans
    eventsIn(personId, startIso, endIso, { viewer } = {}) {
      const p = [personId]
      const sc = scope(viewer, p)
      return db.all(`select * from observations where person_id = ? and ${sc} and kind = 'event' and at < ? and coalesce(until, at) > ? order by at`, ...p, endIso, startIso).map(r => parseRow(r, ['data', 'raw']))
    },
    // all events across people with an attendee name/email match, for co-attendance
    eventsMatching({ title, start, url }) {
      return db.all(`select * from observations where owner_id is null and kind = 'event' and (json_extract(data,'$.url') = ? or (json_extract(data,'$.title') = ? and substr(at,1,10) = ?))`, url || '', title || '', (start || '').slice(0, 10)).map(r => parseRow(r, ['data', 'raw']))
    },
  }
  return O
}

// an opportunity from a scoped observation: the owner is the only one told, and nobody but the owner and the person is in it
const onlyFor = (o, ownerId, personId) => (o.primary === ownerId || (o.primary === undefined && o.participants?.[0] === ownerId))
  && (o.participants || []).every(id => id === ownerId || id === personId)
