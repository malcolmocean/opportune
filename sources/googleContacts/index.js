import { callMe } from '../../queries/dropin/porchlight.js'

// Google Contacts (People API) through the person's Google account (core/google.js): the connect is read only.
// Read: every contact with an email or phone goes into the owner's address book (contacts table: "someone from your
// contacts joined" works for all of them). The contacts they chose (`which`) also become people through core
// (ctx.identities.ingestContacts): a shadow friend "not on opportune" until they join, then a merge. The rest only
// attach their Google id, emails and phones to people the owner already has.
// Write: saveContact(), only on the owner's own action ("save Eileen to my contacts"), and only with the `contacts`
// scope (ctx.google.canWrite; the route answers 403 without it). Google asks for that scope at the first tap on "Save
// to my Google contacts" (POST /api/app/google/write).

const API = 'https://people.googleapis.com/v1'
const FIELDS = 'names,nicknames,emailAddresses,phoneNumbers,photos,memberships'
const MAX_CONTACTS = 10000
// system groups; anything else in memberships is a label the person made
const SYSTEM_GROUPS = new Set(['myContacts', 'starred', 'friends', 'family', 'coworkers', 'chatBuddies', 'all', 'blocked'])
export const WHICH = ['Starred and labelled contacts', 'Starred contacts only', 'All contacts']

export default {
  id: 'googleContacts',
  google: 'contacts',
  name: 'Google Contacts',
  description: 'Friends in your Google contacts who aren\'t on opportune yet show up in People, and link up with their account when they join. Saves a contact only when you ask.',
  repo: 'https://github.com/malcolmocean/opportune/tree/main/sources/googleContacts',
  kinds: [],
  intervalMin: 360,
  setup: [
    { key: 'which', type: 'choice', label: 'Which contacts should show up as people (not on opportune yet)? All of them still count for "someone from your contacts joined".', choices: WHICH },
  ],

  async poll(ctx, person, config) {
    const all = await list(ctx, person.id)
    ctx.people.addContacts(person.id, all.filter(c => c.emails.length || c.phones.length), { sourceId: 'googleContacts' })
    const which = WHICH.includes(config?.which) ? config.which : WHICH[0]
    const chosen = all.filter(c => chosenBy(which, c)), rest = all.filter(c => !chosenBy(which, c))
    const a = await ctx.identities.ingestContacts(person, chosen.map(asContact), { sourceId: 'googleContacts' })
    const b = await ctx.identities.ingestContacts(person, rest.map(asContact), { sourceId: 'googleContacts', create: false })
    ctx.log('googleContacts').info(`${person.display_name}: ${all.length} contacts, ${chosen.length} chosen (${a.created.length} new people), ${b.matched.length} more matched people you know`)
    return []
  },
}

// Every connection, flattened. → [{ id, name, nickname, emails, phones, photo, starred, labels }]
export async function list(ctx, personId) {
  const out = []
  let pageToken
  do {
    const r = await ctx.google.api(personId, `${API}/people/me/connections`, { query: { personFields: FIELDS, pageSize: 1000, pageToken, sortOrder: 'LAST_MODIFIED_DESCENDING' } })
    for (const p of r?.connections || []) out.push(flatten(p))
    pageToken = r?.nextPageToken
  } while (pageToken && out.length < MAX_CONTACTS)
  return out
}

export function flatten(p) {
  const groups = (p.memberships || []).map(m => (m.contactGroupMembership?.contactGroupResourceName || '').replace(/^contactGroups\//, '')).filter(Boolean)
  const photo = (p.photos || []).find(x => !x.default)?.url || null
  return {
    id: p.resourceName, name: p.names?.[0]?.displayName || null, nickname: p.nicknames?.[0]?.value || null,
    emails: (p.emailAddresses || []).map(e => e.value).filter(Boolean), phones: (p.phoneNumbers || []).map(e => e.canonicalForm || e.value).filter(Boolean),
    photo, starred: groups.includes('starred'), labels: groups.filter(g => !SYSTEM_GROUPS.has(g)),
  }
}

const chosenBy = (which, c) => (c.name || c.nickname) && (which === 'All contacts' || c.starred || (which === WHICH[0] && c.labels.length > 0))

const asContact = c => ({
  name: c.name, nickname: c.nickname, pictureUrl: c.photo,
  fallbackName: c.emails[0] || c.phones[0] || 'Google contact',
  ids: [{ kind: 'googleContactId', value: c.id }, ...c.emails.map(value => ({ kind: 'email', value })), ...c.phones.map(value => ({ kind: 'phone', value }))],
  note: 'in your Google contacts',
})

// Write: save a friend to the owner's Google contacts, or add what is missing to the contact they already have there.
// What goes in: the name, the emails and phones the owner's own sources already recorded for this friend, and the
// friend's own phone only while their "call me" is on (the same rule as the app: that is when they offer it).
// → { resourceName, created, added: { emails, phones } }
export async function saveContact(ctx, owner, friendId) {
  const friend = ctx.people.get(friendId)
  if (!friend || !ctx.people.rel(owner.id, friend.id)) throw Object.assign(new Error('not a friend'), { status: 404 })
  const mine = ctx.identities.of(friend.id, { ownerId: owner.id })
  const emails = new Set(mine.filter(i => i.kind === 'email').map(i => i.value))
  const phones = new Set(mine.filter(i => i.kind === 'phone').map(i => i.value))
  if (!friend.remote && callMe(ctx, friend).on) for (const i of ctx.people.identities(friend.id)) if (i.kind === 'phone') phones.add(i.value)
  const existing = mine.find(i => i.kind === 'googleContactId')?.value
  if (existing) {
    const cur = await ctx.google.api(owner.id, `${API}/${existing}`, { query: { personFields: 'emailAddresses,phoneNumbers' } })
    const haveE = new Set((cur.emailAddresses || []).map(e => ctx.identities.norm('email', e.value)))
    const haveP = new Set((cur.phoneNumbers || []).map(p => ctx.identities.norm('phone', p.canonicalForm || p.value)))
    const addE = [...emails].filter(e => !haveE.has(e)), addP = [...phones].filter(p => !haveP.has(p))
    if (addE.length || addP.length) {
      await ctx.google.api(owner.id, `${API}/${existing}:updateContact`, { method: 'PATCH', query: { updatePersonFields: 'emailAddresses,phoneNumbers' },
        body: { etag: cur.etag, emailAddresses: [...(cur.emailAddresses || []), ...addE.map(value => ({ value }))], phoneNumbers: [...(cur.phoneNumbers || []), ...addP.map(value => ({ value }))] } })
    }
    return { resourceName: existing, created: false, added: { emails: addE.length, phones: addP.length } }
  }
  const r = await ctx.google.api(owner.id, `${API}/people:createContact`, { method: 'POST', query: { personFields: 'names' },
    body: { names: [{ unstructuredName: friend.display_name || 'Friend' }], emailAddresses: [...emails].map(value => ({ value })), phoneNumbers: [...phones].map(value => ({ value })) } })
  ctx.identities.upsert(friend.id, 'googleContactId', r.resourceName, { ownerId: owner.id, sourceId: 'googleContacts' })
  return { resourceName: r.resourceName, created: true, added: { emails: emails.size, phones: phones.size } }
}
