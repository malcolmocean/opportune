import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { uid, now, parseRow } from './db.js'
import { normPolicy } from './circles.js'

export const TIER_DEFAULTS = {
  acquaintance: { askAvailability: true, askDropin: false, autoYesDropin: false, askWhereabouts: false, seeLocationLive: false, seePlans: false },
  friend:       { askAvailability: true, askDropin: true, autoYesDropin: false, askWhereabouts: true, seeLocationLive: false, seePlans: false },
  trusted:      { askAvailability: true, askDropin: true, autoYesDropin: true, askWhereabouts: true, seeLocationLive: true, seePlans: true },
}

export const POLICY_DEFAULTS = {
  quietHours: { start: 23, end: 8 },
  maxNudgesPerDay: 6,
  dropinDefault: 'ask',            // open|closed|ask
  dropinWindows: [],               // [{ days: [1,2,3,4,5], start: 18, end: 22 }]
  queryRate: { perHour: 6 },       // per (asker, kind)
  revealUnprompted: ['status'],    // observation kinds the agent may volunteer
  shareSchedule: true,             // friends who see my light see my upcoming blocks in their feed (core/blocks.js)
  scheduleCalendar: { on: true, porchlight: ['porchlight'], callme: ['call me'] },   // calendar titles that start with these are blocks
}

export const STORY_MAX = 2000        // people.story: what I'm generally up for and when
export const DROPIN_NOTE_MAX = 500   // people.dropin_note: standing note shown to friends who might drop in

// `circles` (core/circles.js) holds who is in which of my circles; setRel and acceptInvite place friends in them.
// `identities` (core/identities.js) holds emails, phones, channel ids and sources' ids; acceptInvite merges a shadow through it.
export function makePeople(db, env, events, circles, identities) {
  const nodeUrl = env.NODE_URL || 'http://localhost:3400'
  // Local people freeze node_url at creation; when NODE_URL changes (new domain) their rows follow it. Remote people keep theirs.
  db.run('update people set node_url = ? where remote = 0 and node_url != ?', nodeUrl, nodeUrl)
  const inviteUrl = code => `${nodeUrl}/i/${code}`
  const P = {
    // Invite-only (the default for now): a new account needs a live invite. OPEN_SIGNUP=1 opens the door.
    inviteOnly: env.OPEN_SIGNUP !== '1',
    INVITE_ONLY_MSG: 'opportune is invite-only for now. Ask a friend who\'s in for an invite link.',
    // null when a new account may start with this code (a live invite, or no invite needed); else the reason it can't
    joinBlocked(code) { return !P.inviteOnly || (code && P.peekInvite(code)) ? null : P.INVITE_ONLY_MSG },
    nodeUrl,
    // a merged shadow's id still works: it returns the person it merged into (core/identities.js merge)
    get(id) {
      let r = parseRow(db.get('select * from people where id = ?', id), ['policy', 'onboarding'])
      for (let i = 0; i < 5 && r?.onboarding?.step === 'merged' && r.onboarding.mergedInto; i++) r = parseRow(db.get('select * from people where id = ?', r.onboarding.mergedInto), ['policy', 'onboarding']) || r
      return r
    },
    all({ local = true } = {}) {
      return db.all(`select * from people where remote = ?`, local ? 0 : 1).map(r => parseRow(r, ['policy', 'onboarding']))
    },
    create({ displayName, tz, remote = false, nodeUrl: n, pubkey, id }) {
      const keys = remote ? {} : genKeys()
      const row = {
        id: id || uid(), node_url: n || nodeUrl, remote: remote ? 1 : 0, display_name: displayName || null,
        pubkey: pubkey || keys.pubkey || null, privkey: keys.privkey || null, tz: tz || 'America/Los_Angeles',
        policy: POLICY_DEFAULTS, onboarding: { step: 'name' }, created_at: now(),
      }
      db.insert('people', row)
      return P.get(row.id)
    },
    update(id, patch) {
      for (const [k, v] of Object.entries(patch)) {
        const col = k.replace(/[A-Z]/g, m => '_' + m.toLowerCase())
        db.run(`update people set ${col} = ? where id = ?`, v !== null && typeof v === 'object' ? JSON.stringify(v) : v, id)
      }
      return P.get(id)
    },
    policy(id) { return { ...POLICY_DEFAULTS, ...(P.get(id)?.policy || {}) } },
    // profile text the person writes about themself: { story?, dropinNote? }. Strings only, trimmed and clamped; '' clears.
    // Returns the person, or null when nothing in the patch was a usable key.
    setProfile(id, { story, dropinNote } = {}) {
      const patch = {}
      if (typeof story === 'string') patch.story = story.trim().slice(0, STORY_MAX)
      if (typeof dropinNote === 'string') patch.dropinNote = dropinNote.trim().slice(0, DROPIN_NOTE_MAX)
      if (!Object.keys(patch).length) return null
      return P.update(id, patch)
    },

    // identities: how channels find a person. Thin wrappers over core/identities.js (own identities only).
    identify(channel, externalId) { return identities.personFor(channel, externalId) },
    // verified: the person proved it (default). Pass { verified: false } for a value they only typed in.
    bind(personId, channel, externalId, meta = {}, { verified = true, sourceId = channel } = {}) {
      return identities.upsert(personId, channel, externalId, { verified, sourceId, meta })
    },

    // contacts: the owner's address book (from the phone app), owner-scoped, used to
    // (a) notice when someone in your contacts joins, (b) name guest-list emails.
    addContacts(ownerId, list, { sourceId = null } = {}) {
      let n = 0
      const add = (kind, v, name) => { db.run('insert or ignore into contacts (owner_id, kind, value, name, created_at, source_id) values (?,?,?,?,?,?)', ownerId, kind, v, name || null, now(), sourceId); n++ }
      for (const c of list || []) {
        for (const e of c.emails || []) { const v = normEmail(e); if (v) add('email', v, c.name) }
        for (const ph of c.phones || []) { const v = normPhone(ph); if (v) add('phone', v, c.name) }
      }
      events?.emit('contacts:added', { ownerId, count: n })
      return n
    },
    contactName(ownerId, { email, phone }) {
      const r = email ? db.get('select name from contacts where owner_id = ? and kind = ? and value = ?', ownerId, 'email', normEmail(email))
        : phone ? db.get('select name from contacts where owner_id = ? and kind = ? and value = ?', ownerId, 'phone', normPhone(phone)) : null
      return r?.name || null
    },
    // the owner's contacts that match an email (exact, normalized) or a name (case/whitespace-insensitive) → [{ name, kind, value }]
    contactsMatching(ownerId, { email, name } = {}) {
      const out = [], seen = new Set()
      const push = r => { const k = `${r.kind}:${r.value}`; if (!seen.has(k)) { seen.add(k); out.push({ name: r.name || null, kind: r.kind, value: r.value }) } }
      const e = normEmail(email)
      if (e) for (const r of db.all('select name, kind, value from contacts where owner_id = ? and kind = ? and value = ?', ownerId, 'email', e)) push(r)
      const n = normName(name)
      if (n) for (const r of db.all('select name, kind, value from contacts where owner_id = ? and name is not null', ownerId)) if (normName(r.name) === n) push(r)
      return out
    },
    // who has this email/phone in their contacts? → [{ ownerId, name }]
    ownersWithContact(kind, value) {
      const v = kind === 'email' ? normEmail(value) : normPhone(value)
      return db.all('select owner_id, name from contacts where kind = ? and value = ?', kind, v).map(r => ({ ownerId: r.owner_id, name: r.name }))
    },
    identities(personId) { return identities.of(personId) },   // own only; rows carry channel/external_id as well as kind/value

    // relationships
    // .travel is the resolved value (per-person, else the most eager circle, else 1); .policy is the per-person override only
    rel(fromId, toId) {
      const r = parseRow(db.get('select * from relationships where from_id = ? and to_id = ?', fromId, toId), ['grants', 'via', 'policy'])
      if (!r) return null
      r.effectiveGrants = { ...TIER_DEFAULTS[r.tier], ...r.grants }
      if (circles) r.travel = circles.travel(fromId, toId, { edgeRow: r })
      return r
    },
    // my outgoing edges, as people rows with the edge's fields; rel_policy is my per-person override (p.policy is their own policy)
    friendsOf(personId) {
      return db.all(`select p.*, r.tier, r.travel, r.note, r.grants, r.via, r.vouch, r.policy rel_policy
                     from relationships r join people p on p.id = r.to_id where r.from_id = ?`, personId)
        .map(r => {
          parseRow(r, ['policy', 'onboarding', 'grants', 'via', 'rel_policy'])
          if (circles) r.travel = circles.travel(personId, r.id, { edgeRow: { policy: r.rel_policy } })
          return r
        })
    },
    // patch keys outside REL_COLUMNS (e.g. from an LLM tool call) are ignored, never interpolated into SQL.
    // Circles: `circles: [refs]` replaces my circles for them (ids, starter keys or names; [] = none). A new edge
    // with no `circles` lands in my default circle. `policy` is the per-person override ({ nudgeUpTo, kinds, travel },
    // merged, null clears a key); `travel: n` is shorthand for policy.travel (null = back to the circles' value).
    // Only a local owner has circles: an edge from a remote person (their side, mirrored here) gets none.
    setRel(fromId, toId, patch = {}) {
      const ex = P.rel(fromId, toId)
      let policy = ex?.policy || {}
      if (patch.policy !== undefined || patch.travel !== undefined) {
        const merged = normPolicy({ ...(patch.policy || {}), ...(patch.travel !== undefined ? { travel: patch.travel } : {}) }, policy)
        if (merged.error) throw Object.assign(new Error(merged.error), { status: 400 })
        policy = merged.policy
      }
      if (!ex) db.insert('relationships', { from_id: fromId, to_id: toId, tier: patch.tier || 'friend', want_more: 0, travel: policy.travel ?? 1, note: patch.note || '', grants: patch.grants || {}, via: patch.via || {}, vouch: patch.vouch ? 1 : 0, policy, created_at: now() })
      else {
        for (const [k, v] of Object.entries(patch)) {
          const col = REL_COLUMNS[k]
          if (!col || v === undefined) continue
          db.run(`update relationships set ${col} = ? where from_id = ? and to_id = ?`, typeof v === 'boolean' ? (v ? 1 : 0) : v !== null && typeof v === 'object' ? JSON.stringify(v) : v, fromId, toId)
        }
        if (patch.policy !== undefined || patch.travel !== undefined) db.run('update relationships set policy = ?, travel = ? where from_id = ? and to_id = ?', JSON.stringify(policy), policy.travel ?? 1, fromId, toId)
      }
      const owner = circles && P.get(fromId)
      if (owner && !owner.remote) {
        if (Array.isArray(patch.circles)) circles.set(fromId, toId, patch.circles)
        else if (!ex) circles.place(fromId, toId, patch.circle)
      }
      return P.rel(fromId, toId)
    },
    circlesOf(ownerId, personId) { return circles ? circles.of(ownerId, personId) : [] },
    mutual(aId, bId) { return !!(P.rel(aId, bId) && P.rel(bId, aId)) },

    // invites: one-time codes, or party links (maxUses > 1: one printed QR, many people, each becomes a friend)
    // circle: the inviter's circle for whoever joins (id, key or name); null = the inviter's default circle at accept time
    // shadowId: made from my shadow's row (one-time invites only); accepting it merges that shadow into the joiner
    invite(inviterId, { inviteeName, circle = null, tier = 'friend', days = 14, maxUses = 1, label, kind, shadowId = null } = {}) {
      const code = randomBytes(6).toString('base64url')
      const circleId = circle && circles ? circles.find(inviterId, circle)?.id || null : null
      const shadow = shadowId && maxUses === 1 && P.rel(inviterId, shadowId) && db.get('select id, onboarding from people where id = ?', shadowId)
      const shadowOk = shadow && JSON.parse(shadow.onboarding || '{}').step === 'shadow'
      db.insert('invites', { code, inviter_id: inviterId, invitee_name: inviteeName || null, want_more: 0, circle_id: circleId, shadow_id: shadowOk ? shadowId : null, tier, max_uses: maxUses, uses: 0, label: label || null, kind: maxUses > 1 ? kind || 'print' : null, expires_at: new Date(Date.now() + days * 864e5).toISOString(), created_at: now() })
      return { code, url: inviteUrl(code) }
    },
    peekInvite(code) {
      const r = db.get('select * from invites where code = ?', code)
      if (!r || usesOf(r) >= r.max_uses || r.expires_at < now()) return null
      return r
    },
    acceptInvite(code, joinerId) {
      const inv = P.peekInvite(code)
      if (!inv || inv.inviter_id === joinerId) return null
      // made from a shadow's row: that shadow is the joiner (no guessing). Its edges, observations and identities move to them.
      // The invite's circle applies; with none, the circles I gave the shadow stay (in none: my default circle, below).
      const merged = inv.shadow_id && identities ? identities.merge(inv.shadow_id, joinerId, { by: 'invite' }) : null
      if (merged && circles && inv.circle_id && circles.get(inv.inviter_id, inv.circle_id)) circles.set(inv.inviter_id, joinerId, [inv.circle_id])
      const mergedEdge = merged && P.rel(inv.inviter_id, joinerId)
      if (mergedEdge && circles && !circles.of(inv.inviter_id, joinerId).length) circles.place(inv.inviter_id, joinerId)
      if (mergedEdge) P.setRel(inv.inviter_id, joinerId, { tier: inv.tier, via: { ...mergedEdge.via, joined: { invite: code, label: inv.label || inv.invitee_name || null, at: now() } } })
      const prior = P.rel(inv.inviter_id, joinerId)
      // an edge from a shadow merge with no invite gives no grants; this invite is the owner saying yes, so they open up
      if (prior?.via?.shadow?.grantsLocked) P.setRel(inv.inviter_id, joinerId, { tier: inv.tier, grants: {}, via: { ...prior.via, shadow: { ...prior.via.shadow, grantsLocked: false } } })
      const already = !mergedEdge && !!prior
      // a second scan of the same party QR by someone already connected doesn't spend a use
      if (!(already && inv.max_uses > 1)) db.run('update invites set used_by = ?, uses = ? where code = ?', joinerId, usesOf(inv) + 1, code)
      // Connection is mutual: both edges, each side in its own default circle. The inviter's edge goes into the
      // circle the invite named (an invite from before circles with want_more set: Seek out), and remembers how
      // they met: which link (party QR, a card) and when.
      const inviterCircle = inv.circle_id && circles?.get(inv.inviter_id, inv.circle_id) ? inv.circle_id : inv.want_more && !inv.circle_id ? 'seek' : undefined
      if (!prior) P.setRel(inv.inviter_id, joinerId, { tier: inv.tier, circle: inviterCircle, via: { joined: { invite: code, label: inv.label || inv.invitee_name || null, at: now() } } })
      if (!P.rel(joinerId, inv.inviter_id)) P.setRel(joinerId, inv.inviter_id, { tier: inv.tier })
      events?.emit('invite:accepted', { code, inviterId: inv.inviter_id, joinerId, party: inv.max_uses > 1 })
      return P.get(inv.inviter_id)
    },
    // my party links that still work, newest first; kind narrows to 'print' or 'phone' (the app's QR sheet never lists print links and vice versa)
    partyLinks(inviterId, { kind } = {}) {
      return db.all(`select * from invites where inviter_id = ? and max_uses > 1 and expires_at > ? ${kind ? 'and kind = ?' : ''} order by created_at desc`, ...[inviterId, now(), ...(kind ? [kind] : [])])
        .map(r => ({ code: r.code, url: inviteUrl(r.code), label: r.label, kind: r.kind, tier: r.tier, circleId: r.circle_id || null, uses: usesOf(r), maxUses: r.max_uses, expiresAt: r.expires_at, createdAt: r.created_at,
          joiners: db.all(`select p.id, p.display_name name from relationships r join people p on p.id = r.to_id where r.from_id = ? and json_extract(r.via, '$.joined.invite') = ? order by r.created_at`, inviterId, r.code) }))
    },
    revokeInvite(inviterId, code) {
      return db.run('update invites set expires_at = ? where code = ? and inviter_id = ?', new Date(Date.now() - 1000).toISOString(), code, inviterId).changes > 0
    },
    // places
    places(ownerId) { return db.all('select * from places where owner_id = ? or shared = 1', ownerId) },
    // the declared home: people.home_place_id first (set by addPlace), else the newest place named 'home'
    home(ownerId) {
      const hid = db.get('select home_place_id from people where id = ?', ownerId)?.home_place_id
      const byId = hid && db.get('select * from places where id = ? and owner_id = ?', hid, ownerId)
      return byId || db.get(`select * from places where owner_id = ? and name = 'home' order by created_at desc, rowid desc limit 1`, ownerId) || null
    },
    // friends in either direction: [{ ...person, outgoing: rel|null, incoming: rel|null }]
    connections(personId) {
      const ids = new Set([...db.all('select to_id id from relationships where from_id = ?', personId), ...db.all('select from_id id from relationships where to_id = ?', personId)].map(r => r.id))
      return [...ids].map(id => ({ ...P.get(id), outgoing: P.rel(personId, id), incoming: P.rel(id, personId) }))
    },
    addPlace(ownerId, { name, lat, lng, radiusM = 150, shared = false }) {
      const row = { id: uid(), owner_id: ownerId, name, lat, lng, radius_m: radiusM, shared: shared ? 1 : 0, created_at: now() }
      db.insert('places', row)
      if (name === 'home') db.run('update people set home_place_id = ? where id = ?', row.id, ownerId)
      return row
    },
  }
  return P
}

const usesOf = inv => Math.max(inv.uses || 0, inv.used_by ? 1 : 0)

// relationship columns a caller may update through setRel (key → column)
// (circles, policy and travel are handled separately in setRel)
const REL_COLUMNS = { tier: 'tier', note: 'note', grants: 'grants', via: 'via', vouch: 'vouch' }

export const normEmail = e => (e || '').trim().toLowerCase() || null
export const normName = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ') || null
export const normPhone = p => { const d = (p || '').replace(/[^\d+]/g, ''); if (!d) return null; const digits = d.replace(/\D/g, ''); return digits.length === 10 ? '+1' + digits : (d.startsWith('+') ? '+' : '+') + digits }

function genKeys() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    pubkey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privkey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  }
}
