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
import { extract } from '../sources/opjack/index.js'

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
    const x = await extract(ctx, me, c.msgs).catch(e => ({ error: e.message }))
    if (x.error) { rows.push({ case: c.id, roll: r, stage: 'extract', result: 'error: ' + x.error }); continue }
    const hits = Object.entries(x).filter(([, v]) => v.urgent)
    let judge = '-', reason = '', text = ''
    if (hits.length) {
      const [i, v] = hits[0], m = c.msgs[i]
      const short = m.text.length > 80 ? m.text.slice(0, 77) + '…' : m.text
      const opp = {
        id: 'eval', kind: 'messageElevation', participants: [me.id], primary_id: me.id, trigger_id: 'opjack',
        summary: `${m.sender} just messaged (${m.network}): "${short}" — this looks like a right-now coordination ask.${v.summary ? ` ${v.summary}` : ''}`,
        evidence: [{ chat: m.chat, sender: m.sender, text: m.text, at: m.at, network: m.network }],
        expires_at: new Date(Date.now() + 45 * 60e3).toISOString(),
      }
      const gate = ctx.judge.gate(me, opp)
      if (gate) { judge = 'gate'; reason = gate }
      else { const d = await ctx.judge.decide(me, opp); judge = d.verdict; reason = d.reasoning || ''; text = d.text || '' }
    }
    const ok = c.mustNudge ? judge === 'nudge' : !hits.length
    rows.push({ case: c.id, note: c.note, roll: r, urgent: hits.length ? 'yes' : 'no', summary: hits[0]?.[1].summary || '', judge, reason, text, ok })
    console.log(`${ok ? 'PASS' : 'FAIL'} ${c.id} #${r}  urgent=${hits.length ? 'yes' : 'no'}  judge=${judge}  ${reason.slice(0, 140)}`)
  }
}
globalThis.Date = RealDate
const out = process.env.EVAL_OUT
if (out) fs.writeFileSync(out, JSON.stringify(rows, null, 1))
const failed = rows.filter(r => !r.ok)
console.log(`\n${rows.length - failed.length}/${rows.length} rolls passed`)
process.exit(failed.length ? 1 : 0)
