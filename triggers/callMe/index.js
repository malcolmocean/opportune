// "Call me" turned on (or a scheduled one started): tell the friends who may see it. Deterministic, no LLM here.
// One 'callMe' opportunity per friend F (primary F, the one told; participants [F, host]).
//
// Who may see it: the friends the host's edge grants askDropin (the same people who see the porchlight and the Call
// button in /api/app/state). Household members are left out: they see each other's controls already.
// Policy, both sides (core/circles.js; kind callMe, effort very-cheap):
//   - the host's own circles for F decide whether the host wants F told now. The starter circles nudge only Seek out;
//     Happy to see and If it comes up are feed-only for callMe. This goes in as `caps[F]`, which only lowers F's verdict.
//   - F's own circles for the host decide whether F wants to hear (the Judge resolves them as for any opportunity).
// So Seek out (on both sides) gets a nudge; everyone else who may see it finds it in the feed.
import { callMe } from '../../queries/dropin/porchlight.js'

export const KIND = 'callMe'

export default {
  id: 'callMe',
  name: '"Call me" is on',
  on: ['callme'],

  run(ctx, { observation: o, person: host }) {
    if (!host || !o.data?.on || !o.until) return []
    if (o.until <= new Date().toISOString()) return []
    const c = callMe(ctx, host)
    if (!c.on || c.until !== o.until) return []   // a newer row replaced this one
    const mates = ctx.households ? ctx.households.memberIds(host.id) : [host.id]
    const min = Math.max(1, Math.round((new Date(o.until) - Date.now()) / 60000))
    const out = []
    for (const r of ctx.db.all('select to_id from relationships where from_id = ?', host.id)) {
      if (mates.includes(r.to_id)) continue
      const f = ctx.people.get(r.to_id)
      if (!f || f.remote || f.onboarding?.step === 'shadow') continue
      const rel = ctx.people.rel(host.id, f.id)
      if (!rel?.effectiveGrants?.askDropin) continue
      const cap = ctx.circles.resolve(host.id, f.id, { kind: KIND }).verdict
      if (cap === 'never') continue
      out.push({
        kind: KIND,
        participants: [f.id, host.id],
        primary: f.id,
        summary: `${host.display_name} turned on "call me" for ${fmtMin(min)}${c.note ? `: "${c.note}"` : ''}. They are up for a phone call right now.`,
        evidence: [{ kind: 'callme', who: host.id, at: o.at, until: o.until, ...(c.note ? { note: c.note } : {}) }],
        caps: { [f.id]: cap },
        dedupeKey: `${KIND}:${o.id}:${f.id}`,
        expiresAt: o.until,
      })
    }
    return out
  },
}

const fmtMin = m => (m < 90 ? `${m} min` : `${Math.round(m / 60 * 2) / 2}h`)
