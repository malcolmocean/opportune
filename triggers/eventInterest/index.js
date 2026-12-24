// "A friend could come to this." P has an upcoming event that P said yes to (or hosts); a friend F is linked, is not
// on it, and P's circle policy for 'eventInterest' with F is not 'never'. One opportunity for each event: the friend P
// is most eager about (then the best match) is the participant, and the other linked friends ride along as names
// (evidence.alsoLinked), so one event makes one nudge at most.
//
// What gets through, all deterministic (no LLM here; the Judge reasons on `summary` + `evidence`):
// - P's own answer is going, maybe or hosting (core/events.js myStatus). "Invited, not answered" is not going: Partiful's
//   calendar feed lists those too, with the place hidden.
// - P is not away then, as far as the flights on P's calendar say (core/away.js), unless the event is online or there.
// - A get-together (party site, or a title that names one) needs no match. Any other event needs F's event titles or a
//   stated intent to share a word with its title. Titles only: descriptions are full of invite boilerplate, and a match
//   on "open, help, location" says nothing.
// - Any other event that has a guest list is a meeting somebody set up for those people (a coaching call, a 1:1): never
//   a candidate. Nor is a whole-day marker ("Office"). What is left is a thing on my own calendar with no guests: a
//   concert, a class, a climb.
// - F is not on it already: not on the guest list (in any state, so also "asked by the host"), not on F's own calendar.
// - F is not away then by F's own flights (the same rule as for P). F is skipped in silence.
// The evidence says what is not known (may guests bring others?), so that the Judge does not make it up.
import { normName } from '../../core/people.js'
import { awayAt, reachableWhileAway } from '../../core/away.js'
import { myStatus, isHoliday, isSocial, guestsMayInvite } from '../../core/events.js'

const DAYS_AHEAD = 14
const HISTORY_DAYS = 180
const MIN_MINUTES = 45
const MAX_PER_PERSON = 2
const MAX_ALSO = 4
const NOISE = /standup|1:1|sync|meeting|dentist|call with/i
const GOING = new Set(['going', 'maybe', 'hosting'])
// generic words + calendar/address boilerplate that would otherwise match everything
const STOP = new Set(`the and for with from that this you your our are was were will have has had not but all any can into out about after before over under than then them they their its who what when where how via per each also just some more most very new old
http https www com org net event events ticket tickets rsvp doors show live night evening day time free join hosted presents featuring feat party meet meetup online zoom google calendar invite invitation reminder
partiful luma weekly monthly annual edition session sessions call chat checkin catchup intro office work home hours ooo busy focus hold block
street blvd boulevard ave avenue road suite floor usa united states`.split(/\s+/))

export default {
  id: 'eventInterest',
  name: 'A friend might like this event',
  intervalMin: 360,
  runCron(ctx) {
    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    const horizon = new Date(nowMs + DAYS_AHEAD * 864e5).toISOString()
    const since = new Date(nowMs - HISTORY_DAYS * 864e5).toISOString()
    const out = []
    for (const p of ctx.people.all()) {
      const seen = new Set()   // one event can come in from two calendars
      const events = ctx.observations.eventsIn(p.id, nowIso, horizon)
        .filter(e => e.at >= nowIso && interesting(e) && GOING.has(myStatus(e)))
        .filter(e => { const k = `${slug(e.data.title)}@${e.at}`; if (seen.has(k)) return false; seen.add(k); return true })
      if (!events.length) continue
      const friends = ctx.circles.friendsFor(p.id, 'eventInterest', ctx.people.friendsOf(p.id))
      if (!friends.length) continue
      const profiles = new Map(friends.map(f => [f.id, profile(ctx, f, since)]))
      const eagerness = new Map(friends.map(f => [f.id, ctx.circles.resolve(p.id, f.id, { kind: 'eventInterest' }).verdict === 'nudge' ? 0 : 1]))
      const perEvent = []
      for (const e of events) {
        const away = awayAt(ctx, p, e.at)
        if (away && !reachableWhileAway(e, away)) continue
        const social = isSocial(e)
        if (!social && ((e.data.attendees || []).length || e.data.allDay || isAllDay(e, p.tz))) continue   // a meeting with its own guest list, or a whole-day marker ("Office")
        const eTokens = tokens(cleanTitle(e.data.title))
        const onIt = whoIsOnIt(ctx, p, e)
        const cands = []
        for (const f of friends) {
          if (onIt(f)) continue   // coAttendance's job, or the host asked them already
          const s = score(eTokens, profiles.get(f.id))
          if (s.score < 1 && (!social || isShadow(f))) continue   // no match: only a get-together, and only someone who is on opportune
          const fAway = awayAt(ctx, f, e.at)   // the friend's own flights: silence tells P nothing about where F is
          if (fAway && !reachableWhileAway(e, fAway)) continue
          cands.push({ f, ...s })
        }
        if (!cands.length) continue
        cands.sort((a, b) => eagerness.get(a.f.id) - eagerness.get(b.f.id) || b.score - a.score)   // friends P would be nudged about first
        perEvent.push({ e, social, best: cands[0], also: cands.slice(1) })
      }
      // an event with a real match first, then the soonest
      perEvent.sort((a, b) => (b.best.score > 0) - (a.best.score > 0) || a.e.at.localeCompare(b.e.at))
      for (const c of perEvent.slice(0, MAX_PER_PERSON)) out.push(opp(ctx, p, c))
    }
    return out
  },
}

const interesting = e => {
  const d = e.data || {}
  if (!d.title || NOISE.test(d.title)) return false
  if (String(d.status || '').toUpperCase() === 'CANCELLED' || isHoliday(e)) return false
  if (e.until && (new Date(e.until) - new Date(e.at)) < MIN_MINUTES * 60e3) return false
  return true
}

// Is F on P's event already? On the guest list in any state (the host asked them: no news), by F's own calendar, or
// by what P's own sources saw of F (a Partiful guest list: rows under F that only P may read).
function whoIsOnIt(ctx, p, e) {
  const d = e.data
  const names = new Set((d.attendees || []).map(a => normName(a?.name)).filter(Boolean))
  const own = new Set(ctx.observations.eventsMatching({ title: d.title, start: e.at, url: d.url }).map(m => m.person_id))
  // one query for each event, not one for each friend: a people list can be thousands long
  const seenByMe = new Set(ctx.db.all(`select person_id from observations where owner_id = ? and kind = 'event' and (json_extract(data,'$.url') = ? or (json_extract(data,'$.title') = ? and at = ?))`,
    p.id, d.url || '', d.title || '', e.at).map(r => r.person_id))
  return f => names.has(normName(f.display_name)) || own.has(f.id) || seenByMe.has(f.id)
}

// F's recent+future event titles (noise removed) and intents, tokenized once per run.
// Tokens that appear in >40% of F's events (when F has 5+) are treated as F-specific
// stopwords: "san francisco", "zoom", a weekly class name. Keeps the score about taste, not geography.
function profile(ctx, f, since) {
  const events = ctx.observations.recent(f.id, { kinds: ['event'], since, limit: 400 })
    .filter(interesting)
    .map(o => ({ title: o.data.title, at: o.at, tokens: tokens(cleanTitle(o.data.title)) }))
    .filter(x => x.tokens.size)
  const df = new Map()
  for (const ev of events) for (const t of ev.tokens) df.set(t, (df.get(t) || 0) + 1)
  const common = new Set(events.length >= 5 ? [...df].filter(([, n]) => n / events.length > 0.4).map(([t]) => t) : [])
  const intents = ctx.observations.recent(f.id, { kinds: ['intent'], since, limit: 50 })
    .map(o => ({ text: o.data?.text || '', tokens: tokens(o.data?.text || '') }))
    .filter(x => x.tokens.size)
  return { events, intents, common }
}

function score(eTokens, pr) {
  const overlap = new Set()
  const matched = []
  for (const ev of pr.events) {
    const shared = [...eTokens].filter(t => ev.tokens.has(t) && !pr.common.has(t))
    if (!shared.length) continue
    for (const t of shared) overlap.add(t)
    matched.push({ title: ev.title, at: ev.at, n: shared.length })
  }
  let score = overlap.size
  let intent = null
  for (const it of pr.intents) {
    const shared = [...eTokens].filter(t => it.tokens.has(t))
    if (shared.length) { intent = { text: it.text, tokens: shared }; score += 1; break }
  }
  matched.sort((a, b) => b.n - a.n || b.at.localeCompare(a.at))
  return { score, overlap: [...overlap], matched, intent }
}

function opp(ctx, p, { e, social, best, also }) {
  const { f, score, overlap, matched, intent } = best
  const d = e.data
  const allDay = isAllDay(e, p.tz)
  const whenStr = when(e.at, p.tz, allDay)
  const status = myStatus(e)
  const may = guestsMayInvite(e)
  // F's event titles are F's plans: P reads them only with F's seePlans grant; without it, the count
  const mayNameTitles = !!ctx.people.rel(f.id, p.id)?.effectiveGrants?.seePlans
  const parts = []
  if (matched.length) parts.push(`${f.display_name}'s calendar has had ${matched.length} event${matched.length === 1 ? '' : 's'} with a similar title (${overlap.slice(0, 4).join(', ')})${mayNameTitles ? ` incl. "${matched[0].title}"` : ''}`)
  if (intent) parts.push(`${matched.length ? 'and they' : `${f.display_name}`} said "${intent.text}"`)
  if (!parts.length) parts.push(`${f.display_name} is linked and not on it`)
  const linked = also.filter(c => !isShadow(c.f))   // "linked" is someone on opportune; a shadow is a contact
  const alsoNames = linked.slice(0, MAX_ALSO).map(c => c.f.display_name)
  const mayStr = may.basis === 'host' ? 'you host it' : may.basis === 'says so' ? `the description says "${may.quote}"` : 'not known'
  return {
    kind: 'eventInterest',
    participants: [p.id, f.id],
    primary: p.id,
    summary: `${p.display_name} is ${status === 'hosting' ? 'hosting' : status === 'maybe' ? 'a maybe for' : 'going to'} "${d.title}" ${whenStr}${d.location ? ` (${d.location})` : ''}; ${parts.join(' ')}${alsoNames.length ? ` (also linked and not on it: ${alsoNames.join(', ')})` : ''}.${may.basis === 'not known' ? ' Not known if guests may bring others.' : ''} Worth inviting ${f.display_name}?`,
    evidence: {
      event: { title: d.title, at: e.at, until: e.until, location: d.location || null, url: d.url || null, description: plain(d.description).slice(0, 500) || null, allDay },
      myStatus: status,
      host: d.host || null,
      guestsMayInvite: mayStr,
      social,
      alsoLinked: alsoNames,
      linkedNotOnIt: (isShadow(f) ? 0 : 1) + linked.length,
      overlappingTokens: overlap,
      fPastEventTitles: mayNameTitles ? matched.slice(0, 5).map(m => m.title) : [],
      fMatchedEventCount: matched.length,
      fIntent: intent?.text || null,
      score,
    },
    dedupeKey: `evint:${p.id}:${eventKey(e)}`,
    expiresAt: e.at,
  }
}

// a calendar's own link differs from one calendar to the next for the same event, so it cannot be the key
const eventKey = e => (e.data.url && !/google\.com\/calendar|g\.co\/calendar/i.test(e.data.url) ? e.data.url : `${slug(e.data.title)}@${e.at.slice(0, 10)}`)
const isShadow = p => p?.onboarding?.step === 'shadow'
const cleanTitle = t => String(t || '').replace(/\s*\|\s*(?:partiful|luma)\s*$/i, '')
// description text without markup and links (an invite's HTML and URLs are not words about the event)
const plain = s => String(s || '').replace(/<[^>]+>/g, ' ').replace(/https?:\/\/\S+/g, ' ').replace(/[─—_*=-]{3,}/g, ' ').replace(/\s+/g, ' ').trim()
const slug = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 60)
const tokens = s => new Set(String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').split(/[^\p{L}\p{N}]+/u).filter(t => t.length >= 3 && !/^\d+$/.test(t) && !STOP.has(t)))
const when = (iso, tz, allDay) => new Date(iso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', ...(allDay ? {} : { hour: 'numeric' }), timeZone: tz })
const isAllDay = (e, tz) => {
  if (!e.until) return false
  const ms = new Date(e.until) - new Date(e.at)
  if (ms < 23 * 3600e3) return false
  const hm = new Date(e.at).toLocaleString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: tz })
  return hm === '00:00' || hm === '24:00'
}
