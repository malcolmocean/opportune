// Webhooks: pipe anything into your account. A person makes as many endpoints as they like (manifest `multiple`), one per
// upstream (Zapier, IFTTT, Home Assistant, a script, a Shortcut on the phone), each with a name, tags and its own secret
// URL (/ingest/webhook/<token>). The tags go on everything that endpoint brings in, so different upstreams stay apart.
//
// Body, one of:
// - observations in our shape: one `{ kind, at?, until?, data, dedupeKey?, tags? }`, an array of them, or
//   `{ observations: [...] }`. Kinds: location, event, status, intent, motion, mention (docs/PLUGINS.md). Always about
//   the endpoint's owner. A bad item rejects the whole POST (400) with the reason, so the sender sees it.
// - any other JSON: stored as it came (kind 'raw', the body in `raw`). With the endpoint's "Read it with AI" on, an LLM
//   then turns it into mention/intent observations, after the raw row is stored (core/sources.js meta.after; the sender
//   never waits on it). The full trace
//   (prompt version + hash, model, input, raw output, what was kept) goes on the delivery row (core/sources.js).
//
// Every POST is a delivery: the app shows the last few, with errors and the LLM's output.
import { createHash } from 'node:crypto'
import { llmClock, localizeDates, TIME_OUTPUT_RULE } from '../../core/time.js'
import { validWindow } from '../tweets/infer.js'

export const SOURCE_ID = 'webhook'
export const KINDS = ['location', 'event', 'status', 'intent', 'motion', 'mention']
export const LLM_CHOICES = ['Store it as it is', 'Read it with AI (mentions and plans)']
export const MAX_ITEMS = 500
export const MAX_TAGS = 10
export const LLM_PER_HOUR = 30          // per endpoint: a chatty upstream can't run up the LLM bill
const LLM_INPUT_MAX = 12000             // characters of JSON the model reads
const DEFAULT_MODEL = 'claude-sonnet-5-5'

export const parseTags = v => [...new Set((Array.isArray(v) ? v : String(v || '').split(','))
  .map(t => String(t).trim().toLowerCase().replace(/[^\w:.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30)).filter(Boolean))].slice(0, MAX_TAGS)
export const llmOn = config => config?.llm === LLM_CHOICES[1]

export default {
  id: SOURCE_ID,
  name: 'Webhooks',
  multiple: true,
  description: 'Pipe anything into your account: Zapier, IFTTT, Home Assistant, a Shortcut on your phone, your own scripts. Make one URL for each, with its own name and tags. Send observations in opportune\'s shape, or any JSON (kept as it is, and read by AI if you turn that on).',
  repo: 'https://github.com/malcolmocean/opportune/tree/main/sources/webhook',
  kinds: [...KINDS, 'raw'],
  ingestHelp: 'POST JSON to this URL. The URL is the password: anyone who has it can add to your account. Make a new one if it leaks.',
  setup: [
    { key: 'name', type: 'text', label: 'Name (what sends to it, e.g. "Home Assistant")', parse: v => String(v).trim().slice(0, 60) },
    { key: 'tags', type: 'text', label: 'Tags, comma-separated (added to everything it brings in)', parse: parseTags },
    { key: 'llm', type: 'choice', label: 'JSON that isn\'t in opportune\'s shape', choices: LLM_CHOICES },
  ],

  async ingest(ctx, person, config, body, _req, meta = {}) {
    const { sc, delivery } = meta
    const tags = parseTags(config?.tags)
    const items = ourShape(body)
    if (items) return items.map((o, i) => toObservation(o, i, { tags, sc, name: config?.name }))
    const raw = { kind: 'raw', at: new Date().toISOString(), data: { webhook: config?.name || null, ...(tags.length ? { tags } : {}), keys: topKeys(body) }, raw: body ?? null }
    if (llmOn(config) && sc) meta.after = () => track(readWithAi(ctx, person, config, body, { sc, delivery, tags }))   // core starts it once the raw row is stored
    return [raw]
  },
}

// ---------- our shape ----------

// → the items when the body is in our shape (every item has a known kind), else null (any other JSON)
export function ourShape(body) {
  const list = Array.isArray(body) ? body : Array.isArray(body?.observations) ? body.observations : body && typeof body === 'object' && typeof body.kind === 'string' ? [body] : null
  if (!list || !list.length || !list.every(o => o && typeof o === 'object' && typeof o.kind === 'string')) return null
  if (list.length > MAX_ITEMS) throw bad(`at most ${MAX_ITEMS} observations in one POST`)
  return list
}

const isNum = v => typeof v === 'number' && Number.isFinite(v)
const isStr = v => typeof v === 'string' && v.trim().length > 0
const iso = (v, what) => {
  if (v == null || v === '') return null
  const d = typeof v === 'number' ? new Date(v > 1e12 ? v : v * 1000) : new Date(v)
  if (isNaN(d)) throw bad(`${what}: not a date`)
  return d.toISOString()
}
const CHECK = {
  location: d => (isNum(d.lat) && isNum(d.lng) && Math.abs(d.lat) <= 90 && Math.abs(d.lng) <= 180) || 'location needs data.lat and data.lng (numbers)',
  event: d => isStr(d.title) || 'event needs data.title',
  status: d => ['open', 'closed', 'ask'].includes(d.porchlight) || 'status needs data.porchlight: open, closed or ask',
  intent: d => isStr(d.text) || 'intent needs data.text',
  motion: d => ['still', 'walking', 'driving', 'transit'].includes(d.state) || 'motion needs data.state: still, walking, driving or transit',
  mention: d => isStr(d.text) || 'mention needs data.text',
}

export function toObservation(o, i, { tags = [], sc, name } = {}) {
  const where = `observations[${i}]`
  if (!KINDS.includes(o.kind)) throw bad(`${where}: kind must be one of ${KINDS.join(', ')}`)
  const data = o.data && typeof o.data === 'object' && !Array.isArray(o.data) ? { ...o.data } : null
  if (!data) throw bad(`${where}: data must be an object`)
  const ok = CHECK[o.kind](data)
  if (ok !== true) throw bad(`${where}: ${ok}`)
  if (JSON.stringify(data).length > 8000) throw bad(`${where}: data is over 8 KB`)
  const allTags = parseTags([...tags, ...(Array.isArray(o.tags) ? o.tags : [])])
  if (allTags.length) data.tags = allTags
  if (name) data.webhook = name
  if (o.kind === 'mention' && !data.provider) data.provider = 'webhook'
  const out = { kind: o.kind, at: iso(o.at, `${where}.at`) || new Date().toISOString(), data }
  const until = iso(o.until, `${where}.until`)
  if (until) out.until = until
  if (o.dedupeKey != null) out.dedupeKey = `wh:${sc?.id || ''}:${String(o.dedupeKey).slice(0, 200)}`   // per endpoint: two upstreams never collide
  return out
}

const bad = msg => Object.assign(new Error(msg), { status: 400 })
const topKeys = b => (b && typeof b === 'object' && !Array.isArray(b) ? Object.keys(b).slice(0, 20) : Array.isArray(b) ? ['[array]'] : [typeof b])

// ---------- any JSON → mentions and plans, with an LLM ----------

export const PROMPT_VERSION = 'webhook-extract/1'
export const SYSTEM = `You read one JSON payload that a person's own automation sent to their opportune account. opportune notices easy chances for the person to see their friends, so it wants to know where the person is or will be, and what they plan or want to do.
From the payload, pull out only what says something about the person's whereabouts, plans or wishes. Examples: "arrived at the gym", "flight to Denver on Friday", "booked dinner at 7 at Zuni", "wants to go climbing this weekend", "left home".
Be conservative. Report nothing for logs, metrics, sensor noise, or things about other people. An empty list is a fine answer.
The endpoint's name and tags say what sent it; use them to understand the payload, not as facts.
${TIME_OUTPUT_RULE}
Respond with {"items": [...]}. Each item is one of:
- {"kind": "mention", "text": "one short sentence in the third person", "place": "a place name or null", "window": {"start": ISO, "end": ISO} or null}
- {"kind": "intent", "text": "one short sentence", "intentKind": "host" | "attend" | "call" | "walk" | "travel" | "other", "window": {"start": ISO, "end": ISO} or null, "people": ["names the payload mentions as coming along"]}`
const SYSTEM_SHA = createHash('sha256').update(SYSTEM).digest('hex').slice(0, 16)

const pending = new Set()
const track = p => { pending.add(p); p.finally(() => pending.delete(p)) }
// for tests and graceful shutdown: wait for every LLM step started so far
export const settle = async () => { while (pending.size) await Promise.allSettled([...pending]) }

export async function readWithAi(ctx, person, config, body, { sc, delivery, tags = [] } = {}) {
  const L = ctx.log(SOURCE_ID)
  const model = ctx.env?.WEBHOOK_LLM_MODEL || DEFAULT_MODEL
  const trace = { promptVersion: PROMPT_VERSION, systemSha: SYSTEM_SHA, model, at: new Date().toISOString() }
  const save = () => { if (delivery?.id) ctx.sources.updateDelivery(delivery.id, { trace }) }
  try {
    if (!ctx.llm?.enabled) { trace.skipped = 'no LLM on this node (ANTHROPIC_API_KEY unset)'; return save() }
    const since = new Date(Date.now() - 3600e3).toISOString()
    const used = ctx.db.get(`select count(*) c from source_deliveries where source_config_id = ? and at > ? and trace is not null and json_extract(trace, '$.skipped') is null`, sc.id, since).c
    if (used >= LLM_PER_HOUR) { trace.skipped = `over ${LLM_PER_HOUR} AI reads this hour for this endpoint`; return save() }
    let json = JSON.stringify(body)
    if (json.length > LLM_INPUT_MAX) { json = json.slice(0, LLM_INPUT_MAX); trace.truncated = true }
    const tz = person.tz
    const user = JSON.stringify({ clock: llmClock(tz), endpoint: { name: config?.name || null, tags }, received: localizeDates(new Date().toISOString(), tz), payload: '<<PAYLOAD>>' }, null, 1)
      .replace('"<<PAYLOAD>>"', () => JSON.stringify(localizeDates(safeParse(json), tz)))
    trace.input = user
    const t0 = Date.now()
    const text = await ctx.llm.complete({ system: `${SYSTEM}\n\nRespond with a single JSON object and nothing else.`, messages: [{ role: 'user', content: user }], model, maxTokens: 1500 }, { personId: person.id, process: 'source:webhook' })
    trace.durationMs = Date.now() - t0
    trace.output = text
    const parsed = safeParse(text.match(/\{[\s\S]*\}/)?.[0])
    const obs = (Array.isArray(parsed?.items) ? parsed.items : []).slice(0, 20).map(it => fromItem(it, { tags, name: config?.name })).filter(Boolean)
    trace.kept = obs.length
    const rows = await ctx.observations.ingest(person.id, SOURCE_ID, obs, { sourceConfigId: sc.id })
    if (delivery?.id) ctx.db.run('update source_deliveries set inserted = inserted + ? where id = ?', rows.length, delivery.id)
  } catch (e) {
    trace.error = String(e.message || e).slice(0, 500)
    L.warn(`AI read for ${person.display_name}'s webhook failed: ${trace.error}`)
  }
  save()
}

const safeParse = s => { try { return s == null ? null : JSON.parse(s) } catch { return s } }

function fromItem(it, { tags, name }) {
  if (!it || typeof it !== 'object' || !isStr(it.text)) return null
  const text = it.text.trim().slice(0, 300)
  const window = validWindow(it.window)
  const extra = { ...(tags.length ? { tags } : {}), ...(name ? { webhook: name } : {}), via: 'ai' }
  if (it.kind === 'mention') {
    return { kind: 'mention', at: new Date().toISOString(), until: window?.end, data: { text, inferredPlace: isStr(it.place) ? it.place.trim().slice(0, 80) : null, inferredWindow: window, provider: 'webhook', ...extra } }
  }
  if (it.kind === 'intent') {
    const people = Array.isArray(it.people) ? it.people.filter(isStr).map(s => s.trim().slice(0, 60)).slice(0, 10) : []
    return { kind: 'intent', at: new Date().toISOString(), until: window?.end, data: { text, kind: isStr(it.intentKind) ? it.intentKind : 'other', window, ...(people.length ? { names: people } : {}), ...extra } }
  }
  return null
}
