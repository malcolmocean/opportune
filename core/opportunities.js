import { uid, now, parseRow } from './db.js'
import { log } from './log.js'
import { EFFORTS, effortOf } from './circles.js'
const L = log('opps')

export function makeOpportunities(db, ctx) {
  const queue = []
  let draining = false
  const Op = {
    async add(triggerId, o) {
      const row = {
        id: uid(), trigger_id: triggerId, kind: o.kind, participants: o.participants, primary_id: o.primary === undefined ? o.participants[0] : o.primary,
        summary: o.summary, evidence: o.evidence || [], dedupe_key: o.dedupeKey || null,
        expires_at: o.expiresAt || new Date(Date.now() + 3 * 3600e3).toISOString(), status: 'pending', created_at: now(),
        not_before: o.notBefore || null,
        effort: EFFORTS.includes(o.effort) ? o.effort : effortOf(o.kind),   // what it costs the people in it; circle policy reads it
        origin: o.origin && typeof o.origin === 'object' && o.origin.sourceId ? o.origin : null,   // whose source's data set it off (core/erase.js derived)
        caps: o.caps && typeof o.caps === 'object' ? o.caps : null,   // { [personId]: verdict }: the other side's policy caps that person's verdict (core/judge.js policy)
      }
      if (row.dedupe_key && db.get('select 1 from opportunities where dedupe_key = ?', row.dedupe_key)) return null
      db.insert('opportunities', row)
      L.info(`+ ${row.kind} [${triggerId}] ${row.summary.slice(0, 80)}${row.not_before ? ` (held until ${row.not_before})` : ''}`)
      if (row.not_before && row.not_before > now()) return row   // releaseDue() queues it when the time comes
      queue.push(row.id)
      Op.drain()
      return row
    },
    get(id) { return parseRow(db.get('select * from opportunities where id = ?', id), ['participants', 'evidence', 'caps', 'origin']) },
    async drain() {
      if (draining) return
      draining = true
      try {
        while (queue.length) {
          const id = queue.shift()
          const opp = Op.get(id)
          if (!opp || opp.status !== 'pending') continue
          if (opp.expires_at < now()) { db.run(`update opportunities set status='expired' where id=?`, id); continue }
          if (opp.not_before && opp.not_before > now()) continue
          let r
          try { r = await ctx.judge.consider(opp) } catch (e) { L.error('judge failed', e) }
          if (r?.heldUntil) { db.run(`update opportunities set not_before = ? where id = ?`, r.heldUntil, id); continue }   // still pending
          db.run(`update opportunities set status='judged' where id=?`, id)
        }
      } finally { draining = false }
    },
    // Held opportunities whose time has come go to the Judge; ones that ran out while held expire. Run from cron.
    async releaseDue() {
      const t = now()
      db.run(`update opportunities set status = 'expired' where status = 'pending' and not_before is not null and expires_at < ?`, t)
      const due = db.all(`select id from opportunities where status = 'pending' and not_before is not null and not_before <= ?`, t)
      for (const { id } of due) if (!queue.includes(id)) queue.push(id)
      if (due.length) await Op.drain()
      return due.length
    },
    pendingFor(personId) {
      return db.all(`select * from opportunities where status = 'pending' and participants like ?`, `%${personId}%`).map(r => parseRow(r, ['participants', 'evidence', 'caps']))
    },
  }
  return Op
}
