import { uid, now, parseRow } from './db.js'
import { log } from './log.js'
import { sameEvent } from './events.js'

const L = log('obs')
export const FUTURE_SKEW_MS = 2 * 60e3   // a row up to this far ahead counts as now (clock skew between phone and node)
// Kinds whose `at` is when the state starts (a porchlight or call me set for later). Other kinds may have a future `at`
// (an event's start) and fire and read as usual.
export const SCHEDULED_KINDS = ['status', 'callme']
const later = row => SCHEDULED_KINDS.includes(row.kind) && new Date(row.at).getTime() > Date.now() + FUTURE_SKEW_MS

// Insert observations from a source, then fire triggers subscribed to their kinds.
//
// Owner scope: an observation with owner_id was collected by that owner's source about someone else (their Google Maps
// view of a friend). The friend shared it with the owner, not with opportune or the friend's other friends. So:
// - every read below leaves scoped rows out, unless the caller passes { viewer } and is that owner;
// - triggers fired by a scoped row may tell only the owner (fire() drops anything else);
// - a merge (core/identities.js) moves the rows to the real person and keeps owner_id.
// Gmail and Partiful can both bring in one Partiful event (the invite mail, and the Partiful source itself). Reads show
// the Partiful copy and hide the mail's when both have the same partiful.com/e/<id> URL for the same person and owner.
// Nothing is deleted: disconnect Partiful and the mail's copy shows again.
export const MAIL_SOURCES = ['gmailRsvp', 'googleGmail']
const PARTIFUL_URL = /^https?:\/\/(?:www\.)?partiful\.com\/e\/([A-Za-z0-9_-]+)/i
const partifulId = r => (r.kind === 'event' && typeof r.data?.url === 'string' ? PARTIFUL_URL.exec(r.data.url)?.[1] : null)
export function hideMailCopies(rows) {
  const key = r => `${r.person_id}|${r.owner_id || ''}|${partifulId(r)}`
  const fromPartiful = new Set(rows.filter(r => r.source_id === 'partiful' && partifulId(r)).map(key))
  if (!fromPartiful.size) return rows
  return rows.filter(r => !(MAIL_SOURCES.includes(r.source_id) && partifulId(r) && fromPartiful.has(key(r))))
}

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
      // a row that starts later (a porchlight "starting in 30 min") fires when it starts: releaseStarted() from cron
      if (later(row)) return
      const person = ctx.people.get(row.person_id)
      for (const t of Object.values(ctx.plugins.triggers)) {
        if (!t.on?.includes(row.kind)) continue
        try {
          const opps = await t.run(ctx, { observation: row, person })
          for (const o of opps || []) {
            if (row.owner_id && !onlyFor(o, row.owner_id, row.person_id)) continue   // scoped data: only its owner hears of it
            // origin: the source and person whose data set this off, so a Disconnect of that source can delete it (core/erase.js derived)
            await ctx.opportunities.add(t.id, { ...o, origin: o.origin || { sourceId: row.source_id, personId: row.person_id, ownerId: row.owner_id || null, configId: row.source_config_id || null } })
          }
        } catch (e) { L.error(`trigger ${t.id} failed:`, e) }
      }
    },
    // activeOnly: only rows whose `until` is null or in the future (statuses, events). rowid breaks same-ms ties.
    // viewer: also include rows that viewer's own sources collected about this person (owner scope)
    // A row that starts later is not "latest" until it starts (includeFuture: true to see it anyway; upcoming() lists them).
    latest(personId, kind, { within, activeOnly, viewer, includeFuture } = {}) {
      const p = [personId, kind]
      const conds = ['person_id = ?', 'kind = ?', scope(viewer, p)]
      if (!includeFuture && SCHEDULED_KINDS.includes(kind)) { conds.push('at <= ?'); p.push(new Date(Date.now() + FUTURE_SKEW_MS).toISOString()) }
      if (within) { conds.push('at > ?'); p.push(new Date(Date.now() - within).toISOString()) }
      if (activeOnly) { conds.push('(until is null or until > ?)'); p.push(now()) }
      return parseRow(db.get(`select * from observations where ${conds.join(' and ')} order by at desc, rowid desc limit 1`, ...p), ['data', 'raw'])
    },
    // Rows of this kind that start later, soonest first (scheduled statuses and "call me"). Never other owners' rows.
    upcoming(personId, kind, { limit = 5 } = {}) {
      return db.all(`select * from observations where person_id = ? and kind = ? and owner_id is null and at > ? order by at, rowid limit ?`, personId, kind, new Date(Date.now() + FUTURE_SKEW_MS).toISOString(), limit).map(r => parseRow(r, ['data', 'raw']))
    },
    // Drop the scheduled rows of these kinds for these people (a new setting replaces a scheduled one). → count
    cancelUpcoming(personIds, kind) {
      let n = 0
      for (const id of personIds) n += db.run(`delete from observations where person_id = ? and kind = ? and owner_id is null and at > ?`, id, kind, new Date(Date.now() + FUTURE_SKEW_MS).toISOString()).changes
      return n
    },
    // Cron: scheduled rows whose start has come fire their triggers now, once.
    async releaseStarted() {
      const t = Date.now()
      const rows = db.all(`select * from observations where kind in (${SCHEDULED_KINDS.map(k => `'${k}'`).join(',')}) and at <= ? and at > ? and created_at < at and (until is null or until > ?) order by at`,
        new Date(t + FUTURE_SKEW_MS).toISOString(), new Date(t - 864e5).toISOString(), new Date(t).toISOString())
      let n = 0
      for (const r of rows) {
        if (new Date(r.at) - new Date(r.created_at) <= FUTURE_SKEW_MS) continue   // fired on insert
        const k = `obs:started:${r.id}`
        if (db.kvGet(k)) continue
        db.kvSet(k, now())
        await O.fire(parseRow(r, ['data', 'raw']))
        n++
      }
      return n
    },
    recent(personId, { kinds, since, until, limit = 50, viewer } = {}) {
      const p = [personId]
      const conds = ['person_id = ?', scope(viewer, p)]
      if (kinds?.length) { conds.push(`kind in (${kinds.map(() => '?').join(',')})`); p.push(...kinds) }
      if (since) { conds.push('(until >= ? or at >= ?)'); p.push(since, since) }
      if (until) { conds.push('at <= ?'); p.push(until) }
      const rows = db.all(`select * from observations where ${conds.join(' and ')} order by at desc, rowid desc limit ?`, ...p, limit).map(r => parseRow(r, ['data', 'raw']))   // rowid breaks same-ms ties (a motion + its fix)
      return !kinds?.length || kinds.includes('event') ? hideMailCopies(rows) : rows
    },
    // events overlapping a window, for availability/plans
    eventsIn(personId, startIso, endIso, { viewer } = {}) {
      const p = [personId]
      const sc = scope(viewer, p)
      return hideMailCopies(db.all(`select * from observations where person_id = ? and ${sc} and kind = 'event' and at < ? and coalesce(until, at) > ? order by at`, ...p, endIso, startIso).map(r => parseRow(r, ['data', 'raw'])))
    },
    get(id) { return parseRow(db.get('select * from observations where id = ?', id), ['data', 'raw']) },
    // Everybody's own rows for the same event as `e` (an event row), for co-attendance. core/events.js sameEvent decides.
    // ownerId: instead, the rows that this owner's sources saw about other people.
    eventsMatching(e, { ownerId } = {}) {
      const rows = db.all(`select * from observations where ${ownerId ? 'owner_id = ?' : 'owner_id is null'} and kind = 'event' and substr(at,1,10) = ?
          and (json_extract(data,'$.url') = ? or json_extract(data,'$.title') = ?)`, ...(ownerId ? [ownerId] : []), e.at.slice(0, 10), e.data.url || '', e.data.title || '')
      return hideMailCopies(rows.map(r => parseRow(r, ['data', 'raw'])).filter(r => sameEvent(e, r)))
    },
  }
  return O
}

// an opportunity from a scoped observation: the owner is the only one told, and nobody but the owner and the person is in it
const onlyFor = (o, ownerId, personId) => (o.primary === ownerId || (o.primary === undefined && o.participants?.[0] === ownerId))
  && (o.participants || []).every(id => id === ownerId || id === personId)
