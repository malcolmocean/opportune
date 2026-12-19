import { eventsFromMessages, DEFAULT_SINCE_DAYS } from '../gmailRsvp/index.js'

// Event emails through the Gmail API with the person's Google account (core/google.js), read only (gmail.readonly).
// The same mail and the same parsers as sources/gmailRsvp (which uses an app password over IMAP and stays as the
// fallback): Partiful, Luma, Eventbrite and calendar invitations → `event` observations with guest lists.
// Only the matching mails are fetched; nothing is sent, labelled or deleted.
// `service: 'gmail'` picks the OAuth client: Gmail's own (GOOGLE_GMAIL_CLIENT_ID) when the node has one, else the main one.

const API = 'https://gmail.googleapis.com/gmail/v1/users/me'
const MAX_MESSAGES_PER_POLL = 300
// Gmail search syntax for gmailRsvp's SENDER_FILTERS; {a b} means a OR b
export const QUERY = '{from:partiful.com from:lu.ma from:luma.com from:eventbrite from:calendar-notification@google.com subject:"Invitation:" subject:"Updated invitation"}'

export default {
  id: 'googleGmail',
  google: 'gmail',
  name: 'Gmail event emails',
  description: 'Reads only Partiful, Luma, Eventbrite and calendar invitation emails, so events and guest lists (friends not on opportune too) feed co-attendance and plans. Read only: never sends or changes mail.',
  repo: 'https://github.com/malcolmocean/opportune/tree/main/sources/googleGmail',
  kinds: ['event'],
  intervalMin: 20,
  setup: [],

  async poll(ctx, person, config, lastPollIso) {
    const sinceDays = +config?.since > 0 ? +config.since : DEFAULT_SINCE_DAYS
    // overlap the previous poll by a day; dedupeKey absorbs repeats
    const since = lastPollIso ? new Date(new Date(lastPollIso).getTime() - 864e5) : new Date(Date.now() - sinceDays * 864e5)
    const q = `${QUERY} after:${Math.floor(since.getTime() / 1000)}`
    const ids = []
    let pageToken
    do {
      const r = await ctx.google.api(person.id, `${API}/messages`, { service: 'gmail', query: { q, maxResults: 100, pageToken } })
      for (const m of r?.messages || []) ids.push(m.id)
      pageToken = r?.nextPageToken
    } while (pageToken && ids.length < MAX_MESSAGES_PER_POLL)
    const raws = []
    for (const id of ids.slice(0, MAX_MESSAGES_PER_POLL)) {
      const m = await ctx.google.api(person.id, `${API}/messages/${encodeURIComponent(id)}`, { service: 'gmail', query: { format: 'raw' } })
      if (m?.raw) raws.push(Buffer.from(m.raw, 'base64url'))
    }
    const selfEmail = ctx.google.account(person.id, ctx.google.clientOf('gmail'))?.email || null
    return eventsFromMessages(ctx, person, raws, { selfEmail, sourceId: 'googleGmail' })
  },
}
