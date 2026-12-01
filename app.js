// EnTube mobile (chantier MOBILE, refait le 19 nov.) : la télécommande et la bibliothèque du PC, sur le réseau
// local, à la manière d'un lecteur de musique de téléphone — onglets en bas, mini-lecteur posé au-dessus, lecteur
// plein écran qui monte d'un geste. Tout s'exécute sur le PC ; ce script lit l'API et envoie des commandes. Il ne
// lit un média lui-même que si le PC l'a permis à cet appareil (adresse temporaire), et ne modifie rien sans
// confirmation sur le PC.
//
// Réactivité : l'état du PC arrive plusieurs fois par seconde ; rien n'est reconstruit à chaque fois — le lecteur
// est bâti une fois, puis seuls les textes, la pochette et les curseurs changent, et jamais un curseur que le doigt
// tient. Le volume part au plus quatre fois par seconde pendant qu'on glisse, puis à la valeur finale.
'use strict'

const CLE = 'entube.jeton'
let jeton = null
try { jeton = localStorage.getItem(CLE) } catch (e) { jeton = null }
// Le passage en connexion chiffrée (§ 19.2) : la page en clair a transmis son association dans la partie
// « # » de l'adresse (jamais envoyée au réseau) ; rangée ici, elle quitte aussitôt l'adresse.
;(() => {
  const j = (location.hash.match(/[#&]j=([0-9a-f]{64,128})/) || [])[1]
  if (!j || !window.isSecureContext) return
  jeton = j
  try { localStorage.setItem(CLE, j) } catch (e) { /* gardé pour cette visite */ }
  history.replaceState(null, '', location.pathname)
})()
let textes = {}
let capacites = null
let lecteur = null
// Quand le dernier état du PC est arrivé : la position avance d'elle-même entre deux envois (§ 19.6).
let recuA = 0
setInterval(() => { if (lecteur && !lecteur.enPause && !document.hidden) majLecteur() }, 500)
let vueCourante = 'ecouter'
// Le dernier échange réussi avec le PC (appel ou état reçu) : pour la carte « Connexion ».
let derniereSynchro = 0

// ── Préférences de ce téléphone (06_PROPOSITIONS : données mobiles et stockage) ──
// Gardées sur le téléphone seulement : ce sont ses données et sa place.
const PREFS_CLE = 'entube.prefs'
const PREFS_DEFAUT = { wifiSeul: true, limite: 0, enCharge: false, alertes: false, sortie: 'pc', navigation: 'classique' }
const prefs = (() => { try { return { ...PREFS_DEFAUT, ...JSON.parse(localStorage.getItem(PREFS_CLE) || '{}') } } catch (e) { return { ...PREFS_DEFAUT } } })()
const garderPrefs = () => { try { localStorage.setItem(PREFS_CLE, JSON.stringify(prefs)) } catch (e) { /* gardé pour cette visite */ } }
const lireLocal = (cle, defaut) => { try { return JSON.parse(localStorage.getItem(cle) || 'null') ?? defaut } catch (e) { return defaut } }
const ecrireLocal = (cle, v) => { try { if (v === null) localStorage.removeItem(cle); else localStorage.setItem(cle, JSON.stringify(v)) } catch (e) { /* stockage indisponible */ } }

/**
 * Le téléphone est-il en Wi-Fi ? `true`, `false` (données mobiles), ou `null` quand rien ne permet de le savoir.
 * Android (Chrome) le dit ; Safari et Firefox ne le disent pas. Une page servie par le PC sur le réseau local,
 * ou une liaison « à la maison », passe par le Wi-Fi de la maison.
 */
async function surWifi() {
  const c = navigator.connection
  if (c && c.type === 'cellular') return false
  if (c && (c.type === 'wifi' || c.type === 'ethernet')) return true
  if (!window.EntubePorte) return true
  const chemin = await window.EntubePorte.chemin().catch(() => null)
  return chemin === 'maison' ? true : null
}
/** Télécharger maintenant ? Selon « Wi-Fi seulement » ; sans certitude, on demande (jamais en tâche de fond). */
async function reseauPermis(auto) {
  const w = await surWifi()
  if (w === true || !prefs.wifiSeul) return true
  if (auto) return false
  return confirm(T(w === false ? 'donnees.mobileConfirmer' : 'donnees.inconnuConfirmer'))
}
/** En charge ? `null` si le téléphone ne le dit pas (iPhone). */
async function enCharge() {
  try { return navigator.getBattery ? (await navigator.getBattery()).charging : null } catch (e) { return null }
}

// ── Reprendre (06_PROPOSITIONS : reprise d'un appareil à l'autre) ──
// Ce qui jouait sur ce téléphone, gardé ici ; ce qui est en pause sur le PC, lu dans son état. On ne
// reprend jamais tout seul : deux boutons, et l'on voit d'où vient chaque position.
const REPRISE_CLE = 'entube.reprise'
let repriseA = 0
function garderReprise(force) {
  if (!ici.media || !ici.id) return
  if (!force && Date.now() - repriseA < 5000) return
  repriseA = Date.now()
  const m = ici.media
  ecrireLocal(REPRISE_CLE, { id: ici.id, titre: ici.titre, artiste: ici.artiste, position: Math.floor(m.currentTime || 0), duree: isFinite(m.duration) ? Math.floor(m.duration) : 0, rang: ici.rang,
    file: (ici.file || []).slice(0, 200).map((x) => ({ id: x.id, titre: x.titre, artiste: x.artiste })), le: Date.now() })
}
const aReprendre = (r) => r && r.id && r.position > 5 && (!r.duree || r.position < r.duree - 10)

// ── Albums gardés à jour sur ce téléphone (06_PROPOSITIONS P2 : synchronisation hors connexion) ──
// Choisis un par un ; leurs nouveaux titres arrivent seuls, en Wi-Fi (et en charge si demandé). Un titre
// retiré de l'album sur le PC garde sa copie : rien ne s'efface sans le demander.
const GARDES_CLE = 'entube.gardes'
const gardes = () => lireLocal(GARDES_CLE, [])
const estGarde = (artiste, album) => gardes().some((g) => g.artiste === artiste && g.album === album)
let syncEnCours = false
async function synchroniserGardes() {
  const l = gardes()
  if (!l.length || syncEnCours || !capacites || !capacites.modules.streaming) return
  if (!(await reseauPermis(true))) return
  if (prefs.enCharge && (await enCharge()) === false) return
  syncEnCours = true
  try {
    await listeHorsLigne()
    for (const g of l) {
      const titres = await api('/api/v1/album?artiste=' + encodeURIComponent(g.artiste) + '&nom=' + encodeURIComponent(g.album)).catch(() => [])
      const manquants = titres.filter((x) => !HL.liste.some((e) => e.id === x.id))
      if (manquants.length) await telechargerIci(manquants.map((x) => ({ ...x, album: x.album || g.album })))
    }
  } finally { syncEnCours = false }
}
const vignettes = new Map()
const $ = (s) => document.querySelector(s)

const T = (k, v) => {
  let t = textes['ui.mobile.' + k] || k
  for (const [a, b] of Object.entries(v || {})) t = t.split('{' + a + '}').join(String(b))
  return t
}
const el = (tag, attrs, ...enfants) => {
  const e = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v)
    else if (k === 'texte') e.textContent = v
    else e.setAttribute(k, v === true ? '' : v)
  }
  for (const x of enfants.flat()) if (x !== null && x !== undefined && x !== false) e.append(x instanceof Node ? x : document.createTextNode(String(x)))
  return e
}
/** Remplace le contenu de `c` ; un `null`, `undefined` ou `false` passé est ignoré (et ne s'affiche pas « null »). */
const remplir = (c, ...enfants) => c.replaceChildren(...enfants.flat().filter((x) => x !== null && x !== undefined && x !== false))
const ICONES = {
  ecouter: 'M12 3a9 9 0 0 0-9 9v5a3 3 0 0 0 3 3h2v-7H5v-1a7 7 0 0 1 14 0v1h-3v7h2a3 3 0 0 0 3-3v-5a9 9 0 0 0-9-9z',
  bibliotheque: 'M4 4h4v16H4zM10 4h4v16h-4zM16 5l4 1-3 14-4-1z',
  rechercher: 'M10 3a7 7 0 0 1 5.6 11.2l5.1 5.1-1.4 1.4-5.1-5.1A7 7 0 1 1 10 3zm0 2a5 5 0 1 0 0 10 5 5 0 0 0 0-10z',
  sharo: 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm0 2c-3.3 0-7 1.7-7 4v3h14v-3c0-2.3-3.7-4-7-4zm8-2a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm1 2h-1.2a5.5 5.5 0 0 1 1.7 4v3H22v-3c0-2-2-3.6-4-4z',
  reglages: 'M4 6h10v2H4zm14 0h2v2h-2zM4 11h2v2H4zm6 0h10v2H10zM4 16h10v2H4zm14 0h2v2h-2zM14 4h4v6h-4zM6 9h4v6H6zm8 5h4v6h-4z',
  lecture: 'M8 5v14l11-7z',
  pause: 'M7 5h4v14H7zM13 5h4v14h-4z',
  suivant: 'M6 5l9 7-9 7zM16 5h2v14h-2z',
  precedent: 'M18 5l-9 7 9 7zM6 5h2v14H6z',
  aleatoire: 'M16 4h4v4h-2V7.4l-4.3 4.3-1.4-1.4L16.6 6H16zM4 6h3.6l9 10H18v-1h2v4h-4v-2h-.4l-9-10H4zm0 12h3.6l2.3-2.6 1.4 1.4L8.4 20H4z',
  repetition: 'M7 7h10v3l4-4-4-4v3H5v6h2zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2z',
  file: 'M3 6h12v2H3zm0 5h12v2H3zm0 5h8v2H3zm14-2l5 3-5 3z',
  appareil: 'M3 5h18v11H3zm2 2v7h14V7zM8 18h8v2H8z',
  bas: 'M6 9l6 6 6-6',
  volumeBas: 'M4 9h4l5-4v14l-5-4H4z',
  volumeHaut: 'M4 9h4l5-4v14l-5-4H4zm12.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z',
  coche: 'M9 16.2l-3.5-3.5L4 14.2l5 5 11-11-1.5-1.5z',
  telephone: 'M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zm0 2v16h10V4zm4 13h2v2h-2z',
  airplay: 'M3 4h18v12h-4v-2h2V6H5v8h2v2H3zm9 9l6 7H6z',
  soustitres: 'M3 5h18v14H3zm2 2v10h14V7zm2 6h4v2H7zm6 0h4v2h-4z',
  langue: 'M4 4h16v12H9l-5 4z',
  plein: 'M4 4h6v2H6v4H4zm10 0h6v6h-2V6h-4zM4 14h2v4h4v2H4zm14 0h2v6h-6v-2h4z',
  recul: 'M11 18V6l-8.5 6zm9 0V6l-8.5 6z',
  avance: 'M4 18l8.5-6L4 6zm9 0l8.5-6L13 6z',
  droite: 'M9 6l6 6-6 6',
  stop: 'M6 6h12v12H6z',
  partager: 'M12 3l4 4h-3v7h-2V7H8zM5 10h3v2H6v8h12v-8h-2v-2h3v12H5z',
  telecharger: 'M11 3h2v9l3-3 1.4 1.4L12 15.8 6.6 10.4 8 9l3 3zM5 18h14v2H5z',
  coeur: 'M12 21l-1.5-1.3C5.4 15.1 2 12.1 2 8.4 2 5.4 4.4 3 7.4 3c1.7 0 3.4.8 4.6 2.1C13.2 3.8 14.9 3 16.6 3 19.6 3 22 5.4 22 8.4c0 3.7-3.4 6.7-8.5 11.3z',
  molette: 'M12 2a10 10 0 1 1 0 20 10 10 0 0 1 0-20zm0 6a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
  crayon: 'M3 17.2V21h3.8l11-11-3.8-3.8zM20.7 7a1 1 0 0 0 0-1.4l-2.3-2.3a1 1 0 0 0-1.4 0l-1.8 1.8 3.8 3.8z',
  synchro: 'M12 4a8 8 0 0 1 7.7 6h-2.1A6 6 0 0 0 7.8 7.8L10 10H4V4l2.4 2.4A8 8 0 0 1 12 4zm-7.7 10h2.1a6 6 0 0 0 9.8 2.2L14 14h6v6l-2.4-2.4A8 8 0 0 1 4.3 14z'
}
const icone = (n) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  s.setAttribute('viewBox', '0 0 24 24')
  s.setAttribute('aria-hidden', 'true')
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  p.setAttribute('d', ICONES[n])
  if (n === 'bas' || n === 'droite') { p.setAttribute('fill', 'none'); p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '2.4'); p.setAttribute('stroke-linecap', 'round') } else p.setAttribute('fill', 'currentColor')
  s.append(p)
  return s
}
const duree = (s) => {
  if (!Number.isFinite(s) || s < 0) return '–:––'
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = Math.floor(s % 60)
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0')
}
const etat = (texte, ok) => {
  const e = $('#etat')
  e.textContent = texte
  e.dataset.ok = ok === undefined ? '' : String(ok)
}
/** Des lignes grises le temps du chargement (MOBILE-UI-08). */
const squelette = (n) => el('ul', { class: 'liste', 'aria-busy': 'true', 'aria-label': T('chargement') }, Array.from({ length: n }, () => el('li', { class: 'squelette' })))

class NonAutorise extends Error {}

async function api(chemin, options) {
  const o = options || {}
  const entetes = { Accept: 'application/json' }
  if (jeton) entetes.Authorization = 'Bearer ' + jeton
  if (o.corps !== undefined) entetes['Content-Type'] = 'application/json'
  let r
  try {
    r = await fetch(chemin, { method: o.methode || 'GET', headers: entetes, body: o.corps === undefined ? undefined : JSON.stringify(o.corps), cache: 'no-store' })
  } catch (e) {
    etat(T('injoignable'), false)
    const x = new Error(window.EntubePorte && e && e.message && !/fetch|network|load failed/i.test(e.message) ? e.message : T('injoignable'))
    x.reseau = true
    throw x
  }
  if (r.status === 401) throw new NonAutorise()
  derniereSynchro = Date.now()
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.message || r.statusText)
  return j
}

function oublierLocalement(message) {
  jeton = null
  if (window.EntubePorte) window.EntubePorte.oublier()
  effacerHorsLigne()
  try { localStorage.removeItem(CLE) } catch (e) { /* stockage indisponible */ }
  fermerFlux()
  fermerPages()
  appairage(message)
}
// Le PC injoignable : le message, et « Réessayer » qui relance la page ou l'onglet ouvert (§ 19.12).
const erreurVue = (e, ou) => {
  if (e instanceof NonAutorise) return oublierLocalement(T('appairage.retire'))
  const injoignable = e.reseau || e.message === T('injoignable')
  ou.append(el('div', { class: 'note' }, el('p', { texte: e.message }),
    injoignable ? el('button', { class: 'bouton bouton--doux', onclick: () => (pile.length ? montrerPage() : afficher(vueCourante)), texte: T('reessayer') }) : null))
}

// ── Appairage ─────────────────────────────────────────────────────────
function nomParDefaut() {
  const u = navigator.userAgent
  if (/iPad/.test(u)) return 'iPad'
  if (/iPhone/.test(u)) return 'iPhone'
  if (/Android/.test(u)) return /Mobile/.test(u) ? 'Téléphone Android' : 'Tablette Android'
  return 'Navigateur'
}

function appairage(message) {
  $('#nav').hidden = true
  $('#mini').hidden = true
  const code = (location.hash.match(/[#&]a=([0-9a-f]{32})/) || [])[1] || (location.hash.match(/[#&]c=([0-9]{6})/) || [])[1]
  const vue = $('#vue')
  vue.replaceChildren(el('h1', { class: 'titre-page', texte: T('appairage.titre') }))
  if (message) vue.append(el('p', { class: 'note', texte: message }))
  // La page publiée (§ 19.3) ne connaît le PC que par le QR : sans lui, elle le dit.
  const sansPc = window.EntubePorte && !window.EntubePorte.pc()
  if (sansPc) vue.append(el('p', { class: 'note', texte: T('porte.sansPc') }))
  if (!code || sansPc) {
    vue.append(el('p', { texte: T('appairage.aide') }))
    // L'application installée (écran d'accueil) n'a pas reçu le code du QR, ouvert dans le navigateur :
    // on colle ici le lien, ou on tape le code que le PC affiche sous le QR.
    const saisie = el('input', { class: 'champ', id: 'code', autocomplete: 'one-time-code', autocapitalize: 'off', spellcheck: 'false', placeholder: T('appairage.codePlaceholder') })
    const suite = el('button', { class: 'bouton bouton--plein', texte: T('appairage.continuer') })
    const aide = el('p', { class: 'discret', role: 'status' })
    suite.addEventListener('click', () => {
      // Un lien de la page publiée (§ 19.3) : il porte aussi le PC ; on le reprend tel quel.
      const ancre = (saisie.value.trim().match(/#(.*)$/) || [])[1]
      if (window.EntubePorte && ancre && /(^|&)p=[0-9a-f]{64}/.test(ancre) && /(^|&)a=[0-9a-f]{32}/.test(ancre)) {
        history.replaceState(null, '', location.pathname + '#' + ancre)
        window.EntubePorte.noter(location.hash)
        return appairage()
      }
      const brut = saisie.value.toLowerCase()
      // Le code court (6 chiffres), ou le lien / le long code.
      const chiffres = brut.replace(/[^0-9]/g, '')
      if (/^[0-9\s]+$/.test(brut.trim()) && chiffres.length === 6) {
        history.replaceState(null, '', location.pathname + '#c=' + chiffres)
        return appairage()
      }
      const c = (brut.match(/a=([0-9a-f]{32})/) || [])[1] || brut.replace(/[^0-9a-f]/g, '')
      if (!/^[0-9a-f]{32}$/.test(c)) { aide.textContent = T('appairage.codeInvalide'); return }
      history.replaceState(null, '', location.pathname + '#a=' + c)
      appairage()
    })
    vue.append(el('label', { for: 'code', class: 'discret', texte: T('appairage.code') }), saisie, el('p', {}, suite), aide)
    return
  }
  const champ = el('input', { class: 'champ', id: 'nom', maxlength: '60', value: nomParDefaut(), autocomplete: 'off' })
  const info = el('p', { class: 'discret', role: 'status' })
  const local = window.EntubePorte && window.EntubePorte.local && window.EntubePorte.local()
  const parLocal = local && /^[0-9a-f]{32}$/.test(code) ? el('p', { class: 'discret' }, el('a', { href: local + '#a=' + code, texte: T('porte.local') }), ' — ', T('porte.localAide')) : null
  const finEtape = window.EntubePorte && window.EntubePorte.surEtape ? window.EntubePorte.surEtape((e) => { if (bouton.disabled && ['relais', 'reveil', 'liaison'].includes(e)) info.textContent = T('porte.etape.' + e) }) : null
  const bouton = el('button', { class: 'bouton bouton--plein', texte: T('appairage.associer') })
  bouton.addEventListener('click', async () => {
    bouton.disabled = true
    try {
      const { demande } = await api('/api/v1/appairage', { methode: 'POST', corps: { code, nom: champ.value } })
      // Le code ne sert qu'une fois : il quitte l'adresse.
      history.replaceState(null, '', location.pathname)
      info.textContent = T('appairage.attente')
      for (let k = 0; k < 200; k++) {
        await new Promise((ok) => setTimeout(ok, 1500))
        const r = await api('/api/v1/appairage/' + demande)
        if (r.etat === 'acceptee' && r.jeton) {
          jeton = r.jeton
          try { localStorage.setItem(CLE, jeton) } catch (e) { /* gardé pour cette visite */ }
          return demarrer()
        }
        if (r.etat === 'refusee') return appairage(T('appairage.refusee'))
        if (r.etat === 'expiree' || r.etat === 'acceptee') return appairage(T('appairage.expiree'))
      }
      appairage(T('appairage.expiree'))
    } catch (e) {
      info.textContent = e.message
      bouton.disabled = false
    } finally {
      if (finEtape) finEtape()
    }
  })
  vue.append(el('label', { for: 'nom', class: 'discret', texte: T('appairage.nom') }), champ, el('p', {}, bouton), info)
  // À la maison, l'association peut aussi se faire par le réseau local, sans passer par Internet.
  if (parLocal) vue.append(parLocal)
}

// ── Flux d'état (SSE), avec reprise ───────────────────────────────────
let source = null
let attente = 2000
let reprise = null
function fermerFlux() {
  if (source) source.close()
  source = null
  clearTimeout(reprise)
}
function reprendre() {
  fermerFlux()
  etat(T('reconnexion'), false)
  reprise = setTimeout(ouvrirFlux, attente)
  attente = Math.min(attente * 2, 30000)
}
async function ouvrirFlux() {
  fermerFlux()
  try {
    const { ticket } = await api('/api/v1/flux', { methode: 'POST', corps: {} })
    source = new EventSource('/api/v1/flux?ticket=' + encodeURIComponent(ticket))
    source.addEventListener('open', () => {
      derniereSynchro = Date.now()
      attente = 2000
      etat(T('connecte'), true)
      // Revenu de veille : le PC (ou un autre téléphone) a peut-être repris la main entre-temps.
      api('/api/v1/ici').then((d) => { proprioIci = d || { appareil: null }; if (ici.media) mainAilleurs(d); majEnCours() }).catch(() => null)
      // Par la page publiée (§ 19.3) : « À la maison » ou « À distance », d'après le chemin pris.
      if (window.EntubePorte) window.EntubePorte.chemin().then((c) => { if (c && source) etat(T('porte.' + c), true) })
    })
    source.addEventListener('lecteur', (ev) => {
      let l = null
      try { l = JSON.parse(ev.data) } catch (e) { l = null }
      // Un état plus ancien que le nôtre (même session du PC) est écarté (§ 19.6).
      if (l && lecteur && l.session && l.session === lecteur.session && (l.rev || 0) <= (lecteur.rev || 0)) return
      lecteur = l
      recuA = performance.now()
      derniereSynchro = Date.now()
      majLecteur()
      majReprise(false)
    })
    source.addEventListener('droits', () => rafraichirCapacites())
    // Une seule lecture à la fois : la main est passée au PC ou à un autre téléphone.
    source.addEventListener('ici', (ev) => { let d = null; try { d = JSON.parse(ev.data) } catch (e) { d = null } if (d) { proprioIci = d; mainAilleurs(d); majEnCours() } })
    // Tout arrêté depuis un téléphone : celui-ci aussi s'arrête.
    source.addEventListener('arret', (ev) => {
      let d = null
      try { d = JSON.parse(ev.data) } catch (e) { d = null }
      proprioIci = { appareil: null }
      if (ici.media) { quitterIci(false, true); ici.info = T('ici.arretePar', { nom: (d && d.par) || '' }); etat(ici.info, true); majLecteur() }
      majEnCours()
    })
    source.addEventListener('reglages', () => appliquerApparence(true))
    source.addEventListener('error', reprendre)
  } catch (e) {
    if (e instanceof NonAutorise) return oublierLocalement(T('appairage.retire'))
    reprendre()
  }
}
// Le téléphone revient de veille ou retrouve le Wi-Fi : on reprend tout de suite.
window.addEventListener('online', () => { if (jeton && capacites) { attente = 2000; ouvrirFlux() } })
document.addEventListener('visibilitychange', () => { if (!document.hidden && jeton && capacites && !source) { attente = 2000; ouvrirFlux() } })

// ── Vignettes : chargées avec le jeton, gardées pour la visite ─────────
const observateur = 'IntersectionObserver' in window ? new IntersectionObserver((entrees) => {
  for (const x of entrees) if (x.isIntersecting) { observateur.unobserve(x.target); chargerVignette(x.target) }
}, { rootMargin: '300px' }) : null
function urlVignette(id) {
  if (!vignettes.has(id)) {
    vignettes.set(id, fetch('/api/v1/vignette/' + encodeURIComponent(id), { headers: { Authorization: 'Bearer ' + jeton } }).then((r) => (r.ok ? r.blob() : null)).then((b) => (b ? URL.createObjectURL(b) : null)).catch(() => null))
  }
  return vignettes.get(id)
}
async function chargerVignette(img) {
  const url = await urlVignette(img.dataset.id)
  if (url && img.dataset.id) img.src = url
}
/** Une image de pochette ; `id` : un morceau qui a une vignette (sinon, un aplat). */
function vignette(id, classe) {
  const img = el('img', { class: classe, alt: '', 'data-id': id || '', decoding: 'async' })
  if (id) {
    if (observateur) observateur.observe(img)
    else chargerVignette(img)
  }
  return img
}

const commande = (corps) => api('/api/v1/lecteur', { methode: 'POST', corps }).catch((e) => (e instanceof NonAutorise ? oublierLocalement(T('appairage.retire')) : etat(e.message, false)))
// Les titres déjà affichés (titre, artiste) : la file jouée sur le téléphone les montre sans les redemander.
const connus = new Map()
const connaitre = (l) => { for (const e of l || []) if (e && e.id) connus.set(e.id, { id: e.id, titre: e.titre, artiste: e.artiste, genre: e.genre }) }
/**
 * Où joue un titre touché : sur le PC, ou sur ce téléphone quand c'est la sortie choisie (en haut de
 * l'écran, ou dans le lecteur). Sans le droit de piloter le PC mais avec celui de lire ici : ici.
 */
const jouerIci = () => !!(capacites && capacites.modules.streaming && (prefs.sortie === 'telephone' || !capacites.modules.lecteur))
/** Ajoute à la file de ce qui joue : celle du téléphone quand il joue lui-même, sinon celle du PC. */
function ajouterFile(ids) {
  if (!surTelephone()) return commande({ action: 'ajouter', ids })
  for (const id of ids) if (!ici.file.some((x) => x.id === id)) ici.file.push(connus.get(id) || { id })
  if (L.file) majFile(true)
  return Promise.resolve()
}
function lire(ids, depuis) {
  if (!jouerIci()) return commande({ action: 'lire', ids, depuis: depuis || null })
  const file = ids.map((id) => connus.get(id) || { id })
  const k = Math.max(0, depuis ? ids.indexOf(depuis) : 0)
  return passerIci(ids[k], 0, k, file)
}
const melanger = (ids) => {
  const l = [...ids]
  for (let i = l.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [l[i], l[j]] = [l[j], l[i]] }
  return lire(l)
}

/** Une ligne de titre : pochette, titre, artiste · album ; un toucher le lit (avec la suite de `liste`). */
function ligne(e, liste) {
  connaitre(liste || [e])
  return el('li', {}, el('button', { class: 'ligne', onclick: () => (liste && (capacites.modules.lecteur || jouerIci()) ? lire(liste.map((x) => x.id), e.id) : ouvrirFiche(e.id)) },
    vignette(e.vignette ? e.id : null, e.genre === 'video' ? 'vignette vignette--video' : 'vignette'),
    el('span', {}, el('b', { texte: e.titre || '—' }), el('small', { texte: [e.artiste, e.album, e.annee].filter(Boolean).join(' · ') }))),
  el('button', { class: 'plus', 'aria-label': T('fiche.titre'), onclick: () => ouvrirFiche(e.id) }, '⋯'))
}
const tuileAlbum = (a) => el('button', { class: 'tuile', onclick: () => ouvrirAlbum(a.artiste, a.album) },
  vignette(a.vignette, 'tuile__image'), el('b', { texte: a.album }), el('small', { texte: [a.artiste, a.annee].filter(Boolean).join(' · ') }))

// ── Écoute hors connexion (cahier v1.8 § 19.9) ─────────────────────────
// Les fichiers d'origine, copiés tels quels (aucune conversion), avec titre, artiste, album et pochette,
// rangés dans le stockage de l'application (IndexedDB). Le fichier du PC n'est jamais touché. Un fichier
// incomplet n'est jamais présenté comme jouable. Un téléphone retiré sur le PC perd ses copies à la
// reconnexion suivante.
// Le fichier arrive par morceaux de 32 Mo écrits au fur et à mesure (`morceaux`, clé `id#n`) : la mémoire
// reste bornée quelle que soit sa taille (plus de limite à 1,5 Go), et un téléchargement coupé (réseau,
// application fermée) reprend au dernier morceau écrit (`partiels`), par une demande de plage.
const HL = { bd: null, liste: [], partiels: [], encours: new Map(), erreur: '', maj: null }
const MORCEAU_HL = 32 * 1024 * 1024
function bdHorsLigne() {
  if (!HL.bd) {
    HL.bd = new Promise((ok, ko) => {
      const r = indexedDB.open('entube-hors-ligne', 2)
      r.onupgradeneeded = () => {
        const bd = r.result
        for (const [nom, o] of [['elements', { keyPath: 'id' }], ['fichiers'], ['morceaux'], ['partiels', { keyPath: 'id' }]]) if (!bd.objectStoreNames.contains(nom)) bd.createObjectStore(nom, o)
      }
      r.onsuccess = () => ok(r.result)
      r.onerror = () => ko(r.error)
    })
  }
  return HL.bd
}
async function txHL(magasins, mode, f) {
  const bd = await bdHorsLigne()
  return new Promise((ok, ko) => {
    const t = bd.transaction(magasins, mode)
    const req = f(t)
    t.oncomplete = () => ok(req && 'result' in req ? req.result : undefined)
    t.onerror = () => ko(t.error)
    t.onabort = () => ko(t.error || new Error('abort'))
  })
}
async function listeHorsLigne() {
  HL.liste = ((await txHL(['elements'], 'readonly', (t) => t.objectStore('elements').getAll()).catch(() => [])) || []).sort((a, b) => (a.artiste || '').localeCompare(b.artiste || '') || (a.album || '').localeCompare(b.album || '') || (a.piste || 0) - (b.piste || 0))
  HL.partiels = (await txHL(['partiels'], 'readonly', (t) => t.objectStore('partiels').getAll()).catch(() => [])) || []
  return HL.liste
}
/** La copie d'un titre : un seul fichier (avant le 28 nov.), ou ses morceaux mis bout à bout (sans les recopier). */
async function fichierHorsLigne(id) {
  const e = await txHL(['elements'], 'readonly', (t) => t.objectStore('elements').get(id)).catch(() => null)
  if (!e) return null
  if (!e.morceaux) return txHL(['fichiers'], 'readonly', (t) => t.objectStore('fichiers').get(id)).catch(() => null)
  const l = await txHL(['morceaux'], 'readonly', (t) => t.objectStore('morceaux').getAll(IDBKeyRange.bound(id + '#', id + '#\uffff'))).catch(() => null)
  if (!l || l.length !== e.morceaux) return null
  const n = (b) => b.n
  return new Blob(l.sort((a, b) => n(a) - n(b)).map((x) => x.blob), { type: e.type || 'application/octet-stream' })
}
const enleverMorceaux = (t, id) => t.objectStore('morceaux').delete(IDBKeyRange.bound(id + '#', id + '#\uffff'))
const supprimerHorsLigne = async (id) => {
  await txHL(['elements', 'fichiers', 'morceaux', 'partiels'], 'readwrite', (t) => { t.objectStore('elements').delete(id); t.objectStore('fichiers').delete(id); t.objectStore('partiels').delete(id); enleverMorceaux(t, id) }).catch(() => null)
  await listeHorsLigne()
}
async function effacerHorsLigne() {
  try { (await bdHorsLigne()).close() } catch (e) { /* rien à fermer */ }
  HL.bd = null
  HL.liste = []
  try { indexedDB.deleteDatabase('entube-hors-ligne') } catch (e) { /* stockage indisponible */ }
}
const octets = (n) => (n >= 1e9 ? (n / 1e9).toLocaleString(document.documentElement.lang || undefined, { maximumFractionDigits: 1 }) + ' Go' : n >= 1e6 ? Math.round(n / 1e6) + ' Mo' : Math.round(n / 1e3) + ' Ko')
function majHorsLigne() {
  // Au plus quatre fois par seconde : la rubrique se redessine si elle est ouverte.
  if (HL.maj) return
  HL.maj = setTimeout(() => { HL.maj = null; if (vueCourante === 'bibliotheque' && rayon === 'horsLigne') rendreHorsLigne($('#vue .hors-ligne')) }, 250)
}
async function dataUrlVignette(id) {
  const b = await fetch('/api/v1/vignette/' + encodeURIComponent(id), { headers: { Authorization: 'Bearer ' + jeton } }).then((x) => (x.ok ? x.blob() : null)).catch(() => null)
  if (!b) return null
  return new Promise((ok) => { const f = new FileReader(); f.onload = () => ok(f.result); f.onerror = () => ok(null); f.readAsDataURL(b) })
}
/** Télécharge ces titres sur le téléphone, l'un après l'autre ; ceux déjà là sont passés, ceux commencés reprennent. */
async function telechargerIci(titres) {
  await listeHorsLigne()
  HL.erreur = ''
  for (const x of titres) {
    if (HL.liste.some((e) => e.id === x.id) || HL.encours.has(x.id)) continue
    const p = HL.partiels.find((e) => e.id === x.id)
    HL.encours.set(x.id, { titre: x.titre, fait: p ? p.fait : 0, total: p ? p.total : 0, attente: true })
  }
  majHorsLigne()
  for (const x of titres) {
    if (!HL.encours.has(x.id) || !HL.encours.get(x.id).attente) continue
    try {
      await telechargerUn(x)
    } catch (e) {
      if (e instanceof NonAutorise) return oublierLocalement(T('appairage.retire'))
      const p = await txHL(['partiels'], 'readonly', (t) => t.objectStore('partiels').get(x.id)).catch(() => null)
      HL.erreur = e && e.name === 'QuotaExceededError' ? T('horsLigne.plein') : e && e.plein ? e.message : p && p.fait ? T('horsLigne.interrompu', { titre: x.titre || '—' }) : (e.message || String(e))
    } finally {
      HL.encours.delete(x.id)
      await listeHorsLigne()
      majHorsLigne()
    }
  }
}
/** Un titre : depuis le début, ou depuis le dernier morceau écrit (demande de plage). */
async function telechargerUn(x) {
  let p = await txHL(['partiels'], 'readonly', (t) => t.objectStore('partiels').get(x.id)).catch(() => null)
  const m = await api('/api/v1/media/' + encodeURIComponent(x.id), { methode: 'POST', corps: {} })
  const rep = await fetch(m.url, { cache: 'no-store', headers: p && p.fait ? { Range: 'bytes=' + p.fait + '-' } : {} })
  if (!rep.ok) throw new Error(rep.statusText || String(rep.status))
  // Content-Range : « bytes 1000-1999/5000 ». Le PC rend-il bien la suite du même fichier ?
  const plage = /^bytes (\d+)-\d+\/(\d+)$/.exec(rep.headers.get('content-range') || '')
  const suite = p && p.fait && rep.status === 206 && plage && Number(plage[1]) === p.fait && Number(plage[2]) === p.total
  if (!suite) {
    // Pas de reprise possible (le fichier a changé sur le PC, ou pas de plage) : on repart de zéro.
    if (p) await txHL(['morceaux', 'partiels'], 'readwrite', (t) => { enleverMorceaux(t, x.id); t.objectStore('partiels').delete(x.id) })
    p = {
      id: x.id, titre: x.titre || '', artiste: x.artiste || '', album: x.album || '', piste: x.piste || 0, duree: x.duree || 0, vignette: x.vignette || null,
      genre: m.genre || 'audio', type: rep.headers.get('content-type') || 'application/octet-stream',
      total: plage ? Number(plage[2]) : Number(rep.headers.get('content-length')) || 0, fait: 0, n: 0,
    }
  }
  // La place d'abord : ce qui reste à recevoir doit tenir.
  const place = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate().catch(() => null) : null
  if (place && place.quota && p.total && place.quota - place.usage < p.total - p.fait) {
    const e = new Error(T('horsLigne.placeManque', { taille: octets(p.total), libre: octets(Math.max(0, place.quota - place.usage)) }))
    e.plein = true
    throw e
  }
  // La place que l'utilisateur a donnée à l'écoute hors connexion (Réglages ▸ Données et stockage).
  if (prefs.limite > 0 && p.total) {
    const deja = HL.liste.reduce((n, e) => n + (e.taille || 0), 0)
    if (deja + (p.total - p.fait) > prefs.limite) {
      const e = new Error(T('donnees.limiteAtteinte', { limite: octets(prefs.limite) }))
      e.plein = true
      throw e
    }
  }
  if (!suite) await txHL(['partiels'], 'readwrite', (t) => t.objectStore('partiels').put(p))
  const montrer = (fait) => { HL.encours.set(x.id, { titre: x.titre, fait, total: p.total }); majHorsLigne() }
  montrer(p.fait)
  // Un morceau écrit = sa trace dans `partiels`, dans la même transaction : jamais l'un sans l'autre.
  const ecrire = async (bouts) => {
    const blob = new Blob(bouts)
    const k = p.n
    const q = { ...p, n: k + 1, fait: p.fait + blob.size }
    await txHL(['morceaux', 'partiels'], 'readwrite', (t) => { t.objectStore('morceaux').put({ n: k, blob }, x.id + '#' + String(k).padStart(5, '0')); t.objectStore('partiels').put(q) })
    p = q
  }
  const flux = rep.body.getReader()
  let bouts = []
  let taille = 0
  for (;;) {
    const { done, value } = await flux.read()
    if (done) break
    bouts.push(value)
    taille += value.length
    montrer(p.fait + taille)
    if (taille >= MORCEAU_HL) {
      await ecrire(bouts)
      bouts = []
      taille = 0
    }
  }
  if (taille) await ecrire(bouts)
  // Jamais un fichier incomplet présenté comme jouable : il reste « interrompu », et reprendra.
  if (p.total && p.fait !== p.total) throw new Error(T('horsLigne.interrompu', { titre: x.titre || '—' }))
  const image = p.vignette ? await dataUrlVignette(x.id) : null
  await txHL(['elements', 'partiels'], 'readwrite', (t) => {
    t.objectStore('elements').put({ id: x.id, titre: p.titre, artiste: p.artiste, album: p.album, piste: p.piste, duree: p.duree, genre: p.genre, type: p.type, taille: p.fait, morceaux: p.n, image, le: Date.now() })
    t.objectStore('partiels').delete(x.id)
  })
}
/** Au démarrage : les téléchargements coupés reprennent seuls. */
async function reprendreHorsLigne() {
  await listeHorsLigne()
  if (HL.partiels.length && capacites && capacites.modules.streaming && (await reseauPermis(true))) await telechargerIci(HL.partiels.map((p) => ({ ...p })))
  synchroniserGardes()
}
/** « Sur ce téléphone » : la destination dite, puis le réseau vérifié, avant de rien télécharger. */
async function demanderIci(titres) {
  if (!titres.length) return false
  if (!confirm(T('destination.ici', { n: titres.length }))) return false
  if (!(await reseauPermis(false))) return false
  telechargerIci(titres)
  return true
}
/** La rubrique « Sur ce téléphone » : place, téléchargements en cours, titres gardés. */
async function rendreHorsLigne(c) {
  if (!c) return
  const l = await listeHorsLigne()
  const place = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate().catch(() => null) : null
  const durable = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted().catch(() => false) : false
  const total = l.reduce((n, e) => n + (e.taille || 0), 0)
  const enCours = [...HL.encours.values()]
  const coupes = HL.partiels.filter((p) => !HL.encours.has(p.id))
  const g = gardes()
  remplir(c, ...[
    el('p', { class: 'discret', texte: T('horsLigne.resume', { n: l.length, taille: octets(total) }) + (place && place.quota ? ' · ' + T('horsLigne.libre', { libre: octets(Math.max(0, place.quota - place.usage)) }) : '') + (prefs.limite ? ' · ' + T('donnees.limiteCourte', { limite: octets(prefs.limite) }) : '') }),
    g.length ? el('div', { class: 'carte' }, el('b', { texte: T('garder.titre') }), el('ul', { class: 'liste' }, g.map((x) => el('li', { class: 'ligne-sharo' },
      el('span', { class: 'ligne-sharo__texte' }, el('b', { texte: x.album }), el('small', { texte: x.artiste })),
      el('button', { class: 'plus', 'aria-label': T('garder.arreter'), onclick: async () => { await arreterGarde(x.artiste, x.album); rendreHorsLigne(c) } }, '✕'))))) : null,
    !durable && navigator.storage && navigator.storage.persist ? el('p', {}, el('button', { class: 'bouton', onclick: async () => { await navigator.storage.persist().catch(() => false); rendreHorsLigne(c) }, texte: T('horsLigne.garder') })) : null,
    HL.erreur ? el('p', { class: 'note', texte: HL.erreur }) : null,
    enCours.length ? el('ul', { class: 'liste' }, enCours.map((x) => el('li', { class: 'ligne' }, el('span', {}, el('b', { texte: x.titre || '—' }), el('small', { texte: x.total && !x.attente ? T('horsLigne.progression', { pct: Math.round((x.fait / x.total) * 100), taille: octets(x.total) }) : T('horsLigne.attente') }))))) : null,
    coupes.length ? el('ul', { class: 'liste' }, coupes.map((p) => el('li', { class: 'ligne-sharo' },
      el('span', { class: 'ligne-sharo__texte' }, el('b', { texte: p.titre || '—' }), el('small', { texte: T('horsLigne.coupe', { pct: p.total ? Math.round((p.fait / p.total) * 100) : 0, taille: octets(p.total || 0) }) })),
      capacites && capacites.modules.streaming ? el('button', { class: 'bouton bouton--doux', onclick: async () => { if (!(await reseauPermis(false))) return; telechargerIci([{ ...p }]); rendreHorsLigne(c) }, texte: T('horsLigne.reprendre') }) : null,
      el('button', { class: 'plus', 'aria-label': T('horsLigne.supprimer'), onclick: async () => { await supprimerHorsLigne(p.id); rendreHorsLigne(c) } }, '✕')))) : null,
    l.length
      ? el('ul', { class: 'liste' }, l.map((e, i) => el('li', {},
          el('button', { class: 'ligne', onclick: () => passerIci(e.id, 0, i, l) },
            e.image ? el('img', { class: 'vignette', src: e.image, alt: '' }) : el('span', { class: 'vignette' }),
            el('span', {}, el('b', { texte: e.titre || '—' }), el('small', { texte: [e.artiste, e.album, octets(e.taille || 0)].filter(Boolean).join(' · ') }))),
          el('button', { class: 'plus', 'aria-label': T('horsLigne.supprimer'), onclick: async () => { await supprimerHorsLigne(e.id); rendreHorsLigne(c) } }, '✕'))))
      : enCours.length || coupes.length ? null : el('p', { class: 'discret', texte: T('horsLigne.vide') }),
  ].filter(Boolean))
}
/** Le PC ne répond pas, mais des titres sont sur le téléphone : ils restent écoutables. */
function modeHorsConnexion() {
  $('#nav').hidden = true
  if (!L.titre) construireLecteur()
  const c = el('div', { class: 'hors-ligne' })
  $('#vue').replaceChildren(el('h1', { class: 'titre-page', texte: T('horsLigne.titre') }), el('p', { class: 'note', texte: T('horsLigne.injoignable') }), c)
  rendreHorsLigne(c)
}

// ── Les onglets ───────────────────────────────────────────────────────
async function vueEcouter() {
  const vue = $('#vue')
  // Sans invitation (hors iPhone, ou page déjà installée), rien : un `null` passé à replaceChildren s'affiche « null ».
  vue.replaceChildren(...[el('h1', { class: 'titre-page', texte: T('nav.ecouter') }), invitationIos(), carteEnCours(), el('div', { id: 'reprise' })].filter(Boolean))
  majReprise(true)
  if (!capacites.modules.bibliotheque) return
  const raccourcis = el('div')
  vue.append(raccourcis)
  api('/api/v1/raccourcis').then((r) => {
    const section = (cle, l, n) => (l.length ? [el('h2', { class: 'titre-section', texte: T(cle) }), el('ul', { class: 'liste' }, l.slice(0, n).map((e, _, tous) => ligne(e, tous)))] : [])
    raccourcis.replaceChildren(...section('raccourcis.recents', r.recents || [], 6), ...section('raccourcis.favoris', r.favoris || [], 10))
  }).catch(() => null)
  const activite = el('div')
  vue.append(activite)
  api('/api/v1/activite').then((a) => {
    if (!a.elements.length && !a.enCours) return
    activite.replaceChildren(el('h2', { class: 'titre-section', texte: T('activite.titre') }),
      a.enCours ? el('p', { class: 'discret', texte: T('activite.enCours', { n: a.enCours }) }) : null,
      el('ul', { class: 'liste-cartes' }, a.elements.slice(0, 5).map(ligneActivite)))
  }).catch(() => null)
  vue.append(el('h2', { class: 'titre-section', texte: T('accueil.albums') }))
  const grille = el('div', { class: 'carrousel' })
  vue.append(grille, squelette(2))
  try {
    const albums = await api('/api/v1/albums')
    vue.querySelector('[aria-busy]')?.remove()
    for (const a of albums.slice(-24).reverse()) grille.append(tuileAlbum(a))
    if (!albums.length) grille.replaceWith(el('p', { class: 'discret', texte: T('biblio.aucun') }))
  } catch (e) {
    vue.querySelector('[aria-busy]')?.remove()
    erreurVue(e, vue)
  }
}

/**
 * La carte « Reprendre » : ce qui jouait sur ce téléphone, et ce qui est en pause sur le PC. Redessinée
 * seulement quand ce qu'elle montre change (l'état du PC arrive plusieurs fois par seconde).
 */
let repriseSignature = ''
function majReprise(force) {
  const c = $('#reprise')
  if (!c || vueCourante !== 'ecouter') return
  const r = lireLocal(REPRISE_CLE, null)
  const ici_ = aReprendre(r) && !(ici.media && ici.id === r.id) ? r : null
  const pc = capacites && capacites.modules.lecteur && lecteur && lecteur.id && lecteur.enPause && (lecteur.position || 0) > 5 && !surTelephone() ? lecteur : null
  const sig = [ici_ && ici_.id + '@' + ici_.position, pc && pc.id + '@' + Math.floor(pc.position || 0)].join('|')
  if (!force && sig === repriseSignature) return
  repriseSignature = sig
  const lignes = []
  if (ici_) {
    lignes.push(el('li', { class: 'carte' },
      el('b', { texte: ici_.titre || '—' }), el('small', { class: 'discret', texte: ' · ' + T('reprise.surTelephone', { position: duree(ici_.position) }) }),
      el('div', { class: 'rangee' },
        capacites && capacites.modules.streaming ? el('button', { class: 'bouton bouton--plein', onclick: () => passerIci(ici_.id, ici_.position, ici_.rang, ici_.file), texte: T('reprise.ici') }) : null,
        capacites && capacites.modules.lecteur ? el('button', { class: 'bouton', onclick: () => { commande({ action: 'lire', ids: (ici_.file.length ? ici_.file : [ici_]).map((x) => x.id), depuis: ici_.id, position: ici_.position }); ecrireLocal(REPRISE_CLE, null); majReprise(true) }, texte: T('reprise.surPc') }) : null)))
  }
  if (pc) {
    lignes.push(el('li', { class: 'carte' },
      el('b', { texte: pc.titre || '—' }), el('small', { class: 'discret', texte: ' · ' + T('reprise.pcEnPause', { position: duree(pc.position || 0) }) }),
      el('div', { class: 'rangee' },
        el('button', { class: 'bouton bouton--plein', onclick: () => commande({ action: 'pause' }), texte: T('reprise.continuerPc') }),
        capacites.modules.streaming ? el('button', { class: 'bouton', onclick: () => passerIci(pc.id, pc.position || 0, pc.rang), texte: T('reprise.ecouterIci') }) : null)))
  }
  c.replaceChildren(...(lignes.length ? [el('h2', { class: 'titre-section', texte: T('reprise.titre') }), el('ul', { class: 'liste-cartes' }, lignes)] : []))
}

/** Une ligne de la boîte d'activité : un téléchargement du PC, fini, en erreur ou annulé. */
function ligneActivite(x) {
  return el('li', { class: 'carte' }, el('b', { texte: x.titre || '—' }),
    el('small', { class: x.etat === 'done' ? 'discret' : 'note', texte: ' · ' + T('activite.' + x.etat) + (x.erreur ? ' : ' + x.erreur : '') + ' · ' + jourCourt(Math.floor((x.le || 0) / 1000)) }))
}

// Les alertes dans l'application (choisies dans Réglages) : un téléchargement du PC qui finit ou échoue
// se dit en haut de la page, tant qu'elle est ouverte. Aucune notification du système n'est simulée.
let activiteVue = null
async function surveillerActivite() {
  if (!prefs.alertes || document.hidden || !capacites || !capacites.modules.bibliotheque) return
  const a = await api('/api/v1/activite').catch(() => null)
  if (!a) return
  const ids = new Set(a.elements.map((x) => x.id))
  if (activiteVue) for (const x of a.elements) if (!activiteVue.has(x.id)) etat(T('activite.alerte.' + (x.etat === 'done' ? 'fini' : 'echec'), { titre: x.titre || '—' }), x.etat === 'done')
  activiteVue = ids
}
setInterval(surveillerActivite, 30000)

// Un média qui vient en entier par la liaison (page publiée, iPhone) : sa progression, en haut de l'écran.
window.addEventListener('entube-chargement', (ev) => {
  const d = ev.detail || {}
  if (d.fini) return etat(T('connecte'), true)
  etat(d.total ? T('ici.chargementPct', { pct: Math.floor((d.fait / d.total) * 100) }) : T('ici.chargement'), true)
})

/**
 * Un média qui ne se lit pas (format, ou flux refusé par le lecteur du téléphone) : une fois, par la page
 * publiée, on le fait venir en entier et l'on reprend à la même position. Rend `true` si l'on réessaie.
 */
async function secoursLecture(media, position) {
  if (!window.EntubePorte || media.dataset.secours || media.src.startsWith('blob:')) return false
  media.dataset.secours = '1'
  try {
    const b = await window.EntubePorte.enEntier(media.dataset.tunnel || media.src.replace(location.origin, ''))
    if (!b) { media.dataset.trop = '1'; return false }
    media.addEventListener('loadedmetadata', () => { if (position > 0) media.currentTime = position }, { once: true })
    media.src = b
    media.play().catch(() => { ici.info = T('ici.toucherLire'); majLecteur() })
    return true
  } catch (e) { return false }
}

/**
 * L'adresse à donner au lecteur du téléphone. Par la page publiée, à la maison, une vidéo (un film) se lit en
 * continu par la connexion chiffrée du réseau local (certificat de ce PC installé sur le téléphone) : avance et
 * retour comme sur le PC, sans tout charger. Sinon, l'adresse reçue (flux par la liaison, ou média en mémoire).
 */
async function adresseMedia(m) {
  if (!window.EntubePorte || m.genre !== 'video' || !capacites || !capacites.https || !String(m.url).includes('/api/v1/media/')) return m.url
  const chemin = await window.EntubePorte.chemin().catch(() => null)
  if (chemin !== 'maison') return m.url
  const ici_ = '/api/v1/media/' + String(m.url).split('/api/v1/media/')[1]
  const locale = capacites.https.url.replace(/\/$/, '') + ici_
  // Joignable (certificat accepté) ? Une demande de quelques octets le dit, sinon on garde la liaison.
  const ok = await fetch(locale, { method: 'GET', headers: { Range: 'bytes=0-1' }, cache: 'no-store', mode: 'no-cors' }).then(() => true, () => false)
  return ok ? locale : m.url
}

// ── Les films en morceaux (fMP4, 6 s) : tout format, par n'importe quel chemin ──
// Le PC découpe le film à la demande (`/api/v1/segment/{id}/{n}`) ; la page fait venir les morceaux un à un et
// les donne au lecteur par Media Source Extensions (`ManagedMediaSource` sur l'iPhone, iOS 17.1 et plus).
const MSE = window.ManagedMediaSource || window.MediaSource
/** Le codec annoncé au lecteur, lu dans le premier morceau (`avcC` : profil, compatibilité, niveau). */
function codecsDe(o) {
  const trouve = (s) => { for (let i = 0; i + 4 < o.length; i++) if (o[i] === s.charCodeAt(0) && o[i + 1] === s.charCodeAt(1) && o[i + 2] === s.charCodeAt(2) && o[i + 3] === s.charCodeAt(3)) return i; return -1 }
  const h = (x) => x.toString(16).padStart(2, '0')
  const i = trouve('avcC')
  const v = i >= 0 ? 'avc1.' + h(o[i + 5]) + h(o[i + 6]) + h(o[i + 7]) : 'avc1.64001f'
  return trouve('mp4a') >= 0 ? v + ', mp4a.40.2' : v
}
/**
 * Lit le film `id` en morceaux dans `media`, à partir de `position`. Garde ~45 s d'avance, oublie ce qui est loin
 * derrière (la mémoire du téléphone), suit les sauts. `signaler(message)` : une erreur à montrer.
 *
 * Fluide par n'importe quelle liaison (retour du 1er déc. : « ça rame » en 4G) : la qualité s'adapte au temps
 * que met chaque morceau à venir (`source` → `haute` 1080p 5 Mbit/s → `moyenne` 720p 2,5 → `basse` 480p 1,2) ;
 * hors de la maison, on part de `moyenne`. Le morceau suivant se demande pendant qu'on place le précédent, et
 * le PC prépare d'avance les deux d'après.
 */
const QUALITES = ['basse', 'moyenne', 'haute', 'source']
async function lireEnMorceaux(media, id, position, signaler, audio, signal) {
  const chemin = window.EntubePorte ? await window.EntubePorte.chemin().catch(() => null) : 'maison'
  let qualite = chemin === 'distance' ? 'moyenne' : 'source'
  const d = await api('/api/v1/video/' + encodeURIComponent(id), { methode: 'POST', corps: { audio: audio || 0, qualite } })
  const abandonnee = () => signal && signal.aborted
  if (abandonnee()) return d
  const ms = new MSE()
  // ManagedMediaSource (iPhone) le demande ; AirPlay ne saurait de toute façon pas lire ces morceaux.
  media.disableRemotePlayback = true
  media.dataset.morceaux = '1'
  media.src = URL.createObjectURL(ms)
  await new Promise((ok) => ms.addEventListener('sourceopen', ok, { once: true }))
  const CIBLE = 45
  let rapides = 0
  // Le premier morceau d'une série (départ, saut) attend que le PC démarre : il ne compte pas pour la qualité.
  let premier = true
  const charger = async (n) => {
    const q = qualite
    const t0 = performance.now()
    const r = await fetch(d.base + n + '?t=' + encodeURIComponent(d.t) + '&q=' + q, { cache: 'no-store' })
    if (!r.ok) throw new Error(T('ici.morceauEchec'))
    const o = new Uint8Array(await r.arrayBuffer())
    const marge = (d.segment * 1000) / Math.max(1, performance.now() - t0)
    if (premier) premier = false
    else if (q === qualite) {
      const k = QUALITES.indexOf(qualite)
      if (marge < 1.4 && k > 0) { qualite = QUALITES[k - 1]; rapides = 0; etat(T('ici.qualiteBaisse'), true) }
      else if (marge > 3.5) { if (++rapides >= 4 && k < QUALITES.length - 1) { qualite = QUALITES[k + 1]; rapides = 0 } }
      else rapides = 0
    }
    return o
  }
  let suivant = Math.max(0, Math.min(d.morceaux - 1, Math.floor((position || 0) / d.segment)))
  etat(T('ici.chargement'), true)
  const premierMorceau = await charger(suivant)
  if (abandonnee()) return d
  let type = 'video/mp4; codecs="' + codecsDe(premierMorceau) + '"'
  if (MSE.isTypeSupported && !MSE.isTypeSupported(type)) throw new Error(T('fiche.formatIci'))
  const sb = ms.addSourceBuffer(type)
  sb.mode = 'segments'
  ms.duration = d.duree
  const attendreSb = () => new Promise((ok) => (sb.updating ? sb.addEventListener('updateend', ok, { once: true }) : ok()))
  const ajouter = async (o) => {
    await attendreSb()
    // Une autre qualité peut changer le profil de l'image : le lecteur en est prévenu.
    const t = 'video/mp4; codecs="' + codecsDe(o) + '"'
    if (t !== type && sb.changeType) { try { sb.changeType(t); type = t } catch (e) { /* même famille : ignoré */ } }
    sb.appendBuffer(o)
    await attendreSb()
  }
  await ajouter(premierMorceau)
  etat(T('connecte'), true)
  suivant++
  if (position > 0) media.currentTime = position
  let enCours = false
  let generation = 0
  const avance = () => {
    const t = media.currentTime
    for (let i = 0; i < sb.buffered.length; i++) if (sb.buffered.start(i) <= t + 0.5 && sb.buffered.end(i) > t) return sb.buffered.end(i) - t
    return 0
  }
  async function pomper() {
    if (enCours || ms.readyState === 'closed' || abandonnee()) return
    enCours = true
    const g = generation
    let attente = null
    try {
      while (g === generation && avance() < CIBLE && suivant < d.morceaux) {
        const o = await (attente || charger(suivant))
        attente = null
        if (g !== generation || abandonnee()) break
        suivant++
        // Le suivant se demande déjà, pendant qu'on place celui-ci.
        if (suivant < d.morceaux && avance() + d.segment < CIBLE) attente = charger(suivant)
        if (media.currentTime > 60) { await attendreSb(); sb.remove(0, media.currentTime - 45); await attendreSb() }
        await ajouter(o)
      }
      if (g === generation && suivant >= d.morceaux && ms.readyState === 'open') { await attendreSb(); ms.endOfStream() }
    } catch (e) {
      signaler(e.message)
    } finally {
      enCours = false
      if (attente) attente.catch(() => null)
      // Un saut pendant le chargement : on repart de la nouvelle place.
      if (g !== generation) setTimeout(pomper, 0)
    }
  }
  media.addEventListener('timeupdate', pomper, { signal })
  media.addEventListener('seeking', () => {
    if (avance() > 0) return
    generation++
    premier = true
    suivant = Math.max(0, Math.floor(media.currentTime / d.segment))
    setTimeout(pomper, 0)
  }, { signal })
  ms.addEventListener('startstreaming', pomper)
  pomper()
  return d
}
/** Lire en morceaux plutôt qu'à l'adresse reçue ? Un film, sur un téléphone qui sait le faire : si le format ne se
 * lit pas directement, ou si l'adresse passe par la liaison (page publiée, loin de la maison). */
const enMorceaux = (video, url, refuse) => !!(MSE && video && capacites && capacites.modules.streaming && (refuse || (window.EntubePorte && typeof url === 'string' && url.startsWith('/'))))

/** Un fichier que ce téléphone ne lit pas : on le dit, et l'on propose de le lire sur le PC. */
function formatIllisible(id, message) {
  etat(message || T('fiche.formatIci'), false)
  if (capacites && capacites.modules.lecteur && confirm((message || T('fiche.formatIci')) + '\n\n' + T('ici.lirePcPlutot'))) {
    choisirSortie('pc', true)
    commande({ action: 'lire', ids: [id] })
  }
}

let rayon = 'artistes'
async function vueBibliotheque() {
  const vue = $('#vue')
  const rayons = ['artistes', 'albums', 'titres', 'videos', ...(capacites.modules.streaming || HL.liste.length ? ['horsLigne'] : [])]
  const segments = el('div', { class: 'segments', role: 'tablist' }, rayons.map((r) => el('button', { role: 'tab', 'aria-selected': String(rayon === r), onclick: () => { rayon = r; vueBibliotheque() }, texte: T('biblio.' + r) })))
  const corps = el('div', {}, squelette(6))
  vue.replaceChildren(el('h1', { class: 'titre-page', texte: T('nav.bibliotheque') }), segments, corps)
  try {
    if (rayon === 'artistes') {
      const l = await api('/api/v1/artistes')
      corps.replaceChildren(l.length ? el('ul', { class: 'liste' }, l.map((a) => el('li', {}, el('button', { class: 'ligne', onclick: () => ouvrirArtiste(a.nom) },
        vignette(a.vignette, 'vignette vignette--ronde'),
        el('span', {}, el('b', { texte: a.nom }), el('small', { texte: T('artiste.nombres', { albums: a.albums, titres: a.titres }) })))))) : el('p', { class: 'discret', texte: T('biblio.aucun') }))
    } else if (rayon === 'albums') {
      const l = await api('/api/v1/albums')
      corps.replaceChildren(l.length ? el('div', { class: 'grille' }, l.map(tuileAlbum)) : el('p', { class: 'discret', texte: T('biblio.aucun') }))
    } else if (rayon === 'horsLigne') {
      corps.className = 'hors-ligne'
      await rendreHorsLigne(corps)
    } else await listeTitres(corps, rayon === 'videos' ? 'video' : 'audio')
  } catch (e) {
    corps.replaceChildren()
    erreurVue(e, corps)
  }
}

/** Les titres (ou les vidéos), par pages de 60. */
async function listeTitres(corps, genre) {
  let numero = 0
  const total = el('p', { class: 'discret', role: 'status' })
  const liste = el('ul', { class: 'liste' })
  const plus = el('button', { class: 'bouton', hidden: true, texte: T('biblio.plus') })
  corps.replaceChildren(total, liste, el('p', {}, plus))
  async function remplir() {
    const p = await api('/api/v1/bibliotheque?genre=' + genre + '&page=' + numero)
    total.textContent = p.total ? T('biblio.total', { n: p.total }) : T('biblio.aucun')
    for (const e of p.elements) liste.append(ligne(e, null))
    plus.hidden = (numero + 1) * p.taille >= p.total
  }
  plus.addEventListener('click', () => { numero++; remplir().catch((e) => erreurVue(e, corps)) })
  await remplir()
}

let recherche = ''
let minuterie = null
function vueRechercher() {
  const vue = $('#vue')
  const champ = el('input', { class: 'champ champ--recherche', type: 'search', placeholder: T('biblio.chercher'), value: recherche, 'aria-label': T('biblio.chercher'), enterkeyhint: 'search' })
  const resultats = el('div')
  vue.replaceChildren(el('h1', { class: 'titre-page', texte: T('nav.rechercher') }), champ, resultats)
  const chercher = async () => {
    recherche = champ.value
    if (recherche.trim().length < 2) return resultats.replaceChildren()
    resultats.replaceChildren(squelette(4))
    try {
      // La recherche unifiée (MOBILE-UI-03) : artistes, personnes, puis titres.
      const r = await api('/api/v1/recherche?q=' + encodeURIComponent(recherche))
      resultats.replaceChildren()
      if (r.artistes.length) resultats.append(el('h2', { class: 'titre-section', texte: T('recherche.artistes') }), el('div', { class: 'puces' }, r.artistes.map((a) => el('button', { class: 'puce', onclick: () => ouvrirArtiste(a.nom) }, a.nom + ' · ' + a.titres))))
      if (r.personnes.length) resultats.append(el('h2', { class: 'titre-section', texte: T('recherche.personnes') }), el('div', { class: 'puces' }, r.personnes.map((p) => el('button', { class: 'puce', onclick: () => ouvrirPersonne(p.wikidata) }, p.nom))))
      resultats.append(el('h2', { class: 'titre-section', texte: T('recherche.titres') }), r.total ? el('ul', { class: 'liste' }, r.elements.map((e) => ligne(e, null))) : el('p', { class: 'discret', texte: T('biblio.aucun') }))
    } catch (e) {
      resultats.replaceChildren()
      erreurVue(e, resultats)
    }
  }
  champ.addEventListener('input', () => {
    clearTimeout(minuterie)
    // Recherche différée : une requête quand on s'arrête de taper.
    minuterie = setTimeout(chercher, 300)
  })
  if (recherche) chercher()
  setTimeout(() => champ.focus(), 50)
}

function vueReglages() {
  const a = capacites.appareil
  const droits = a.scopes.map((s) => T('droit.' + s.replace('.', '_'))).join(', ')
  const oublier = el('button', { class: 'bouton', texte: T('reglages.oublier') })
  oublier.addEventListener('click', async () => {
    if (!confirm(T('reglages.oublierConfirmer'))) return
    await api('/api/v1/oublier', { methode: 'POST', corps: {} }).catch(() => null)
    oublierLocalement(null)
  })
  $('#vue').replaceChildren(
    el('h1', { class: 'titre-page', texte: T('nav.reglages') }),
    el('div', { class: 'carte' }, el('b', { texte: a.nom }), el('p', { class: 'discret', texte: T('reglages.droits', { droits }) }), oublier),
    carteNavigation(),
    carteConnexion(),
    carteDonnees(),
    carteDisponibilite(),
    carteHttps(),
    carteInstallation(),
    window.isSecureContext ? null : el('p', { class: 'note', texte: T('reglages.http') }))
  remplirChemin()
}

/** « Connexion » (§ 19.12) : à quel PC, chiffrée ou non, la version d'EnTube, et un test de rapidité. */
function carteConnexion() {
  const resultat = el('p', { class: 'discret', role: 'status', 'aria-live': 'polite' })
  const tester = el('button', { class: 'bouton bouton--doux', texte: T('connexion.tester') })
  const mesures = []
  // Le Veilleur (il rouvre EnTube fermé) et la fraîcheur de l'état reçu du PC.
  const veilleur = el('li', { class: 'dispo__non', hidden: true })
  api('/api/v1/distance').then((d) => {
    if (!d || !d.actif) return
    veilleur.hidden = false
    veilleur.className = d.veilleur ? 'dispo__ok' : 'dispo__non'
    veilleur.textContent = T(d.veilleur ? 'connexion.veilleurOui' : 'connexion.veilleurNon')
  }).catch(() => null)
  const synchro = el('li')
  const majSynchro = () => {
    const s = derniereSynchro ? Math.round((Date.now() - derniereSynchro) / 1000) : null
    // Le flux d'état ouvert dit à lui seul que le PC répond (il se tait quand rien ne change).
    synchro.className = (source && source.readyState === 1) || (s !== null && s < 60) ? 'dispo__ok' : 'dispo__non'
    synchro.textContent = s === null ? T('connexion.synchroJamais') : T('connexion.synchro', { s })
    if (synchro.isConnected) setTimeout(majSynchro, 5000)
  }
  setTimeout(majSynchro, 0)
  const reconnecter = el('button', { class: 'bouton bouton--doux', texte: T('connexion.reconnecter') })
  reconnecter.addEventListener('click', () => { attente = 2000; if (capacites && capacites.modules.lecteur) ouvrirFlux(); resultat.textContent = T('connexion.reconnexionLancee') })
  const copie = el('pre', { class: 'diagnostic', hidden: true })
  const diagnostic = el('button', { class: 'bouton bouton--doux', texte: T('connexion.diagnostic') })
  diagnostic.addEventListener('click', async () => {
    const t = await texteDiagnostic(mesures)
    try {
      await navigator.clipboard.writeText(t)
      resultat.textContent = T('connexion.diagnosticCopie')
    } catch (e) {
      // Pas de presse-papiers (page en clair) : le texte se montre, à sélectionner.
      copie.textContent = t
      copie.hidden = false
    }
  })
  tester.addEventListener('click', async () => {
    tester.disabled = true
    mesures.length = 0
    try {
      for (let k = 0; k < 5; k++) {
        const t0 = performance.now()
        await api('/api/v1/capacites')
        mesures.push(performance.now() - t0)
      }
      mesures.sort((a, b) => a - b)
      resultat.textContent = T('connexion.resultat', { mediane: Math.round(mesures[2]), pire: Math.round(mesures[4]) })
    } catch (e) {
      resultat.textContent = e.message
    } finally {
      tester.disabled = false
    }
  })
  return el('div', { class: 'carte' },
    el('b', { texte: T('connexion.titre') }),
    el('ul', { class: 'dispo__liste' },
      window.EntubePorte ? null : el('li', { class: 'dispo__ok', texte: T('connexion.pc', { adresse: location.host }) }),
      window.EntubePorte ? el('li', { class: 'dispo__ok', id: 'chemin', texte: T('porte.recherche') }) : null,
      el('li', { class: window.isSecureContext ? 'dispo__ok' : 'dispo__non', texte: T(window.isSecureContext ? 'connexion.chiffree' : 'connexion.enClair') }),
      capacites.entube ? el('li', { class: 'dispo__ok', texte: T('connexion.version', { version: capacites.entube }) }) : null,
      el('li', { class: navigator.onLine ? 'dispo__ok' : 'dispo__non', texte: T(navigator.onLine ? 'connexion.reseau' : 'connexion.sansReseau') })),
    el('ul', { class: 'dispo__liste' }, veilleur, synchro),
    el('div', { class: 'rangee' }, tester, reconnecter, diagnostic), resultat, copie)
}

/** Le diagnostic à copier : de quoi comprendre un souci, sans aucun secret (ni jeton, ni identifiant). */
async function texteDiagnostic(mesures) {
  const chemin = window.EntubePorte ? await window.EntubePorte.chemin().catch(() => null) : 'local'
  const c = navigator.connection
  const l = await listeHorsLigne().catch(() => [])
  return [
    'EnTube (téléphone) — diagnostic du ' + new Date().toISOString(),
    'EnTube sur le PC : ' + ((capacites && capacites.entube) || '?'),
    'Chemin : ' + (chemin || '?') + (window.EntubePorte ? ' (page publiée)' : ' (réseau local)'),
    'Connexion chiffrée : ' + (window.isSecureContext ? 'oui' : 'non'),
    'Réseau du téléphone : ' + (navigator.onLine ? 'oui' : 'non') + (c && c.type ? ' · ' + c.type : '') + (c && c.effectiveType ? ' · ' + c.effectiveType : ''),
    'Dernier état reçu du PC : ' + (derniereSynchro ? Math.round((Date.now() - derniereSynchro) / 1000) + ' s' : 'jamais'),
    'Flux d’état ouvert : ' + (source ? 'oui' : 'non'),
    'Temps de réponse : ' + (mesures.length ? mesures.map((x) => Math.round(x) + ' ms').join(', ') : 'non mesuré'),
    'Sur ce téléphone : ' + l.length + ' titre(s), ' + octets(l.reduce((n, e) => n + (e.taille || 0), 0)) + ' · ' + HL.partiels.length + ' coupé(s)',
    'Préférences : Wi-Fi seulement ' + (prefs.wifiSeul ? 'oui' : 'non') + ', limite ' + (prefs.limite ? octets(prefs.limite) : 'aucune') + ', en charge ' + (prefs.enCharge ? 'oui' : 'non'),
    'Application installée : ' + (installee() ? 'oui' : 'non'),
    'Navigateur : ' + navigator.userAgent,
  ].join('\n')
}

/** « Données et stockage » : Wi-Fi seulement, place maximale, mise à jour en charge seulement. */
function carteDonnees() {
  const wifi = el('input', { type: 'checkbox' })
  wifi.checked = prefs.wifiSeul
  wifi.addEventListener('change', () => { prefs.wifiSeul = wifi.checked; garderPrefs() })
  const alertes = el('input', { type: 'checkbox' })
  alertes.checked = prefs.alertes
  alertes.addEventListener('change', () => { prefs.alertes = alertes.checked; garderPrefs(); activiteVue = null; surveillerActivite() })
  const charge = el('input', { type: 'checkbox' })
  charge.checked = prefs.enCharge
  charge.addEventListener('change', () => { prefs.enCharge = charge.checked; garderPrefs() })
  const Go = 1e9
  const limite = el('select', { class: 'champ', 'aria-label': T('donnees.limite') },
    [0, 1, 2, 5, 10, 20, 50].map((n) => el('option', { value: String(n * Go), texte: n ? n + ' Go' : T('donnees.sansLimite') })))
  limite.value = String(prefs.limite || 0)
  if (limite.value !== String(prefs.limite || 0)) limite.value = '0'
  limite.addEventListener('change', () => { prefs.limite = Number(limite.value) || 0; garderPrefs() })
  const place = el('p', { class: 'discret' })
  ;(async () => {
    const l = await listeHorsLigne().catch(() => [])
    const e = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate().catch(() => null) : null
    place.textContent = T('horsLigne.resume', { n: l.length, taille: octets(l.reduce((n, x) => n + (x.taille || 0), 0)) }) + (e && e.quota ? ' · ' + T('horsLigne.libre', { libre: octets(Math.max(0, e.quota - e.usage)) }) : '')
  })()
  return el('div', { class: 'carte' },
    el('b', { texte: T('donnees.titre') }),
    el('label', { class: 'rangee' }, wifi, el('span', { texte: T('donnees.wifiSeul') })),
    el('p', { class: 'discret', texte: T('donnees.wifiAide') }),
    el('label', { class: 'rangee' }, el('span', { texte: T('donnees.limite') }), limite),
    el('label', { class: 'rangee' }, charge, el('span', { texte: T('donnees.enCharge') })),
    el('label', { class: 'rangee' }, alertes, el('span', { texte: T('activite.alertes') })),
    place)
}
// Le chemin de la liaison (§ 19.3), rempli dès qu'il est connu.
function remplirChemin() {
  if (!window.EntubePorte) return
  window.EntubePorte.chemin().then((c) => { const li = $('#chemin'); if (li && c) li.textContent = T('porte.detail.' + c) })
}

/**
 * « Ce PC » (§ 19.5) : ce qui est joignable, chaque chose à part — EnTube ouvert ou en arrière-plan,
 * ce que fait la fermeture de sa fenêtre, le démarrage avec Windows, et chaque disque de la
 * bibliothèque. Le PC éteint ou injoignable se voit sans lui : l'application passe hors connexion.
 */
function carteDisponibilite() {
  const carte = el('div', { class: 'carte dispo' }, el('b', { texte: T('pc.titre') }), el('p', { class: 'discret', texte: T('chargement') }))
  api('/api/v1/disponibilite').then((d) => {
    if (!d || d.fermeture === undefined) return carte.remove()
    const ligne = (ok, texte) => el('li', { class: ok ? 'dispo__ok' : 'dispo__non', texte })
    const disques = (d.disques || []).map((x) => ligne(x.present, T(x.present ? 'pc.disque' : 'pc.disqueAbsent', { racine: x.racine, nom: x.nom || '' })))
    carte.replaceChildren(
      el('b', { texte: T('pc.titre') }),
      el('ul', { class: 'dispo__liste' },
        ligne(true, T(d.fenetreOuverte ? 'pc.fenetre' : 'pc.arrierePlan')),
        ligne(d.fermeture === 'tray', T(d.fermeture === 'tray' ? 'pc.fermetureGarde' : d.fermeture === 'ask' ? 'pc.fermetureDemande' : 'pc.fermetureQuitte')),
        ligne(d.demarrageSession, T(d.demarrageSession ? 'pc.demarrage' : 'pc.sansDemarrage')),
        ...disques),
      d.fermeture === 'tray' && d.demarrageSession ? null : el('p', { class: 'discret', texte: T('pc.conseil') }))
  }).catch(() => carte.remove())
  return carte
}

/** En clair, alors que le PC offre la connexion chiffrée : installer son autorité, puis y passer (§ 19.2). */
function carteHttps() {
  if (window.isSecureContext || !capacites.https) return null
  return el('div', { class: 'carte' },
    el('b', { texte: T('https.titre') }),
    el('p', { texte: T('https.aide') }),
    el('ol', {}, el('li', {}, el('a', { href: capacites.https.certificat, texte: T('https.etape1') })),
      el('li', {}, el('a', { href: capacites.https.url + '#j=' + jeton, texte: T('https.etape2') }))),
    el('p', { class: 'discret', texte: T('https.installer') }))
}

/** Réglages ▸ Navigation : Classique (les onglets) ou Molette (à la manière d'un baladeur). */
function carteNavigation() {
  const choix = (n) => el('button', { class: 'appareil', 'aria-current': (prefs.navigation || 'classique') === n ? 'true' : null, onclick: () => { choisirNavigation(n); vueReglages() } },
    icone(n === 'molette' ? 'molette' : 'bibliotheque'), el('span', {}, T('navigation.' + n), el('small', { texte: T('navigation.' + n + 'Detail') })), (prefs.navigation || 'classique') === n ? icone('coche') : null)
  return el('div', { class: 'carte' }, el('b', { texte: T('navigation.titre') }), el('div', { class: 'liste-choix' }, choix('classique'), choix('molette')))
}

// ── L'application installée (§ 19.2) ──
// Chrome (Android) propose l'installation quand la page le permet : on garde l'invitation pour un bouton.
let invitation = null
window.addEventListener('beforeinstallprompt', (ev) => {
  ev.preventDefault()
  invitation = ev
  if (vueCourante === 'reglages') vueReglages()
})
const installee = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true
const surIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
/** Firefox sur iPhone (son menu n'est pas celui de Safari). */
const surFirefoxIos = () => /FxiOS/.test(navigator.userAgent)
/** La marche à suivre pour poser EnTube sur l'écran d'accueil d'un iPhone : celle du navigateur utilisé d'abord. */
function etapesIos() {
  const safari = [el('b', { class: 'discret', texte: T('installer.dansSafari') }), el('ol', { class: 'etapes' }, el('li', { texte: T('installer.safari1') }), el('li', { texte: T('installer.safari2') }), el('li', { texte: T('installer.safari3') }))]
  const firefox = [el('b', { class: 'discret', texte: T('installer.dansFirefox') }), el('ol', { class: 'etapes' }, el('li', { texte: T('installer.firefox1') }), el('li', { texte: T('installer.firefox2') }))]
  return surFirefoxIos() ? [...firefox, ...safari] : [...safari, ...firefox]
}
function carteInstallation() {
  const c = el('div', { class: 'carte' }, el('b', { texte: T('installer.titre') }))
  if (installee()) {
    c.append(el('p', { class: 'discret', texte: T('installer.installee') }))
    return c
  }
  if (invitation) {
    c.append(el('p', {}, el('button', { class: 'bouton bouton--plein', texte: T('installer.bouton'), onclick: async () => { invitation.prompt(); await invitation.userChoice.catch(() => null); invitation = null; vueReglages() } })))
  } else if (surIos()) {
    c.append(...etapesIos())
  } else {
    c.append(el('p', { texte: T('installer.android') }))
  }
  // L'application installée de l'iPhone reprend l'association du navigateur toute seule (code de transfert).
  c.append(el('p', { class: 'discret', texte: T('installer.associer') }))
  return c
}
/**
 * Sur un iPhone où EnTube n'est pas encore sur l'écran d'accueil : l'invitation, une seule fois (iOS ne propose
 * jamais de lui-même d'installer une page — retour du 29 nov. : « ça ne me propose pas »).
 */
const INVITATION_CLE = 'entube-invitation-ios'
function invitationIos() {
  if (!surIos() || installee() || lireLocal(INVITATION_CLE, false)) return null
  const c = el('div', { class: 'carte invitation' },
    el('div', { class: 'invitation__tete' }, el('img', { src: 'apple-touch-icon.png', alt: '', width: 48, height: 48 }), el('div', {}, el('b', { texte: T('installer.titre') }), el('p', { class: 'discret', texte: T('installer.pourquoi') }))),
    ...etapesIos(),
    el('p', { class: 'discret', texte: T('installer.associer') }),
    el('button', { class: 'bouton bouton--plein', texte: T('installer.compris'), onclick: () => { ecrireLocal(INVITATION_CLE, true); c.remove() } }))
  return c
}


// ── Les pages par-dessus : fiche, personne, artiste, album (une pile, « Retour » remonte) ──
const pile = []
function fermerPages() {
  pile.length = 0
  const f = $('#fiche')
  f.hidden = true
  f.replaceChildren()
}
async function montrerPage() {
  const f = $('#fiche')
  const rendu = pile.at(-1)
  if (!rendu) return fermerPages()
  f.hidden = false
  f.scrollTop = 0
  const retour = el('button', { class: 'retour', onclick: () => history.back(), texte: '‹ ' + T('fiche.retour') })
  const corps = el('div', {}, squelette(4))
  f.replaceChildren(retour, corps)
  try {
    await rendu(corps)
  } catch (e) {
    corps.replaceChildren()
    erreurVue(e, corps)
  }
  const titre = f.querySelector('h1')
  f.setAttribute('aria-label', titre ? titre.textContent : T('fiche.titre'))
  // Le focus va dans la page ouverte : un lecteur d'écran la lit depuis son début.
  retour.focus({ preventScroll: true })
}
const ouvrirPage = (rendu) => { pile.push(rendu); history.pushState({ entube: 'page' }, ''); montrerPage() }
// Le bouton Retour du téléphone (§ 19.2) : il referme le lecteur, puis remonte la pile des pages.
window.addEventListener('popstate', () => {
  if (L.feuille && !L.feuille.hidden) return fermerFeuille(true)
  if (!$('#lecteur').hidden) return fermerLecteur(true)
  if (pile.length) { pile.pop(); montrerPage() }
})
const ouvrirFiche = (id) => ouvrirPage((c) => rendreFiche(c, id))
const ouvrirPersonne = (q) => ouvrirPage((c) => rendrePersonne(c, q))
const ouvrirArtiste = (nom) => {
  // Depuis le lecteur : la page de l'artiste prend sa place dans l'historique (Retour revient avant).
  const depuisLecteur = !$('#lecteur').hidden && history.state && history.state.entube === 'lecteur'
  fermerLecteur(true)
  if (!depuisLecteur) return ouvrirPage((c) => rendreArtiste(c, nom))
  pile.push((c) => rendreArtiste(c, nom))
  history.replaceState({ entube: 'page' }, '')
  montrerPage()
}
const ouvrirAlbum = (artiste, album) => ouvrirPage((c) => rendreAlbum(c, artiste, album))

function bio(b) {
  if (!b) return null
  return el('div', {}, el('p', { texte: b.texte }), el('p', { class: 'discret' }, T('bio.source', { licence: b.licence }), ' ', b.page ? el('a', { href: b.page, target: '_blank', rel: 'noopener noreferrer', texte: 'Wikipédia' }) : null))
}
/** Lecture et Aléatoire, comme en tête d'un album. */
const boutonsLecture = (ids) => ((capacites.modules.lecteur || jouerIci()) && ids.length
  ? el('div', { class: 'rangee rangee--egale' },
    el('button', { class: 'bouton bouton--doux', onclick: () => lire(ids) }, icone('lecture'), T('album.lecture')),
    el('button', { class: 'bouton bouton--doux', onclick: () => melanger(ids) }, icone('aleatoire'), T('album.aleatoire')))
  : null)

async function rendreAlbum(c, artiste, nom) {
  const titres = await api('/api/v1/album?artiste=' + encodeURIComponent(artiste) + '&nom=' + encodeURIComponent(nom))
  connaitre(titres)
  const ids = titres.map((x) => x.id)
  const premier = titres.find((x) => x.vignette)
  const total = titres.reduce((s, x) => s + (x.duree || 0), 0)
  const plusieursDisques = new Set(titres.map((x) => x.disque || 0)).size > 1
  remplir(c, ...[
    el('div', { class: 'album-tete' }, vignette(premier ? premier.id : null, 'album-tete__image'),
      el('h1', { class: 'album-tete__titre', texte: nom }),
      el('button', { class: 'lien album-tete__artiste', onclick: () => ouvrirArtiste(artiste), texte: artiste }),
      el('p', { class: 'discret', texte: [titres[0] && titres[0].annee, T('album.duree', { n: titres.length, duree: duree(total) })].filter(Boolean).join(' · ') })),
    boutonsLecture(ids),
    actionsAlbum(artiste, nom, titres),
    el('ol', { class: 'pistes' }, titres.map((x, i) => el('li', {}, el('button', { class: 'piste', 'data-id': x.id, onclick: () => (capacites.modules.lecteur || jouerIci() ? lire(ids, x.id) : ouvrirFiche(x.id)) },
      el('span', { class: 'piste__num', texte: (plusieursDisques && x.disque ? x.disque + '-' : '') + (x.piste || i + 1) }),
      el('span', { class: 'piste__titre' }, el('b', { texte: x.titre || '—' }), x.artiste && x.artiste !== artiste ? el('small', { texte: x.artiste }) : null),
      el('span', { class: 'piste__duree', texte: duree(x.duree) })),
    el('button', { class: 'plus', 'aria-label': T('fiche.titre'), onclick: () => ouvrirFiche(x.id) }, '⋯'))))].filter(Boolean))
  majEnLecture()
}

/** Une action d'album : une icône dans un rond, son nom court dessous ; `long` : le nom complet (lecteur d'écran). */
function action(icon, court, long, onclick, principale) {
  return el('button', { class: 'action' + (principale ? ' action--plein' : ''), 'aria-label': long, onclick }, el('span', { class: 'action__rond' }, icone(icon)), el('span', { class: 'action__nom', texte: court }))
}
/** Les actions d'un album, en une rangée d'icônes : Partager, Télécharger, Garder à jour. */
function actionsAlbum(artiste, nom, titres) {
  const l = []
  if (capacites.modules.partages) l.push(action('partager', T('album.partager'), T('sharo.partager'), () => ouvrirPage((p) => rendrePartagerSharo(p, { genre: 'album', artiste, album: nom }))))
  if (capacites.modules.streaming) {
    l.push(action('telecharger', T('album.telecharger'), T('horsLigne.telechargerAlbum'), async (ev) => {
      const b = ev.currentTarget
      if (!(await demanderIci(titres.map((x) => ({ ...x, album: x.album || nom }))))) return
      b.disabled = true
      etat(T('horsLigne.lance'), true)
    }))
    l.push(boutonGarder(artiste, nom, titres))
  }
  return l.length ? el('div', { class: 'actions' }, l) : null
}
/** « Garder cet album à jour sur ce téléphone » : ses titres maintenant, les nouveaux ensuite. */
function boutonGarder(artiste, album, titres) {
  const b = action('synchro', '', '', null)
  const maj = () => { const oui = estGarde(artiste, album); b.querySelector('.action__nom').textContent = T(oui ? 'album.garde' : 'album.garder'); b.setAttribute('aria-label', T(oui ? 'garder.arreter' : 'garder.commencer')); b.setAttribute('aria-pressed', String(oui)) }
  b.addEventListener('click', async () => {
    if (estGarde(artiste, album)) await arreterGarde(artiste, album)
    else if (await demanderIci(titres.map((x) => ({ ...x, album: x.album || album })))) ecrireLocal(GARDES_CLE, [...gardes(), { artiste, album }])
    maj()
  })
  maj()
  return b
}
/** Ne plus garder un album à jour ; ses copies restent, sauf si l'on demande de les retirer. */
async function arreterGarde(artiste, album) {
  ecrireLocal(GARDES_CLE, gardes().filter((g) => !(g.artiste === artiste && g.album === album)))
  await listeHorsLigne()
  const copies = HL.liste.filter((e) => e.album === album && (e.artiste === artiste || !e.artiste))
  if (copies.length && confirm(T('garder.retirerCopies', { n: copies.length }))) for (const e of copies) await supprimerHorsLigne(e.id)
}

async function rendreArtiste(c, nom) {
  const [a, albums] = await Promise.all([api('/api/v1/artiste?nom=' + encodeURIComponent(nom)), api('/api/v1/albums?artiste=' + encodeURIComponent(nom)).catch(() => [])])
  const f = a.fiche
  const ids = a.titres.map((x) => x.id)
  remplir(c, ...[
    el('div', { class: 'artiste-tete' }, f && f.photo ? el('img', { class: 'artiste-tete__image', src: f.photo.image, alt: '' }) : vignette(albums[0] && albums[0].vignette, 'artiste-tete__image'),
      el('h1', { class: 'artiste-tete__nom', texte: (f && f.nom) || a.nom }),
      f ? el('p', { class: 'discret', texte: [f.zone, f.debut ? f.debut + (f.fin ? '–' + f.fin : '') : null, (f.genres || []).slice(0, 3).join(', ')].filter(Boolean).join(' · ') }) : null),
    boutonsLecture(ids),
    boutonPartager({ genre: 'artiste', artiste: a.nom })].filter(Boolean))
  if (albums.length) c.append(el('h2', { class: 'titre-section', texte: T('artiste.albums') }), el('div', { class: 'carrousel' }, albums.map(tuileAlbum)))
  if (a.titres.length) c.append(el('h2', { class: 'titre-section', texte: T('artiste.titres') + ' · ' + a.titres.length }), el('ul', { class: 'liste' }, a.titres.slice(0, 50).map((e) => ligne(e, a.titres))))
  if (f) {
    if (f.description) c.append(el('h2', { class: 'titre-section', texte: T('artiste.apropos') }), el('p', { texte: f.description }))
    c.append(bio(f.bio) || '')
    const noms = (l) => el('div', { class: 'puces' }, l.map((m) => el('span', { class: 'puce puce--fixe', texte: m.nom + (m.debut ? ' · ' + m.debut + (m.fin ? '–' + m.fin : '') : '') })))
    if ((f.membres || []).length) c.append(el('h2', { class: 'titre-section', texte: T('artiste.membres') }), noms(f.membres))
    if ((f.groupes || []).length) c.append(el('h2', { class: 'titre-section', texte: T('artiste.groupes') }), noms(f.groupes))
    if ((f.clips || []).length) c.append(el('h2', { class: 'titre-section', texte: T('artiste.clips') }), el('ul', { class: 'credits' }, f.clips.slice(0, 12).map((x) => el('li', {}, el('a', { href: x.url, target: '_blank', rel: 'noopener noreferrer', texte: (x.annee ? x.annee + ' · ' : '') + x.titre })))))
    c.append(el('p', { class: 'discret', texte: T('fiche.source', { source: f.source || 'MusicBrainz', licence: 'CC0' }) }))
  } else c.append(el('p', { class: 'discret', texte: T('artiste.nonIdentifie') }))
  majEnLecture()
}

async function rendreFiche(c, id) {
  const e = await api('/api/v1/element/' + encodeURIComponent(id))
  if (e && e.titre) connaitre([{ ...e, id }])
  const info = el('p', { class: 'discret', role: 'status' })
  const indispo = (b) => { if (!e.disponible) b.disabled = true; return b }
  const lireB = capacites.modules.lecteur ? indispo(action('lecture', T('fiche.lireCourt'), T('fiche.lire'), () => commande({ action: 'lire', ids: [id] }).then(() => { info.textContent = T('fiche.lance') }), true)) : null
  const file = capacites.modules.lecteur || surTelephone() ? indispo(action('file', T('fiche.fileCourt'), T('fiche.file'), () => ajouterFile([id]).then(() => { info.textContent = T('fiche.ajoute') }))) : null
  // Écouter ou regarder ici : par le lecteur unique du téléphone (jamais un second lecteur dans la fiche) ; le PC
  // se tait, un autre téléphone s'arrête (une seule lecture à la fois).
  const ici = (e.lisibleIci || (e.enMorceaux && MSE)) && e.disponible ? action('telephone', T(e.genre === 'video' ? 'fiche.regarder' : 'fiche.ecouter'), T(e.genre === 'video' ? 'fiche.regarder' : 'fiche.ecouter'), () => { choisirSortie('telephone', true); passerIci(id, 0, 0, [{ id, titre: e.titre, artiste: e.artiste, genre: e.genre }]); ouvrirLecteur() }) : null
  await listeHorsLigne()
  const garder = e.lisibleIci && e.disponible && capacites.modules.streaming && !HL.liste.some((x) => x.id === id)
    ? action('telecharger', T('album.telecharger'), T('horsLigne.telechargerAlbum'), async (ev) => { const b = ev.currentTarget; if (!(await demanderIci([{ id, titre: e.titre, artiste: e.artiste, album: e.album, piste: e.piste, duree: e.duree, vignette: e.vignette }]))) return; b.disabled = true; info.textContent = T('horsLigne.lance') })
    : null
  // Favori et Modifier (droit de modifier) : dans la même rangée d'icônes.
  const favori = capacites.modules.edition ? action('coeur', T('fiche.favori'), T('fiche.favori'), () => api('/api/v1/favori/' + encodeURIComponent(id), { methode: 'POST', corps: {} }).then(() => { info.textContent = T('fiche.favoriFait') }, (x) => { info.textContent = x.message })) : null
  const modifier = capacites.modules.edition ? action('crayon', T('fiche.modifierCourt'), T('fiche.modifier'), () => formulaireInfos(c, id, e, info)) : null
  const artiste = e.artiste ? el('button', { class: 'lien', onclick: () => ouvrirArtiste(e.artiste), texte: e.artiste }) : null
  // Sans valeurs nulles : replaceChildren écrirait « null » en texte.
  remplir(c, ...[
    el('div', { class: 'entete' }, vignette(e.vignette ? e.id : null, ''),
      el('div', {}, el('h2', { texte: (e.oeuvre && e.oeuvre.titre) || e.titre || '—' }), el('p', { class: 'discret' }, artiste, artiste ? ' · ' : '', [e.album, (e.oeuvre && e.oeuvre.annee) || e.annee, e.duree ? duree(e.duree) : null].filter(Boolean).join(' · ')))),
    !e.disponible ? el('p', { class: 'note', texte: T('fiche.absent') }) : null,
    el('div', { class: 'actions actions--grille' }, [lireB, file, ici, garder, favori, modifier].filter(Boolean)), info].filter(Boolean))
  const o = e.oeuvre
  if (o) {
    if (o.description) c.append(el('h3', { texte: T('fiche.presentation') }), el('p', { texte: o.description }))
    if ((o.genres || []).length) c.append(el('p', { class: 'discret', texte: o.genres.join(' · ') }))
    if ((o.credits || []).length) {
      c.append(el('h3', { texte: T('fiche.equipe') }), el('ul', { class: 'credits' }, o.credits.map((x) => el('li', {}, x.personne ? el('button', { class: 'lien', onclick: () => ouvrirPersonne(x.personne), texte: x.nom }) : el('b', { texte: x.nom }), ' ', el('span', { class: 'discret', texte: x.personnage || T('role.' + x.role) })))))
    }
    c.append(el('p', { class: 'discret', texte: T('fiche.source', { source: o.source || '', licence: o.licence || '' }) }))
  }
}

/** Modifier les infos : envoyé au PC, appliqué seulement si l'utilisateur confirme là-bas. */
function formulaireInfos(c, id, e, info) {
  const champs = [['titre', e.titre], ['artiste', e.artiste], ['album', e.album], ['annee', e.annee], ['genre', '']]
  const entrees = champs.map(([k, v]) => [k, el('input', { class: 'champ', id: 'infos-' + k, value: v || '', maxlength: k === 'annee' ? '10' : '200' })])
  const envoyer = el('button', { class: 'bouton bouton--plein', texte: T('fiche.proposer') })
  const form = el('div', { class: 'carte' }, entrees.map(([k, i]) => [el('label', { for: 'infos-' + k, class: 'discret', texte: T('fiche.' + k) }), i]), el('p', {}, envoyer))
  envoyer.addEventListener('click', async () => {
    const corps = {}
    for (const [k, i] of entrees) if (i.value.trim() !== String(champs.find((x) => x[0] === k)[1] || '').trim()) corps[k] = i.value
    if (!Object.keys(corps).length) return form.remove()
    envoyer.disabled = true
    try {
      await api('/api/v1/infos/' + encodeURIComponent(id), { methode: 'POST', corps })
      form.remove()
      info.textContent = T('fiche.propose')
    } catch (x) {
      envoyer.disabled = false
      info.textContent = x.message
    }
  })
  c.append(form)
}

async function rendrePersonne(c, q) {
  const p = await api('/api/v1/personne/' + encodeURIComponent(q))
  remplir(c, el('div', { class: 'entete' }, p.portrait ? el('img', { src: p.portrait.image, alt: '' }) : el('span', { class: 'vide' }),
    el('div', {}, el('h2', { texte: p.nom || q }), el('p', { class: 'discret', texte: (p.metiers || []).slice(0, 4).join(' · ') }), p.description ? el('p', { texte: p.description }) : null)))
  c.append(bio(p.bio) || '')
  if ((p.locales || []).length) c.append(el('h3', { texte: T('personne.bibliotheque') }), el('ul', { class: 'liste' }, p.locales.map((o) => el('li', {}, el('button', { class: 'ligne', onclick: () => ouvrirFiche(o.id) }, el('span', {}, el('b', { texte: o.titre || '—' }), el('small', { texte: (o.roles || []).map((r) => T('role.' + r)).join(', ') })))))))
  // Une ligne par œuvre, ses rôles réunis (« scénario, réalisation »).
  const oeuvres = new Map()
  for (const f of p.filmographie || []) {
    const k = (f.titre || '—') + '|' + (f.annee || '')
    if (!oeuvres.has(k)) oeuvres.set(k, { ...f, roles: [] })
    oeuvres.get(k).roles.push(T('role.' + f.role))
  }
  if (oeuvres.size) c.append(el('h3', { texte: T('personne.filmographie') }), el('ul', { class: 'credits' }, [...oeuvres.values()].map((f) => el('li', {}, el('span', { class: 'discret', texte: (f.annee || '—') + ' ' }), f.titre || '—', ' ', el('span', { class: 'discret', texte: f.roles.join(', ') })))))
  if ((p.collaborations || []).length) c.append(el('h3', { texte: T('personne.collaborations') }), el('div', { class: 'puces' }, p.collaborations.map((x) => el('button', { class: 'puce', onclick: () => ouvrirPersonne(x.wikidata) }, x.nom + ' · ' + T('personne.communes', { n: x.communes })))))
  c.append(el('p', { class: 'discret', texte: T('fiche.source', { source: p.source || '', licence: p.licence || '' }) }))
}

// ── La sortie « Ce téléphone » (cahier v1.8 § 18.1) ──
// Le son (ou le film) joue sur le téléphone ; le PC se tait (pause), sans double lecture. Les commandes
// du lecteur pilotent alors le téléphone, la file reste celle du PC. Sur iPhone, AirPlay passe par le
// sélecteur du système (`webkitShowPlaybackTargetPicker`, un geste de l'utilisateur) ; sur Android, par
// la lecture à distance du navigateur (`media.remote`). Rien n'est inventé : sans ces moyens, pas de bouton.
const ici = { media: null, id: null, titre: '', artiste: '', rang: -1, file: [], airplayDispo: false, airplay: false, distanteDispo: false, info: '', pistes: null, audio: 0, soustitre: null }
// iOS ne laisse pas une page régler le volume : il se règle par les boutons du téléphone.
const volumeFixe = (() => { try { const a = document.createElement('audio'); a.volume = 0.5; return a.volume !== 0.5 } catch (e) { return true } })()
const surTelephone = () => !!ici.media

/**
 * Les deux lecteurs du téléphone (son, image), créés une fois et réutilisés. L'iPhone ne laisse démarrer un
 * lecteur que pendant un geste : un lecteur neuf, créé après les échanges avec le PC, restait muet (« Touchez
 * Lecture pour démarrer » ; les films ne partaient pas — retour du 1er déc.). Chacun joue donc un instant de
 * silence dès le toucher (`deverrouillerLecteurs`, au début de `passerIci`, encore dans le geste) ; il peut
 * ensuite jouer sans geste, morceau suivant compris.
 */
const LECTEURS = { audio: null, video: null }
function lecteurDe(video) {
  const k = video ? 'video' : 'audio'
  if (!LECTEURS[k]) LECTEURS[k] = el(k, { playsinline: true, preload: 'auto', class: 'media-ici' })
  return LECTEURS[k]
}
let urlSilence = null
/** Un dixième de seconde de silence (WAV), en mémoire : de quoi « ouvrir » un lecteur. */
function silence() {
  const n = 4410
  const b = new ArrayBuffer(44 + n * 2)
  const v = new DataView(b)
  const ecrire = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)) }
  ecrire(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); ecrire(8, 'WAVE'); ecrire(12, 'fmt ')
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 44100, true)
  v.setUint32(28, 88200, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); ecrire(36, 'data'); v.setUint32(40, n * 2, true)
  return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }))
}
function deverrouillerLecteurs() {
  for (const video of [false, true]) {
    const m = lecteurDe(video)
    if (m._ouvert || ici.media === m) continue
    urlSilence = urlSilence || silence()
    m.src = urlSilence
    const p = m.play()
    m._ouvert = true
    // Le silence s'arrête de lui-même ; s'il joue encore quand la vraie lecture arrive, il est remplacé.
    if (p) p.then(() => { if (m.src === urlSilence) { m.pause(); m.removeAttribute('src') } }).catch(() => { m._ouvert = false })
  }
}

/**
 * Le numéro de la dernière lecture demandée sur ce téléphone. Une lecture plus ancienne (une musique encore en
 * train de venir en 4G, quand on a lancé un film entre-temps — retour du 1er déc. : « la vidéo se lance puis
 * d'un coup la musique ») s'abandonne dès qu'elle voit qu'elle n'est plus la dernière.
 */
let lectureNumero = 0

/** Passe la lecture sur ce téléphone : ce morceau (ou un autre de la file), à cette position. */
async function passerIci(id, position, rang, fileDonnee, options = {}) {
  // Encore dans le geste qui a lancé la lecture : les lecteurs s'ouvrent (iPhone).
  deverrouillerLecteurs()
  const numero = ++lectureNumero
  const depassee = () => numero !== lectureNumero
  const file = fileDonnee || (lecteur && lecteur.file) || ici.file || []
  // On a choisi ce téléphone : le PC se tait tout de suite, sans attendre que le téléphone ait chargé (avant, le
  // PC continuait tant que le chargement durait, et pour de bon si le téléphone échouait).
  if (lecteur && lecteur.id && !lecteur.enPause) commande({ action: 'pauseSeule' })
  try {
    // Déjà sur le téléphone (§ 19.9) : la copie locale, sans réseau.
    const local = await fichierHorsLigne(id)
    if (depassee()) return
    const meta = local ? HL.liste.find((e) => e.id === id) : null
    if (!local && window.EntubePorte) etat(T('ici.chargement'), true)
    // Un film que le navigateur ne lit pas tel quel (MKV…) : refusé ici, il se lira en morceaux.
    const item_ = file.find((x) => x.id === id)
    let refuse = false
    const m = local
      ? { url: URL.createObjectURL(local), genre: (meta && meta.genre) || 'audio', soustitres: [] }
      : await api('/api/v1/media/' + encodeURIComponent(id), { methode: 'POST', corps: {} }).catch((x) => {
        if (MSE && /format/i.test(x.message) && (!item_ || item_.genre !== 'audio')) { refuse = true; return { genre: 'video', url: null, soustitres: [] } }
        throw x
      })
    if (depassee()) return
    const video = m.genre === 'video'
    const url = refuse ? null : await adresseMedia(m)
    if (depassee()) return
    // Une autre langue que la première : seule la lecture en morceaux sait choisir la piste de son.
    const morceaux = !local && (enMorceaux(video, url, refuse) || (video && MSE && options.audio > 0 && capacites && capacites.modules.streaming))
    if (!morceaux && m.trop && !(navigator.serviceWorker && navigator.serviceWorker.controller)) throw new Error(T('ici.tropGros'))
    const ancien = ici.media
    ici.annonce = false
    const enMemoire = morceaux || String(url).startsWith('blob:')
    // AirPlay demande une adresse que l'appareil lit lui-même : pas avec un média venu en mémoire (essai réel :
    // l'ampli trouvé, pas de son). Ces fois-là, l'ampli se choisit dans « Écouter sur » (le PC le sert).
    const media = lecteurDe(video)
    // Le lecteur repart à neuf : les écouteurs de la lecture précédente s'en vont, ses pistes et ses marques aussi.
    if (ici.abandon) ici.abandon.abort()
    const ab = new AbortController()
    ici.abandon = ab
    const o = { signal: ab.signal }
    const une = { once: true, signal: ab.signal }
    // Les écouteurs de cette lecture ignorent le silence d'ouverture (`deverrouillerLecteurs`) : sans cela, sa
    // position, son « playing » ou sa fin passaient pour ceux du vrai média (reprise à 0:02, morceau sauté).
    const ecoute = (ev, f, opt) => {
      const h = (e) => {
        if (!media.getAttribute('src') || media.src === urlSilence) return
        if (opt && opt.once) media.removeEventListener(ev, h)
        f(e)
      }
      media.addEventListener(ev, h, { signal: ab.signal })
    }
    media.pause()
    if (String(media.src).startsWith('blob:') && media.src !== urlSilence) URL.revokeObjectURL(media.src)
    for (const t of media.querySelectorAll('track')) t.remove()
    delete media.dataset.morceaux
    delete media.dataset.trop
    media.disableRemotePlayback = false
    media.setAttribute('x-webkit-airplay', enMemoire ? 'deny' : 'allow')
    media.dataset.tunnel = m.url
    if (!morceaux) poserSousTitres(media, m.pistes, m.soustitres)
    if (position > 0 && !morceaux) ecoute('loadedmetadata', () => { media.currentTime = position }, une)
    // Le PC se tait dès que le téléphone joue vraiment (pas avant : rien ne se coupe si le téléphone échoue).
    ecoute('playing', () => commande({ action: 'pauseSeule' }), une)
    for (const ev of ['play', 'pause', 'timeupdate', 'durationchange']) ecoute(ev, majLecteur, o)
    ecoute('timeupdate', () => garderReprise(false), o)
    ecoute('pause', () => garderReprise(true), o)
    // Une écoute faite ici rejoint les « Écoutés récemment » du PC (tous les téléphones les voient).
    ecoute('playing', () => api('/api/v1/recents', { methode: 'POST', corps: { id } }).catch(() => null), une)
    ecoute('ended', () => { if (ici.rang + 1 >= ici.file.length) { ecrireLocal(REPRISE_CLE, null); signalerIci('fini', id) } sauterIci(1) }, o)
    // Le PC sait toujours qui joue : ce téléphone prend la main en jouant, la garde en pause.
    ecoute('playing', () => signalerIci('joue', id), o)
    ecoute('pause', () => { if (ici.media === media) signalerIci('pause', id) }, o)
    ecoute('error', async () => {
      // Le silence d'ouverture n'est pas une erreur de lecture.
      if (media.src === urlSilence || !media.getAttribute('src')) return
      if (media.dataset.morceaux) { ici.info = T('fiche.formatIci'); majLecteur(); return formatIllisible(id) }
      if (await secoursLecture(media, position)) return
      // Trop gros pour venir en entier : le dire (ce n'est pas le format) ; sinon, le format.
      if (media.dataset.trop) { ici.info = T('ici.tropGros'); majLecteur(); return etat(T('ici.tropGros'), false) }
      ici.info = T('fiche.formatIci')
      majLecteur()
      formatIllisible(id)
    }, o)
    // AirPlay (Safari) : un appareil est-il là ? le son y part-il ? Une liaison perdue met en pause : le son
    // ne revient pas en silence dans le haut-parleur du téléphone.
    if (window.WebKitPlaybackTargetAvailabilityEvent) {
      ecoute('webkitplaybacktargetavailabilitychanged', (ev) => { ici.airplayDispo = ev.availability === 'available'; majSortie() }, o)
      ecoute('webkitcurrentplaybacktargetiswirelesschanged', () => {
        const avant = ici.airplay
        ici.airplay = !!media.webkitCurrentPlaybackTargetIsWireless
        if (avant && !ici.airplay) { media.pause(); ici.info = T('ici.airplayPerdu') }
        majSortie()
      }, o)
    }
    // Android (Chrome) : la lecture à distance officielle, s'il y en a une (surveillée une fois par lecteur).
    if (media.remote && media.remote.watchAvailability && !media._distante) {
      media._distante = true
      media.remote.watchAvailability((dispo) => { ici.distanteDispo = dispo; majSortie() }).catch(() => { ici.distanteDispo = false })
    }
    // L'autre lecteur (le son quand vient un film, ou l'inverse) se tait.
    if (ancien && ancien !== media) { if (ancien.src.startsWith('blob:') && ancien.src !== urlSilence) URL.revokeObjectURL(ancien.src); ancien.pause(); ancien.removeAttribute('src'); ancien.load() }
    if (morceaux) {
      // Le lecteur se monte d'abord (la page le montre), puis les morceaux arrivent.
      L.iciLecteur.replaceChildren(media)
      L.iciLecteur.hidden = false
      const d = await lireEnMorceaux(media, id, position, (msg) => { ici.info = msg; majLecteur() }, options.audio || 0, ab.signal)
      if (depassee()) return
      m.pistes = d.pistes || m.pistes
      poserSousTitres(media, m.pistes, d.soustitres)
    } else media.src = url
    const item = file.find((x) => x.id === id)
    Object.assign(ici, { media, id, rang: rang ?? (file.findIndex((x) => x.id === id)), file, info: '', airplay: false, pistes: m.pistes || null, audio: options.audio || 0,
      titre: (item && item.titre) || (lecteur && lecteur.id === id && lecteur.titre) || ici.titre,
      artiste: (item && item.artiste) || (lecteur && lecteur.id === id && lecteur.artiste) || '', album: (item && item.album) || '' })
    L.iciLecteur.replaceChildren(media)
    L.iciLecteur.hidden = !video
    // Le volume choisi dans l'app vaut aussi pour le morceau suivant.
    if ((ici.volume ?? 100) < 100 && volumeFixe && navigator.userActivation && navigator.userActivation.isActive) preparerGain()
    else if ((ici.volume ?? 100) < 100) reglerVolumeIci(ici.volume)
    media.play().catch(() => { ici.info = T('ici.toucherLire'); majLecteur() })
    majLecteur()
  } catch (x) {
    ici.info = x.message
    majLecteur()
    // Refusé par le PC (format qu'un téléphone ne lit pas) : proposé sur le PC ; sinon, le message seul.
    if (/format/i.test(x.message)) formatIllisible(id, x.message)
    else etat(x.message, false)
  }
}

/**
 * Les sous-titres d'une vidéo (intégrés au film ou fichiers voisins), posés sans être montrés, sauf ceux que le
 * film marque « par défaut » ou « forcés ». `pistes` : la liste complète ; `compat` : la forme d'avant.
 */
function poserSousTitres(media, pistes, compat) {
  const liste = pistes && pistes.soustitres ? pistes.soustitres.filter((s) => s.url) : (compat || []).map((s, k) => ({ ...s, cle: String(k) }))
  const montre = liste.find((s) => s.force) || liste.find((s) => s.defaut)
  for (const st of liste) {
    const t = el('track', { kind: 'subtitles', src: st.url, srclang: st.langue || 'und', label: libellePiste(st), default: st === montre })
    t.dataset.cle = st.cle
    media.append(t)
  }
  ici.soustitre = montre ? montre.cle : null
}
/** Le nom d'une piste pour la feuille « Sous-titres / Langue » : sa langue, son titre, « forcés ». */
function libellePiste(p) {
  const langue = p.langue ? nomLangue(p.langue) : T('ici.langueInconnue')
  return [langue, p.titre, p.force ? T('ici.forces') : ''].filter(Boolean).join(' — ')
}
/** Le nom d'une langue (« fre », « fr », « eng ») dans la langue de la page. */
function nomLangue(code) {
  const c = String(code).toLowerCase()
  const iso = { fre: 'fr', fra: 'fr', eng: 'en', ger: 'de', deu: 'de', spa: 'es', ita: 'it', dut: 'nl', nld: 'nl', pol: 'pl', por: 'pt', jpn: 'ja', chi: 'zh', zho: 'zh', kor: 'ko', rus: 'ru', ara: 'ar' }[c] || c
  // « Français », comme un titre de liste (le navigateur le rend en minuscules).
  const majuscule = (s) => s.charAt(0).toLocaleUpperCase() + s.slice(1)
  try { return majuscule(new Intl.DisplayNames([document.documentElement.lang || 'fr'], { type: 'language' }).of(iso) || code) } catch (e) { return code }
}
/** Montre ces sous-titres (`cle`), ou aucun (`null`). */
function choisirSousTitres(cle) {
  if (!ici.media) return
  for (const t of ici.media.querySelectorAll('track')) if (t.track) t.track.mode = t.dataset.cle === cle ? 'showing' : 'disabled'
  ici.soustitre = cle
  majLecteur()
}
/** Une autre langue (piste de son `rang`) : le film reprend à la même seconde, avec les mêmes sous-titres. */
function choisirLangue(rang) {
  if (!ici.media || rang === ici.audio) return
  const st = ici.soustitre
  const position = ici.media.currentTime || 0
  passerIci(ici.id, position, ici.rang, ici.file, { audio: rang }).then(() => { if (st !== null) choisirSousTitres(st) })
}

/** Le morceau suivant (+1) ou précédent (-1) de la file, joué sur le téléphone. */
function sauterIci(sens) {
  const k = ici.rang + sens
  if (k < 0 || k >= ici.file.length) { if (ici.media) ici.media.pause(); return }
  passerIci(ici.file[k].id, 0, k, ici.file)
}

/** Quitte la sortie « Ce téléphone » ; `versPc` : le PC reprend ce morceau à la même position. */
function quitterIci(versPc, sansSignal) {
  lectureNumero++
  if (!ici.media) return
  const position = Math.floor(ici.media.currentTime || 0)
  // Rendu au PC : la reprise est là-bas désormais ; sinon, gardée ici.
  if (versPc) ecrireLocal(REPRISE_CLE, null)
  else garderReprise(true)
  // La main revient au PC (le téléphone ne joue plus) ; rendu au PC, il reprend aussitôt. Arrêté parce que la
  // main est déjà ailleurs : rien à signaler.
  if (!sansSignal) signalerIci('fini', ici.id)
  if (versPc) commande({ action: 'lire', ids: [ici.id], position })
  ici.media.pause()
  ici.media.removeAttribute('src')
  ici.media.load()
  if (ici.abandon) { ici.abandon.abort(); ici.abandon = null }
  Object.assign(ici, { media: null, id: null, airplay: false, airplayDispo: false, distanteDispo: false, info: '' })
  L.iciLecteur.replaceChildren()
  majLecteur()
}

/** Signale au PC ce que fait le lecteur de ce téléphone (`joue`, `pause`, `fini`) : une seule lecture à la fois. */
function signalerIci(etatIci, id) {
  if (!capacites || !capacites.modules.streaming) return
  // Ce téléphone a pris la main : seulement alors la perdre a un sens (voir `mainAilleurs`).
  if (etatIci === 'joue') { ici.annonce = true; ici.annonceA = Date.now() }
  api('/api/v1/ici', { methode: 'POST', corps: { etat: etatIci, id: id || '' } }).catch(() => null)
}
/**
 * La main est ailleurs (le PC, ou un autre téléphone) : ce téléphone s'arrête et garde sa position. `d.appareil`
 * nul : le PC ; sinon l'appareil qui joue.
 */
/** Le téléphone qui joue en ce moment, d'après le PC (`appareil` nul : aucun). */
let proprioIci = { appareil: null }
/**
 * Ce qui joue en ce moment, partout : le PC (ou l'ampli qu'il diffuse), un autre téléphone, ce téléphone ; avec
 * de quoi l'arrêter (demande du 1er déc. : voir l'activité, et l'arrêter si besoin).
 */
function activitesLecture() {
  const l = []
  const tel = surTelephone()
  const moi = capacites && capacites.appareil && capacites.appareil.id
  if (tel) l.push({ ou: T('ici.ceTelephone'), icone: 'telephone', titre: ici.titre, pause: ici.media.paused, arreter: () => quitterIci(false) })
  if (lecteur && lecteur.id && lecteur.titre && !lecteur.enPause && capacites && capacites.modules.lecteur) {
    const dif = lecteur.diffusion
    l.push({ ou: dif ? dif.nom : T('lecture.cePc'), detail: dif ? T('molette.parLePc') : '', icone: dif ? 'appareil' : 'ecouter', titre: lecteur.titre, arreter: () => arreterPartout('pc') })
  }
  if (proprioIci && proprioIci.appareil && proprioIci.appareil !== moi) {
    const c = proprioIci.id && connus.get(proprioIci.id)
    l.push({ ou: proprioIci.nom || '—', icone: 'telephone', titre: (c && c.titre) || '', idTitre: proprioIci.id, arreter: () => arreterPartout('telephones') })
  }
  return l
}
/** Arrêter sur le PC (`pc`), le téléphone qui joue (`telephones`), ou tout (`tout`). */
function arreterPartout(cible) {
  if (cible !== 'pc' && ici.media) quitterIci(false, true)
  // Un PC d'avant la 2.54.5 ne connaît pas `/api/v1/arreter` : la commande `stop` du lecteur, qu'il connaît.
  api('/api/v1/arreter', { methode: 'POST', corps: { cible } }).catch(() => (cible !== 'telephones' && capacites && capacites.modules.lecteur ? commande({ action: 'stop' }) : null))
  etat(T(cible === 'tout' ? 'encours.toutArrete' : 'encours.arrete'), true)
  setTimeout(majEnCours, 600)
}
/** L'encart « En cours » de l'accueil (et de la molette) : redessiné à chaque changement d'état. */
function carteEnCours() {
  const c = el('div', { class: 'carte en-cours', id: 'enCours', hidden: true })
  setTimeout(majEnCours, 0)
  return c
}
let enCoursSignature = ''
function majEnCours() {
  const l = activitesLecture()
  // Redessiné seulement quand ce qui joue change (un toucher sur ⏹ n'est pas perdu en route).
  const sig = JSON.stringify(l.map((a) => [a.ou, a.titre, a.detail, a.idTitre]))
  const c = $('#enCours')
  if (sig === enCoursSignature && (!c || c.dataset.sig === sig)) return
  enCoursSignature = sig
  if (c) {
    c.dataset.sig = sig
    c.hidden = !l.length
    if (l.length) {
      c.replaceChildren(
        el('div', { class: 'en-cours__tete' }, el('b', { texte: T('encours.titre') }),
          el('button', { class: 'bouton bouton--alerte en-cours__tout', onclick: () => arreterPartout('tout') }, icone('stop'), T('encours.toutArreter'))),
        el('ul', { class: 'en-cours__liste' }, l.map((a) => {
          const titre = el('small', { texte: a.titre || '' })
          if (!a.titre && a.idTitre) infosDe(a.idTitre).then((e) => { if (e) titre.textContent = e.titre || '' })
          return el('li', {}, icone(a.icone), el('span', {}, el('b', { texte: a.ou + (a.detail ? ' · ' + a.detail : '') }), titre),
            el('button', { class: 'en-cours__stop', 'aria-label': T('encours.arreter') + ' : ' + a.ou, onclick: a.arreter }, icone('stop')))
        })))
    }
  }
  if (typeof molMaj === 'function' && MOL.el && !MOL.el.hidden && molNoeud() && molNoeud().type === 'encours') molDessiner()
}

function mainAilleurs(d) {
  const moi = capacites && capacites.appareil && capacites.appareil.id
  // Un lecteur qui n'a pas encore vraiment joué n'a pas pris la main : il n'a rien à rendre (sinon, une
  // reconnexion entre son chargement et son départ l'arrêterait à tort).
  if (!ici.media || !ici.annonce || !d || d.appareil === moi) return
  // Le PC reprend la main juste après que ce téléphone l'a prise, alors qu'il joue : un film du PC qui finissait
  // de démarrer s'est relancé de lui-même (retour du 1er déc. : « l'app mobile reste bloquée sur la lecture sur
  // PC »). Ce téléphone redit qu'il joue : le PC se remet en pause.
  if (!d.appareil && !ici.media.paused && Date.now() - (ici.annonceA || 0) < 5000) { signalerIci('joue', ici.id); return }
  quitterIci(false, true)
  ici.info = d.appareil ? T('ici.passeeSur', { nom: d.nom || '' }) : T('ici.passeeSurPc')
  etat(ici.info, true)
  majLecteur()
}

/** La vue du lecteur : l'état du PC, ou celui du téléphone quand il joue ici. */
function etatAffiche() {
  if (!ici.media) {
    if (!lecteur || lecteur.enPause) return lecteur
    // En lecture : la position reçue, plus le temps passé depuis (sans dépasser la durée).
    const ecoule = (performance.now() - recuA) / 1000
    return { ...lecteur, position: Math.min(lecteur.duree || Infinity, (lecteur.position || 0) + ecoule) }
  }
  const m = ici.media
  return { ...(lecteur || {}), id: ici.id, titre: ici.titre, artiste: ici.artiste, enPause: m.paused, position: m.currentTime || 0, duree: isFinite(m.duration) ? m.duration : 0, diffusion: null, file: ici.file, rang: ici.rang, volume: ici.volume ?? 100, genre: m.tagName === 'VIDEO' ? 'video' : 'audio' }
}

function majSortie() {
  if (feuilleType === 'appareils') majAppareils()
  majLecteur()
}

// ── Le lecteur : mini-lecteur et lecteur plein écran, bâtis une fois, mis à jour sur place ──
const L = {}
let tenu = null // le curseur que le doigt tient : 'position' ou 'volume'
let dernierVolume = 0
let minuterieVolume = null
let fileOuverte = false

function construireLecteur() {
  // Le mini-lecteur, posé au-dessus des onglets.
  L.miniImage = vignette(null, 'mini__image')
  L.miniTitre = el('b')
  L.miniArtiste = el('small')
  L.miniBarre = el('span', { class: 'mini__avance' })
  L.miniLire = el('button', { class: 'mini__bouton', 'aria-label': T('lecture.pause'), onclick: (ev) => { ev.stopPropagation(); basculer() } })
  L.miniSuivant = el('button', { class: 'mini__bouton', 'aria-label': T('lecture.suivant'), onclick: (ev) => { ev.stopPropagation(); suivant() } }, icone('suivant'))
  $('#mini').replaceChildren(
    el('button', { class: 'mini__ouvrir', onclick: ouvrirLecteur, 'aria-label': T('nav.lecture') }, L.miniImage, el('span', { class: 'mini__textes' }, L.miniTitre, L.miniArtiste)),
    L.miniLire, L.miniSuivant, L.miniBarre)

  // Le lecteur plein écran.
  L.image = vignette(null, 'lecteur__image')
  L.titre = el('h2', { class: 'lecteur__titre' })
  L.artiste = el('button', { class: 'lecteur__artiste', onclick: () => { const v = etatAffiche(); if (v && v.artiste) ouvrirArtiste(v.artiste) } })
  L.infosFilm = el('div', { hidden: true })
  L.position = el('input', { type: 'range', min: '0', max: '1', value: '0', class: 'curseur', 'aria-label': T('lecture.position') })
  L.position.addEventListener('pointerdown', () => { tenu = 'position' })
  L.position.addEventListener('input', () => { L.ecoule.textContent = duree(Number(L.position.value)) })
  L.position.addEventListener('change', () => {
    if (ici.media) ici.media.currentTime = Number(L.position.value)
    else commande({ action: 'seek', position: Number(L.position.value) })
    setTimeout(() => { if (tenu === 'position') tenu = null }, 1500)
  })
  L.ecoule = el('span')
  L.reste = el('span')
  L.lire = el('button', { class: 'commande commande--grande', 'aria-label': T('lecture.pause'), onclick: basculer })
  L.aleatoire = el('button', { class: 'commande commande--petite', 'aria-label': T('lecture.aleatoire'), onclick: () => commande({ action: 'aleatoire' }) }, icone('aleatoire'))
  L.repetition = el('button', { class: 'commande commande--petite', 'aria-label': T('lecture.repetition'), onclick: () => commande({ action: 'repetition' }) }, icone('repetition'))
  L.volume = el('input', { type: 'range', min: '0', max: '100', value: '50', class: 'curseur', 'aria-label': T('lecture.volume') })
  L.volume.addEventListener('pointerdown', () => { tenu = 'volume' })
  // Le geste qui autorise le son Web Audio sur iPhone : le doigt levé, ou la valeur posée.
  for (const ev of ['touchend', 'pointerup', 'change']) L.volume.addEventListener(ev, () => { if (ici.media) { ici.volume = Number(L.volume.value); preparerGain() } })
  // Pendant qu'on glisse : au plus quatre envois par seconde ; au lâcher, la valeur finale.
  L.volume.addEventListener('input', () => {
    if (minuterieVolume) return
    minuterieVolume = setTimeout(() => { minuterieVolume = null; envoyerVolume() }, 250)
  })
  L.volume.addEventListener('change', () => { clearTimeout(minuterieVolume); minuterieVolume = null; envoyerVolume(); setTimeout(() => { if (tenu === 'volume') tenu = null }, 1500) })
  L.fileBouton = el('button', { class: 'lecteur__outil', 'aria-pressed': 'false', onclick: () => { fileOuverte = !fileOuverte; majFile(true) } }, icone('file'), el('span', { texte: T('lecture.file') }))
  // Le bandeau « Joue sur » (maquette du 30 nov.) : où ça joue, et qui fait le travail ; un toucher ouvre
  // « Écouter sur ».
  L.joueIcone = el('span', { class: 'lecteur__joue-icone' })
  L.joueTitre = el('b')
  L.joueDetail = el('small')
  L.joue = el('button', { class: 'lecteur__joue', onclick: () => ouvrirFeuille('appareils') }, L.joueIcone, el('span', { class: 'lecteur__joue-textes' }, L.joueTitre, L.joueDetail), icone('droite'))
  // Un film sur ce téléphone : à la place de la jaquette, plein écran d'un toucher.
  L.iciLecteur = el('div', { class: 'lecteur__video-media', hidden: true })
  L.pleinEcran = el('button', { class: 'lecteur__plein', 'aria-label': T('lecture.pleinEcran'), onclick: pleinEcran }, icone('plein'))
  L.video = el('div', { class: 'lecteur__video', hidden: true }, L.iciLecteur, L.pleinEcran)
  // Sous-titres et langue, sous l'image.
  L.stBouton = el('button', { class: 'lecteur__piste', onclick: () => ouvrirFeuille('pistes') }, icone('soustitres'), el('span', { texte: T('ici.soustitresTitre') }), el('small'))
  L.langueBouton = el('button', { class: 'lecteur__piste', onclick: () => ouvrirFeuille('pistes') }, icone('langue'), el('span', { texte: T('ici.langue') }), el('small'))
  L.pistes = el('div', { class: 'lecteur__pistes', hidden: true }, L.stBouton, L.langueBouton)
  // Un film : reculer ou avancer de 10 s à la place d'aléatoire et répétition.
  L.recul = el('button', { class: 'commande', hidden: true, 'aria-label': T('lecture.reculer'), onclick: () => sauterDe(-10) }, icone('recul'))
  L.avance = el('button', { class: 'commande', hidden: true, 'aria-label': T('lecture.avancer'), onclick: () => sauterDe(10) }, icone('avance'))
  L.volumeNote = el('p', { class: 'discret', hidden: true, texte: T('ici.volumeTelephone') })
  L.iciInfo = el('p', { class: 'discret', role: 'status' })
  L.file = el('ol', { class: 'file', hidden: true })
  // Les feuilles (« Écouter sur », « Sous-titres et langue ») : posées sur le lecteur assombri.
  L.feuilleContenu = el('div', { class: 'feuille__contenu' })
  L.voile = el('div', { class: 'voile', hidden: true, onclick: () => fermerFeuille() })
  L.feuille = el('div', { class: 'feuille', hidden: true, role: 'dialog', 'aria-modal': 'true' }, el('button', { class: 'feuille__poignee', 'aria-label': T('lecture.fermer'), onclick: () => fermerFeuille() }), L.feuilleContenu)
  $('#lecteur').replaceChildren(
    el('button', { class: 'lecteur__fermer', 'aria-label': T('lecture.fermer'), onclick: () => fermerLecteur() }, icone('bas')),
    L.joue,
    el('div', { class: 'lecteur__haut' }, L.image, L.video),
    el('div', { class: 'lecteur__bas' },
      L.pistes,
      L.titre, L.artiste,
      L.position, el('div', { class: 'temps' }, L.ecoule, L.reste),
      el('div', { class: 'commandes' }, L.aleatoire,
        el('button', { class: 'commande', 'aria-label': T('lecture.precedent'), onclick: precedent }, icone('precedent')),
        L.recul, L.lire, L.avance,
        el('button', { class: 'commande', 'aria-label': T('lecture.suivant'), onclick: suivant }, icone('suivant')),
        L.repetition),
      L.volumeLigne = el('div', { class: 'volume' }, icone('volumeBas'), L.volume, icone('volumeHaut')),
      L.volumeNote,
      // « Écouter sur » s'ouvre par le bandeau du haut, et par lui seul (retour du 1er déc. : « pourquoi une
      // double fonction ? »).
      el('div', { class: 'lecteur__outils' }, L.fileBouton,
        el('button', { class: 'lecteur__outil', onclick: () => arreterPartout('tout') }, icone('stop'), el('span', { texte: T('encours.toutArreter') }))),
      // Les infos d'un film, tout en bas (retour du 1er déc. : la page plus simple, les infos en bas).
      L.file, L.iciInfo, L.infosFilm),
    L.voile, L.feuille)
  // Glisser vers le bas pour fermer, comme une feuille.
  let depart = null
  $('#lecteur').addEventListener('touchstart', (ev) => { depart = $('#lecteur').scrollTop <= 0 && !ev.target.closest('input') ? ev.touches[0].clientY : null }, { passive: true })
  $('#lecteur').addEventListener('touchend', (ev) => { if (depart !== null && ev.changedTouches[0].clientY - depart > 120) fermerLecteur(); depart = null }, { passive: true })
}
function envoyerVolume() {
  const v = Number(L.volume.value)
  if (v === dernierVolume) return
  dernierVolume = v
  if (ici.media) reglerVolumeIci(v)
  else commande({ action: 'volume', volume: v })
}
/**
 * Le volume d'EnTube quand le téléphone joue lui-même (demande du 29 nov. : « impossible de diminuer le son à
 * partir de l'app »). iOS ignore `media.volume` : le son passe alors par un gain Web Audio, posé au premier
 * réglage. Seulement pour un média de la même origine ou en mémoire (sinon Web Audio rendrait un silence).
 */
let audioCtx = null
// Sur iPhone, plus de Web Audio (retour du 1er déc.) : iOS le suspend en arrière-plan (la musique accrochait)
// et le coupe avec le bouton silencieux. Le volume s'y règle avec les boutons du téléphone ; ailleurs, `media.volume`.
const gainPossible = (m) => !!m && !volumeFixe
function reglerVolumeIci(v) {
  ici.volume = v
  const m = ici.media
  if (!m) return
  if (!volumeFixe) m.volume = v / 100
}
/**
 * Le circuit Web Audio du lecteur de ce téléphone (iPhone), créé et réveillé sur un geste seulement : iOS laisse
 * en pause un `AudioContext` né hors d'un geste (essai réel du 1er déc. : la barre de volume ne faisait rien).
 */
function preparerGain() {
  const m = ici.media
  // Plus de Web Audio sur iPhone (voir `gainPossible`) : rien à préparer.
  if (!m || !volumeFixe || !gainPossible(m)) return
  try {
    if (!audioCtx) {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)()
      // Interrompu (appel, autre son) : repris dès que possible tant que la lecture continue.
      audioCtx.addEventListener('statechange', () => { if (audioCtx.state !== 'running' && ici.media && !ici.media.paused) audioCtx.resume().catch(() => null) })
    }
    if (!m._gain) {
      const source = audioCtx.createMediaElementSource(m)
      m._gain = audioCtx.createGain()
      source.connect(m._gain).connect(audioCtx.destination)
    }
    if (audioCtx.state !== 'running') audioCtx.resume().catch(() => null)
    m._gain.gain.value = (ici.volume ?? 100) / 100
  } catch (e) { /* le téléphone garde son volume */ }
}
const basculer = () => {
  if (!ici.media) return commande({ action: 'pause' })
  if (ici.media.paused) ici.media.play().catch(() => null)
  else ici.media.pause()
}
const suivant = () => (ici.media ? sauterIci(1) : commande({ action: 'suivant' }))
/** Avance (ou recule) de `s` secondes : ici, ou sur le PC. */
function sauterDe(s) {
  if (ici.media) { ici.media.currentTime = Math.max(0, Math.min((ici.media.duration || Infinity) - 1, (ici.media.currentTime || 0) + s)); return }
  const v = etatAffiche()
  if (v) commande({ action: 'seek', position: Math.max(0, (v.position || 0) + s) })
}
/** Le film en plein écran (sur iPhone : le lecteur du système, qui sait aussi la recopie d'écran). */
function pleinEcran() {
  const m = ici.media
  if (!m || m.tagName !== 'VIDEO') return
  try {
    if (m.webkitEnterFullscreen) m.webkitEnterFullscreen()
    else if (L.video.requestFullscreen) L.video.requestFullscreen().catch(() => null)
  } catch (e) { /* pas de plein écran ici */ }
}
/** La feuille ouverte sur le lecteur : « appareils » (Écouter sur), « pistes » (Sous-titres et langue), ou aucune. */
let feuilleType = null
function ouvrirFeuille(type) {
  feuilleType = type
  ici.relaisAide = null
  appareilsSignature = ''
  if (type === 'appareils') majAppareils()
  else majPistes()
  if (L.feuille.hidden) history.pushState({ entube: 'feuille' }, '')
  L.voile.hidden = L.feuille.hidden = false
}
function fermerFeuille(depuisHistorique) {
  if (L.feuille.hidden) return
  if (!depuisHistorique && history.state && history.state.entube === 'feuille') return history.back()
  L.voile.hidden = L.feuille.hidden = true
  feuilleType = null
}
const canaux = (n) => (n >= 6 ? '5.1' : n === 2 ? T('ici.stereo') : n === 1 ? T('ici.mono') : '')
/** La feuille « Sous-titres et langue » : toutes les pistes du film, celles en image signalées (PC seulement). */
function majPistes() {
  const p = ici.pistes || {}
  const st = p.soustitres || []
  const audio = p.audio || []
  const choix = (texte, detail, actif, action, off) => el('button', { class: 'appareil', 'aria-current': actif ? 'true' : null, disabled: !!off, onclick: action }, el('span', {}, texte, detail ? el('small', { texte: detail }) : null), actif ? icone('coche') : null)
  L.feuilleContenu.replaceChildren(...[
    el('h3', { class: 'feuille__titre', texte: T('ici.pistesTitre') }),
    el('p', { class: 'groupe', texte: T('ici.soustitresTitre') }),
    el('div', { class: 'liste-choix' }, choix(T('ici.aucun'), null, ici.soustitre === null, () => { choisirSousTitres(null); fermerFeuille() }),
      ...st.map((s) => choix(libellePiste(s), T(s.image ? 'ici.stImage' : s.interne ? 'ici.stIntegres' : 'ici.stFichier'), ici.soustitre === s.cle, () => { choisirSousTitres(s.cle); fermerFeuille() }, s.image))),
    audio.length > 1 ? el('p', { class: 'groupe', texte: T('ici.langueSon') }) : null,
    audio.length > 1 ? el('div', { class: 'liste-choix' }, ...audio.map((a) => choix(libellePiste(a), [canaux(a.canaux), a.defaut ? T('ici.parDefaut') : ''].filter(Boolean).join(' · '), ici.audio === a.rang, () => { fermerFeuille(); choisirLangue(a.rang) }))) : null,
  ].filter(Boolean))
}
const precedent = () => (ici.media ? sauterIci(-1) : commande({ action: 'precedent' }))
function ouvrirLecteur() {
  const l = $('#lecteur')
  l.setAttribute('aria-label', T('nav.lecture'))
  if (l.hidden) history.pushState({ entube: 'lecteur' }, '')
  l.hidden = false
  requestAnimationFrame(() => l.classList.add('ouvert'))
  majLecteur()
}
function fermerLecteur(depuisHistorique) {
  const l = $('#lecteur')
  if (l.hidden) return
  // Fermé à la main : l'entrée d'historique du lecteur s'en va aussi (le Retour suivant ira plus loin).
  if (!depuisHistorique && history.state && history.state.entube === 'lecteur') return history.back()
  l.classList.remove('ouvert')
  setTimeout(() => { l.hidden = true }, 280)
}

let idAffiche = undefined
function majLecteur() {
  if (!L.titre) return
  const v = etatAffiche()
  const m = $('#mini')
  const rien = (!surTelephone() && (!capacites || !capacites.modules.lecteur)) || !v || !v.titre
  m.hidden = rien
  document.body.classList.toggle('avec-mini', !rien)
  if (rien) { fermerLecteur(); majSessionMedia(null); return }
  // La pochette et les textes : seulement quand le morceau change.
  if (v.id !== idAffiche) {
    idAffiche = v.id
    for (const img of [L.miniImage, L.image]) {
      img.removeAttribute('src')
      img.dataset.id = v.id || ''
      if (v.id) chargerVignette(img)
    }
    L.miniTitre.textContent = L.titre.textContent = v.titre
    L.miniArtiste.textContent = v.artiste || ''
    L.artiste.textContent = v.artiste || ''
    L.artiste.hidden = !v.artiste
    // Un film : ses infos sous le titre (lues à la fiche, une fois).
    L.infosFilm.hidden = true
    const id = v.id
    infosDe(id).then((e) => { if (e && e.genre === 'video' && idAffiche === id) { L.infosFilm.replaceChildren(blocInfosFilm(e)); L.infosFilm.hidden = false } })
    majEnLecture()
  }
  const pause = !!v.enPause
  if (L.lire.dataset.pause !== String(pause)) {
    L.lire.dataset.pause = String(pause)
    L.lire.replaceChildren(icone(pause ? 'lecture' : 'pause'))
    L.miniLire.replaceChildren(icone(pause ? 'lecture' : 'pause'))
    L.lire.setAttribute('aria-label', T(pause ? 'lecture.lire' : 'lecture.pause'))
  }
  document.body.dataset.pause = String(pause)
  const d = Math.max(1, Math.round(v.duree || 0))
  const p = Math.min(d, Math.round(v.position || 0))
  L.miniBarre.style.width = ((p / d) * 100).toFixed(1) + '%'
  if (tenu !== 'position') {
    L.position.max = String(d)
    L.position.value = String(p)
    L.ecoule.textContent = duree(p)
  }
  L.reste.textContent = '-' + duree(d - p)
  if (tenu !== 'volume' && !minuterieVolume) {
    L.volume.value = String(Math.round(v.volume ?? 100))
    dernierVolume = Number(L.volume.value)
  }
  L.aleatoire.setAttribute('aria-pressed', String(!!v.aleatoire))
  L.repetition.setAttribute('aria-pressed', String(!!v.repetition && v.repetition !== 'non'))
  // Sur le téléphone : aléatoire et répétition sont ceux du PC (pas ici) ; un film y saute de 10 s.
  const tel = surTelephone()
  const video = tel && !!ici.media && ici.media.tagName === 'VIDEO'
  L.aleatoire.hidden = L.repetition.hidden = tel
  L.recul.hidden = L.avance.hidden = !video
  // Le film prend la place de la jaquette.
  L.image.hidden = video
  L.video.hidden = !video
  // Sous-titres et langue : seulement s'il y a de quoi choisir.
  const pis = video ? ici.pistes : null
  const stDispo = !!(pis && (pis.soustitres || []).length)
  const langueDispo = !!(pis && (pis.audio || []).length > 1)
  L.pistes.hidden = !(stDispo || langueDispo)
  L.stBouton.hidden = !stDispo
  L.langueBouton.hidden = !langueDispo
  if (stDispo) { const s = pis.soustitres.find((x) => x.cle === ici.soustitre); L.stBouton.lastChild.textContent = s ? nomLangue(s.langue || '') : T('ici.aucun') }
  if (langueDispo) { const a = pis.audio.find((x) => x.rang === ici.audio) || pis.audio[0]; L.langueBouton.lastChild.textContent = a.titre || nomLangue(a.langue || '') }
  // Le volume se règle dans l'app partout : PC, ampli, ou EnTube sur ce téléphone (gain), sauf média d'ailleurs.
  const sansGain = tel && !gainPossible(ici.media)
  const dif = v.diffusion
  L.volumeLigne.hidden = sansGain
  L.volumeNote.hidden = !sansGain
  // Une seule façon de rendre la main au PC : le bandeau du haut (« Écouter sur ▸ Ce PC »), pas de bouton en double.
  L.iciInfo.textContent = ici.info
  // Le bandeau : « Joue sur : Ce PC », « … : Denon (par le PC) », « … : Ce téléphone — le PC diffuse ».
  const ou = tel ? T(ici.airplay ? 'ici.airplay' : 'ici.ceTelephone') : dif ? dif.nom : T('lecture.cePc')
  L.joueTitre.textContent = T(enVideo() ? 'lecture.regardeSur' : 'lecture.joueSur', { ou })
  L.joueDetail.textContent = T(tel ? (ici.airplay ? 'lecture.detailAirplay' : 'lecture.detailTelephone') : dif ? 'lecture.detailAppareil' : 'lecture.detailPc')
  L.joueIcone.replaceChildren(icone(tel ? (ici.airplay ? 'airplay' : 'telephone') : dif ? 'appareil' : 'ecouter'))
  if (feuilleType === 'appareils') majAppareils()
  majFile(false)
  majSessionMedia(tel ? v : null)
  molMaj()
  majEnCours()
}

/**
 * L'écran verrouillé et la Dynamic Island (iPhone), la notification (Android) : titre, artiste, jaquette et
 * commandes, quand ce téléphone joue lui-même (demande du 30 nov.). La jaquette part en `data:` (512 px,
 * carrée) : le système ne lit pas une image `blob:` de la page.
 */
const sessionMedia = 'mediaSession' in navigator && window.MediaMetadata ? navigator.mediaSession : null
let sessionId = null
const jaquettes = new Map()
function jaquettePourSession(id) {
  if (!jaquettes.has(id)) {
    jaquettes.set(id, (async () => {
      const url = await urlVignette(id)
      if (!url) return []
      const img = await createImageBitmap(await (await fetch(url)).blob())
      const c = document.createElement('canvas')
      c.width = c.height = 512
      const k = Math.max(512 / img.width, 512 / img.height)
      c.getContext('2d').drawImage(img, (512 - img.width * k) / 2, (512 - img.height * k) / 2, img.width * k, img.height * k)
      return [{ src: c.toDataURL('image/jpeg', 0.85), sizes: '512x512', type: 'image/jpeg' }]
    })().catch(() => []))
    if (jaquettes.size > 30) jaquettes.delete(jaquettes.keys().next().value)
  }
  return jaquettes.get(id)
}
function majSessionMedia(v) {
  if (!sessionMedia) return
  if (!v || !v.id) {
    if (sessionId) { sessionMedia.metadata = null; sessionMedia.playbackState = 'none'; sessionId = null }
    return
  }
  sessionMedia.playbackState = v.enPause ? 'paused' : 'playing'
  try { if (v.duree > 0) sessionMedia.setPositionState({ duration: v.duree, position: Math.min(Math.max(0, v.position || 0), v.duree), playbackRate: 1 }) } catch (e) { /* position refusée */ }
  if (sessionId === v.id) return
  sessionId = v.id
  const base = { title: v.titre || '', artist: v.artiste || '', album: ici.album || '' }
  sessionMedia.metadata = new MediaMetadata({ ...base, artwork: [] })
  jaquettePourSession(v.id).then((artwork) => { if (sessionId === v.id && artwork.length) sessionMedia.metadata = new MediaMetadata({ ...base, artwork }) })
}
if (sessionMedia) {
  const action = (nom, f) => { try { sessionMedia.setActionHandler(nom, f) } catch (e) { /* action inconnue ici */ } }
  action('play', () => { if (ici.media) ici.media.play().catch(() => null) })
  action('pause', () => { if (ici.media) ici.media.pause() })
  action('previoustrack', () => { if (ici.media) sauterIci(-1) })
  action('nexttrack', () => { if (ici.media) sauterIci(1) })
  action('seekbackward', () => sauterDe(-10))
  action('seekforward', () => sauterDe(10))
  action('seekto', (d) => { if (ici.media && d && d.seekTime != null) ici.media.currentTime = d.seekTime })
}

/** Le titre en cours surligné dans une page d'album ouverte. */
function majEnLecture() {
  for (const b of document.querySelectorAll('.piste')) b.dataset.joue = String(!!lecteur && b.dataset.id === lecteur.id)
}

let fileSignature = ''
function majFile(force) {
  L.fileBouton.setAttribute('aria-pressed', String(fileOuverte))
  L.file.hidden = !fileOuverte
  if (!fileOuverte) return
  // La file de ce qui joue : celle du téléphone quand il joue lui-même (avant, toujours celle du PC — retour du
  // 1er déc. : « quand un album est lu, les fichiers suivants et précédents n'apparaissent pas »).
  const tel = surTelephone()
  const f = (tel ? ici.file : lecteur && lecteur.file) || []
  const rang = tel ? ici.rang : lecteur ? lecteur.rang : -1
  const sig = (tel ? 't' : 'p') + rang + '|' + f.map((x) => x.id).join(',')
  if (!force && sig === fileSignature) return
  fileSignature = sig
  L.file.replaceChildren(...f.map((x, i) => el('li', {}, el('button', { class: 'ligne', 'aria-current': i === rang ? 'true' : null, onclick: () => (tel ? passerIci(x.id, 0, i, f) : commande({ action: 'aller', rang: i })) },
    el('span', {}, el('b', { texte: x.titre || '—' }), el('small', { texte: x.artiste || '' }))))))
}

/**
 * La sortie : « PC » (le téléphone télécommande) ou « Ce téléphone » (il lit lui-même). Gardée ; le
 * bouton en haut de l'écran la montre et la change, sans rien lancer.
 */
function choisirSortie(s, silencieux) {
  prefs.sortie = s
  garderPrefs()
  majBoutonSortie()
  if (!silencieux) etat(T(s === 'telephone' ? 'sortie.choisieTelephone' : 'sortie.choisiePc'), true)
}
function majBoutonSortie() {
  const b = $('#sortie')
  if (!b) return
  // Les deux choix n'existent qu'avec les deux droits ; sinon, rien à choisir.
  b.hidden = !(capacites && capacites.modules.lecteur && capacites.modules.streaming)
  const tel = prefs.sortie === 'telephone'
  b.replaceChildren(icone(tel ? 'telephone' : 'ecouter'), el('span', { texte: T(tel ? 'sortie.telephone' : 'sortie.pc') }))
  b.setAttribute('aria-label', T(enVideo() ? 'ici.regarderSur' : 'ici.ecouterSur') + ' ' + T(tel ? 'sortie.telephone' : 'sortie.pc'))
  b.dataset.on = String(tel)
}

/** « Écouter sur » (ou « Regarder sur »), ouvert depuis le haut de l'écran, même quand rien ne joue. */
function ouvrirSorties() {
  ouvrirPage((c) => {
    L.appareilsPage = el('div', { class: 'appareils' })
    remplir(c, el('h1', { class: 'titre-page', texte: T(enVideo() ? 'ici.regarderSur' : 'ici.ecouterSur') }), L.appareilsPage)
    majAppareils(L.appareilsPage)
  })
}
/** Ce qui joue (ou jouerait) est une vidéo : « Regarder sur ». */
const enVideo = () => { const v = etatAffiche(); return !!(v && v.genre === 'video') || !!(ici.media && ici.media.tagName === 'VIDEO') }

/**
 * « Écouter sur » / « Regarder sur » (maquette du 30 nov.), en deux groupes :
 * - **Par le PC** : ce PC, les amplis et télés qu'il voit — il fait le travail, le téléphone commande (un ampli
 *   de la maison passe toujours par là, pour ne pas charger le téléphone) ;
 * - **Depuis ce téléphone** : le téléphone lui-même, et le relais par la recopie du système (chez un ami, en
 *   4G) : AirPlay sur iPhone, « Caster l'écran » ou Miracast sur Android. Pas de Chromecast depuis un iPhone :
 *   Apple ne le permet qu'aux applications natives.
 */
let appareilsSignature = ''
function majAppareils(cible) {
  const dans = cible || L.feuilleContenu
  const tel = surTelephone()
  const dif = !tel && lecteur && lecteur.diffusion
  const liste = (lecteur && lecteur.appareils) || []
  const video = enVideo()
  // Redessinée seulement quand quelque chose change (un toucher n'est pas perdu en route).
  if (!cible) {
    const sig = JSON.stringify([tel, dif && dif.id, liste.map((a) => a.id), prefs.sortie, ici.airplay, ici.airplayDispo, ici.distanteDispo, video, ici.relaisAide])
    if (sig === appareilsSignature && dans.childElementCount) return
    appareilsSignature = sig
  }
  const choix = (nom, detail, actif, action, icon) => el('button', { class: 'appareil', 'aria-current': actif ? 'true' : null, onclick: action }, icone(icon || 'appareil'), el('span', {}, nom, detail ? el('small', { texte: detail }) : null), actif ? icone('coche') : null)
  // Vers le PC ou un ampli : le téléphone rend la main à la même position, puis le PC diffuse.
  const versPc = () => { choisirSortie('pc', true); if (tel) quitterIci(true); else if (dif) commande({ action: 'revenirIci' }) }
  const versAppareil = (a) => {
    choisirSortie('pc', true)
    if (tel) { quitterIci(true); setTimeout(() => commande({ action: 'diffuser', appareil: a.id }), 400) } else if (!dif || dif.id !== a.id) commande({ action: 'diffuser', appareil: a.id })
  }
  const peutIci = !!(capacites && capacites.modules.streaming) || tel
  const peutPc = !!(capacites && capacites.modules.lecteur)
  const enCours = lecteur && lecteur.id && !lecteur.enPause
  const fermer = () => { if (dans === L.feuilleContenu) fermerFeuille(); else history.back() }
  // Le téléphone prend la lecture (pour lui, ou pour la relayer) : ce qui jouait sur le PC passe ici.
  const prendreIci = () => { choisirSortie('telephone', true); if (!tel && enCours) passerIci(lecteur.id, lecteur.position || 0, lecteur.rang) }
  const aide = (cle) => { ici.relaisAide = cle; majAppareils(dans) }
  const relais = []
  if (peutIci && surIos()) {
    if (video) relais.push(choix(T('ici.relaisRecopie'), T('ici.relaisRecopieGeste'), false, () => { prendreIci(); if (tel) pleinEcran(); aide('recopie') }, 'airplay'))
    else {
      // Le sélecteur AirPlay de l'élément ne sert qu'à une adresse que l'enceinte lit elle-même (réseau local).
      const selecteur = tel && (ici.airplayDispo || ici.airplay) && ici.media.webkitShowPlaybackTargetPicker && ici.media.getAttribute('x-webkit-airplay') !== 'deny'
      relais.push(choix(T('ici.relaisAirplay'), T(selecteur ? 'ici.relaisAirplayChoisir' : 'ici.relaisAirplayGeste'), ici.airplay, () => { prendreIci(); if (selecteur) ici.media.webkitShowPlaybackTargetPicker(); else aide('airplay') }, 'airplay'))
    }
  } else if (peutIci) {
    if (tel && ici.distanteDispo && ici.media.remote) relais.push(choix(T('ici.diffuserDepuisTelephone'), null, false, () => ici.media.remote.prompt().catch(() => null), 'appareil'))
    relais.push(choix(T('ici.relaisCaster'), T('ici.relaisCasterGeste'), false, () => { prendreIci(); if (tel && video) pleinEcran(); aide('caster') }, 'appareil'))
  }
  dans.replaceChildren(...[
    dans === L.feuilleContenu ? el('h3', { class: 'feuille__titre', texte: T(video ? 'ici.regarderSur' : 'ici.ecouterSur').replace(/\s*:\s*$/, '') }) : null,
    peutPc ? el('p', { class: 'groupe', texte: T('sortie.groupePc') }) : null,
    peutPc ? el('div', { class: 'liste-choix' },
      choix(T('lecture.cePc'), null, !dif && !tel && prefs.sortie !== 'telephone', () => { versPc(); fermer() }, 'ecouter'),
      ...liste.map((a) => choix(a.nom, T('sortie.parLePc'), !!dif && dif.id === a.id, () => { versAppareil(a); fermer() }))) : null,
    dif ? el('button', { class: 'bouton bouton--alerte', onclick: () => commande({ action: 'revenirIci' }), texte: T('lecture.arreterDiffusion', { nom: dif.nom }) }) : null,
    peutPc && !liste.length ? el('p', { class: 'aide', texte: T('lecture.aucunAppareilTel') }) : null,
    // Les appareils du réseau (ampli, télé) : le PC les cherche, puis leur envoie la lecture (diffusion).
    peutPc ? el('button', { class: 'bouton bouton--doux', onclick: (ev) => chercherAppareils(ev.currentTarget, dans) }, icone('appareil'), T('lecture.chercherAppareils')) : null,
    peutIci ? el('p', { class: 'groupe', texte: T('sortie.groupeTelephone') }) : null,
    peutIci ? el('div', { class: 'liste-choix' },
      choix(T('ici.ceTelephone'), null, (tel && !ici.airplay) || (!tel && !dif && prefs.sortie === 'telephone'), () => { prendreIci(); fermer() }, 'telephone'),
      ...relais) : null,
    ici.relaisAide ? el('p', { class: 'note', role: 'status', texte: T('ici.aide.' + ici.relaisAide) }) : null,
    peutIci ? el('p', { class: 'aide', texte: T(surIos() ? 'ici.relaisAideIos' : 'ici.relaisAideAndroid') }) : null,
    tel ? el('p', { class: 'aide', texte: T(ici.airplay ? 'ici.surAirplay' : 'ici.surTelephone') }) : null].filter(Boolean))
}
async function chercherAppareils(bouton, dans) {
  bouton.disabled = true
  bouton.lastChild.textContent = T('lecture.rechercheEnCours')
  commande({ action: 'chercherAppareils' })
  // Le PC cherche une dizaine de secondes ; la liste se redessine quand son état arrive.
  setTimeout(() => { bouton.disabled = false; bouton.lastChild.textContent = T('lecture.chercherAppareils'); majAppareils(dans) }, 12000)
}

// ── Les infos d'un film, sous la jaquette (demande du 1er déc.) ──
// Année · genres · durée, la réalisation, les premiers rôles, le résumé (trois lignes, un toucher le déplie).
// La fiche de l'élément est lue une fois, gardée pour les 50 derniers.
const INFOS = new Map()
function infosDe(id) {
  if (!id) return Promise.resolve(null)
  if (!INFOS.has(id)) {
    INFOS.set(id, api('/api/v1/element/' + encodeURIComponent(id)).catch(() => null))
    if (INFOS.size > 50) INFOS.delete(INFOS.keys().next().value)
  }
  return INFOS.get(id)
}
function blocInfosFilm(e) {
  const o = e.oeuvre || {}
  const credits = o.credits || []
  const noms = (role, n) => credits.filter((c) => c.role === role).map((c) => c.nom).filter(Boolean).slice(0, n).join(', ')
  const meta = [o.annee || e.annee, (o.genres || []).slice(0, 3).join(', '), e.duree ? duree(e.duree) : null].filter(Boolean).join(' · ')
  const real = noms('realisation', 2)
  const avec = noms('interpretation', 3)
  return el('div', { class: 'infos-film' },
    meta ? el('p', { class: 'infos-film__meta', texte: meta }) : null,
    real ? el('p', { class: 'infos-film__equipe', texte: T('infos.realisation', { noms: real }) }) : null,
    avec ? el('p', { class: 'infos-film__equipe', texte: T('infos.avec', { noms: avec }) }) : null,
    o.description ? el('p', { class: 'infos-film__resume', texte: o.description, onclick: (ev) => ev.currentTarget.classList.toggle('ouvert') }) : null)
}

// ── La navigation « Molette » (maquette du 1er déc.) ──────────────────────
// Un autre visage d'EnTube Mobile, à la manière d'un baladeur à molette : un écran de listes, une molette qu'on
// fait tourner du doigt (un cran tous les 24°), un bouton au centre. Classique ou Molette se choisit et se
// retient (Réglages, le bouton du haut, « ‹ Classique »). Mêmes données, mêmes règles : une seule lecture à
// la fois, le PC d'abord pour un ampli de la maison.
//   - tourner : parcourir ; sur « En lecture » : le volume de l'endroit qui joue ;
//   - centre : ouvrir, ou lire là où joue déjà EnTube ; sur « En lecture » : lecture / pause ;
//   - centre maintenu (½ s) ou ligne maintenue : « Lire sur… » (Ce PC, Ce téléphone, un appareil du PC,
//     Ajouter à la file, Fiche) ; sur « En lecture » : « Écouter sur » ;
//   - glisser une ligne : vers la droite → sur le PC, vers la gauche → sur ce téléphone ;
//   - MENU (haut de la molette) : revenir ; ⏮ ⏭ : précédent / suivant ; bas : lecture / pause.
const MOL = { pile: [], sel: [], lignes: [], cache: new Map(), choix: null, el: null, volume: null, minuterieVolume: null, generation: 0 }
const MOL_RANG = 40 // la hauteur d'une ligne de l'écran, en pixels
const navigationMolette = () => prefs.navigation === 'molette'
function choisirNavigation(n) {
  MOL.detour = false
  prefs.navigation = n
  garderPrefs()
  appliquerNavigation()
}
/** Classique ou Molette, d'après la préférence : la molette passe devant, les onglets et le mini-lecteur s'effacent. */
function appliquerNavigation() {
  // Un détour par la navigation normale (Sharo, Hubs, Rechercher, Réglages) : la molette reste le choix retenu.
  if (!navigationMolette()) MOL.detour = false
  const oui = navigationMolette() && !!capacites && !MOL.detour
  const retour = $('#retourMolette')
  if (retour) retour.hidden = !(navigationMolette() && MOL.detour)
  document.body.classList.toggle('en-molette', oui)
  if (oui) {
    if (!MOL.el) construireMolette()
    MOL.el.hidden = false
    if (!MOL.pile.length) { MOL.pile = [{ type: 'racine' }]; MOL.sel = [0] }
    molDessiner()
  } else if (MOL.el) MOL.el.hidden = true
  const b = $('#navMolette')
  if (b) { b.setAttribute('aria-pressed', String(oui)); b.hidden = navigationMolette() && !!MOL.detour }
}

/**
 * Depuis la molette, une page de la navigation normale (demande du 1er déc. : « pouvoir aller sur Sharo en mode
 * normal et revenir en mode iPod ») : la page s'ouvre, « ‹ Molette » en haut ramène à la molette, là où on était.
 */
function molDetour(vue, onglet) {
  MOL.detour = true
  if (onglet) sharoOnglet = onglet
  appliquerNavigation()
  afficher(vue)
}
function molRetour() {
  MOL.detour = false
  fermerPages()
  appliquerNavigation()
}

function construireMolette() {
  const reperes = [
    el('span', { class: 'mol-repere mol-repere--menu', texte: 'MENU' }),
    el('span', { class: 'mol-repere mol-repere--prec' }, icone('precedent')),
    el('span', { class: 'mol-repere mol-repere--suiv' }, icone('suivant')),
    el('span', { class: 'mol-repere mol-repere--lire' }, icone('lecture'), icone('pause'))]
  MOL.titre = el('b', { class: 'mol-titre' })
  MOL.ou = el('button', { class: 'mol-ou', 'aria-label': T('molette.basculer'), onclick: () => molBasculer() })
  MOL.indicateur = el('span', { class: 'mol-indicateur' })
  MOL.corps = el('div', { class: 'mol-corps' })
  MOL.choixEl = el('div', { class: 'mol-choix', hidden: true })
  MOL.bulle = el('div', { class: 'mol-bulle', role: 'status' })
  MOL.centre = el('button', { class: 'mol-centre', 'aria-label': T('molette.centre') })
  MOL.roue = el('div', { class: 'mol-roue', role: 'group', 'aria-label': T('molette.roue') }, ...reperes, MOL.centre)
  MOL.el = el('div', { class: 'molette-app', id: 'moletteApp' },
    el('div', { class: 'mol-haut' },
      el('button', { class: 'mol-classique', onclick: () => choisirNavigation('classique') }, '‹ ', T('molette.classique')),
      el('span', { class: 'mol-haut__droite' },
        capacites.modules.sharo ? el('button', { class: 'mol-sharo', 'aria-label': T('nav.sharo'), onclick: () => molDetour('sharo', capacites.modules.sharoLire || capacites.modules.partages ? 'amis' : 'hubs') }, icone('sharo'), el('span', { texte: T('nav.sharo') })) : null,
        MOL.indicateur)),
    el('div', { class: 'mol-ecran' }, el('div', { class: 'mol-barre' }, MOL.titre, MOL.ou), MOL.corps, MOL.choixEl, MOL.bulle),
    MOL.roue)
  document.body.append(MOL.el)
  brancherRoue()
}

/** Le menu ouvert, et ses lignes (lues au PC au besoin, gardées pour les rayons qui changent peu). */
const molNoeud = () => MOL.pile[MOL.pile.length - 1]
const molTitre = (n) => n.titre || T('molette.' + n.type)
async function molLignes(n) {
  const cle = JSON.stringify(n)
  if (MOL.cache.has(cle)) return MOL.cache.get(cle)
  const m = capacites.modules
  const titres = (l, petit) => { connaitre(l); const ids = l.map((x) => x.id); return l.map((x) => ({ texte: x.titre || '—', petit: petit ? petit(x) : '', lire: { ids, id: x.id }, id: x.id, img: x.vignette ? x.id : null, video: x.genre === 'video' })) }
  // Un film : son année à droite ; un morceau : son artiste.
  const artisteOuAnnee = (x) => (x.genre === 'video' ? String(x.annee || '') : x.artiste || '')
  let l = []
  let garder = true
  if (n.type === 'racine') {
    garder = false
    l = [
      { texte: T('molette.lecture'), ouvre: { type: 'lecture' } },
      { texte: T('encours.titre'), ouvre: { type: 'encours', titre: T('encours.titre') } },
      m.bibliotheque && { texte: T('raccourcis.recents'), ouvre: { type: 'recents' } },
      m.bibliotheque && { texte: T('raccourcis.favoris'), ouvre: { type: 'favoris' } },
      m.bibliotheque && { texte: T('molette.musique'), ouvre: { type: 'musique' } },
      m.bibliotheque && { texte: T('biblio.videos'), ouvre: { type: 'titres', genre: 'video', titre: T('biblio.videos') } },
      HL.liste.length && { texte: T('biblio.horsLigne'), ouvre: { type: 'horsLigne', titre: T('biblio.horsLigne') } },
      (m.lecteur || m.streaming) && { texte: T('molette.ecouterSur'), ouvre: { type: 'sorties' } },
      (m.lecteur || surTelephone()) && { texte: T('lecture.file'), ouvre: { type: 'file', titre: T('lecture.file') } },
      m.sharo && (m.sharoLire || m.partages) && { texte: T('nav.sharo'), action: () => molDetour('sharo', 'amis') },
      m.hubs && { texte: T('sharo.onglet.hubs'), action: () => molDetour('sharo', 'hubs') },
      m.bibliotheque && { texte: T('nav.rechercher'), action: () => molDetour('rechercher') },
      { texte: T('nav.reglages'), action: () => molDetour('reglages') },
      { texte: T('molette.classique'), action: () => choisirNavigation('classique') }].filter(Boolean)
  } else if (n.type === 'musique') {
    l = [
      { texte: T('biblio.artistes'), ouvre: { type: 'artistes', titre: T('biblio.artistes') } },
      { texte: T('biblio.albums'), ouvre: { type: 'albums', titre: T('biblio.albums') } },
      { texte: T('biblio.titres'), ouvre: { type: 'titres', genre: 'audio', titre: T('biblio.titres') } },
      { texte: T('album.aleatoire'), action: () => molAleatoire() }]
  } else if (n.type === 'artistes') {
    l = (await api('/api/v1/artistes')).map((a) => ({ texte: a.nom, petit: String(a.albums || ''), img: a.vignette || null, rond: true, ouvre: { type: 'artiste', nom: a.nom, titre: a.nom } }))
  } else if (n.type === 'artiste') {
    l = (await api('/api/v1/albums?artiste=' + encodeURIComponent(n.nom))).map((a) => ({ texte: a.album, petit: a.annee ? String(a.annee) : '', img: a.vignette || null, ouvre: { type: 'album', artiste: a.artiste, nom: a.album, titre: a.album } }))
  } else if (n.type === 'albums') {
    l = (await api('/api/v1/albums')).map((a) => ({ texte: a.album, petit: a.artiste, img: a.vignette || null, ouvre: { type: 'album', artiste: a.artiste, nom: a.album, titre: a.album } }))
  } else if (n.type === 'album') {
    l = titres(await api('/api/v1/album?artiste=' + encodeURIComponent(n.artiste) + '&nom=' + encodeURIComponent(n.nom)), (x) => duree(x.duree))
  } else if (n.type === 'titres') {
    // Par pages de la bibliothèque : la suivante arrive quand on approche du bas (`molPlus`).
    const p = await api('/api/v1/bibliotheque?genre=' + n.genre + '&page=0')
    l = titres(p.elements, artisteOuAnnee)
    l.suite = { genre: n.genre, page: 0, total: p.total, taille: p.taille }
  } else if (n.type === 'recents' || n.type === 'favoris') {
    garder = false
    const r = await api('/api/v1/raccourcis')
    l = titres(r[n.type] || [], artisteOuAnnee)
  } else if (n.type === 'horsLigne') {
    garder = false
    await listeHorsLigne()
    connaitre(HL.liste)
    const ids = HL.liste.map((x) => x.id)
    l = HL.liste.map((x) => ({ texte: x.titre || '—', petit: x.artiste || '', lire: { ids, id: x.id, ici: true }, id: x.id }))
  } else if (n.type === 'sorties') {
    garder = false
    l = molSorties().map((s) => ({ texte: s.nom, petit: s.detail || '', coche: s.actif, action: () => { s.faire(); molRevenir(); molBulle(T('lecture.joueSur', { ou: s.nom })) } }))
  } else if (n.type === 'encours') {
    garder = false
    const a = activitesLecture()
    l = a.map((x) => ({ texte: x.ou + (x.titre ? ' — ' + x.titre : ''), petit: T('encours.arreter'), action: () => { x.arreter(); molBulle(T('encours.arrete')) } }))
    l.push({ texte: T('encours.toutArreter'), action: () => { arreterPartout('tout'); molBulle(T('encours.toutArrete')) } })
    if (!a.length) l.unshift({ texte: T('encours.rien'), action: () => null })
  } else if (n.type === 'file') {
    garder = false
    const tel = surTelephone()
    const f = tel ? ici.file : (lecteur && lecteur.file) || []
    const rang = tel ? ici.rang : lecteur ? lecteur.rang : -1
    l = f.map((x, k) => ({ texte: x.titre || '—', petit: x.artiste || '', coche: k === rang, action: () => { if (tel) passerIci(f[k].id, 0, k, f); else commande({ action: 'aller', rang: k }); molOuvrir({ type: 'lecture' }) } }))
  }
  if (garder) MOL.cache.set(cle, l)
  return l
}
/** La page suivante d'un rayon, quand la sélection approche du bas. */
async function molPlus() {
  const s = MOL.lignes.suite
  if (!s || MOL.chargeSuite || (s.page + 1) * s.taille >= s.total) return
  MOL.chargeSuite = true
  try {
    const p = await api('/api/v1/bibliotheque?genre=' + s.genre + '&page=' + (s.page + 1))
    connaitre(p.elements)
    s.page++
    const tout = [...MOL.lignes.map((x) => x.id), ...p.elements.map((x) => x.id)]
    for (const x of MOL.lignes) x.lire.ids = tout
    MOL.lignes.push(...p.elements.map((x) => ({ texte: x.titre || '—', petit: x.genre === 'video' ? String(x.annee || '') : x.artiste || '', lire: { ids: tout, id: x.id }, id: x.id, img: x.vignette ? x.id : null, video: x.genre === 'video' })))
    molDessiner()
  } catch (e) { /* le bas de la liste attendra */ } finally { MOL.chargeSuite = false }
}
/** Aléatoire : une page de morceaux prise au hasard dans la bibliothèque, mélangée. */
async function molAleatoire() {
  const p0 = await api('/api/v1/bibliotheque?genre=audio&page=0')
  const pages = Math.max(1, Math.ceil(p0.total / p0.taille))
  const p = pages > 1 ? await api('/api/v1/bibliotheque?genre=audio&page=' + Math.floor(Math.random() * pages)) : p0
  connaitre(p.elements)
  await melanger(p.elements.map((x) => x.id))
  molOuvrir({ type: 'lecture' })
}

/** Où peut jouer EnTube : ce PC, les appareils qu'il voit (ampli, télé), ce téléphone — comme « Écouter sur ». */
function molSorties() {
  const tel = surTelephone()
  const dif = !tel && lecteur && lecteur.diffusion
  const l = []
  if (capacites.modules.lecteur) {
    l.push({ nom: T('lecture.cePc'), actif: !tel && !dif && prefs.sortie !== 'telephone', faire: () => { choisirSortie('pc', true); if (tel) quitterIci(true); else if (dif) commande({ action: 'revenirIci' }) } })
    for (const a of (lecteur && lecteur.appareils) || []) {
      l.push({ nom: a.nom, detail: T('molette.parLePc'), actif: !!dif && dif.id === a.id, appareil: a.id, faire: () => { choisirSortie('pc', true); if (tel) { quitterIci(true); setTimeout(() => commande({ action: 'diffuser', appareil: a.id }), 400) } else commande({ action: 'diffuser', appareil: a.id }) } })
    }
  }
  if (capacites.modules.streaming || tel) {
    const enCours = lecteur && lecteur.id && !lecteur.enPause
    l.push({ nom: T('ici.ceTelephone'), actif: tel || (!dif && prefs.sortie === 'telephone'), ici: true, faire: () => { choisirSortie('telephone', true); if (!tel && enCours) passerIci(lecteur.id, lecteur.position || 0, lecteur.rang) } })
  }
  return l
}

/**
 * Passer la lecture en cours sur l'autre appareil, au même instant (demande du 1er déc. : « passer du PC au
 * smartphone, pas qu'en restant appuyé ») : `vers` = 'telephone', 'pc', ou rien (l'autre que celui qui joue).
 * Sans rien en cours : la sortie choisie pour la suite seulement.
 */
function molBasculer(vers) {
  const tel = surTelephone()
  const cible = vers || (tel ? 'pc' : 'telephone')
  if (cible === 'pc') {
    if (!capacites.modules.lecteur) return
    choisirSortie('pc', true)
    if (tel) quitterIci(true)
    else if (lecteur && lecteur.diffusion) commande({ action: 'revenirIci' })
    molBulle(T('molette.passePc'))
  } else {
    if (!capacites.modules.streaming || tel) return
    choisirSortie('telephone', true)
    const v = etatAffiche()
    if (lecteur && lecteur.id) passerIci(lecteur.id, Math.floor((v && v.position) || lecteur.position || 0), lecteur.rang)
    molBulle(T('molette.passeIci'))
  }
  molCran()
  setTimeout(molMaj, 300)
}

/** Lire `x.lire` sur une sortie : `pc`, `telephone`, ou un appareil du PC. */
async function molLire(x, ou) {
  const { ids, id } = x.lire
  if (ou === 'telephone' || x.lire.ici) {
    choisirSortie('telephone', true)
    const k = Math.max(0, ids.indexOf(id))
    await passerIci(ids[k], 0, k, ids.map((i) => connus.get(i) || { id: i }))
  } else if (ou === 'pc' || ou) {
    choisirSortie('pc', true)
    if (surTelephone()) quitterIci(false, true)
    await commande({ action: 'lire', ids, depuis: id })
    if (ou !== 'pc') setTimeout(() => commande({ action: 'diffuser', appareil: ou }), 400)
  } else await lire(ids, id)
  // Un film sur ce téléphone : l'image est dans le lecteur plein écran, ouvert par-dessus la molette.
  if (surTelephone() && ici.media.tagName === 'VIDEO') ouvrirLecteur()
  molOuvrir({ type: 'lecture' })
}

// ── L'écran ──
function molOuvrir(n) { MOL.pile.push(n); MOL.sel.push(0); molDessiner() }
function molRevenir() {
  if (MOL.choix) return molFermerChoix()
  if (MOL.pile.length > 1) { MOL.pile.pop(); MOL.sel.pop(); molDessiner(); molCran() }
}
async function molDessiner() {
  if (!MOL.el || MOL.el.hidden) return
  const n = molNoeud()
  MOL.titre.textContent = n.type === 'racine' ? 'EnTube' : molTitre(n)
  molMajOu()
  if (n.type === 'lecture') return molDessinerLecture()
  const g = ++MOL.generation
  if (!MOL.corps.querySelector('.mol-liste')) MOL.corps.replaceChildren(el('p', { class: 'mol-attente', texte: T('chargement') }))
  let l
  try { l = await molLignes(n) } catch (e) { if (g === MOL.generation) MOL.corps.replaceChildren(el('p', { class: 'mol-attente', texte: e.message })); return }
  if (g !== MOL.generation) return
  MOL.lignes = l
  const k = MOL.sel.length - 1
  MOL.sel[k] = Math.min(MOL.sel[k], Math.max(0, l.length - 1))
  const sel = MOL.sel[k]
  const visibles = Math.max(4, Math.floor((MOL.corps.clientHeight || 280) / MOL_RANG))
  const debut = Math.max(0, Math.min(sel - Math.floor(visibles / 2), l.length - visibles))
  if (!l.length) return MOL.corps.replaceChildren(el('p', { class: 'mol-attente', texte: T('biblio.aucun') }))
  const ul = el('ul', { class: 'mol-liste' }, l.slice(debut, debut + visibles).map((x, j) => {
    const i = debut + j
    const li = el('li', { class: 'mol-ligne', 'aria-selected': String(i === sel), 'data-i': String(i) },
      x.lire ? el('span', { class: 'mol-fond mol-fond--pc', texte: '▶ ' + T('molette.surPc') }) : null,
      x.lire ? el('span', { class: 'mol-fond mol-fond--ici', texte: T('molette.ici') + ' ▶' }) : null,
      el('span', { class: 'mol-contenu' }, 'img' in x ? vignette(x.img, 'mol-mini' + (x.rond ? ' mol-mini--rond' : '') + (x.video ? ' mol-mini--video' : '')) : null, el('span', { class: 'mol-texte', texte: x.texte }), x.petit ? el('small', { texte: x.petit }) : null, x.coche ? icone('coche') : x.ouvre ? el('span', { class: 'mol-chevron', texte: '›' }) : null))
    brancherLigneMolette(li)
    return li
  }))
  const parts = [ul]
  if (l.length > visibles) parts.push(el('span', { class: 'mol-ascenseur', style: `top:${(debut / l.length) * 100}%;height:${Math.max(8, (visibles / l.length) * 100)}%` }))
  MOL.corps.replaceChildren(...parts)
  if (l.suite && sel > l.length - 8) molPlus()
}
function molDessinerLecture() {
  const v = etatAffiche()
  if (!v || !v.titre) return MOL.corps.replaceChildren(el('p', { class: 'mol-attente', texte: T('accueil.rien') }))
  if (!MOL.corps.querySelector('.mol-lecture') || MOL.corps.dataset.id !== String(v.id)) {
    MOL.corps.dataset.id = String(v.id)
    MOL.lecture = { image: vignette(v.id, 'mol-pochette'), titre: el('b'), artiste: el('span'), ou: el('span', { class: 'mol-joue' }), barre: el('i'), ecoule: el('span'), reste: el('span'), vol: el('i'), volNombre: el('span') }
    const x = MOL.lecture
    MOL.corps.replaceChildren(el('div', { class: 'mol-lecture' },
      x.image, el('div', { class: 'mol-lecture__textes' }, x.titre, x.artiste, x.ou),
      el('div', { class: 'mol-progression' }, x.barre), el('div', { class: 'mol-temps' }, x.ecoule, x.reste),
      el('div', { class: 'mol-volume' }, icone('volumeBas'), el('div', { class: 'mol-progression' }, x.vol), x.volNombre),
      el('p', { class: 'mol-aide', texte: T('molette.aideBasculer') })),
      x.infos = el('div', { class: 'mol-infos' }))
    brancherGlisserLecture(MOL.corps.firstChild)
    const id = v.id
    infosDe(id).then((e) => { if (e && e.genre === 'video' && MOL.corps.dataset.id === String(id)) x.infos.replaceChildren(blocInfosFilm(e)) })
  }
  const x = MOL.lecture
  x.titre.textContent = v.titre
  x.artiste.textContent = v.artiste || ''
  x.ou.textContent = molOuTexte()
  const d = Math.max(1, v.duree || 0)
  const p = Math.min(d, v.position || 0)
  x.barre.style.width = ((p / d) * 100).toFixed(1) + '%'
  x.ecoule.textContent = duree(p)
  x.reste.textContent = '-' + duree(d - p)
  const vol = MOL.volume ?? Math.round(v.volume ?? 100)
  x.vol.style.width = vol + '%'
  x.volNombre.textContent = String(vol)
}
const molOuTexte = () => { const tel = surTelephone(); const dif = !tel && lecteur && lecteur.diffusion; return T(enVideo() ? 'lecture.regardeSur' : 'lecture.joueSur', { ou: tel ? T('ici.ceTelephone') : dif ? dif.nom : T('lecture.cePc') }) }
function molMajOu() {
  const tel = surTelephone()
  const dif = !tel && lecteur && lecteur.diffusion
  MOL.ou.replaceChildren(icone(tel ? 'telephone' : dif ? 'appareil' : 'ecouter'), tel ? T('molette.ici') : dif ? dif.nom : 'PC')
  const v = etatAffiche()
  MOL.indicateur.replaceChildren(v && v.titre ? icone(v.enPause ? 'pause' : 'lecture') : '')
}
/** L'état du lecteur a changé : l'écran « En lecture » et l'indicateur suivent. */
function molMaj() {
  if (!MOL.el || MOL.el.hidden) return
  molMajOu()
  if (molNoeud() && molNoeud().type === 'lecture') molDessinerLecture()
}
function molBulle(t) {
  MOL.bulle.textContent = t
  MOL.bulle.classList.add('vue')
  clearTimeout(molBulle.m)
  molBulle.m = setTimeout(() => MOL.bulle.classList.remove('vue'), 1600)
}

// ── « Lire sur… » ──
function molChoix(i) {
  const n = molNoeud()
  if (n.type === 'lecture') return molOuvrir({ type: 'sorties' })
  const x = MOL.lignes[i ?? MOL.sel[MOL.sel.length - 1]]
  if (!x || !x.lire) return molBulle(T('molette.maintenirMorceau'))
  const options = []
  if (x.lire.ici) options.push({ nom: T('ici.ceTelephone'), faire: () => molLire(x, 'telephone') })
  else {
    for (const s of molSorties()) options.push({ nom: s.nom, petit: s.detail, faire: () => molLire(x, s.ici ? 'telephone' : s.appareil || 'pc') })
    if (capacites.modules.lecteur || surTelephone()) options.push({ nom: T('fiche.file'), faire: () => ajouterFile([x.lire.id]).then(() => molBulle(T('fiche.ajoute'))) })
  }
  if (x.id && capacites.modules.fiches) options.push({ nom: T('molette.infos'), faire: () => ouvrirFiche(x.id) })
  MOL.choix = { options, sel: 0 }
  if (navigator.vibrate) navigator.vibrate(12)
  molDessinerChoix()
}
function molDessinerChoix() {
  const c = MOL.choix
  MOL.choixEl.hidden = false
  MOL.choixEl.replaceChildren(el('p', { texte: T('molette.lireSur') }), el('ul', { class: 'mol-liste' }, c.options.map((o, k) =>
    el('li', { class: 'mol-ligne', 'aria-selected': String(k === c.sel), onclick: () => { c.sel = k; molValiderChoix() } },
      el('span', { class: 'mol-contenu' }, el('span', { class: 'mol-texte', texte: o.nom }), o.petit ? el('small', { texte: o.petit }) : null)))))
}
function molValiderChoix() {
  const o = MOL.choix.options[MOL.choix.sel]
  molFermerChoix()
  o.faire()
}
function molFermerChoix() { MOL.choix = null; MOL.choixEl.hidden = true }

// ── Les gestes ──
// Le petit « clic » d'un cran (Web Audio, à part du son d'EnTube) et une vibration là où elle existe.
let clicCtx = null
function molCran() {
  if (navigator.vibrate) navigator.vibrate(4)
  try {
    if (!clicCtx || clicCtx.state !== 'running') return
    const o = clicCtx.createOscillator()
    const g = clicCtx.createGain()
    o.frequency.value = 2400
    g.gain.value = 0.03
    o.connect(g).connect(clicCtx.destination)
    o.start()
    o.stop(clicCtx.currentTime + 0.008)
  } catch (e) { /* sans clic */ }
}
/** Le clic ne se réveille que sur un geste (règle des navigateurs, surtout sur iPhone). */
function molReveillerClic() {
  try {
    clicCtx = clicCtx || new (window.AudioContext || window.webkitAudioContext)()
    if (clicCtx.state !== 'running') clicCtx.resume().catch(() => null)
  } catch (e) { clicCtx = null }
}
function molTourner(sens) {
  if (MOL.choix) { MOL.choix.sel = (MOL.choix.sel + sens + MOL.choix.options.length) % MOL.choix.options.length; molDessinerChoix(); return molCran() }
  const n = molNoeud()
  if (n.type === 'lecture') return molVolume(sens)
  const k = MOL.sel.length - 1
  const s = Math.max(0, Math.min(MOL.lignes.length - 1, MOL.sel[k] + sens))
  if (s !== MOL.sel[k]) { MOL.sel[k] = s; molDessiner(); molCran() }
}
/** Le volume de l'endroit qui joue : ici (le gain), ou le PC / l'ampli (au plus quatre envois par seconde). */
function molVolume(sens) {
  // Sur iPhone, quand il joue ici : les boutons du téléphone (iOS ne laisse pas une page régler le son).
  if (ici.media && volumeFixe) return molBulle(T('ici.volumeTelephone'))
  const v = etatAffiche()
  const base = MOL.volume ?? Math.round((v && v.volume) ?? 100)
  MOL.volume = Math.max(0, Math.min(100, base + sens * 4))
  molDessinerLecture()
  molCran()
  if (ici.media) { reglerVolumeIci(MOL.volume); return }
  if (MOL.minuterieVolume) return
  MOL.minuterieVolume = setTimeout(() => { MOL.minuterieVolume = null; commande({ action: 'volume', volume: MOL.volume }); setTimeout(() => { MOL.volume = null }, 2500) }, 250)
}
function molCentre() {
  if (MOL.choix) return molValiderChoix()
  const n = molNoeud()
  if (n.type === 'lecture') return basculer()
  const x = MOL.lignes[MOL.sel[MOL.sel.length - 1]]
  if (!x) return
  if (x.ouvre) return molOuvrir(x.ouvre)
  if (x.action) return x.action()
  if (x.lire) molLire(x, null)
}

function brancherRoue() {
  const roue = MOL.roue
  let angle = null
  let cumul = 0
  let depart = null
  const angleDe = (ev) => { const r = roue.getBoundingClientRect(); return Math.atan2(ev.clientY - (r.top + r.height / 2), ev.clientX - (r.left + r.width / 2)) * 180 / Math.PI }
  roue.addEventListener('pointerdown', (ev) => {
    if (ev.target.closest('.mol-centre')) return
    angle = angleDe(ev)
    cumul = 0
    depart = { x: ev.clientX, y: ev.clientY, t: Date.now() }
    roue.classList.add('tourne')
    roue.setPointerCapture(ev.pointerId)
  })
  roue.addEventListener('pointermove', (ev) => {
    if (angle === null) return
    const a = angleDe(ev)
    let d = a - angle
    if (d > 180) d -= 360
    if (d < -180) d += 360
    angle = a
    cumul += d
    while (cumul >= 24) { cumul -= 24; molTourner(1) }
    while (cumul <= -24) { cumul += 24; molTourner(-1) }
  })
  const fin = (ev) => {
    roue.classList.remove('tourne')
    molReveillerClic()
    // Le geste qui autorise le volume d'ici (iPhone).
    if (ici.media && molNoeud().type === 'lecture') preparerGain()
    // Un simple toucher (sans tourner) sur un repère : MENU, précédent, suivant, lecture / pause.
    if (depart && Math.hypot(ev.clientX - depart.x, ev.clientY - depart.y) < 10 && Date.now() - depart.t < 450) {
      const a = angleDe(ev)
      if (a > -135 && a < -45) molRevenir()
      else if (a >= 45 && a <= 135) { basculer(); molCran() }
      else if (a > -45 && a < 45) { suivant(); molCran() }
      else { precedent(); molCran() }
    }
    angle = null
    depart = null
  }
  roue.addEventListener('pointerup', fin)
  roue.addEventListener('pointercancel', () => { roue.classList.remove('tourne'); angle = null; depart = null })
  // Le centre : appui court → ouvrir / lire ; maintenu ½ s → « Lire sur… ».
  const c = MOL.centre
  let minuterie = null
  let maintenu = false
  c.addEventListener('pointerdown', (ev) => {
    ev.stopPropagation()
    maintenu = false
    c.classList.add('appui', 'maintien')
    minuterie = setTimeout(() => { maintenu = true; c.classList.remove('maintien'); if (!MOL.choix) molChoix() }, 500)
  })
  c.addEventListener('pointerup', () => {
    clearTimeout(minuterie)
    c.classList.remove('appui', 'maintien')
    molReveillerClic()
    if (!maintenu) molCentre()
    maintenu = true
  })
  c.addEventListener('pointerleave', () => { clearTimeout(minuterie); c.classList.remove('appui', 'maintien') })
}
/** L'écran « En lecture » glissé : vers la gauche → ici, vers la droite → sur le PC. */
function brancherGlisserLecture(zone) {
  let x0 = null
  let y0 = 0
  let dernier = 0
  zone.addEventListener('pointerdown', (ev) => { x0 = ev.clientX; y0 = ev.clientY; dernier = ev.clientX; zone.setPointerCapture(ev.pointerId) })
  zone.addEventListener('pointermove', (ev) => {
    if (x0 === null) return
    dernier = ev.clientX
    const dx = ev.clientX - x0
    if (Math.abs(dx) > Math.abs(ev.clientY - y0)) zone.style.transform = `translateX(${Math.max(-60, Math.min(60, dx / 2))}px)`
  })
  // Un geste repris par le navigateur (« pointercancel ») compte quand même, d'après le dernier mouvement.
  const fin = (ev) => {
    if (x0 === null) return
    const dx = (ev.type === 'pointercancel' ? dernier : ev.clientX) - x0
    x0 = null
    zone.style.transform = ''
    molReveillerClic()
    if (dx < -80) molBasculer('telephone')
    else if (dx > 80) molBasculer('pc')
  }
  zone.addEventListener('pointerup', fin)
  zone.addEventListener('pointercancel', fin)
}

/** Une ligne : toucher → l'ouvrir ; maintenir → « Lire sur… » ; glisser → sur le PC (droite) ou ici (gauche). */
function brancherLigneMolette(li) {
  const contenu = li.querySelector('.mol-contenu')
  let x0 = null
  let y0 = 0
  let dx = 0
  let minuterie = null
  let maintenu = false
  li.addEventListener('pointerdown', (ev) => {
    x0 = ev.clientX
    y0 = ev.clientY
    dx = 0
    maintenu = false
    minuterie = setTimeout(() => { maintenu = true; MOL.sel[MOL.sel.length - 1] = Number(li.dataset.i); molChoix(Number(li.dataset.i)) }, 550)
    li.setPointerCapture(ev.pointerId)
  })
  li.addEventListener('pointermove', (ev) => {
    if (x0 === null) return
    dx = ev.clientX - x0
    if (Math.abs(dx) > 8 || Math.abs(ev.clientY - y0) > 8) clearTimeout(minuterie)
    const x = MOL.lignes[Number(li.dataset.i)]
    if (x && x.lire && Math.abs(dx) > 8) { li.classList.add('glisse'); contenu.style.transition = 'none'; contenu.style.transform = `translateX(${Math.max(-140, Math.min(140, dx))}px)` }
  })
  li.addEventListener('pointerup', () => {
    clearTimeout(minuterie)
    contenu.style.transition = ''
    contenu.style.transform = ''
    setTimeout(() => li.classList.remove('glisse'), 200)
    molReveillerClic()
    const i = Number(li.dataset.i)
    const x = MOL.lignes[i]
    if (maintenu || x0 === null) { x0 = null; return }
    x0 = null
    if (x && x.lire && dx > 90 && capacites.modules.lecteur && !x.lire.ici) return molLire(x, 'pc')
    if (x && x.lire && dx < -90 && capacites.modules.streaming) return molLire(x, 'telephone')
    if (Math.abs(dx) < 8) { MOL.sel[MOL.sel.length - 1] = i; molCentre() }
  })
  // Repris par le navigateur : un glissé franc compte quand même (sinon, rien).
  li.addEventListener('pointercancel', () => {
    clearTimeout(minuterie)
    contenu.style.transform = ''
    li.classList.remove('glisse')
    const x = MOL.lignes[Number(li.dataset.i)]
    if (x0 !== null && x && x.lire && !maintenu) {
      if (dx > 90 && capacites.modules.lecteur && !x.lire.ici) molLire(x, 'pc')
      else if (dx < -90 && capacites.modules.streaming) molLire(x, 'telephone')
    }
    x0 = null
  })
}

// ── Sharo (§ 19.11) ───────────────────────────────────────────────────
// Le téléphone voit, demande et règle ; le PC fait. Un fichier d'ami va sur le PC, jamais ici ;
// rien n'est dit « fait » avant la réponse du PC.
let sharoOnglet = 'amis'
async function vueSharo() {
  const vue = $('#vue')
  const m = capacites.modules
  const onglets = [m.sharoLire && 'amis', m.hubs && 'hubs', m.partages && 'partages', m.sharoLire && 'pc'].filter(Boolean)
  if (!onglets.includes(sharoOnglet)) sharoOnglet = onglets[0]
  const segments = el('div', { class: 'segments', role: 'tablist' }, onglets.map((o) => el('button', { role: 'tab', 'aria-selected': String(sharoOnglet === o), onclick: () => { sharoOnglet = o; vueSharo() }, texte: T('sharo.onglet.' + o) })))
  const corps = el('div', {}, squelette(5))
  vue.replaceChildren(el('h1', { class: 'titre-page', texte: 'Sharo' }), segments, corps)
  try {
    const e = await api('/api/v1/sharo')
    if (!e.actif) return corps.replaceChildren(el('p', { class: 'note', texte: T('sharo.inactif') }))
    if (sharoOnglet === 'amis') rendreAmisSharo(corps, e)
    else if (sharoOnglet === 'hubs') await rendreHubsSharo(corps)
    else if (sharoOnglet === 'partages') rendrePartagesSharo(corps, e)
    else rendreTransfertsSharo(corps, e)
  } catch (x) {
    corps.replaceChildren()
    erreurVue(x, corps)
  }
}

function rendreAmisSharo(c, e) {
  remplir(c, 
    e.dossier ? null : el('p', { class: 'note', texte: T('sharo.sansDossier') }),
    e.amis.length
      ? el('ul', { class: 'liste' }, e.amis.map((a) => el('li', {}, el('button', { class: 'ligne', onclick: () => ouvrirPage((p) => rendreCatalogueAmi(p, a)) },
        el('span', { class: 'presence', 'data-en-ligne': String(!!a.enLigne), 'aria-hidden': 'true' }),
        el('span', {}, el('b', { texte: a.pseudo }), el('small', { texte: T(a.enLigne ? 'sharo.enLigne' : 'sharo.horsLigne') }))))))
      : el('p', { class: 'discret', texte: T('sharo.aucunAmi') }))
}

/** Le catalogue d'un ami : ses fiches seulement, par rubrique, cherchables ; « Sur mon PC » pour chacune. */
async function rendreCatalogueAmi(c, a) {
  let rubrique = null
  let q = ''
  let page = 0
  const champ = el('input', { class: 'champ champ--recherche', type: 'search', placeholder: T('sharo.chercher'), 'aria-label': T('sharo.chercher') })
  const segs = el('div', { class: 'segments segments--defile', role: 'tablist' })
  // Un ami hors ligne : le PC tente de le joindre avant de rendre sa bibliothèque gardée (quelques secondes).
  const liste = squelette(5)
  const plus = el('button', { class: 'bouton bouton--doux', hidden: true, texte: T('sharo.plus') })
  remplir(c, el('h1', { class: 'titre-page', texte: a.pseudo }), a.enLigne ? null : el('p', { class: 'discret', texte: T('sharo.catalogueGarde') }), champ, segs, liste, plus)
  async function charger(ajout) {
    const p = await api('/api/v1/sharo/catalogue?ami=' + encodeURIComponent(a.id) + '&page=' + page + (rubrique ? '&rubrique=' + rubrique : '') + (q ? '&q=' + encodeURIComponent(q) : ''))
    const rubriques = ['audio', 'video', 'photo', 'jeu', 'fichier'].filter((r) => p.nombres[r])
    if (!rubrique && rubriques.length) {
      rubrique = rubriques[0]
      return charger(false)
    }
    segs.replaceChildren(...rubriques.map((r) => el('button', { role: 'tab', 'aria-selected': String(r === rubrique), onclick: () => { rubrique = r; page = 0; charger(false) }, texte: T('sharo.rubrique.' + r) + ' · ' + p.nombres[r] })))
    liste.removeAttribute('aria-busy')
    liste.removeAttribute('aria-label')
    const lignes = p.elements.map((x) => ligneAmi(a, x))
    if (ajout) liste.append(...lignes)
    else liste.replaceChildren(...(lignes.length ? lignes : [el('li', { class: 'discret', texte: T('sharo.rien') })]))
    plus.hidden = (page + 1) * 50 >= p.total
  }
  plus.addEventListener('click', () => { page++; charger(true).catch((x) => etat(x.message, false)) })
  let minuterie
  champ.addEventListener('input', () => {
    clearTimeout(minuterie)
    minuterie = setTimeout(() => { q = champ.value.trim(); page = 0; charger(false).catch((x) => etat(x.message, false)) }, 300)
  })
  await charger(false)
}

function ligneAmi(a, x) {
  const bouton = el('button', { class: 'bouton bouton--doux', texte: T('sharo.surMonPc') })
  bouton.addEventListener('click', async () => {
    if (!confirm(T('destination.pc', { titre: x.titre || '—' }))) return
    bouton.disabled = true
    bouton.textContent = T('sharo.envoi')
    try {
      await api('/api/v1/sharo/telecharger', { methode: 'POST', corps: { ami: a.id, id: x.id } })
      bouton.textContent = T('sharo.demande')
    } catch (e) {
      bouton.disabled = false
      bouton.textContent = T('sharo.surMonPc')
      etat(e.message, false)
    }
  })
  return el('li', { class: 'ligne-sharo' },
    el('span', { class: 'ligne-sharo__texte' }, el('b', { texte: x.titre || '—' }), el('small', { texte: [x.artiste, x.album, x.annee, octets(x.octets || 0)].filter(Boolean).join(' · ') })),
    bouton)
}

// ── Les hubs (§ 19.11) ────────────────────────────────────────────────
// Ce qui est partagé dans le hub seulement, jamais la bibliothèque entière des membres ; un
// fichier va sur le PC, avec l'autorisation du hub. Les gestes d'administration sont revérifiés
// par le PC au moment de les faire.
const ROLES_HUB = ['admin', 'moderateur', 'contributeur', 'membre', 'lecture']
const jourCourt = (le) => (le ? new Date(le * 1000).toLocaleDateString(document.documentElement.lang || undefined, { day: 'numeric', month: 'short' }) : '')

async function rendreHubsSharo(c) {
  const r = await api('/api/v1/sharo/hubs')
  if (!r.actif) return remplir(c, el('p', { class: 'note', texte: T('sharo.inactif') }))
  const champ = r.hubs.length > 6 ? el('input', { class: 'champ champ--recherche', type: 'search', placeholder: T('sharo.hub.chercher'), 'aria-label': T('sharo.hub.chercher') }) : null
  const liste = el('ul', { class: 'liste' })
  const dessiner = () => {
    const q = sansAccents(champ?.value.trim() || '')
    const vus = r.hubs.filter((h) => !q || sansAccents([h.nom, h.sousTitre, h.description].join(' ')).includes(q))
    liste.replaceChildren(...(vus.length ? vus.map(ligneHubListe) : [el('li', { class: 'discret', texte: T('sharo.rien') })]))
  }
  champ?.addEventListener('input', dessiner)
  dessiner()
  remplir(c, r.hubs.length ? [champ, liste] : el('p', { class: 'discret', texte: T('sharo.hub.aucun') }))
}

const sansAccents = (t) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
function ligneHubListe(h) {
  return el('li', {}, el('button', { class: 'ligne', onclick: () => ouvrirPage((p) => rendreHub(p, h.id)) },
      el('span', { class: 'presence', 'data-en-ligne': String(h.enLigne > 0), 'aria-hidden': 'true' }),
      el('span', {}, el('b', { texte: h.nom }),
        el('small', { texte: [h.sousTitre || h.description, T('sharo.hub.role.' + h.role), T('sharo.hub.membres', { n: h.membres }), h.enLigne ? T('sharo.hub.enLigne', { n: h.enLigne }) : null].filter(Boolean).join(' · ') })),
      h.nonLus ? el('span', { class: 'pastille', texte: String(h.nonLus), 'aria-label': T('sharo.hub.nonLus', { n: h.nonLus }) }) : null))
}

let hubOnglet = 'une'
async function rendreHub(c, id) {
  remplir(c, squelette(5))
  const h = await api('/api/v1/sharo/hub?id=' + encodeURIComponent(id))
  const onglets = ['une', 'bibliotheque', 'activite', 'membres', 'apropos']
  const corps = el('div', {})
  const segments = el('div', { class: 'segments segments--defile', role: 'tablist' })
  const montrer = () => {
    segments.replaceChildren(...onglets.map((o) => el('button', { role: 'tab', 'aria-selected': String(hubOnglet === o), onclick: () => { hubOnglet = o; montrer() }, texte: T('sharo.hub.onglet.' + o) })))
    corps.replaceChildren(squelette(4))
    const f = { une: rendreUneHub, bibliotheque: rendreBibliothequeHub, activite: rendreActiviteHub, membres: rendreMembresHub, apropos: rendreAProposHub }[hubOnglet]
    Promise.resolve().then(() => f(corps, h, () => rendreHub(c, id))).catch((x) => { corps.replaceChildren(); erreurVue(x, corps) })
  }
  remplir(c, 
    el('div', { class: 'hub-banniere', 'data-image': String(!!h.banniere), 'aria-hidden': 'true' }, h.banniere ? el('img', { src: h.banniere, alt: '' }) : null),
    el('h1', { class: 'titre-page', texte: h.nom }),
    el('p', { class: 'discret', texte: [h.profil.sousTitre || h.description, T('sharo.hub.role.' + h.role)].filter(Boolean).join(' · ') }),
    segments, corps)
  montrer()
}

async function rendreBibliothequeHub(c, h) {
  let rubrique = null
  let q = ''
  let page = 0
  const champ = el('input', { class: 'champ champ--recherche', type: 'search', placeholder: T('sharo.chercher'), 'aria-label': T('sharo.chercher') })
  const segs = el('div', { class: 'segments segments--defile', role: 'tablist' })
  const liste = squelette(5)
  const plus = el('button', { class: 'bouton bouton--doux', hidden: true, texte: T('sharo.plus') })
  const contribue = capacites.modules.partages && h.role !== 'lecture'
  remplir(c, 
    h.telecharge ? null : el('p', { class: 'note', texte: T('sharo.hub.interdit') }),
    champ, segs, liste, plus,
    contribue ? el('p', { class: 'discret', texte: T('sharo.hub.ajouterAide') }) : null)
  async function charger(ajout) {
    const p = await api('/api/v1/sharo/hub/bibliotheque?id=' + encodeURIComponent(h.id) + '&page=' + page + (rubrique ? '&rubrique=' + rubrique : '') + (q ? '&q=' + encodeURIComponent(q) : ''))
    const rubriques = ['audio', 'video', 'photo', 'jeu', 'fichier'].filter((r) => p.nombres[r])
    if (!rubrique && rubriques.length) {
      rubrique = rubriques[0]
      return charger(false)
    }
    segs.replaceChildren(...rubriques.map((r) => el('button', { role: 'tab', 'aria-selected': String(r === rubrique), onclick: () => { rubrique = r; page = 0; charger(false) }, texte: T('sharo.rubrique.' + r) + ' · ' + p.nombres[r] })))
    liste.removeAttribute('aria-busy')
    liste.removeAttribute('aria-label')
    const lignes = p.elements.map((x) => ligneHub(h, x))
    if (ajout) liste.append(...lignes)
    else liste.replaceChildren(...(lignes.length ? lignes : [el('li', { class: 'discret', texte: q ? T('sharo.rien') : T('sharo.hub.vide') })]))
    plus.hidden = (page + 1) * 50 >= p.total
  }
  plus.addEventListener('click', () => { page++; charger(true).catch((x) => etat(x.message, false)) })
  let minuterie
  champ.addEventListener('input', () => {
    clearTimeout(minuterie)
    minuterie = setTimeout(() => { q = champ.value.trim(); page = 0; charger(false).catch((x) => etat(x.message, false)) }, 300)
  })
  await charger(false)
}

function ligneHub(h, x) {
  const qui = x.deMoi ? T('sharo.hub.deMoi') : T('sharo.hub.par', { pseudo: x.pseudo || '?' })
  let bouton = null
  if (!x.deMoi && h.telecharge) {
    bouton = el('button', { class: 'bouton bouton--doux', texte: T('sharo.surMonPc') })
    bouton.addEventListener('click', async () => {
      if (!confirm(T('destination.pc', { titre: x.titre || '—' }))) return
      bouton.disabled = true
      bouton.textContent = T('sharo.envoi')
      try {
        await api('/api/v1/sharo/hub/telecharger', { methode: 'POST', corps: { groupe: h.id, id: x.id, membre: x.membre } })
        bouton.textContent = T('sharo.demande')
      } catch (e) {
        bouton.disabled = false
        bouton.textContent = T('sharo.surMonPc')
        etat(e.message, false)
      }
    })
  }
  return el('li', { class: 'ligne-sharo' },
    el('span', { class: 'ligne-sharo__texte' }, el('b', { texte: x.titre || '—' }), el('small', { texte: [x.artiste, x.album, x.annee, octets(x.octets || 0), qui].filter(Boolean).join(' · ') })),
    bouton)
}

// ── Les séances d'une série d'événements (comme `lib/recurrence.ts` du PC) ──
// Déroulées dans le fuseau de l'organisateur : une séance mensuelle à 19 h reste à 19 h de part et
// d'autre d'un changement d'heure. Un 31 n'existe pas tous les mois : ces mois-là, pas de séance.
/** Le décalage d'un fuseau à un instant, en secondes (fuseau inconnu : celui du téléphone). */
function decalage(fuseau, t) {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: fuseau || undefined, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(t * 1000)).map((x) => [x.type, x.value]))
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) / 1000 - t
  } catch (e) { return -new Date(t * 1000).getTimezoneOffset() * 60 }
}
/** L'heure murale `m` (dans ce fuseau) → l'instant. */
function depuisMurale(m, fuseau) {
  const brut = Date.UTC(m.a, m.mo, m.j, m.h, m.mi, m.s) / 1000
  let t = brut - decalage(fuseau, brut)
  t = brut - decalage(fuseau, t)
  return t
}
/** La prochaine séance d'un événement (encore en cours depuis moins de 6 h) ; `null` si la série est finie. */
function prochaineSeance(e, maintenant) {
  if (!e.recurrence) return e.debut
  const r = e.recurrence
  const pas = Math.max(1, r.intervalle || 1)
  const max = Math.min(r.nombre || 500, 500)
  const d = new Date((e.debut + decalage(e.fuseau, e.debut)) * 1000)
  const base = { a: d.getUTCFullYear(), mo: d.getUTCMonth(), j: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() }
  const annulees = new Set(e.annulees || [])
  for (let k = 0; k < max; k++) {
    const m = { ...base }
    if (r.freq === 'quotidien') m.j += k * pas
    else if (r.freq === 'hebdo') m.j += 7 * k * pas
    else if (r.freq === 'mensuel') m.mo += k * pas
    else if (r.freq === 'annuel') m.a += k * pas
    else return e.debut
    // Le jour n'existe pas ce mois-là (un 31, un 29 février) : pas de séance.
    const verif = new Date(Date.UTC(m.a, m.mo, m.j))
    if ((r.freq === 'mensuel' || r.freq === 'annuel') && verif.getUTCDate() !== base.j) continue
    const t = depuisMurale(m, e.fuseau)
    if (r.jusqua && t > r.jusqua) return null
    if (annulees.has(t)) continue
    if (t + 6 * 3600 >= maintenant) return t
  }
  return null
}

/** « À la une » : annonces épinglées, événements à venir, collections — ce que le hub met en avant. */
async function rendreUneHub(c, h) {
  const u = await api('/api/v1/sharo/hub/une?id=' + encodeURIComponent(h.id))
  const maintenant = Date.now() / 1000
  u.evenements = u.evenements.map((e) => ({ ...e, quand: prochaineSeance(e, maintenant) })).filter((e) => e.quand !== null).sort((a, b) => a.quand - b.quand).slice(0, 6)
  const date = (s) => new Date(s * 1000).toLocaleString(document.documentElement.lang || undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  const parties = []
  if (u.annonces.length) parties.push(el('h2', { class: 'titre-section', texte: T('sharo.hub.une.annonces') }), el('ul', { class: 'liste-cartes' }, u.annonces.map((a) => el('li', { class: 'carte' },
    el('p', { texte: a.texte }), el('small', { class: 'discret', texte: a.pseudo + ' · ' + jourCourt(a.le) })))))
  if (u.evenements.length) parties.push(el('h2', { class: 'titre-section', texte: T('sharo.hub.une.aVenir') }), el('ul', { class: 'liste-cartes' }, u.evenements.map((e) => el('li', { class: 'carte' },
    el('b', { texte: e.titre || '—' }), el('small', { class: 'discret', texte: ' · ' + [date(e.quand), e.recurrence ? T('sharo.hub.une.repete') : null, e.lieu].filter(Boolean).join(' · ') }),
    e.maReponse ? el('p', { class: 'discret', texte: T('sharo.hub.une.reponse.' + e.maReponse) }) : null))))
  if (u.collections.length) parties.push(el('h2', { class: 'titre-section', texte: T('sharo.hub.une.collections') }), el('ul', { class: 'liste-cartes' }, u.collections.map((x) => el('li', { class: 'carte' },
    el('b', { texte: x.titre || '—' }), el('small', { class: 'discret', texte: ' · ' + T('sharo.hub.une.contenu', { n: x.n, dispo: x.disponibles, auteur: x.auteur || '?' }) }),
    x.description ? el('p', { class: 'discret', texte: x.description }) : null))))
  remplir(c, parties.length ? parties : el('p', { class: 'discret', texte: T('sharo.hub.une.vide') }))
}

function rendreActiviteHub(c, h) {
  remplir(c, h.activite.length
    ? el('ul', { class: 'liste-cartes' }, h.activite.map((a) => el('li', { class: 'carte' },
      el('b', { texte: a.pseudo }), ' ', T('sharo.hub.act.' + a.genre),
      el('small', { class: 'discret', texte: ' · ' + jourCourt(a.le) }))))
    : el('p', { class: 'discret', texte: T('sharo.hub.aucuneActivite') }))
}

function rendreMembresHub(c, h, relire) {
  const geste = async (corps, bouton, confirmation) => {
    if (confirmation && !confirm(confirmation)) return
    if (bouton) bouton.disabled = true
    try {
      await api('/api/v1/sharo/hub/membre', { methode: 'POST', corps: { groupe: h.id, ...corps } })
      etat(T('sharo.fait'), true)
      relire()
    } catch (e) {
      if (bouton) bouton.disabled = false
      etat(e.message, false)
    }
  }
  const ligne = (m) => {
    const gerable = h.gerer && !m.moi && m.id !== h.createur
    let role = el('small', { texte: T('sharo.hub.role.' + m.role) })
    let retirer = null
    if (gerable) {
      role = el('select', { class: 'champ champ--petit', 'aria-label': T('sharo.hub.changerRole', { pseudo: m.pseudo }) },
        ROLES_HUB.map((r) => el('option', { value: r, selected: r === (m.role === 'proprietaire' ? 'admin' : m.role), texte: T('sharo.hub.role.' + r) })))
      role.addEventListener('change', () => geste({ action: 'role', membre: m.id, role: role.value }, role))
      retirer = el('button', { class: 'bouton', texte: T('sharo.hub.retirer') })
      retirer.addEventListener('click', () => geste({ action: 'retirer', membre: m.id }, retirer, T('sharo.hub.retirerConfirmer', { pseudo: m.pseudo })))
    }
    return el('li', { class: 'ligne-sharo' },
      el('span', { class: 'presence', 'data-en-ligne': String(!!m.enLigne), 'aria-hidden': 'true' }),
      el('span', { class: 'ligne-sharo__texte' }, el('b', { texte: m.moi ? T('sharo.hub.moi', { pseudo: m.pseudo }) : m.pseudo }), gerable ? null : role),
      gerable ? role : null, retirer)
  }
  const blocs = [el('ul', { class: 'liste' }, h.membres.map(ligne))]
  if (h.gerer) {
    if ((h.invites || []).length) blocs.push(el('h2', { class: 'titre-section', texte: T('sharo.hub.invites') }), el('ul', { class: 'liste' }, h.invites.map((i) => el('li', { class: 'discret', texte: i.pseudo }))))
    if ((h.invitables || []).length) {
      blocs.push(el('h2', { class: 'titre-section', texte: T('sharo.hub.inviterTitre') }),
        el('ul', { class: 'liste' }, h.invitables.map((a) => {
          const b = el('button', { class: 'bouton bouton--doux', texte: T('sharo.hub.inviter') })
          b.addEventListener('click', () => geste({ action: 'inviter', membre: a.id }, b))
          return el('li', { class: 'ligne-sharo' }, el('span', { class: 'ligne-sharo__texte' }, el('b', { texte: a.pseudo })), b)
        })))
    }
    blocs.push(el('p', { class: 'discret', texte: T('sharo.hub.gererAide') }))
  }
  remplir(c, ...blocs)
}

function rendreAProposHub(c, h) {
  const p = h.profil
  const bloc = (k, texte) => (texte ? [el('h2', { class: 'titre-section', texte: T('sharo.hub.' + k) }), el('p', { class: 'texte-long', texte })] : [])
  const liens = [p.site ? { titre: T('sharo.hub.site'), url: p.site } : null, ...(p.liens || [])].filter(Boolean)
  const tout = [
    ...(h.description ? [el('p', { class: 'texte-long', texte: h.description })] : []),
    ...bloc('annonce', p.annonce), ...bloc('objectifs', p.objectifs), ...bloc('bienvenue', p.bienvenue), ...bloc('charte', p.charte),
    ...((p.mots || []).length ? [el('h2', { class: 'titre-section', texte: T('sharo.hub.mots') }), el('p', { class: 'discret', texte: p.mots.join(' · ') })] : []),
    ...(liens.length ? [el('h2', { class: 'titre-section', texte: T('sharo.hub.liens') }), el('ul', { class: 'credits' }, liens.map((l) => el('li', {}, el('a', { href: l.url, target: '_blank', rel: 'noopener noreferrer', texte: l.titre || l.url }))))] : []),
  ]
  remplir(c, ...(tout.length ? tout : [el('p', { class: 'discret', texte: T('sharo.hub.rienAPropos') })]))
}

/** Les transferts du PC, relus toutes les 3 s tant que la page est là ; pause, reprise, annulation. */
function rendreTransfertsSharo(c, e) {
  const agir = async (id, action) => {
    try {
      await api('/api/v1/sharo/transfert', { methode: 'POST', corps: { id, action } })
      maj()
    } catch (x) {
      etat(x.message, false)
    }
  }
  const actions = (t) => [
    t.etat === 'encours' ? el('button', { class: 'bouton bouton--doux', onclick: () => agir(t.id, 'pause'), texte: T('sharo.pause') }) : null,
    t.etat === 'pause' ? el('button', { class: 'bouton bouton--doux', onclick: () => agir(t.id, 'reprise'), texte: T('sharo.reprendre') }) : null,
    ['encours', 'pause', 'attente', 'file', 'differe'].includes(t.etat) ? el('button', { class: 'bouton', onclick: () => agir(t.id, 'annuler'), texte: T('sharo.annuler') }) : null
  ].filter(Boolean)
  const dessiner = (l) => remplir(c, 
    el('p', { class: 'discret', texte: T('sharo.surLePc') }),
    l.length
      ? el('ul', { class: 'liste' }, l.map((t) => el('li', { class: 'transfert' },
        el('b', { texte: t.titre || '—' }),
        el('small', { class: 'discret', texte: [T('sharo.de', { ami: t.ami || '—' }), T('sharo.etat.' + t.etat), t.octets ? octets(t.recus || 0) + ' / ' + octets(t.octets) : null].filter(Boolean).join(' · ') }),
        ['encours', 'pause'].includes(t.etat) ? el('div', { class: 'barre', role: 'progressbar', 'aria-valuenow': String(Math.round((100 * (t.recus || 0)) / Math.max(1, t.octets || 1))), 'aria-valuemin': '0', 'aria-valuemax': '100' }, el('i', { style: 'width:' + Math.round((100 * (t.recus || 0)) / Math.max(1, t.octets || 1)) + '%' })) : null,
        t.erreur ? el('small', { class: 'discret', texte: t.erreur }) : null,
        el('div', { class: 'rangee' }, ...actions(t)))))
      : el('p', { class: 'discret', texte: T('sharo.aucunTransfert') }))
  const maj = async () => {
    if (!c.isConnected) return
    try { dessiner((await api('/api/v1/sharo')).transferts || []) } catch (x) { /* la prochaine fois */ }
  }
  dessiner(e.transferts || [])
  const i = setInterval(() => { if (!c.isConnected) return clearInterval(i); if (!document.hidden) maj() }, 3000)
}

/** Mes partages (§ 18.3) : chaque règle, sa pause et son retrait (l'impact dit d'abord). */
function rendrePartagesSharo(c, e) {
  const lignes = (e.regles || []).map((r) => {
    const pause = el('button', { class: 'bouton bouton--doux', texte: T(r.pause ? 'sharo.reprendre' : 'sharo.pause') })
    pause.addEventListener('click', () => regleSharo({ action: r.pause ? 'reprendre' : 'pause', id: r.id }, pause))
    const retirer = el('button', { class: 'bouton', texte: T('sharo.retirer') })
    retirer.addEventListener('click', async () => {
      const i = await api('/api/v1/sharo/impact?id=' + encodeURIComponent(r.id)).catch(() => [])
      const perte = i.length ? i.map((x) => T('sharo.perd', { nom: x.nom, n: x.retires })).join('\n') : T('sharo.personnePerd')
      if (!confirm(T('sharo.retirerConfirmer', { nom: r.nom }) + '\n' + perte)) return
      regleSharo({ action: 'retirer', id: r.id }, retirer)
    })
    return el('li', { class: 'carte' },
      el('b', { texte: r.nom }),
      el('p', { class: 'discret', texte: [T('sharo.pour', { qui: r.pour.join(', ') }), T('sharo.compte', { n: r.n || 0, taille: octets(r.octets || 0) }), r.futurs ? T('sharo.avecFuturs') : null, r.pause ? T('sharo.enPause') : null].filter(Boolean).join(' · ') }),
      el('div', { class: 'rangee' }, pause, retirer))
  })
  remplir(c, 
    lignes.length ? el('ul', { class: 'liste-cartes' }, lignes) : el('p', { class: 'discret', texte: T('sharo.aucunPartage') }),
    el('p', { class: 'discret', texte: T('sharo.ajouterAide') }))
}

async function regleSharo(corps, bouton) {
  bouton.disabled = true
  const avant = bouton.textContent
  bouton.textContent = T('sharo.envoi')
  try {
    await api('/api/v1/sharo/regle', { methode: 'POST', corps })
    etat(T('sharo.fait'), true)
    if (vueCourante === 'sharo' && !pile.length) vueSharo()
    return true
  } catch (x) {
    bouton.disabled = false
    bouton.textContent = avant
    etat(x.message, false)
    return false
  }
}

/** « Partager… » un artiste ou un album : pour qui, les ajouts futurs (décochés), ce que ça partage. */
const boutonPartager = (portee) => (capacites.modules.partages
  ? el('p', {}, el('button', { class: 'bouton', onclick: () => ouvrirPage((p) => rendrePartagerSharo(p, portee)), texte: T('sharo.partager') }))
  : null)

async function rendrePartagerSharo(c, portee) {
  const [e, a] = await Promise.all([api('/api/v1/sharo'), api('/api/v1/sharo/apercu?' + new URLSearchParams(portee))])
  if (!e.actif) return remplir(c, el('p', { class: 'note', texte: T('sharo.inactif') }))
  const choisis = new Set()
  const nom = portee.genre === 'album' ? portee.artiste + ' — ' + portee.album : portee.artiste
  const bouton = el('button', { class: 'bouton bouton--plein', disabled: true, texte: T('sharo.choisir') })
  const nomDe = (cle) => ((e.publics || []).find((x) => x.cle === cle) || {}).nom || '?'
  const caseDe = (p) => {
    const cb = el('input', { type: 'checkbox' })
    cb.addEventListener('change', () => {
      if (cb.checked) choisis.add(p.cle)
      else choisis.delete(p.cle)
      bouton.disabled = !choisis.size || !a.n
      bouton.textContent = choisis.size ? T('sharo.partagerAvec', { qui: [...choisis].map(nomDe).join(', ') }) : T('sharo.choisir')
    })
    return el('label', { class: 'case' }, cb, el('span', { texte: p.nom }))
  }
  // Tous mes amis et chaque ami d'abord ; les hubs ensuite, sous leur titre.
  const publics = e.publics || []
  const hubs = publics.filter((p) => p.cle.startsWith('groupe:'))
  const cases = [...publics.filter((p) => !p.cle.startsWith('groupe:')).map(caseDe), hubs.length ? el('h3', { class: 'sous-titre', texte: T('sharo.hubs') }) : null, ...hubs.map(caseDe)]
  const futurs = el('input', { type: 'checkbox' })
  const aide = el('small', { class: 'discret', texte: T('sharo.futursNon') })
  futurs.addEventListener('change', () => { aide.textContent = T(futurs.checked ? 'sharo.futursOui' : 'sharo.futursNon') })
  bouton.addEventListener('click', async () => {
    if (await regleSharo({ action: 'creer', portee, destinataires: [...choisis], futurs: futurs.checked }, bouton)) history.back()
  })
  remplir(c, 
    el('h1', { class: 'titre-page', texte: T('sharo.partagerTitre') }),
    el('p', {}, el('b', { texte: nom })),
    el('p', { class: 'discret', texte: a.n ? T('sharo.compte', { n: a.n, taille: octets(a.octets || 0) }) : T('sharo.apercuVide') }),
    el('h2', { class: 'titre-section', texte: T('sharo.pourQui') }),
    el('div', { class: 'cases' }, cases),
    el('label', { class: 'case' }, futurs, el('span', {}, el('b', { texte: T('sharo.futurs') }), el('br'), aide)),
    el('p', { class: 'discret', texte: T('sharo.parLePc') }),
    bouton)
}

// ── Navigation ────────────────────────────────────────────────────────
const VUES = { ecouter: vueEcouter, bibliotheque: vueBibliotheque, rechercher: vueRechercher, sharo: vueSharo, reglages: vueReglages }
const defilement = {}
function afficher(v) {
  defilement[vueCourante] = window.scrollY
  vueCourante = v
  fermerPages()
  for (const b of $('#nav').children) b.setAttribute('aria-current', b.dataset.vue === v ? 'page' : 'false')
  window.scrollTo(0, 0)
  Promise.resolve(VUES[v]())
    .then(() => { if (vueCourante === v && defilement[v]) window.scrollTo(0, defilement[v]) })
    .catch((e) => erreurVue(e, $('#vue')))
  $('#vue').focus({ preventScroll: true })
}

if (window.isSecureContext && 'serviceWorker' in navigator) navigator.serviceWorker.register(window.EntubePorte ? 'sw.js' : '/sw.js').catch(() => null)

let finAttentePorte = null
function attentePorte() {
  const P = window.EntubePorte
  if (!P || P.relie() || finAttentePorte) return
  const ligne = el('p', { role: 'status', texte: T('porte.etape.' + (P.etape() || 'relais')) })
  $('#vue').replaceChildren(el('div', { class: 'note' }, ligne))
  finAttentePorte = P.surEtape((e) => { if (['relais', 'reveil', 'liaison'].includes(e)) ligne.textContent = T('porte.etape.' + e) })
}
async function demarrer() {
  attentePorte()
  try {
    capacites = await api('/api/v1/capacites')
    capacitesSignature = JSON.stringify(capacites.modules)
    preparerTransfert()
    appliquerApparence()
    if (finAttentePorte) { finAttentePorte(); finAttentePorte = null }
    // L'association aussi dans le cookie (le stockage de la page peut se perdre, Firefox sur iPhone).
    api('/api/v1/garder', { methode: 'POST', corps: {} }).catch(() => null)
    reprendreHorsLigne()
  } catch (e) {
    if (e instanceof NonAutorise) return oublierLocalement(T('appairage.retire'))
    if ((await listeHorsLigne()).length) {
      // L'écoute continue avec ce qui est sur le téléphone ; on retente le PC sans rien interrompre.
      if (!surTelephone()) modeHorsConnexion()
      return setTimeout(demarrer, 15000)
    }
    // Le Veilleur du PC ouvre EnTube (§ 19.3) : on le dit, et l'on réessaie comme d'habitude.
    const reveil = window.EntubePorte && window.EntubePorte.reveil() === 'lance'
    if (finAttentePorte) { finAttentePorte(); finAttentePorte = null }
    const raison = e && e.message && e.message !== T('injoignable') ? el('p', { class: 'discret', texte: e.message }) : null
    $('#vue').replaceChildren(el('div', { class: 'note' }, el('p', { texte: T(reveil ? 'porte.reveil' : 'injoignable') }), raison, el('button', { class: 'bouton bouton--doux', onclick: () => demarrer(), texte: T('reessayer') })))
    return setTimeout(demarrer, 5000)
  }
  construireNav()
  construireLecteur()
  appliquerNavigation()
  if (capacites.modules.lecteur) {
    api('/api/v1/lecteur').then((r) => { lecteur = r.lecteur; recuA = performance.now(); majLecteur() }).catch(() => null)
    ouvrirFlux()
  } else etat(T('connecte'), true)
  afficher(capacites.modules.bibliotheque ? 'bibliotheque' : 'ecouter')
}

/** Les onglets : seulement ce que l'appareil a le droit de faire (pas de bouton qui ne mènerait nulle part). */
function construireNav() {
  const nav = $('#nav')
  nav.replaceChildren()
  const vues = ['ecouter', capacites.modules.bibliotheque && 'bibliotheque', capacites.modules.bibliotheque && 'rechercher', capacites.modules.sharo && 'sharo', 'reglages'].filter(Boolean)
  for (const v of vues) nav.append(el('button', { 'data-vue': v, 'aria-current': v === vueCourante ? 'page' : 'false', onclick: () => afficher(v) }, icone(v), el('span', { texte: T('nav.' + v) })))
  nav.hidden = false
  if (!$('#sortie')) $('#etat').before(el('button', { id: 'sortie', class: 'sortie', hidden: true, onclick: ouvrirSorties }))
  if (!$('#retourMolette')) $('#sortie').before(el('button', { id: 'retourMolette', class: 'tete__retour-molette', hidden: true, onclick: molRetour }, '‹ ', T('molette.retour')))
  if (!$('#navMolette')) $('#sortie').before(el('button', { id: 'navMolette', class: 'tete__molette', 'aria-label': T('molette.passer'), 'aria-pressed': 'false', onclick: () => choisirNavigation('molette') }, icone('molette')))
  majBoutonSortie()
  return vues
}

/**
 * Les droits ont changé sur le PC (cases cochées ou décochées) : la page les relit et se refait — onglets,
 * boutons, vue en cours — sans nouvelle association. Prévenue par le flux d'état ; relu aussi au retour au
 * premier plan.
 */
let capacitesSignature = ''
async function rafraichirCapacites() {
  if (!jeton || !capacites) return
  const c = await api('/api/v1/capacites').catch((e) => { if (e instanceof NonAutorise) oublierLocalement(T('appairage.retire')); return null })
  if (!c) return
  const sig = JSON.stringify(c.modules)
  if (sig === capacitesSignature) return
  capacitesSignature = sig
  capacites = c
  const vues = construireNav()
  if (!capacites.modules.streaming && surTelephone()) quitterIci(false)
  afficher(vues.includes(vueCourante) ? vueCourante : 'ecouter')
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) rafraichirCapacites() })

/**
 * iPhone, dans le navigateur (pas l'application installée) : l'application qu'on ajoutera à l'écran d'accueil aura
 * sa propre mémoire, mais l'iPhone y recopie l'adresse du moment. On y met un code de transfert (usage unique,
 * 24 h, jamais le jeton) et, par la page publiée, le PC : l'application installée s'associe seule à sa première
 * ouverture (demande du 29 nov. : « que l'app et l'app mobile se synchronisent une fois associé »).
 */
async function preparerTransfert() {
  if (!surIos() || installee() || !jeton) return
  const r = await api('/api/v1/transfert', { methode: 'POST', corps: {} }).catch(() => null)
  if (!r || !r.code) return
  const pc = window.EntubePorte && window.EntubePorte.pc()
  const ancre = '#t=' + r.code + (pc && pc.noeud ? '&p=' + pc.noeud + (pc.relais ? '&r=' + encodeURIComponent(pc.relais) : '') : '')
  history.replaceState(history.state, '', location.pathname + location.search + ancre)
}
/** L'application installée s'ouvre avec un code de transfert : elle reprend l'association, puis l'efface. */
async function reprendreTransfert() {
  const code = (location.hash.match(/[#&]t=([0-9a-f]{32})/) || [])[1]
  if (!code) return false
  history.replaceState(null, '', location.pathname + location.search)
  if (jeton) return false
  const r = await api('/api/v1/transfert/utiliser', { methode: 'POST', corps: { code } }).catch(() => null)
  if (!r || !r.jeton) return false
  jeton = r.jeton
  try { localStorage.setItem(CLE, jeton) } catch (e) { /* gardé pour cette visite */ }
  return true
}

/**
 * L'apparence du PC (langue, clair ou sombre, couleur d'accent), appliquée ici ; `refaire` : les textes sont
 * relus et la vue redessinée (un réglage changé sur le PC pendant que la page est ouverte).
 */
let apparenceSignature = ''
async function appliquerApparence(refaire) {
  const a = await api('/api/v1/apparence').catch(() => null)
  if (!a) return
  const racine = document.documentElement
  if (a.mode === 'clair' || a.mode === 'sombre') racine.dataset.theme = a.mode
  else delete racine.dataset.theme
  const sombre = a.mode === 'sombre' || (a.mode !== 'clair' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  const accent = sombre ? a.accentSombre : a.accent
  if (/^#[0-9a-f]{6}$/i.test(accent || '')) {
    racine.style.setProperty('--accent', accent)
    racine.style.setProperty('--accent-lisible', accent)
  } else {
    racine.style.removeProperty('--accent')
    racine.style.removeProperty('--accent-lisible')
  }
  const sig = JSON.stringify(a)
  if (!refaire || sig === apparenceSignature) { apparenceSignature = sig; return }
  apparenceSignature = sig
  // La langue a pu changer : les textes du PC, et tout ce qui est affiché.
  const r = await api('/api/v1/textes').catch(() => null)
  if (r && r.textes) { textes = r.textes; document.documentElement.lang = r.langue || document.documentElement.lang }
  construireNav()
  afficher(vueCourante)
}
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (capacites) appliquerApparence() })
document.addEventListener('visibilitychange', () => { if (!document.hidden && capacites) appliquerApparence(true) })

async function initialiser() {
  try {
    const r = await fetch('/api/v1/textes', { cache: 'no-store' }).then((x) => x.json())
    textes = r.textes || {}
    document.documentElement.lang = r.langue || 'fr'
  } catch (e) { textes = {} }
  // Un code d'association dans l'adresse. L'iPhone garde l'adresse telle qu'elle était quand on a ajouté
  // l'application à l'écran d'accueil, code compris : à chaque ouverture, il revenait, et la page redemandait
  // l'association (essai réel du 29 nov.). Un téléphone déjà associé (jeton encore valable, ou PC
  // simplement injoignable) l'ignore ; sinon, c'est une nouvelle association.
  if (/[#&]a=/.test(location.hash)) {
    if (jeton) {
      const valable = await api('/api/v1/capacites').then(() => true, (e) => !(e instanceof NonAutorise))
      if (valable) {
        history.replaceState(null, '', location.pathname + location.search)
        return demarrer()
      }
    }
    return appairage(null)
  }
  // L'application installée sur l'iPhone, avec le code de transfert du navigateur : associée d'elle-même.
  if (await reprendreTransfert()) return demarrer()
  if (!jeton) {
    // Le navigateur a perdu le jeton (Firefox sur iPhone, à sa fermeture) : le cookie d'association le rend.
    const r = await fetch('/api/v1/reprendre', { credentials: 'same-origin', cache: 'no-store' }).then((x) => (x.ok ? x.json() : null)).catch(() => null)
    if (r && r.jeton) {
      jeton = r.jeton
      try { localStorage.setItem(CLE, jeton) } catch (e) { /* gardé pour cette visite */ }
    } else return appairage(null)
  }
  demarrer()
}
// Un nouveau QR scanné alors que la page est ouverte : seule l'ancre change, la page ne se recharge pas.
window.addEventListener('hashchange', () => {
  if (/[#&]a=/.test(location.hash)) {
    fermerFlux()
    fermerPages()
    appairage(null)
  }
})
initialiser()
