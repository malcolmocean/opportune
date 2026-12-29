import { uid, now } from './db.js'
import { isUrgent } from './channels.js'
import { localHour } from './geo.js'
import { llmClock, localizeDates, nextLocalHour } from './time.js'
import { log } from './log.js'
import { withoutContactDetails } from './llm.js'
import { VERDICTS, effortOf } from './circles.js'
import { awayAt } from './away.js'
const L = log('judge')

// One LLM call per opportunity. Deterministic gates first (quiet hours, daily cap, the
// person's circle policy), then the model decides suppress | nudge | ask. Every verdict,
// including suppress, is a Decision row so it can be reviewed and rated.
// Circle policy (core/circles.js) gives 'never' (a gate), 'feed-only' (logged without an LLM
// call: it can show in the home feed, it never nudges) or 'nudge' (the model decides).
// Each model call is kept whole in llm_traces (core/traces.js; decisions.trace_id points at it): what went in, what came
// out. A wrong nudge is then traceable to the prompt or to the data, and a smaller model can be tried on the same input.
// Bump PROMPT_VERSION when the system prompt changes in meaning.
export const PROMPT_VERSION = 'judge-3'
// A decision with this reasoning prefix is one where the Judge did not believe the opportunity itself. Nobody is shown
// it (not the digest, the feed or the review list): the summary is likely false, and can name an event that only the friend has.
export const NOT_SUPPORTED = 'gate: claim not supported: '
// Malcolm's own words, from aichatbutgoodtho prompts/roleFragments.js (mapTerritory). Keep them as they are.
const MAP_TERRITORY = `<MAP_AND_TERRITORY>
  you understand the difference between the MAP and the TERRITORY,
  so if you are provided with context/information that seems to imply something false/absurd:
  - you don't claim that the false/absurd thing is true
  - you instead suggest that you were given misleading or incomplete information
  the context you are given will always in some sense be incomplete, since it's impossible to have full context.
  but it might or might not be complete-enough for your purposes, vs misleading. so reason with that in mind,
  and where there's any tension, present things in terms of "it seems to me" or "it says here", not "it is"
</MAP_AND_TERRITORY>`
export function makeJudge(db, ctx) {
  const J = {
    async consider(opp) {
      const targets = opp.primary_id ? [opp.primary_id] : opp.participants
      for (const personId of targets) {
        const person = ctx.people.get(personId)
        if (!person || person.remote) continue
        const gate = J.gate(person, opp)
        if (gate === 'quiet hours' && targets.length === 1) {
          // Still live when quiet hours end? Hold it to then instead of dropping it (drain keeps it pending).
          const end = ctx.people.policy(person.id).quietHours?.end
          const until = end != null ? nextLocalHour(person.tz, end).toISOString() : null
          if (until && opp.expires_at > until) { L.info(`held for ${personId} until quiet hours end (${until}): ${opp.summary?.slice(0, 80)}`); return { heldUntil: until } }
        }
        if (gate) { J.record(personId, opp, 'suppress', `gate: ${gate}`); continue }
        const policy = J.policy(person, opp)
        if (policy.verdict === 'feed-only') { J.record(personId, opp, 'suppress', `feed-only: ${policy.why}`); continue }
        const verdict = await J.decide(person, opp, { circlePolicy: policy })
        const other = opp.participants.find(p => p !== personId)   // the nudge is "from" the other participant, for federation signing
        if (verdict.verdict === 'ask' && !other) {   // single-participant opportunity (e.g. contact on a guest list): nobody to ask, so just nudge
          verdict.verdict = 'nudge'
          verdict.text = verdict.text || verdict.ask?.text || opp.summary
          verdict.actions = verdict.actions?.length ? verdict.actions : defaultActions(opp)
          verdict.reasoning = `${verdict.reasoning || ''} (nobody to ask; nudged instead)`.trim()
        }
        const d = J.record(personId, opp, verdict.verdict, verdict.reasoning, verdict.traceId)
        if (verdict.verdict === 'nudge') {
          await ctx.nudges.send(personId, { text: verdict.text, actions: verdict.actions || [], decisionId: d.id, expiresAt: opp.expires_at, urgent: isUrgent(opp) }, { from: other })
        } else if (verdict.verdict === 'ask' && verdict.ask) {
          // ask the other participant's agent first, then nudge with the answer
          const ans = await ctx.query.ask({ from: personId, to: other, kind: verdict.ask.kind || 'availability', text: verdict.ask.text, context: opp.summary })
          const follow = await J.decide(person, opp, { circlePolicy: policy, askedKind: verdict.ask.kind, answer: ans })
          const d2 = J.record(personId, opp, follow.verdict, `after asking ${J.nameOf(other)} (${ans.reason === 'not permitted' ? 'may not say' : ans.answer}): ${follow.reasoning}`, follow.traceId)
          if (follow.verdict === 'nudge') await ctx.nudges.send(personId, { text: follow.text, actions: follow.actions || [], decisionId: d2.id, expiresAt: opp.expires_at, urgent: isUrgent(opp) }, { from: other })
        }
      }
    },
    nameOf(id) { return ctx.people.get(id)?.display_name || 'someone' },
    gate(person, opp) {
      const pol = ctx.people.policy(person.id)
      const hour = localHour(person.tz)
      const { start, end } = pol.quietHours || {}
      if (start != null && (start > end ? (hour >= start || hour < end) : (hour >= start && hour < end))) return 'quiet hours'
      // the cap counts Judge nudges only (decision_id set); digests, veto nudges and query replies don't eat into it
      const today = db.get(`select count(*) c from nudges where person_id = ? and decision_id is not null and created_at > ?`, person.id, new Date(Date.now() - 864e5).toISOString()).c
      if (today >= (pol.maxNudgesPerDay ?? 6)) return 'daily nudge cap'
      // relationship: I need an edge to each other participant (connection is mutual, so mine is the one that counts)
      if (opp.kind === 'contactJoined') return null   // the whole point is that there's no relationship yet
      const others = opp.participants.filter(p => p !== person.id)
      for (const other of others) if (!ctx.people.rel(person.id, other)) return `no relationship with ${J.nameOf(other)}`
      const cp = J.policy(person, opp)
      if (cp.verdict === 'never') return `never: ${cp.why}`
      return null
    },
    // My circle policy for this opportunity: the most eager verdict across the other participants.
    // → { verdict, kind, effort, circles: { [name]: [circle names] }, why }. No other participant (a guest-list
    // match, a message): nothing to look up, so the model decides.
    policy(person, opp) {
      const effort = opp.effort || effortOf(opp.kind)
      const others = opp.participants.filter(p => p !== person.id)
      if (!others.length) return { verdict: 'nudge', kind: opp.kind, effort, circles: {}, why: 'no friend involved' }
      const rank = v => VERDICTS.indexOf(v)
      let best = null
      const circles = {}
      for (const o of others) {
        const r = ctx.circles.resolve(person.id, o, { kind: opp.kind, effort })
        circles[J.nameOf(o)] = r.circles
        if (!best || rank(r.verdict) > rank(best.r.verdict)) best = { o, r }
      }
      const { o, r } = best
      const where = r.source === 'person' ? `your setting for ${J.nameOf(o)}` : r.source === 'no circle' ? `${J.nameOf(o)} is in no circle` : `${J.nameOf(o)} is in ${r.circles.join(', ')}`
      // caps: the other side's own policy for this person (a host's circles decide who hears of their light or call me).
      // It only lowers the verdict, and the why never says so: a friend must not learn which of the host's circles they are in.
      const cap = opp.caps?.[person.id]
      if (VERDICTS.includes(cap) && rank(cap) < rank(r.verdict)) return { verdict: cap, kind: opp.kind, effort, circles, why: `${opp.kind} (${effort}); shown in the feed, not nudged` }
      return { verdict: r.verdict, kind: opp.kind, effort, circles, why: `${opp.kind} (${effort}); ${where}` }
    },
    async decide(person, opp, extra = {}) {
      if (!ctx.llm.enabled) {
        // JUDGE_STUB=ask makes the stub ask the other participant's agent first (kind from JUDGE_STUB_KIND, default dropin), for tests
        if (ctx.env.JUDGE_STUB === 'ask' && !extra.answer) return { verdict: 'ask', reasoning: 'stub: ask first', ask: { kind: ctx.env.JUDGE_STUB_KIND || 'dropin', text: opp.summary } }
        if (extra.answer && ['no', 'unlikely'].includes(extra.answer.answer)) return { verdict: 'suppress', reasoning: `stub: other side said ${extra.answer.answer}` }
        return { verdict: 'nudge', reasoning: 'llm disabled, passing through', text: extra.answer ? `${opp.summary} (${extra.answer.reason})` : opp.summary, actions: defaultActions(opp) }
      }
      const others = opp.participants.filter(p => p !== person.id).map(id => {
        const p = ctx.people.get(id), r = ctx.people.rel(person.id, id)
        // myCircles: the person's own private circles for this friend (never the friend's circles for the person)
        const linkedDaysAgo = r?.created_at ? Math.max(0, Math.floor((Date.now() - new Date(r.created_at)) / 864e5)) : null
        return { id, name: p?.display_name, tier: r?.tier, myCircles: ctx.circles.of(person.id, id).map(c => c.name), note: r?.note, story: p?.story || null, linkedDaysAgo }
      })
      const recent = db.all(`select n.text, n.response, n.created_at from nudges n where n.person_id = ? order by created_at desc limit 8`, person.id)
      const ratings = db.all(`select d.verdict, d.reasoning, d.rating, d.rating_note, o.summary from decisions d left join opportunities o on o.id = d.opportunity_id where d.person_id = ? and d.rating is not null order by d.rated_at desc limit 12`, person.id)
      // until: without it the six "recent" rows are the calendar's furthest future (a class in two months)
      const myNow = ctx.observations.recent(person.id, { until: new Date(Date.now() + 864e5).toISOString(), limit: 6 })
      const eventAt = eventTime(opp)
      const othersAwayThen = eventAt ? opp.participants.filter(id => id !== person.id).map(id => ({ name: J.nameOf(id), away: awayAt(ctx, ctx.people.get(id), eventAt) })).filter(x => x.away).map(x => ({ name: x.name, place: x.away.place })) : []
      const away = eventAt ? awayAt(ctx, person, eventAt) : null
      const system = `You are the judgement layer of "opportune", a system that helps friends spend time together at low marginal cost.
You decide, for ONE person, whether a detected opportunity is worth a nudge right now.
${MAP_TERRITORY}
"opportunity.summary" is a claim that simple matching code wrote. It is a map, and the code has been wrong before: it once said two friends were "both going" to a film because both calendars held the same generic link, when only one of them had the film. So check the claim before you judge its value. "records" has the raw calendar entries that the claim rests on, each with whose calendar it is from. For a claim that two people go to one event, there must be an entry from each of them, and the entries must plausibly be one event in the territory: the day and time agree, and the title, place or event page agree. Not enough: the same generic link, the same call room at another time, or the same everyday title ("Weekly review", "Dentist") on two private entries. A match by guest list has one entry, with the friend among its guests. An empty "records" means that you were not shown them.
Look for what does not fit, too: an entry can be stale, a copy of somebody else's plan, or something the person said no to; "personAwayThen" and "othersAwayThen" can put one of them in another city at that time.
Write "claimCheck" first (what the records show, and what does not fit), then "claimHolds": "yes", "unclear" or "no". With "no", the verdict is "suppress". With "unclear", suppress, or if it is still worth it, nudge in terms of "it looks like" and name the doubt. Never pass on the claim as a fact.
The person's time and attention are precious: a bad nudge costs trust, a missed great one costs a hangout. Err toward quiet for low-value or ambiguous, but do not be timid about genuinely good, time-sensitive ones.
Never reveal one participant's private settings (travel willingness, notes) to another, nor an entry in "records" that is not on this person's own calendar, nor where a friend is or will be ("othersAwayThen"). This holds for "reasoning" too: the person can read it. Only "claimCheck" is private. The nudge text goes to the person named below only.
Write nudge text in a plain, brief voice. Dry humour is fine; enthusiasm is not. One or two sentences. Include the concrete fact (who/where/when). Offer the cheapest action as something to consider, never as something they should do.
Say only what the evidence shows. Do not say or hint that a friend would love something, suits it, or is "perfect" or "a natural fit" for it, and do not guess what a friend is like. The one exception is a specific fact in the evidence (the friend's own words, a clearly similar event they went to): then name that fact, and no more. Words that two calendars share are how the opportunity was found; they are not a fact about anyone's taste. Do not quote a friend's calendar entries. Do not sell ("takes ten seconds", "don't miss").
When something that matters is not known (may guests bring others? is the friend free?), say so in a few words or stay quiet. Never fill the gap with a guess.
"trackRecord" counts the nudges of this kind you have sent this person and how they answered. While saidYes is 0 you have earned no confidence with this kind: write a tentative first try that knows it may be off, and say what you see, not what you conclude. For example: "Testing, is this thing on? 🎤 You have 3 friends linked (Ana, Ben, Cy) and a Partiful coming up: Spring potluck on Sat. Consider inviting one of them?" Drop the tentative register only when a specific fact makes the case obvious. Vary the wording; do not reuse the example's opening line when recentNudgesSent already has it.
"personAwayThen" is where the person will be at the time of the event, from the flights on their calendar; "calendarAroundThen" has the long entries on their calendar around that time (a trip name, "OOO"). If they will be away then, an opportunity that needs them at the event is moot: suppress, unless the event is online or clearly where they will be. An event whose place is hidden or missing is taken to be near their home.
For kind eventInterest (ask a friend along to an event): evidence.myStatus is the person's own answer to the event. evidence.guestsMayInvite says if they host it, or what the description says about bringing others. When it is "not known" the person may not be free to invite anyone: for a private gathering at someone's home lean to suppress; otherwise say plainly that it depends on the host. evidence.alsoLinked names the person's other linked friends who are not on the event; name them as options when you have no fact that picks one friend. overlappingTokens and fMatchedEventCount are weak signals.
All times you see are on the person's local clock; "clock" says what time it is now for them.
Verdicts: "suppress" (log only), "nudge" (send text now), "ask" (first ask the other participant's agent a question of kind availability|dropin|plans, then decide). When otherParticipants is empty there is nobody to ask: choose suppress or nudge. An answer whose reason is "not permitted" means the friend's agent may not say: it is neither a yes nor a no.
Each participant's "story" is plain text they wrote about what they are generally up for and when (free weeknights, hates calls, Saturday mornings are family). It is not private; weigh it for both the person and the others.
"circlePolicy" is what the person set for this kind of opportunity with these friends: the effort it asks of them (very-cheap | cheap | some) and their circles. You only see opportunities it allows a nudge for; it allows, it does not require. Circle names are the person's own words for how they group friends ("Seek out", "Happy to see", "neighbours"); read them as a hint of how much they want to see this friend. They are private: never mention a circle name in the nudge text.
Evidence may carry arrivedBy: "car" on a location: that person is in or just out of a car near the place, so say so and expect a shorter, more deliberate visit than a passer-by on foot.
Past ratings from this person on your earlier calls are the strongest signal of what they want. A rating is about the verdict, not the event: "bad" on a suppress means "I should have been nudged"; "bad" on a nudge means "you should have stayed quiet"; "good" means the call was right.`
      const user = {
        person: { id: person.id, name: person.display_name, tz: person.tz, policy: ctx.people.policy(person.id), story: person.story || null },
        opportunity: { kind: opp.kind, summary: opp.summary, evidence: withoutRecordIds(opp.evidence), expiresAt: opp.expires_at, trigger: opp.trigger_id },
        records: recordsOf(ctx, opp),
        otherParticipants: others,
        personsRecentObservations: myNow.map(o => ({ kind: o.kind, at: o.at, data: o.data })),
        recentNudgesSent: recent,
        pastRatings: ratings,
        trackRecord: J.trackRecord(person.id, opp.kind),
        ...(eventAt ? { personAwayThen: away ? { place: away.place, since: away.since, until: away.until, basis: away.basis } : null, othersAwayThen, calendarAroundThen: calendarAround(ctx, person.id, eventAt) } : {}),
        ...extra,
        clock: llmClock(person.tz),
        output: { claimCheck: 'one or two sentences', claimHolds: 'yes|unclear|no', verdict: 'suppress|nudge|ask', reasoning: 'one sentence', text: 'nudge text if nudge', actions: [{ key: 'yes', label: 'On it' }, { key: 'no', label: 'Not now' }], ask: { kind: 'availability', text: 'question for the other agent' } },
      }
      // no email addresses or phone numbers go to the model (guests of calendar events, contacts): core/llm.js
      const input = JSON.stringify(withoutContactDetails(localizeDates(user, person.tz)), null, 1)
      const t0 = Date.now()
      let out = null, error = null
      try { out = await ctx.llm.json({ system, messages: [{ role: 'user', content: input }], maxTokens: 4096 }, { personId: person.id, process: 'judge' }) } catch (e) { error = e }
      let traceId = null
      try {
        traceId = ctx.traces?.save({ personId: person.id, process: 'judge', promptVersion: PROMPT_VERSION, system, model: ctx.llm.models?.judge || null, input, output: out,
          error: error ? (error.message || String(error)) : out?.verdict ? null : 'nothing parseable', durationMs: Date.now() - t0 })?.id || null
      } catch (e) { L.warn('could not save the trace:', e.message) }
      if (error) throw error
      if (!out?.verdict) return { verdict: 'suppress', reasoning: 'model returned nothing parseable', traceId }
      if (out.claimHolds === 'no' || (out.claimHolds === 'unclear' && out.verdict === 'suppress')) {
        L.warn(`${opp.trigger_id} made a claim the records do not support (opportunity ${opp.id}, trace ${traceId}): ${String(out.claimCheck || '').slice(0, 200)}`)
        return { verdict: 'suppress', reasoning: `${NOT_SUPPORTED}${out.claimCheck || out.reasoning || out.claimHolds}`, traceId }
      }
      if (out.verdict === 'nudge' && !out.actions?.length) out.actions = defaultActions(opp)
      return { ...out, traceId }
    },
    // Nudges of this kind that this person got from the Judge, and how they answered. saidYes 0: nothing earned yet.
    trackRecord(personId, kind) {
      const rows = db.all(`select n.response from nudges n join decisions d on d.id = n.decision_id join opportunities o on o.id = d.opportunity_id where n.person_id = ? and o.kind = ?`, personId, kind)
      const count = k => rows.filter(r => r.response === k).length
      return { kind, nudgesOfThisKind: rows.length, saidYes: count('yes'), saidNotNow: count('no'), saidShouldNotHaveNudged: count('bad'), unanswered: rows.filter(r => !r.response).length }
    },
    record(personId, opp, verdict, reasoning, traceId = null) {
      const row = { id: uid(), person_id: personId, opportunity_id: opp.id, verdict, reasoning, created_at: now() }
      if (traceId) row.trace_id = traceId
      db.insert('decisions', row)
      L.info(`${verdict} for ${personId}: ${reasoning?.slice(0, 100)}`)
      return row
    },
    rate(decisionId, rating, note) {
      db.run('update decisions set rating = ?, rating_note = ?, rated_at = ? where id = ?', rating, note || null, now(), decisionId)
    },
    // Decisions this person may review (digest, manage page, admin). Relationship gates are excluded: they
    // would reveal a friend's presence/place to someone that friend never opted in to sharing with.
    reviewable(personId, sinceIso = null, { limit = 50, verdict = null } = {}) {
      // 'gate: never' is the person's own "never for this kind" setting: their choice, and noise in a review list
      const conds = ['d.person_id = ?', `d.reasoning not like 'gate: no relationship%'`, `d.reasoning not like 'gate: neither side%'`, `d.reasoning not like 'gate: never%'`, `d.reasoning not like '${NOT_SUPPORTED}%'`], p = [personId]
      if (sinceIso) { conds.push('d.created_at > ?'); p.push(sinceIso) }
      if (verdict) { conds.push('d.verdict = ?'); p.push(verdict) }
      return db.all(`select d.*, o.summary, o.kind, o.trigger_id, o.expires_at from decisions d left join opportunities o on o.id = d.opportunity_id where ${conds.join(' and ')} order by d.created_at desc limit ?`, ...p, limit)
    },
    // for the daily digest: what we stayed quiet about
    suppressedSince(personId, sinceIso) { return J.reviewable(personId, sinceIso, { verdict: 'suppress', limit: 10 }) },
  }
  return J
}

// When the opportunity is about an event: the event's start. eventInterest keeps one object ({ event }), the others a list.
const eventTime = opp => {
  const ev = Array.isArray(opp.evidence) ? opp.evidence.find(e => e?.kind === 'event') : opp.evidence?.event
  return ev?.at && !isNaN(new Date(ev.at)) ? new Date(ev.at).toISOString() : null
}
// The calendar rows a claim rests on, as they are now, so that the model can check the claim against them. A trigger names
// them by id (`recordIds` on the event in its evidence); their content is read here and not copied into the opportunity,
// whose evidence belongs to all its participants. Never rows that somebody's source saw about another person (owner_id).
const eventItems = ev => (Array.isArray(ev) ? ev.filter(e => e?.kind === 'event') : [ev?.event].filter(Boolean))
function recordsOf(ctx, opp) {
  const ids = [...new Set(eventItems(opp.evidence).flatMap(e => e.recordIds || []))]
  return ids.map(id => ctx.observations.get(id)).filter(r => r && !r.owner_id && opp.participants.includes(r.person_id)).map(r => {
    const d = r.data || {}
    return { onCalendarOf: ctx.people.get(r.person_id)?.display_name, calendar: d.calendar || null, title: d.title, at: r.at, until: r.until, allDay: !!d.allDay, location: d.location || null, url: d.url || null,
      description: String(d.description || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) || null,
      theirAnswer: d.rsvpStatus || null, status: d.status || null, guests: (d.attendees || []).map(a => a?.name).filter(Boolean).slice(0, 20), source: r.source_id }
  })
}
const withoutRecordIds = ev => JSON.parse(JSON.stringify(ev ?? null, (k, v) => (k === 'recordIds' ? undefined : v)))

// The long entries on the person's calendar around a time (whole days, or 8 hours and more, within 2 days of it):
// a trip name or "OOO" shows here. Titles and times only.
const AROUND_MS = 2 * 864e5, LONG_MS = 8 * 3600e3
function calendarAround(ctx, personId, atIso) {
  const t = new Date(atIso).getTime()
  const seen = new Set(), out = []
  for (const e of ctx.observations.eventsIn(personId, new Date(t - AROUND_MS).toISOString(), new Date(t + AROUND_MS).toISOString())) {
    const d = e.data || {}
    if (!d.title || !e.until || (new Date(e.until) - new Date(e.at)) < LONG_MS || /holiday/i.test(d.calendar || '')) continue
    const k = `${d.title}|${e.at}`
    if (seen.has(k)) continue
    seen.add(k)
    out.push({ title: d.title, at: e.at, until: e.until })
    if (out.length >= 8) break
  }
  return out
}

const defaultActions = () => [{ key: 'yes', label: 'On it' }, { key: 'no', label: 'Not now' }, { key: 'bad', label: "Shouldn't have bugged me" }]
