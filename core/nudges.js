import { uid, now, parseRow } from './db.js'
import { log } from './log.js'
const L = log('nudges')

export function makeNudges(db, ctx) {
  const N = {
    // Deliver through the person's channels in their order (core/channels.js): app push, Web Push, WhatsApp, Telegram,
    // (SMS later), email. Stops at the first channel that delivers; urgent: true goes to the first two when the person
    // has urgentTwo on. A channel that throws (not set up, dead token) passes the nudge on to the next.
    // opts.from: the local person this nudge is on behalf of (signs the federation request when the target is remote)
    async send(personId, { text, actions = [], decisionId = null, expiresAt = null, urgent = false }, { from = null } = {}) {
      const person = ctx.people.get(personId)
      if (person?.remote) return ctx.federation.deliverNudge(person, { text, actions, decisionId, expiresAt }, { from })
      const row = { id: uid(), person_id: personId, decision_id: decisionId, text, actions, channel: null, external_id: null, expires_at: expiresAt, created_at: now() }
      db.insert('nudges', row)
      const want = urgent && ctx.channels.prefs(personId).urgentTwo ? 2 : 1
      const used = [], extIds = []
      for (const { id: ch, plugin, identities } of ctx.channels.targets(personId)) {
        let ok = false
        for (const ident of identities) {
          try {
            const r = await plugin.send(ctx, person, ident, { ...row, urgent, actions: ensureBad(actions) })
            ok = true
            if (r?.externalId) extIds.push(r.externalId)
          } catch (e) { L.warn(`channel ${ch} failed:`, e.message) }
        }
        if (!ok) continue
        used.push(ch)
        L.info(`→ ${person.display_name} via ${ch}: ${text.slice(0, 80)}`)
        if (used.length >= want) break
      }
      if (!used.length) { L.warn(`no channel delivered nudge to ${personId}`); return row }
      db.run('update nudges set channel = ?, external_id = ? where id = ?', used.join(','), extIds[0] || null, row.id)
      return { ...row, channel: used.join(',') }
    },
    get(id) { return parseRow(db.get('select * from nudges where id = ?', id), ['actions']) },
    // Called by channels when the human taps an action.
    async respond(nudgeId, actionKey, note) {
      const n = N.get(nudgeId)
      if (!n) return null
      db.run('update nudges set response = ?, responded_at = ? where id = ?', actionKey, now(), nudgeId)
      if (n.decision_id) {
        if (actionKey === 'bad') ctx.judge.rate(n.decision_id, 'bad', note || 'should not have nudged')
        else if (actionKey === 'yes') ctx.judge.rate(n.decision_id, 'good', note)
      }
      ctx.events.emit('nudge:response', { nudge: n, actionKey })
      return n
    },
    // "Did you meet?" on a nudge the person said yes to. met: true | false. → the nudge, or null when it is not theirs
    // or not a yes. The count (metCount) is how many times opportune got people together.
    setMet(personId, nudgeId, met) {
      const n = N.get(nudgeId)
      if (!n || n.person_id !== personId || n.response !== 'yes') return null
      db.run('update nudges set met = ?, met_at = ? where id = ?', met ? 1 : 0, now(), nudgeId)
      ctx.events.emit('nudge:met', { nudge: n, met: !!met })
      return N.get(nudgeId)
    },
    metCount(personId) { return db.get('select count(*) c from nudges where person_id = ? and met = 1', personId).c },
    recent(personId, limit = 20) { return db.all('select * from nudges where person_id = ? order by created_at desc limit ?', personId, limit).map(r => parseRow(r, ['actions'])) },
  }
  return N
}
const ensureBad = a => (a.some(x => x.key === 'bad') ? a : [...a, { key: 'bad', label: "Shouldn't have bugged me" }])
