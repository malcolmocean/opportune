import { EventEmitter } from 'node:events'
import { openDb } from './db.js'
import { loadPlugins } from './plugins.js'
import { makePeople } from './people.js'
import { makeCircles } from './circles.js'
import { makeIdentities } from './identities.js'
import { makeHouseholds } from './households.js'
import { makeLinks } from './links.js'
import { makeTraces } from './traces.js'
import { makeObservations } from './observations.js'
import { makeOpportunities } from './opportunities.js'
import { makeJudge } from './judge.js'
import { makeNudges } from './nudges.js'
import { makeChannels } from './channels.js'
import { makeQuery } from './query.js'
import { makeFederation } from './federation.js'
import { makeAgent } from './agent.js'
import { makeBlocks } from './blocks.js'
import { makeSources } from './sources.js'
import { makeDigest, settingsHint } from './cron.js'
import { makeLlm } from './llm.js'
import { makeGoogle } from './google.js'
import { makeErase } from './erase.js'
import { log } from './log.js'
import * as geo from './geo.js'

// Everything a plugin gets: ctx.db, ctx.people, ctx.identities, ctx.circles, ctx.households, ctx.blocks, ctx.links, ctx.traces, ctx.google, ctx.erase, ctx.observations, ctx.query, ctx.llm, ctx.nudges, ctx.channels, ctx.geo, ctx.log(...)
export async function buildContext(env = process.env, { dbPath } = {}) {
  const db = openDb(dbPath)
  const ctx = { db, env, events: new EventEmitter(), log, geo }
  ctx.plugins = await loadPlugins()
  ctx.llm = makeLlm(env, db)
  ctx.circles = makeCircles(db)
  ctx.circles.migrate()   // once: want_more → Seek out / Happy to see
  ctx.circles.migrateKinds()   // once: 'dropin' opportunities and overrides → 'porchlight'; call me's starter defaults
  ctx.identities = makeIdentities(db, ctx)   // uses ctx.people and ctx.nudges lazily
  ctx.people = makePeople(db, env, ctx.events, ctx.circles, ctx.identities)
  ctx.households = makeHouseholds(db, ctx)   // people who share one porchlight
  ctx.links = makeLinks(db, ctx)   // "link your accounts?" after a shadow merged by an email/phone match
  ctx.traces = makeTraces(db)   // full traces of LLM steps (the home summary)
  ctx.identities.migrate()   // once: mapsSharing's kv google-id map → identities
  ctx.identities.scopeObservations()   // once: older owner-sourced observations get their owner_id
  ctx.observations = makeObservations(db, ctx)
  ctx.opportunities = makeOpportunities(db, ctx)
  ctx.judge = makeJudge(db, ctx)
  ctx.channels = makeChannels(db, ctx)   // which channels reach a person, in their order (core/channels.js)
  ctx.nudges = makeNudges(db, ctx)
  ctx.query = makeQuery(db, ctx)
  ctx.federation = makeFederation(db, ctx)
  ctx.blocks = makeBlocks(db, ctx)   // scheduled porchlight / call me blocks; cron starts them
  ctx.agent = makeAgent(db, ctx)
  ctx.sources = makeSources(db, ctx)
  ctx.digest = makeDigest(db, ctx)
  ctx.google = makeGoogle(ctx)   // OAuth + tokens for the Google sources and Google sign-in
  ctx.erase = makeErase(db, ctx)   // delete a person from this node; the derived rows of a source on Disconnect
  ctx.events.on('federation:suggest', async ({ from, to, suggest, kind, why }) => {
    if (!to || to.remote || to.onboarding?.step !== 'done' || !suggest) return
    const key = `suggested:${to.id}:${suggest.plugin || kind}`
    if (db.kvGet(key) > Date.now() - 7 * 864e5) return
    db.kvSet(key, Date.now())
    const srcId = (suggest.plugin || '').split('/')[1]
    const src = ctx.plugins.sources[srcId]
    const how = src ? `Connect "${src.name}" ${await settingsHint(ctx, to.id, '/sources')}.` : suggest.repo ? `Your node doesn't have it yet: ${suggest.repo}` : (suggest.setup || '')
    await ctx.nudges.send(to.id, { text: `${why || `A friend's agent asked about ${kind}`}, but I couldn't answer: ${suggest.setup || 'missing data'}. ${how}`, actions: [{ key: 'no', label: 'Not now' }] })
  })
  for (const p of [...Object.values(ctx.plugins.sources), ...Object.values(ctx.plugins.triggers), ...Object.values(ctx.plugins.queries)]) {
    if (p.init) await p.init(ctx)
  }
  return ctx
}
