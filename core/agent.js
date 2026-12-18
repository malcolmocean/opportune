import { uid, now, parseRow } from './db.js'
import { fmtLocal, localizeDates, toUtcIso, utcWindow, offsetStr, TIME_OUTPUT_RULE } from './time.js'

// Owner-facing agent: the thing you chat with. Tools over your own data and your friends' agents.
export function makeAgent(db, ctx) {
  const history = (personId, limit = 20) => db.all('select role, content from chat_log where person_id = ? order by created_at desc limit ?', personId, limit).reverse().map(r => ({ role: r.role, content: JSON.parse(r.content) }))
  const remember = (personId, role, content) => db.insert('chat_log', { id: uid(), person_id: personId, role, content, created_at: now() })

  const A = {
    tools(person) {
      const me = person.id
      return [
        { name: 'my_recent_observations', description: 'What the system currently knows about me: recent location, calendar events, status, intents.', input_schema: { type: 'object', properties: { kinds: { type: 'array', items: { type: 'string' } }, hours: { type: 'number' } } },
          run: ({ kinds, hours = 48 }) => ctx.observations.recent(me, { kinds, since: new Date(Date.now() - hours * 3600e3).toISOString(), limit: 40 }).map(o => ({ kind: o.kind, at: o.at, until: o.until, data: o.data })) },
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
Be brief and warm. Prefer doing (call a tool) over describing. When asked who's around, call whos_around and present a tight shortlist with one-line reasons; offer to draft a text for friends not on the system.
The person sorts friends into circles (my_circles); circle policy says what is worth a nudge. Lean toward friends in their more eager circles. Circles are private: never tell a friend, or a friend's agent, which circle they are in.
Never reveal a friend's private 'travel' number or notes about them. It is now ${fmtLocal(new Date(), person.tz)} for them (timezone ${person.tz}, UTC offset ${offsetStr(person.tz)}). Tool results show times on their local clock. ${TIME_OUTPUT_RULE}${person.story ? `\nTheir story (what they are generally up for and when, in their words; friends can read it): ${person.story}` : ''}${person.dropin_note ? `\nTheir default drop-in note (shown to friends with their porchlight): ${person.dropin_note}` : ''}`
    },
    async chat(personId, text) {
      const person = ctx.people.get(personId)
      remember(personId, 'user', text)
      // tool results go to the model on the person's local clock, never UTC
      const tools = A.tools(person).map(t => ({ ...t, run: async input => localizeDates(await t.run(input), person.tz) }))
      const { text: reply } = await ctx.llm.agent({ system: A.system(person), messages: history(personId), tools }, { personId, process: 'agent-chat' })
      remember(personId, 'assistant', reply)
      return reply
    },
  }
  return A
}

