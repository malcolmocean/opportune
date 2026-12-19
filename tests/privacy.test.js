// /privacy: the claims that code can check. The page says that no email address or phone number of a guest or contact
// goes to the AI model (core/llm.js withoutContactDetails: the Judge's input, the agent's view of observations), names
// the contact address (PRIVACY_EMAIL), and carries the Google Limited Use statement. Change the code → change the page.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { readFileSync } from 'node:fs'
import { buildContext } from '../core/context.js'
import { withoutContactDetails } from '../core/llm.js'
import { mountPrivacy } from '../web/privacy.js'
import { SERVICES } from '../core/google.js'

const ROOT = new URL('..', import.meta.url).pathname
const page = readFileSync(`${ROOT}site/privacy.html`, 'utf8')
const text = page.replace(/<style[\s\S]*?<\/style>/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
const EVENT = { title: 'Board games (invite from bob@example.com)', location: 'Bob\'s place', description: 'Bring snacks. Questions: bob@example.com', url: 'https://partiful.com/e/x', provider: 'google', busy: true,
  attendees: [{ name: 'Bob Li', email: 'bob@example.com', rsvp: 'accepted' }, { name: null, email: 'noname@example.com', rsvp: 'needsAction' }] }

test('withoutContactDetails: no email or phone keys, no email address inside text; the rest stays', () => {
  const out = withoutContactDetails({ ...EVENT, host: { name: 'Bob Li', phone: '+14155550100', phones: ['+14155550100'], emails: ['bob@example.com'] }, n: 3, at: null })
  assert.ok(!JSON.stringify(out).includes('example.com') && !JSON.stringify(out).includes('5550100'))
  assert.equal(out.title, 'Board games (invite from [email])')
  assert.deepEqual(out.attendees, [{ name: 'Bob Li', rsvp: 'accepted' }, { name: null, rsvp: 'needsAction' }])
  assert.deepEqual(out.host, { name: 'Bob Li' })
  assert.equal(out.url, 'https://partiful.com/e/x')
  assert.equal(out.n, 3)
  assert.equal(EVENT.attendees[0].email, 'bob@example.com', 'the stored data is not changed')
})

test('the Judge and the agent see events without the guests\' email addresses', async () => {
  const ctx = await buildContext({ ...process.env, ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '' }, { dbPath: ':memory:' })
  const jess = ctx.people.create({ displayName: 'Jess' }); ctx.people.update(jess.id, { onboarding: { step: 'done' } })
  await ctx.observations.ingest(jess.id, 'googleCalendar', [{ kind: 'event', at: new Date(Date.now() + 864e5).toISOString(), dedupeKey: 'cal:e1', data: EVENT }])
  let sent = null
  ctx.llm.enabled = true
  ctx.llm.json = async req => { sent = req; return { verdict: 'suppress', reasoning: 'test' } }
  const opp = { id: 'o1', kind: 'coAttendance', participants: [jess.id], primary: jess.id, summary: 'Bob Li (from your contacts) is going to "Board games" tomorrow.', trigger_id: 'coAttendance', expires_at: null,
    evidence: [{ kind: 'event', title: EVENT.title }, { kind: 'attendee', attendee: EVENT.attendees[0], matchedVia: 'contacts' }] }
  await ctx.judge.decide(ctx.people.get(jess.id), opp)
  const prompt = JSON.stringify(sent)
  assert.match(prompt, /Bob Li/, 'names do go: the nudge needs them')
  assert.match(prompt, /Bring snacks/, 'so does the description, as /privacy says')
  assert.ok(!prompt.includes('example.com'), 'no email address reaches the Judge')

  const tool = ctx.agent.tools(ctx.people.get(jess.id)).find(t => t.name === 'my_recent_observations')
  const seen = JSON.stringify(await tool.run({ hours: 24 * 30 }))
  assert.match(seen, /Board games/)
  assert.ok(!seen.includes('example.com'), 'no email address reaches the agent\'s model')
})

test('/privacy and /privacy.html: PRIVACY_EMAIL is the contact address everywhere; unset → privacy@opportune.club', async () => {
  const serve = async env => {
    const app = express(); mountPrivacy(app, env, { root: `${ROOT}site` })
    const srv = await new Promise(r => { const s = app.listen(0, () => r(s)) })
    try { return await Promise.all(['/privacy', '/privacy.html'].map(async p => { const r = await fetch(`http://127.0.0.1:${srv.address().port}${p}`); return { status: r.status, type: r.headers.get('content-type'), body: await r.text() } })) } finally { srv.close() }
  }
  for (const r of await serve({})) {
    assert.equal(r.status, 200); assert.match(r.type, /text\/html/)
    assert.match(r.body, /mailto:privacy@opportune\.club/)
  }
  for (const r of await serve({ PRIVACY_EMAIL: ' data@example.org ' })) {
    assert.match(r.body, /mailto:data@example\.org/)
    assert.ok(!r.body.includes('privacy@opportune.club'))
  }
})

test('the page carries what Google\'s review looks for, and matches the scopes the code asks for', () => {
  assert.match(text, /will adhere to the Google API Services User Data Policy , including the Limited Use requirements/)
  assert.match(text, /not used to develop, improve or train AI or machine-learning models/)
  assert.match(text, /does not sell Google data/)
  assert.match(text, /never used for ads/)
  assert.match(text, /What goes to Anthropic's Claude, and why/)
  assert.match(text, /How to delete/)
  // read and write, as the scopes say: Calendar and Contacts write on a tap, Gmail is read only
  assert.equal(SERVICES.calendar.access, 'read and write'); assert.match(text, /only when you tap "Add to Google Calendar"/)
  // Calendar asks for the narrow scopes, and the page says which rights that is (and which it is not)
  assert.deepEqual(SERVICES.calendar.scopes.map(x => x.split('/auth/')[1]), ['calendar.events.readonly', 'calendar.events.owned', 'calendar.calendarlist.readonly'])
  assert.match(text, /to see the events on your calendars, to see the list of your calendars, and to add events on the calendars that you own/)
  assert.match(text, /does not ask for the right to change events on calendars that other people share with you/)
  assert.equal(SERVICES.contacts.access, 'read and write'); assert.match(text, /Only when you tap "Save to my Google contacts"/)
  assert.equal(SERVICES.gmail.access, 'read only'); assert.match(text, /never sends, deletes, labels or changes your mail/)
  assert.deepEqual(SERVICES.gmail.scopes, ['https://www.googleapis.com/auth/gmail.readonly'])
})
