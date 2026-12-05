// EnTube Mobile hors de la maison (cahier v1.8 § 19.3) : la page vient d'une vraie adresse en HTTPS et parle au
// PC par une liaison WebRTC directe — réseau local à la maison, Internet dehors. Aucun certificat à installer.
//
// - La mise en relation : l'offre WebRTC part au PC par les relais iroh (module `entube_porte`), chiffrée
//   jusqu'à la clé du PC donnée par le QR d'association ; la réponse porte l'empreinte DTLS du PC.
// - Ensuite, chaque requête de l'application (`/api/v1/…`) passe par un canal de données à elle : la même
//   requête HTTP, relayée telle quelle par le PC vers son serveur mobile. Jeton, droits et retrait ne changent pas.
// - Les éléments `<audio>`/`<video>` ne passent pas par `fetch` : le service worker (`sw.js` de la page publiée)
//   reçoit leurs requêtes (`t/api/v1/media/…`, plages comprises) et les confie à cette page.
// Aucun relais ne porte les fichiers : si aucun chemin direct ne passe, la page le dit et garde ses copies.
'use strict'
;(() => {
  const CLE_PC = 'entube.pc'
  const CLE_TEXTES = 'entube.textes'
  const BASE = location.pathname.replace(/[^/]*$/, '')
  const TUNNEL = BASE + 't'
  const STUN = ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478']
  const origFetch = window.fetch.bind(window)
  // L'iPhone (et l'iPad) : son lecteur ne lit pas de façon sûre un flux reconstitué par le service worker
  // (essai réel du 29 nov. : « impossible de lire », MP3 compris). Le média y vient en entier par la liaison.
  const surIos = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  // Au-delà, un fichier entier en mémoire ferait tomber la page : « Télécharger sur ce téléphone » le range sur le disque.
  const ENTIER_MAX = 1.5e9
  // Les morceaux venus en entier se gardent sur le téléphone (5 déc. : « le morceau se retélécharge à chaque
  // lecture ») : réécouter ne repasse plus par la liaison. Rangés par élément et empreinte du fichier (taille, date :
  // un fichier changé sur le PC revient), les moins récemment écoutés partent au-delà de `ECOUTE_MAX`.
  const ECOUTE = 'entube-ecoute'
  const CLE_ECOUTE = 'entube.ecoute'
  const ECOUTE_MAX = 600e6
  const ECOUTE_FICHIER_MAX = 150e6
  const OrigEventSource = window.EventSource

  // Le PC de ce téléphone : son identité de mise en relation et son relais (QR : #a=…&p=…&r=…).
  const lire = () => { try { return JSON.parse(localStorage.getItem(CLE_PC) || 'null') } catch (e) { return null } }
  const garder = (pc) => { try { localStorage.setItem(CLE_PC, JSON.stringify(pc)) } catch (e) { /* pour cette visite */ } }
  let pc = null
  let lien = null
  let chemin = null
  let pcConnu = lire()
  // « https://relais.exemple. » → « https://relais.exemple » : le point final d'un nom complet gêne Safari.
  const sansPoint = (r) => (typeof r === 'string' ? r.replace(/^(https?:\/\/[^/:]+)\.(?=[:/]|$)/, '$1') : r)
  // L'adresse du PC sur le réseau de la maison : seulement http(s) vers une adresse privée.
  const localPropre = (l) => (typeof l === 'string' && /^https?:\/\/(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)[0-9.]+(:\d{1,5})?\/$/.test(l) ? l : null)
  const noter = (ancre) => {
    const p = (ancre.match(/[#&]p=([0-9a-f]{64})/) || [])[1]
    const r = (ancre.match(/[#&]r=([^&]+)/) || [])[1]
    const l = (ancre.match(/[#&]l=([^&]+)/) || [])[1]
    if (!p) return
    const autre = !pcConnu || pcConnu.noeud !== p
    pcConnu = { ...(autre ? {} : pcConnu), noeud: p, relais: sansPoint(r ? decodeURIComponent(r) : (autre ? null : pcConnu.relais)) }
    if (l) pcConnu.local = localPropre(decodeURIComponent(l))
    garder(pcConnu)
    if (autre && pc) { try { pc.close() } catch (e) { /* déjà */ } pc = null; lien = null }
  }
  noter(location.hash)
  window.addEventListener('hashchange', () => noter(location.hash))

  let module = null
  const wasm = async () => {
    if (!module) {
      const m = await import('./entube_porte.js')
      await m.default()
      module = m
    }
    return module
  }

  const abonnes = new Set()
  const prevenir = () => abonnes.forEach((f) => { try { f() } catch (e) { /* rien */ } })

  let etape = null
  const ecouteurs = new Set()
  const passer = (e) => { etape = e; ecouteurs.forEach((f) => { try { f(e) } catch (x) { /* rien */ } }) }

  const attendre = (p, ms, message) => Promise.race([p, new Promise((_, non) => setTimeout(() => non(new Error(message)), ms))])

  async function relier() {
    if (!pcConnu || !pcConnu.noeud) throw new TypeError('Aucun PC associé.')
    const conn = new RTCPeerConnection({ iceServers: [{ urls: STUN }] })
    // Un premier canal : l'association SCTP s'établit avec la liaison, les requêtes n'attendent pas.
    const veille = conn.createDataChannel('veille')
    await conn.setLocalDescription(await conn.createOffer())
    // Tous les candidats dans l'offre (un seul aller-retour par les relais), 3 s au plus.
    await attendre(new Promise((ok) => {
      if (conn.iceGatheringState === 'complete') return ok()
      conn.addEventListener('icegatheringstatechange', () => { if (conn.iceGatheringState === 'complete') ok() })
    }), 3000, '').catch(() => null)
    passer('relais')
    const m = await wasm()
    const message = JSON.stringify({ v: 1, offre: conn.localDescription.sdp })
    const relais = [pcConnu.relais, ...m.relais_connus()].map(sansPoint).filter((x, i, l) => x && l.indexOf(x) === i)
    let reponse = null
    let erreur = null
    for (const [k, r] of relais.entries()) {
      // Le relais connu du PC n'a rien donné : EnTube est peut-être fermé. Le Veilleur est prévenu
      // tout de suite (en parallèle), sans attendre les autres relais.
      if (k === 1) { reveiller(m); if (pcConnu.veilleur) passer('reveil') }
      try {
        const rep = JSON.parse(await attendre(m.signaler(pcConnu.noeud, r, message), k === 0 ? 8000 : 5000, 'Relais muet.'))
        if (rep.reponse) {
          reponse = rep.reponse
          if (r !== pcConnu.relais) { pcConnu.relais = r; garder(pcConnu) }
          break
        }
        erreur = new Error(rep.erreur || 'Le PC a refusé.')
        break
      } catch (e) { erreur = e }
    }
    if (!reponse) {
      conn.close()
      reveiller(m)
      passer('echec')
      throw new TypeError(texte('porte.echecRelais', 'Le PC ne répond pas à la mise en relation (EnTube fermé, ou sans Internet).'))
    }
    passer('liaison')
    await conn.setRemoteDescription({ type: 'answer', sdp: reponse })
    await attendre(new Promise((ok, non) => {
      if (veille.readyState === 'open') return ok()
      veille.onopen = ok
      conn.addEventListener('connectionstatechange', () => { if (conn.connectionState === 'failed') non(new Error('')) })
    }), 15000, '').catch(() => {
      conn.close()
      passer('echec')
      throw new TypeError(texte('porte.echecLiaison', 'Le PC a répondu, mais la liaison directe ne passe pas (pare-feu ou réseau).'))
    })
    conn.addEventListener('connectionstatechange', () => {
      if (['failed', 'closed', 'disconnected'].includes(conn.connectionState) && pc === conn) {
        pc = null
        lien = null
        chemin = null
        try { conn.close() } catch (e) { /* déjà */ }
        prevenir()
      }
    })
    pc = conn
    chemin = null
    reveil = null
    passer('relie')
    prevenir()
    // Ce que le PC dit de lui (relais actuel, Veilleur) : gardé pour la prochaine fois.
    setTimeout(majDuPc, 0)
    return conn
  }

  const jetonGarde = () => { try { return localStorage.getItem('entube.jeton') } catch (e) { return null } }
  async function majDuPc() {
    const j = jetonGarde()
    if (!j || !pcConnu) return
    try {
      const r = await requete('GET', '/api/v1/distance', new Headers({ Accept: 'application/json', Authorization: 'Bearer ' + j }), null)
      if (r.statut !== 200) return
      const d = await new Response(r.corps).json()
      if (d.relais) pcConnu.relais = d.relais
      pcConnu.veilleur = d.veilleur && d.veilleur.noeud ? { noeud: d.veilleur.noeud, relais: d.veilleur.relais || null } : null
      garder(pcConnu)
      // Le PC voit d'où vient le téléphone : c'est lui qui dit « maison » ou « distance ».
      if (d.chemin === 'maison' || d.chemin === 'distance') chemin = d.chemin
    } catch (e) { /* la prochaine fois */ }
  }

  // EnTube fermé sur le PC : le Veilleur de ce PC l'ouvre en arrière-plan (§ 19.3), pour un téléphone
  // associé qui a la télécommande. Une demande par minute au plus ; l'application réessaie d'elle-même.
  let reveilA = 0
  let reveilEnCours = false
  async function reveiller(m) {
    const v = pcConnu && pcConnu.veilleur
    const j = jetonGarde()
    if (!v || !j || reveilEnCours || Date.now() - reveilA < 60000) return
    reveilEnCours = true
    reveilA = Date.now()
    try {
      const relais = [v.relais, ...m.relais_connus()].map(sansPoint).filter((x, i, l) => x && l.indexOf(x) === i)
      for (const r of relais) {
        try {
          const rep = JSON.parse(await attendre(m.signaler(v.noeud, r, JSON.stringify({ v: 1, reveil: j })), 12000, ''))
          reveil = rep.lance ? 'lance' : 'refuse'
          prevenir()
          break
        } catch (e) { /* relais suivant */ }
      }
    } finally { reveilEnCours = false }
  }
  let reveil = null
  const relie = () => {
    if (pc && pc.connectionState === 'connected') return Promise.resolve(pc)
    if (!lien) lien = relier().catch((e) => { lien = null; throw e })
    return lien
  }

  // Même réseau : une adresse IPv4 privée en face, ou deux adresses IPv6 du même préfixe /64.
  const prefixe64 = (ip) => {
    if (!ip || !ip.includes(':')) return null
    const [g, d] = ip.split('::')
    const a = g ? g.split(':') : []
    const b = d !== undefined ? (d ? d.split(':') : []) : []
    const tout = d !== undefined ? [...a, ...Array(8 - a.length - b.length).fill('0'), ...b] : a
    return tout.slice(0, 4).map((x) => parseInt(x || '0', 16)).join(':')
  }
  const memeReseau = (moi, lui) => {
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.)/.test(lui)) return true
    if (/^(fd|fe80)/i.test(lui)) return true
    const p = prefixe64(lui)
    return !!p && p === prefixe64(moi)
  }
  // « À la maison » (adresse privée des deux côtés) ou « À distance », d'après la paire de candidats choisie.
  async function quelChemin() {
    if (chemin || !pc) return chemin
    if (jetonGarde()) {
      await majDuPc()
      if (chemin) return chemin
    }
    try {
      const st = await pc.getStats()
      let paire = null
      st.forEach((x) => { if (x.type === 'transport' && x.selectedCandidatePairId) paire = st.get(x.selectedCandidatePairId) })
      if (!paire) st.forEach((x) => { if (x.type === 'candidate-pair' && x.nominated && x.state === 'succeeded') paire = x })
      const dist = paire && st.get(paire.remoteCandidateId)
      const ici = paire && st.get(paire.localCandidateId)
      const ip = dist && (dist.address || dist.ip || '')
      const moi = ici && (ici.address || ici.ip || '')
      chemin = ip ? (memeReseau(moi, ip) ? 'maison' : 'distance') : null
    } catch (e) { chemin = null }
    return chemin
  }

  const coder = new TextEncoder()
  const fin = (a) => { for (let i = 3; i < a.length; i++) if (a[i] === 10 && a[i - 1] === 13 && a[i - 2] === 10 && a[i - 3] === 13) return i + 1; return -1 }

  /** Une requête HTTP par un canal de données à elle ; rend { statut, entetes, corps (flux) }. */
  async function requete(methode, cible, entetes, corps) {
    const conn = await relie()
    const dc = conn.createDataChannel('h')
    dc.binaryType = 'arraybuffer'
    await attendre(new Promise((ok, non) => { dc.onopen = ok; dc.onerror = non }), 10000, 'Canal fermé.').catch(() => { throw new TypeError('PC injoignable.') })
    const corpsOctets = corps ? (typeof corps === 'string' ? coder.encode(corps) : new Uint8Array(corps)) : new Uint8Array(0)
    let tete = methode + ' ' + cible + ' HTTP/1.1\r\nHost: entube\r\nConnection: close\r\n'
    for (const [k, v] of entetes) if (!/^(host|connection|content-length|origin|cookie)$/i.test(k)) tete += k + ': ' + v + '\r\n'
    tete += 'Content-Length: ' + corpsOctets.length + '\r\n\r\n'
    const t = coder.encode(tete)
    const paquet = new Uint8Array(t.length + corpsOctets.length)
    paquet.set(t)
    paquet.set(corpsOctets, t.length)
    dc.send(paquet)
    return new Promise((ok, non) => {
      let debut = new Uint8Array(0)
      let ctrl = null
      let reste = Infinity
      const fermer = () => { try { dc.close() } catch (e) { /* déjà */ } }
      const corpsFlux = new ReadableStream({ start: (c) => { ctrl = c }, cancel: fermer })
      dc.onmessage = (ev) => {
        const b = new Uint8Array(ev.data)
        if (debut) {
          const tout = new Uint8Array(debut.length + b.length)
          tout.set(debut)
          tout.set(b, debut.length)
          const i = fin(tout)
          if (i < 0) { debut = tout; return }
          const lignes = new TextDecoder().decode(tout.slice(0, i - 4)).split('\r\n')
          const statut = parseInt(lignes[0].split(' ')[1], 10) || 502
          const h = new Headers()
          for (const l of lignes.slice(1)) { const k = l.indexOf(':'); if (k > 0) { try { h.append(l.slice(0, k).trim(), l.slice(k + 1).trim()) } catch (e) { /* en-tête refusé */ } } }
          const lg = h.get('content-length')
          reste = lg === null ? Infinity : parseInt(lg, 10)
          debut = null
          ok({ statut, entetes: h, corps: corpsFlux })
          const suite = tout.slice(i)
          if (suite.length) { ctrl.enqueue(suite); reste -= suite.length }
        } else {
          ctrl.enqueue(b)
          reste -= b.length
        }
        if (reste <= 0) { try { ctrl.close() } catch (e) { /* déjà */ } fermer() }
      }
      dc.onclose = () => {
        if (debut) return non(new TypeError('PC injoignable.'))
        try { ctrl.close() } catch (e) { /* déjà */ }
      }
    })
  }

  const versLeTunnel = (u) => u.origin === location.origin && (u.pathname.startsWith('/api/v1/') || u.pathname.startsWith(TUNNEL + '/api/v1/'))
  const cibleDe = (u) => (u.pathname.startsWith(TUNNEL) ? u.pathname.slice(TUNNEL.length) : u.pathname) + u.search
  // Les adresses de lecture rendues par le PC, mises sous la page (le service worker les reçoit).
  const sousLaPage = (j) => {
    if (j && typeof j.url === 'string' && j.url.startsWith('/api/v1/')) j.url = TUNNEL + j.url
    if (j && Array.isArray(j.soustitres)) for (const s of j.soustitres) if (s && typeof s.url === 'string' && s.url.startsWith('/api/v1/')) s.url = TUNNEL + s.url
    return j
  }
  // Un texte de l'interface, avant que l'application ait les siens (repli en français).
  const texte = (k, defaut) => {
    const t = textesGardes() || {}
    return (t.textes && t.textes['ui.mobile.' + k]) || (textesPublies && (textesPublies.fr || {})['ui.mobile.' + k]) || defaut
  }
  const textesGardes = () => { try { return JSON.parse(localStorage.getItem(CLE_TEXTES) || 'null') } catch (e) { return null } }
  let textesPublies = null
  const textesDeLaPage = async (langue) => {
    if (!textesPublies) textesPublies = await origFetch(BASE + 'textes.json').then((r) => r.json()).catch(() => ({}))
    const l = langue || (navigator.language || 'fr').slice(0, 2)
    return { langue: textesPublies[l] ? l : 'fr', textes: textesPublies[l] || textesPublies.fr || {} }
  }

  window.fetch = async (entree, init) => {
    const req = entree instanceof Request ? entree : null
    const u = new URL(req ? req.url : String(entree), location.href)
    if (!versLeTunnel(u)) return origFetch(entree, init)
    const o = init || {}
    const methode = (o.method || (req && req.method) || 'GET').toUpperCase()
    const entetes = new Headers(o.headers || (req && req.headers) || {})
    const cible = cibleDe(u)
    // Les textes : ceux publiés avec la page, et par-dessus ceux du PC (gardés, dans sa langue). Un PC d'une
    // version plus ancienne que la page n'a pas les textes nouveaux : ceux de la page les complètent (retour du
    // 1er déc. : « molette.musique » affiché tel quel).
    if (cible === '/api/v1/textes') {
      const pc = textesGardes()
      const page = await textesDeLaPage(pc && pc.langue)
      const j = pc && pc.textes ? { langue: pc.langue || page.langue, textes: { ...page.textes, ...pc.textes } } : page
      // Ceux du PC (sa langue, ses textes à jour), pour la prochaine fois — sans faire attendre l'écran.
      if (pcConnu) requete('GET', cible, entetes, null).then((r) => new Response(r.corps).json()).then((x) => {
        try { localStorage.setItem(CLE_TEXTES, JSON.stringify(x)) } catch (e) { /* plein */ }
      }).catch(() => null)
      return new Response(JSON.stringify(j), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    // Le cookie d'association n'existe pas ici : le jeton gardé par la page suffit.
    if (cible === '/api/v1/reprendre' || cible === '/api/v1/garder') return new Response('{}', { status: cible === '/api/v1/garder' ? 200 : 401, headers: { 'Content-Type': 'application/json' } })
    const r = await requete(methode, cible, entetes, o.body !== undefined && o.body !== null ? o.body : null)
    const sansCorps = r.statut === 204 || r.statut === 304 || methode === 'HEAD'
    if (methode === 'POST' && /^\/api\/v1\/media\//.test(cible) && r.statut === 200) {
      const j = sousLaPage(await new Response(r.corps).json())
      // Sans service worker (refusé par le navigateur), ou sur iPhone : le média vient en entier par la liaison,
      // puis se lit ici. Trop gros pour la mémoire : `trop`, et l'adresse du service worker reste (s'il y en a un).
      // Un film entier en mémoire attendrait tout le fichier : sur iPhone, seulement le son.
      if (((surIos && j.genre !== 'video') || !(navigator.serviceWorker && navigator.serviceWorker.controller)) && typeof j.url === 'string' && j.url.startsWith(TUNNEL)) {
        // Déjà écouté (même fichier sur le PC) : la copie gardée, sans rien demander à la liaison.
        const cle = j.empreinte ? cleEcoute(cible, j.empreinte) : null
        let b = cle ? await ecouteGardee(cle) : null
        if (!b) {
          b = await blobEntier(j.url).catch(() => null)
          if (b && cle) garderEcoute(cle, cible, b)
        }
        if (b) j.url = URL.createObjectURL(b)
        else j.trop = true
        for (const st of j.soustitres || []) {
          if (typeof st.url !== 'string' || !st.url.startsWith(TUNNEL)) continue
          const x = await requete('GET', st.url.slice(TUNNEL.length), new Headers(), null).catch(() => null)
          if (x && x.statut === 200) st.url = URL.createObjectURL(await new Response(x.corps).blob())
        }
      }
      return new Response(JSON.stringify(j), { status: 200, headers: r.entetes })
    }
    return new Response(sansCorps ? null : r.corps, { status: r.statut, headers: r.entetes })
  }

  // ── Les morceaux gardés (voir `ECOUTE`) ──
  const indexEcoute = () => { try { return JSON.parse(localStorage.getItem(CLE_ECOUTE) || '[]') } catch (e) { return [] } }
  const garderIndexEcoute = (l) => { try { localStorage.setItem(CLE_ECOUTE, JSON.stringify(l)) } catch (e) { /* plein */ } }
  // Une adresse de la page qui ne se demande jamais au réseau : seulement une clé du cache.
  const cleEcoute = (cible, empreinte) => new URL(BASE + 'ecoute' + cible.split('?')[0] + '?v=' + encodeURIComponent(empreinte), location.origin).href
  /** Le morceau gardé pour cette clé (et marqué écouté), ou `null`. */
  async function ecouteGardee(cle) {
    if (!window.caches) return null
    try {
      const r = await (await caches.open(ECOUTE)).match(cle)
      if (!r) return null
      const b = await r.blob()
      const l = indexEcoute()
      const e = l.find((x) => x.cle === cle)
      if (e) { e.vu = Date.now(); garderIndexEcoute(l) }
      return b.size ? b : null
    } catch (e) { return null }
  }
  /** Garde un morceau venu en entier ; l'ancienne version du même élément et les plus anciens au-delà de la place partent. */
  async function garderEcoute(cle, cible, b) {
    if (!window.caches || !b.size || b.size > ECOUTE_FICHIER_MAX) return
    const base = cible.split('?')[0]
    try {
      const c = await caches.open(ECOUTE)
      const l = indexEcoute().sort((x, y) => y.vu - x.vu)
      const garde = []
      let total = b.size
      for (const x of l) {
        if (x.cle === cle) continue
        if (x.cible === base || total + x.taille > ECOUTE_MAX) await c.delete(x.cle)
        else { total += x.taille; garde.push(x) }
      }
      await c.put(cle, new Response(b, { headers: { 'Content-Type': b.type || 'application/octet-stream' } }))
      garderIndexEcoute([{ cle, cible: base, taille: b.size, vu: Date.now() }, ...garde])
    } catch (e) { /* plus de place : la lecture continue sans copie */ }
  }
  function oublierEcoute() {
    try { localStorage.removeItem(CLE_ECOUTE) } catch (e) { /* rien */ }
    if (window.caches) caches.delete(ECOUTE).catch(() => null)
  }

  /**
   * Un média du PC, venu en entier par la liaison : l'adresse `blob:` à lire ; `null` s'il dépasse `ENTIER_MAX`.
   * La progression part en événements `entube-chargement` ({ fait, total }) pour l'écran.
   */
  async function enEntier(url) {
    const b = await blobEntier(url)
    return b ? URL.createObjectURL(b) : null
  }
  async function blobEntier(url) {
    const m = await requete('GET', url.startsWith(TUNNEL) ? url.slice(TUNNEL.length) : url, new Headers(), null)
    if (m.statut !== 200) throw new Error(String(m.statut))
    const total = Number(m.entetes.get('content-length')) || 0
    if (total > ENTIER_MAX) { m.corps.cancel().catch(() => null); return null }
    const l = m.corps.getReader()
    const bouts = []
    let fait = 0
    let signale = 0
    for (;;) {
      const { value, done } = await l.read()
      if (done) break
      bouts.push(value)
      fait += value.length
      if (fait - signale > 256 * 1024 || fait === total) {
        signale = fait
        window.dispatchEvent(new CustomEvent('entube-chargement', { detail: { fait, total } }))
      }
    }
    window.dispatchEvent(new CustomEvent('entube-chargement', { detail: { fait, total, fini: true } }))
    return new Blob(bouts, { type: m.entetes.get('content-type') || '' })
  }

  // Le flux d'état du PC (EventSource), par le tunnel.
  class FluxTunnel extends EventTarget {
    constructor(url) {
      super()
      this.url = url
      this.readyState = 0
      this.ouvrir()
    }
    async ouvrir() {
      try {
        const u = new URL(this.url, location.href)
        const r = await requete('GET', cibleDe(u), new Headers({ Accept: 'text/event-stream' }), null)
        if (r.statut !== 200) throw new Error('')
        this.readyState = 1
        this.dispatchEvent(new Event('open'))
        const lecteur = r.corps.getReader()
        this.lecteur = lecteur
        const dec = new TextDecoder()
        let tampon = ''
        let nom = 'message'
        let donnees = []
        for (;;) {
          const { value, done } = await lecteur.read()
          if (done) break
          tampon += dec.decode(value, { stream: true })
          let i
          while ((i = tampon.indexOf('\n')) >= 0) {
            const l = tampon.slice(0, i).replace(/\r$/, '')
            tampon = tampon.slice(i + 1)
            if (l === '') {
              if (donnees.length) this.dispatchEvent(new MessageEvent(nom, { data: donnees.join('\n') }))
              nom = 'message'
              donnees = []
            } else if (l.startsWith('event:')) nom = l.slice(6).trim()
            else if (l.startsWith('data:')) donnees.push(l.slice(5).replace(/^ /, ''))
          }
        }
      } catch (e) { /* fin ou coupure */ }
      if (this.readyState !== 2) {
        this.readyState = 2
        this.dispatchEvent(new Event('error'))
      }
    }
    close() {
      this.readyState = 2
      try { this.lecteur && this.lecteur.cancel() } catch (e) { /* déjà */ }
    }
  }
  window.EventSource = function (url, o) {
    const u = new URL(url, location.href)
    return versLeTunnel(u) ? new FluxTunnel(url) : new OrigEventSource(url, o)
  }

  // Les requêtes des éléments de lecture, reçues par le service worker et faites ici.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', async (ev) => {
      const d = ev.data
      const port = ev.ports && ev.ports[0]
      if (!d || d.type !== 'entube-requete' || !port) return
      try {
        const r = await requete(d.methode, d.cible, new Headers(d.entetes || []), null)
        port.postMessage({ statut: r.statut, entetes: [...r.entetes] })
        const l = r.corps.getReader()
        port.onmessage = (m) => { if (m.data === 'stop') l.cancel().catch(() => null) }
        for (;;) {
          const { value, done } = await l.read()
          if (done) break
          port.postMessage(value, [value.buffer])
        }
        port.postMessage('fin')
      } catch (e) {
        port.postMessage({ statut: 502, entetes: [] })
        port.postMessage('fin')
      }
    })
  }

  window.EntubePorte = {
    /** Un lien d'association collé : il porte le PC. */
    noter,
    /** Le PC associé, s'il y en a un. */
    pc: () => pcConnu,
    /** « maison », « distance » ou `null` (pas encore relié). */
    chemin: quelChemin,
    /** Le Veilleur a ouvert EnTube (« lance ») ou refusé (« refuse ») ; `null` sinon. */
    reveil: () => reveil,
    /** L'étape de la liaison : « relais », « reveil », « liaison », « relie », « echec » ou `null`. */
    etape: () => etape,
    surEtape: (f) => { ecouteurs.add(f); return () => ecouteurs.delete(f) },
    /** L'adresse du PC sur le réseau de la maison (donnée par le QR), ou `null`. */
    local: () => (pcConnu && pcConnu.local) || null,
    /** Relié au PC en ce moment. */
    relie: () => !!(pc && pc.connectionState === 'connected'),
    /** Rappelé quand la liaison s'ouvre ou se perd. */
    surChangement: (f) => { abonnes.add(f); return () => abonnes.delete(f) },
    /** Le téléphone retiré : on oublie aussi le PC. */
    oublier: () => {
      try { localStorage.removeItem(CLE_PC); localStorage.removeItem(CLE_TEXTES) } catch (e) { /* rien */ }
      oublierEcoute()
      pcConnu = null
      if (pc) pc.close()
    },
    /** Un média en entier par la liaison (secours quand la lecture en flux échoue) : adresse `blob:`, ou `null`. */
    enEntier,
    /** Retrouve le PC tout de suite (retour du réseau, de veille). */
    relier: () => relie().then(() => true, () => false)
  }
})()
