import { parseRow } from './db.js'
import { log } from './log.js'
const L = log('erase')

// Erase: delete a person from this node, and the derived rows of a source on Disconnect.
//
// person(id): "Delete my account" (Settings → You, web/erase.js), the admin route, and /gone from a friend's node.
// After it, no table holds the person's id (tests/erase.test.js scans every table and column).
//
// Who "the person" is: their row, the merged shadows that point at them (aliases), and their own shadows (friends who
// are not on opportune, from their sources). A shadow of theirs that someone else also has an edge to stays, under
// that other owner.
//
// What goes:
// - sources and their tokens. Google's tokens are revoked at Google first (every OAuth client).
// - identities, observations, address book, places, blocks, circles, household membership (a household left with one
//   member ends), links, invites they made, their chat, query log, delivery logs, LLM traces (and the system prompts
//   only their traces used), kv rows (manage tokens, sign-in codes, caches, cursors: any kv row whose key or value
//   holds one of their ids, or the id of one of their rows).
// - both directions of every edge: friends' edges to them and their place in friends' circles go too.
// - every chance to meet (opportunity) that involves them, with what came of it for anyone: the decisions and the
//   nudges, also the friend's.
// - what a friend's source recorded about them (owned identities, owner-scoped observations, the merged shadow).
//   Rule: nothing of the friend's record is kept. If the friend's own source still has them (an address book, a guest
//   list), its next read makes a new "not on opportune" person for that friend, from the friend's data alone, as it
//   would for anyone who never joined. The friend's address-book rows (`contacts`: a name with an email or phone) are
//   the friend's data and stay.
// - llm_usage rows stay (token counts and cost, no content) with person_id set to null.
// What stays, because nothing ties it to them by id: text in a friend's own rows that names them (a friend's chat with
// their agent, a plain nudge such as "Sam said yes to sharing a porchlight"), and the server's log. /privacy says so.
//
// Other nodes: federation.tellGone() tells each node where they have a friend (POST /gone, signed with their key, so
// it runs before the key is deleted). That node erases its copy. A node that is down or does not know /gone keeps its
// copy (name, public key, the edge): there is no retry, because the key is gone after this.
//
// Extending: a plugin (source, channel, trigger, query) with `erase(ctx, person)` is called before the rows go, for
// anything outside this database (a remote session, a file). Core modules with files call ctx.erase.register(name, fn).
// A new table needs nothing when its rows carry the person's id in a column: the last step scans every table and
// scrubs what is left (and says so in the report, so a test can catch a table that needs a rule of its own).
//
// derived(personId, sourceId): Disconnect (core/sources.js purge) deletes the chances that this source's data set off
// (opportunities.origin, set by core/observations.js fire and by sources that add chances themselves), with their
// decisions and nudges, and the LLM traces of the source's own reads (process `source:<id>`). Rows from before
// `origin` existed (18 Dec 2026) are not marked and stay; so do chances that another person's or another source's data
// set off, the chat, and the home summary's traces, which mix every source. /privacy says so.

const TOKEN = /[0-9a-f]{20}/g   // db.js uid()
const CHUNK = 400
const chunks = a => { const out = []; for (let i = 0; i < a.length; i += CHUNK) out.push(a.slice(i, i + CHUNK)); return out }

export function makeErase(db, ctx) {
  const also = []
  const raw = id => parseRow(db.get('select * from people where id = ?', id), ['onboarding'])
  // sql has one `(#)` where the list goes
  const sel = (sql, vals, ...before) => chunks(vals).flatMap(c => db.all(sql.replace('(#)', `(${c.map(() => '?').join(',')})`), ...before, ...c))
  const run = (sql, vals, ...before) => chunks(vals).reduce((n, c) => n + db.run(sql.replace('(#)', `(${c.map(() => '?').join(',')})`), ...before, ...c).changes, 0)
  const tables = () => db.all(`select name from sqlite_master where type = 'table' and name not like 'sqlite_%'`).map(r => r.name)
  const columns = t => db.all(`pragma table_info("${t}")`).map(c => c.name)

  const E = {
    // fn(person) runs before the rows go; for data outside the database (web/feedback-api.js: the reports' files)
    register(name, fn) { also.push({ name, fn }) },

    // Every id that is this person here: theirs, aliases (merged shadows that point at one of these, or that were
    // their shadows), and their shadows that nobody else has an edge to.
    idsOf(personId) {
      const ids = new Set([personId])
      const rows = db.all(`select id, onboarding from people where json_extract(onboarding, '$.step') in ('merged', 'shadow')`).map(r => parseRow(r, ['onboarding']))
      for (let grew = true; grew;) {
        grew = false
        for (const r of rows) {
          if (ids.has(r.id)) continue
          const o = r.onboarding || {}
          const mine = o.step === 'merged' ? ids.has(o.mergedInto) || ids.has(o.was?.ownerId)
            : ids.has(o.ownerId) && !db.all('select from_id from relationships where to_id = ?', r.id).some(e => !ids.has(e.from_id))
          if (mine) { ids.add(r.id); grew = true }
        }
      }
      return ids
    },

    // Delete a person. by: 'self' | 'admin' | 'federation' | 'orphan'. → a report (counts, no content), or null when
    // there is no such person. Throws 409 for an alias row (delete the person it points at).
    async person(personId, { by = 'self' } = {}) {
      const p = raw(personId)
      if (!p) return null
      const step = p.onboarding?.step
      if (step === 'merged') throw Object.assign(new Error('this row is an alias of a merged person; delete that person'), { status: 409 })
      const member = !p.remote && step !== 'shadow'
      const report = { id: p.id, by, kind: p.remote ? 'remote' : step === 'shadow' ? 'shadow' : 'member', federation: [], google: false, hooks: {}, deleted: {}, scrubbed: {}, orphans: 0 }
      const remoteFriends = db.all(`select distinct p.id from people p join relationships r on (r.from_id = p.id and r.to_id = ?) or (r.to_id = p.id and r.from_id = ?) where p.remote = 1`, p.id, p.id).map(r => r.id)
      if (member) {
        // while their key and tokens still exist: other nodes, Google, plugins, files
        try { report.federation = await ctx.federation.tellGone(p) } catch (e) { L.warn(`tell other nodes: ${e.message}`) }
        try { await ctx.google.forget(p.id); report.google = true } catch (e) { L.warn(`google forget: ${e.message}`) }
        const plugins = ['sources', 'channels', 'triggers', 'queries'].flatMap(k => Object.values(ctx.plugins?.[k] || {}))
        for (const h of [...plugins.filter(x => x.erase).map(x => ({ name: x.id, fn: person => x.erase(ctx, person) })), ...also]) {
          try { report.hooks[h.name] = (await h.fn(p)) ?? true } catch (e) { report.hooks[h.name] = false; L.warn(`erase hook ${h.name}: ${e.message}`) }
        }
        try { ctx.households.leave(p.id) } catch (e) { L.warn(`household leave: ${e.message}`) }
      }
      E.rows(p, report)
      ctx.events?.emit('person:erased', { id: p.id, by, kind: report.kind })
      // a remote person nobody here is connected to any more: this node has no reason to keep their name and key
      for (const id of remoteFriends) {
        if (id === p.id || !raw(id) || db.get('select 1 from relationships where from_id = ? or to_id = ?', id, id)) continue
        await E.person(id, { by: 'orphan' })
        report.orphans++
      }
      // the log gets the id and counts, never the name
      L.info(`erased ${report.kind} ${p.id} (${by}): ${Object.entries(report.deleted).filter(([, n]) => n).map(([t, n]) => `${t} ${n}`).join(', ')}${report.federation.length ? `; nodes told: ${report.federation.filter(f => f.ok).length}/${report.federation.length}` : ''}`)
      return report
    },

    // The rows, in one transaction. Sync, so nothing else writes in between.
    rows(p, report) {
      const ids = E.idsOf(p.id), list = [...ids]
      const main = [p.id, ...list.filter(id => id !== p.id && raw(id)?.onboarding?.step === 'merged')]   // the person and their aliases
      const del = report.deleted, add = (t, n) => { if (n) del[t] = (del[t] || 0) + n }
      db.raw.exec('savepoint erase_person')
      try {
        // their shadows that someone else also holds stay, under that owner
        for (const s of db.all(`select id, onboarding from people where json_extract(onboarding, '$.step') = 'shadow'`).map(r => parseRow(r, ['onboarding']))) {
          if (ids.has(s.id) || !ids.has(s.onboarding.ownerId)) continue
          const other = db.all('select from_id from relationships where to_id = ?', s.id).find(e => !ids.has(e.from_id))
          db.run('update people set onboarding = ? where id = ?', JSON.stringify({ ...s.onboarding, ownerId: other?.from_id || null }), s.id)
        }
        const emails = sel(`select value from identities where kind = 'email' and owner_id is null and person_id in (#)`, list).map(r => r.value)
        const idValues = sel('select value from identities where owner_id is null and person_id in (#)', list).map(r => r.value).filter(v => v && v.length >= 5)

        // every chance that involves them, and what came of it for anyone
        const opps = db.all('select id, primary_id, participants, evidence, caps from opportunities')
          .filter(o => ids.has(o.primary_id) || (`${o.participants || ''}${o.evidence || ''}${o.caps || ''}`.match(TOKEN) || []).some(t => ids.has(t))).map(o => o.id)
        const decisions = [...new Set([...sel('select id from decisions where opportunity_id in (#)', opps), ...sel('select id from decisions where person_id in (#)', list)].map(r => r.id))]
        const nudges = [...new Set([...sel('select id from nudges where decision_id in (#)', decisions), ...sel('select id from nudges where person_id in (#)', list)].map(r => r.id))]
        // ids of their rows that kv keys and values are built from (a parked nudge action, a sign-in code → source config, a fired block)
        const handles = new Set([...list, ...opps, ...decisions, ...nudges])
        for (const sql of ['select id from source_configs where person_id in (#)', 'select id from blocks where person_id in (#)', 'select id from circles where owner_id in (#)',
          'select id from observations where person_id in (#)', 'select id from observations where owner_id in (#)']) for (const r of sel(sql, list)) handles.add(r.id)
        const shas = sel('select distinct system_sha from llm_traces where system_sha is not null and person_id in (#)', list).map(r => r.system_sha)

        add('nudges', run('delete from nudges where id in (#)', nudges))
        // the Judge's calls for those decisions: a friend's trace names this person too
        add('llm_traces', run('delete from llm_traces where id in (select trace_id from decisions where trace_id is not null and id in (#))', decisions))
        add('decisions', run('delete from decisions where id in (#)', decisions))
        add('opportunities', run('delete from opportunities where id in (#)', opps))
        add('llm_traces', run('delete from llm_traces where person_id in (#)', list))
        add('llm_usage (person_id → null)', run('update llm_usage set person_id = null where person_id in (#)', list))
        add('chat_log', run('delete from chat_log where person_id in (#)', list))
        add('query_log', run('delete from query_log where from_id in (#)', list) + run('delete from query_log where to_id in (#)', list))
        add('source_deliveries', run('delete from source_deliveries where person_id in (#)', list))
        add('observations', run('delete from observations where person_id in (#)', list) + run('delete from observations where owner_id in (#)', list))
        add('identities', run('delete from identities where person_id in (#)', list) + run('delete from identities where owner_id in (#)', list))
        add('contacts', run('delete from contacts where owner_id in (#)', list))
        add('waitlist', run('delete from waitlist where email in (#)', emails))
        add('blocks', run('delete from blocks where person_id in (#)', list))
        add('places', run('delete from places where owner_id in (#)', list))
        add('circle_members', run('delete from circle_members where person_id in (#)', list) + run('delete from circle_members where circle_id in (select id from circles where owner_id in (#))', list))
        add('circles', run('delete from circles where owner_id in (#)', list))
        add('household_members', run('delete from household_members where person_id in (#)', list))
        for (const h of db.all('select h.id from households h where (select count(*) from household_members m where m.household_id = h.id) < 2')) {
          db.run('delete from household_members where household_id = ?', h.id)
          add('households', db.run('delete from households where id = ?', h.id).changes)
        }
        add('links', run('delete from links where owner_id in (#)', list) + run('delete from links where person_id in (#)', list) + run('delete from links where shadow_id in (#)', list))
        add('invites', run('delete from invites where inviter_id in (#)', list))
        // a friend's invite that they used, or that was made from the friend's shadow of them: the invite stays, without them
        run('update invites set used_by = null where used_by in (#)', list)
        run('update invites set shadow_id = null where shadow_id in (#)', list)
        add('relationships', run('delete from relationships where from_id in (#)', list) + run('delete from relationships where to_id in (#)', list))
        add('source_configs', run('delete from source_configs where person_id in (#)', list))
        add('people', run('delete from people where id in (#)', list))

        // system prompts that only their traces used (the agent's prompt names the person)
        for (const sha of shas) if (!db.get('select 1 from llm_traces where system_sha = ?', sha)) add('kv', db.run('delete from kv where k = ?', `prompt:${sha}`).changes)
        add('kv', E.kv(list, handles, idValues, report))

        // last: scan every table and column for the ids of the person and their aliases (their shadows' ids live only
        // in their own rows, which are gone). Anything found is in a row of someone else's: the id is replaced.
        for (const hit of E.scan(main)) {
          const key = `${hit.table}.${hit.column}`
          for (const id of main) {
            try { db.run(`update "${hit.table}" set "${hit.column}" = replace("${hit.column}", ?, 'deleted') where instr(cast("${hit.column}" as text), ?) > 0`, id, id) }
            catch { db.run(`delete from "${hit.table}" where instr(cast("${hit.column}" as text), ?) > 0`, id) }
          }
          report.scrubbed[key] = (report.scrubbed[key] || 0) + hit.count
          L.warn(`${key} still held the id in ${hit.count} row(s): replaced. Give this table a rule in core/erase.js.`)
        }
        db.raw.exec('release erase_person')
      } catch (e) {
        db.raw.exec('rollback to erase_person'); db.raw.exec('release erase_person')
        throw e
      }
    },

    // kv: a row goes when its key holds one of the ids or handles, or ends in one of their identity values
    // (whatsapp:in:<number>); a row whose value holds one goes too, except that a list loses only the items that hold
    // it and an object keyed by id loses only those keys. → rows deleted
    kv(list, handles, idValues = [], report = { scrubbed: {} }) {
      const hit = s => typeof s === 'string' && (list.some(id => s.includes(id)) || (s.match(TOKEN) || []).some(t => handles.has(t)))
      let n = 0
      for (const { k, v } of db.all('select k, v from kv')) {
        if (hit(k) || idValues.some(val => k.endsWith(`:${val}`) || k.includes(`:${val}:`))) { db.run('delete from kv where k = ?', k); n++; continue }
        if (!hit(v)) continue
        let parsed = null; try { parsed = JSON.parse(v) } catch {}
        let next
        if (Array.isArray(parsed)) next = parsed.filter(x => !hit(JSON.stringify(x)))
        else if (parsed && typeof parsed === 'object') { next = Object.fromEntries(Object.entries(parsed).filter(([key]) => !hit(key))); if (hit(JSON.stringify(next))) next = undefined }
        if (next === undefined) { db.run('delete from kv where k = ?', k); n++ } else { db.kvSet(k, next); report.scrubbed[`kv:${k.split(':')[0]}`] = (report.scrubbed[`kv:${k.split(':')[0]}`] || 0) + 1 }
      }
      return n
    },

    // Every table and column that holds one of these ids → [{ table, column, count }]. Empty after person().
    scan(ids) {
      const list = [...ids]
      if (!list.length) return []
      const out = []
      for (const t of tables()) for (const c of columns(t)) {
        const count = db.get(`select count(*) c from "${t}" where ${list.map(() => `instr(cast("${c}" as text), ?) > 0`).join(' or ')}`, ...list).c
        if (count) out.push({ table: t, column: c, count })
      }
      return out
    },

    // Disconnect: the derived rows of one source of one person (see the note at the top). configId with all: false →
    // only that config's (one of several webhooks). → { opportunities, decisions, nudges, traces }
    derived(personId, sourceId, { configId = null, all = true } = {}) {
      const out = { opportunities: 0, decisions: 0, nudges: 0, traces: 0 }
      const opps = db.all(`select id, origin from opportunities where origin is not null and json_extract(origin, '$.sourceId') = ?`, sourceId)
        .map(r => parseRow(r, ['origin'])).filter(o => {
          const mine = o.origin.ownerId ? o.origin.ownerId === personId : o.origin.personId === personId
          return mine && (all || (configId && o.origin.configId === configId))
        }).map(o => o.id)
      if (opps.length) {
        db.raw.exec('savepoint erase_derived')
        try {
          const decisions = sel('select id from decisions where opportunity_id in (#)', opps).map(r => r.id)
          const nudges = sel('select id from nudges where decision_id in (#)', decisions).map(r => r.id)
          out.nudges = run('delete from nudges where id in (#)', nudges)
          run('delete from llm_traces where id in (select trace_id from decisions where trace_id is not null and id in (#))', decisions)
          out.decisions = run('delete from decisions where id in (#)', decisions)
          out.opportunities = run('delete from opportunities where id in (#)', opps)
          E.kv([], new Set([...opps, ...decisions, ...nudges]))
          db.raw.exec('release erase_derived')
        } catch (e) { db.raw.exec('rollback to erase_derived'); db.raw.exec('release erase_derived'); throw e }
      }
      if (all) out.traces = db.run('delete from llm_traces where person_id = ? and process = ?', personId, `source:${sourceId}`).changes
      return out
    },
  }
  return E
}
