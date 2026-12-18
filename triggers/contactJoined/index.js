// Someone who is in your phone contacts just joined (bound an email/phone identity), or a friend you knew only
// through a source (a shadow) just joined and merged into their real account.
// Event-driven rather than observation-driven: subscribes in init().
export default {
  id: 'contactJoined',
  name: 'Someone from your contacts joined',
  on: [],
  init(ctx) {
    ctx.events.on('identity:bound', async ({ personId, channel, externalId }) => {
      if (!['email', 'phone'].includes(channel)) return
      const joiner = ctx.people.get(personId)
      if (!joiner || joiner.remote) return
      for (const { ownerId, name } of ctx.people.ownersWithContact(channel, externalId)) {
        if (ownerId === personId) continue
        const owner = ctx.people.get(ownerId)
        if (!owner || ctx.people.rel(ownerId, personId)) continue   // already friends
        await ctx.opportunities.add('contactJoined', {
          kind: 'contactJoined', participants: [ownerId, personId], primary: ownerId,
          summary: `${joiner.display_name}${name && name !== joiner.display_name ? ` (${name} in ${owner.display_name}'s contacts)` : ''} just joined opportune. ${owner.display_name} has them in their contacts but hasn't linked with them.`,
          evidence: [{ kind: 'contact', channel, name }],
          dedupeKey: `contactjoined:${ownerId}:${personId}`,
          expiresAt: new Date(Date.now() + 7 * 864e5).toISOString(),
        })
      }
    })
    // A shadow (a friend from my sources, not on opportune) merged into a member by a verified email/phone, or by my
    // answer to "which one is them?". Tell each owner: their friend is here now, and an invite connects them both ways.
    ctx.events.on('person:merged', async ({ shadowId, realId, by, owners }) => {
      if (by === 'invite') return   // the inviter made the link; acceptInvite tells them as for any invite
      const joiner = ctx.people.get(realId)
      const was = ctx.db.get('select display_name from people where id = ?', shadowId)?.display_name
      for (const ownerId of owners || []) {
        const owner = ctx.people.get(ownerId)
        if (!owner || owner.remote || !joiner) continue
        await ctx.opportunities.add('contactJoined', {
          kind: 'contactJoined', participants: [ownerId, realId], primary: ownerId,
          summary: `${joiner.display_name}${was && was !== joiner.display_name ? ` (${was} in ${owner.display_name}'s connected sources)` : ''} just joined opportune. ${owner.display_name} already saw them through a source; now it is one person. Nothing is shared between them until both say yes to "link your accounts?" (a card on both home screens).`,
          evidence: [{ kind: 'shadowMerged', by, shadowId }],
          dedupeKey: `contactjoined:${ownerId}:${realId}`,
          expiresAt: new Date(Date.now() + 7 * 864e5).toISOString(),
        })
      }
    })
  },
}
