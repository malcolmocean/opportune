// The invite waitlist: while sign-up is invite-only (core/people.js inviteOnly), people with no invite can leave
// their name, email and city. POST /app/waitlist is public; the admin page lists the rows (core/admin.js).
import { limiter } from '../channels/email/index.js'

const LIMIT_IP = [5, 3600e3]   // asks per address per hour
const clip = (v, n) => String(v ?? '').trim().slice(0, n)

export function joinWaitlist(ctx, { name, email, city, note, ip } = {}) {
  email = clip(email, 200).toLowerCase(); city = clip(city, 100); name = clip(name, 100); note = clip(note, 500)
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: 'that doesn\'t look like an email address' }
  if (!city) return { error: 'which city are you in?' }
  const at = new Date().toISOString()
  ctx.db.run(`insert into waitlist (email, name, city, note, ip, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?)
    on conflict(email) do update set name = coalesce(nullif(excluded.name, ''), name), city = excluded.city, note = coalesce(nullif(excluded.note, ''), note), ip = excluded.ip, updated_at = excluded.updated_at`,
    email, name || null, city, note || null, ip || null, at, at)
  return { ok: true }
}

export function mountWaitlist(app, ctx) {
  const L = ctx.log('waitlist')
  app.post('/app/waitlist', (req, res) => {
    const b = req.body || {}
    if (b.website) return res.json({ ok: true })   // the hidden field: only bots fill it
    const ip = (req.get('x-forwarded-for') || '').split(',')[0].trim() || req.ip || 'unknown'
    if (!limiter.allow(`waitlist:${ip}`, ...LIMIT_IP)) return res.status(429).json({ error: 'too many requests; try again later' })
    const r = joinWaitlist(ctx, { ...b, ip })
    if (r.error) return res.status(400).json(r)
    L.info(`waitlist: ${clip(b.name, 100) || '(no name)'} in ${clip(b.city, 100)}`)
    res.json(r)
  })
}
