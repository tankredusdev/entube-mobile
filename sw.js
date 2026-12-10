'use strict'
// EnTube Mobile publié en HTTPS (cahier v1.8 § 19.3) : publié sous le nom `sw.js` à côté de la page.
// - L'enveloppe de l'application est gardée : elle s'ouvre vite, et même sans réseau (copies hors connexion).
// - Les requêtes des éléments `<audio>`/`<video>` et des sous-titres (`t/api/v1/…`, plages comprises) sont
//   confiées à la page, qui tient la liaison WebRTC avec le PC ; la réponse revient ici, morceau par morceau.
//   Rien de ce qui vient du PC n'est gardé.
const VERSION = 'entube-porte-2.55.14-b02f1ac1eb99'
const BASE = self.registration.scope.replace(location.origin, '')
const TUNNEL = BASE + 't/'
const ENVELOPPE = ['', 'index.html', 'app.js', 'app.css', 'porte.js', 'entube_porte.js', 'entube_porte_bg.wasm', 'textes.json', 'manifest.webmanifest', 'icone.svg', 'icone-256.png', 'icone-192.png', 'icone-512.png', 'apple-touch-icon.png'].map((f) => BASE + f)

self.addEventListener('install', (ev) => {
  ev.waitUntil(caches.open(VERSION).then((c) => c.addAll(ENVELOPPE)).then(() => self.skipWaiting()))
})

self.addEventListener('activate', (ev) => {
  ev.waitUntil(caches.keys().then((l) => Promise.all(l.filter((k) => k.startsWith('entube-porte-') && k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()))
})

async function parLaPage(ev, u) {
  let client = ev.clientId ? await self.clients.get(ev.clientId) : null
  if (!client) client = (await self.clients.matchAll({ type: 'window' }))[0]
  if (!client) return new Response(null, { status: 503 })
  const canal = new MessageChannel()
  const entetes = [...ev.request.headers].filter(([k]) => /^(range|accept|authorization)$/i.test(k))
  return new Promise((ok) => {
    let ctrl = null
    canal.port1.onmessage = (m) => {
      const d = m.data
      if (!ctrl) {
        const corps = new ReadableStream({ start: (c) => { ctrl = c }, cancel: () => canal.port1.postMessage('stop') })
        const vide = d.statut === 204 || d.statut === 304 || ev.request.method === 'HEAD'
        ok(new Response(vide ? null : corps, { status: d.statut, headers: d.entetes }))
        return
      }
      if (d === 'fin') { try { ctrl.close() } catch (e) { /* déjà */ } return }
      try { ctrl.enqueue(new Uint8Array(d)) } catch (e) { /* lecture arrêtée */ }
    }
    client.postMessage({ type: 'entube-requete', methode: ev.request.method, cible: u.pathname.slice(TUNNEL.length - 1) + u.search, entetes }, [canal.port2])
  })
}

self.addEventListener('fetch', (ev) => {
  const u = new URL(ev.request.url)
  if (u.origin !== self.location.origin) return
  if (u.pathname.startsWith(TUNNEL)) return ev.respondWith(parLaPage(ev, u))
  if (ev.request.method !== 'GET' || !ENVELOPPE.includes(u.pathname)) return
  // Le réseau d'abord (une nouvelle version se voit tout de suite), l'enveloppe gardée sinon.
  ev.respondWith(
    fetch(ev.request)
      .then((r) => {
        if (r.ok) {
          const copie = r.clone()
          caches.open(VERSION).then((c) => c.put(u.pathname, copie))
        }
        return r
      })
      .catch(() => caches.match(u.pathname).then((r) => r || Response.error()))
  )
})

// Une notification du PC (Web Push), application fermée : montrée telle quelle ; la toucher ouvre la conversation ou le hub.
self.addEventListener('push', (ev) => {
  let d = {}
  try { d = ev.data.json() } catch (e) { /* sans texte */ }
  ev.waitUntil(self.registration.showNotification(d.titre || 'EnTube', { body: d.corps || '', tag: d.ou || undefined, renotify: !!d.ou, icon: 'icone-192.png', badge: 'icone-192.png', data: { ou: d.ou || '' } }))
})
self.addEventListener('notificationclick', (ev) => {
  ev.notification.close()
  const ou = (ev.notification.data && ev.notification.data.ou) || ''
  ev.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (l) => {
    const c = l.find((x) => x.url.startsWith(self.registration.scope))
    if (!c) return self.clients.openWindow(self.registration.scope + (ou ? '#o=' + encodeURIComponent(ou) : ''))
    await c.focus().catch(() => null)
    c.postMessage({ type: 'entube-ouvrir', ou })
  }))
})
