// Your own chats via opjack (client.opjack.com), a hosted bridge-first chat client: one
// account, one read token, every network it bridges (WhatsApp, Signal, Telegram, ...).
// Owner-only source for DESIGN patterns 20 (message elevation) and 21 (plan inference from chat).
// Replaces sources/matrix for anyone whose chats come through opjack: no /sync, no E2EE
// problem (opjack holds the Matrix session), just GET /v1/activity since a stored timestamp.
//
// Privacy: everything here stays on the owner's node. Observations are 'mention' rows on the
// owner, never revealed by any query plugin; message text is clipped to 500 chars; the only
// thing this source emits beyond observations is an opportunity addressed to the owner alone.
import { llmClock, localizeDates, utcWindow, localParts, nextLocalHour, localHourTomorrow, TIME_OUTPUT_RULE } from '../../core/time.js'

const DEFAULT_URL = 'https://client.opjack.com'
const MAX_TEXT = 500
const SMALL_GROUP_MAX_OTHERS = 4     // people outside your household: two other couples, or a couple and two friends. Network bots and your household don't count
const FIRST_POLL_WINDOW_MS = 60 * 60e3   // no stored cursor yet: only look at the last hour
const PAGE = 200
const MAX_PAGES = 10                 // 2000 messages per poll, then pick up next time
const ELEVATION_TTL_MS = 45 * 60e3
const CONTEXT_WINDOW_MS = 48 * 3600e3   // earlier messages in the same chat the LLM sees, so a bare "lmk" reads as a chase of yesterday's ask
const CONTEXT_MAX = 8
const TOMORROW_ASK_HOUR = 17          // an ask about tomorrow reaches the owner at 5pm local (at once if later); before that it can wait
const TOMORROW_ASK_UNTIL_HOUR = 12    // ...and stays live until noon tomorrow, so quiet hours hold it to the morning instead of dropping it
const DM_TYPES = new Set(['dm', 'single'])
const NEVER_TYPES = new Set(['self', 'bridge-mgmt'])

export default {
  id: 'opjack',
  name: 'Chats (opjack)',
  description: 'Reads your own DMs from your opjack account (WhatsApp, Signal, Telegram… through one hosted bridge client). Finds plans people tell you about and elevates right-now coordination asks. Owner-only: nothing from here is ever shared with friends\' nodes.',
  repo: 'https://github.com/malcolmocean/opportune/tree/main/sources/opjack',
  kinds: ['mention'],
  intervalMin: 3,
  setup: [
    { key: 'url', type: 'url', label: `opjack server URL (default ${DEFAULT_URL}; blank = OPJACK_URL from the node's env, or the default)`, default: DEFAULT_URL, optional: true },
    { key: 'token', type: 'secret', label: 'opjack token. "Connect with opjack" fills this in for you; or mint one at https://client.opjack.com/account with "read" (and "send", to let opportune send for you) and paste it (blank = OPJACK_TOKEN from the node\'s env, which is the node owner\'s own token)', optional: true },
    { key: 'networks', type: 'text', label: 'Networks to watch, comma-separated (whatsapp,signal,telegram…; optional, default all)', optional: true, parse: parseList },
    { key: 'household', type: 'text', label: 'Your household, comma-separated names as they appear in chats (e.g. your partner: "Jess"). People you share a porchlight with are in it already. They count as one party with you, so a group of you, your partner and another couple reads like a DM. People who share your surname are counted in automatically.', optional: true, parse: parseList },
  ],

  // Who a token belongs to and what it may do (GET /v1/info). Used by the one-click hand-off (POST /api/app/opjack in
  // web/routes.js) to check a token before storing it. Throws { code: 'bad_token' } when opjack rejects it.
  async check(ctx, config) {
    const info = await client(config, ctx.env).get('/v1/info')
    return { user: info.user?.name || info.user?.id || null, scopes: Array.isArray(info.scopes) ? info.scopes : [] }
  },

  async poll(ctx, person, config, lastPollIso) {
    const L = ctx.log('opjack')
    const api = client(config, ctx.env)
    const K = { since: `opjack:${person.id}:since` }
    const networks = parseList(config.networks)?.map(s => s.toLowerCase()) || null
    // the setting's names, plus the members of the person's opportune household (core/households.js): one idea of a household
    const household = [...new Set([...(parseList(config.household) || []), ...householdNames(ctx, person)].map(s => s.toLowerCase()))]

    const stored = ctx.db.kvGet(K.since)
    let since = stored || lastPollIso || new Date(Date.now() - FIRST_POLL_WINDOW_MS).toISOString()
    let newest = null
    const msgs = []
    let encrypted = 0
    const chatIds = new Set()
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await api.get('/v1/activity', { since, limit: PAGE })
      for (const group of r.chats || []) {
        const chat = group.chat || {}
        const people = peopleOf(chat, household)
        if (!isDm(chat, networks, people)) continue
        if (chat.isEncrypted) { encrypted += (group.messages || []).length; continue }
        const names = {}
        for (const p of chat.participants?.items || []) if (p?.id) names[p.id] = p.fullName || p.username || null
        for (const m of group.messages || []) {
          const text = textOf(m)
          if (!text) continue
          chatIds.add(chat.id)
          msgs.push({
            id: m.id, chatId: chat.id, chat: chat.title || chat.id, network: chat.network || null,
            sender: m.senderName || names[m.senderID] || m.senderID, senderId: m.senderID,
            isFromMe: !!m.isSender, at: m.timestamp, text, people,
          })
        }
      }
      if (r.newestTimestamp) newest = r.newestTimestamp
      if (!r.hasMore || !r.newestTimestamp || r.newestTimestamp === since) break
      since = r.newestTimestamp
    }

    if (encrypted) L.warn(`${person.display_name}: ${encrypted} message(s) in encrypted DM chats could not be read (opjack does no E2EE; see sources/opjack/README.md).`)

    const extracted = msgs.length && ctx.llm.enabled ? await extract(ctx, person, msgs, earlierMessages(ctx, person, msgs)).catch(e => { L.warn('extraction failed, storing plain mentions:', e.message); return {} }) : {}
    const out = []
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i], x = extracted[i] || {}
      const data = { text: m.text, provider: 'opjack', network: m.network, sender: m.sender, chat: m.chat, chatId: m.chatId, isFromMe: m.isFromMe }
      if (x.inferredWindow) x.inferredWindow = utcWindow(x.inferredWindow)
      if (x.inferredPlace || x.inferredWindow) {
        // Whose plan is it? Top-level inferredPlace/inferredWindow mean "the owner will be there"
        // (that is how triggers like inTown read a mention), so a contact's plan goes under
        // contactPlan instead of being misattributed to the owner.
        const subject = x.subject || (m.isFromMe ? 'owner' : 'contact')
        if (subject === 'owner') { data.inferredPlace = x.inferredPlace || null; data.inferredWindow = x.inferredWindow || null }
        else data.contactPlan = { who: m.isFromMe ? m.chat : m.sender, place: x.inferredPlace || null, window: x.inferredWindow || null }
      }
      if (x.urgent && !m.isFromMe) {
        data.urgent = true
        data.summary = x.summary || null
        await ctx.opportunities.add('opjack', {
          kind: 'messageElevation', participants: [person.id], primary: person.id,
          summary: elevationSummary(m, x),
          evidence: [{ chat: m.chat, sender: m.sender, text: m.text, at: m.at, network: m.network }],
          dedupeKey: `elev:${m.id}`, ...elevationTiming(person.tz, x),
          origin: { sourceId: 'opjack', personId: person.id },   // Disconnect deletes it (core/erase.js derived)
        })
      }
      out.push({ kind: 'mention', at: m.at, until: data.inferredWindow?.end || null, dedupeKey: m.id, data })
    }

    if (newest) ctx.db.kvSet(K.since, newest)
    else if (!stored) ctx.db.kvSet(K.since, since)   // nothing yet: remember where we started looking
    if (out.length) L.info(`${person.display_name}: ${out.length} message(s) from ${chatIds.size} chat(s)`)
    return out
  },
}

// Earlier messages (from the last CONTEXT_WINDOW_MS, as stored by past polls) in the chats where someone else just
// wrote, so the LLM can read a follow-up ("lmk", "?", "still on?") against what it follows up. Keyed by chat title,
// as the LLM sees chats. Rows from before chatId was stored match on the title.
export function earlierMessages(ctx, person, msgs) {
  const out = {}
  const ids = new Set(msgs.map(m => m.id))
  const sinceIso = new Date(Date.now() - CONTEXT_WINDOW_MS).toISOString()
  for (const m of msgs) {
    if (m.isFromMe || out[m.chat]) continue
    const rows = ctx.db.all(`select at, dedupe_key, data from observations where person_id = ? and source_id = 'opjack' and kind = 'mention' and at >= ?
      and (json_extract(data, '$.chatId') = ? or (json_extract(data, '$.chatId') is null and json_extract(data, '$.chat') = ?))
      order by at desc limit ?`, person.id, sinceIso, m.chatId || '', m.chat, CONTEXT_MAX + ids.size)
    const list = rows.filter(r => !ids.has(r.dedupe_key)).slice(0, CONTEXT_MAX).reverse().map(r => {
      const d = JSON.parse(r.data)
      return { sender: d.sender, isFromMe: !!d.isFromMe, at: r.at, text: d.text }
    })
    if (list.length) out[m.chat] = list
  }
  return out
}

// When an elevation reaches the owner. Today's: now, live 45 minutes. An ask about tomorrow: at 5pm local (now if
// it is later), live until noon tomorrow, so the Judge's quiet hours hold it to the morning instead of dropping it.
export function elevationTiming(tz, x = {}, at = new Date()) {
  if (x.day !== 'tomorrow') return { expiresAt: new Date(at.getTime() + ELEVATION_TTL_MS).toISOString() }
  const expiresAt = localHourTomorrow(tz, TOMORROW_ASK_UNTIL_HOUR, at).toISOString()
  const notBefore = localParts(tz, at).hour < TOMORROW_ASK_HOUR ? nextLocalHour(tz, TOMORROW_ASK_HOUR, at).toISOString() : null
  return { expiresAt, ...(notBefore ? { notBefore } : {}) }
}

// One call for the whole batch: whereabouts/plan mentions, and right-now coordination asks.
// earlier: { [chat]: [{ sender, isFromMe, at, text }] }, context only; the LLM returns items for msgs alone.
export async function extract(ctx, person, msgs, earlier = {}) {
  const out = await ctx.llm.json({
    system: `You read a batch of the owner's recent chat messages (opjack: WhatsApp, Signal, Telegram and other bridged networks). The owner is ${person.display_name || 'the owner'}; messages with isFromMe are theirs.
For each message decide:
(a) Does it state where someone will be, or what they plan to do, with a place and/or a time? e.g. "I'll be in Oakland Saturday", "flying to NYC next week", "we're at Dolores now". Extract inferredPlace (short place name) and inferredWindow ({ "start": ISO or null, "end": ISO or null, "label": the phrase as said }), and subject: "owner" if it is the owner who will be there (their own message, or a contact talking about the owner's plan), "contact" if it is the other person's plan. Resolve relative days against clock.now. ${TIME_OUTPUT_RULE}
(b) Is it a real-time coordination ask addressed to the owner that deserves immediate attention? Someone wanting to meet, drop in, call, or do something NOW or later TODAY/TONIGHT: "hey I'm near your place, can I drop in?", "anyone want to grab dinner now?", "you around? 10 min away", "could we do tonight instead of Friday?". A same-day ask is urgent even when the hangout is hours away, because whether it happens depends on a reply today; this holds at any hour, morning included. Updates from the other party about a plan with the owner for TODAY/TONIGHT are urgent too, even when they need no reply: confirming or changing the time or place, saying they are on their way, running late, or arriving. Only messages NOT from the owner or their household can be urgent. An ask about TOMORROW is urgent too, at any hour, because the other person plans around the reply; mark it day "tomorrow" (the system holds it until the evening). Everything else urgent is day "today".
A short follow-up ("lmk", "?", "any update?", "still on?") means what it follows up: read it with the earlier messages in that chat. If it chases an unanswered ask about today or tomorrow, it is urgent under the rules above, and the summary should say what the original ask was.
Ordinary chat, questions that can wait until tomorrow, and plans for later days are not urgent.
Think in households, not individuals. "chats" lists who is in each chat; household: true marks the owner's own household (partner, family), and you may also infer couples and families from names and context. The owner and their household are one party; another couple or family is one party too. So a chat of the owner, their partner and one friend is a DM with that friend, and a chat of two couples is a DM between two households: an ask to the group, or to the owner's household, is an ask to the owner. Only in a group of several separate parties should you ask whether the message is really addressed to the owner.
Output: { "items": [{ "i": <message index>, "inferredPlace": string|null, "inferredWindow": object|null, "subject": "owner"|"contact"|null, "urgent": boolean, "day": "today"|"tomorrow" (only when urgent: which day the ask or plan is about), "urgentKind": "ask"|"update" (only when urgent: "ask" wants an answer or decision, "update" is news about today's plan that needs no reply), "summary": "one line, only when urgent: who wants what by when, or what changed" }] }. Include only messages where you extracted something.
"earlier" holds recent messages from before this batch in the same chats. Use them only as context; never output items for them, and "i" always refers to "messages".`,
    messages: [{ role: 'user', content: JSON.stringify(localizeDates({ clock: llmClock(person.tz), chats: chatsOf(msgs), earlier: Object.keys(earlier).length ? earlier : undefined, messages: msgs.map((m, i) => ({ i, chat: m.chat, network: m.network, sender: m.sender, isFromMe: m.isFromMe, at: m.at, text: m.text })) }, person.tz)) }],
    maxTokens: 2048,
  }, { personId: person.id, process: 'source:opjack' })
  const by = {}
  for (const it of out?.items || []) if (Number.isInteger(it?.i) && msgs[it.i]) by[it.i] = it
  return by
}

// What the Judge reads about an urgent message (messageElevation summary).
export function elevationSummary(m, x = {}) {
  const short = m.text.length > 80 ? m.text.slice(0, 77) + '…' : m.text
  const what = x.urgentKind === 'update'
    ? `this is an update on a plan with you for today; it needs no reply, but you should know it now`
    : x.day === 'tomorrow'
      ? `this is an ask about tomorrow; they are waiting on a reply to plan their day`
      : `this looks like a right-now coordination ask`
  return `${m.sender} messaged (${m.network || 'chat'}, see evidence for when): "${short}" — ${what}.${x.summary ? ` ${x.summary}` : ''}`
}

// Plain text messages only; opjack already followed edits into the original row (same id) and
// marks redactions isDeleted. Images, voice notes, stickers and bridge notices are skipped.
function textOf(m) {
  if (!m || m.isDeleted || (m.type && m.type !== 'text') || typeof m.text !== 'string') return null
  const text = m.text.trim()
  if (!text || text === '(encrypted message)') return null
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT - 1) + '…' : text
}

// DM-ish: opjack's 'single' (or a plain 'dm'), or a small group: at most SMALL_GROUP_MAX_OTHERS
// people besides the owner and the owner's household. The network's bridge bot (isNetworkBot),
// which opjack lists as a participant, does not count; bridge puppets (isBridgePuppet) are real
// people on the other network and do. Never the owner's self chat or a bridge management room.
function isDm(chat, networks, people = peopleOf(chat)) {
  if (!chat?.id || NEVER_TYPES.has(chat.type)) return false
  if (networks && !networks.includes(String(chat.network || '').toLowerCase())) return false
  if (DM_TYPES.has(chat.type)) return true
  return people.others != null && people.others > 0 && people.others <= SMALL_GROUP_MAX_OTHERS
}

// Who is in a chat, by party: the owner (isSelf), the owner's household (named in the household
// setting, or sharing the owner's surname: "Malcolm Ocean" / "jessicaocean"), and everyone else.
// others is a head count from participants.total, so it still works when items is cut short.
// The display names of the person's household members (core/households.js), not the person.
export function householdNames(ctx, person) {
  const h = ctx.households?.of(person.id)
  return h ? h.members.filter(m => m.id !== person.id).map(m => m.name).filter(Boolean) : []
}

export function peopleOf(chat, household = []) {
  const items = (chat?.participants?.items || []).filter(p => p && !isBot(p))
  const bots = (chat?.participants?.items || []).filter(p => p && isBot(p)).length
  const total = chat?.participants?.total ?? ((chat?.participants?.items || []).length || null)
  const self = items.find(p => p.isSelf)
  const surname = lastWord(self?.fullName)
  const label = p => p.fullName || p.username || p.id
  const inHousehold = p => {
    if (p.isSelf) return false
    const names = [p.fullName, p.username].filter(Boolean).map(s => s.toLowerCase())
    if (household.some(h => h.length >= 3 && names.some(n => n.includes(h) || h.includes(n)))) return true
    return !!surname && names.some(n => lastWord(n) === surname || n.replace(/[^a-z]/g, '').endsWith(surname))
  }
  const home = items.filter(inHousehold)
  const list = items.map(p => ({ name: label(p), ...(p.isSelf ? { owner: true } : inHousehold(p) ? { household: true } : {}) }))
  const others = total == null ? null : total - bots - 1 - home.length
  return { list, others }
}

const isBot = p => !!p.isNetworkBot || /\bbridge bot$/i.test(p.fullName || '')
function lastWord(s) {
  const w = String(s || '').trim().toLowerCase().split(/\s+/)
  return w.length > 1 && w.at(-1).length >= 3 ? w.at(-1).replace(/[^a-z]/g, '') : null
}

// For the LLM: who is in each chat in the batch, with the owner and household marked.
function chatsOf(msgs) {
  const out = {}
  for (const m of msgs) if (m.people && !out[m.chat]) out[m.chat] = m.people.list
  return out
}

function parseList(v) {
  if (!v) return null
  const list = (Array.isArray(v) ? v : String(v).split(',')).map(s => String(s).trim()).filter(Boolean)
  return list.length ? list : null
}

function client({ url, token } = {}, env = {}) {
  let base = String(url || env.OPJACK_URL || DEFAULT_URL).trim().replace(/\/+$/, '')
  if (!/^https?:\/\//.test(base)) base = 'https://' + base
  const bearer = String(token || '').trim() || String(env.OPJACK_TOKEN || '').trim()
  if (!bearer) throw Object.assign(new Error('opjack: no token (paste a token from https://client.opjack.com/account, or set OPJACK_TOKEN)'), { code: 'bad_token' })
  return {
    async get(path, params = {}) {
      const u = new URL(base + path)
      for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, String(v))
      const r = await fetch(u, { headers: { authorization: `Bearer ${bearer}` } })
      if (!r.ok) {
        let code = ''
        try { code = (await r.json()).code || '' } catch {}
        const msg = `opjack ${path} → ${r.status}${code ? ' ' + code : ''}`
        if (r.status === 401) throw Object.assign(new Error(`${msg} (token rejected; mint a new token at ${base}/account and re-paste it)`), { code: 'bad_token', status: 401 })
        if (r.status === 403) throw Object.assign(new Error(`${msg} (token lacks the "read" scope)`), { code: 'bad_token', status: 403 })
        throw Object.assign(new Error(msg), { status: r.status })
      }
      return r.json()
    },
  }
}
