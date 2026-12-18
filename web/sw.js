// opportune's service worker (channels/webpush). It only shows pushes and opens the app on a tap.
// It holds no token: a tap on an action button opens /app?nudge=<id>&act=<key>, and the app answers the nudge.
// Served at /sw.js (web/routes.js) so its scope covers /app.

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()))

self.addEventListener('push', e => {
  let d = {}
  try { d = e.data ? e.data.json() : {} } catch { d = { body: e.data ? e.data.text() : '' } }
  const url = d.url || '/app#nudges'
  e.waitUntil(self.registration.showNotification(d.title || 'opportune', {
    body: d.body || '',
    icon: '/web/icon.png',
    badge: '/web/favicon-32.png',
    tag: d.nudgeId || undefined,
    data: { url, nudgeId: d.nudgeId || null },
    actions: Array.isArray(d.actions) ? d.actions : [],
  }))
})

self.addEventListener('notificationclick', e => {
  e.notification.close()
  const data = e.notification.data || {}
  let url = new URL(data.url || '/app#nudges', self.location.origin)
  if (e.action && data.nudgeId) url.searchParams.set('act', e.action)
  url = url.href
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const app = wins.find(w => new URL(w.url).pathname.startsWith('/app'))
    if (app) { await app.focus(); return app.navigate ? app.navigate(url) : null }
    return self.clients.openWindow(url)
  })())
})
