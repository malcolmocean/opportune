import { uid, now, parseRow } from './db.js'
import { zonedTime, localParts } from './time.js'
import { log } from './log.js'
const L = log('blocks')

// Scheduled blocks: "porchlight Saturday 2–5pm", "call me every Tuesday 7–9pm". A block is a plan on the wall clock;
// when one of its occurrences starts, cron (tick) writes the same status / callme observation a hand-set light writes,
// with the block's end as its `until`. From then on it is a light turned on by hand: friends see it, the triggers run,
// circle policy decides the nudges, and a later hand-set status replaces it. Nothing here needs an LLM.
//
// Where occurrences come from (one shape for all of them, see occurrence()):
// - blocks rows: a one-off (date) or weekly (days), with start/end as "HH:MM" in the block's tz (the person's tz when
//   it was made). An end at or before the start runs past midnight. Weekly blocks take exceptions per local date:
//   null skips that date ("not this Saturday"), { start?, end?, note? } changes it for that date only.
// - the person's own calendar (googleCalendar / icsCalendar events): an event whose title starts with a keyword
//   ("porchlight", "call me"; policy.scheduleCalendar) is an occurrence. The rest of the title is its note.
//
// Households (core/households.js): a porchlight block is on the household's light. Every member sees, edits and deletes
// it, and it says who scheduled it. A call me block is the person's own (a call goes to one phone).
// Friends who see the light (askDropin) see upcoming occurrences in their feed, as feed-only items, unless the
// person turned policy.shareSchedule off.

export const KINDS = ['porchlight', 'callme']
export const STATES = ['open', 'ask']
export const NOTE_MAX = 140
export const MAX_BLOCKS = 40
export const MIN_LEN_MIN = 15
export const MAX_LEN_MIN = { porchlight: 12 * 60, callme: 8 * 60 }   // callme: the same cap as a hand-set one (CALLME_MAX_MIN)
export const CALENDAR_DEFAULTS = { on: true, porchlight: ['porchlight'], callme: ['call me'] }
const SOURCE_ID = 'schedule'
const DAY_MS = 864e5
const SKEW_MS = 2 * 60e3

// "19:00", "7pm", "7:30 pm", "19" → "19:00"; else null
export function parseClock(s) {
  if (typeof s !== 'string' && typeof s !== 'number') return null
  const m = /^\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm|a|p)?\s*$/i.exec(String(s))
  if (!m) return null
  let h = Number(m[1]); const mi = Number(m[2] || 0), ap = (m[3] || '').toLowerCase()
  if (mi > 59) return null
  if (ap) { if (h < 1 || h > 12) return null; h = h % 12 + (ap.startsWith('p') ? 12 : 0) }
  if (h > 24 || (h === 24 && mi)) return null
  if (h === 24) h = 0
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`
}
const mins = hhmm => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3))
const lenMin = (start, end) => { const d = mins(end) - mins(start); return d > 0 ? d : d + 24 * 60 }
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const validDate = s => typeof s === 'string' && DATE_RE.test(s) && !isNaN(Date.parse(`${s}T00:00:00Z`))
const ymd = s => { const [year, month, day] = s.split('-').map(Number); return { year, month, day } }
const dateStr = d => d.toISOString().slice(0, 10)   // a UTC-midnight Date that stands for a local calendar date
const addDays = (s, n) => dateStr(new Date(Date.parse(`${s}T00:00:00Z`) + n * DAY_MS))
const weekday = s => new Date(`${s}T00:00:00Z`).getUTCDay()
export const localDate = (tz, d = new Date()) => { const p = localParts(tz, d); return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}` }
const at = (tz, date, hhmm) => zonedTime(tz, { ...ymd(date), hour: Number(hhmm.slice(0, 2)), minute: Number(hhmm.slice(3)) })

// The instants of one block on one local date: { start, end } (an end at or before the start is the next day).
export function blockWindow(tz, date, start, end) {
  const s = at(tz, date, start)
  const e = at(tz, mins(end) > mins(start) ? date : addDays(date, 1), end)
  return { start: s, end: e }
}

// Check and clean a block from the app, the API or the agent. input: { kind, state?, date? | days?, start, end, note?,
// fromDate?, untilDate? }; existing: the row it changes (PATCH). → { block } | { error }
export function normalize(input = {}, { tz, existing = null, at: t = new Date() } = {}) {
  const b = { ...(existing || {}), ...input }
  if (!KINDS.includes(b.kind)) return { error: 'kind is porchlight or callme' }
  const state = b.kind === 'porchlight' ? (b.state ?? 'open') : null
  if (b.kind === 'porchlight' && !STATES.includes(state)) return { error: 'state is open or ask' }
  const start = parseClock(b.start), end = parseClock(b.end)
  if (!start || !end) return { error: 'start and end are times like 19:00' }
  const len = lenMin(start, end)
  if (start === end || len < MIN_LEN_MIN) return { error: `a block is at least ${MIN_LEN_MIN} minutes` }
  if (len > MAX_LEN_MIN[b.kind]) return { error: `a ${b.kind === 'callme' ? 'call me' : 'porchlight'} block is at most ${MAX_LEN_MIN[b.kind] / 60} hours` }
  // a PATCH that sets one of date/days drops the other
  let date = 'date' in input ? input.date : 'days' in input ? null : b.date
  let days = 'days' in input ? input.days : 'date' in input ? null : b.days
  if (typeof days === 'string') { try { days = JSON.parse(days) } catch { days = null } }
  if (date != null && days != null) return { error: 'a block has a date or days, not both' }
  if (date == null && days == null) return { error: 'a block needs a date (once) or days (weekly)' }
  if (date != null) {
    if (!validDate(date)) return { error: 'date is YYYY-MM-DD' }
    if (blockWindow(tz, date, start, end).end <= t) return { error: 'that time has passed' }
  } else {
    if (!Array.isArray(days) || !days.length || days.some(d => !Number.isInteger(d) || d < 0 || d > 6)) return { error: 'days are 0 (Sunday) to 6 (Saturday)' }
    days = [...new Set(days)].sort()
  }
  const note = typeof b.note === 'string' && b.note.trim() ? b.note.trim().replace(/\s+/g, ' ').slice(0, NOTE_MAX) : null
  for (const k of ['fromDate', 'untilDate']) if (b[k] != null && !validDate(b[k])) return { error: `${k} is YYYY-MM-DD` }
  let ex = b.exceptions ?? {}
  if (typeof ex === 'string') { try { ex = JSON.parse(ex) } catch { ex = {} } }
  return { block: { kind: b.kind, state, date: date ?? null, days: days ?? null, start, end, note, fromDate: date ? null : b.fromDate ?? localDate(tz, t), untilDate: date ? null : b.untilDate ?? null, exceptions: date ? {} : ex } }
}

// Does a calendar title start with one of the keywords? → the rest of the title (the note; '' if none) | null.
// Case and spacing don't matter; the keyword must end at a word boundary ("porchlight: back door", not "porchlights").
export function matchTitle(title, keywords) {
  const t = String(title || '').trim().toLowerCase().replace(/\s+/g, ' ')
  for (const k of keywords || []) {
    const kw = String(k).trim().toLowerCase().replace(/\s+/g, ' ')
    if (!kw || !t.startsWith(kw)) continue
    const rest = String(title).trim().replace(/\s+/g, ' ').slice(kw.length)
    if (rest && /^[\p{L}\p{N}]/u.test(rest)) continue
    return rest.replace(/^[\s:–—\-,.!·|]+/, '').trim()
  }
  return null
}

export function makeBlocks(db, ctx) {
  const row = r => {
    if (!r) return null
    parseRow(r, ['days', 'exceptions'])
    return { id: r.id, personId: r.person_id, kind: r.kind, state: r.state, date: r.date, days: r.days, start: r.start, end: r.end_time, tz: r.tz,
      note: r.note, fromDate: r.from_date, untilDate: r.until_date, exceptions: r.exceptions || {}, origin: r.origin, createdAt: r.created_at, updatedAt: r.updated_at }
  }
  const person = id => ctx.people.get(id)
  const tzOf = id => person(id)?.tz || 'America/Los_Angeles'
  const members = id => (ctx.households ? ctx.households.memberIds(id) : [id])
  // the household shares porchlight blocks; call me blocks are one person's
  const canSee = (personId, b) => b && (b.personId === personId || (b.kind === 'porchlight' && members(personId).includes(b.personId)))
  const calSettings = id => ({ ...CALENDAR_DEFAULTS, ...(ctx.people.policy(id).scheduleCalendar || {}) })

  // One occurrence, the same shape from a block or a calendar event.
  const occ = (o, ownerId) => {
    const p = person(ownerId)
    return { ...o, start: o.start.toISOString(), end: o.end.toISOString(), by: { id: ownerId, name: p?.display_name || 'Someone' } }
  }

  // A block's occurrences that overlap [from, to): { key, blockId, kind, state, start, end, note, date, repeat, version, origin }
  function blockOccurrences(b, from, to) {
    const out = []
    const tz = b.tz || tzOf(b.personId)
    const push = (date, s, e, note) => {
      const w = blockWindow(tz, date, s, e)
      if (w.end <= from || w.start >= to) return
      out.push(occ({ key: `${b.id}:${date}`, blockId: b.id, kind: b.kind, state: b.state, ...w, note, date, repeat: b.days ? b.days : null, version: b.updatedAt, origin: b.origin || 'app' }, b.personId))
    }
    if (b.date) { push(b.date, b.start, b.end, b.note); return out }
    // local dates from the day before `from` (a block past midnight) to the day of `to`
    let d = addDays(localDate(tz, from), -1)
    const last = localDate(tz, to)
    for (let i = 0; d <= last && i < 400; i++, d = addDays(d, 1)) {
      if (!b.days.includes(weekday(d))) continue
      if (b.fromDate && d < b.fromDate) continue
      if (b.untilDate && d > b.untilDate) continue
      if (d in b.exceptions) {
        const x = b.exceptions[d]
        if (x === null) continue
        push(d, parseClock(x.start) || b.start, parseClock(x.end) || b.end, x.note !== undefined ? x.note || null : b.note)
        continue
      }
      push(d, b.start, b.end, b.note)
    }
    return out
  }

  // The person's own calendar events whose titles start with a keyword. Timed events only (an all-day "porchlight" is
  // a note to self, not a window), not declined, at most the kind's length.
  function calendarOccurrences(personId, from, to) {
    const cfg = calSettings(personId)
    if (!cfg.on) return []
    const rows = db.all(`select * from observations where person_id = ? and owner_id is null and kind = 'event' and source_id in ('googleCalendar', 'icsCalendar')
        and at < ? and coalesce(until, at) > ? order by at limit 400`, personId, to.toISOString(), new Date(from.getTime() - DAY_MS).toISOString())
      .map(r => parseRow(r, ['data']))
    const out = []
    for (const r of rows) {
      const d = r.data || {}
      if (d.allDay || d.rsvpStatus === 'declined' || d.status === 'cancelled' || !r.until) continue
      for (const kind of KINDS) {
        const note = matchTitle(d.title, cfg[kind])
        if (note == null) continue
        const start = new Date(r.at)
        let end = new Date(r.until)
        if (end - start < MIN_LEN_MIN * 60e3) break
        end = new Date(Math.min(end.getTime(), start.getTime() + MAX_LEN_MIN[kind] * 60e3))
        if (end <= from || start >= to) break
        out.push(occ({ key: `cal:${r.id}`, blockId: null, eventId: r.id, kind, state: kind === 'porchlight' ? 'open' : null, start, end, note: note || null,
          date: localDate(tzOf(personId), start), repeat: null, version: `${r.at}|${r.until}|${d.title}`, origin: 'calendar', calendar: d.calendar || d.provider || null }, personId))
        break
      }
    }
    return out
  }

  const B = {
    get(id) { return row(db.get('select * from blocks where id = ?', id)) },
    // The blocks this person sees: their own, and their household's porchlight blocks. Newest first.
    list(personId) {
      const ids = members(personId)
      return db.all(`select * from blocks where person_id in (${ids.map(() => '?').join(',')}) order by created_at desc, rowid desc`, ...ids).map(row).filter(b => canSee(personId, b))
    },
    create(personId, input, { origin = 'app' } = {}) {
      const p = person(personId)
      if (!p) return { error: 'no such person' }
      if (db.get('select count(*) n from blocks where person_id = ?', personId).n >= MAX_BLOCKS) return { error: `at most ${MAX_BLOCKS} blocks` }
      const tz = tzOf(personId)
      const r = normalize(input, { tz })
      if (r.error) return r
      const b = r.block, id = uid(), t = now()
      db.insert('blocks', { id, person_id: personId, kind: b.kind, state: b.state, date: b.date, days: b.days, start: b.start, end_time: b.end, tz, note: b.note,
        from_date: b.fromDate, until_date: b.untilDate, exceptions: b.exceptions, origin, created_at: t, updated_at: t })
      L.info(`${p.display_name} scheduled ${b.kind} ${b.date || `days ${b.days.join(',')}`} ${b.start}–${b.end}`)
      ctx.events?.emit('blocks:changed', { personId })
      return { block: B.view(B.get(id), personId) }
    },
    // A household member may change the household's porchlight blocks; the block keeps its tz and who made it.
    update(personId, id, patch) {
      const ex = B.get(id)
      if (!canSee(personId, ex)) return { error: 'no such block' }
      const allowed = ['kind', 'state', 'date', 'days', 'start', 'end', 'note', 'untilDate', 'fromDate']
      const clean = Object.fromEntries(Object.entries(patch || {}).filter(([k]) => allowed.includes(k)))
      if (clean.kind && clean.kind !== ex.kind) return { error: 'make a new block to change its kind' }
      const r = normalize(clean, { tz: ex.tz, existing: ex })
      if (r.error) return r
      const b = r.block
      db.run(`update blocks set state = ?, date = ?, days = ?, start = ?, end_time = ?, note = ?, from_date = ?, until_date = ?, exceptions = ?, updated_at = ? where id = ?`,
        b.state, b.date, db.j(b.days), b.start, b.end, b.note, b.fromDate, b.untilDate, db.j(b.exceptions), now(), id)
      B.endLive(id)   // a live occurrence ends; the next tick starts it again as it is now, if it still covers now
      ctx.events?.emit('blocks:changed', { personId: ex.personId })
      return { block: B.view(B.get(id), personId) }
    },
    remove(personId, id) {
      const ex = B.get(id)
      if (!canSee(personId, ex)) return false
      db.run('delete from blocks where id = ?', id)
      B.endLive(id)
      ctx.events?.emit('blocks:changed', { personId: ex.personId })
      return true
    },
    // Skip one local date of a weekly block (skip false: take it back). A one-off block is deleted, not skipped.
    skip(personId, id, date, skip = true) {
      const ex = B.get(id)
      if (!canSee(personId, ex)) return { error: 'no such block' }
      if (!ex.days) return { error: 'a one-off block is deleted, not skipped' }
      if (!validDate(date)) return { error: 'date is YYYY-MM-DD' }
      const exceptions = { ...ex.exceptions }
      if (skip) exceptions[date] = null
      else delete exceptions[date]
      // old skips fall off after a month, so the row stays small
      const cut = addDays(localDate(ex.tz), -31)
      for (const k of Object.keys(exceptions)) if (k < cut) delete exceptions[k]
      db.run('update blocks set exceptions = ?, updated_at = ? where id = ?', JSON.stringify(exceptions), now(), id)
      if (skip) B.endLive(id, date)
      return { block: B.view(B.get(id), personId) }
    },
    // A different time (or note) for one date of a weekly block. change: { start?, end?, note? }
    except(personId, id, date, change) {
      const ex = B.get(id)
      if (!canSee(personId, ex)) return { error: 'no such block' }
      if (!ex.days) return { error: 'change a one-off block itself' }
      if (!validDate(date)) return { error: 'date is YYYY-MM-DD' }
      const x = {}
      if (change?.start != null) { x.start = parseClock(change.start); if (!x.start) return { error: 'start is a time like 19:00' } }
      if (change?.end != null) { x.end = parseClock(change.end); if (!x.end) return { error: 'end is a time like 19:00' } }
      if (change?.note !== undefined) x.note = typeof change.note === 'string' ? change.note.trim().slice(0, NOTE_MAX) : null
      const len = lenMin(x.start || ex.start, x.end || ex.end)
      if (len < MIN_LEN_MIN || len > MAX_LEN_MIN[ex.kind]) return { error: 'that length does not fit a block' }
      db.run('update blocks set exceptions = ?, updated_at = ? where id = ?', JSON.stringify({ ...ex.exceptions, [date]: x }), now(), id)
      B.endLive(id, date)
      return { block: B.view(B.get(id), personId) }
    },
    // End the status/callme rows a block wrote that are still on (one date's, or all). → count
    endLive(blockId, date = null) {
      const t = now()
      const rows = db.all(`select id, data from observations where source_id = ? and json_extract(data, '$.block.id') = ? and (until is null or until > ?)`, SOURCE_ID, blockId, t)
        .map(r => parseRow(r, ['data'])).filter(r => !date || r.data?.block?.date === date)
      for (const r of rows) db.run('update observations set until = ? where id = ?', t, r.id)
      return rows.length
    },

    // Every occurrence this person's blocks and calendar make in [from, to), soonest first. kinds: which kinds;
    // household: also the household's porchlight occurrences (the light is shared).
    occurrences(personId, { from = new Date(), to = new Date(Date.now() + 14 * DAY_MS), kinds = KINDS, household = true } = {}) {
      const ids = household ? members(personId) : [personId]
      const out = []
      for (const id of ids) {
        const own = id === personId
        for (const r of db.all('select * from blocks where person_id = ?', id).map(row)) {
          if (!kinds.includes(r.kind) || (!own && r.kind !== 'porchlight')) continue
          out.push(...blockOccurrences(r, from, to))
        }
        out.push(...calendarOccurrences(id, from, to).filter(o => kinds.includes(o.kind) && (own || o.kind === 'porchlight')))
      }
      return out.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))
    },
    // What friends may see of this person's schedule: their own porchlight and call me occurrences, when they share it.
    shared(personId, opts = {}) {
      if (ctx.people.policy(personId).shareSchedule === false) return []
      return B.occurrences(personId, { ...opts, household: false })
    },

    // A block for the app: its fields, who made it, and its next occurrence (null when it has none left).
    view(b, viewerId) {
      if (!b) return null
      const next = blockOccurrences(b, new Date(), new Date(Date.now() + 15 * DAY_MS))[0] || null
      const p = person(b.personId)
      return { id: b.id, kind: b.kind, state: b.state, date: b.date, days: b.days, start: b.start, end: b.end, tz: b.tz, note: b.note,
        untilDate: b.untilDate, skips: Object.entries(b.exceptions).filter(([, v]) => v === null).map(([k]) => k).sort(),
        changes: Object.fromEntries(Object.entries(b.exceptions).filter(([, v]) => v)), origin: b.origin,
        by: { id: b.personId, name: p?.display_name || 'Someone', me: b.personId === viewerId }, next: next && { start: next.start, end: next.end, date: next.date, note: next.note } }
    },
    calendarSettings: calSettings,

    // Cron (every minute): occurrences that have started and not ended write their observation once. The row is
    // what a hand-set light would be: kind status { porchlight, note } or callme { on: true, note }, at = the start,
    // until = the end, so the triggers and the feed treat it the same. data.block says where it came from.
    // A changed block (version) or a changed event starts again: update() ended the old row.
    async tick(t = new Date()) {
      let n = 0
      const ids = new Set([
        ...db.all('select distinct person_id from blocks').map(r => r.person_id),
        ...db.all(`select distinct person_id from observations where kind = 'event' and owner_id is null and source_id in ('googleCalendar', 'icsCalendar') and at <= ? and until > ?`,
          new Date(t.getTime() + SKEW_MS).toISOString(), t.toISOString()).map(r => r.person_id),
      ])
      for (const id of ids) {
        const p = person(id)
        if (!p || p.remote || p.onboarding?.step !== 'done') continue
        const live = B.occurrences(id, { from: t, to: new Date(t.getTime() + SKEW_MS), household: false }).filter(o => new Date(o.start) <= new Date(t.getTime() + SKEW_MS) && new Date(o.end) > t)
        for (const o of live) {
          const k = `block:fired:${o.key}:${o.version}`
          if (db.kvGet(k)) continue
          db.kvSet(k, now())
          const block = { id: o.blockId, key: o.key, date: o.date, origin: o.origin, ...(o.eventId ? { eventId: o.eventId } : {}) }
          const obs = o.kind === 'porchlight'
            ? { kind: 'status', at: o.start, until: o.end, data: { porchlight: o.state || 'open', note: o.note || null, block } }
            : { kind: 'callme', at: o.start, until: o.end, data: { on: true, note: o.note || null, block } }
          await ctx.observations.ingest(id, SOURCE_ID, [obs])
          L.info(`${p.display_name}: ${o.kind} block ${o.key} started (${o.origin})`)
          n++
        }
      }
      return n
    },
  }
  return B
}

// "Sat 2–5pm", "Tue 7–9:30pm", "Sat 11am–1pm" in tz
export function rangeWords(startIso, endIso, tz) {
  const f = (d, opts) => new Intl.DateTimeFormat('en-US', { timeZone: tz, ...opts }).format(new Date(d))
  const t = d => { const s = f(d, { hour: 'numeric', minute: '2-digit', hour12: true }).toLowerCase().replace(':00', '').replace(' ', ''); return s }
  const a = t(startIso), b = t(endIso)
  const same = a.slice(-2) === b.slice(-2)
  return `${f(startIso, { weekday: 'short' })} ${same ? a.slice(0, -2) : a}–${b}`
}
