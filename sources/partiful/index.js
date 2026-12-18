// Partiful: the events I host or go to, their guest lists and RSVP states. Read only (see client.js).
//
// Two ways in, one snapshot shape (snapshot.js):
// - push: pairtaifail (TOOLS_ORG/pairtaifail) runs on the member's own machine, where they signed in to Partiful, and
//   POSTs a snapshot to this source's ingest URL (`partiful push <url> --every 60`). The secret URL is the credential.
// - poll: the member pastes their Partiful refresh token; it is sealed with TOKEN_KEY (core/secrets.js) and this node
//   reads Partiful every 2 hours.
//
// What comes out:
// - my events → event observations for me, with the people going, maybe or hosting as attendees (coAttendance reads them);
// - guests → people through core (ctx.identities.ingestContacts, kind partifulUserId): a friend I have, or a shadow
//   "not on opportune" for the guests I choose (`which`); their place on upcoming events → event observations under
//   them, scoped to me (owner scope: only I see what my guest lists say about them);
// - my own Partiful user id → my own identity. Verified only when the node itself read it with my token (poll), since a
//   push could claim any id. A verified partifulUserId merges shadows that other members made from their guest lists.
import { seal, open, canSeal } from '../../core/secrets.js'
import { makeClient, PartifulAuthError } from './client.js'
import { normalize, eventObservation, guestObservation, guestsAcross } from './snapshot.js'

export const SOURCE_ID = 'partiful'
export const MODES = ['My computer sends it (pairtaifail)', 'This node checks Partiful (paste a token)']
export const WHICH = ['People at 2 or more of my events', 'Everyone going to an event with me', 'Only people I already have']
const UPCOMING_SLACK_MS = 12 * 3600e3   // a guest's place on an event that started up to 12 hours ago still counts

export default {
  id: SOURCE_ID,
  name: 'Partiful',
  description: 'Events you host or go to on Partiful, and who else is going. Friends on your guest lists show up in People and link up with their account when they join. Read only: opportune never RSVPs, invites or comments.',
  repo: 'https://github.com/malcolmocean/opportune/tree/main/sources/partiful',
  tool: 'pairtaifail',
  kinds: ['event'],
  intervalMin: 120,
  setup: [
    {
      key: 'mode', type: 'choice', label: 'How does Partiful get here?', choices: MODES,
      instructions: {
        [MODES[0]]: 'Run pairtaifail on your computer and sign in to Partiful there. Then run `partiful push <URL> --every 60` with the URL below (it shows once you connect). Your Partiful login stays on your computer.',
        [MODES[1]]: 'Paste your Partiful refresh token below. Get it with `partiful login` (it prints a one-line way to copy it from a browser where you are signed in to partiful.com) or the pairtaifail app\'s "Copy token". It works like a password; this node keeps it encrypted.',
      },
    },
    { key: 'refreshToken', type: 'secret', label: 'Partiful refresh token (only if this node checks Partiful)', parse: v => sealToken(v) },
    { key: 'which', type: 'choice', label: 'Which guests show up in People (not on opportune yet)? Everyone on your guest lists still counts for "X is going too".', choices: WHICH },
  ],
  client: makeClient,   // swappable in tests

  async poll(ctx, owner, config) {
    if (!config?.refreshToken || config.mode === MODES[0]) return []   // push mode: the member's machine sends it
    const refreshToken = unsealToken(ctx.env, config.refreshToken)
    const client = (this?.client || makeClient)({ refreshToken })
    let snap
    try { snap = await client.snapshot() } catch (e) {
      if (e instanceof PartifulAuthError) throw Object.assign(new Error(e.message), { code: 'bad_token' })
      throw e
    }
    if (client.refreshToken && client.refreshToken !== refreshToken && canSeal(ctx.env)) {   // Firebase rotated it: keep the new one
      ctx.sources.connect(owner.id, SOURCE_ID, { ...config, refreshToken: seal(ctx.env, client.refreshToken) })
    }
    return ingestSnapshot(ctx, owner, config, snap, { verified: true })
  },

  async ingest(ctx, owner, config, body) {
    if (body?.source !== 'pairtaifail') throw Object.assign(new Error('not a pairtaifail snapshot (want { source: "pairtaifail", me, events })'), { status: 400 })
    return ingestSnapshot(ctx, owner, config, body, { verified: false })
  },
}

// A pasted token → sealed. Accepts the bare token, a quoted one, or pairtaifail's `export PARTIFUL_REFRESH_TOKEN=…` line.
export function sealToken(v, env = process.env) {
  const t = String(v || '').trim().replace(/^export\s+PARTIFUL_REFRESH_TOKEN=/, '').replace(/^["']|["']$/g, '').trim()
  if (t.length < 40 || /\s/.test(t)) throw new Error('that does not look like a Partiful refresh token (a long string with no spaces)')
  if (!canSeal(env)) throw new Error('this node has no TOKEN_KEY, so it cannot keep a token safely; use "My computer sends it" instead')
  return seal(env, t)
}
export const unsealToken = (env, v) => String(v).startsWith('v1:') ? open(env, v) : String(v)

// snapshot → my event observations (returned: core ingests them for me); guests → people + their scoped observations
export async function ingestSnapshot(ctx, owner, config, snap, { verified }) {
  const L = ctx.log(SOURCE_ID)
  const { me, events } = normalize(snap)
  if (me?.uid) ctx.identities.upsert(owner.id, 'partifulUserId', me.uid, { verified, sourceId: SOURCE_ID })

  const which = WHICH.includes(config?.which) ? config.which : WHICH[0]
  const minShared = which === WHICH[0] ? 2 : which === WHICH[1] ? 1 : Infinity
  const guests = guestsAcross(events)
  const soon = Date.now() - UPCOMING_SLACK_MS
  const observations = (_person, c) => c.raw.events.filter(x => new Date(x.ev.start).getTime() >= soon).map(x => guestObservation(x.ev, x))
  const asC = g => ({
    name: g.name, pictureUrl: g.photo, raw: g, fallbackName: 'Partiful guest',
    ids: [{ kind: 'partifulUserId', value: g.userId }, ...(g.twitter ? [{ kind: 'twitter', value: g.twitter }] : [])],
    note: `on your Partiful guest lists (${g.shared} event${g.shared === 1 ? '' : 's'} together)`,
  })
  const chosen = guests.filter(g => g.shared >= minShared), rest = guests.filter(g => g.shared < minShared)
  const a = await ctx.identities.ingestContacts(owner, chosen.map(asC), { sourceId: SOURCE_ID, observations })
  const b = await ctx.identities.ingestContacts(owner, rest.map(asC), { sourceId: SOURCE_ID, observations, create: false })
  if (a.created.length) L.info(`new people for ${owner.display_name} from Partiful: ${a.created.join(', ')}`)
  L.debug(`${owner.display_name}: ${events.length} events, ${guests.length} guests, ${a.created.length} new, ${a.matched.length + b.matched.length} known`)
  return events.filter(ev => ev.myStatus !== 'unknown').map(eventObservation)
}
