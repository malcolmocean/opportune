import { uid, now, parseRow } from './db.js'
import { randomBytes } from 'node:crypto'
import { log } from './log.js'
const L = log('sources')

const DELIVERY_KEEP = 20          // per source config: the last few POSTs, so a person can see what came in and what failed
const DELIVERY_BODY_MAX = 4096
const newToken = () => randomBytes(12).toString('base64url')

export function makeSources(db, ctx) {
  const S = {
    forPerson(personId) { return db.all('select * from source_configs where person_id = ?', personId).map(r => parseRow(r, ['config'])) },
    byToken(token) { return parseRow(db.get('select * from source_configs where token = ? and enabled = 1', token), ['config']) },
    connect(personId, sourceId, config = {}) {
      const ex = db.get('select id from source_configs where person_id = ? and source_id = ?', personId, sourceId)
      if (ex) { db.run('update source_configs set config = ?, enabled = 1 where id = ?', JSON.stringify(config), ex.id); return S.get(ex.id) }
      return S.add(personId, sourceId, config)
    },
    // A new config every time. For sources a person can have several of (manifest `multiple: true`: webhooks), each with its own URL.
    add(personId, sourceId, config = {}) {
      const row = { id: uid(), person_id: personId, source_id: sourceId, token: newToken(), config, enabled: 1, created_at: now() }
      db.insert('source_configs', row)
      return row
    },
    setConfig(id, config) { db.run('update source_configs set config = ? where id = ?', JSON.stringify(config || {}), id); return S.get(id) },
    // A new secret URL; the old one stops working at once.
    rotate(id) { db.run('update source_configs set token = ? where id = ?', newToken(), id); return S.get(id) },
    get(id) { return parseRow(db.get('select * from source_configs where id = ?', id), ['config']) },
    ingestUrl(sc) { return `${ctx.people.nodeUrl}/ingest/${sc.source_id}/${sc.token}` },
    // short code the native app can claim (POST /app/claim) instead of pasting the URL; 15 min
    linkCode(sc) {
      const code = randomBytes(4).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 6).toUpperCase().padEnd(6, 'X')
      db.kvSet(`applink:${code}`, { id: sc.id, exp: Date.now() + 15 * 60e3 })
      return code
    },
    // Called by POST /ingest/:source/:token
    async ingest(sourceId, token, payload, req) {
      const sc = S.byToken(token)
      if (!sc || sc.source_id !== sourceId) throw Object.assign(new Error('bad token'), { status: 401 })
      const plugin = ctx.plugins.sources[sourceId]
      if (!plugin?.ingest) throw Object.assign(new Error('source has no ingest'), { status: 404 })
      const person = ctx.people.get(sc.person_id)
      // every POST is logged (the last DELIVERY_KEEP per config) so the person can see what came in and what failed.
      // The plugin gets meta = { sc, delivery } and may set delivery.trace, or meta.after: a slow step (an LLM read) that
      // starts once the returned observations are stored, after the sender has its answer; it calls S.updateDelivery itself.
      const delivery = S.logDelivery(sc, { body: req?.rawBody ?? (payload === undefined ? null : JSON.stringify(payload)) })
      const meta = { sc, delivery, after: null }
      try {
        const obs = await plugin.ingest(ctx, person, sc.config, payload, req, meta)
        const rows = await ctx.observations.ingest(person.id, sourceId, obs, { sourceConfigId: sc.id })
        if (meta.after) { try { meta.after() } catch (e) { L.warn(`${sourceId} after-step:`, e.message) } }
        S.updateDelivery(delivery.id, { status: 'ok', ...(delivery.trace ? { trace: delivery.trace } : {}) })
        db.run('update source_deliveries set inserted = inserted + ? where id = ?', rows.length, delivery.id)   // + : a later step (an LLM read) may add its own
        return rows
      } catch (e) {
        S.updateDelivery(delivery.id, { status: 'error', error: String(e.message || e).slice(0, 500), ...(delivery.trace ? { trace: delivery.trace } : {}) })
        throw e
      }
    },
    logDelivery(sc, { body = null, status = 'ok' } = {}) {
      const row = { id: uid(), source_config_id: sc.id, person_id: sc.person_id, at: now(), status, error: null, inserted: 0,
        body: body == null ? null : String(body).slice(0, DELIVERY_BODY_MAX), trace: null, created_at: now() }
      db.insert('source_deliveries', row)
      db.run(`delete from source_deliveries where source_config_id = ? and id not in (select id from source_deliveries where source_config_id = ? order by at desc, rowid desc limit ${DELIVERY_KEEP})`, sc.id, sc.id)
      return row
    },
    updateDelivery(id, patch) {
      const cols = Object.keys(patch).filter(k => ['status', 'error', 'inserted', 'trace'].includes(k))
      if (!cols.length) return
      db.run(`update source_deliveries set ${cols.map(c => `${c} = ?`).join(', ')} where id = ?`, ...cols.map(c => (c === 'trace' ? JSON.stringify(patch[c]) : patch[c])), id)
    },
    deliveries(scId, { limit = 10 } = {}) {
      return db.all('select * from source_deliveries where source_config_id = ? order by at desc, rowid desc limit ?', scId, limit).map(r => parseRow(r, ['trace']))
    },

    // Disconnect: stop the source and delete what it brought in (see purge). The config (and any secret in it) goes too.
    // keep: true → the row stays, turned off (the Google sources keep their settings for the next connect).
    disconnect(personId, scId, { keep = false } = {}) {
      const sc = S.get(scId)
      if (!sc || sc.person_id !== personId) return null
      const plugin = ctx.plugins.sources[sc.source_id]
      const others = db.get('select count(*) c from source_configs where person_id = ? and source_id = ? and id != ?', personId, sc.source_id, sc.id).c
      const purged = S.purge(personId, sc.source_id, { configId: sc.id, all: !plugin?.multiple || !others })
      db.run('delete from source_deliveries where source_config_id = ?', sc.id)
      if (keep) db.run('update source_configs set enabled = 0 where id = ?', sc.id)
      else db.run('delete from source_configs where id = ?', sc.id)
      L.info(`${personId} disconnected ${sc.source_id}: ${JSON.stringify(purged)}`)
      return { sourceId: sc.source_id, ...purged }
    },
    // Delete what a source brought in for this person:
    // - observations: this config's rows, and (all) the rows of this source about me or that I own (owner scope)
    // - (all) identities this source recorded: my own, and the ones it saw for people in my world
    // - (all) address-book rows it added, and its kv state (`<sourceId>:<personId>:*`, the convention for a source's cursors)
    // - the chances this source's data set off (opportunities.origin), with their decisions and nudges, and (all) the
    //   LLM traces of the source's own reads (core/erase.js derived). Not: chances another source or person set off,
    //   the chat, the home summary's traces, and rows from before `origin` existed.
    // - (all) shadows it alone made: still a shadow, made by this source for me, and with nothing else holding them (no
    //   identity or observation from another source, in none of my circles, no invite made from them, no per-person policy)
    // all: false → only this config's observations (a person with several webhooks deletes one of them).
    purge(personId, sourceId, { configId = null, all = true } = {}) {
      const out = { observations: 0, identities: 0, contacts: 0, shadows: 0 }
      if (configId) out.observations += db.run('delete from observations where source_config_id = ?', configId).changes
      // what its data led to: the chances it set off, their decisions and nudges, the traces of its own LLM reads
      if (ctx.erase) out.derived = ctx.erase.derived(personId, sourceId, { configId, all })
      if (!all) return out
      out.observations += db.run('delete from observations where source_id = ? and (person_id = ? and owner_id is null or owner_id = ?)', sourceId, personId, personId).changes
      out.identities += db.run('delete from identities where source_id = ? and (owner_id = ? or owner_id is null and person_id = ?)', sourceId, personId, personId).changes
      out.contacts += db.run('delete from contacts where owner_id = ? and source_id = ?', personId, sourceId).changes
      db.run(`delete from kv where k like ? escape '\\'`, `${likeEsc(sourceId)}:${likeEsc(personId)}:%`)
      for (const p of db.all(`select id from people where json_extract(onboarding, '$.step') = 'shadow' and json_extract(onboarding, '$.ownerId') = ? and json_extract(onboarding, '$.via') = ?`, personId, sourceId)) {
        if (S.shadowAlone(personId, p.id) && S.dropShadow(personId, p.id)) out.shadows++
      }
      return out
    },
    shadowAlone(ownerId, id) {
      const has = (sql, ...a) => !!db.get(sql, ...a)
      if (has('select 1 from identities where person_id = ?', id)) return false
      if (has('select 1 from observations where person_id = ?', id)) return false
      if (has('select 1 from circle_members where person_id = ?', id)) return false
      if (has('select 1 from invites where shadow_id = ?', id)) return false
      if (has('select 1 from relationships where (to_id = ? and from_id != ?) or from_id = ?', id, ownerId, id)) return false
      const edge = db.get('select policy from relationships where from_id = ? and to_id = ?', ownerId, id)
      return !edge || !edge.policy || edge.policy === '{}'
    },
    // → true when deleted. Anything else still pointing at the row (a decision, a nudge) keeps it, as a name in People.
    dropShadow(ownerId, id) {
      db.raw.exec('savepoint drop_shadow')
      try {
        db.run('delete from relationships where from_id = ? and to_id = ?', ownerId, id)
        db.run('delete from people where id = ?', id)
        db.raw.exec('release drop_shadow')
      } catch (e) {
        db.raw.exec('rollback to drop_shadow'); db.raw.exec('release drop_shadow')
        L.warn(`kept shadow ${id}: ${e.message}`)
        return false
      }
      db.run(`update opportunities set status = 'expired' where status = 'pending' and instr(participants, ?) > 0`, `"${id}"`)
      return true
    },
    // Cron: poll every enabled config whose plugin has poll() and whose interval elapsed.
    async pollDue() {
      for (const sc of db.all('select * from source_configs where enabled = 1').map(r => parseRow(r, ['config']))) {
        const plugin = ctx.plugins.sources[sc.source_id]
        if (!plugin?.poll) continue
        const interval = (plugin.intervalMin || 15) * 60e3
        if (sc.last_poll_at && Date.now() - new Date(sc.last_poll_at).getTime() < interval) continue
        const person = ctx.people.get(sc.person_id)
        try {
          const obs = await plugin.poll(ctx, person, sc.config, sc.last_poll_at, { sc })
          await ctx.observations.ingest(person.id, sc.source_id, obs, { sourceConfigId: sc.id })
          db.run('update source_configs set last_poll_at = ?, last_error = null where id = ?', now(), sc.id)
        } catch (e) {
          L.warn(`poll ${sc.source_id} for ${person?.display_name}:`, e.message)
          db.run('update source_configs set last_poll_at = ?, last_error = ? where id = ?', now(), e.message, sc.id)
        }
      }
    },
  }
  return S
}

const likeEsc = v => String(v).replace(/[\\%_]/g, m => `\\${m}`)
