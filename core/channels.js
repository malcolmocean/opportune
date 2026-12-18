// Where a person's nudges go, and in which order (core/nudges.js asks this module).
//
// Each channel plugin (channels/*) reaches a person through identities of its own kind: fcm tokens, webpush
// subscriptions, whatsapp numbers, telegram ids, emails. A person's preferences live in kv `channels:<personId>`:
//   { order: [channelId...], off: [channelId...], urgentTwo: bool }
// Missing ids fall back to DEFAULT_ORDER's place, so a channel added later slots in without a migration.
//
// Delivery walks the order and stops at the first channel that delivers. An urgent nudge ({ urgent: true }) goes to
// the first two that deliver when the person has urgentTwo on (the default).
//
// SMS: there is no channels/sms yet (2026-12-18: the Twilio number is not carrier-registered). It already has its
// place in DEFAULT_ORDER and a label, so dropping in a channels/sms plugin (send(ctx, person, identity, nudge) over
// the person's verified 'sms' identity, plus ready()) makes it a normal choice with no other change.

export const DEFAULT_ORDER = ['fcm', 'webpush', 'whatsapp', 'telegram', 'sms', 'email']
export const LABELS = {
  fcm: 'opportune app (Android)',
  webpush: 'Notifications in this browser / home-screen app',
  whatsapp: 'WhatsApp',
  telegram: 'Telegram',
  sms: 'Text message (SMS)',
  email: 'Email',
}
const KEY = id => `channels:${id}`

// An urgent nudge may go to two channels. Urgent = a kind in URGENT_KINDS, or an evidence item with urgent: true
// (a trigger marks a time-critical opportunity that way; no new setting needed).
export const URGENT_KINDS = new Set(['messageElevation'])
export const isUrgent = opp => URGENT_KINDS.has(opp?.kind) || (Array.isArray(opp?.evidence) && opp.evidence.some(e => e?.urgent === true))

export function makeChannels(db, ctx) {
  const C = {
    prefs(personId) {
      const v = db.kvGet(KEY(personId)) || {}
      return { order: Array.isArray(v.order) ? v.order : [], off: Array.isArray(v.off) ? v.off : [], urgentTwo: v.urgentTwo !== false }
    },
    // patch: { order?, off?, urgentTwo? }. Unknown ids are dropped. → the saved prefs
    setPrefs(personId, patch = {}) {
      const known = new Set(C.known())
      const cur = C.prefs(personId)
      const clean = a => [...new Set(a.filter(x => typeof x === 'string' && known.has(x)))]
      const next = {
        order: Array.isArray(patch.order) ? clean(patch.order) : cur.order,
        off: Array.isArray(patch.off) ? clean(patch.off) : cur.off,
        urgentTwo: typeof patch.urgentTwo === 'boolean' ? patch.urgentTwo : cur.urgentTwo,
      }
      db.kvSet(KEY(personId), next)
      return next
    },
    // every channel id this node knows: the default order, then any other loaded channel plugin
    known() { return [...new Set([...DEFAULT_ORDER, ...Object.keys(ctx.plugins.channels || {})])] },
    // the person's order: their own choices first, then the rest in DEFAULT_ORDER
    order(personId) {
      const mine = C.prefs(personId).order
      return [...new Set([...mine, ...C.known()])]
    },
    // Is the plugin loaded and configured on this node? → { ready, missing: [env names] }
    status(id) {
      const plugin = ctx.plugins.channels?.[id]
      if (!plugin?.send) return { ready: false, missing: [], absent: true }
      if (typeof plugin.ready !== 'function') return { ready: true, missing: [] }
      const r = plugin.ready(ctx)
      return typeof r === 'object' ? { ready: !!r.ready, missing: r.missing || [] } : { ready: !!r, missing: [] }
    },
    // What delivery will try, in order: [{ id, plugin, identities }] (channels that are on and linked). Readiness is not
    // checked here: a channel that is not set up throws in send() and delivery goes on to the next one.
    // A plugin with `fanout: true` (webpush: one subscription per device) gets every identity; others the newest one.
    targets(personId) {
      const off = new Set(C.prefs(personId).off)
      const ids = ctx.people.identities(personId)
      const out = []
      for (const id of C.order(personId)) {
        const plugin = ctx.plugins.channels?.[id]
        if (off.has(id) || !plugin?.send) continue
        const mine = ids.filter(i => i.channel === id).reverse()   // newest first
        if (!mine.length) continue
        out.push({ id, plugin, identities: plugin.fanout ? mine : mine.slice(0, 1) })
      }
      return out
    },
    // For the Settings screen: every known channel in the person's order with its state.
    overview(personId) {
      const p = C.prefs(personId), off = new Set(p.off)
      const ids = ctx.people.identities(personId)
      return {
        urgentTwo: p.urgentTwo,
        channels: C.order(personId).map(id => {
          const st = C.status(id), plugin = ctx.plugins.channels?.[id]
          const mine = ids.filter(i => i.channel === id)
          return {
            id, name: LABELS[id] || plugin?.name || id,
            ready: st.ready, missing: st.missing, absent: !!st.absent,
            linked: mine.length, on: !off.has(id),
            detail: plugin?.describe?.(ctx, mine) || null,
          }
        }),
      }
    },
  }
  return C
}
