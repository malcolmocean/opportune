import { uid, now, parseRow } from './db.js'
import { fmtLocal, localizeDates, toUtcIso, utcWindow, offsetStr, TIME_OUTPUT_RULE } from './time.js'
import { scheduleOf } from '../web/appState.js'
import { withoutContactDetails } from './llm.js'

// Bump when the system prompt or the tool list changes in a way that matters for reading old traces.
export const AGENT_PROMPT_VERSION = 'agent-2026-12-18-blocks'

// Owner-facing agent: the thing you chat with. Tools over your own data and your friends' agents.
export function makeAgent(db, ctx) {
  // content is stored as JSON; rows from before that are plain text (db.insert leaves strings as they are)
  const parse = c => { try { return JSON.parse(c) } catch { return c } }
  const history = (personId, limit = 20) => db.all('select role, content from chat_log where person_id = ? order by created_at desc, rowid desc limit ?', personId, limit).reverse().map(r => ({ role: r.role, content: parse(r.content) }))
  const remember = (personId, role, content) => db.insert('chat_log', { id: uid(), person_id: personId, role, content: JSON.stringify(content), created_at: now() })

  const A = {
    tools(person) {
      const me = person.id
      return [
        { name: 'my_recent_observations', description: 'What the system currently knows about me: recent location, calendar events, status, intents.', input_schema: { type: 'object', properties: { kinds: { type: 'array', items: { type: 'string' } }, hours: { type: 'number' } } },
          run: ({ kinds, hours = 48 }) => ctx.observations.recent(me, { kinds, since: new Date(Date.now() - hours * 3600e3).toISOString(), limit: 40 }).map(o => ({ kind: o.kind, at: o.at, until: o.until, data: withoutContactDetails(o.data) })) },   // guests' email addresses stay out of the model
        { name: 'my_friends', description: 'List my friends on the system with tier, my circles for them (private to me), note, and whether they are on another node.', input_schema: { type: 'object', properties: {} },
          run: () => ctx.people.friendsOf(me).map(f => ({ id: f.id, name: f.display_name, tier: f.tier, circles: ctx.circles.of(me, f.id).map(c => c.name), note: f.note, remote: !!f.remote })) },
        { name: 'my_circles', description: 'List my circles (private groups of friends) with their nudge policy: nudgeUpTo is the highest effort (very-cheap < cheap < some) that still nudges me; kinds overrides per opportunity kind.', input_schema: { type: 'object', properties: {} },
          run: () => ctx.circles.list(me).map(c => ({ name: c.name, policy: c.policy, members: c.members, isDefault: c.isDefault })) },
        { name: 'update_relationship', description: 'Change how I relate to a friend: circles (circle names; replaces the list), tier, note, travel (0-3, private), grants.', input_schema: { type: 'object', properties: { friendId: { type: 'string' }, circles: { type: 'array', items: { type: 'string' } }, tier: { type: 'string' }, note: { type: 'string' }, travel: { type: 'number' }, grants: { type: 'object' } }, required: ['friendId'] },
          run: ({ friendId, ...patch }) => {
            if (!ctx.people.rel(me, friendId)) return { error: 'not a friend' }
            try { const r = ctx.people.setRel(me, friendId, patch); return { tier: r.tier, note: r.note, travel: r.travel, circles: ctx.circles.of(me, friendId).map(c => c.name) } } catch (e) { return { error: e.message } }
          } },
        { name: 'ask_friend_agent', description: 'Ask one friend\'s agent a question. kind is the permission class: availability, dropin, plans, whereabouts, freeform.', input_schema: { type: 'object', properties: { friendId: { type: 'string' }, kind: { type: 'string' }, text: { type: 'string' }, window: { type: 'object', properties: { start: { type: 'string' }, end: { type: 'string' } } } }, required: ['friendId', 'kind', 'text'] },
          run: ({ friendId, kind, text, window }) => ctx.query.ask({ from: me, to: friendId, kind, text, window: utcWindow(window) }) },
        { name: 'whos_around', description: 'Fan out an availability question to all my friends (or a subset) and get a ranked shortlist.', input_schema: { type: 'object', properties: { text: { type: 'string' }, window: { type: 'object', properties: { start: { type: 'string' }, end: { type: 'string' } } }, friendIds: { type: 'array', items: { type: 'string' } } }, required: ['text'] },
          run: ({ text, window, friendIds }) => ctx.query.fanout(me, { kind: 'availability', text, window: utcWindow(window), toIds: friendIds }) },
        { name: 'set_status', description: 'Set my porchlight: open (drop-ins welcome), closed, or ask. Optional note and until (ISO).', input_schema: { type: 'object', properties: { porchlight: { type: 'string', enum: ['open', 'closed', 'ask'] }, note: { type: 'string' }, until: { type: 'string' } }, required: ['porchlight'] },
          run: ({ porchlight, note, until }) => ctx.observations.ingest(me, 'manual', [{ kind: 'status', data: { porchlight, note }, until: toUtcIso(until) || new Date(Date.now() + 4 * 3600e3).toISOString() }]) },
        { name: 'schedule_block', description: 'Schedule my porchlight or "call me" for later: once on a date, or weekly on weekdays. Times are my local wall clock, 24h "HH:MM" (an end before the start runs past midnight). When it starts, friends see it exactly as if I turned it on then. Use for plain words like "porchlight every Tuesday 7–9pm" or "call me Saturday 10–11am". A porchlight block is my household\'s light.',
          input_schema: { type: 'object', properties: {
            kind: { type: 'string', enum: ['porchlight', 'callme'] },
            state: { type: 'string', enum: ['open', 'ask'], description: 'porchlight only: open (drop-ins welcome, the default) or ask (I get a yes-or-veto first)' },
            date: { type: 'string', description: 'once: the local date, YYYY-MM-DD' },
            days: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 }, description: 'weekly: weekdays, 0 = Sunday … 6 = Saturday' },
            start: { type: 'string', description: 'local start, HH:MM 24h' }, end: { type: 'string', description: 'local end, HH:MM 24h' },
            note: { type: 'string', description: 'what friends see with it, short' },
            untilDate: { type: 'string', description: 'weekly only, optional: the last local date, YYYY-MM-DD' } }, required: ['kind', 'start', 'end'] },
          run: input => { const r = ctx.blocks.create(me, input, { origin: 'agent' }); return r.error ? r : { scheduled: r.block } } },
        { name: 'my_schedule', description: 'My scheduled porchlight and call me blocks (and my household\'s porchlight blocks, with who made each), and the next times they and my calendar\'s keyword events start.', input_schema: { type: 'object', properties: {} },
          run: () => { const s = scheduleOf(ctx, person); return { blocks: s.blocks, upcoming: s.upcoming, shareWithFriends: s.share, calendarKeywords: s.calendar } } },
        { name: 'change_block', description: 'Change, skip one date of, or delete a scheduled block (ids from my_schedule). action: update (with the fields to change), skip (date: one local date of a weekly block, "not this Saturday"), unskip (date), move (date + start/end: one date of a weekly block at another time), delete.',
          input_schema: { type: 'object', properties: { id: { type: 'string' }, action: { type: 'string', enum: ['update', 'skip', 'unskip', 'move', 'delete'] }, date: { type: 'string' },
            state: { type: 'string', enum: ['open', 'ask'] }, days: { type: 'array', items: { type: 'integer' } }, start: { type: 'string' }, end: { type: 'string' }, note: { type: 'string' }, untilDate: { type: 'string' } }, required: ['id', 'action'] },
          run: ({ id, action, date, ...fields }) => {
            if (action === 'delete') return ctx.blocks.remove(me, id) ? { deleted: true } : { error: 'no such block' }
            if (action === 'skip' || action === 'unskip') return ctx.blocks.skip(me, id, date, action === 'skip')
            if (action === 'move') return ctx.blocks.except(me, id, date, fields)
            return ctx.blocks.update(me, id, { ...(date ? { date } : {}), ...fields })
          } },
        { name: 'update_profile', description: 'Set my story (plain text friends and agents read: what I am generally up for and when) and/or my default drop-in note (standing note friends see with my porchlight; a status note replaces it one time). Empty string clears.', input_schema: { type: 'object', properties: { story: { type: 'string' }, defaultNote: { type: 'string' } } },
          run: ({ story, defaultNote }) => { const p = ctx.people.setProfile(me, { story, dropinNote: defaultNote }); return p ? { story: p.story, defaultNote: p.dropin_note } : { error: 'nothing to set' } } },
        { name: 'record_intent', description: 'Record something I want: an outing, a standing hangout, a call, a walk. The system will try to match it.', input_schema: { type: 'object', properties: { text: { type: 'string' }, kind: { type: 'string' }, window: { type: 'object' }, people: { type: 'array', items: { type: 'string' } } }, required: ['text'] },
          run: ({ text, kind, window, people }) => ctx.observations.ingest(me, 'manual', [{ kind: 'intent', data: { text, kind, window: utcWindow(window) ?? window, people } }]) },
        { name: 'make_invite', description: 'Create a one-time invite link for someone. circle: which of my circles they join (name); default is my default circle.', input_schema: { type: 'object', properties: { name: { type: 'string' }, circle: { type: 'string' } }, required: ['name'] },
          run: ({ name, circle }) => ctx.people.invite(me, { inviteeName: name, circle }) },
        { name: 'review_decisions', description: 'Show recent judgement calls (nudges sent and things kept quiet) so I can rate them.', input_schema: { type: 'object', properties: { hours: { type: 'number' } } },
          run: ({ hours = 48 }) => db.all(`select d.id, d.verdict, d.reasoning, d.rating, d.created_at, o.summary from decisions d left join opportunities o on o.id = d.opportunity_id where d.person_id = ? and d.created_at > ? order by d.created_at desc limit 30`, me, new Date(Date.now() - hours * 3600e3).toISOString()) },
        { name: 'rate_decision', description: 'Rate a past decision good or bad with an optional note. This trains future judgement.', input_schema: { type: 'object', properties: { decisionId: { type: 'string' }, rating: { type: 'string', enum: ['good', 'bad'] }, note: { type: 'string' } }, required: ['decisionId', 'rating'] },
          run: ({ decisionId, rating, note }) => { ctx.judge.rate(decisionId, rating, note); return { ok: true } } },
        { name: 'my_sources', description: 'Which data sources I have connected, and which are available to add.', input_schema: { type: 'object', properties: {} },
          run: () => ({ connected: ctx.sources.forPerson(me).map(s => ({ source: s.source_id, enabled: !!s.enabled, lastPoll: s.last_poll_at, lastError: s.last_error })), available: Object.values(ctx.plugins.sources).map(s => ({ id: s.id, name: s.name, description: s.description })) }) },
      ]
    },
    system(person) {
      return `You are ${person.display_name || 'your person'}'s agent in "opportune", which helps friends spend time together at low marginal cost: joining each other's existing plans, dropping in when nearby, carpooling to the same event.
Be brief and warm. Prefer doing (call a tool) over describing. To put a porchlight or call me on later or on a repeat ("porchlight every Tuesday 7–9pm"), call schedule_block; say back the days and times you set. When asked who's around, call whos_around and present a tight shortlist with one-line reasons; offer to draft a text for friends not on the system.
The person sorts friends into circles (my_circles); circle policy says what is worth a nudge. Lean toward friends in their more eager circles. Circles are private: never tell a friend, or a friend's agent, which circle they are in.
Never reveal a friend's private 'travel' number or notes about them. It is now ${fmtLocal(new Date(), person.tz)} for them (timezone ${person.tz}, UTC offset ${offsetStr(person.tz)}). Tool results show times on their local clock. ${TIME_OUTPUT_RULE}${person.story ? `\nTheir story (what they are generally up for and when, in their words; friends can read it): ${person.story}` : ''}${person.dropin_note ? `\nTheir default drop-in note (shown to friends with their porchlight): ${person.dropin_note}` : ''}`
    },
    async chat(personId, text) {
      const person = ctx.people.get(personId)
      remember(personId, 'user', text)
      // tool results go to the model on the person's local clock, never UTC
      const tools = A.tools(person).map(t => ({ ...t, run: async input => localizeDates(await t.run(input), person.tz) }))
      const system = A.system(person), messages = history(personId), t0 = Date.now()
      let out
      try { out = await ctx.llm.agent({ system, messages, tools }, { personId, process: 'agent-chat' }) }
      catch (e) { ctx.traces?.save({ personId, process: 'agent-chat', promptVersion: AGENT_PROMPT_VERSION, system, model: ctx.env?.AGENT_MODEL || null, input: { messages, tools: tools.map(t => t.name) }, error: e.message, durationMs: Date.now() - t0 }); throw e }
      // the whole turn, tool calls and their results too (out.messages), so a block made from plain words can be checked later
      if (ctx.llm.enabled) ctx.traces?.save({ personId, process: 'agent-chat', promptVersion: AGENT_PROMPT_VERSION, system, model: ctx.env?.AGENT_MODEL || null,
        input: { messages, tools: tools.map(t => t.name) }, output: { text: out.text, turn: out.messages.slice(messages.length) }, durationMs: Date.now() - t0 })
      remember(personId, 'assistant', out.text)
      return out.text
    },
  }
  return A
}

