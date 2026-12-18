// "What I think is going on for you": a short AI gestalt of the person's day, in place of four sensor read-outs.
// Built from the belief facts (core/belief.js), their calendar for the next day, their porchlight and call me, their story,
// what they told it was wrong lately, and the top of their home feed.
//
// Cached per person (kv summary:<personId>): /api/app/state never waits for the LLM. It returns the cached text and,
// when the inputs changed (and the cache is at least MIN_REFRESH_MS old) or the cache is older than MAX_AGE_MS, starts
// one refresh in the background; the next open shows it. The inputs' hash leaves the clock out but keeps the part of the
// day, so an unchanged day costs at most a few calls. With no LLM on the node, a plain sentence from the facts.
//
// Every call is a full trace (core/traces.js, process 'summary'): prompt version, system sha, model, input, output.
// The "wrong" button rates that trace and files a correction observation (key 'summary'); the next summary reads it.
import { createHash } from 'node:crypto'
import { belief } from './belief.js'
import { llmClock, localizeDates, localParts } from './time.js'
import { log } from './log.js'
const L = log('summary')

export const PROMPT_VERSION = 'home-summary/1'
export const DEFAULT_MODEL = 'claude-sonnet-5-5'
export const MIN_REFRESH_MS = 10 * 60e3
export const MAX_AGE_MS = 6 * 3600e3
const NEXT_MS = 24 * 3600e3

export const SYSTEM = `You write the "What I think is going on for you" line on the home screen of opportune, an app that notices easy chances for friends to see each other.
You get what the app currently believes about one person: where they are (and how sure it is), whether they are moving, their porchlight (open = friends can drop by; ask = friends ask first; closed), whether "call me" is on, their calendar for the next day, the plain-words story they wrote about themselves, what they told the app was wrong recently, and the top of their feed of things going on with friends.
Write 1 to 3 short sentences to the person, in the second person, warm and plain. Give the gestalt (the shape of their day and what it means for seeing people), not a list of sensor values.
Never invent facts. When a basis is weak or missing (an old location fix, no calendar connected), say so lightly or leave it out. A recent correction beats a sensor.
Never mention circles, scores, or how the app works inside. Do not guess anyone's gender: use names, or "they". All times are on the person's own clock ("clock").
Respond with {"text": "...", "confidence": "low" | "medium" | "high"}.`

const pending = new Map()
// for tests: wait for every refresh started so far
export const settle = async () => { while (pending.size) await Promise.allSettled([...pending.values()]) }

const partOfDay = h => (h < 5 ? 'night' : h < 12 ? 'morning' : h < 17 ? 'afternoon' : h < 22 ? 'evening' : 'night')

// What goes into the prompt, and its hash (no clock, but the date and part of the day).
export function inputs(ctx, me, { feedItems = [], facts } = {}) {
  const now = Date.now()
  const lp = localParts(me.tz)
  const events = ctx.observations.eventsIn(me.id, new Date(now).toISOString(), new Date(now + NEXT_MS).toISOString())
    .slice(0, 8).map(e => ({ title: e.data?.title || 'an event', at: e.at, until: e.until || null, location: e.data?.location || null, busy: e.data?.busy !== false }))
  const corrections = ctx.observations.recent(me.id, { kinds: ['correction'], limit: 5, since: new Date(now - 3 * 864e5).toISOString() })
    .map(c => ({ about: c.data?.key, believed: c.data?.believed, actually: c.data?.actually || null, at: c.at }))
  const feed = feedItems.filter(i => i.type === 'friend' || i.type === 'opportunity').slice(0, 4).map(i => (i.type === 'friend'
    ? `${i.friend.name}: ${[i.friend.callme?.on ? 'call me on' : null, i.friend.porchlight?.state === 'open' ? 'porchlight open' : null, i.friend.distanceBand].filter(Boolean).join(', ')}`
    : i.text))
  const data = {
    name: me.display_name,
    story: me.story || null,
    facts: (facts || belief(ctx, me).facts).map(f => ({ about: f.key, value: f.value, basis: f.basis })),
    calendarNext24h: events,
    recentCorrections: corrections,
    feedTop: feed,
  }
  const hash = createHash('sha256').update(JSON.stringify({ data, day: `${lp.year}-${lp.month}-${lp.day}`, part: partOfDay(lp.hour) })).digest('hex').slice(0, 16)
  return { data, hash }
}

// → { text, at, ai, traceId, confidence, stale, refreshing }. Never waits on the LLM.
export function summary(ctx, me, { feedItems = [], facts } = {}) {
  const { data, hash } = inputs(ctx, me, { feedItems, facts })
  const key = `summary:${me.id}`
  const cached = ctx.db.kvGet(key)
  const age = cached ? Date.now() - new Date(cached.at).getTime() : Infinity
  const want = ctx.llm.enabled && (!cached || cached.invalid || age > MAX_AGE_MS || (cached.hash !== hash && age > MIN_REFRESH_MS))
  if (want && !pending.has(me.id)) {
    const p = refresh(ctx, me, data, hash).catch(e => L.warn(`summary for ${me.display_name} failed: ${e.message}`)).finally(() => pending.delete(me.id))
    pending.set(me.id, p)
  }
  if (cached?.text) return { text: cached.text, at: cached.at, ai: true, traceId: cached.traceId, confidence: cached.confidence || null, stale: cached.hash !== hash || !!cached.invalid, refreshing: pending.has(me.id) }
  return { text: plain(data), at: new Date().toISOString(), ai: false, traceId: null, confidence: null, stale: false, refreshing: pending.has(me.id) }
}

// One LLM call, traced. Exported for tests and for an admin "refresh now".
export async function refresh(ctx, me, data, hash) {
  const model = ctx.env?.SUMMARY_LLM_MODEL || DEFAULT_MODEL
  const input = JSON.stringify(localizeDates({ clock: llmClock(me.tz), ...data }, me.tz), null, 1)
  const system = `${SYSTEM}\n\nRespond with a single JSON object and nothing else.`
  const t0 = Date.now()
  let output = null, error = null, parsed = null
  try {
    output = await ctx.llm.complete({ system, messages: [{ role: 'user', content: input }], model, maxTokens: 400 }, { personId: me.id, process: 'summary' })
    try { parsed = JSON.parse(output.match(/\{[\s\S]*\}/)?.[0] || 'null') } catch { parsed = null }
    if (!parsed?.text || typeof parsed.text !== 'string') error = 'no text in the reply'
  } catch (e) { error = e.message || String(e) }
  const trace = ctx.traces.save({ personId: me.id, process: 'summary', promptVersion: PROMPT_VERSION, system, model, input, output, error, durationMs: Date.now() - t0 })
  if (error) { L.warn(`summary for ${me.display_name}: ${error}`); return null }
  const text = parsed.text.trim().slice(0, 600)
  const conf = ['low', 'medium', 'high'].includes(parsed.confidence) ? parsed.confidence : null
  ctx.db.kvSet(`summary:${me.id}`, { text, confidence: conf, traceId: trace.id, hash, at: new Date().toISOString(), model })
  return text
}

// "That's wrong" on the summary: rate its trace, file a correction (the next summary reads it), and make the cache stale.
export async function wrong(ctx, me, { traceId, actually }) {
  const cached = ctx.db.kvGet(`summary:${me.id}`)
  const believed = cached?.traceId === traceId ? cached.text : ctx.traces.get(traceId)?.person_id === me.id ? JSON.parse(ctx.traces.get(traceId).output?.match(/\{[\s\S]*\}/)?.[0] || '{}').text || '' : null
  if (believed == null) return null
  const note = actually ? String(actually).slice(0, 500) : null
  ctx.traces.rate(traceId, me.id, 'wrong', note)
  const [row] = await ctx.observations.ingest(me.id, 'manual', [{ kind: 'correction', data: { key: 'summary', believed: String(believed).slice(0, 200), actually: note, traceId } }])
  if (cached) ctx.db.kvSet(`summary:${me.id}`, { ...cached, invalid: true })
  return row
}

// No LLM on this node: one plain sentence from the facts.
export function plain(data) {
  const f = Object.fromEntries(data.facts.map(x => [x.about, x.value]))
  const where = f.where === 'home' ? 'You look to be home' : f.where === 'out' ? 'You look to be out' : 'Not sure where you are'
  const moving = f.moving && !['unknown', 'still'].includes(f.moving) ? `, ${f.moving}` : ''
  const cal = f.calendar && f.calendar !== 'no calendar connected' ? ` ${f.calendar[0].toUpperCase()}${f.calendar.slice(1)}.` : ''
  const light = f.porchlight === 'open' ? ' Your porchlight is on.' : ''
  return `${where}${moving}.${cal}${light}`
}
