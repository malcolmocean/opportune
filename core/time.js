// Time for people and for the LLM. Storage and comparisons stay in UTC ISO; anything an LLM reads is in the
// person's own wall clock, with the weekday and the zone, so it never does UTC date math (that is how a Thursday
// 6pm "tomorrow" turns into Saturday). LLM outputs come back as ISO with an offset and are turned into UTC here.

const DEFAULT_TZ = 'America/Los_Angeles'
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/

const fmt = (tz, opts) => new Intl.DateTimeFormat('en-US', { timeZone: tz || DEFAULT_TZ, ...opts })
const safeTz = tz => { try { fmt(tz, {}); return tz || DEFAULT_TZ } catch { return DEFAULT_TZ } }

// "Thu 19 Nov 2026, 6:18pm PST"
export function fmtLocal(at, tz) {
  const d = at instanceof Date ? at : new Date(at)
  if (isNaN(d)) return String(at)
  tz = safeTz(tz)
  const p = Object.fromEntries(fmt(tz, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'short' })
    .formatToParts(d).map(x => [x.type, x.value]))
  return `${p.weekday} ${p.day} ${p.month} ${p.year}, ${p.hour}:${p.minute}${(p.dayPeriod || '').toLowerCase()} ${p.timeZoneName}`
}

// Minutes east of UTC for tz at instant d (PST → -480).
export function offsetMin(tz, d = new Date()) {
  const p = Object.fromEntries(fmt(safeTz(tz), { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(d).map(x => [x.type, Number(x.value)]))
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return Math.round((asUtc - Math.floor(d.getTime() / 1000) * 1000) / 60e3)
}

// "-08:00"
export function offsetStr(tz, d = new Date()) {
  const m = offsetMin(tz, d), a = Math.abs(m)
  return `${m < 0 ? '-' : '+'}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`
}

// Local calendar parts of an instant.
export function localParts(tz, d = new Date()) {
  const p = Object.fromEntries(fmt(safeTz(tz), { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })
    .formatToParts(d).map(x => [x.type, Number(x.value)]))
  return { year: p.year, month: p.month, day: p.day, hour: p.hour, minute: p.minute }
}

// The instant when it is y-m-d h:mi on the wall clock in tz (DST-safe: re-checks the offset once).
export function zonedTime(tz, { year, month, day, hour = 0, minute = 0 }) {
  const guess = Date.UTC(year, month - 1, day, hour, minute)
  let t = guess - offsetMin(tz, new Date(guess)) * 60e3
  t = guess - offsetMin(tz, new Date(t)) * 60e3
  return new Date(t)
}

// The next time the local clock reads hour:00 strictly after `from` (today if still ahead, else tomorrow).
export function nextLocalHour(tz, hour, from = new Date()) {
  const p = localParts(tz, from)
  let t = zonedTime(tz, { ...p, hour, minute: 0 })
  if (t <= from) {
    const tomorrow = new Date(Date.UTC(p.year, p.month - 1, p.day + 1))
    t = zonedTime(tz, { year: tomorrow.getUTCFullYear(), month: tomorrow.getUTCMonth() + 1, day: tomorrow.getUTCDate(), hour, minute: 0 })
  }
  return t
}

// hour:00 local on the calendar day after `from`'s local day.
export function localHourTomorrow(tz, hour, from = new Date()) {
  const p = localParts(tz, from)
  const t = new Date(Date.UTC(p.year, p.month - 1, p.day + 1))
  return zonedTime(tz, { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate(), hour, minute: 0 })
}

// What every LLM call gets about "now": the wall clock, the zone, and the offset to write times back with.
export function llmClock(tz, d = new Date()) {
  tz = safeTz(tz)
  return { now: fmtLocal(d, tz), timezone: tz, utcOffset: offsetStr(tz, d) }
}

// The sentence every prompt that asks for times back should carry.
export const TIME_OUTPUT_RULE = 'Times you are given are local wall-clock times. Write any time you output as ISO 8601 with the local UTC offset from "clock" (e.g. 2026-11-22T10:00:00-08:00), never in UTC.'

// Deep copy of value with every ISO timestamp string replaced by its local form. Use on anything sent to an LLM.
export function localizeDates(value, tz) {
  if (typeof value === 'string') return ISO_RE.test(value) ? fmtLocal(value, tz) : value
  if (Array.isArray(value)) return value.map(v => localizeDates(v, tz))
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = localizeDates(v, tz)
    return out
  }
  if (value instanceof Date) return fmtLocal(value, tz)
  return value
}

// An LLM's time back to UTC ISO, or null when it is not a time.
export function toUtcIso(s) {
  if (!s || typeof s !== 'string') return null
  const d = new Date(s)
  return isNaN(d) ? null : d.toISOString()
}

// For core/llm.js: true if a prompt still carries a UTC timestamp.
export const hasUtcTimestamp = text => /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z\b/.test(text)

// An LLM-written window ({ start?, end?, label? }) with its times as UTC ISO; other keys untouched.
export function utcWindow(w) {
  if (!w || typeof w !== 'object') return w
  const out = { ...w }
  for (const k of ['start', 'end']) if (k in w) out[k] = w[k] == null ? null : (toUtcIso(w[k]) || w[k])
  return out
}
