import { now } from './db.js'
import { log } from './log.js'
const L = log('links')

// "Eileen joined opportune: link your accounts?" A shadow that merged into a member by a verified email/phone match
// (core/identities.js merge, by 'match' or 'owner') leaves the owner's edge with no grants (via.shadow.grantsLocked):
// connection still needs both people to say yes. Both sides see a card on their home feed: the owner "Eileen joined
// opportune: link your accounts?", the member "Malcolm knows you: link?". The first yes sends the other a nudge.
// Both yes → the same as an accepted invite: the owner's grants open, and the member gets an edge back (their default
// circle). Either no closes it, quietly: nothing opens one-sided, and nobody is told the other said no.
// A link that an invite already opened (acceptInvite unlocks the grants) counts as done.
export function makeLinks(db, ctx) {
  const row = (a, b) => db.get('select * from links where owner_id = ? and person_id = ?', a, b)
  // the link between me and other, in either direction
  const between = (me, other) => row(me, other) || row(other, me)
  const side = (r, me) => (r.owner_id === me ? 'owner' : 'person')
  const col = s => (s === 'owner' ? 'owner_says' : 'person_says')
  const other = s => (s === 'owner' ? 'person' : 'owner')
  // an invite (or a person setting grants by hand) opened it already: the owner's edge is not locked and the member has an edge back
  const opened = r => {
    const edge = ctx.people.rel(r.owner_id, r.person_id)
    return !edge || (!edge.via?.shadow?.grantsLocked && !!ctx.people.rel(r.person_id, r.owner_id))
  }
  const view = p => p && { id: p.id, name: p.display_name, avatarUrl: p.avatar_url || null }

  const K = {
    // a merge by match made a locked edge from owner to person
    open(ownerId, personId, shadowId = null) {
      if (!ownerId || !personId || ownerId === personId) return null
      db.run('insert or ignore into links (owner_id, person_id, shadow_id, created_at) values (?,?,?,?)', ownerId, personId, shadowId, now())
      return row(ownerId, personId)
    },
    // My open link prompts: [{ with: { id, name, avatarUrl }, role: 'owner'|'person', mine: 'yes'|null, theirs: 'yes'|null, at }]
    // role 'owner': I had them as a shadow ("X joined opportune: link your accounts?"); 'person': they had me ("X knows you: link?")
    pending(personId) {
      const out = []
      for (const r of db.all('select * from links where (owner_id = ? or person_id = ?) and done_at is null order by created_at desc', personId, personId)) {
        if (opened(r)) { db.run('update links set done_at = ? where owner_id = ? and person_id = ?', now(), r.owner_id, r.person_id); continue }
        const s = side(r, personId)
        const them = ctx.people.get(s === 'owner' ? r.person_id : r.owner_id)
        if (!them) continue
        out.push({ with: view(them), role: s, mine: r[col(s)], theirs: r[col(other(s))], at: r.created_at })
      }
      return out
    },
    // My answer. → { linked } | { waiting } | { closed } | { error }
    async answer(meId, otherId, yes) {
      const r = between(meId, otherId)
      if (!r || r.done_at) return { error: 'nothing to link' }
      const s = side(r, meId)
      db.run(`update links set ${col(s)} = ? where owner_id = ? and person_id = ?`, yes ? 'yes' : 'no', r.owner_id, r.person_id)
      if (!yes) {
        db.run('update links set done_at = ? where owner_id = ? and person_id = ?', now(), r.owner_id, r.person_id)
        L.info(`${meId} said no to linking with ${otherId}`)
        return { closed: true }
      }
      if (r[col(other(s))] === 'yes' || opened(r)) return { linked: K.complete(r.owner_id, r.person_id) }
      const me = ctx.people.get(meId)
      const text = s === 'owner'
        ? `${me.display_name} knows you and wants to link accounts on opportune. Once you say yes too, you can see each other's porchlight and ask each other things, as your settings allow.`
        : `${me.display_name} wants to link accounts with you on opportune. They joined, and they are the ${me.display_name} you had in your sources. Say yes and you are connected both ways.`
      const n = await ctx.nudges.send(otherId, { text, actions: [{ key: `link:yes:${meId}`, label: 'Link' }, { key: `link:no:${meId}`, label: 'No' }] }, { from: meId }).catch(e => { L.warn('link nudge failed', e.message); return null })
      return { waiting: true, nudged: !!n }
    },
    // both said yes: what accepting an invite does
    complete(ownerId, personId) {
      const edge = ctx.people.rel(ownerId, personId)
      if (edge?.via?.shadow?.grantsLocked) ctx.people.setRel(ownerId, personId, { grants: {}, via: { ...edge.via, shadow: { ...edge.via.shadow, grantsLocked: false }, linked: { at: now() } } })
      if (!ctx.people.rel(personId, ownerId)) ctx.people.setRel(personId, ownerId, { tier: edge?.tier || 'friend' })
      db.run(`update links set owner_says = 'yes', person_says = 'yes', done_at = ? where owner_id = ? and person_id = ?`, now(), ownerId, personId)
      const [o, p] = [ctx.people.get(ownerId), ctx.people.get(personId)]
      L.info(`linked ${o?.display_name} and ${p?.display_name}`)
      ctx.events?.emit('link:accepted', { ownerId, personId })
      for (const [to, them] of [[ownerId, p], [personId, o]]) ctx.nudges.send(to, { text: `You and ${them?.display_name || 'they'} are linked on opportune now.`, actions: [] }).catch(() => {})
      return true
    },
  }

  ctx.events?.on('person:merged', ({ shadowId, realId, by, owners }) => {
    if (by === 'invite') return   // the invite was the owner's yes, and accepting it was theirs
    for (const o of owners || []) K.open(o, realId, shadowId)
  })
  ctx.events?.on('nudge:response', ({ nudge, actionKey }) => {
    const m = /^link:(yes|no):(.+)$/.exec(actionKey || '')
    if (!m) return
    K.answer(nudge.person_id, m[2], m[1] === 'yes').catch(e => L.error('link answer failed', e))
  })
  return K
}
