// Re-roll the opjack elevation path on real-shaped messages at spoofed times of day.
// Stage 1: sources/opjack extract() (is it urgent?). Stage 2: the Judge's decide() on the
// messageElevation it would raise (nudge or suppress?). Uses the live LLM (ANTHROPIC_API_KEY
// from .env), an in-memory db, and a fake clock, so nothing touches the real node.
//
//   node scripts/evalElevation.js [rolls=3] [case-id]
//
// Exit code 1 if any roll of a case marked mustNudge fails to end in a nudge.
import fs from 'node:fs'
import { buildContext } from '../core/context.js'
import { extract, elevationSummary, elevationTiming } from '../sources/opjack/index.js'
import { nextLocalHour } from '../core/time.js'

const env = { ...process.env }
for (const l of fs.readFileSync(new URL('../.env', import.meta.url), 'utf8').split('\n')) {
  const m = l.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/)
  if (m && env[m[1]] == null) env[m[1]] = m[2].replace(/^'(.*)'$/s, '$1')
}
for (const k of ['TELEGRAM_BOT_TOKEN', 'OPJACK_TOKEN', 'RESEND_API_KEY', 'FIREBASE_SERVICE_ACCOUNT_JSON']) delete env[k]

// A clock that reads `at` (plus real elapsed time) while the case runs.
const RealDate = Date
let offset = 0
class FakeDate extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(RealDate.now() + offset) }
  static now() { return RealDate.now() + offset }
}
globalThis.Date = FakeDate
const at = iso => { offset = new RealDate(iso).getTime() - RealDate.now() }

const TZ = 'America/Los_Angeles'
// people: what the source passes to the LLM about each chat (sources/opjack peopleOf().list).
const OCEANS = [{ name: 'jessicaocean', household: true }, { name: 'Malcolm Ocean', owner: true }]
const APRIL_OCEANS = [...OCEANS, { name: 'April Lawson' }]
const LEES_OCEANS = [...OCEANS, { name: 'Ann Lee' }, { name: 'Bo Lee' }]
const april = (text, ts) => ({ chat: 'April+Oceans', network: 'signal', sender: 'April Lawson', isFromMe: false, at: ts, text, people: { list: APRIL_OCEANS } })
const lee = (text, ts) => ({ chat: 'Lees + Oceans', network: 'whatsapp', sender: 'Ann Lee', isFromMe: false, at: ts, text, people: { list: LEES_OCEANS } })
const jess = (text, ts) => ({ chat: 'April+Oceans', network: 'signal', sender: 'jessicaocean', isFromMe: false, at: ts, text, people: { list: APRIL_OCEANS } })
// 2026-11-17, the real batch: three messages from April within 20 seconds (21:54Z = 1:54pm PST).
const aprilBatch = [
  april('Hi there! My schedule and physical situation are a bit in flux. Curious if yall are around tonight rather than Thursday? My body is making it easier to leave the house some days than others, so if it’s working well this evening I might stop by then…', '2026-11-17T21:54:49.732Z'),
  april('I love this phrase. New to it', '2026-11-17T21:54:58.698Z'),
  april('And yes. I’m aware that it’s…suboptimal.', '2026-11-17T21:55:08.280Z'),
]
// 2026-11-19, Ellie's Signal group "Ellie Gwen Care Chat" (Jess, Malcolm, Ellie + bridge bot): a visit planned for
// 6pm at home; Malcolm moved it to a playground, and Ellie sent arrival updates (PST = UTC-8).
const ELLIE_OCEANS = [...OCEANS, { name: 'Ellie' }]
const ellie = (text, ts) => ({ chat: 'Ellie Gwen Care Chat', network: 'signal', sender: 'Ellie', isFromMe: false, at: ts, text, people: { list: ELLIE_OCEANS } })
const mal = (text, ts) => ({ chat: 'Ellie Gwen Care Chat', network: 'signal', sender: 'Malcolm Ocean', isFromMe: true, at: ts, text, people: { list: ELLIE_OCEANS } })
// 2026-11-19/20, Azlen's Signal DM: on Thursday 6:18pm he asks when to come by "tomorrow" (Friday); Malcolm doesn't
// see it; Friday 11:00am he sends "Lmk". Both were missed (no nudge Thursday evening, none on the day).
const AZLEN = [{ name: 'Malcolm Ocean', owner: true }, { name: 'Azlen Elza' }]
const azlen = (text, ts) => ({ chat: 'Azlen Elza', network: 'signal', sender: 'Azlen Elza', isFromMe: false, at: ts, text, people: { list: AZLEN } })
const malTo = (chat, people) => (text, ts) => ({ chat, network: 'signal', sender: 'Malcolm Ocean', isFromMe: true, at: ts, text, people: { list: people } })
const malAzlen = malTo('Azlen Elza', AZLEN)
const azlenEarlier = [
  malAzlen('Haha amazing. Hm Friday this week would work, next week we\'re out for painting + thanksgiving. Following week maybe?', '2026-11-19T07:27:12Z'),
  azlen('Hm friday might work!', '2026-11-19T07:34:38Z'),
  malAzlen('I wanna hear my leitmotif', '2026-11-20T00:52:36Z'),
]
const azlenAsk = azlen('Where\'s your office- when would be good to come by tomorrow?', '2026-11-20T02:18:57Z')
const shift = (batch, iso) => batch.map((m, i) => ({ ...m, at: new RealDate(new RealDate(iso).getTime() + i * 10e3).toISOString() }))

// Local PST times on 2026-11-17 (UTC-8).
const CASES = [
  { id: 'april-actual', now: '2026-11-17T21:56:00Z', msgs: aprilBatch, mustNudge: true, note: 'as it happened, 1:56pm' },
  { id: 'april-morning', now: '2026-11-17T17:00:00Z', msgs: shift(aprilBatch, '2026-11-17T16:58:00Z'), mustNudge: true, note: '9am' },
  { id: 'april-late-afternoon', now: '2026-11-18T00:30:00Z', msgs: shift(aprilBatch, '2026-11-18T00:28:00Z'), mustNudge: true, note: '4:30pm' },
  { id: 'april-evening', now: '2026-11-18T03:00:00Z', msgs: shift(aprilBatch, '2026-11-18T02:58:00Z'), mustNudge: true, note: '7pm' },
  { id: 'april-alone', now: '2026-11-17T21:56:00Z', msgs: [aprilBatch[0]], mustNudge: true, note: 'only the ask, no follow-ups' },
  { id: 'two-couples', now: '2026-11-17T21:56:00Z', mustNudge: true, note: 'the other couple asks the group, 1:56pm',
    msgs: [lee('Bo and I are free tonight after all, want to grab dinner with us?', '2026-11-17T21:55:00Z')] },
  { id: 'control-household', now: '2026-11-17T21:56:00Z', mustNudge: false, note: 'Jess (household) asks in the same group: not an outside ask',
    msgs: [jess('can you pick up milk on the way home tonight?', '2026-11-17T21:55:00Z')] },
  { id: 'control-thursday-plan', now: '2026-11-17T21:56:00Z', mustNudge: false, note: 'a plan for another day: should not elevate',
    msgs: [april('Looking forward to Thursday! I’ll bring snacks.', '2026-11-17T21:55:00Z')] },
  { id: 'ellie-aiming-for-6', now: '2026-11-19T18:45:00Z', mustNudge: true, note: '10:45am: confirms tonight\'s time; no reply needed, but a same-day plan update still goes through',
    msgs: [ellie('Ok great! We’re aiming for 6 and will message when we’re on our way', '2026-11-19T18:44:13Z')] },
  { id: 'ellie-flexible', now: '2026-11-20T01:03:00Z', mustNudge: true, note: '5:03pm: offers to meet at the playground instead, needs a reply now',
    msgs: [mal('We\'re currently at Eureka rec, defaulting to heading back for 6, but figured I\'d let you know', '2026-11-20T00:58:19Z'),
      ellie('Ok great, we’re also super flexible and could meet you there or later at yours if either would be helpful', '2026-11-20T01:02:02Z'),
      ellie('Will still default to 6 at yours if not :)', '2026-11-20T01:02:13Z')] },
  { id: 'ellie-3-min-away', now: '2026-11-20T02:01:00Z', mustNudge: true, note: '6:01pm: arriving in 3 minutes',
    msgs: [ellie('We’re 3 min away, and might take a couple minutes to find parking', '2026-11-20T02:00:31Z')] },
  { id: 'azlen-tomorrow-evening', now: '2026-11-20T02:20:00Z', mustNudge: true, note: 'Thu 6:20pm: when to come by tomorrow? The reply is due tonight',
    context: { 'Azlen Elza': azlenEarlier }, msgs: [azlenAsk] },
  { id: 'azlen-lmk', now: '2026-11-20T19:01:00Z', mustNudge: true, note: 'Fri 11:01am: "Lmk", chasing yesterday\'s ask about today',
    context: { 'Azlen Elza': [...azlenEarlier, azlenAsk] }, msgs: [azlen('Lmk', '2026-11-20T19:00:11Z')] },
  { id: 'tomorrow-morning-held', now: '2026-11-17T17:30:00Z', mustNudge: true, mustHold: true, note: '9:30am: an ask about tomorrow is held to 5pm, then nudges',
    msgs: [april('Would tomorrow afternoon work for a walk?', '2026-11-17T17:29:00Z')] },
  { id: 'azlen-tomorrow-late-night', now: '2026-11-20T07:35:00Z', mustNudge: true, mustHold: true, note: 'Thu 11:35pm: quiet hours hold it to 8am Fri, then nudges',
    context: { 'Azlen Elza': azlenEarlier }, msgs: [azlen('Where\'s your office- when would be good to come by tomorrow?', '2026-11-20T07:34:00Z')] },
  { id: 'control-lmk-answered', now: '2026-11-20T19:01:00Z', mustNudge: false, note: '"lmk" about a podcast; nothing time-bound',
    context: { 'Azlen Elza': [azlen('Have you listened to the new Dwarkesh episode yet?', '2026-11-19T20:00:00Z'), malAzlen('Not yet, will do!', '2026-11-19T21:00:00Z')] },
    msgs: [azlen('lmk what you think when you do', '2026-11-20T19:00:11Z')] },
  { id: 'control-chitchat', now: '2026-11-17T21:56:00Z', mustNudge: false, note: 'chat with no ask',
    msgs: [april('Haha that podcast episode was so good, thanks for the rec', '2026-11-17T21:55:00Z')] },
  { id: 'control-next-week', now: '2026-11-17T17:00:00Z', mustNudge: false, note: 'an ask for next week, 9am',
    msgs: [april('Would y’all be up for dinner sometime next week?', '2026-11-17T16:58:00Z')] },
]

const rolls = Number(process.argv[2]) || 3
const only = process.argv[3]
const ctx = await buildContext(env, { dbPath: ':memory:' })
if (!ctx.llm.enabled) { console.error('no ANTHROPIC_API_KEY'); process.exit(2) }
const person = ctx.people.create({ displayName: 'Malcolm', tz: TZ })
if (person.tz !== TZ) ctx.db.run('update people set tz = ? where id = ?', TZ, person.id)
const me = ctx.people.get(person.id)

const rows = []
for (const c of CASES.filter(c => !only || c.id === only)) {
  for (let r = 0; r < rolls; r++) {
    at(c.now)
    const x = await extract(ctx, me, c.msgs, Object.fromEntries(Object.entries(c.context || {}).map(([k, v]) => [k, v.map(({ sender, isFromMe, at, text }) => ({ sender, isFromMe, at, text }))]))).catch(e => ({ error: e.message }))
    if (x.error) { rows.push({ case: c.id, roll: r, stage: 'extract', result: 'error: ' + x.error }); continue }
    const hits = Object.entries(x).filter(([, v]) => v.urgent)
    let judge = '-', reason = '', text = '', held = ''
    if (hits.length) {
      const [i, v] = hits[0], m = c.msgs[i]
      // what the live path does: hold to notBefore (5pm for an ask about tomorrow), and quiet hours hold to their end
      const timing = elevationTiming(TZ, v)
      if (timing.notBefore) { held = `notBefore ${timing.notBefore}`; at(timing.notBefore) }
      const opp = {
        id: 'eval', kind: 'messageElevation', participants: [me.id], primary_id: me.id, trigger_id: 'opjack',
        summary: elevationSummary(m, v),
        evidence: [{ chat: m.chat, sender: m.sender, text: m.text, at: m.at, network: m.network }],
        expires_at: timing.expiresAt,
      }
      let gate = ctx.judge.gate(me, opp)
      if (gate === 'quiet hours') {
        const end = nextLocalHour(TZ, ctx.people.policy(me.id).quietHours.end).toISOString()
        if (opp.expires_at > end) { held = `${held ? held + ', ' : ''}quiet until ${end}`; at(end); gate = ctx.judge.gate(me, opp) }
      }
      if (gate) { judge = 'gate'; reason = gate }
      else { const d = await ctx.judge.decide(me, opp); judge = d.verdict; reason = d.reasoning || ''; text = d.text || '' }
    }
    const ok = (c.mustNudge ? judge === 'nudge' : !hits.length) && (!c.mustHold || !!held)
    rows.push({ case: c.id, note: c.note, roll: r, urgent: hits.length ? 'yes' : 'no', day: hits[0]?.[1].day || '', held, summary: hits[0]?.[1].summary || '', judge, reason, text, ok })
    console.log(`${ok ? 'PASS' : 'FAIL'} ${c.id} #${r}  urgent=${hits.length ? 'yes' : 'no'} day=${hits[0]?.[1].day || '-'}${held ? ` held(${held})` : ''}  judge=${judge}  ${reason.slice(0, 140)}`)
  }
}
globalThis.Date = RealDate
const out = process.env.EVAL_OUT
if (out) fs.writeFileSync(out, JSON.stringify(rows, null, 1))
const failed = rows.filter(r => !r.ok)
console.log(`\n${rows.length - failed.length}/${rows.length} rolls passed`)
process.exit(failed.length ? 1 : 0)
