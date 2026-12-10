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
let vueCourante = 'accueil'
// Le dernier échange réussi avec le PC (appel ou état reçu) : pour la carte « Connexion ».
let derniereSynchro = 0

// ── Préférences de ce téléphone (06_PROPOSITIONS : données mobiles et stockage) ──
// Gardées sur le téléphone seulement : ce sont ses données et sa place.
const PREFS_CLE = 'entube.prefs'
const PREFS_DEFAUT = { wifiSeul: true, limite: 0, enCharge: false, alertes: false, sortie: 'pc', navigation: 'classique', sansBlanc: false, silenceGarde: 0.5, parolesTraduites: false, molParoles: false, autoFavoris: false, autoRecents: false }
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

// ── Musique gardée d'office (#136) : les favoris du PC et les albums écoutés récemment arrivent seuls sur
// le téléphone (mêmes conditions que les albums gardés : Wi-Fi, en charge si demandé). Ce qui arrive ainsi
// est marqué « auto » : quand la place manque (la limite des réglages, sinon 5 Go pour ce qui est gardé
// d'office), les plus anciens partent d'eux-mêmes — d'abord ceux qui ne sont plus voulus. Ce qu'on a
// gardé soi-même ne part jamais.
const LIMITE_AUTO = 5e9
let autoEnCours = false
async function synchroniserAuto() {
  if (!(prefs.autoFavoris || prefs.autoRecents) || autoEnCours || !capacites || !capacites.modules.streaming) return
  if (!(await reseauPermis(true))) return
  if (prefs.enCharge && (await enCharge()) === false) return
  autoEnCours = true
  try {
    const r = await api('/api/v1/raccourcis').catch(() => null)
    if (!r) return
    const voulus = new Map()
    if (prefs.autoFavoris) for (const x of r.favoris || []) if (x.genre !== 'video') voulus.set(x.id, x)
    if (prefs.autoRecents) {
      const albums = []
      for (const x of r.recents || []) if (x.genre !== 'video' && x.album && !albums.some((a) => a.artiste === x.artiste && a.album === x.album)) albums.push({ artiste: x.artiste, album: x.album })
      for (const a of albums.slice(0, 5)) {
        const titres = await api('/api/v1/album?artiste=' + encodeURIComponent(a.artiste) + '&nom=' + encodeURIComponent(a.album)).catch(() => [])
        for (const x of titres) if (x.genre !== 'video') voulus.set(x.id, { ...x, album: x.album || a.album })
      }
    }
    await listeHorsLigne()
    const manquants = [...voulus.values()].filter((x) => !HL.liste.some((e) => e.id === x.id))
    for (const x of manquants) {
      libererPlaceAuto(voulus)
      await listeHorsLigne()
      if (placeAuto().pris >= placeAuto().plafond) break
      await telechargerIci([{ ...x, auto: true }])
      // La place manque : on s'arrête. Un fichier absent du PC est seulement passé (et ne s'affiche pas en erreur).
      if (HL.plein) break
      HL.erreur = ''
    }
    libererPlaceAuto(voulus)
  } finally { autoEnCours = false }
}
/** La place qui compte pour ce qui est gardé d'office : tout, s'il y a une limite ; sinon ce qui est « auto ». */
function placeAuto() {
  const somme = (l) => l.reduce((n, e) => n + (e.taille || 0), 0)
  return prefs.limite ? { pris: somme(HL.liste), plafond: prefs.limite } : { pris: somme(HL.liste.filter((e) => e.auto)), plafond: LIMITE_AUTO }
}
/** Au-delà de 90 % de la place : les plus anciens gardés d'office partent, d'abord ceux qui ne sont plus voulus. */
function libererPlaceAuto(voulus) {
  const p = placeAuto()
  if (p.pris < p.plafond * 0.9) return
  const candidats = HL.liste.filter((e) => e.auto).sort((a, b) => Number(voulus.has(a.id)) - Number(voulus.has(b.id)) || (a.le || 0) - (b.le || 0))
  let pris = p.pris
  for (const e of candidats) {
    if (pris < p.plafond * 0.8) break
    pris -= e.taille || 0
    supprimerHorsLigne(e.id)
    HL.liste = HL.liste.filter((x) => x.id !== e.id)
  }
}
const vignettes = new Map()
const $ = (s) => document.querySelector(s)

const T = (k, v) => {
  const t = textes['ui.mobile.' + k] || k
  if (!v) return t
  // « {n} titre(s) » : la terminaison suit le dernier nombre posé, comme sur le PC (remplir, i18n.rs).
  let n = null
  const nombre = (x) => (/^[\d\s.,]+$/.test(String(x)) ? Number(String(x).replace(/\s/g, '').replace(',', '.')) : null)
  return t.replace(/\{([A-Za-z0-9_]+)\}|(\p{L})\((s|x|es|en|n|e|er|r|ern|pen|nen|men|ren|ken)\)/gu, (tout, cle, lettre, fin) => {
    if (cle === undefined) return n === null ? tout : n === 1 ? lettre : lettre + fin
    if (v[cle] === undefined) return tout
    n = nombre(v[cle]) ?? n
    return String(v[cle])
  })
}
const el = (tag, attrs, ...enfants) => {
  const e = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v)
    else if (k === 'texte') e.textContent = v
    // Par l'objet `style` (la politique de la page publiée refuse l'attribut `style` écrit tel quel).
    else if (k === 'style') e.style.cssText = v
    else e.setAttribute(k, v === true ? '' : v)
  }
  for (const x of enfants.flat()) if (x !== null && x !== undefined && x !== false) e.append(x instanceof Node ? x : document.createTextNode(String(x)))
  return e
}
/** Remplace le contenu de `c` ; un `null`, `undefined` ou `false` passé est ignoré (et ne s'affiche pas « null »). */
const remplir = (c, ...enfants) => c.replaceChildren(...enfants.flat().filter((x) => x !== null && x !== undefined && x !== false))
// Les icônes (maquette v2 du 1er déc.) : un seul jeu, au trait arrondi ; les parties `.p` sont pleines.
const ICONES = {
  accueil: '<path d="M3.5 10.5 12 3.5l8.5 7V20a1 1 0 0 1-1 1H15v-6H9v6H4.5a1 1 0 0 1-1-1z"/>',
  musique: '<path d="M9 18V5.5l11-2V16"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',
  film: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7.5 4v16M16.5 4v16M3 9.5h4.5M3 14.5h4.5M16.5 9.5H21M16.5 14.5H21"/>',
  serie: '<rect x="2.5" y="6" width="19" height="13" rx="2"/><path d="m8.5 2.5 3.5 3.5 3.5-3.5"/>',
  sharo: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18.2 14.3c2 .8 3.3 2.9 3.3 5.7"/>',
  rechercher: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m20 20-4.7-4.7"/>',
  reglages: '<path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="17" r="2"/>',
  molette: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3.2"/><path d="M12 4.6v1.2M12 18.2v1.2M4.6 12h1.2M18.2 12h1.2"/>',
  lecture: '<path class="p" d="M7.5 4.8v14.4a.8.8 0 0 0 1.2.7l11.4-7.2a.8.8 0 0 0 0-1.4L8.7 4.1a.8.8 0 0 0-1.2.7z"/>',
  pause: '<rect class="p" x="6" y="4.5" width="4.2" height="15" rx="1.2"/><rect class="p" x="13.8" y="4.5" width="4.2" height="15" rx="1.2"/>',
  suivant: '<path class="p" d="M3.5 6.3v11.4a.7.7 0 0 0 1.1.6L12 13v4.7a.7.7 0 0 0 1.1.6l8.2-5.7a.7.7 0 0 0 0-1.2L13.1 5.7a.7.7 0 0 0-1.1.6V11L4.6 5.7a.7.7 0 0 0-1.1.6z"/>',
  precedent: '<path class="p" d="M20.5 6.3v11.4a.7.7 0 0 1-1.1.6L12 13v4.7a.7.7 0 0 1-1.1.6l-8.2-5.7a.7.7 0 0 1 0-1.2l8.2-5.7a.7.7 0 0 1 1.1.6V11l7.4-5.3a.7.7 0 0 1 1.1.6z"/>',
  aleatoire: '<path d="M3 7h2.5c4.5 0 6.5 10 11 10H21M18 14l3 3-3 3M3 17h2.5c1.6 0 2.9-1.3 4-3M13.4 9.3C14.4 8 15.4 7 17 7h4M18 4l3 3-3 3"/>',
  repetition: '<path d="M4 11.5V10a3.5 3.5 0 0 1 3.5-3.5H20M17 3.5l3 3-3 3M20 12.5V14a3.5 3.5 0 0 1-3.5 3.5H4M7 20.5l-3-3 3-3"/>',
  ajouter: '<path d="M12 5v14M5 12h14"/>',
  ajoutFile: '<path d="M4 6h13M4 11.5h9M4 17h9"/><path d="M18 13v8M14 17h8"/>',
  coeur: '<path d="M12 20.3s-7.8-4.6-7.8-10.4A4.4 4.4 0 0 1 12 7.1a4.4 4.4 0 0 1 7.8 2.8c0 5.8-7.8 10.4-7.8 10.4z"/>',
  telecharger: '<path d="M12 3.5v12M7 10.5l5 5 5-5M5 20.5h14"/>',
  partager: '<path d="M12 15V3.5M7.5 8 12 3.5 16.5 8M6 11.5H5v9h14v-9h-1"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.6v.2"/>',
  plus: '<circle class="p" cx="5" cy="12" r="1.7"/><circle class="p" cx="12" cy="12" r="1.7"/><circle class="p" cx="19" cy="12" r="1.7"/>',
  file: '<path d="M4 6h13M4 11.5h13M4 17h7"/><path class="p" d="M15 14.2v6.1a.5.5 0 0 0 .8.4l4.4-3a.5.5 0 0 0 0-.8l-4.4-3a.5.5 0 0 0-.8.3z"/>',
  ensuite: '<path d="M4 6h10M4 11.5h7M4 17h7"/><path d="M17 9v10M12.5 14h9"/>',
  appareil: '<rect x="2.5" y="4.5" width="12" height="10" rx="1.6"/><path d="M6 18.5h5"/><rect x="16.5" y="7" width="5" height="13" rx="1.4"/><circle cx="19" cy="16.5" r="1"/>',
  telephone: '<rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M10.5 18.5h3"/>',
  pc: '<rect x="2.5" y="4" width="19" height="12.5" rx="1.6"/><path d="M8.5 20.5h7M12 16.5v4"/>',
  ampli: '<rect x="4.5" y="2.5" width="15" height="19" rx="2"/><circle cx="12" cy="14" r="4"/><circle cx="12" cy="7" r="1.3"/>',
  airplay: '<path d="M6 17H4.5a1.5 1.5 0 0 1-1.5-1.5v-10A1.5 1.5 0 0 1 4.5 4h15A1.5 1.5 0 0 1 21 5.5v10a1.5 1.5 0 0 1-1.5 1.5H18"/><path class="p" d="M12 14.5 17 21H7z"/>',
  bas: '<path d="m6 9.5 6 6 6-6"/>',
  gauche: '<path d="m14.5 5.5-6.5 6.5 6.5 6.5"/>',
  droite: '<path d="m9.5 5.5 6.5 6.5-6.5 6.5"/>',
  soustitres: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M10.5 10.3a2.3 2.3 0 1 0 0 3.4M17.3 10.3a2.3 2.3 0 1 0 0 3.4"/>',
  langue: '<path d="M4 5h16v11.5H10L5.5 20v-3.5H4z"/><path d="M8 9.3h8M8 12.5h5"/>',
  traduction: '<path d="M3 5.5h9M7.5 3.5v2M10 5.5c-.6 3.6-3 6.6-6.5 8.2M5.6 8.4c1 2.2 2.9 4 5.4 5.1"/><path d="M12.5 20.5l4-9.5 4 9.5M14 17h5"/>',
  stop: '<rect class="p" x="5.5" y="5.5" width="13" height="13" rx="2"/>',
  volumeHaut: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>',
  volumeBas: '<path d="M5 9.5h3.5L13 5.5v13l-4.5-4H5z"/>',
  fermer: '<path d="M6 6l12 12M18 6 6 18"/>',
  poignee: '<path d="M6 8h12M6 12h12M6 16h12"/>',
  recul: '<path d="M4.5 12A7.5 7.5 0 1 0 7 6.4"/><path d="M4.5 3.5v4.2h4.2"/><text class="p" x="12" y="15.2" font-size="6.6" font-weight="800" text-anchor="middle">10</text>',
  avance: '<path d="M19.5 12A7.5 7.5 0 1 1 17 6.4"/><path d="M19.5 3.5v4.2h-4.2"/><text class="p" x="12" y="15.2" font-size="6.6" font-weight="800" text-anchor="middle">10</text>',
  plein: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  coche: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  coches: '<path d="M2.5 12.8 6.6 17 15.5 7.5M11.6 15.9l1.2 1.1 8.9-9.5"/>',
  bas2: '<path d="m6 9 6 6 6-6"/>',
  horloge: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.2 2"/>',
  lien: '<path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1"/><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1"/>',
  soleil: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>',
  disque: '<path d="M4 7.5h16v9.5a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17z"/><path d="M4 7.5 6 4.5h12l2 3"/><path d="M8 12h4"/>',
  cle: '<circle cx="8" cy="14" r="4"/><path d="m11 11 8.5-8.5M16 6l2.5 2.5M14 8l2 2"/>',
  installer: '<rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M12 8v6M9 11l3 3 3-3"/>',
  hub: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="3.8" r="1.8"/><circle cx="19.2" cy="16.2" r="1.8"/><circle cx="4.8" cy="16.2" r="1.8"/><path d="M12 5.6V9M17.6 15.3l-3-1.7M6.4 15.3l3-1.7"/>',
  recu: '<path d="M4 13.5V19a1.5 1.5 0 0 0 1.5 1.5h13A1.5 1.5 0 0 0 20 19v-5.5"/><path d="M12 3.5v11M7.5 10.5l4.5 4.5 4.5-4.5"/>',
  transfert: '<path d="M4 8h14M14.5 4.5 18 8l-3.5 3.5M20 16H6M9.5 12.5 6 16l3.5 3.5"/>',
  personne: '<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5c0-4 3.4-6.5 7.5-6.5s7.5 2.5 7.5 6.5"/>',
  album: '<rect x="3" y="3" width="18" height="18" rx="2.5"/><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r=".8"/>',
  clip: '<rect x="2.5" y="5.5" width="13" height="13" rx="2"/><path d="m15.5 10 6-3.5v11l-6-3.5"/>',
  crayon: '<path d="M4 20h4L19.5 8.5l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
  paroles: '<path d="M4.5 5.5h15v10H11L6.5 19.5v-4h-2z"/><path d="M8.5 9h7M8.5 12h4"/>',
  // Sans blanc : deux morceaux qui s'enchaînent, sans silence entre eux.
  sansBlanc: '<path d="M2.5 12h2l1.8-4.5 2.4 9 2.3-9L13 12h1.5"/><path d="M14.5 12l1.8-4.5 2.4 9 1.8-4.5h1"/>',
  minuteur: '<circle cx="12" cy="13.5" r="7.5"/><path d="M12 9.5v4l2.5 1.5M9.5 2.5h5"/>',
  corbeille: '<path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13"/><path d="M10 11v5.5M14 11v5.5"/>',
  synchro: '<path d="M19.5 12a7.5 7.5 0 0 1-13 5.1M4.5 12a7.5 7.5 0 0 1 13-5.1"/><path d="M17.5 3.5v3.6h-3.6M6.5 20.5v-3.6h3.6"/>',
  bulle: '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9a1.5 1.5 0 0 1-1.5 1.5H10l-4.5 4v-4A1.5 1.5 0 0 1 4 14.5z"/>',
  agenda: '<rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/><circle class="p" cx="12" cy="15" r="1.4"/>',
  sondage: '<path d="M5 20V12M12 20V5M19 20v-5"/><path d="M3 20.5h18"/>',
  ressource: '<path d="M6 3.5h8l4.5 4.5v12a.5.5 0 0 1-.5.5H6a.5.5 0 0 1-.5-.5V4a.5.5 0 0 1 .5-.5z"/><path d="M14 3.5V8h4.5M9 12.5h6M9 16h6"/>',
  une: '<rect x="3.5" y="3.5" width="7" height="8" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="5" rx="1.5"/><rect x="3.5" y="14.5" width="7" height="6" rx="1.5"/><rect x="13.5" y="11.5" width="7" height="9" rx="1.5"/>',
  biblio: '<path d="M4.5 4v16M9 4v16M13.5 5l4.5 15"/>',
  cloche: '<path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
  sourdine: '<path d="M6 16.5V11a6 6 0 0 1 9.6-4.8M18 11v5.5l1.5 2H8"/><path d="M10 20.5a2 2 0 0 0 4 0M3.5 3.5l17 17"/>',
  epingle: '<path d="M9 3.5h6l-1 6 3.5 3.5h-11L10 9.5z"/><path d="M12 13v7.5"/>',
  repondre: '<path d="M10 6 4.5 11.5 10 17"/><path d="M4.5 11.5H14a6 6 0 0 1 6 6v1"/>',
  drapeau: '<path d="M5.5 21V4M5.5 4.5h11l-2 4 2 4h-11"/>',
  envoyer: '<path d="M12 19.5v-15M6 10.5l6-6 6 6"/>',
  diese: '<path d="M9.5 4 8 20M16 4l-1.5 16M4.5 9h15.5M4 15h15.5"/>',
  cadenas: '<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>',
  ajoutAmi: '<circle cx="9.5" cy="8" r="3.8"/><path d="M2.5 20c0-3.8 3.1-6.2 7-6.2 1.8 0 3.4.5 4.6 1.4M18.5 13v7M15 16.5h7"/>',
  qr: '<rect x="3.5" y="3.5" width="7" height="7" rx="1"/><rect x="13.5" y="3.5" width="7" height="7" rx="1"/><rect x="3.5" y="13.5" width="7" height="7" rx="1"/><path d="M13.5 13.5h3v3M20.5 13.5v.1M13.5 20.5h.1M17 20.5h3.5V17"/>',
  activite: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
  lieu: '<path d="M12 21s-6.5-6-6.5-11a6.5 6.5 0 0 1 13 0c0 5-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/>',
  copier: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8"/>',
  porte: '<path d="M14 4h4.5a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H14"/><path d="M10 8l-4 4 4 4M6 12h10"/>',
  vitrine: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>',
  presenter: '<circle cx="6.5" cy="9" r="3"/><circle cx="17.5" cy="9" r="3"/><path d="M2 19c0-2.8 2-4.5 4.5-4.5S11 16.2 11 19M13 19c0-2.8 2-4.5 4.5-4.5S22 16.2 22 19"/>',
}
// Les anciens noms (molette, feuilles) gardent leur dessin.
ICONES.ecouter = ICONES.pc
ICONES.bibliotheque = ICONES.musique
const icone = (n) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  s.setAttribute('viewBox', '0 0 24 24')
  s.setAttribute('aria-hidden', 'true')
  s.setAttribute('class', 'ic')
  s.innerHTML = ICONES[n] || ''
  return s
}
const duree = (s) => {
  if (!Number.isFinite(s) || s < 0) return '–:––'
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = Math.floor(s % 60)
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0')
}
/**
 * L'état de la liaison et les messages du moment (maquette v2 du 1er déc.) : la liaison se lit à la pastille de
 * l'engrenage (verte, orange) ; un message passe quelques secondes sous l'en-tête, puis s'efface.
 */
let liaisonOk = null
let minuterieEtat = null
const textesLiaison = () => [T('connecte'), T('reconnexion'), T('porte.maison'), T('porte.distance'), T('porte.local')]
const etat = (texte, ok) => {
  const e = $('#etat')
  if (textesLiaison().includes(texte)) {
    liaisonOk = ok === undefined ? liaisonOk : ok
    const p = $('#pointLiaison')
    if (p) p.dataset.ok = String(liaisonOk)
    // Rien à dire de plus : la liaison est revenue (le message d'une coupure s'efface).
    if (ok && e.dataset.liaison === '1') { e.classList.remove('vu'); e.dataset.liaison = '' }
    if (ok !== false) return
  }
  e.textContent = texte
  e.dataset.ok = ok === undefined ? '' : String(ok)
  e.dataset.liaison = textesLiaison().includes(texte) ? '1' : ''
  e.classList.add('vu')
  clearTimeout(minuterieEtat)
  // Une coupure reste dite tant qu'elle dure ; le reste s'efface.
  if (ok !== false || !e.dataset.liaison) minuterieEtat = setTimeout(() => e.classList.remove('vu'), 3500)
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
  if (!r.ok) { const x = new Error(j.message || r.statusText); x.statut = r.status; throw x }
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
      sharoCompteLe = 0
      majCompteSharo(false)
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
    // Sharo a changé sur le PC (un message, une réponse, un vote) : ce qui est à l'écran se relit (2 déc.).
    source.addEventListener('sharo', surSharo)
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
/** Une image vide (1 pixel transparent) : une pochette sans image reste un aplat, sans l'icône d'image cassée. */
const IMAGE_VIDE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
/** Une image de pochette ; `id` : un morceau qui a une vignette (sinon, un aplat). */
function vignette(id, classe) {
  const img = el('img', { class: classe, alt: '', 'data-id': id || '', decoding: 'async', src: IMAGE_VIDE })
  if (id) {
    if (observateur) observateur.observe(img)
    else chargerVignette(img)
  }
  return img
}

const commande = (corps) => api('/api/v1/lecteur', { methode: 'POST', corps }).catch((e) => (e instanceof NonAutorise ? oublierLocalement(T('appairage.retire')) : etat(e.message, false)))
// Les titres déjà affichés (titre, artiste) : la file jouée sur le téléphone les montre sans les redemander.
const connus = new Map()
const connaitre = (l) => { for (const e of l || []) if (e && e.id) connus.set(e.id, { id: e.id, titre: e.titre, artiste: e.artiste, genre: e.genre, album: e.album || (connus.get(e.id) || {}).album }) }
/**
 * Où joue un titre touché : sur le PC, ou sur ce téléphone quand c'est la sortie choisie (en haut de
 * l'écran, ou dans le lecteur). Sans le droit de piloter le PC mais avec celui de lire ici : ici.
 */
const jouerIci = () => !!(capacites && capacites.modules.streaming && (prefs.sortie === 'telephone' || !capacites.modules.lecteur))
/** Ajoute à la file de ce qui joue : celle du téléphone quand il joue lui-même, sinon celle du PC. `ensuite` :
 * juste après le morceau en cours (« Lire ensuite »), sinon à la fin. */
function ajouterFile(ids, ensuite) {
  if (!surTelephone()) {
    if (!ensuite) return commande({ action: 'ajouter', ids })
    // Un PC d'avant la maquette v2 ne connaît pas « ensuite » : à la fin de sa file, plutôt que rien.
    return api('/api/v1/lecteur', { methode: 'POST', corps: { action: 'ensuite', ids } }).catch(() => commande({ action: 'ajouter', ids }))
  }
  const nouveaux = ids.filter((id) => !ici.file.some((x) => x.id === id)).map((id) => connus.get(id) || { id })
  if (ensuite) ici.file.splice(ici.rang + 1, 0, ...nouveaux)
  else ici.file.push(...nouveaux)
  majFile(true)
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
// ── Ce qui est sur ce téléphone (demande du 2 déc. : « une petite icône pour le signifier ») ──
/** Ce titre est-il gardé sur ce téléphone ? */
const surCeTelephone = (id) => HL.liste.some((e) => e.id === id)
/** Les titres d'un album gardés sur ce téléphone (même album ; même artiste quand on le connaît des deux côtés). */
const copiesAlbum = (artiste, album) => HL.liste.filter((e) => e.album && e.album === album && (!artiste || !e.artiste || e.artiste === artiste))
/** La petite marque ↓ d'un titre ou d'un album gardé sur ce téléphone. */
const marqueIci = (classe) => el('span', { class: 'marque-ici' + (classe ? ' ' + classe : ''), title: T('biblio.horsLigne'), 'aria-label': T('biblio.horsLigne') }, icone('telecharger'))
/** Retirer du téléphone un titre, ou tout un album (qui n'est plus gardé à jour). */
async function retirerDuTelephone(cible) {
  if (cible.type === 'album') {
    const copies = copiesAlbum(cible.artiste, cible.album)
    if (!confirm(T('horsLigne.supprimerAlbumConfirmer', { album: cible.album, n: copies.length }))) return false
    ecrireLocal(GARDES_CLE, gardes().filter((g) => !(g.artiste === cible.artiste && g.album === cible.album)))
    for (const e of copies) await supprimerHorsLigne(e.id)
  } else await supprimerHorsLigne(cible.id)
  etat(T('actions.retirerIciFait'), true)
  // La page ouverte (album, liste) se redessine avec ses marques à jour.
  if (pile.length) montrerPage()
  else if (vueCourante && VUES[vueCourante]) afficher(vueCourante)
  return true
}

/** Peut-on lancer une lecture d'ici (piloter le PC, ou lire sur le téléphone) ? */
const peutLire = () => !!capacites && (capacites.modules.lecteur || jouerIci())

/**
 * Un appui long (½ s) sur `e` appelle `f` (la feuille d'actions) ; le toucher qui le suit n'ouvre rien d'autre.
 * Le menu du navigateur (appui long sur une image) ne s'ouvre pas à sa place.
 */
function appuiLong(e, f) {
  let m = null
  let x0 = 0
  let y0 = 0
  const annuler = () => { clearTimeout(m); m = null }
  e.addEventListener('pointerdown', (ev) => {
    x0 = ev.clientX
    y0 = ev.clientY
    annuler()
    m = setTimeout(() => { m = null; e.dataset.long = '1'; if (navigator.vibrate) navigator.vibrate(10); f() }, 500)
  })
  e.addEventListener('pointermove', (ev) => { if (m && Math.hypot(ev.clientX - x0, ev.clientY - y0) > 10) annuler() })
  for (const n of ['pointerup', 'pointercancel', 'pointerleave']) e.addEventListener(n, annuler)
  e.addEventListener('click', (ev) => { if (e.dataset.long) { ev.preventDefault(); ev.stopImmediatePropagation(); e.dataset.long = '' } }, true)
  e.addEventListener('contextmenu', (ev) => ev.preventDefault())
  return e
}
/** Le ▶ posé sur une pochette ou une jaquette (maquette v2) : il lit, sans ouvrir la page. */
const boutonLireSur = (faire, grand) => el('button', { class: 'lire-sur' + (grand ? ' lire-sur--grand' : ''), 'aria-label': T('album.lecture'), onclick: (ev) => { ev.stopPropagation(); faire() } }, icone('lecture'))
/** Le ⤨ posé sur une grande pochette : lire au hasard. */
const boutonMelangeSur = (faire) => el('button', { class: 'melange-sur', 'aria-label': T('album.aleatoire'), onclick: (ev) => { ev.stopPropagation(); faire() } }, icone('aleatoire'))
/** Une tuile qui s'ouvre d'un toucher (ou de la touche Entrée), sans être un bouton : le ▶ qu'elle porte en est un. */
function tuile(classe, ouvrir, image, titre, detail, lireSur, actions, ici) {
  const t = el('div', { class: 'tuile ' + (classe || ''), role: 'button', tabindex: '0', 'aria-label': titre, onclick: ouvrir, onkeydown: (ev) => { if (ev.key === 'Enter' && ev.target === ev.currentTarget) ouvrir() } },
    el('div', { class: 'tuile__cadre' }, image, ici ? marqueIci('marque-ici--pochette') : null, lireSur && peutLire() ? boutonLireSur(lireSur) : null),
    el('b', { texte: titre }), detail ? el('small', { texte: detail }) : null)
  return actions ? appuiLong(t, actions) : t
}
/** Les titres d'un album (gardés pour la visite) : le ▶ d'une pochette les lit sans ouvrir l'album. */
const TITRES_ALBUM = new Map()
function titresAlbum(artiste, album) {
  const cle = artiste + '\u0000' + album
  if (!TITRES_ALBUM.has(cle)) TITRES_ALBUM.set(cle, api('/api/v1/album?artiste=' + encodeURIComponent(artiste) + '&nom=' + encodeURIComponent(album)).then((l) => { connaitre(l); return l }).catch((e) => { TITRES_ALBUM.delete(cle); throw e }))
  return TITRES_ALBUM.get(cle)
}
const lireAlbum = (a, auHasard) => (avantAttente(), titresAlbum(a.artiste, a.album)).then((l) => (auHasard ? melanger : lire)(l.map((x) => x.id))).catch((e) => etat(e.message, false))
const tuileAlbum = (a) => tuile('', () => ouvrirAlbum(a.artiste, a.album), vignette(a.vignette, 'tuile__image'), a.album, [a.artiste, a.annee].filter(Boolean).join(' · '),
  () => lireAlbum(a), () => ouvrirActions({ type: 'album', artiste: a.artiste, album: a.album }), copiesAlbum(a.artiste, a.album).length > 0)
/** Une tuile de titre ou de film : ▶ lit (avec la suite de `liste`) ; la toucher ouvre sa fiche. */
function tuileTitre(e, liste) {
  connaitre(liste || [e])
  const video = e.genre === 'video'
  const r = lireLocal(REPRISE_CLE, null)
  const vu = video && r && r.id === e.id && r.duree ? Math.min(100, Math.round((r.position / r.duree) * 100)) : 0
  const image = el('div', { class: 'tuile__image-zone' }, vignette(e.vignette ? e.id : null, 'tuile__image' + (video ? ' tuile__image--video' : '')), vu ? el('span', { class: 'tuile__vu' }, el('i', { style: 'width:' + vu + '%' })) : null)
  return tuile(video ? 'tuile--video' : '', () => ouvrirFiche(e.id), image, e.titre || '—', video ? [e.annee, e.duree ? duree(e.duree) : null].filter(Boolean).join(' · ') : e.artiste || '',
    () => lire((liste || [e]).map((x) => x.id), e.id), () => ouvrirActions({ type: 'titre', ...e }), surCeTelephone(e.id))
}

/** Une ligne de titre : pochette, titre, artiste · album ; un toucher le lit (avec la suite de `liste`), ⋯ ouvre ses actions. */
function ligne(e, liste) {
  connaitre(liste || [e])
  const actions = () => ouvrirActions({ type: 'titre', ...e })
  return el('li', {}, appuiLong(el('button', { class: 'ligne', onclick: () => (liste && peutLire() ? lire(liste.map((x) => x.id), e.id) : ouvrirFiche(e.id)) },
    vignette(e.vignette ? e.id : null, e.genre === 'video' ? 'vignette vignette--video' : 'vignette'),
    el('span', {}, el('b', { texte: e.titre || '—' }), el('small', { texte: [e.artiste, e.album, e.annee].filter(Boolean).join(' · ') })),
    surCeTelephone(e.id) ? marqueIci() : null), actions),
  peutLire() ? el('button', { class: 'ajout-file', 'aria-label': T('file.ajouter'), title: T('file.ajouter'), onclick: (ev) => ajouterUnAFile(e, ev.currentTarget) }, icone('ajoutFile')) : null,
  el('button', { class: 'plus', 'aria-label': T('actions.titre'), onclick: actions }, icone('plus')))
}

/** L'icône au bout d'une ligne (#136) : ajouté à la file, une coche verte 3 secondes, et une bulle pour annuler. */
async function ajouterUnAFile(e, b) {
  try {
    await ajouterFile([e.id])
  } catch (x) {
    return etat((x && x.message) || String(x), false)
  }
  b.classList.add('ajout-file--fait')
  b.replaceChildren(icone('coche'))
  clearTimeout(b._t)
  b._t = setTimeout(() => { b.classList.remove('ajout-file--fait'); b.replaceChildren(icone('ajoutFile')) }, 3000)
  bulleFile(T('file.ajoute'), () => {
    const f = fileActive()
    const i = f.items.map((x) => x.id).lastIndexOf(e.id)
    if (i >= 0 && i !== f.rang) fileRetirer(i)
    clearTimeout(b._t)
    b.classList.remove('ajout-file--fait')
    b.replaceChildren(icone('ajoutFile'))
  })
}
function bulleFile(texte, annuler) {
  let d = $('#bulleFile')
  if (!d) { d = el('div', { id: 'bulleFile', class: 'bulle-file', role: 'status' }); document.body.append(d) }
  clearTimeout(d._t)
  d.replaceChildren(el('span', { texte }), el('button', { class: 'bulle-file__annuler', onclick: () => { annuler(); d.classList.remove('vu') }, texte: T('file.annuler') }))
  d.classList.add('vu')
  d._t = setTimeout(() => d.classList.remove('vu'), 3000)
}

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
  HL.maj = setTimeout(() => { HL.maj = null; const c = $('#fiche:not([hidden]) .hors-ligne') || $('#vue .hors-ligne'); if (c) rendreHorsLigne(c, c.dataset.genre || null) }, 250)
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
  HL.plein = false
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
      HL.plein = !!(e && (e.plein || e.name === 'QuotaExceededError'))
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
      id: x.id, auto: !!x.auto, titre: x.titre || '', artiste: x.artiste || '', album: x.album || '', piste: x.piste || 0, duree: x.duree || 0, vignette: x.vignette || null,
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
    t.objectStore('elements').put({ id: x.id, titre: p.titre, artiste: p.artiste, album: p.album, piste: p.piste, duree: p.duree, genre: p.genre, type: p.type, taille: p.fait, morceaux: p.n, image, le: Date.now(), auto: !!p.auto })
    t.objectStore('partiels').delete(x.id)
  })
}
/** Au démarrage : les téléchargements coupés reprennent seuls. */
async function reprendreHorsLigne() {
  await listeHorsLigne()
  if (HL.partiels.length && capacites && capacites.modules.streaming && (await reseauPermis(true))) await telechargerIci(HL.partiels.map((p) => ({ ...p })))
  await synchroniserGardes()
  synchroniserAuto()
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
async function rendreHorsLigne(c, genre) {
  if (!c) return
  // Dans Musique, les sons ; dans Vidéos, les films (filtre ↓, maquette v2) ; dans Réglages, tout.
  if (genre) c.dataset.genre = genre
  const l = (await listeHorsLigne()).filter((e) => !genre || (e.genre === 'video') === (genre === 'video'))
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
    ...(l.length ? groupesHorsLigne(l).map((g) => {
      const e0 = g[0][1]
      const taille = g.reduce((n, [, e]) => n + (e.taille || 0), 0)
      return el('section', { class: 'hl-album' },
        el('div', { class: 'hl-album__tete' },
          e0.image ? el('img', { class: 'hl-album__image', src: e0.image, alt: '' }) : el('span', { class: 'hl-album__image' }),
          el('span', { class: 'hl-album__textes' }, el('b', { texte: e0.album || T('horsLigne.sansAlbum') }), el('small', { texte: [e0.album ? e0.artiste : null, T('horsLigne.nTitres', { n: g.length }), octets(taille)].filter(Boolean).join(' · ') })),
          e0.album ? el('button', { class: 'plus', 'aria-label': T('horsLigne.supprimerAlbum'), title: T('horsLigne.supprimerAlbum'), onclick: async () => { if (await retirerDuTelephone({ type: 'album', artiste: e0.artiste, album: e0.album })) rendreHorsLigne(c, genre) } }, icone('corbeille')) : null),
        el('ul', { class: 'liste' }, g.map(([i, e]) => el('li', {},
          el('button', { class: 'ligne', onclick: () => passerIci(e.id, 0, i, l) },
            el('span', { class: 'hl-num', texte: e.piste ? String(e.piste) : '·' }),
            el('span', {}, el('b', { texte: e.titre || '—' }), el('small', { texte: [e.album ? null : e.artiste, octets(e.taille || 0)].filter(Boolean).join(' · ') }))),
          el('button', { class: 'plus', 'aria-label': T('horsLigne.supprimer'), title: T('horsLigne.supprimer'), onclick: async () => { await supprimerHorsLigne(e.id); rendreHorsLigne(c, genre) } }, icone('fermer'))))))
    }) : []),
    !l.length && !enCours.length && !coupes.length ? el('p', { class: 'discret', texte: T('horsLigne.vide') }) : null,
    l.length && !genre ? el('button', { class: 'bouton bouton--alerte', onclick: async () => {
      if (!confirm(T('horsLigne.toutSupprimerConfirmer', { n: l.length, taille: octets(total) }))) return
      ecrireLocal(GARDES_CLE, [])
      for (const e of l) await supprimerHorsLigne(e.id)
      rendreHorsLigne(c, genre)
    } }, icone('corbeille'), T('horsLigne.toutSupprimer')) : null,
  ].filter(Boolean))
}
/** Les titres gardés, rangés par album (dans l'ordre de la liste) : `[[rang, élément], …]` par album. */
function groupesHorsLigne(l) {
  const m = new Map()
  l.forEach((e, i) => {
    const k = e.album ? e.album + '\u0000' + (e.artiste || '') : '\u0001' + i
    if (!m.has(k)) m.set(k, [])
    m.get(k).push([i, e])
  })
  return [...m.values()]
}
/** Le PC ne répond pas, mais des titres sont sur le téléphone : ils restent écoutables. */
function modeHorsConnexion() {
  $('#nav').hidden = true
  if (!L.titre) construireLecteur()
  const c = el('div', { class: 'hors-ligne' })
  $('#vue').replaceChildren(el('h1', { class: 'titre-page', texte: T('horsLigne.titre') }), el('p', { class: 'note', texte: T('horsLigne.injoignable') }), c)
  rendreHorsLigne(c)
}

// ── Les images et photos du PC (8 déc.) : une rangée sur l'accueil, la grille par mois, le plein écran ──
// Le PC envoie des images réduites et réencodées : ni chemin, ni lieu, ni appareil photo.
const IMG = { liste: [], page: 0, suite: false, total: 0, favoris: false, enCours: false }
const imagesPc = new Map()
/** L'adresse (en mémoire) d'une image ; les vignettes restent, les grandes aussi dans la limite de vingt. */
function urlImage(id, grande) {
  const cle = (grande ? 'g' : 'v') + id
  if (!imagesPc.has(cle)) {
    imagesPc.set(cle, fetch('/api/v1/images/' + encodeURIComponent(id) + (grande ? '' : '/vignette'), { headers: { Authorization: 'Bearer ' + jeton } })
      .then((r) => (r.ok ? r.blob() : null)).then((b) => (b ? URL.createObjectURL(b) : null)).catch(() => null)
      .then((u) => { if (!u) imagesPc.delete(cle); return u }))
    const grandes = [...imagesPc.keys()].filter((k) => k[0] === 'g')
    if (grandes.length > 20) { const k = grandes[0]; imagesPc.get(k).then((u) => u && URL.revokeObjectURL(u)); imagesPc.delete(k) }
  }
  return imagesPc.get(cle)
}
const guetteurImages = 'IntersectionObserver' in window ? new IntersectionObserver((l) => {
  for (const x of l) if (x.isIntersecting) { guetteurImages.unobserve(x.target); chargerImage(x.target) }
}, { rootMargin: '400px' }) : null
const chargerImage = (img) => urlImage(img.dataset.image).then((u) => { if (u) img.src = u })
/** Une photo de la grille : un carré, qu'on touche pour l'ouvrir. */
function tuileImage(e, liste, k) {
  const img = el('img', { alt: '', src: IMAGE_VIDE, 'data-image': e.id, decoding: 'async' })
  if (guetteurImages) guetteurImages.observe(img)
  else chargerImage(img)
  return el('button', { class: 'photo', 'aria-label': e.nom || T('images.une'), onclick: () => ouvrirPhoto(liste, k) }, img, e.favori ? el('i', { class: 'photo__coeur' }, icone('coeur')) : null)
}

async function accueilImages(c) {
  if (!capacites.modules.images) return
  const r = await api('/api/v1/images').catch(() => null)
  if (!r || !r.elements.length || !c.isConnected) return
  const l = r.elements.slice(0, 15)
  remplir(c, titreSection(T('images.titre'), { texte: T('images.tout', { n: r.total }), faire: ouvrirImages }), el('div', { class: 'carrousel carrousel--photos' }, l.map((e, k) => tuileImage(e, l, k))))
}

const ouvrirImages = () => ouvrirPage(rendreImages)
const nomMois = (m) => {
  const d = new Date(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1, 1)
  const t = d.toLocaleDateString(document.documentElement.lang || 'fr', { month: 'long', year: 'numeric' })
  return t.charAt(0).toUpperCase() + t.slice(1)
}
async function rendreImages(c) {
  const ici_ = pile.at(-1)
  Object.assign(IMG, { liste: [], page: 0, suite: false, enCours: false })
  const grille = el('div')
  const fin = el('div', { class: 'photos-fin' })
  let moisPose = ''
  let zone = null
  const charger = async () => {
    if (IMG.enCours) return
    IMG.enCours = true
    const favoris = IMG.favoris
    try {
      const r = await api('/api/v1/images?page=' + IMG.page + (favoris ? '&favoris=1' : ''))
      if (pile.at(-1) !== ici_ || favoris !== IMG.favoris) return
      for (const e of r.elements) {
        if (e.mois !== moisPose) {
          moisPose = e.mois
          zone = el('div', { class: 'grille-photos' })
          grille.append(el('h2', { class: 'titre-section', texte: nomMois(e.mois) }), zone)
        }
        IMG.liste.push(e)
        zone.append(tuileImage(e, IMG.liste, IMG.liste.length - 1))
      }
      IMG.page++
      IMG.suite = r.suite
      IMG.total = r.total
      if (!IMG.liste.length) remplir(grille, el('p', { class: 'discret', texte: T('images.aucune') }))
    } finally { IMG.enCours = false }
  }
  const puce = (favoris, texte, ic) => el('button', { class: 'puce', role: 'tab', 'aria-selected': String(IMG.favoris === favoris), onclick: () => { if (IMG.favoris !== favoris) { IMG.favoris = favoris; montrerPage() } } }, icone(ic), texte)
  const tete = el('div', { class: 'photos-tete' }, el('h1', { class: 'titre-page', texte: T('images.titre') }),
    capacites.modules.photos ? el('button', { class: 'tete__bouton', 'aria-label': T('photos.envoyer'), title: T('photos.envoyer'), onclick: choisirPhotos }, icone('partager')) : null)
  await charger()
  if (pile.at(-1) !== ici_) return
  remplir(c, tete, el('div', { class: 'puces puces--filtre', role: 'tablist' }, puce(false, T('images.toutes'), 'vitrine'), puce(true, T('images.favoris'), 'coeur')), grille, fin)
  const suite = async () => { if (IMG.suite) await charger().catch((e) => etat(e.message, false)) }
  if ('IntersectionObserver' in window) {
    // Le bas de la grille approche : la suite arrive. Re-guetté après chaque page (elle peut être courte).
    const o = new IntersectionObserver(async (l) => {
      if (!l.some((x) => x.isIntersecting)) return
      if (!fin.isConnected || !IMG.suite) { o.disconnect(); return }
      o.unobserve(fin)
      await suite()
      if (fin.isConnected) o.observe(fin)
    }, { rootMargin: '800px' })
    o.observe(fin)
  } else fin.append(el('button', { class: 'bouton bouton--doux', texte: T('images.plus'), onclick: suite }))
}

// Le plein écran : glisser passe à la voisine, glisser vers le bas (ou Retour) le referme.
let visio = null
function fermerPhoto(dejaRevenu) {
  if (!visio) return
  document.removeEventListener('keydown', visio.touches)
  visio.boite.remove()
  visio = null
  document.body.classList.remove('photo-ouverte')
  if (!dejaRevenu) history.back()
}
function ouvrirPhoto(liste, k) {
  let rang = k
  const img = el('img', { alt: '', draggable: 'false' })
  const compte = el('span', { class: 'visio__compte' })
  const montrer = async (n) => {
    if (n < 0 || n >= liste.length) return
    rang = n
    const e = liste[n]
    img.alt = e.nom || ''
    img.style.transform = ''
    compte.textContent = n + 1 + ' / ' + (liste === IMG.liste ? IMG.total : liste.length)
    // La vignette tout de suite, la grande dès qu'elle arrive.
    const petite = await urlImage(e.id)
    if (rang !== n || !visio) return
    img.src = petite || IMAGE_VIDE
    const grande = await urlImage(e.id, true)
    if (rang === n && visio && grande) img.src = grande
    for (const v of [n + 1, n - 1]) if (liste[v]) urlImage(liste[v].id, true)
  }
  const touches = (ev) => {
    if (ev.key === 'Escape') fermerPhoto()
    else if (ev.key === 'ArrowRight') montrer(rang + 1)
    else if (ev.key === 'ArrowLeft') montrer(rang - 1)
  }
  let d = null
  const scene = el('div', { class: 'visio__scene',
    ontouchstart: (ev) => { d = ev.touches.length === 1 ? { x: ev.touches[0].clientX, y: ev.touches[0].clientY } : null },
    ontouchmove: (ev) => { if (!d || ev.touches.length > 1) { d = null; img.style.transform = ''; return } img.style.transform = 'translate(' + (ev.touches[0].clientX - d.x) + 'px,' + Math.max(0, ev.touches[0].clientY - d.y) + 'px)' },
    ontouchend: (ev) => {
      if (!d) return
      const dx = ev.changedTouches[0].clientX - d.x
      const dy = ev.changedTouches[0].clientY - d.y
      d = null
      img.style.transform = ''
      if (dy > 110 && dy > Math.abs(dx)) fermerPhoto()
      else if (dx < -50) montrer(rang + 1)
      else if (dx > 50) montrer(rang - 1)
    } }, img)
  const boite = el('div', { class: 'visio', role: 'dialog', 'aria-modal': 'true', 'aria-label': T('images.une') },
    el('div', { class: 'visio__haut' }, el('button', { class: 'visio__bouton', 'aria-label': T('images.fermer'), onclick: () => fermerPhoto() }, icone('fermer')), compte,
      el('button', { class: 'visio__bouton', 'aria-label': T('images.partager'), onclick: () => partagerPhoto(liste[rang]) }, icone('partager'))),
    scene,
    el('button', { class: 'visio__bouton visio__cote visio__cote--g', 'aria-label': T('images.precedente'), onclick: () => montrer(rang - 1) }, icone('gauche')),
    el('button', { class: 'visio__bouton visio__cote visio__cote--d', 'aria-label': T('images.suivante'), onclick: () => montrer(rang + 1) }, icone('droite')))
  visio = { boite, touches }
  document.body.append(boite)
  document.body.classList.add('photo-ouverte')
  document.addEventListener('keydown', touches)
  history.pushState({ entube: 'photo' }, '')
  boite.querySelector('button').focus({ preventScroll: true })
  montrer(k)
}
/** La photo vers une application du téléphone (ou enregistrée dans ses photos), sinon téléchargée. */
async function partagerPhoto(e) {
  const u = await urlImage(e.id, true)
  if (!u) return etat(T('injoignable'), false)
  const b = await fetch(u).then((r) => r.blob())
  const nom = (e.nom || 'photo').replace(/\.[a-z0-9]{2,5}$/i, '') + '.jpg'
  const f = typeof File === 'function' ? new File([b], nom, { type: b.type || 'image/jpeg' }) : null
  if (f && navigator.canShare && navigator.canShare({ files: [f] })) return navigator.share({ files: [f] }).catch(() => null)
  const a = el('a', { href: u, download: nom })
  document.body.append(a)
  a.click()
  a.remove()
}
// ── Les onglets (maquette v2 du 1er déc.) : Accueil, Musique, Vidéos, Sharo, Rechercher ─────────────
// Chaque fonction a une seule place : le ▶ est sur la pochette, l'endroit où ça joue se choisit au mini-lecteur,
// les actions d'un titre ou d'un album sont dans une seule feuille.
const titreSection = (t, plus) => el('h2', { class: 'titre-section' }, el('span', { texte: t }), plus ? el('button', { class: 'lien titre-section__plus', onclick: plus.faire, texte: plus.texte }) : null)

async function vueAccueil() {
  const vue = $('#vue')
  const recents = el('div')
  const ajouts = el('div')
  const images = el('div')
  remplir(vue, invitationIos(), el('div', { id: 'reprise' }), recents, ajouts, images, el('div', { id: 'activitePc' }), capacites.modules.images ? null : boutonPhotos())
  majReprise(true)
  majActivitePc()
  if (!capacites.modules.bibliotheque) return
  accueilImages(images)
  api('/api/v1/raccourcis').then((r) => {
    const l = (r.recents || []).slice(0, 12)
    if (l.length) remplir(recents, titreSection(T('raccourcis.recents')), el('div', { class: 'carrousel' }, l.map((e) => tuileTitre(e, l))))
  }).catch(() => null)
  remplir(ajouts, titreSection(T('accueil.albums'), { texte: T('accueil.tout'), faire: () => { rayonMusique = 'albums'; afficher('musique') } }), squelette(2))
  try {
    const albums = await api('/api/v1/albums')
    remplir(ajouts, ajouts.firstChild, albums.length ? el('div', { class: 'carrousel' }, albums.slice(-16).reverse().map(tuileAlbum)) : el('p', { class: 'discret', texte: T('biblio.aucun') }))
  } catch (e) {
    remplir(ajouts)
    erreurVue(e, ajouts)
  }
}

/**
 * « Reprendre » : ce qui jouait sur ce téléphone, et ce qui est en pause sur le PC. Un seul ▶, posé sur la
 * jaquette : il reprend là où joue EnTube (l'appareil du mini-lecteur). Redessinée seulement quand ce qu'elle
 * montre change (l'état du PC arrive plusieurs fois par seconde).
 */
let repriseSignature = ''
function majReprise(force) {
  const c = $('#reprise')
  if (!c || vueCourante !== 'accueil') return
  const r = lireLocal(REPRISE_CLE, null)
  const ici_ = aReprendre(r) && !(ici.media && ici.id === r.id) && capacites && (capacites.modules.streaming || capacites.modules.lecteur) ? r : null
  const pc = capacites && capacites.modules.lecteur && lecteur && lecteur.id && lecteur.enPause && (lecteur.position || 0) > 5 && !surTelephone() ? lecteur : null
  const sig = [ici_ && ici_.id + '@' + ici_.position, pc && pc.id + '@' + Math.floor(pc.position || 0), prefs.sortie].join('|')
  if (!force && sig === repriseSignature) return
  repriseSignature = sig
  const carte = (x, sous, faire) => {
    const d = x.duree || 0
    const avance = d ? Math.min(100, Math.round(((x.position || 0) / d) * 100)) : 0
    return el('li', { class: 'reprise' },
      el('div', { class: 'reprise__image' }, vignette(x.id, 'reprise__vignette'), boutonLireSur(faire)),
      el('div', { class: 'reprise__textes' }, el('b', { texte: x.titre || '—' }), el('small', { texte: sous }),
        d ? el('span', { class: 'reprise__barre' }, el('i', { style: 'width:' + avance + '%' })) : null))
  }
  const lignes = []
  if (ici_) {
    lignes.push(carte(ici_, T('reprise.surTelephone', { position: duree(ici_.position) }), () => {
      const file = ici_.file && ici_.file.length ? ici_.file : [ici_]
      if (jouerIci()) return passerIci(ici_.id, ici_.position, ici_.rang, file)
      commande({ action: 'lire', ids: file.map((x) => x.id), depuis: ici_.id, position: ici_.position })
      ecrireLocal(REPRISE_CLE, null)
      majReprise(true)
    }))
  }
  if (pc) lignes.push(carte(pc, T('reprise.pcEnPause', { position: duree(pc.position || 0) }), () => (jouerIci() ? passerIci(pc.id, pc.position || 0, pc.rang - (pc.fileDebut || 0)) : commande({ action: 'pause' }))))
  remplir(c, ...(lignes.length ? [titreSection(T('reprise.titre')), el('ul', { class: 'liste-cartes' }, lignes)] : []))
}

/** « Sur le PC » : ses téléchargements, rips et encodages en cours, sur une ligne ; un toucher ouvre le détail. */
async function majActivitePc() {
  const c = $('#activitePc')
  if (!c || !capacites.modules.bibliotheque) return
  const a = await api('/api/v1/activite').catch(() => null)
  if (!a || !c.isConnected || (!a.enCours && !a.elements.length)) return remplir(c)
  remplir(c, el('button', { class: 'pc-tache', onclick: () => ouvrirPage((p) => remplir(p, el('h1', { class: 'titre-page', texte: T('activite.titre') }),
    a.enCours ? el('p', { class: 'discret', texte: T('activite.enCours', { n: a.enCours }) }) : null, el('ul', { class: 'liste-cartes' }, a.elements.slice(0, 30).map(ligneActivite)))) },
  icone('pc'), el('span', {}, el('b', { texte: a.enCours ? T('activite.enCours', { n: a.enCours }) : T('activite.titre') }), el('small', { texte: a.elements[0] ? a.elements[0].titre || '' : '' })), icone('droite')))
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
// La progression d'un média qui vient en entier : seulement pour celui qu'on attend (pas pour le suivant préparé).
let chargementAttendu = false
window.addEventListener('entube-chargement', (ev) => {
  if (!chargementAttendu) return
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
    chargementAttendu = true
    const b = await window.EntubePorte.enEntier(media.dataset.tunnel || media.src.replace(location.origin, '')).finally(() => { chargementAttendu = false })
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


// ── Les photos du téléphone vers le PC (décembre 2026) ────────────────────────────────────────────────
// On choisit des photos ; le PC les accepte ou les refuse (rien n'est envoyé avant) ; puis elles partent une à une
// et arrivent dans Images et photos, dans un dossier du jour.
function boutonPhotos() {
  if (!capacites || !capacites.modules.photos) return null
  return el('button', { class: 'pc-tache', onclick: choisirPhotos }, icone('telecharger'),
    el('span', {}, el('b', { texte: T('photos.envoyer') }), el('small', { texte: T('photos.envoyerAide') })), icone('droite'))
}

function choisirPhotos() {
  const choix = el('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true })
  choix.addEventListener('change', () => {
    const fichiers = Array.from(choix.files || []).slice(0, 500)
    choix.remove()
    if (fichiers.length) envoyerPhotos(fichiers)
  })
  document.body.append(choix)
  choix.click()
}

async function envoyerPhotos(fichiers) {
  const boite = el('div', { class: 'photos-envoi' })
  const dire = (texte, plus) => remplir(boite, el('p', { texte }), plus || null)
  ouvrirPage((c) => remplir(c, el('h1', { class: 'titre-page', texte: T('photos.titre') }), boite))
  const total = fichiers.reduce((s, f) => s + f.size, 0)
  dire(T('photos.demande', { n: fichiers.length, taille: (total / 1048576).toFixed(1) }))
  let id
  try {
    id = (await api('/api/v1/photos/demande', { methode: 'POST', corps: { fichiers: fichiers.map((f) => ({ nom: f.name || 'photo.jpg', taille: f.size })) } })).id
  } catch (e) {
    return dire(e.message || String(e))
  }
  // La réponse du PC : on la guette dix minutes au plus.
  const fin = Date.now() + 10 * 60 * 1000
  let s = { etat: 'attente' }
  while (s.etat === 'attente' && Date.now() < fin && boite.isConnected) {
    await new Promise((r) => setTimeout(r, 1500))
    s = await api('/api/v1/photos/demande/' + id).catch(() => s)
  }
  if (!boite.isConnected) return
  if (s.etat !== 'acceptee') return dire(T(s.etat === 'refusee' ? 'photos.refusees' : 'photos.expire'))
  let faites = 0
  const echecs = []
  for (let k = 0; k < fichiers.length; k++) {
    dire(T('photos.envoi', { k: k + 1, n: fichiers.length }), el('progress', { max: String(fichiers.length), value: String(k) }))
    try {
      const r = await fetch('/api/v1/photos/' + id + '/' + k, { method: 'POST', headers: { Authorization: 'Bearer ' + jeton, 'Content-Type': 'application/octet-stream' }, body: fichiers[k], cache: 'no-store' })
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).message || r.statusText)
      faites++
    } catch (e) {
      echecs.push(fichiers[k].name + ' : ' + (e.message || e))
    }
  }
  dire(T('photos.fini', { n: faites }), echecs.length ? el('ul', { class: 'discret' }, echecs.slice(0, 20).map((x) => el('li', { texte: x }))) : null)
  etat(T('photos.fini', { n: faites }), echecs.length === 0)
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
  // Réglages ▸ Qualité loin de la maison : un plafond, par Internet seulement.
  const plafond = chemin === 'distance' && prefs.qualite && prefs.qualite !== 'auto' ? Math.max(0, QUALITES.indexOf(prefs.qualite)) : QUALITES.length - 1
  // Démarrer vite (retour du 2 déc. : « très lent à démarrer ») : loin de la maison, le premier morceau vient en
  // basse qualité (deux fois plus léger), puis l'image remonte dès que la liaison le permet.
  let qualite = QUALITES[Math.min(plafond, QUALITES.indexOf(chemin === 'distance' ? 'basse' : 'source'))]
  // Le PC prépare ce premier morceau dès cette demande, à la position voulue.
  const d = await api('/api/v1/video/' + encodeURIComponent(id), { methode: 'POST', corps: { audio: audio || 0, qualite, position: position || 0 } })
  const abandonnee = () => signal && signal.aborted
  if (abandonnee()) return d
  const ms = new MSE()
  // ManagedMediaSource (iPhone) le demande ; AirPlay ne saurait de toute façon pas lire ces morceaux.
  media.disableRemotePlayback = true
  media.dataset.morceaux = '1'
  media.src = URL.createObjectURL(ms)
  await new Promise((ok) => ms.addEventListener('sourceopen', ok, { once: true }))
  // L'avance gardée : 45 s, réduite si le lecteur du téléphone se dit plein (« quota exceeded », retour du 3 déc.).
  let cible = 45
  let rapides = 0
  let demarrage = chemin === 'distance'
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
      if (marge < 1.4 && k > 0) { qualite = QUALITES[k - 1]; rapides = 0; demarrage = false; etat(T('ici.qualiteBaisse'), true) }
      // Au démarrage, un seul morceau rapide suffit pour remonter (on est parti exprès en basse qualité).
      else if (marge > (demarrage ? 2.5 : 3.5)) { if (++rapides >= (demarrage ? 1 : 4) && k < plafond) { qualite = QUALITES[k + 1]; rapides = 0 } }
      else { rapides = 0; demarrage = false }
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
  /**
   * Le lecteur du téléphone a une mémoire limitée (l'iPhone surtout) : on oublie ce qui est loin derrière la
   * lecture, et ce qu'un saut a laissé ailleurs dans le film. `serre` : il s'est dit plein, on ne garde presque rien.
   */
  const faireDeLaPlace = async (serre) => {
    const t = media.currentTime
    const derriere = serre ? 2 : 30
    const devant = cible + d.segment * 2
    const plages = []
    for (let i = 0; i < sb.buffered.length; i++) plages.push([sb.buffered.start(i), sb.buffered.end(i)])
    for (const [s, e] of plages) {
      const a = s, b = Math.min(e, t - derriere)
      if (b - a > 0.5) { await attendreSb(); sb.remove(a, b); await attendreSb() }
      if (s > t + devant) { await attendreSb(); sb.remove(s, e); await attendreSb() }
    }
  }
  const ajouter = async (o) => {
    await attendreSb()
    // Une autre qualité peut changer le profil de l'image : le lecteur en est prévenu.
    const t = 'video/mp4; codecs="' + codecsDe(o) + '"'
    if (t !== type && sb.changeType) { try { sb.changeType(t); type = t } catch (e) { /* même famille : ignoré */ } }
    try {
      sb.appendBuffer(o)
    } catch (e) {
      // Plein : on fait de la place derrière et l'on réessaie une fois. Si la mémoire ne tient que la suite du
      // film, le morceau attend que la lecture avance (`false`) — l'avance gardée est réduite, rien ne s'affiche.
      if (!e || e.name !== 'QuotaExceededError') throw e
      cible = Math.max(d.segment * 2, Math.floor(cible / 2))
      await faireDeLaPlace(true)
      try { sb.appendBuffer(o) } catch (e2) { if (e2 && e2.name === 'QuotaExceededError') return false; throw e2 }
    }
    await attendreSb()
    return true
  }
  // Le tout premier morceau : la mémoire est vide, il passe ; sinon le lecteur ne sait rien lire.
  if (!(await ajouter(premierMorceau))) throw new Error(T('ici.morceauEchec'))
  etat(T('connecte'), true)
  suivant++
  if (position > 0) media.currentTime = position
  let enCours = false
  let generation = 0
  // Un morceau venu alors que le lecteur était plein : gardé pour quand la lecture aura avancé.
  let garde = null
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
      while (g === generation && avance() < cible && suivant < d.morceaux) {
        const o = garde && garde.n === suivant ? garde.o : await (attente || charger(suivant))
        garde = null
        attente = null
        if (g !== generation || abandonnee()) break
        suivant++
        // Le suivant se demande déjà, pendant qu'on place celui-ci.
        if (suivant < d.morceaux && avance() + d.segment < cible) attente = charger(suivant)
        await faireDeLaPlace(false)
        if (!(await ajouter(o))) {
          suivant--
          garde = { n: suivant, o }
          break
        }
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

/** Une rangée de pastilles de filtre : une icône, et un mot quand il y a la place (♡ et ↓ : l'icône seule). */
function puces(rayons, actif, choisir, prefixe = 'rayon.') {
  return el('div', { class: 'puces puces--filtre', role: 'tablist' }, rayons.map(([r, ic, seule]) => el('button', { class: 'puce' + (seule ? ' puce--ronde' : ''), role: 'tab', 'aria-selected': String(actif === r), 'aria-label': T(prefixe + r), onclick: () => choisir(r) },
    icone(ic), seule ? null : el('span', { texte: T(prefixe + r) }))))
}
/** Un bouton de l'en-tête propre à la vue (⤨ dans Musique, + dans Sharo). */
const boutonTete = (ic, nom, faire) => el('button', { class: 'tete__bouton tete__bouton--nu', 'aria-label': nom, title: nom, onclick: faire }, icone(ic))

let rayonMusique = 'albums'
async function vueMusique() {
  const vue = $('#vue')
  const rayons = [['artistes', 'personne'], ['albums', 'album'], ['titres', 'musique'], ['favoris', 'coeur', true], ...(capacites.modules.streaming || HL.liste.length ? [['horsLigne', 'telecharger', true]] : [])]
  if (!rayons.some((r) => r[0] === rayonMusique)) rayonMusique = 'albums'
  const corps = el('div', {}, squelette(6))
  remplir(vue, puces(rayons, rayonMusique, (r) => { rayonMusique = r; vueMusique() }), corps)
  if (peutLire()) actionsVue(boutonTete('aleatoire', T('musique.hasard'), toutAuHasard))
  try {
    if (rayonMusique === 'artistes') {
      const l = await api('/api/v1/artistes')
      remplir(corps, l.length ? el('ul', { class: 'liste' }, l.map((a) => el('li', {}, el('button', { class: 'ligne', onclick: () => ouvrirArtiste(a.nom) },
        vignette(a.vignette, 'vignette vignette--ronde'),
        el('span', {}, el('b', { texte: a.nom }), el('small', { texte: T('artiste.nombres', { albums: a.albums, titres: a.titres }) })))))) : el('p', { class: 'discret', texte: T('biblio.aucun') }))
    } else if (rayonMusique === 'albums') {
      const l = await api('/api/v1/albums')
      remplir(corps, l.length ? el('div', { class: 'grille' }, l.map(tuileAlbum)) : el('p', { class: 'discret', texte: T('biblio.aucun') }))
    } else if (rayonMusique === 'favoris') {
      const r = await api('/api/v1/raccourcis')
      const l = (r.favoris || []).filter((x) => x.genre !== 'video')
      remplir(corps, l.length ? el('ul', { class: 'liste' }, l.map((e) => ligne(e, l))) : el('p', { class: 'discret', texte: T('rayon.favorisVide') }))
    } else if (rayonMusique === 'horsLigne') {
      corps.className = 'hors-ligne'
      await rendreHorsLigne(corps, 'audio')
    } else await listeTitres(corps, 'audio')
  } catch (e) {
    remplir(corps)
    erreurVue(e, corps)
  }
}
/** ⤨ : une page de morceaux prise au hasard dans la bibliothèque, mélangée, lue là où joue EnTube. */
async function toutAuHasard() {
  try {
    const p0 = await api('/api/v1/bibliotheque?genre=audio&page=0')
    const pages = Math.max(1, Math.ceil(p0.total / p0.taille))
    const p = pages > 1 ? await api('/api/v1/bibliotheque?genre=audio&page=' + Math.floor(Math.random() * pages)) : p0
    connaitre(p.elements)
    await melanger(p.elements.map((x) => x.id))
  } catch (e) { etat(e.message, false) }
}

let rayonVideos = 'tout'
async function vueVideos() {
  const vue = $('#vue')
  const rayons = [['tout', 'film'], ['film', 'film'], ['serie', 'serie'], ['clip', 'clip'], ...(capacites.modules.streaming || HL.liste.length ? [['horsLigne', 'telecharger', true]] : [])]
  if (!rayons.some((r) => r[0] === rayonVideos)) rayonVideos = 'tout'
  const corps = el('div', {}, squelette(4))
  remplir(vue, puces(rayons, rayonVideos, (r) => { rayonVideos = r; vueVideos() }), corps)
  try {
    if (rayonVideos === 'horsLigne') {
      corps.className = 'hors-ligne'
      await rendreHorsLigne(corps, 'video')
    } else await listeTitres(corps, 'video', rayonVideos === 'tout' ? null : rayonVideos)
  } catch (e) {
    remplir(corps)
    erreurVue(e, corps)
  }
}

/** Les titres (en lignes) ou les vidéos (en jaquettes), par pages de 60 ; `categorie` : un rayon des vidéos. */
async function listeTitres(corps, genre, categorie) {
  let numero = 0
  const video = genre === 'video'
  const total = el('p', { class: 'discret', role: 'status' })
  const liste = el(video ? 'div' : 'ul', { class: video ? 'grille grille--video' : 'liste' })
  const plus = el('button', { class: 'bouton', hidden: true, texte: T('biblio.plus') })
  const tous = []
  remplir(corps, total, liste, el('p', {}, plus))
  async function suite() {
    const p = await api('/api/v1/bibliotheque?genre=' + genre + '&page=' + numero + (categorie ? '&categorie=' + categorie : ''))
    total.textContent = p.total ? T('biblio.total', { n: p.total }) : T('biblio.aucun')
    tous.push(...p.elements)
    // Un film se lit seul (sa page s'ouvre au toucher) ; un morceau, avec ceux qui suivent.
    for (const e of p.elements) liste.append(video ? tuileTitre(e, null) : ligne(e, null))
    plus.hidden = (numero + 1) * p.taille >= p.total
  }
  plus.addEventListener('click', () => { numero++; suite().catch((e) => erreurVue(e, corps)) })
  await suite()
}

let recherche = ''
let rayonRecherche = 'tout'
let minuterie = null
function vueRechercher() {
  const vue = $('#vue')
  const champ = el('input', { class: 'champ champ--recherche', type: 'search', placeholder: T('biblio.chercher'), value: recherche, 'aria-label': T('biblio.chercher'), enterkeyhint: 'search' })
  const resultats = el('div')
  const chercher = async () => {
    recherche = champ.value
    if (recherche.trim().length < 2) return remplir(resultats)
    remplir(resultats, squelette(4))
    try {
      // La recherche unifiée (MOBILE-UI-03) : le meilleur résultat d'abord, puis artistes, personnes et titres.
      const r = await api('/api/v1/recherche?q=' + encodeURIComponent(recherche))
      const elements = r.elements.filter((e) => rayonRecherche === 'tout' || rayonRecherche === 'personnes' ? true : e.genre === (rayonRecherche === 'videos' ? 'video' : 'audio'))
      const artistes = rayonRecherche === 'tout' || rayonRecherche === 'musique' ? r.artistes : []
      const personnes = rayonRecherche === 'tout' || rayonRecherche === 'personnes' ? r.personnes : []
      remplir(resultats)
      const meilleur = artistes[0]
        ? el('div', { class: 'meilleur', role: 'button', tabindex: '0', onclick: () => ouvrirArtiste(artistes[0].nom) },
          el('span', { class: 'meilleur__image', texte: (artistes[0].nom || '?').slice(0, 1).toUpperCase() }),
          el('span', { class: 'meilleur__textes' }, el('b', { texte: artistes[0].nom }), el('small', { texte: T('recherche.artisteTitres', { n: artistes[0].titres }) })),
          peutLire() ? el('button', { class: 'meilleur__lire', 'aria-label': T('album.lecture'), onclick: (ev) => { ev.stopPropagation(); avantAttente(); api('/api/v1/artiste?nom=' + encodeURIComponent(artistes[0].nom)).then((a) => { connaitre(a.titres); lire(a.titres.map((x) => x.id)) }).catch((x) => etat(x.message, false)) } }, icone('lecture')) : null)
        : null
      if (meilleur && rayonRecherche !== 'personnes') resultats.append(meilleur)
      if (artistes.length > 1) resultats.append(titreSection(T('recherche.artistes')), el('div', { class: 'puces' }, artistes.slice(1).map((a) => el('button', { class: 'puce', onclick: () => ouvrirArtiste(a.nom) }, a.nom + ' · ' + a.titres))))
      if (personnes.length) resultats.append(titreSection(T('recherche.personnes')), el('div', { class: 'puces' }, personnes.map((p) => el('button', { class: 'puce', onclick: () => ouvrirPersonne(p.wikidata) }, p.nom))))
      if (rayonRecherche !== 'personnes') resultats.append(titreSection(T('recherche.titres')), elements.length ? el('ul', { class: 'liste' }, elements.map((e) => ligne(e, null))) : el('p', { class: 'discret', texte: T('biblio.aucun') }))
    } catch (e) {
      remplir(resultats)
      erreurVue(e, resultats)
    }
  }
  const rayons = [['tout', 'rechercher'], ['musique', 'musique'], ['videos', 'film'], ['personnes', 'personne']]
  const barre = () => puces(rayons, rayonRecherche, (x) => { rayonRecherche = x; barreEl.replaceWith(barreEl = barre()); chercher() })
  let barreEl = barre()
  remplir(vue, champ, barreEl, resultats)
  champ.addEventListener('input', () => {
    clearTimeout(minuterie)
    // Recherche différée : une requête quand on s'arrête de taper.
    minuterie = setTimeout(chercher, 300)
  })
  if (recherche) chercher()
  setTimeout(() => champ.focus(), 50)
}

/**
 * Réglages (maquette v2) : une page posée par-dessus, ouverte par l'engrenage (sa pastille dit l'état de la
 * liaison). Trois groupes courts — la liaison, la lecture, l'appareil — ; chaque ligne ouvre son détail.
 */
function ouvrirReglages() {
  fermerFeuille()
  fermerLecteur()
  ouvrirPage(rendreReglages)
}
const ligneReglage = (ic, couleur, texte, detail, faire, fin) => el(faire ? 'button' : 'div', { class: 'reglage', onclick: faire || null },
  el('span', { class: 'reglage__ic', style: '--c:' + couleur }, icone(ic)),
  el('span', { class: 'reglage__texte' }, el('b', { texte }), detail ? el('small', { texte: detail }) : null),
  fin === undefined ? icone('droite') : fin)
const pageReglage = (titre, ...cartes) => ouvrirPage((c) => { remplir(c, el('h1', { class: 'titre-page', texte: titre }), ...cartes.map((f) => (typeof f === 'function' ? f() : f))); remplirChemin() })
function rendreReglages(c) {
  const a = capacites.appareil
  const theme = prefs.theme || 'pc'
  const segment = el('span', { class: 'segment', role: 'radiogroup', 'aria-label': T('reglages.apparence') }, ['pc', 'clair', 'sombre'].map((t) => el('button', { role: 'radio', 'aria-checked': String(theme === t), onclick: (ev) => { ev.stopPropagation(); prefs.theme = t; garderPrefs(); appliquerApparence(); rendreReglages(c) }, texte: T('reglages.theme.' + t) })))
  const style = navigationMolette() ? 'molette' : styleNormal()
  const segmentStyle = el('span', { class: 'segment', role: 'radiogroup', 'aria-label': T('reglages.style') }, ['classique', 'molette', 'verre'].map((s) => el('button', { role: 'radio', 'aria-checked': String(style === s), onclick: (ev) => { ev.stopPropagation(); choisirNavigation(s); rendreReglages(c) }, texte: T('reglages.style.' + s) })))
  const qualite = prefs.qualite || 'auto'
  const oublier = async () => {
    if (!confirm(T('reglages.oublierConfirmer'))) return
    await api('/api/v1/oublier', { methode: 'POST', corps: {} }).catch(() => null)
    oublierLocalement(null)
  }
  remplir(c,
    el('h1', { class: 'titre-page', texte: T('nav.reglages') }),
    window.isSecureContext ? null : el('p', { class: 'note', texte: T('reglages.http') }),
    carteHttps(),
    el('div', { class: 'groupe-reglages' },
      ligneReglage('lien', 'var(--ok)', T('connexion.titre'), T(liaisonOk === false ? 'reconnexion' : window.EntubePorte ? 'reglages.parInternet' : 'reglages.reseauLocal'), () => pageReglage(T('connexion.titre'), carteConnexion, carteDisponibilite)),
      ligneReglage('cle', '#0ea5e9', T('reglages.droitsTitre'), a.nom, () => pageReglage(T('reglages.droitsTitre'), el('div', { class: 'carte' }, el('b', { texte: a.nom }), el('p', { class: 'discret', texte: T('reglages.droits', { droits: a.scopes.map((s) => T('droit.' + s.replace('.', '_'))).join(', ') }) }))))),
    el('div', { class: 'groupe-reglages' },
      ligneReglage('soleil', '#7c3aed', T('reglages.apparence'), null, null, segment),
      ligneReglage('molette', '#64748b', T('reglages.style'), null, null, segmentStyle),
      capacites.modules.streaming ? ligneReglage('film', 'var(--accent)', T('reglages.qualite'), T('reglages.qualite.' + qualite), () => pageReglage(T('reglages.qualite'), choixQualite)) : null,
      capacites.modules.streaming ? ligneReglage('musique', '#16a34a', T('reglages.sansBlanc'), prefs.sansBlanc ? T('reglages.sansBlancGarde', { s: texteSilence(prefs.silenceGarde) }) : T('reglages.sansBlancNon'), () => pageReglage(T('reglages.sansBlanc'), choixSansBlanc)) : null,
      ligneReglage('telecharger', '#0ea5e9', T('reglages.telechargements'), T('horsLigne.resume', { n: HL.liste.length, taille: octets(HL.liste.reduce((n, e) => n + (e.taille || 0), 0)) }), () => pageReglage(T('reglages.telechargements'), () => { const d = el('div', { class: 'hors-ligne' }); rendreHorsLigne(d); return d })),
      capacites.modules.sharo ? ligneReglage('cloche', '#e11d48', T('alertes.titre'), null, () => pageReglage(T('alertes.titre'), carteAlertes)) : null,
      ligneReglage('disque', '#f59e0b', T('donnees.titre'), null, () => pageReglage(T('donnees.titre'), carteDonnees))),
    el('div', { class: 'groupe-reglages' },
      installee() ? null : ligneReglage('installer', '#475569', T('installer.titre'), null, () => pageReglage(T('installer.titre'), carteInstallation)),
      ligneReglage('info', '#475569', T('reglages.diagnostic'), null, () => pageReglage(T('reglages.diagnostic'), carteDiagnostic)),
      ligneReglage('fermer', 'var(--danger)', T('reglages.oublier'), null, oublier, null)))
}
/** « Qualité loin de la maison » : le plafond des films en morceaux quand la liaison passe par Internet (4G). */
function choixQualite() {
  const choix = (q) => el('button', { class: 'appareil', 'aria-current': (prefs.qualite || 'auto') === q ? 'true' : null, onclick: () => { prefs.qualite = q; garderPrefs(); history.back() } },
    el('span', {}, T('reglages.qualite.' + q), el('small', { texte: T('reglages.qualiteDetail.' + q) })), (prefs.qualite || 'auto') === q ? icone('coche') : null)
  return el('div', {}, el('p', { class: 'discret', texte: T('reglages.qualiteAide') }), el('div', { class: 'liste-choix' }, ['auto', 'haute', 'moyenne', 'basse'].map(choix)))
}
/** « 0,5 s », ou « aucun » : le silence gardé entre deux morceaux. */
const texteSilence = (x) => (Number(x) > 0 ? String(x).replace('.', ',') + ' s' : T('reglages.silenceAucun'))
/**
 * « Lecture sans blanc » (demande du 2 déc.) : sur ce téléphone, le silence de fin et de début des morceaux se saute,
 * en gardant celui qu'on choisit ; non : le silence des fichiers est gardé tel quel. Le suivant se prépare d'avance
 * dans tous les cas.
 */
function choixSansBlanc() {
  const actuel = prefs.sansBlanc ? Number(prefs.silenceGarde ?? 0.5) : null
  const choix = (v) => el('button', { class: 'appareil', 'aria-current': actuel === v ? 'true' : null, onclick: () => { prefs.sansBlanc = v !== null; if (v !== null) prefs.silenceGarde = v; garderPrefs(); history.back() } },
    el('span', {}, v === null ? T('reglages.sansBlancNon') : T('reglages.sansBlancGarde', { s: texteSilence(v) }), v === null ? el('small', { texte: T('reglages.sansBlancNonDetail') }) : null), actuel === v ? icone('coche') : null)
  return el('div', {}, el('p', { class: 'discret', texte: T('reglages.sansBlancAide') }), el('div', { class: 'liste-choix' }, [null, 0, 0.5, 1, 2].map(choix)))
}
/** Le diagnostic à copier (sans aucun secret), et le test de rapidité de la liaison. */
function carteDiagnostic() {
  const pre = el('pre', { class: 'diagnostic', texte: T('chargement') })
  const resultat = el('p', { class: 'discret', role: 'status' })
  texteDiagnostic([]).then((t) => { pre.textContent = t })
  return el('div', { class: 'carte' }, el('p', { class: 'discret', texte: T('reglages.diagnosticAide') }), pre,
    el('div', { class: 'rangee' }, el('button', { class: 'bouton bouton--doux', texte: T('reglages.copier'), onclick: async () => {
      try { await navigator.clipboard.writeText(pre.textContent); resultat.textContent = T('connexion.diagnosticCopie') } catch (e) { resultat.textContent = T('reglages.copierManuel') }
    } })), resultat)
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
  // Le diagnostic à copier a sa ligne dans Réglages (une seule place, maquette v2).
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
    el('div', { class: 'rangee' }, tester, reconnecter), resultat)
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
  const autoFav = el('input', { type: 'checkbox' })
  autoFav.checked = prefs.autoFavoris
  autoFav.addEventListener('change', () => { prefs.autoFavoris = autoFav.checked; garderPrefs(); synchroniserAuto() })
  const autoRec = el('input', { type: 'checkbox' })
  autoRec.checked = prefs.autoRecents
  autoRec.addEventListener('change', () => { prefs.autoRecents = autoRec.checked; garderPrefs(); synchroniserAuto() })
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
    el('b', { class: 'sous-titre-carte', texte: T('auto.titre') }),
    el('label', { class: 'rangee' }, autoFav, el('span', { texte: T('auto.favoris') })),
    el('label', { class: 'rangee' }, autoRec, el('span', { texte: T('auto.recents') })),
    el('p', { class: 'discret', texte: T('auto.aide') }),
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

// ── L'application installée (§ 19.2) ──
// Chrome (Android) propose l'installation quand la page le permet : on garde l'invitation pour un bouton.
let invitation = null
window.addEventListener('beforeinstallprompt', (ev) => {
  ev.preventDefault()
  invitation = ev
  if (pile.length) montrerPage()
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
    c.append(el('p', {}, el('button', { class: 'bouton bouton--plein', texte: T('installer.bouton'), onclick: async () => { invitation.prompt(); await invitation.userChoice.catch(() => null); invitation = null; if (pile.length) montrerPage() } })))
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
  if (visio) return fermerPhoto(true)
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
/** Une action en icône : un rond, son nom court dessous ; `long` : le nom complet (lecteur d'écran). */
function action(icon, court, long, onclick, principale) {
  return el('button', { class: 'action' + (principale ? ' action--plein' : ''), 'aria-label': long, onclick }, el('span', { class: 'action__rond' }, icone(icon)), el('span', { class: 'action__nom', texte: court }))
}

async function rendreAlbum(c, artiste, nom) {
  const titres = await titresAlbum(artiste, nom)
  const ids = titres.map((x) => x.id)
  const premier = titres.find((x) => x.vignette)
  const total = titres.reduce((s, x) => s + (x.duree || 0), 0)
  const plusieursDisques = new Set(titres.map((x) => x.disque || 0)).size > 1
  remplir(c, ...[
    // La pochette porte ▶ (tout l'album) et ⤨ (au hasard) : pas de boutons « Lecture » en dessous.
    el('div', { class: 'album-tete' },
      el('div', { class: 'album-tete__cadre' }, vignette(premier ? premier.id : null, 'album-tete__image'),
        ids.length && peutLire() ? boutonLireSur(() => lire(ids), true) : null, ids.length && peutLire() ? boutonMelangeSur(() => melanger(ids)) : null),
      el('div', { class: 'album-tete__textes' },
        el('h1', { class: 'album-tete__titre', texte: nom }),
        el('button', { class: 'lien album-tete__artiste', onclick: () => ouvrirArtiste(artiste), texte: artiste }),
        el('p', { class: 'discret', texte: [titres[0] && titres[0].annee, T('album.duree', { n: titres.length, duree: duree(total) })].filter(Boolean).join(' · ') }),
        titres.some((x) => surCeTelephone(x.id)) ? el('p', { class: 'album-tete__ici' }, marqueIci(), T('album.nIci', { n: titres.filter((x) => surCeTelephone(x.id)).length })) : null)),
    actionsDe({ type: 'album', artiste, album: nom }, titres),
    el('ol', { class: 'pistes' }, titres.map((x, i) => el('li', {}, appuiLong(el('button', { class: 'piste', 'data-id': x.id, onclick: () => (peutLire() ? lire(ids, x.id) : ouvrirFiche(x.id)) },
      el('span', { class: 'piste__num', texte: (plusieursDisques && x.disque ? x.disque + '-' : '') + (x.piste || i + 1) }),
      el('span', { class: 'piste__titre' }, el('b', { texte: x.titre || '—' }), x.artiste && x.artiste !== artiste ? el('small', { texte: x.artiste }) : null),
      surCeTelephone(x.id) ? marqueIci() : null,
      el('span', { class: 'piste__duree', texte: duree(x.duree) })), () => ouvrirActions({ type: 'titre', ...x, album: x.album || nom })),
    el('button', { class: 'plus', 'aria-label': T('actions.titre'), onclick: () => ouvrirActions({ type: 'titre', ...x, album: x.album || nom }) }, icone('plus')))))].filter(Boolean))
  majEnLecture()
}

/**
 * Les actions d'un titre, d'un film ou d'un album — une seule liste (maquette v2) : la rangée d'icônes d'une page
 * et la feuille d'actions (⋯, appui long) en montrent les mêmes. `titres` : ceux d'un album, s'ils sont déjà lus.
 */
function listeActions(cible, titres) {
  const album = cible.type === 'album'
  const m = capacites.modules
  const ids = () => (album ? (titres ? Promise.resolve(titres) : titresAlbum(cible.artiste, cible.album)).then((l) => l.map((x) => x.id)) : Promise.resolve([cible.id]))
  const fait = (texte) => { fermerFeuille(); etat(texte, true) }
  const echec = (x) => etat(x.message, false)
  const l = []
  if (peutLire() || surTelephone()) {
    l.push({ ic: 'ensuite', texte: T('actions.ensuite'), faire: () => ids().then((x) => ajouterFile(x, true)).then(() => fait(T('actions.ensuiteFait')), echec) })
    l.push({ ic: 'file', texte: T('actions.fin'), faire: () => ids().then((x) => ajouterFile(x)).then(() => fait(T('fiche.ajoute')), echec) })
  }
  if (m.streaming && album) {
    // Garder sur le téléphone : ses titres maintenant, et ceux qui s'y ajouteront (synchronisation).
    const oui = estGarde(cible.artiste, cible.album)
    l.push({ ic: 'telecharger', texte: T(oui ? 'album.garde' : 'actions.garder'), long: T(oui ? 'garder.arreter' : 'garder.commencer'), presse: oui, faire: async () => {
      if (estGarde(cible.artiste, cible.album)) await arreterGarde(cible.artiste, cible.album)
      else {
        const t = titres || (await titresAlbum(cible.artiste, cible.album))
        if (await demanderIci(t.map((x) => ({ ...x, album: x.album || cible.album })))) ecrireLocal(GARDES_CLE, [...gardes(), { artiste: cible.artiste, album: cible.album }])
      }
      fait(T(estGarde(cible.artiste, cible.album) ? 'horsLigne.lance' : 'garder.arrete'))
      if (pile.length) montrerPage()
    } })
  } else if (m.streaming && !album && cible.genre !== 'video' && !HL.liste.some((x) => x.id === cible.id)) {
    l.push({ ic: 'telecharger', texte: T('actions.garder'), faire: async () => { if (await demanderIci([{ id: cible.id, titre: cible.titre, artiste: cible.artiste, album: cible.album, piste: cible.piste, duree: cible.duree, vignette: cible.vignette }])) fait(T('horsLigne.lance')) } })
  }
  // Déjà sur ce téléphone (le titre, ou des titres de l'album) : l'en retirer.
  if (album ? copiesAlbum(cible.artiste, cible.album).length > 0 : surCeTelephone(cible.id)) {
    l.push({ ic: 'corbeille', texte: T('actions.retirerIci'), faire: async () => { fermerFeuille(); await retirerDuTelephone(cible) } })
  }
  if (!album && m.edition) l.push({ ic: 'coeur', texte: T('fiche.favori'), faire: () => api('/api/v1/favori/' + encodeURIComponent(cible.id), { methode: 'POST', corps: {} }).then(() => fait(T('fiche.favoriFait')), echec) })
  // Sharo partage un album ou un artiste : pour un morceau, son album.
  const albumDe = album ? cible.album : cible.genre !== 'video' ? cible.album : null
  const artisteDe = album ? cible.artiste : cible.albumArtiste || cible.artiste
  if (m.partages && albumDe && artisteDe) l.push({ ic: 'partager', texte: T(album ? 'album.partager' : 'actions.partagerAlbum'), ligne: true, faire: () => { fermerFeuille(); ouvrirPage((p) => rendrePartagerSharo(p, { genre: 'album', artiste: artisteDe, album: albumDe })) } })
  return l
}
/** La rangée d'icônes d'une page (album, film, morceau) : les actions de la feuille, sans les liens. */
function actionsDe(cible, titres) {
  const l = listeActions(cible, titres)
  return l.length ? el('div', { class: 'actions' }, l.map((a) => { const b = action(a.ic, a.texte, a.long || a.texte, a.faire); if (a.presse !== undefined) b.setAttribute('aria-pressed', String(a.presse)); return b })) : null
}
/** La feuille d'actions (maquette v2), ouverte par ⋯ sur une ligne ou un appui long sur une pochette. */
const ouvrirActions = (cible) => ouvrirFeuille('actions', cible)
function majActions(cible) {
  const album = cible.type === 'album'
  const l = listeActions(cible)
  const liens = []
  if (!album && cible.genre !== 'video' && cible.album) liens.push({ ic: 'album', texte: T('actions.allerAlbum'), faire: () => { fermerFeuille(); ouvrirAlbum(cible.albumArtiste || cible.artiste, cible.album) } })
  if ((album || cible.genre !== 'video') && (cible.albumArtiste || cible.artiste)) liens.push({ ic: 'personne', texte: T('actions.allerArtiste'), faire: () => { fermerFeuille(); ouvrirArtiste(album ? cible.artiste : cible.albumArtiste || cible.artiste) } })
  if (!album) liens.push({ ic: 'info', texte: T(capacites.modules.edition ? 'actions.ficheModifier' : 'actions.fiche'), faire: () => { fermerFeuille(); ouvrirFiche(cible.id) } })
  const image = album ? el('span', { class: 'menu-tete__image' }) : vignette(cible.vignette ? cible.id : null, 'menu-tete__image')
  if (album) titresAlbum(cible.artiste, cible.album).then((t) => { const p = t.find((x) => x.vignette); if (p) image.replaceWith(vignette(p.id, 'menu-tete__image')) }).catch(() => null)
  remplir(L.feuilleContenu,
    el('div', { class: 'menu-tete' }, image, el('span', {}, el('b', { texte: album ? cible.album : cible.titre || '—' }), el('small', { texte: album ? cible.artiste : [cible.artiste, cible.album, cible.duree ? duree(cible.duree) : null].filter(Boolean).join(' · ') }))),
    l.filter((a) => !a.ligne).length ? el('div', { class: 'menu-grille' }, l.filter((a) => !a.ligne).map((a) => { const b = action(a.ic, a.texte, a.long || a.texte, a.faire); if (a.presse !== undefined) b.setAttribute('aria-pressed', String(a.presse)); return b })) : null,
    ...[...l.filter((a) => a.ligne), ...liens].map((a) => el('button', { class: 'menu-ligne', onclick: a.faire }, icone(a.ic), el('span', { texte: a.texte }))))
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
  connaitre(a.titres)
  remplir(c, ...[
    el('div', { class: 'artiste-tete' },
      el('div', { class: 'artiste-tete__cadre' }, f && f.photo ? el('img', { class: 'artiste-tete__image', src: f.photo.image, alt: '' }) : vignette(albums[0] && albums[0].vignette, 'artiste-tete__image'),
        ids.length && peutLire() ? boutonLireSur(() => lire(ids), true) : null, ids.length && peutLire() ? boutonMelangeSur(() => melanger(ids)) : null),
      el('h1', { class: 'artiste-tete__nom', texte: (f && f.nom) || a.nom }),
      f ? el('p', { class: 'discret', texte: [f.zone, f.debut ? f.debut + (f.fin ? '–' + f.fin : '') : null, (f.genres || []).slice(0, 3).join(', ')].filter(Boolean).join(' · ') }) : null),
    capacites.modules.partages ? el('div', { class: 'actions' }, action('partager', T('album.partager'), T('sharo.partager'), () => ouvrirPage((p) => rendrePartagerSharo(p, { genre: 'artiste', artiste: a.nom })))) : null].filter(Boolean))
  if (albums.length) c.append(titreSection(T('artiste.albums')), el('div', { class: 'carrousel' }, albums.map(tuileAlbum)))
  if (a.titres.length) c.append(titreSection(T('artiste.titres') + ' · ' + a.titres.length), el('ul', { class: 'liste' }, a.titres.slice(0, 50).map((e) => ligne(e, a.titres))))
  if (f) {
    if (f.description) c.append(titreSection(T('artiste.apropos')), el('p', { texte: f.description }))
    c.append(bio(f.bio) || '')
    const noms = (l) => el('div', { class: 'puces' }, l.map((m) => el('span', { class: 'puce puce--fixe', texte: m.nom + (m.debut ? ' · ' + m.debut + (m.fin ? '–' + m.fin : '') : '') })))
    if ((f.membres || []).length) c.append(titreSection(T('artiste.membres')), noms(f.membres))
    if ((f.groupes || []).length) c.append(titreSection(T('artiste.groupes')), noms(f.groupes))
    if ((f.clips || []).length) c.append(titreSection(T('artiste.clips')), el('ul', { class: 'credits' }, f.clips.slice(0, 12).map((x) => el('li', {}, el('a', { href: x.url, target: '_blank', rel: 'noopener noreferrer', texte: (x.annee ? x.annee + ' · ' : '') + x.titre })))))
    c.append(el('p', { class: 'discret', texte: T('fiche.source', { source: f.source || 'MusicBrainz', licence: 'CC0' }) }))
  } else c.append(el('p', { class: 'discret', texte: T('artiste.nonIdentifie') }))
  majEnLecture()
}

/**
 * La page d'un morceau ou d'un film (maquette v2) : la grande image porte ▶ (et la reprise, pour un film commencé
 * sur ce téléphone) ; dessous, le titre, la rangée d'actions, le résumé sur trois lignes et la distribution.
 */
async function rendreFiche(c, id) {
  const e = await api('/api/v1/element/' + encodeURIComponent(id))
  if (e && e.titre) connaitre([{ ...e, id }])
  const video = e.genre === 'video'
  const info = el('p', { class: 'discret', role: 'status' })
  const r = lireLocal(REPRISE_CLE, null)
  const reprise = r && r.id === id && aReprendre(r) ? r : null
  const lirePeut = e.disponible && (capacites.modules.lecteur || (jouerIci() && (e.lisibleIci || (e.enMorceaux && MSE))))
  const lireLa = () => {
    if (jouerIci()) {
      passerIci(id, reprise ? reprise.position : 0, 0, [{ id, titre: e.titre, artiste: e.artiste, genre: e.genre }])
      if (video) ouvrirLecteur()
    } else commande({ action: 'lire', ids: [id], position: reprise ? reprise.position : null }).then(() => { info.textContent = T('fiche.lance') })
  }
  const o = e.oeuvre
  const artiste = e.artiste && !video ? el('button', { class: 'lien', onclick: () => ouvrirArtiste(e.artiste), texte: e.artiste }) : null
  await listeHorsLigne()
  const cible = { type: 'titre', ...e, id }
  const actions = listeActions(cible)
  // Un film lisible sur le téléphone peut aussi s'y garder (le menu d'une ligne ne le sait pas d'avance).
  if (video && capacites.modules.streaming && e.lisibleIci && e.disponible && !HL.liste.some((x) => x.id === id)) actions.splice(2, 0, { ic: 'telecharger', texte: T('actions.garder'), faire: async () => { if (await demanderIci([{ id, titre: e.titre, artiste: e.artiste, album: e.album, duree: e.duree, vignette: e.vignette, genre: 'video' }])) info.textContent = T('horsLigne.lance') } })
  if (capacites.modules.edition) actions.push({ ic: 'crayon', texte: T('fiche.modifierCourt'), faire: () => formulaireInfos(c, id, e, info) })
  const credits = (o && o.credits) || []
  remplir(c, ...[
    el('div', { class: 'fiche-tete' + (video ? ' fiche-tete--video' : '') },
      vignette(e.vignette ? e.id : null, 'fiche-tete__image'),
      lirePeut ? boutonLireSur(lireLa, true) : null,
      reprise ? el('span', { class: 'fiche-tete__reprise' }, duree(reprise.position), reprise.duree ? el('i', {}, el('i', { style: 'width:' + Math.round((reprise.position / reprise.duree) * 100) + '%' })) : null) : null),
    el('div', { class: 'fiche-titre' }, el('h1', { texte: (o && o.titre) || e.titre || '—' }),
      el('p', { class: 'discret' }, artiste, artiste ? ' · ' : '', [video ? null : e.album, (o && o.annee) || e.annee, e.duree ? duree(e.duree) : null, o && (o.genres || []).length ? o.genres.slice(0, 2).join(', ') : null].filter(Boolean).join(' · '))),
    !e.disponible ? el('p', { class: 'note', texte: T('fiche.absent') }) : null,
    actions.length ? el('div', { class: 'actions' }, actions.map((a) => { const b = action(a.ic, a.texte, a.long || a.texte, a.faire); if (a.presse !== undefined) b.setAttribute('aria-pressed', String(a.presse)); return b })) : null,
    info,
    o && o.description ? el('p', { class: 'resume', texte: o.description, onclick: (ev) => ev.currentTarget.classList.toggle('ouvert') }) : null,
    credits.length ? titreSection(T(video ? 'fiche.distribution' : 'fiche.equipe')) : null,
    credits.length ? el('div', { class: 'visages' }, credits.map((x) => el(x.personne ? 'button' : 'span', { class: 'visage', onclick: x.personne ? () => ouvrirPersonne(x.personne) : null },
      el('span', { class: 'visage__rond', texte: (x.nom || '?').split(/\s+/).map((m) => m[0]).slice(0, 2).join('').toUpperCase() }),
      el('b', { texte: x.nom || '—' }), el('small', { texte: x.personnage || T('role.' + x.role) })))) : null,
    o ? el('p', { class: 'discret', texte: T('fiche.source', { source: o.source || '', licence: o.licence || '' }) }) : null].filter(Boolean))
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
const ici = { media: null, id: null, titre: '', artiste: '', rang: -1, file: [], airplayDispo: false, airplay: false, distanteDispo: false, info: '', pistes: null, audio: 0, soustitre: null, minuteur: null }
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
/**
 * `pourVideo` : ouvrir aussi le lecteur d'image (un film, ou on ne sait pas encore). Pour une musique, seul le lecteur
 * de son s'ouvre : sur iPhone, le dernier lecteur à jouer prend l'écran verrouillé, et le silence du lecteur d'image
 * le lui volait (retour du 2 déc. : « l'app n'apparaît plus comme lecteur, pas de lockscreen »).
 */
function deverrouillerLecteurs(pourVideo = true) {
  // Safari 17 : une session audio « lecture » (le son continue écran verrouillé, et l'iPhone montre le lecteur).
  try { if (navigator.audioSession && navigator.audioSession.type !== 'playback') navigator.audioSession.type = 'playback' } catch (e) { /* plus ancien */ }
  for (const video of pourVideo ? [false, true] : [false]) {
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
 * À appeler dans le toucher même, avant d'attendre le PC (les titres d'un album, d'un artiste…) : l'iPhone ne
 * débloque son lecteur que pendant le geste. Débloqué après l'attente, le premier titre passait encore, puis
 * les suivants étaient refusés — ni enchaînement ni ⏮ ⏭ (retour du 9 déc., ▶ d'une tuile d'album).
 */
function avantAttente() {
  if (jouerIci()) deverrouillerLecteurs(false)
}

/**
 * Le numéro de la dernière lecture demandée sur ce téléphone. Une lecture plus ancienne (une musique encore en
 * train de venir en 4G, quand on a lancé un film entre-temps — retour du 1er déc. : « la vidéo se lance puis
 * d'un coup la musique ») s'abandonne dès qu'elle voit qu'elle n'est plus la dernière.
 */
let lectureNumero = 0

/** Passe la lecture sur ce téléphone : ce morceau (ou un autre de la file), à cette position. */
async function passerIci(id, position, rang, fileDonnee, options = {}) {
  const file = fileDonnee || (lecteur && lecteur.file) || ici.file || []
  // Une autre liste : elle se joue dans son ordre (l'aléatoire mélangeait la précédente).
  if (fileDonnee && fileDonnee !== ici.file) { ici.aleatoire = false; ici.ordre = null }
  // Encore dans le geste qui a lancé la lecture : les lecteurs s'ouvrent (iPhone) — celui d'image seulement pour un film.
  const genreConnu = (file.find((x) => x.id === id) || connus.get(id) || {}).genre
  deverrouillerLecteurs(genreConnu !== 'audio')
  const numero = ++lectureNumero
  const depassee = () => numero !== lectureNumero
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
    // Le suivant, préparé pendant le morceau d'avant : son adresse (et, sur iPhone, le fichier venu en entier) est
    // déjà là — plus d'attente entre deux morceaux.
    const pre = local ? null : await prechargeDe(id)
    if (depassee()) return
    chargementAttendu = true
    const m = local
      ? { url: URL.createObjectURL(local), genre: (meta && meta.genre) || 'audio', soustitres: [] }
      : pre ? pre.m : await api('/api/v1/media/' + encodeURIComponent(id), { methode: 'POST', corps: {} }).catch((x) => {
        if (MSE && /format/i.test(x.message) && (!item_ || item_.genre !== 'audio')) { refuse = true; return { genre: 'video', url: null, soustitres: [] } }
        throw x
      }).finally(() => { chargementAttendu = false })
    chargementAttendu = false
    if (depassee()) return
    const video = m.genre === 'video'
    const url = refuse ? null : pre ? pre.url : await adresseMedia(m)
    if (depassee()) return
    // Lecture sans blanc : le silence du début du morceau sauté (sauf une reprise à une position donnée).
    const kFile = rang ?? file.findIndex((x) => x.id === id)
    if (!video && !(position > 0)) {
      const g = silenceGardeEntre(file[kFile - 1], item_ || connus.get(id))
      const b = g >= 0 ? BORNES_LUES.get(id) : null
      if (b && b.debut - g / 2 > 0.15) position = b.debut - g / 2
    }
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
    let fini = false
    const finir = () => {
      if (fini) return
      fini = true
      // Le minuteur « à la fin du morceau » : la lecture s'arrête là, sans passer au suivant.
      if (ici.minuteur && ici.minuteur.finMorceau) { ici.minuteur = null; media.pause(); etat(T('minuteur.echu'), true); majLecteur(); return }
      if (ici.rang + 1 >= ici.file.length) { ecrireLocal(REPRISE_CLE, null); signalerIci('fini', id) }
      sauterIci(1)
    }
    ecoute('ended', finir, o)
    // Le suivant se prépare pendant la fin de celui-ci ; en lecture sans blanc, à la fin du son (silence réglé
    // gardé), on passe au suivant sans attendre la fin du fichier.
    if (!video) ecoute('timeupdate', () => surveillerFinIci(media, id, finir), o)
    // Le PC sait toujours qui joue : ce téléphone prend la main en jouant, la garde en pause.
    ecoute('playing', () => signalerIci('joue', id), o)
    // L'écran verrouillé : le titre et la jaquette sont redonnés au système une fois le son vraiment parti (posés
    // avant, pendant le chargement, l'iPhone pouvait les ignorer).
    ecoute('playing', () => { sessionId = null; majSessionMedia(etatAffiche()) }, o)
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
    if (depassee()) return
    // Un titre absent du PC (disque débranché, fichier déplacé) : on passe au suivant dans le même sens, comme
    // le PC ; sinon la lecture restait bloquée dessus, ⏮ ⏭ compris (retour du 9 déc.).
    const k = rang ?? file.findIndex((x_) => x_.id === id)
    const sens = options.sens || 1
    if (x.statut === 404 && k >= 0 && file[k + sens]) {
      etat(x.message, false)
      return passerIci(file[k + sens].id, 0, k + sens, file, { sens })
    }
    ici.info = x.message
    majLecteur()
    // Refusé par le PC (format qu'un téléphone ne lit pas) : proposé sur le PC ; sinon, le message seul.
    if (/format/i.test(x.message)) formatIllisible(id, x.message)
    else etat(x.message, false)
  }
}

// ── La lecture sans blanc sur le téléphone (demande du 2 déc.) ──────────────────────────────────────────────
// Deux choses : le morceau suivant se prépare pendant les 25 dernières secondes de celui-ci (sur iPhone, par la page
// en ligne, il vient en entier : c'était l'attente entre deux morceaux) ; et, réglage « Lecture sans blanc » allumé,
// le silence de fin et de début des morceaux se saute (le PC sait où le son commence et finit : `/api/v1/bornes`).
// Jamais entre deux pistes d'un même album (un live, un album sans coupure : le silence y fait partie de l'œuvre).
const BORNES = new Map()
const BORNES_LUES = new Map()
function bornesDe(id) {
  if (!id || !capacites || !capacites.modules.bibliotheque) return Promise.resolve(null)
  if (!BORNES.has(id)) {
    BORNES.set(id, api('/api/v1/bornes/' + encodeURIComponent(id)).then((b) => { if (b && b.fin) BORNES_LUES.set(id, b); return b }).catch(() => null))
    if (BORNES.size > 100) { const k = BORNES.keys().next().value; BORNES.delete(k); BORNES_LUES.delete(k) }
  }
  return BORNES.get(id)
}
const memeAlbum = (a, b) => !!(a && b && a.album && b.album && a.album === b.album && (a.artiste || '') === (b.artiste || ''))
/** Le silence à garder entre `a` et `b` (en secondes) ; -1 : on ne touche à rien. */
function silenceGardeEntre(a, b) {
  if (!prefs.sansBlanc || (a && a.genre === 'video') || (b && b.genre === 'video') || memeAlbum(a, b)) return -1
  return Math.max(0, Math.min(3, Number(prefs.silenceGarde ?? 0.5)))
}
/** Le suivant préparé : `{ id, promesse, pris }` ; la promesse rend `{ m, url }` (adresse, ou fichier venu en entier). */
let PRECHARGE = { id: null, promesse: null, pris: false }
function precharger(x) {
  if (!x || !x.id || PRECHARGE.id === x.id || x.genre === 'video') return
  // Un suivant préparé puis abandonné (on a sauté ailleurs) : son fichier en mémoire est rendu.
  const ancien = PRECHARGE
  if (ancien.promesse && !ancien.pris) ancien.promesse.then((p) => { if (p && String(p.url).startsWith('blob:')) URL.revokeObjectURL(p.url) })
  PRECHARGE = { id: x.id, pris: false, promesse: (async () => {
    if (await fichierHorsLigne(x.id)) return null
    const m = await api('/api/v1/media/' + encodeURIComponent(x.id), { methode: 'POST', corps: {} })
    if (m.genre === 'video') return null
    return { m, url: await adresseMedia(m) }
  })().catch(() => null) }
  if (prefs.sansBlanc) bornesDe(x.id)
}
/** Ce qui a été préparé pour `id`, une seule fois ; `null` sinon. */
async function prechargeDe(id) {
  if (PRECHARGE.id !== id || !PRECHARGE.promesse) return null
  PRECHARGE.pris = true
  const p = await PRECHARGE.promesse
  PRECHARGE = { id: null, promesse: null, pris: false }
  return p
}
/** À chaque avancée du morceau sur le téléphone : préparer le suivant, et passer au suivant à la fin du son. */
function surveillerFinIci(media, id, finir) {
  if (ici.media !== media || ici.id !== id || media.paused) return
  const d = media.duration
  if (!isFinite(d) || d <= 0) return
  const t = media.currentTime || 0
  const suivant = ici.file[ici.rang + 1]
  if (suivant && d - t < 25) precharger(suivant)
  const g = silenceGardeEntre(ici.file[ici.rang] || connus.get(id), suivant)
  if (g < 0) return
  const b = BORNES_LUES.get(id)
  if (!b) { bornesDe(id); return }
  const fin = Math.min(d, b.fin + g / 2)
  if (fin >= d - 0.3) return
  if (t >= fin) return finir()
  // Juste avant : un minuteur précis (`timeupdate` ne vient que toutes les 250 ms environ).
  if (fin - t < 0.6 && !media._finPrevue) {
    media._finPrevue = setTimeout(() => { media._finPrevue = null; if (ici.media === media && ici.id === id && !media.paused) finir() }, (fin - t) * 1000)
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
  passerIci(ici.file[k].id, 0, k, ici.file, { sens })
}

/**
 * L'aléatoire du téléphone quand il joue lui-même : la suite de la file (après le morceau en cours) est mélangée ;
 * désactivé, l'ordre d'avant revient, au morceau en cours (ce qui a été ajouté entre-temps reste, à la fin).
 */
function basculerAleatoireIci() {
  const f = ici.file
  if (!ici.aleatoire) {
    ici.ordre = f.slice()
    const suite = f.slice(ici.rang + 1)
    for (let i = suite.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [suite[i], suite[j]] = [suite[j], suite[i]] }
    f.splice(ici.rang + 1, suite.length, ...suite)
    ici.aleatoire = true
  } else {
    const courant = f[ici.rang]
    const dans = new Set(f.map((x) => x.id))
    const ordre = (ici.ordre || f).filter((x) => dans.has(x.id))
    const vus = new Set(ordre.map((x) => x.id))
    ordre.push(...f.filter((x) => !vus.has(x.id)))
    f.splice(0, f.length, ...ordre)
    if (courant) ici.rang = Math.max(0, f.findIndex((x) => x.id === courant.id))
    ici.aleatoire = false
    ici.ordre = null
  }
  if (ici.media) garderReprise(true)
  majFile(true)
  majLecteur()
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
  // Le PC reprend toute la file du téléphone, à ce morceau et à cette position (pas le seul morceau : la suite et
  // ce qui a été joué restent dans la file).
  if (versPc) commande({ action: 'lire', ids: ici.file.length ? ici.file.slice(0, 500).map((x) => x.id) : [ici.id], depuis: ici.id, position })
  ici.media.pause()
  ici.media.removeAttribute('src')
  ici.media.load()
  if (ici.abandon) { ici.abandon.abort(); ici.abandon = null }
  clearTimeout(ici.minuteurFin)
  Object.assign(ici, { media: null, id: null, airplay: false, airplayDispo: false, distanteDispo: false, info: '', minuteur: null })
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
/**
 * Ce qui joue a changé : la feuille Appareils (« Ce qui joue », maquette v2) se redessine, seulement si ce qu'ils montrent change (un toucher sur ■ n'est pas perdu en route).
 */
let enCoursSignature = ''
function majEnCours() {
  const sig = JSON.stringify(activitesLecture().map((a) => [a.ou, a.titre, a.detail, a.idTitre]))
  if (sig === enCoursSignature) return
  enCoursSignature = sig
  if (feuilleType === 'appareils') majAppareils()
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

// ── Le lecteur (maquette v2 du 1er déc.) : mini-lecteur et lecteur plein écran, bâtis une fois, mis à jour sur place ──
// Le mini-lecteur se tient au-dessus des onglets : ce qui joue, et OÙ (le bouton Appareils, seule place pour le
// choisir). Le lecteur tient en un écran : en haut « Joue sur » ; au milieu la scène (pochette, film, file
// d'attente, paroles ou infos) ; en bas les commandes et quatre outils en icônes.
const L = {}
let tenu = null // le curseur que le doigt tient : 'position' ou 'volume'
let dernierVolume = 0
let minuterieVolume = null
/** Ce que montre la scène du lecteur : 'pochette' (ou le film), 'file', 'paroles', 'infos'. */
L.vue = 'pochette'
/** Un grand écran (tablette) : le lecteur reste ouvert à droite, à la place du mini-lecteur. */
const grandEcran = window.matchMedia('(min-width: 900px) and (min-height: 560px)')

/** Se déplacer dans le morceau (le grand curseur ou celui du mini-lecteur), ici ou sur le PC. */
function allerA(s) {
  if (ici.media) ici.media.currentTime = s
  else commande({ action: 'seek', position: s })
  setTimeout(() => { if (tenu === 'position') tenu = null }, 1500)
}

function construireLecteur() {
  // Le mini-lecteur : glisser à gauche ou à droite passe au morceau suivant ou précédent.
  L.miniImage = vignette(null, 'mini__image')
  L.miniTitre = el('b')
  L.miniOu = el('span', { class: 'mini__ou' })
  L.miniBarre = el('span', { class: 'mini__avance' })
  L.miniAppareils = el('button', { class: 'mini__bouton', 'aria-label': T('ici.ecouterSur'), onclick: (ev) => { ev.stopPropagation(); ouvrirFeuille('appareils') } }, icone('appareil'))
  L.miniLire = el('button', { class: 'mini__bouton', 'aria-label': T('lecture.pause'), onclick: (ev) => { ev.stopPropagation(); basculer() } })
  L.miniSuivant = el('button', { class: 'mini__bouton', 'aria-label': T('lecture.suivant'), onclick: (ev) => { ev.stopPropagation(); suivant() } }, icone('suivant'))
  // La ligne de temps du mini-lecteur (style Verre) : sous la rangée, détachée de la pochette, tenue au doigt.
  L.miniEcoule = el('span')
  L.miniReste = el('span')
  L.miniPosition = el('input', { type: 'range', min: '0', max: '1', value: '0', class: 'mini__curseur', 'aria-label': T('lecture.position') })
  L.miniPosition.addEventListener('pointerdown', () => { tenu = 'position' })
  L.miniPosition.addEventListener('input', () => { L.miniEcoule.textContent = duree(Number(L.miniPosition.value)) })
  L.miniPosition.addEventListener('change', () => allerA(Number(L.miniPosition.value)))
  L.miniTemps = el('div', { class: 'mini__temps' }, L.miniEcoule, L.miniPosition, L.miniReste)
  L.miniOuvrir = el('button', { class: 'mini__ouvrir', onclick: () => (L.rien ? ouvrirFeuille('appareils') : ouvrirLecteur()), 'aria-label': T('nav.lecture') }, L.miniImage, el('span', { class: 'mini__textes' }, L.miniTitre, L.miniOu))
  remplir($('#mini'), L.miniOuvrir, L.miniAppareils, L.miniLire, L.miniSuivant, L.miniBarre, L.miniTemps)
  let x0 = null
  // Glisser sur la ligne de temps, c'est se déplacer dans le morceau : pas changer de morceau.
  $('#mini').addEventListener('touchstart', (ev) => { x0 = ev.target.closest('.mini__temps') ? null : ev.touches[0].clientX }, { passive: true })
  $('#mini').addEventListener('touchend', (ev) => {
    if (x0 === null || L.rien) return
    const dx = ev.changedTouches[0].clientX - x0
    x0 = null
    if (Math.abs(dx) > 60) dx < 0 ? suivant() : precedent()
  }, { passive: true })

  // La barre du haut : fermer, « Joue sur » (ouvre Appareils), ⋯ (les actions du titre en cours).
  L.joueIcone = el('span', { class: 'joue-sur__icone' })
  L.joueTexte = el('span', { class: 'joue-sur__texte' })
  L.joue = el('button', { class: 'joue-sur', onclick: () => ouvrirFeuille('appareils') }, L.joueIcone, L.joueTexte)
  L.fermer = el('button', { class: 'lecteur__rond', 'aria-label': T('lecture.fermer'), onclick: () => fermerLecteur() }, icone('bas'))
  L.plus = el('button', { class: 'lecteur__rond', 'aria-label': T('actions.titre'), onclick: actionsEnCours }, icone('plus'))

  // La scène : la pochette, ou le film à sa place ; la file, les paroles ou les infos s'y posent aussi.
  L.image = vignette(null, 'lecteur__image')
  L.iciLecteur = el('div', { class: 'lecteur__video-media', hidden: true })
  L.pleinEcran = el('button', { class: 'lecteur__plein', 'aria-label': T('lecture.pleinEcran'), onclick: (ev) => { ev.stopPropagation(); pleinEcran() } }, icone('plein'))
  L.video = el('div', { class: 'lecteur__video', hidden: true }, L.iciLecteur, L.pleinEcran, el('span', { class: 'lecteur__saut lecteur__saut--g', texte: '−10' }), el('span', { class: 'lecteur__saut lecteur__saut--d', texte: '+10' }))
  brancherGestesVideo(L.video)
  L.vueFile = el('div', { class: 'scene-liste', hidden: true })
  L.vueParoles = el('div', { class: 'scene-liste paroles', hidden: true, 'aria-live': 'off' })
  // Le doigt qui fait défiler les paroles : la ligne en cours n'est plus suivie pendant 4 s.
  L.vueParoles.addEventListener('touchmove', () => { parolesTouchees = Date.now() }, { passive: true })
  // Le rond « Traduction » s'efface au repos et revient au moindre toucher des paroles.
  for (const ev of ['pointerdown', 'touchstart', 'scroll']) L.vueParoles.addEventListener(ev, reveillerTraduction, { passive: true })
  L.vueInfos = el('div', { class: 'scene-liste', hidden: true })
  L.scene = el('div', { class: 'lecteur__scene' }, L.image, L.video, L.vueFile, L.vueParoles, L.vueInfos)

  L.titre = el('h2', { class: 'lecteur__titre' })
  L.artiste = el('button', { class: 'lecteur__artiste', onclick: () => { const v = etatAffiche(); if (v && v.artiste && v.genre !== 'video') ouvrirArtiste(v.artiste) } })
  L.position = el('input', { type: 'range', min: '0', max: '1', value: '0', class: 'curseur', 'aria-label': T('lecture.position') })
  L.position.addEventListener('pointerdown', () => { tenu = 'position' })
  L.position.addEventListener('input', () => { L.ecoule.textContent = duree(Number(L.position.value)) })
  L.position.addEventListener('change', () => allerA(Number(L.position.value)))
  L.ecoule = el('span')
  L.reste = el('span')
  L.lire = el('button', { class: 'commande commande--grande', 'aria-label': T('lecture.pause'), onclick: basculer })
  L.aleatoire = el('button', { class: 'commande commande--petite', 'aria-label': T('lecture.aleatoire'), onclick: () => basculerAleatoire() }, icone('aleatoire'))
  L.repetition = el('button', { class: 'commande commande--petite', 'aria-label': T('lecture.repetition'), onclick: () => commande({ action: 'repetition' }) }, icone('repetition'))
  // Un film : reculer ou avancer de 10 s à la place d'aléatoire et répétition.
  L.recul = el('button', { class: 'commande commande--petite', hidden: true, 'aria-label': T('lecture.reculer'), onclick: () => sauterDe(-10) }, icone('recul'))
  L.avance = el('button', { class: 'commande commande--petite', hidden: true, 'aria-label': T('lecture.avancer'), onclick: () => sauterDe(10) }, icone('avance'))
  L.volume = el('input', { type: 'range', min: '0', max: '100', value: '50', class: 'curseur', 'aria-label': T('lecture.volume') })
  L.volume.addEventListener('pointerdown', () => { tenu = 'volume' })
  for (const ev of ['touchend', 'pointerup', 'change']) L.volume.addEventListener(ev, () => { if (ici.media) { ici.volume = Number(L.volume.value); preparerGain() } })
  // Pendant qu'on glisse : au plus quatre envois par seconde ; au lâcher, la valeur finale.
  L.volume.addEventListener('input', () => {
    if (minuterieVolume) return
    minuterieVolume = setTimeout(() => { minuterieVolume = null; envoyerVolume() }, 250)
  })
  L.volume.addEventListener('change', () => { clearTimeout(minuterieVolume); minuterieVolume = null; envoyerVolume(); setTimeout(() => { if (tenu === 'volume') tenu = null }, 1500) })
  L.volumeLigne = el('div', { class: 'volume' }, icone('volumeBas'), L.volume, icone('volumeHaut'))
  L.volumeNote = el('p', { class: 'discret volume__note', hidden: true, texte: T('ici.volumeTelephone') })
  L.iciInfo = el('p', { class: 'discret lecteur__info', role: 'status' })
  L.outils = el('div', { class: 'lecteur__outils' })
  L.infosFilm = L.vueInfos

  // Les feuilles (Appareils, actions, sous-titres, langue, minuteur) : une seule, posée sur la page assombrie.
  L.feuilleContenu = el('div', { class: 'feuille__contenu' })
  L.voile = el('div', { class: 'voile', hidden: true, onclick: () => fermerFeuille() })
  L.feuille = el('div', { class: 'feuille', hidden: true, role: 'dialog', 'aria-modal': 'true' }, el('button', { class: 'feuille__poignee', 'aria-label': T('lecture.fermer'), onclick: () => fermerFeuille() }), L.feuilleContenu)
  document.body.append(L.voile, L.feuille)
  let y0 = null
  L.feuille.addEventListener('touchstart', (ev) => { y0 = L.feuille.scrollTop <= 0 ? ev.touches[0].clientY : null }, { passive: true })
  L.feuille.addEventListener('touchend', (ev) => { if (y0 !== null && ev.changedTouches[0].clientY - y0 > 90) fermerFeuille(); y0 = null }, { passive: true })

  remplir($('#lecteur'),
    el('div', { class: 'lecteur__barre' }, L.fermer, L.joue, L.plus),
    L.scene,
    el('div', { class: 'lecteur__bas' },
      el('div', { class: 'lecteur__titres' }, L.titre, L.artiste),
      L.position, el('div', { class: 'temps' }, L.ecoule, L.reste),
      el('div', { class: 'commandes' }, L.aleatoire, L.recul,
        el('button', { class: 'commande', 'aria-label': T('lecture.precedent'), onclick: precedent }, icone('precedent')),
        L.lire,
        el('button', { class: 'commande', 'aria-label': T('lecture.suivant'), onclick: suivant }, icone('suivant')),
        L.avance, L.repetition),
      L.volumeLigne, L.volumeNote, L.iciInfo, L.outils))
  // Glisser vers le bas (hors de la scène, qui défile) pour fermer, comme une feuille.
  let depart = null
  $('#lecteur').addEventListener('touchstart', (ev) => { depart = !ev.target.closest('input, .scene-liste') ? ev.touches[0].clientY : null }, { passive: true })
  $('#lecteur').addEventListener('touchend', (ev) => { if (depart !== null && ev.changedTouches[0].clientY - depart > 120) fermerLecteur(); depart = null }, { passive: true })
  grandEcran.addEventListener('change', () => majLecteur())
}

/**
 * Le film sur ce téléphone : deux touchers rapprochés à gauche ou à droite de l'image reculent ou avancent de 10 s ;
 * un seul toucher (téléphone tourné, plein écran de la page) montre les commandes trois secondes.
 */
function brancherGestesVideo(zone) {
  let dernier = 0
  let minuterie = null
  zone.addEventListener('click', (ev) => {
    if (ev.target.closest('button')) return
    const t = performance.now()
    const r = zone.getBoundingClientRect()
    const gauche = ev.clientX - r.left < r.width / 2
    if (t - dernier < 320) {
      clearTimeout(minuterie)
      dernier = 0
      sauterDe(gauche ? -10 : 10)
      const s = zone.querySelector(gauche ? '.lecteur__saut--g' : '.lecteur__saut--d')
      s.classList.remove('vu')
      void s.offsetWidth
      s.classList.add('vu')
      return
    }
    dernier = t
    minuterie = setTimeout(() => {
      const l = $('#lecteur')
      l.classList.add('commandes-vues')
      clearTimeout(l._cache)
      l._cache = setTimeout(() => l.classList.remove('commandes-vues'), 3000)
    }, 330)
  })
}

/** ⋯ du lecteur : la feuille d'actions du titre en cours (lue à sa fiche, pour l'album et l'artiste). */
async function actionsEnCours() {
  const v = etatAffiche()
  if (!v || !v.id) return
  const e = await infosDe(v.id)
  ouvrirActions({ type: 'titre', id: v.id, titre: v.titre, artiste: v.artiste, genre: v.genre || (e && e.genre), ...(e || {}) })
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
/** La feuille ouverte : 'appareils', 'actions', 'soustitres', 'langue', 'minuteur', ou aucune. */
let feuilleType = null
let feuilleCible = null
function ouvrirFeuille(type, cible) {
  if (!L.feuille) return
  feuilleType = type
  feuilleCible = cible || null
  ici.relaisAide = null
  appareilsSignature = ''
  if (type === 'appareils') majAppareils()
  else if (type === 'actions') majActions(cible)
  else if (type === 'minuteur') majMinuteur()
  else if (type === 'sharo') cible(L.feuilleContenu)
  else majPistes(type)
  if (L.feuille.hidden) history.pushState({ entube: 'feuille' }, '')
  L.voile.hidden = L.feuille.hidden = false
  L.feuille.scrollTop = 0
}
function fermerFeuille(depuisHistorique) {
  if (!L.feuille || L.feuille.hidden) return
  if (!depuisHistorique && history.state && history.state.entube === 'feuille') return history.back()
  L.voile.hidden = L.feuille.hidden = true
  feuilleType = null
  feuilleCible = null
}
const canaux = (n) => (n >= 6 ? '5.1' : n === 2 ? T('ici.stereo') : n === 1 ? T('ici.mono') : '')
const choixFeuille = (texte, detail, actif, faire, off) => el('button', { class: 'appareil', 'aria-current': actif ? 'true' : null, disabled: !!off, onclick: faire }, el('span', {}, texte, detail ? el('small', { texte: detail }) : null), actif ? icone('coche') : null)
/** Sous-titres (`soustitres`) ou langue du son (`langue`) du film : chaque piste, celles en image signalées. */
function majPistes(type) {
  const p = ici.pistes || {}
  if (type === 'soustitres') {
    remplir(L.feuilleContenu, el('h3', { class: 'feuille__titre', texte: T('ici.soustitresTitre') }),
      el('div', { class: 'liste-choix' }, choixFeuille(T('ici.aucun'), null, ici.soustitre === null, () => { choisirSousTitres(null); fermerFeuille() }),
        ...(p.soustitres || []).map((s) => choixFeuille(libellePiste(s), T(s.image ? 'ici.stImage' : s.interne ? 'ici.stIntegres' : 'ici.stFichier'), ici.soustitre === s.cle, () => { choisirSousTitres(s.cle); fermerFeuille() }, s.image))))
  } else {
    remplir(L.feuilleContenu, el('h3', { class: 'feuille__titre', texte: T('ici.langueSon') }),
      el('div', { class: 'liste-choix' }, ...(p.audio || []).map((a) => choixFeuille(libellePiste(a), [canaux(a.canaux), a.defaut ? T('ici.parDefaut') : ''].filter(Boolean).join(' · '), ici.audio === a.rang, () => { fermerFeuille(); choisirLangue(a.rang) }))))
  }
}

// ── Le minuteur d'arrêt (maquette v2) : celui du PC quand il joue, celui de ce téléphone sinon ──
const minuteurActif = () => (surTelephone() ? ici.minuteur : lecteur && lecteur.minuteur) || null
function reglerMinuteur(x) {
  if (surTelephone()) {
    clearTimeout(ici.minuteurFin)
    ici.minuteur = x === 'morceau' ? { finMorceau: true } : x ? { fin: Date.now() + x * 60000 } : null
    if (ici.minuteur && ici.minuteur.fin) ici.minuteurFin = setTimeout(() => { ici.minuteur = null; if (ici.media) ici.media.pause(); etat(T('minuteur.echu'), true); majLecteur() }, x * 60000)
    majLecteur()
  } else commande({ action: 'minuteur', minutes: typeof x === 'number' ? x : 0, finMorceau: x === 'morceau' })
  etat(x ? T('minuteur.regle', { quand: x === 'morceau' ? T('minuteur.finMorceau') : T('minuteur.dans', { n: x }) }) : T('minuteur.arrete'), true)
}
/** « 12 min », « Fin du morceau », ou rien : ce qu'il reste au minuteur. */
function texteMinuteur() {
  const m = minuteurActif()
  if (!m) return ''
  if (m.finMorceau) return T('minuteur.finCourt')
  return T('minuteur.reste', { n: Math.max(1, Math.ceil((m.fin - Date.now()) / 60000)) })
}
function majMinuteur() {
  const m = minuteurActif()
  remplir(L.feuilleContenu, el('h3', { class: 'feuille__titre', texte: T('minuteur.titre') }),
    m ? el('p', { class: 'discret', texte: T('minuteur.actif', { quand: texteMinuteur() }) }) : null,
    el('div', { class: 'liste-choix' },
      choixFeuille(T('minuteur.finMorceau'), null, !!(m && m.finMorceau), () => { reglerMinuteur('morceau'); fermerFeuille() }),
      ...[15, 30, 45, 60, 90].map((n) => choixFeuille(T('minuteur.dans', { n }), null, false, () => { reglerMinuteur(n); fermerFeuille() }))),
    m ? el('button', { class: 'bouton bouton--alerte', onclick: () => { reglerMinuteur(null); fermerFeuille() }, texte: T('minuteur.desactiver') }) : null)
}

const precedent = () => (ici.media ? sauterIci(-1) : commande({ action: 'precedent' }))
function ouvrirLecteur() {
  const l = $('#lecteur')
  l.setAttribute('aria-label', T('nav.lecture'))
  if (grandEcran.matches) return majLecteur()
  if (l.hidden) history.pushState({ entube: 'lecteur' }, '')
  l.hidden = false
  document.body.classList.add('lecteur-ouvert')
  requestAnimationFrame(() => l.classList.add('ouvert'))
  majLecteur()
}
function fermerLecteur(depuisHistorique) {
  const l = $('#lecteur')
  // Sur un grand écran, le lecteur est une colonne : il ne se ferme pas.
  if (l.hidden || (grandEcran.matches && !L.rien)) return
  if (!depuisHistorique && history.state && history.state.entube === 'lecteur') return history.back()
  l.classList.remove('ouvert')
  document.body.classList.remove('lecteur-ouvert')
  setTimeout(() => { if (!l.classList.contains('ouvert') && !document.body.classList.contains('colonne')) l.hidden = true }, 280)
}

/** La scène du lecteur : la pochette (ou le film), la file, les paroles, les infos ; le même outil la referme. */
function montrerVue(v) {
  L.vue = L.vue === v ? 'pochette' : v
  majLecteur()
}
/** Les quatre outils du bas, selon ce qui joue : une musique, un film sur ce téléphone, un film sur le PC. */
function outilsDe(v) {
  const tel = surTelephone()
  const video = v.genre === 'video' || enVideo()
  const pis = tel && video ? ici.pistes : null
  const l = []
  const outil = (cle, ic, texte, faire, on) => ({ cle, ic, texte, faire, on })
  if (video && tel) {
    const st = pis && (pis.soustitres || []).length
    const langues = pis && (pis.audio || []).length > 1
    if (st) { const s = pis.soustitres.find((x) => x.cle === ici.soustitre); l.push(outil('st', 'soustitres', s ? nomLangue(s.langue || '') || libellePiste(s) : T('ici.aucun'), () => ouvrirFeuille('soustitres'), !!s)) }
    if (langues) { const a = pis.audio.find((x) => x.rang === ici.audio) || pis.audio[0]; l.push(outil('langue', 'langue', [a.titre || nomLangue(a.langue || ''), canaux(a.canaux)].filter(Boolean).join(' '), () => ouvrirFeuille('langue'))) }
  } else {
    if (!video) l.push(outil('paroles', 'paroles', T('lecture.paroles'), () => montrerVue('paroles'), L.vue === 'paroles'))
    l.push(outil('file', 'file', T('lecture.file'), () => montrerVue('file'), L.vue === 'file'))
  }
  l.push(outil('appareils', 'appareil', T('lecture.appareils'), () => ouvrirFeuille('appareils')))
  if (video) l.push(outil('infos', 'info', T('lecture.infos'), () => montrerVue('infos'), L.vue === 'infos'))
  if (!(video && tel)) { const m = texteMinuteur(); l.push(outil('minuteur', 'minuteur', m || T('lecture.minuteur'), () => ouvrirFeuille('minuteur'), !!m)) }
  return l
}
let outilsSignature = ''
function majOutils(v) {
  const l = outilsDe(v)
  const sig = JSON.stringify(l.map((o) => [o.cle, o.texte, o.on]))
  if (sig === outilsSignature) return
  outilsSignature = sig
  remplir(L.outils, ...l.map((o) => el('button', { class: 'lecteur__outil', 'aria-pressed': String(!!o.on), onclick: o.faire }, icone(o.ic), el('span', { texte: o.texte }))))
}

let idAffiche = undefined
function majLecteur() {
  if (!L.titre) return
  const v = etatAffiche()
  const m = $('#mini')
  const tel = surTelephone()
  const peutPc = !!(capacites && capacites.modules.lecteur)
  const peutIci = !!(capacites && capacites.modules.streaming)
  const rien = !v || !v.titre
  L.rien = rien
  // Le mini-lecteur reste là, même sans rien en cours, quand il y a un appareil à choisir : c'est là qu'on le choisit.
  m.hidden = rien && !(peutPc && peutIci)
  m.classList.toggle('mini--vide', rien)
  document.body.classList.toggle('avec-mini', !m.hidden)
  // Un grand écran : le lecteur en colonne à droite, tant que quelque chose joue.
  const colonne = grandEcran.matches && !rien
  const etaitColonne = document.body.classList.contains('colonne')
  document.body.classList.toggle('colonne', colonne)
  if (colonne) { $('#lecteur').hidden = false; $('#lecteur').classList.add('ouvert') }
  // Revenu à un petit écran (tablette tournée, fenêtre réduite) : la colonne se referme, le mini-lecteur revient.
  else if (etaitColonne && !document.body.classList.contains('lecteur-ouvert')) { $('#lecteur').classList.remove('ouvert'); $('#lecteur').hidden = true }
  // L'endroit où ça joue (ou jouera) : dans le mini-lecteur et en haut du lecteur.
  const dif = !tel && v && v.diffusion
  const ouIcone = tel ? (ici.airplay ? 'airplay' : 'telephone') : dif ? 'ampli' : rien && prefs.sortie === 'telephone' && peutIci ? 'telephone' : 'pc'
  const ou = tel ? T(ici.airplay ? 'ici.airplay' : 'ici.ceTelephone') : dif ? dif.nom : rien && prefs.sortie === 'telephone' && peutIci ? T('ici.ceTelephone') : T('lecture.cePc')
  const sigOu = ouIcone + '|' + ou
  if (L.miniOu.dataset.sig !== sigOu) {
    L.miniOu.dataset.sig = sigOu
    remplir(L.miniOu, icone(ouIcone), el('span', { texte: ou }))
    remplir(L.joueIcone, icone(ouIcone))
  }
  L.joueTexte.textContent = ou + ' · ' + T(tel ? (ici.airplay ? 'lecture.courtAirplay' : 'lecture.courtTelephone') : dif ? 'lecture.courtAppareil' : 'lecture.courtPc')
  L.miniAppareils.hidden = !(peutPc || peutIci)
  if (rien) {
    L.miniTitre.textContent = T('mini.rien')
    L.miniLire.hidden = L.miniSuivant.hidden = L.miniTemps.hidden = true
    L.miniBarre.style.width = '0'
    idAffiche = undefined
    L.miniImage.src = IMAGE_VIDE
    if (feuilleType === 'appareils') majAppareils()
    fermerLecteur()
    majSessionMedia(null)
    majEnCours()
    return
  }
  L.miniLire.hidden = L.miniSuivant.hidden = L.miniTemps.hidden = false
  // La pochette et les textes : seulement quand le morceau change.
  if (v.id !== idAffiche) {
    idAffiche = v.id
    for (const img of [L.miniImage, L.image]) {
      img.src = IMAGE_VIDE
      img.dataset.id = v.id || ''
      if (v.id) chargerVignette(img)
    }
    L.miniTitre.textContent = L.titre.textContent = v.titre
    L.artiste.textContent = v.artiste || ''
    L.artiste.hidden = !v.artiste
    L.parolesId = null
    L.infosId = null
    majEnLecture()
  }
  const pause = !!v.enPause
  if (L.lire.dataset.pause !== String(pause)) {
    L.lire.dataset.pause = String(pause)
    L.lire.replaceChildren(icone(pause ? 'lecture' : 'pause'))
    L.miniLire.replaceChildren(icone(pause ? 'lecture' : 'pause'))
    L.lire.setAttribute('aria-label', T(pause ? 'lecture.lire' : 'lecture.pause'))
    L.miniLire.setAttribute('aria-label', T(pause ? 'lecture.lire' : 'lecture.pause'))
  }
  document.body.dataset.pause = String(pause)
  const d = Math.max(1, Math.round(v.duree || 0))
  const p = Math.min(d, Math.round(v.position || 0))
  L.miniBarre.style.width = ((p / d) * 100).toFixed(1) + '%'
  if (tenu !== 'position') {
    L.position.max = L.miniPosition.max = String(d)
    L.position.value = L.miniPosition.value = String(p)
    L.ecoule.textContent = L.miniEcoule.textContent = duree(p)
  }
  L.reste.textContent = L.miniReste.textContent = '-' + duree(d - p)
  if (tenu !== 'volume' && !minuterieVolume) {
    L.volume.value = String(Math.round(v.volume ?? 100))
    dernierVolume = Number(L.volume.value)
  }
  L.aleatoire.setAttribute('aria-pressed', String(aleatoireActif()))
  L.repetition.setAttribute('aria-pressed', String(!!v.repetition && v.repetition !== 'non'))
  const video = v.genre === 'video' || enVideo()
  const videoIci = tel && !!ici.media && ici.media.tagName === 'VIDEO'
  // La répétition est celle du PC (pas ici) ; l'aléatoire, celui de l'endroit qui joue ; un film y saute de 10 s.
  L.aleatoire.hidden = video
  L.repetition.hidden = tel || video
  L.recul.hidden = L.avance.hidden = !video
  document.body.classList.toggle('video-ici', videoIci)
  // La scène : le film prend la place de la pochette ; la file, les paroles ou les infos se posent par-dessus.
  if ((L.vue === 'paroles' && video) || (L.vue === 'file' && videoIci)) L.vue = 'pochette'
  if (L.vue === 'infos' && !video) L.vue = 'pochette'
  L.image.hidden = videoIci || L.vue !== 'pochette'
  L.video.hidden = !videoIci || (L.vue !== 'pochette' && L.vue !== 'infos')
  L.vueFile.hidden = L.vue !== 'file'
  L.vueParoles.hidden = L.vue !== 'paroles'
  L.vueInfos.hidden = L.vue !== 'infos'
  L.scene.dataset.vue = L.vue
  // Le volume se règle dans l'app : PC, ampli, ou ce téléphone ; sur iPhone, quand il joue lui-même, ses boutons.
  const sansGain = tel && !gainPossible(ici.media)
  L.volumeLigne.hidden = sansGain
  L.volumeNote.hidden = !sansGain
  L.iciInfo.textContent = ici.info
  L.iciInfo.hidden = !ici.info
  majOutils(v)
  if (feuilleType === 'appareils') majAppareils()
  majFile(false)
  majParoles()
  majInfos(v)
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
  const v = etatAffiche()
  for (const b of document.querySelectorAll('.piste')) b.dataset.joue = String(!!v && b.dataset.id === v.id)
}

/**
 * La file de ce qui joue : celle du téléphone quand il joue lui-même, sinon celle du PC (un extrait de 50 titres
 * autour du morceau en cours : `debut` est le rang, dans toute la file du PC, du premier titre de l'extrait).
 */
/** L'aléatoire de l'endroit qui joue : celui du téléphone quand il joue lui-même, sinon celui du PC. */
const aleatoireActif = () => (surTelephone() ? !!ici.aleatoire : !!(lecteur && lecteur.aleatoire))
function basculerAleatoire() {
  if (surTelephone()) basculerAleatoireIci()
  else commande({ action: 'aleatoire' })
}
/** Le rang du morceau en cours du PC dans l'extrait de sa file reçu par le téléphone. */
const rangPc = () => (lecteur ? (lecteur.rang ?? -1) - (lecteur.fileDebut || 0) : -1)
function fileActive() {
  if (surTelephone()) return { tel: true, items: ici.file || [], rang: ici.rang, debut: 0 }
  const l = lecteur || {}
  const debut = l.fileDebut || 0
  return { tel: false, items: l.file || [], rang: (l.rang ?? -1) - debut, debut }
}
/** Aller à un titre de la file, le retirer, le déplacer, ou ne garder que le morceau en cours. */
function fileAller(i) {
  const f = fileActive()
  if (f.tel) passerIci(f.items[i].id, 0, i, f.items)
  else commande({ action: 'aller', rang: f.debut + i })
}
function fileRetirer(i) {
  const f = fileActive()
  if (i === f.rang) return
  if (!f.tel) return commande({ action: 'retirer', rang: f.debut + i })
  ici.file.splice(i, 1)
  if (i < ici.rang) ici.rang--
  majFile(true)
}
function fileDeplacer(i, j) {
  const f = fileActive()
  if (i === j) return
  if (!f.tel) return commande({ action: 'deplacer', rang: f.debut + i, vers: f.debut + j })
  const courant = ici.file[ici.rang]
  const [x] = ici.file.splice(i, 1)
  ici.file.splice(j, 0, x)
  ici.rang = ici.file.indexOf(courant)
  majFile(true)
}
function fileVider() {
  const f = fileActive()
  if (!f.tel) return commande({ action: 'vider' })
  ici.file = ici.rang >= 0 ? [ici.file[ici.rang]] : []
  ici.rang = ici.file.length ? 0 : -1
  majFile(true)
}

/**
 * La file d'attente, à la place de la pochette (maquette v2) : les titres déjà joués (grisés), le morceau en cours,
 * puis ceux à suivre. Un toucher y va ; glisser une ligne vers la gauche la retire ; la poignée ≡ la déplace.
 */
let fileSignature = ''
function majFile(force) {
  if (!L.vueFile || L.vue !== 'file') return
  const f = fileActive()
  const sig = (f.tel ? 't' : 'p') + f.debut + ':' + f.rang + '|' + f.items.map((x) => x.id).join(',')
  if (!force && sig === fileSignature) return
  fileSignature = sig
  const ligneFile = (x, i) => {
    const passe = i < f.rang
    const courant = i === f.rang
    const b = el('button', { class: 'ligne', 'aria-current': courant ? 'true' : null, onclick: () => { if (!b.dataset.glisse) fileAller(i) } },
      el('span', { class: 'file__num', texte: String(f.debut + i + 1) }),
      el('span', {}, el('b', { texte: x.titre || '—' }), el('small', { texte: x.artiste || '' })))
    const li = el('li', { class: 'file__ligne' + (passe ? ' file__ligne--passe' : '') }, el('span', { class: 'file__fond' }, icone('fermer'), T('file.retirer')), b)
    if (!courant) {
      glisserPourRetirer(li, b, () => fileRetirer(i))
      if (!passe) {
        const poignee = el('span', { class: 'file__poignee', 'aria-hidden': 'true' }, icone('poignee'))
        b.append(poignee)
        brancherPoignee(li, poignee, i, f.rang + 1, f.items.length - 1)
      }
    }
    return li
  }
  const passes = f.items.slice(0, Math.max(0, f.rang))
  const suite = f.items.slice(f.rang + 1)
  remplir(L.vueFile,
    el('div', { class: 'file__tete' }, el('b', { texte: T('lecture.file') }), suite.length ? el('button', { class: 'lien', onclick: () => { if (confirm(T('file.viderConfirmer'))) fileVider() }, texte: T('file.vider') }) : null),
    passes.length ? el('p', { class: 'file__groupe', texte: T('file.joues') }) : null,
    el('ol', { class: 'file' }, passes.map((x, i) => ligneFile(x, i))),
    f.rang >= 0 && f.items[f.rang] ? el('ol', { class: 'file' }, ligneFile(f.items[f.rang], f.rang)) : null,
    el('p', { class: 'file__groupe', texte: T('file.aSuivre') }),
    suite.length ? el('ol', { class: 'file' }, suite.map((x, k) => ligneFile(x, f.rang + 1 + k))) : el('p', { class: 'discret', texte: T('file.vide') }))
  // Le morceau en cours se voit sans chercher.
  const c = L.vueFile.querySelector('[aria-current="true"]')
  if (c && force !== 'garder') c.scrollIntoView({ block: 'center' })
}
/** Glisser une ligne vers la gauche (plus de 90 px) la retire ; moins, elle revient. */
function glisserPourRetirer(li, b, retirer) {
  let x0 = null
  let y0 = 0
  let dx = 0
  b.addEventListener('pointerdown', (ev) => { if (ev.target.closest('.file__poignee')) return; x0 = ev.clientX; y0 = ev.clientY; dx = 0; b.dataset.glisse = '' })
  b.addEventListener('pointermove', (ev) => {
    if (x0 === null) return
    const nx = ev.clientX - x0
    if (!b.dataset.glisse && (Math.abs(ev.clientY - y0) > 12 || Math.abs(nx) < 12)) { if (Math.abs(ev.clientY - y0) > 12) x0 = null; return }
    b.dataset.glisse = '1'
    li.classList.add('file__ligne--glisse')
    dx = Math.min(0, nx)
    b.style.transform = 'translateX(' + dx + 'px)'
    li.classList.toggle('file__ligne--retire', dx < -90)
  })
  const fin = () => {
    if (x0 === null) return
    x0 = null
    b.style.transform = ''
    li.classList.remove('file__ligne--retire', 'file__ligne--glisse')
    if (dx < -90) retirer()
    setTimeout(() => { b.dataset.glisse = '' }, 0)
  }
  b.addEventListener('pointerup', fin)
  b.addEventListener('pointercancel', fin)
}
/** La poignée ≡ : on tient, on monte ou on descend, on lâche ; le titre prend la place d'arrivée (entre `min` et `max`). */
function brancherPoignee(li, poignee, i, min, max) {
  poignee.addEventListener('pointerdown', (ev) => {
    ev.preventDefault()
    ev.stopPropagation()
    const h = li.offsetHeight || 52
    const y0 = ev.clientY
    let k = 0
    poignee.setPointerCapture(ev.pointerId)
    li.classList.add('file__ligne--tenue')
    const bouger = (e) => {
      const dy = e.clientY - y0
      k = Math.round(dy / h)
      li.style.transform = 'translateY(' + dy + 'px)'
    }
    const fin = () => {
      poignee.removeEventListener('pointermove', bouger)
      li.classList.remove('file__ligne--tenue')
      li.style.transform = ''
      const j = Math.max(min, Math.min(max, i + k))
      if (j !== i) fileDeplacer(i, j)
    }
    poignee.addEventListener('pointermove', bouger)
    poignee.addEventListener('pointerup', fin, { once: true })
    poignee.addEventListener('pointercancel', fin, { once: true })
  })
}

// ── Les paroles (maquette v2) : celles du PC (fichier posé à côté, ou gardées par EnTube), la ligne en cours suivie ──
// Leur traduction (3 déc.) : celle que le PC a gardée (panneau Textes), sinon faite à la demande par le PC, même au loin ;
// montrée sous chaque ligne, en petit, quand « Traduction » est allumé (réglage gardé sur ce téléphone).
const PAROLES = new Map()
const parolesVers = () => (document.documentElement.lang || 'fr').slice(0, 2).toLowerCase()
function parolesDe(id, frais) {
  if (frais) PAROLES.delete(id)
  if (!PAROLES.has(id)) {
    PAROLES.set(id, api('/api/v1/paroles/' + encodeURIComponent(id) + '?vers=' + parolesVers()).catch((e) => { PAROLES.delete(id); return { erreur: e.message } }))
    if (PAROLES.size > 30) PAROLES.delete(PAROLES.keys().next().value)
  }
  return PAROLES.get(id)
}
/** Une ligne traduite à montrer : jamais « null » ni un vide (un petit modèle en écrit parfois à la place d'une ligne). */
const ligneTraduite = (t) => (typeof t === 'string' && t.trim() && !/^(null|none|undefined|nil|n\/a|nan)$/i.test(t.trim()) ? t : '')
/** La traduction à montrer, ligne pour ligne avec l'original ; `null` si elle est éteinte ou n'existe pas. */
const traductionMontree = (p) => (prefs.parolesTraduites && p && p.traduction && Array.isArray(p.traduction.lignes) ? p.traduction.lignes.map(ligneTraduite) : null)
/** Y a-t-il de quoi traduire : une traduction gardée, ou un original dans une autre langue que celle du téléphone. */
const parolesTraduisibles = (p) => !!(p && !p.erreur && (p.traduction || p.peutTraduire || (p.de && p.de !== p.vers)))

/** Allumer ou éteindre la traduction ; allumée sans traduction gardée, le PC traduit (s'il le peut). */
function basculerTraduction(id) {
  prefs.parolesTraduites = !prefs.parolesTraduites
  garderPrefs()
  redessinerParoles()
  if (prefs.parolesTraduites) demanderTraduction(id)
}
// Demandée d'elle-même (morceau suivant, traduction à trous) une fois par morceau et par ouverture de l'app ;
// le bouton « Traduction », lui, la redemande toujours.
const TRADUCTIONS_DEMANDEES = new Set()
async function demanderTraduction(id, seule) {
  const p = await parolesDe(id)
  // Une traduction gardée suffit si elle est dans la langue du téléphone, ou si le PC ne peut pas faire mieux.
  if (p.erreur || (p.traduction && !p.traduction.trous && (p.traduction.vers === p.vers || !p.peutTraduire))) return
  if (p.enCours) return suivreTraduction(id)
  if (!p.peutTraduire) return
  if (seule && TRADUCTIONS_DEMANDEES.has(id)) return
  TRADUCTIONS_DEMANDEES.add(id)
  try {
    await api('/api/v1/paroles/' + encodeURIComponent(id) + '/traduire', { methode: 'POST', corps: { vers: parolesVers() } })
  } catch (e) { return etat(e.message, false) }
  await parolesDe(id, true)
  redessinerParoles()
  suivreTraduction(id)
}
/** Le PC traduit : les paroles sont relues toutes les 2 s jusqu'à ce que la traduction soit là (ou ait échoué) ; une coupure (4G) se retente. */
function suivreTraduction(id, coupures = 0) {
  clearTimeout(suivreTraduction.m)
  suivreTraduction.m = setTimeout(async () => {
    const p = await parolesDe(id, true)
    if (p.enCours) return suivreTraduction(id)
    if (p.erreur && coupures < 15) return suivreTraduction(id, coupures + 1)
    if (p.erreurTraduction) etat(T('paroles.traductionEchec', { raison: p.erreurTraduction }), false)
    redessinerParoles()
  }, 2000)
}
/** Les paroles (et l'écran de la Molette) se refont : traduction allumée, éteinte ou arrivée. */
function redessinerParoles() {
  L.parolesId = null
  majParoles()
  if (typeof molMaj === 'function') molMaj(true)
}
/**
 * Le rond « Traduction », posé dans le coin des paroles sans leur prendre de place : il s'efface après
 * quelques secondes (la traduction, elle, reste) et revient dès qu'on touche les paroles. Dessous, tant
 * qu'elle n'est pas là, une note dit ce qui se passe.
 */
function barreTraduction(p, id) {
  if (!parolesTraduisibles(p)) return null
  const vers = p.traduction ? p.traduction.vers : p.vers
  const nom = T('paroles.traduction') + (vers ? ' · ' + nomLangue(vers) : '')
  const bouton = el('button', { class: 'paroles__traduire', 'aria-pressed': String(!!prefs.parolesTraduites), 'aria-label': nom, title: nom, onclick: () => basculerTraduction(id) },
    icone('traduction'), vers ? el('small', { texte: String(vers).slice(0, 2).toUpperCase() }) : null)
  let note = null
  if (prefs.parolesTraduites && (!p.traduction || p.enCours)) note = el('p', { class: 'discret paroles__note', texte: T(p.enCours ? 'paroles.traductionEnCours' : p.peutTraduire ? 'paroles.traduire' : 'paroles.traduirePc') })
  return el('div', { class: 'paroles__barre' }, el('div', { class: 'paroles__coin' }, bouton), note)
}
/** Montre le rond « Traduction », puis le laisse s'effacer au bout de 3 s sans toucher. */
function reveillerTraduction() {
  const b = L.vueParoles && L.vueParoles.querySelector('.paroles__barre')
  if (!b) return
  b.removeAttribute('data-repos')
  clearTimeout(reveillerTraduction.m)
  reveillerTraduction.m = setTimeout(() => b.setAttribute('data-repos', ''), 3000)
}
let parolesTouchees = 0
function majParoles() {
  if (!L.vueParoles || L.vue !== 'paroles') return
  const v = etatAffiche()
  if (!v || !v.id) return
  if (L.parolesId !== v.id) {
    L.parolesId = v.id
    L.parolesLignes = null
    remplir(L.vueParoles, el('p', { class: 'discret', texte: T('chargement') }))
    const id = v.id
    parolesDe(id).then((p) => {
      if (L.parolesId !== id) return
      if (p.erreur) return remplir(L.vueParoles, el('p', { class: 'discret', texte: p.erreur }))
      if (prefs.parolesTraduites) demanderTraduction(id, true)
      const trad = traductionMontree(p)
      const sous = (i) => (trad && trad[i] && trad[i].trim() ? el('small', { class: 'paroles__trad', texte: trad[i] }) : null)
      const barre = barreTraduction(p, id)
      if (p.datees) {
        L.parolesLignes = p.lignes.map((x, i) => ({ ...x, el: el('button', { class: 'paroles__ligne', onclick: () => { const s = x.debut / 1000; if (ici.media) ici.media.currentTime = s; else commande({ action: 'seek', position: s }) } }, el('span', { texte: x.texte || '♪' }), sous(i)) }))
        remplir(L.vueParoles, barre, ...L.parolesLignes.map((x) => x.el))
        L.parolesCourante = -1
        majParoles()
      } else if (p.texte && trad) remplir(L.vueParoles, barre, el('div', { class: 'paroles__texte paroles__texte--traduit' }, p.texte.split('\n').map((l, i) => el('p', {}, l.trim() ? l : ' ', sous(i)))))
      else if (p.texte) remplir(L.vueParoles, barre, el('p', { class: 'paroles__texte', texte: p.texte }))
      else remplir(L.vueParoles, el('p', { class: 'discret paroles__rien', texte: T('paroles.aucune') }))
      reveillerTraduction()
    })
    return
  }
  const l = L.parolesLignes
  if (!l || !l.length) return
  const t = (v.position || 0) * 1000 + 250
  let k = -1
  for (let i = 0; i < l.length && l[i].debut <= t; i++) k = i
  if (k === L.parolesCourante) return
  if (L.parolesCourante >= 0 && l[L.parolesCourante]) l[L.parolesCourante].el.removeAttribute('aria-current')
  L.parolesCourante = k
  if (k >= 0) {
    l[k].el.setAttribute('aria-current', 'true')
    if (Date.now() - parolesTouchees > 4000) l[k].el.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }
}
/** Les infos d'un film à la place de l'image (maquette v2) : année, genres, durée, équipe, résumé. */
function majInfos(v) {
  if (!L.vueInfos || L.vue !== 'infos' || !v || !v.id || L.infosId === v.id) return
  L.infosId = v.id
  remplir(L.vueInfos, el('p', { class: 'discret', texte: T('chargement') }))
  const id = v.id
  infosDe(id).then((e) => { if (L.infosId === id) remplir(L.vueInfos, e ? blocInfosFilm(e) : el('p', { class: 'discret', texte: T('infos.aucune') })) })
}

/** La sortie : « PC » (le téléphone télécommande) ou « Ce téléphone » (il lit lui-même) ; gardée, sans rien lancer. */
function choisirSortie(s, silencieux) {
  prefs.sortie = s
  garderPrefs()
  majLecteur()
  majReprise(true)
  if (!silencieux) etat(T(s === 'telephone' ? 'sortie.choisieTelephone' : 'sortie.choisiePc'), true)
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
    const sig = JSON.stringify([tel, dif && dif.id, liste.map((a) => a.id), prefs.sortie, ici.airplay, ici.airplayDispo, ici.distanteDispo, video, ici.relaisAide, activitesLecture().map((a) => [a.ou, a.titre])])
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
  const prendreIci = () => { choisirSortie('telephone', true); if (!tel && enCours) passerIci(lecteur.id, lecteur.position || 0, rangPc()) }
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
  // « Ce qui joue » (maquette v2) : chaque lecture en cours, où, avec ■ pour l'arrêter ; puis « Tout arrêter ».
  const act = activitesLecture()
  const ligneJoue = (a) => {
    const titre = el('small', { class: 'appareil__joue', texte: a.titre ? '▶ ' + a.titre : '' })
    if (!a.titre && a.idTitre) infosDe(a.idTitre).then((e) => { if (e && e.titre) titre.textContent = '▶ ' + e.titre })
    return el('div', { class: 'appareil' }, icone(a.icone), el('span', {}, a.ou + (a.detail ? ' · ' + a.detail : ''), titre),
      el('button', { class: 'appareil__stop', 'aria-label': T('encours.arreter') + ' : ' + a.ou, onclick: a.arreter }, icone('stop')))
  }
  dans.replaceChildren(...[
    act.length ? el('p', { class: 'groupe', texte: T('encours.titre') }) : null,
    act.length ? el('div', { class: 'liste-choix' }, act.map(ligneJoue)) : null,
    act.length ? el('button', { class: 'tout-arreter', onclick: () => arreterPartout('tout') }, icone('stop'), T('encours.toutArreter')) : null,
    peutPc ? el('p', { class: 'groupe', texte: T('sortie.groupePc') }) : null,
    peutPc ? el('div', { class: 'liste-choix' },
      choix(T('lecture.cePc'), null, !dif && !tel && prefs.sortie !== 'telephone', () => { versPc(); fermer() }, 'ecouter'),
      ...liste.map((a) => choix(a.nom, T('sortie.parLePc'), !!dif && dif.id === a.id, () => { versAppareil(a); fermer() }))) : null,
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
//     Ajouter à la file, Fiche) ; sur « En lecture » : où jouer (ce PC, un appareil, ce téléphone) ;
//   - glisser depuis le centre (5 déc.) : vers la gauche ou vers MENU → les écrans précédents, un cran par
//     écran ; vers la droite → l'écran qu'on vient de quitter, ou celui de la ligne choisie ;
//   - glisser une ligne : vers la droite → sur le PC, vers la gauche → sur ce téléphone ;
//   - MENU (haut de la molette) : revenir ; ⏮ ⏭ : précédent / suivant ; bas : lecture / pause.
const MOL = { pile: [], sel: [], suivants: [], lignes: [], cache: new Map(), choix: null, el: null, volume: null, minuterieVolume: null, generation: 0 }
const MOL_RANG = 40 // la hauteur d'une ligne de l'écran, en pixels
const MOL_PAS_GESTE = 48 // un écran de plus (ou de moins) tous les 48 pixels glissés depuis le centre
const navigationMolette = () => prefs.navigation === 'molette'
/**
 * Le style des pages (10 déc.) : Classique ou Verre — onglets et lecteur flottants, listes en cartes, une ligne de
 * temps qu'on tient au doigt. La Molette garde en mémoire celui d'où l'on vient : ses détours et son retour le reprennent.
 */
const styleNormal = () => (prefs.navigation === 'verre' || (prefs.navigation === 'molette' && prefs.styleNormal === 'verre') ? 'verre' : 'classique')
function choisirNavigation(n) {
  MOL.detour = false
  if (n !== 'molette') prefs.styleNormal = n
  prefs.navigation = n
  garderPrefs()
  appliquerNavigation()
}
/**
 * Classique ou Molette, d'après la préférence : la molette prend la place des pages ; l'en-tête et les onglets
 * restent (maquette v2 : on n'est jamais coincé), le mini-lecteur s'efface (l'écran de la molette montre ce qui joue).
 */
function appliquerNavigation() {
  document.documentElement.dataset.style = styleNormal()
  // Un détour par la navigation normale (Sharo, Rechercher, une page) : la molette reste le choix retenu.
  if (!navigationMolette()) MOL.detour = false
  const oui = navigationMolette() && !!capacites && !MOL.detour
  document.body.classList.toggle('en-molette', oui)
  if (oui) {
    if (!MOL.el) construireMolette()
    MOL.el.hidden = false
    if (!MOL.pile.length) { MOL.pile = [{ type: 'racine' }]; MOL.sel = [0] }
    molDessiner()
  } else if (MOL.el) MOL.el.hidden = true
  actionsVue()
}
/**
 * Un onglet touché en navigation Molette : Accueil, Musique et Vidéos ouvrent leur menu sur la molette ; Sharo et
 * Rechercher, leur page normale (la molette revient par son icône, en haut). Rend `false` si l'onglet n'a pas de menu.
 */
function molOnglet(v) {
  const menus = { accueil: [], musique: [{ type: 'musique' }], videos: [{ type: 'titres', genre: 'video', titre: T('biblio.videos') }] }
  if (!menus[v]) { MOL.detour = true; appliquerNavigation(); return false }
  MOL.detour = false
  fermerPages()
  fermerFeuille()
  MOL.pile = [{ type: 'racine' }, ...menus[v]]
  MOL.sel = MOL.pile.map(() => 0)
  MOL.suivants = []
  vueCourante = v
  for (const b of $('#nav').children) b.setAttribute('aria-current', b.dataset.vue === v ? 'page' : 'false')
  $('#titreVue').textContent = T('nav.' + v)
  appliquerNavigation()
  return true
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
  $('#titreVue').textContent = T('nav.' + (VUES[vueCourante] ? vueCourante : 'accueil'))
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
  // En bas de l'écran (3 déc.), comme la ligne d'état d'un baladeur : paroles, aléatoire, sans blanc, file d'attente.
  MOL.icones = {
    paroles: molIcone('paroles', T('molette.paroles'), molBasculerParoles),
    traduction: molIcone('traduction', T('paroles.traduction'), molBasculerTraduction),
    aleatoire: molIcone('aleatoire', T('lecture.aleatoire'), molBasculerAleatoire),
    sansBlanc: molIcone('sansBlanc', T('molette.sansBlanc'), molBasculerSansBlanc),
    file: molIcone('file', T('lecture.file'), () => (molNoeud().type === 'file' ? molRevenir() : molOuvrir({ type: 'file', titre: T('lecture.file') }))),
  }
  MOL.el = el('div', { class: 'molette-app', id: 'moletteApp' },
    // Le retour à la navigation classique et Sharo sont en haut et dans les onglets (maquette v2) : pas ici en double.
    // L'écran a l'air d'un petit écran à cristaux liquides (3 déc.) : rétroéclairé, ses lignes de points à peine visibles.
    el('div', { class: 'mol-ecran mol-ecran--lcd' }, el('div', { class: 'mol-barre' }, MOL.indicateur, MOL.titre, MOL.ou), MOL.corps,
      el('div', { class: 'mol-icones', role: 'toolbar', 'aria-label': T('molette.icones') }, ...Object.values(MOL.icones)), MOL.choixEl, MOL.bulle),
    MOL.roue)
  document.body.append(MOL.el)
  brancherRoue()
}

/** Karaoké : les paroles prennent tout l'écran ; toucher l'écran rappelle le titre et les icônes quelques secondes. */
function molKaraoke(oui) {
  const e = MOL.corps.parentElement
  if (oui === e.hasAttribute('data-karaoke')) return
  e.toggleAttribute('data-karaoke', oui)
  if (oui) molOutils()
}
function molOutils() {
  const e = MOL.corps.parentElement
  if (!e.hasAttribute('data-karaoke')) return
  e.toggleAttribute('data-outils', true)
  clearTimeout(molOutils.m)
  molOutils.m = setTimeout(() => e.removeAttribute('data-outils'), 3500)
}
/** Une petite icône de la ligne du bas : allumée (`aria-pressed`) quand ce qu'elle règle est en marche. */
const molIcone = (nom, libelle, action) => el('button', { class: 'mol-icone', 'aria-label': libelle, title: libelle, onclick: (ev) => { ev.stopPropagation(); molCran(); molOutils(); action() } }, icone(nom))
function molMajIcones() {
  const i = MOL.icones
  if (!i) return
  const m = (capacites && capacites.modules) || {}
  i.paroles.setAttribute('aria-pressed', String(!!prefs.molParoles))
  // La traduction, à côté des paroles, quand elles sont à l'écran (3 déc.).
  i.traduction.setAttribute('aria-pressed', String(!!prefs.parolesTraduites))
  i.traduction.hidden = !prefs.molParoles
  i.aleatoire.setAttribute('aria-pressed', String(aleatoireActif()))
  i.sansBlanc.setAttribute('aria-pressed', String(!!prefs.sansBlanc))
  i.file.setAttribute('aria-pressed', String(molNoeud() && molNoeud().type === 'file'))
  // Sans blanc ne vaut que pour ce que le téléphone joue lui-même ; la file, pour un endroit qui en a une.
  i.sansBlanc.hidden = !m.streaming
  i.file.hidden = !(m.lecteur || surTelephone())
  i.aleatoire.hidden = !(m.lecteur || surTelephone())
}
/** Le karaoké : les paroles sur tout l'écran de la molette, à la place de la pochette et des barres. */
function molBasculerParoles() {
  prefs.molParoles = !prefs.molParoles
  garderPrefs()
  molBulle(T(prefs.molParoles ? 'molette.parolesOui' : 'molette.parolesNon'))
  if (prefs.molParoles && molNoeud().type !== 'lecture') molOuvrir({ type: 'lecture' })
  else molDessiner()
  molMajIcones()
}
/** Traduire les paroles à l'écran : celle que le PC a gardée, sinon il la fait. */
function molBasculerTraduction() {
  const v = etatAffiche()
  if (!v || !v.id) return
  basculerTraduction(v.id)
  molBulle(T(prefs.parolesTraduites ? 'molette.traductionOui' : 'molette.traductionNon'))
  molMajIcones()
}
function molBasculerAleatoire() {
  const voulu = !aleatoireActif()
  basculerAleatoire()
  molBulle(T(voulu ? 'molette.aleatoireOui' : 'molette.aleatoireNon'))
  setTimeout(molMajIcones, 400)
}
function molBasculerSansBlanc() {
  prefs.sansBlanc = !prefs.sansBlanc
  garderPrefs()
  molBulle(T(prefs.sansBlanc ? 'molette.sansBlancOui' : 'molette.sansBlancNon'))
  molMajIcones()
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
    // Les catégories d'abord (demande du 5 déc.). « En cours » et « Écouter sur » sont partis : ce qui joue est
    // dans « En lecture », et l'endroit où jouer se change par le bouton du haut, en glissant « En lecture » ou
    // en y maintenant le centre.
    l = [
      m.bibliotheque && { texte: T('molette.musique'), ouvre: { type: 'musique' } },
      m.bibliotheque && { texte: T('biblio.videos'), ouvre: { type: 'titres', genre: 'video', titre: T('biblio.videos') } },
      HL.liste.length && { texte: T('biblio.horsLigne'), ouvre: { type: 'horsLigne', titre: T('biblio.horsLigne') } },
      { texte: T('molette.lecture'), ouvre: { type: 'lecture' } },
      m.bibliotheque && { texte: T('raccourcis.recents'), ouvre: { type: 'recents' } },
      m.bibliotheque && { texte: T('raccourcis.favoris'), ouvre: { type: 'favoris' } },
      m.images && { texte: T('images.titre'), action: ouvrirImages },
      (m.lecteur || surTelephone()) && { texte: T('lecture.file'), ouvre: { type: 'file', titre: T('lecture.file') } },
      // Sharo, Rechercher et Réglages : par les onglets et l'engrenage, toujours là (maquette v2).
    ].filter(Boolean)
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
  } else if (n.type === 'file') {
    garder = false
    const tel = surTelephone()
    const fa = fileActive()
    const f = fa.items
    const rang = fa.rang
    l = f.map((x, k) => ({ texte: x.titre || '—', petit: x.artiste || '', coche: k === rang, action: () => { fileAller(k); molOuvrir({ type: 'lecture' }) } }))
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
  avantAttente()
  const p0 = await api('/api/v1/bibliotheque?genre=audio&page=0')
  const pages = Math.max(1, Math.ceil(p0.total / p0.taille))
  const p = pages > 1 ? await api('/api/v1/bibliotheque?genre=audio&page=' + Math.floor(Math.random() * pages)) : p0
  connaitre(p.elements)
  await melanger(p.elements.map((x) => x.id))
  molOuvrir({ type: 'lecture' })
}

/** Où peut jouer EnTube : ce PC, les appareils qu'il voit (ampli, télé), ce téléphone. */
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
    l.push({ nom: T('ici.ceTelephone'), actif: tel || (!dif && prefs.sortie === 'telephone'), ici: true, faire: () => { choisirSortie('telephone', true); if (!tel && enCours) passerIci(lecteur.id, lecteur.position || 0, rangPc()) } })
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
    if (lecteur && lecteur.id) passerIci(lecteur.id, Math.floor((v && v.position) || lecteur.position || 0), rangPc())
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
function molOuvrir(n) { MOL.pile.push(n); MOL.sel.push(0); MOL.suivants = []; molDessiner() }
/** Un écran en arrière ; celui qu'on quitte se garde pour « en avant ». Rend `false` à la racine. */
function molRevenir() {
  if (MOL.choix) { molFermerChoix(); return true }
  if (MOL.pile.length <= 1) return false
  MOL.suivants.push({ n: MOL.pile.pop(), sel: MOL.sel.pop() })
  molDessiner()
  molCran()
  return true
}
/** Un écran en avant : celui qu'on vient de quitter, sinon celui de la ligne choisie (s'il en ouvre un). */
function molAvancer() {
  if (MOL.choix) return false
  const s = MOL.suivants.pop()
  if (s) { MOL.pile.push(s.n); MOL.sel.push(s.sel); molDessiner(); molCran(); return true }
  const x = molNoeud().type !== 'lecture' && MOL.lignes[MOL.sel[MOL.sel.length - 1]]
  if (!x || !x.ouvre) return false
  molOuvrir(x.ouvre)
  molCran()
  return true
}
async function molDessiner() {
  if (!MOL.el || MOL.el.hidden) return
  const n = molNoeud()
  MOL.titre.textContent = n.type === 'racine' ? 'EnTube' : molTitre(n)
  molMajOu()
  molMajIcones()
  if (n.type === 'lecture') return molDessinerLecture()
  molKaraoke(false)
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
  if (!v || !v.titre) { molKaraoke(false); return MOL.corps.replaceChildren(el('p', { class: 'mol-attente', texte: T('accueil.rien') })) }
  // Les paroles se montrent pour un morceau seulement (pas pour un film) ; allumées ou éteintes, l'écran se refait.
  const avecParoles = !!prefs.molParoles && v.genre !== 'video' && !enVideo()
  const forme = String(v.id) + (avecParoles ? '+paroles' + (prefs.parolesTraduites ? '+trad' : '') : '')
  if (!MOL.corps.querySelector('.mol-lecture') || MOL.corps.dataset.id !== forme || MOL.refaire) {
    MOL.refaire = false
    MOL.corps.dataset.id = forme
    MOL.lecture = { image: vignette(v.id, 'mol-pochette'), titre: el('b'), artiste: el('span'), ou: el('span', { class: 'mol-joue' }), barre: el('i'), ecoule: el('span'), reste: el('span'), vol: el('i'), volNombre: el('span'), paroles: avecParoles ? el('div', { class: 'mol-paroles', 'aria-live': 'off' }) : null, lignes: null, courante: -2 }
    const x = MOL.lecture
    x.infos = el('div', { class: 'mol-infos' })
    // Karaoké : rien que les paroles, sur la pochette floutée, et un filet pour l'avancement. La molette, elle, ne change pas.
    if (avecParoles) MOL.corps.replaceChildren(el('div', { class: 'mol-lecture mol-lecture--paroles' }, el('div', { class: 'mol-karaoke__fond', 'aria-hidden': 'true' }, x.image), x.paroles, el('div', { class: 'mol-progression' }, x.barre)))
    else MOL.corps.replaceChildren(el('div', { class: 'mol-lecture' },
      x.image, el('div', { class: 'mol-lecture__textes' }, x.titre, x.artiste, x.ou),
      el('div', { class: 'mol-progression' }, x.barre), el('div', { class: 'mol-temps' }, x.ecoule, x.reste),
      el('div', { class: 'mol-volume' }, icone('volumeBas'), el('div', { class: 'mol-progression' }, x.vol), x.volNombre),
      el('p', { class: 'mol-aide', texte: T('molette.aideBasculer') })),
      x.infos)
    molKaraoke(avecParoles)
    if (avecParoles) molChargerParoles(v.id)
    brancherGlisserLecture(MOL.corps.firstChild)
    const id = v.id
    infosDe(id).then((e) => { if (e && e.genre === 'video' && MOL.corps.dataset.id === String(id)) x.infos.replaceChildren(blocInfosFilm(e)) })
  }
  const x = MOL.lecture
  MOL.titre.textContent = avecParoles ? v.titre : molTitre(molNoeud())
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
  if (x.paroles) molMajParoles(p)
}
/** Les paroles du morceau, pour l'écran « En lecture » : lignes datées (suivies), sinon le texte, à faire défiler. */
function molChargerParoles(id) {
  const x = MOL.lecture
  x.paroles.replaceChildren(el('span', { class: 'mol-paroles__suite', texte: T('chargement') }))
  parolesDe(id).then((p) => {
    if (MOL.lecture !== x) return
    if (p.erreur || (!p.datees && !p.texte)) molKaraoke(false)
    if (p.erreur || (!p.datees && !p.texte)) return x.paroles.replaceChildren(el('span', { class: 'mol-paroles__suite', texte: p.erreur || T('paroles.aucune') }))
    const trad = traductionMontree(p)
    // Traduction allumée mais pas (encore) là : le PC la fait, ou dit pourquoi il ne peut pas.
    if (prefs.parolesTraduites) {
      demanderTraduction(id, true)
      if (!p.traduction || p.enCours) x.note = T(p.enCours ? 'paroles.traductionEnCours' : p.peutTraduire ? 'paroles.traduire' : 'paroles.traduirePc')
    }
    if (p.datees) {
      x.lignes = p.lignes.map((l, i) => {
        // Les mots ne s'allument un à un que si la source les date ; sinon, la ligne entière.
        const mots = (l.mots || []).map(([debut, texte]) => ({ debut, el: el('span', { class: 'mol-karaoke__mot', texte }) }))
        const ligne = el('p', { class: 'mol-karaoke__ligne' }, ...(mots.length ? mots.map((m) => m.el) : [l.texte || '♪']), trad && trad[i] && trad[i].trim() ? el('small', { texte: trad[i] }) : null)
        return { debut: l.debut, mots, el: ligne }
      })
      x.piste = el('div', { class: 'mol-karaoke__piste' }, x.lignes.map((l) => l.el))
      remplir(x.paroles, x.note ? el('p', { class: 'mol-paroles__note', texte: x.note }) : null, x.piste)
      x.courante = -2
      // Suivi de près (la page ne se redessine que deux fois par seconde), tant que cet écran est là.
      const suivre = () => { const v = etatAffiche(); if (v) molMajParoles(Math.min(Math.max(1, v.duree || 0), v.position || 0)) }
      suivre()
      const i = setInterval(() => { if (MOL.lecture !== x || !x.piste.isConnected) return clearInterval(i); if (!document.hidden && MOL.el && !MOL.el.hidden) suivre() }, 120)
    } else {
      x.paroles.classList.add('mol-paroles--texte')
      remplir(x.paroles, x.note ? el('p', { class: 'mol-paroles__note', texte: x.note }) : null, ...p.texte.split('\n').map((l, i) => el('p', {}, l.trim() ? l : '\u00a0', trad && trad[i] && trad[i].trim() ? el('small', { texte: trad[i] }) : null)))
    }
  })
}
/** La ligne en cours (à `p` secondes) au milieu de l'écran, en grand ; ses mots s'allument s'ils sont datés. */
function molMajParoles(p) {
  const x = MOL.lecture
  if (!x || !x.lignes) return
  const t = p * 1000 + 250
  let k = -1
  for (let i = 0; i < x.lignes.length && x.lignes[i].debut <= t; i++) k = i
  const haut = x.paroles.clientHeight
  if (k !== x.courante || haut !== x.haut) {
    const avant = x.lignes[x.courante]
    if (avant) { avant.el.removeAttribute('aria-current'); avant.mots.forEach((m) => m.el.classList.remove('dit')) }
    x.courante = k
    x.haut = haut
    if (k >= 0) x.lignes[k].el.setAttribute('aria-current', 'true')
    const e = x.lignes[Math.max(0, k)].el
    x.piste.style.transform = `translateY(${Math.round(haut / 2 - e.offsetTop - e.offsetHeight / 2)}px)`
  }
  if (k >= 0) for (const m of x.lignes[k].mots) m.el.classList.toggle('dit', m.debut <= t)
}
const molOuTexte = () => { const tel = surTelephone(); const dif = !tel && lecteur && lecteur.diffusion; return T(enVideo() ? 'lecture.regardeSur' : 'lecture.joueSur', { ou: tel ? T('ici.ceTelephone') : dif ? dif.nom : T('lecture.cePc') }) }
function molMajOu() {
  const tel = surTelephone()
  const dif = !tel && lecteur && lecteur.diffusion
  MOL.ou.replaceChildren(icone(tel ? 'telephone' : dif ? 'appareil' : 'ecouter'), tel ? T('molette.ici') : dif ? dif.nom : 'PC')
  const v = etatAffiche()
  MOL.indicateur.replaceChildren(v && v.titre ? icone(v.enPause ? 'pause' : 'lecture') : '')
}
/** L'état du lecteur a changé : l'écran « En lecture » et l'indicateur suivent ; `refaire` : l'écran se reconstruit. */
function molMaj(refaire) {
  if (!MOL.el || MOL.el.hidden) return
  if (refaire) MOL.refaire = true
  molMajOu()
  molMajIcones()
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
  // En karaoké, la barre du son n'est pas à l'écran : le niveau se dit.
  if (MOL.lecture && MOL.lecture.paroles) molBulle('🔊 ' + MOL.volume + ' %')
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
  // Le centre : appui court → ouvrir / lire ; maintenu ½ s → « Lire sur… » ; glissé → naviguer (5 déc.) :
  // vers la gauche ou vers MENU, les écrans précédents (un par cran de MOL_PAS_GESTE pixels) ; vers la droite,
  // en avant. Revenir sur ses pas pendant le même geste défait les crans.
  const c = MOL.centre
  let minuterie = null
  let maintenu = false
  let geste = null
  const relacher = () => {
    clearTimeout(minuterie)
    c.classList.remove('appui', 'maintien', 'glisse')
    c.style.removeProperty('--gx')
    c.style.removeProperty('--gy')
  }
  c.addEventListener('pointerdown', (ev) => {
    ev.stopPropagation()
    maintenu = false
    geste = { x: ev.clientX, y: ev.clientY, axe: null, pas: 0 }
    c.setPointerCapture(ev.pointerId)
    c.classList.add('appui', 'maintien')
    minuterie = setTimeout(() => { maintenu = true; c.classList.remove('maintien'); if (!MOL.choix) molChoix() }, 500)
  })
  c.addEventListener('pointermove', (ev) => {
    if (!geste || maintenu) return
    const dx = ev.clientX - geste.x
    const dy = ev.clientY - geste.y
    if (!geste.axe) {
      if (Math.hypot(dx, dy) < 12) return
      // Vers le bas (lecture / pause) : pas un geste de navigation.
      geste.axe = Math.abs(dx) >= Math.abs(dy) ? 'x' : dy < 0 ? 'y' : 'aucun'
      clearTimeout(minuterie)
      c.classList.remove('maintien')
      c.classList.add('glisse')
    }
    if (geste.axe === 'aucun') return
    const decalage = geste.axe === 'x' ? -dx : -dy
    c.style.setProperty('--gx', Math.max(-18, Math.min(18, geste.axe === 'x' ? dx / 3 : 0)) + 'px')
    c.style.setProperty('--gy', Math.max(-18, Math.min(0, geste.axe === 'y' ? dy / 3 : 0)) + 'px')
    // `pas` > 0 : écrans en arrière ; < 0 : en avant (à droite seulement). Un cran qui ne mène nulle part ne compte pas.
    const voulu = Math.trunc(decalage / MOL_PAS_GESTE)
    const cible = geste.axe === 'y' ? Math.max(0, voulu) : voulu
    while (geste.pas < cible && molRevenir()) geste.pas++
    while (geste.pas > cible && molAvancer()) geste.pas--
  })
  c.addEventListener('pointerup', () => {
    relacher()
    molReveillerClic()
    if (!maintenu && !(geste && geste.axe)) molCentre()
    maintenu = true
    geste = null
  })
  c.addEventListener('pointercancel', () => { relacher(); maintenu = true; geste = null })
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
    else molOutils()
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

// ── Les notifications : sur le téléphone, application fermée (Web Push), et en bandeau quand elle est ouverte ──
const AL = { n: null, bandeau: null }
const peutAlerter = () => window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
const octetsDe = (b) => Uint8Array.from(atob(b.replace(/-/g, '+').replace(/_/g, '/')), (x) => x.charCodeAt(0))
const abonnementIci = async () => (await navigator.serviceWorker.ready).pushManager.getSubscription()

/** Réglages ▸ Notifications : un interrupteur, un essai ; sinon, pourquoi ce n'est pas possible ici. */
function carteAlertes() {
  const c = el('div', { class: 'carte' })
  if (!peutAlerter()) {
    // Sur un iPhone, seule l'application posée sur l'écran d'accueil peut notifier ; ailleurs, il faut la page en HTTPS.
    const ios = surIos() && window.isSecureContext && !installee()
    remplir(c, el('p', { texte: T(ios ? 'alertes.ios' : 'alertes.https') }), ios ? etapesIos() : null)
    return c
  }
  const dire = el('p', { class: 'discret', role: 'status' })
  const essai = el('button', { class: 'bouton bouton--doux', hidden: true, texte: T('alertes.essai') })
  essai.addEventListener('click', () => api('/api/v1/alertes/essai', { methode: 'POST', corps: {} }).then(() => { dire.textContent = T('alertes.essaiParti') }, (x) => { dire.textContent = x.message }))
  const b = interrupteur(false, async (v) => {
    try {
      dire.textContent = ''
      if (v) await abonner()
      else await desabonner()
      essai.hidden = !v
    } catch (x) {
      b.setAttribute('aria-checked', 'false')
      essai.hidden = true
      dire.textContent = Notification.permission === 'denied' ? T('alertes.refuse') : x.message || String(x)
    }
  }, T('alertes.titre'))
  Promise.all([api('/api/v1/alertes'), abonnementIci()]).then(([r, s]) => {
    const oui = !!(r.abonne && s && Notification.permission === 'granted')
    b.setAttribute('aria-checked', String(oui))
    essai.hidden = !oui
  }).catch((x) => { dire.textContent = x.message })
  remplir(c, el('div', { class: 'menu-ligne' }, icone('cloche'), el('span', { texte: T('alertes.recevoir') }), b), el('p', { class: 'discret', texte: T('alertes.aide') }), el('div', { class: 'rangee' }, essai), dire)
  return c
}
async function abonner() {
  // L'autorisation d'abord : l'iPhone ne la demande qu'à la suite immédiate d'un toucher.
  if ((await Notification.requestPermission()) !== 'granted') throw new Error(T('alertes.refuse'))
  const r = await api('/api/v1/alertes')
  const sw = await navigator.serviceWorker.ready
  // Un ancien abonnement, pris avec une autre clé (un autre PC), empêcherait le nouveau.
  const ancien = await sw.pushManager.getSubscription()
  if (ancien) await ancien.unsubscribe()
  const s = await sw.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: octetsDe(r.cle) })
  await api('/api/v1/alertes', { methode: 'POST', corps: { abonnement: s.toJSON() } })
}
async function desabonner() {
  await api('/api/v1/alertes', { methode: 'POST', corps: { abonnement: null } })
  const s = await abonnementIci()
  if (s) await s.unsubscribe()
}

/** Ce qui vient d'arriver, dit dans la page ouverte (sauf ce qu'elle montre déjà). */
async function verifierAlertes() {
  const premiere = AL.n === null
  const r = await api('/api/v1/alertes' + (premiere ? '' : '?depuis=' + AL.n)).catch(() => null)
  if (!r) return
  // Le PC a redémarré : il recompte depuis le début.
  if (!premiere && r.dernier < AL.n) { AL.n = r.dernier; return }
  AL.n = r.dernier
  if (premiere) return
  const ici = SH.page && pile.at(-1) === SH.page.de ? (SH.page.ami ? 'ami:' + SH.page.ami : SH.page.hub ? 'hub:' + SH.page.hub : '') : ''
  const a = r.alertes.filter((x) => !x.ou || x.ou !== ici).at(-1)
  if (a) bandeauAlerte(a)
}
function bandeauAlerte(a) {
  if (AL.bandeau) AL.bandeau.remove()
  const b = el('button', { class: 'alerte-bandeau', role: 'status', onclick: () => { b.remove(); ouvrirCible(a.ou) } }, el('span', { class: 'alerte-bandeau__ic' }, icone(a.ou.startsWith('hub:') ? 'hub' : 'bulle')), el('span', { texte: a.corps }))
  AL.bandeau = b
  document.body.append(b)
  setTimeout(() => b.remove(), 6000)
}

/** Là où mène une notification : « ami:<id> » sa conversation, « hub:<id> » le hub. */
async function ouvrirCible(ou) {
  const [genre, id] = String(ou || '').split(':')
  if (!capacites || !capacites.modules.sharo) return
  fermerPages()
  afficher('sharo')
  if (genre === 'hub' && id && capacites.modules.hubs) return ouvrirDiscussion(id)
  if (genre !== 'ami' || !id) return
  if (!SH.e) SH.e = await api('/api/v1/sharo').catch(() => null)
  const a = SH.e && (SH.e.amis || []).find((x) => x.id === id)
  if (a) ouvrirConversation(a)
}
/** L'application ouverte par une notification : l'adresse dit où aller. */
function suivreCible() {
  const ou = (location.hash.match(/[#&]o=([^&]+)/) || [])[1]
  if (!ou) return
  history.replaceState(history.state, '', location.pathname + location.search)
  ouvrirCible(decodeURIComponent(ou))
}
if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', (ev) => { if (ev.data && ev.data.type === 'entube-ouvrir') ouvrirCible(ev.data.ou) })
// ── Les profils Sharo (maquette du 8 déc.) : celui d'un ami, le mien, et le modifier ──
// Les mêmes couleurs que sur le PC et dans le moteur (`fiche.rs`).
const COULEURS_PROFIL = [['#a8134a', 'rose'], ['#a3470c', 'brique'], ['#6e5a0b', 'ocre'], ['#1f7a5c', 'sapin'], ['#1c6785', 'lagon'], ['#3f5fb0', 'bleu'], ['#8a3d9e', 'prune'], ['#50545f', 'ardoise']]
const GENRES_PROFIL = { album: 'album', audio: 'musique', video: 'film' }
// La photo ou la bannière d'un profil, gardée pour la visite : redemandée seulement si son empreinte change.
const imagesProfil = new Map()
function imageProfil(id, genre, empreinte) {
  const cle = [id, genre, empreinte].join('|')
  if (!imagesProfil.has(cle)) imagesProfil.set(cle, api('/api/v1/sharo/profil/image?genre=' + genre + (id ? '&ami=' + encodeURIComponent(id) : '')).then((r) => r.donnees || null).catch(() => { imagesProfil.delete(cle); return null }))
  return imagesProfil.get(cle)
}
/** Un avatar : la photo si la personne en a une, sinon son initiale sur sa couleur. `id` vide : moi. */
function avatarProfil(p, classe) {
  const a = avatar(p.pseudo, p.id, classe)
  if (p.couleur) a.style.background = p.couleur
  if (p.photo) imageProfil(p.moi ? '' : p.id, 'photo', p.photo).then((d) => { if (d) a.replaceChildren(el('img', { src: d, alt: '' })) })
  return a
}
const ouvrirProfil = (id) => ouvrirPage((c) => rendreProfil(c, id))

async function rendreProfil(c, id) {
  const ici = pile.at(-1)
  let sig = ''
  // La version gardée sur le PC d'abord (aussitôt, même si l'ami est absent), puis relue auprès de lui.
  const charger = async (garde) => {
    const p = await api('/api/v1/sharo/profil?' + new URLSearchParams({ ...(id ? { ami: id } : {}), ...(garde ? { garde: '1' } : {}) }))
    const s = JSON.stringify(p)
    if (pile.at(-1) !== ici || s === sig) return
    sig = s
    dessinerProfil(c, p)
  }
  SH.page = { de: ici, f: () => charger(true) }
  await charger(true)
  if (id) charger(false).catch(() => null)
}

/** La tête : la bannière, la photo au milieu, le nom, la phrase du moment, la ligne d'état. */
function teteProfil(p, boutons, etatTexte) {
  const f = p.fiche || {}
  const ban = el('div', { class: 'profil-m__ban' })
  if (p.bandeau) imageProfil(p.moi ? '' : p.id, 'bandeau', p.bandeau).then((d) => { if (d) ban.prepend(el('img', { src: d, alt: '' })) })
  ban.append(el('div', { class: 'profil-m__haut' }, boutons))
  return [ban, el('div', { class: 'profil-m__qui' },
    el('span', { class: 'avatar-presence' }, avatarProfil({ ...p, couleur: f.couleur }, 'avatar--profil'), p.moi ? null : el('i', { class: 'presence-point', 'data-en-ligne': String(!!p.enLigne) })),
    el('h1', { texte: p.pseudo || '?' }),
    f.phrase ? el('p', { class: 'profil-m__phrase', texte: T('profil.guillemets', { texte: f.phrase }) }) : null,
    el('p', { class: 'discret' }, etatTexte))]
}
const sectionProfil = (titre, ...corps) => el('section', { class: 'profil-m__sec' }, titre instanceof Node ? titre : el('h2', { class: 'titre-section', texte: titre }), ...corps)
const chipsProfil = (noms) => el('div', { class: 'puces' }, noms.map((n) => el('span', { class: 'puce puce--fixe', texte: n })))
const ligneProfil = (nom, valeur) => el('div', { class: 'reglage' }, el('span', { class: 'reglage__texte' }, el('b', { texte: nom })), el('span', { class: 'discret', texte: valeur }))
/** Une œuvre en vignette : son image (ou l'icône de son genre), son titre, l'artiste ; `pied` dessous. */
function oeuvreProfil(x, image, pied) {
  return el('div', { class: 'oeuvre' }, el('span', { class: 'oeuvre__image' + (x.genre === 'video' ? ' oeuvre__image--haute' : '') }, image ? (image instanceof Node ? image : el('img', { src: image, alt: '' })) : icone(GENRES_PROFIL[x.genre] || 'musique')),
    el('b', { texte: x.titre }), el('small', { texte: [x.artiste, x.annee].filter(Boolean).join(' · ') || T('profil.genre.' + x.genre) }), pied || null)
}
/** « Demander » : les fichiers de cette œuvre vont sur le PC. */
function boutonDemander(p, x) {
  if (x.aussi) return el('small', { class: 'oeuvre__aussi' }, icone('coche'), T('profil.aussi'))
  if (p.moi || !(x.ids || []).length) return null
  const b = el('button', { class: 'bouton bouton--doux bouton--petit', texte: T('profil.demander') })
  b.addEventListener('click', async () => {
    if (!confirm(T('destination.pc', { titre: x.titre }))) return
    const tout = async () => { for (const id of x.ids) await api('/api/v1/sharo/telecharger', { methode: 'POST', corps: { ami: p.id, id } }); return true }
    if (await gesteSharo(tout(), b, T('sharo.demande'))) { b.textContent = T('profil.demande'); b.disabled = true }
  })
  return b
}

function dessinerProfil(c, p) {
  const f = p.fiche || {}
  const m = capacites.modules
  const images = p.images || {}
  const nAmis = ((SH.e && SH.e.amis) || []).length
  const jour = (s) => new Date(s * 1000).toLocaleDateString(lang(), { day: 'numeric', month: 'long', year: 'numeric' })
  const etatTexte = p.moi
    ? T(nAmis > 1 ? 'profil.visiblePar' : nAmis === 1 ? 'profil.visibleParUn' : 'profil.visibleParAucun', { n: nAmis })
    : [p.enLigne ? T('profil.enLigne') : p.vuLe ? T('profil.vuLe', { date: jour(p.vuLe) }) : T('profil.horsLigne'), p.ajouteLe ? T('profil.amiDepuis', { date: jour(p.ajouteLe) }) : null, p.confiance ? T('profil.confiance') : null].filter(Boolean).join(' · ')
  const boutons = p.moi
    ? (sharoEcrit() ? el('button', { class: 'profil-m__pilule', onclick: () => modifierProfil(p) }, icone('crayon'), T('profil.modifier')) : null)
    : el('button', { class: 'tete__bouton', 'aria-label': T('profil.plus'), title: T('profil.plus'), onclick: () => feuilleAmi(p) }, icone('plus'))
  const geste = (ic, nom, faire, plein) => el('button', { class: 'profil-m__geste' + (plein ? ' profil-m__geste--plein' : ''), onclick: faire }, icone(ic), nom)
  const parts = teteProfil(p, boutons, etatTexte)
  if (!p.moi) {
    parts.push(el('div', { class: 'profil-m__gestes' },
      geste('bulle', T('profil.message'), () => ouvrirConversation(p), true),
      geste('vitrine', T('profil.bibliotheque'), () => ouvrirPage((q) => rendreCatalogueAmi(q, p))),
      m.partages ? geste('partager', T('sharo.partager'), () => ouvrirPage((q) => rendreChoisirOeuvre(q, { titre: T('sharo.partager'), rayons: ['album'], choisir: (x) => ouvrirPage((r) => rendrePartagerSharo(r, { genre: 'album', artiste: x.artiste, album: x.titre }, 'ami:' + p.id)) }))) : null))
    if (p.enCours) parts.push(el('div', { class: 'carte profil-m__joue' }, icone(p.enCours.genre === 'video' ? 'film' : 'musique'), el('span', {}, el('b', { texte: p.enCours.titre }), el('small', { class: 'discret', texte: p.enCours.artiste || T('profil.genre.' + p.enCours.genre) })), el('span', { class: 'barres-son', 'aria-hidden': 'true' }, el('i'), el('i'), el('i'))))
  }
  if (p.coups.length) parts.push(sectionProfil(T('profil.coups'), el('div', { class: 'etagere' }, p.coups.map((x) => oeuvreProfil(x, images[x.img], boutonDemander(p, x))))))
  if (f.bio || (f.gouts || []).length) parts.push(sectionProfil(T('profil.aPropos'), f.bio ? el('p', { class: 'profil-m__bio', texte: f.bio }) : null, (f.gouts || []).length ? chipsProfil(f.gouts) : null))
  const k = p.communs
  if (k && (k.nArtistes || k.nVideos || k.hubs.length)) {
    const n = (v, un, plusieurs) => (v ? el('div', {}, el('b', { texte: String(v) }), el('span', { texte: T(v > 1 ? plusieurs : un) })) : null)
    parts.push(sectionProfil(T('profil.communs'), el('div', { class: 'profil-m__nombres' }, n(k.nArtistes, 'profil.artiste', 'profil.artistes'), n(k.nVideos, 'profil.video', 'profil.videos'), n(k.hubs.length, 'profil.hub', 'profil.hubs')),
      chipsProfil([...k.artistes, ...new Set(k.hubs.map((h) => h.nom))].slice(0, 12))))
  }
  if (p.ajouts.length) {
    parts.push(sectionProfil(T('profil.ajouts'),
      p.moi ? el('p', { class: 'discret', texte: T('profil.ajoutsMoi') }) : el('p', { class: 'discret', texte: T('profil.surPc') }),
      el('div', { class: 'groupe-reglages' }, p.ajouts.map((x) => el('div', { class: 'reglage' }, el('span', { class: 'profil-m__vig' }, images[x.img] ? el('img', { src: images[x.img], alt: '' }) : icone(GENRES_PROFIL[x.genre] || 'ressource')), el('span', { class: 'reglage__texte' }, el('b', { texte: x.titre }), el('small', { texte: [x.artiste, x.annee].filter(Boolean).join(' · ') })), boutonDemander(p, x)))),
      p.moi ? null : el('button', { class: 'bouton bouton--doux bouton--ligne', texte: T('profil.touteBiblio'), onclick: () => ouvrirPage((q) => rendreCatalogueAmi(q, p)) })))
  }
  if (p.entre) {
    const poids = (n, o) => (n ? T(n > 1 ? 'profil.fichiers' : 'profil.fichier', { n }) + ' · ' + octets(o) : T('profil.aucunFichier'))
    parts.push(sectionProfil(T('profil.entre'), el('div', { class: 'groupe-reglages' }, ligneProfil(T('profil.recus'), poids(p.entre.recus, p.entre.recusOctets)), ligneProfil(T('profil.envoyes'), poids(p.entre.envoyes, p.entre.envoyesOctets)), p.codeSecurite ? ligneProfil(T('profil.code'), p.codeSecurite) : null)))
  }
  if (p.moi && sharoEcrit()) parts.push(sectionProfil(T('profil.voient'), interrupteursProfil(f, (cle, v) => { f[cle] = v; return gesteSharo(envoyerProfil({ fiche: f }), null, T('profil.enregistre')) })))
  if ((f.liens || []).length) parts.push(sectionProfil(T('profil.liens'), el('div', { class: 'groupe-reglages' }, f.liens.map((l) => el('a', { class: 'reglage', href: l.url, target: '_blank', rel: 'noopener noreferrer' }, icone('lien'), el('span', { class: 'reglage__texte' }, el('b', { texte: l.titre || l.url }), el('small', { texte: l.url.replace(/^https:\/\//, '') })))))))
  if (!p.coups.length && !f.bio && !f.phrase && !(f.gouts || []).length && !(f.liens || []).length) parts.push(el('p', { class: 'discret centre', texte: p.moi ? T('profil.videMoi') : T('profil.videAmi', { pseudo: p.pseudo }) }))
  remplir(c, el('div', { class: 'profil-m', style: f.couleur ? '--profil:' + f.couleur : '' }, parts))
}
const interrupteursProfil = (f, changer) => el('div', { class: 'groupe-reglages' }, ['enCours', 'ajouts', 'communs'].map((cle) => el('div', { class: 'reglage' }, el('span', { class: 'reglage__texte' }, el('b', { texte: T('profil.voit.' + cle) }), el('small', { texte: T('profil.voit.' + cle + 'Aide') })), interrupteur(f[cle], (v) => changer(cle, v), T('profil.voit.' + cle)))))
const envoyerProfil = (corps) => api('/api/v1/sharo/profil', { methode: 'POST', corps })

// ── Modifier mon profil : rien ne part avant « Enregistrer » (la photo et la bannière, elles, aussitôt) ──
function modifierProfil(p) {
  const f = p.fiche || {}
  // Gardé tant que la page vit : choisir un coup de cœur ouvre une autre page, et l'on y revient.
  const b = { p: { ...p }, pseudo: p.pseudo || '', images: { ...(p.images || {}) }, fiche: { phrase: '', bio: '', couleur: '', enCours: false, ajouts: true, communs: true, ...f, gouts: [...(f.gouts || [])], coups: (f.coups || []).map((x) => ({ ...x })), liens: (f.liens || []).map((x) => ({ ...x })) } }
  ouvrirPage((c) => rendreModifierProfil(c, b))
}
function rendreModifierProfil(c, b) {
  SH.page = null
  const f = b.fiche
  const racine = el('div', { class: 'profil-m', style: f.couleur ? '--profil:' + f.couleur : '' })
  const enregistrer = el('button', { class: 'bouton bouton--plein bouton--petit', texte: T('profil.enregistrer') })
  enregistrer.addEventListener('click', async () => {
    if (!b.pseudo.trim()) return etat(T('profil.pseudo'), false)
    const fiche = { ...f, liens: f.liens.filter((l) => l.url.trim()) }
    if (await gesteSharo(envoyerProfil({ pseudo: b.pseudo.trim(), fiche }), enregistrer, T('profil.enregistre'))) history.back()
  })
  const barre = el('div', { class: 'profil-m__barre' }, el('button', { class: 'lien-doux', texte: T('profil.annuler'), onclick: () => history.back() }), el('b', { texte: T('profil.modifierTitre') }), enregistrer)
  // La tête : toucher la bannière ou la photo les change.
  const ban = el('div', { class: 'profil-m__ban profil-m__ban--court' })
  const av = el('div', { class: 'profil-m__qui' })
  const dessinerTete = () => {
    const bouton = (genre, ic) => el('button', { class: 'profil-m__pilule' + (genre === 'photo' ? ' profil-m__pilule--nue' : ''), onclick: () => changerImageProfil(b, genre, dessinerTete) }, icone(ic), T('profil.' + (genre === 'photo' ? 'photo' : 'banniere')))
    remplir(ban, el('div', { class: 'profil-m__haut profil-m__haut--droite' }, bouton('bandeau', 'crayon')))
    if (b.p.bandeau) imageProfil('', 'bandeau', b.p.bandeau).then((d) => { if (d) ban.prepend(el('img', { src: d, alt: '' })) })
    remplir(av, avatarProfil({ ...b.p, pseudo: b.pseudo, couleur: f.couleur }, 'avatar--profil'), bouton('photo', 'crayon'))
  }
  dessinerTete()
  // La couleur.
  const teintes = el('div', { class: 'profil-m__teintes', role: 'group', 'aria-label': T('profil.couleur') })
  const dessinerTeintes = () => remplir(teintes, [['', 'theme'], ...COULEURS_PROFIL].map(([hex, nom]) => el('button', { class: 'teinte-m', style: 'background:' + (hex || 'var(--accent)'), 'aria-label': hex ? T('profil.teinte.' + nom) : T('profil.couleurTheme'), 'aria-pressed': String(f.couleur === hex), onclick: () => { f.couleur = hex; racine.style.cssText = hex ? '--profil:' + hex : ''; dessinerTeintes(); dessinerTete() } })))
  dessinerTeintes()
  // Les champs, avec leur compte.
  const champ = (nom, max, valeur, changer, long, exemple) => {
    const compte = el('i', { texte: valeur.length + ' / ' + max })
    const x = el(long ? 'textarea' : 'input', { class: 'champ', maxlength: String(max), placeholder: exemple || '', rows: long ? '4' : null })
    x.value = valeur
    x.addEventListener('input', () => { changer(x.value); compte.textContent = x.value.length + ' / ' + max })
    return el('label', { class: 'profil-m__champ' }, el('span', {}, nom, compte), x)
  }
  // Les goûts.
  const gouts = el('div', { class: 'puces' })
  const dessinerGouts = () => remplir(gouts, f.gouts.map((g) => el('button', { class: 'puce', 'aria-label': T('profil.retirerNom', { nom: g }), onclick: () => { f.gouts = f.gouts.filter((x) => x !== g); dessinerGouts() } }, g, icone('fermer'))),
    f.gouts.length < 12 ? el('button', { class: 'puce', onclick: () => { const g = (prompt(T('profil.goutExemple'), '') || '').trim().slice(0, 30); if (g && !f.gouts.some((x) => x.toLowerCase() === g.toLowerCase())) { f.gouts.push(g); dessinerGouts() } } }, icone('ajouter'), T('profil.ajouter')) : null)
  dessinerGouts()
  // Les coups de cœur.
  const coups = el('div', { class: 'etagere' })
  const dessinerCoups = () => remplir(coups,
    f.coups.length < 6 ? el('button', { class: 'oeuvre oeuvre--vide', onclick: () => ouvrirPage((q) => rendreChoisirOeuvre(q, { titre: T('profil.choisirTitre'), rayons: ['album', 'video', 'audio'], pris: f.coups, choisir: async (x) => {
      const src = x.vignette ? await urlVignette(x.vignette) : null
      const image = src ? await imageLegere(src, [[220, 0.7], [180, 0.6], [140, 0.5]], 8000).catch(() => null) : null
      f.coups.push({ id: x.id || '', genre: x.genre, titre: x.titre, artiste: x.artiste || '', annee: x.annee || '', img: null, image: image || undefined })
      history.back()
    } })) }, el('span', { class: 'oeuvre__image' }, icone('ajouter')), el('b', { texte: T('profil.choisir') }), el('small', { texte: T('profil.placesLibres', { n: 6 - f.coups.length }) })) : null,
    f.coups.map((x, k) => oeuvreProfil(x, x.image || b.images[x.img], el('button', { class: 'bouton bouton--doux bouton--petit', 'aria-label': T('profil.retirerNom', { nom: x.titre }), texte: T('profil.retirer'), onclick: () => { f.coups.splice(k, 1); dessinerCoups() } }))))
  dessinerCoups()
  // Les liens.
  const liens = el('div', { class: 'formulaire' })
  const dessinerLiens = () => remplir(liens, f.liens.map((l, k) => {
    const saisie = (cle, nom, type, exemple) => { const x = el('input', { class: 'champ', type, maxlength: cle === 'titre' ? '60' : '500', placeholder: exemple, 'aria-label': nom }); x.value = l[cle]; x.addEventListener('input', () => { l[cle] = x.value.trim() }); return x }
    return el('div', { class: 'profil-m__lien' }, saisie('titre', T('profil.lienNom'), 'text', T('profil.lienNom')), saisie('url', T('profil.lienAdresse'), 'url', 'https://'), el('button', { class: 'tete__bouton', 'aria-label': T('profil.retirer'), onclick: () => { f.liens.splice(k, 1); dessinerLiens() } }, icone('fermer')))
  }), f.liens.length < 5 ? el('button', { class: 'bouton bouton--doux', onclick: () => { f.liens.push({ titre: '', url: '' }); dessinerLiens() } }, icone('ajouter'), T('profil.lienAjouter')) : null)
  dessinerLiens()
  remplir(racine, barre, ban, av,
    sectionProfil(T('profil.couleur'), teintes),
    el('div', { class: 'formulaire' },
      champ(T('profil.pseudo'), 40, b.pseudo, (v) => { b.pseudo = v }),
      champ(T('profil.phrase'), 80, f.phrase, (v) => { f.phrase = v }, false, T('profil.phraseExemple')),
      champ(T('profil.aPropos'), 600, f.bio, (v) => { f.bio = v }, true, T('profil.bioExemple'))),
    sectionProfil(T('profil.gouts'), gouts),
    sectionProfil(T('profil.coups'), coups),
    sectionProfil(T('profil.liens'), liens),
    sectionProfil(T('profil.voient'), interrupteursProfil(f, (cle, v) => { f[cle] = v })))
  remplir(c, racine)
}

/** Une image réduite jusqu'à tenir dans `max` caractères (`data:`) : les essais du plus grand au plus petit côté. */
async function imageLegere(src, essais, max, rapport) {
  const img = await new Promise((ok, ko) => { const i = new Image(); i.onload = () => ok(i); i.onerror = ko; i.src = src })
  let l = img.width, h = img.height
  // `rapport` (largeur / hauteur) : le milieu de l'image, coupé à ce format.
  if (rapport) { if (l / h > rapport) l = h * rapport; else h = l / rapport }
  for (const [cote, q] of essais) {
    const k = Math.min(1, cote / Math.max(l, h))
    const cv = document.createElement('canvas')
    cv.width = Math.max(1, Math.round(l * k))
    cv.height = Math.max(1, Math.round(h * k))
    cv.getContext('2d').drawImage(img, (img.width - l) / 2, (img.height - h) / 2, l, h, 0, 0, cv.width, cv.height)
    const d = cv.toDataURL('image/jpeg', q)
    if (d.length <= max) return d
  }
  return null
}
/** Choisir ou retirer la photo ou la bannière : le PC l'enregistre aussitôt. */
function changerImageProfil(b, genre, fait) {
  const poser = async (d) => {
    if (!(await gesteSharo(envoyerProfil({ [genre]: d }), null, T('profil.imageEnvoyee')))) return
    // Une empreinte à soi, en attendant celle du PC : l'image affichée est celle qu'on vient d'envoyer.
    const cle = d ? 'neuve' + Date.now() : null
    if (d) imagesProfil.set(['', genre, cle].join('|'), Promise.resolve(d))
    b.p[genre] = cle
    fait()
  }
  const prendre = () => {
    const choix = el('input', { type: 'file', accept: 'image/*', hidden: true })
    choix.addEventListener('change', async () => {
      const fichier = choix.files && choix.files[0]
      choix.remove()
      if (!fichier) return
      const url = URL.createObjectURL(fichier)
      // Le PC reçoit 64 Ko au plus par envoi : une bannière de 1000 points, une photo de 256.
      const d = await imageLegere(url, genre === 'photo' ? [[256, 0.85], [192, 0.75], [128, 0.7]] : [[1200, 0.75], [1000, 0.65], [800, 0.55], [640, 0.5]], 58000, genre === 'photo' ? 1 : 4).catch(() => null)
      URL.revokeObjectURL(url)
      if (!d) return etat(T('profil.imageRefusee'), false)
      poser(d)
    })
    document.body.append(choix)
    choix.click()
  }
  if (!b.p[genre]) return prendre()
  feuilleSharo((f) => remplir(f, ligneMenu('une', T('profil.choisirImage'), () => { fermerFeuille(); prendre() }), ligneMenu('corbeille', T('profil.retirerImage'), () => { fermerFeuille(); poser(null) }, null, true)))
}

/** Prendre une œuvre dans ma bibliothèque : `o.rayons` (album, video, audio), `o.pris` (déjà choisies), `o.choisir`. */
async function rendreChoisirOeuvre(c, o) {
  SH.page = null
  let rayon = o.rayons[0]
  let albums = null
  let tour = 0
  const champ = el('input', { class: 'champ champ--recherche', type: 'search', placeholder: T('profil.chercher'), 'aria-label': T('profil.chercher') })
  const segs = el('div', { class: 'segments segments--defile', role: 'tablist', hidden: o.rayons.length < 2 })
  const grille = el('div', { class: 'grille-oeuvres' })
  remplir(c, el('h1', { class: 'titre-page', texte: o.titre }), champ, segs, grille)
  const plat = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  const charger = async () => {
    const moi = ++tour
    remplir(segs, o.rayons.map((r) => el('button', { role: 'tab', 'aria-selected': String(r === rayon), onclick: () => { rayon = r; charger().catch((x) => etat(x.message, false)) }, texte: T('profil.rayon.' + r) })))
    const q = champ.value.trim()
    let l
    if (rayon === 'album') {
      albums = albums || (await api('/api/v1/albums'))
      l = albums.filter((a) => !q || plat(a.album + ' ' + a.artiste).includes(plat(q))).slice(0, 60).map((a) => ({ genre: 'album', titre: a.album, artiste: a.artiste, annee: a.annee, vignette: a.vignette, id: a.vignette || '' }))
    } else {
      const r = await api('/api/v1/bibliotheque?' + new URLSearchParams({ genre: rayon, taille: '60', ...(q ? { q } : {}) }))
      l = r.elements.map((x) => ({ genre: rayon, titre: x.titre, artiste: rayon === 'video' ? '' : x.artiste || '', annee: x.annee, vignette: x.vignette ? x.id : null, id: x.id }))
    }
    if (moi !== tour) return
    remplir(grille, l.length ? l.map((x) => {
      const pris = (o.pris || []).some((y) => y.genre === x.genre && y.titre === x.titre && (y.artiste || '') === (x.artiste || ''))
      const b = el('button', { class: 'oeuvre-bouton', disabled: pris }, oeuvreProfil(x, x.vignette ? vignette(x.vignette, '') : null, pris ? el('small', { class: 'oeuvre__aussi' }, icone('coche'), T('profil.dejaChoisi')) : null))
      b.addEventListener('click', () => o.choisir(x))
      return b
    }) : el('p', { class: 'discret', texte: T('profil.rienTrouve') }))
  }
  let minuterie
  champ.addEventListener('input', () => { clearTimeout(minuterie); minuterie = setTimeout(() => charger().catch((x) => etat(x.message, false)), 300) })
  await charger()
}

// ── Sharo (§ 19.11) ───────────────────────────────────────────────────
// Le téléphone voit, demande et règle ; le PC fait. Un fichier d'ami va sur le PC, jamais ici ;
// rien n'est dit « fait » avant la réponse du PC.
// ── Sharo sur le téléphone, v2 (maquette validée le 2 déc.) ──────────────
// Le téléphone ne devient pas un membre de plus : c'est Sharo du PC qui parle. Il lit et écrit par le PC
// (`/api/v1/sharo/appel`), et chaque fonction n'a qu'une place : Amis (les conversations), Hubs (sept rubriques),
// Activité (le fil et mes prochains événements), Reçus (partages et transferts du PC).
const SH = { e: null, hubs: null, page: null, vue: null, compte: {}, salon: {}, luGeneral: {}, agenda: { mode: 'mois', mois: null, jour: null } }
const sharoAppel = (methode, args) => api('/api/v1/sharo/appel', { methode: 'POST', corps: { methode, args: args || {} } })
const sharoEcrit = () => !!(capacites && capacites.modules.sharoEcrire)
const lang = () => document.documentElement.lang || undefined
const heureCourte = (le) => new Date(le * 1000).toLocaleTimeString(lang(), { hour: '2-digit', minute: '2-digit' })
const dateLongue = (le) => new Date(le * 1000).toLocaleDateString(lang(), { weekday: 'long', day: 'numeric', month: 'long' })
/** « 21:40 », « lun. », « 12 nov. » : quand, selon l'ancienneté. */
function quandCourt(le) {
  if (!le) return ''
  const d = new Date(le * 1000)
  const n = new Date()
  if (d.toDateString() === n.toDateString()) return heureCourte(le)
  if (n - d < 6 * 86400000) return d.toLocaleDateString(lang(), { weekday: 'short' })
  return jourCourt(le)
}
const TEINTES = ['#f59e0b,#b45309', '#22c55e,#15803d', '#6366f1,#312e81', '#ec4899,#9d174d', '#06b6d4,#0e7490', '#e11d63,#7c3aed', '#0ea5e9,#1e3a5f', '#64748b,#1e293b']
const teinte = (id) => { let n = 0; for (const c of String(id || '')) n = (n * 31 + c.charCodeAt(0)) >>> 0; return 'linear-gradient(135deg,' + TEINTES[n % TEINTES.length] + ')' }
const avatar = (nom, id, classe) => el('span', { class: 'avatar' + (classe ? ' ' + classe : ''), style: 'background:' + teinte(id || nom), 'aria-hidden': 'true' }, (nom || '?').trim().charAt(0).toUpperCase())
const nombre = (n) => (n > 99 ? '99+' : String(n))
/** Des pastilles à icône : la choisie porte son mot (sauf en grille), les autres leur nombre de nouveautés. */
function pucesIcones(liste, actif, choisir, prefixe, grille) {
  return el('div', { class: 'puces puces--filtre' + (grille ? ' puces--grille' : ''), role: 'tablist' }, liste.map(([r, ic, n]) => {
    const choisie = r === actif
    return el('button', { class: 'puce' + (choisie && !grille ? '' : ' puce--ronde'), role: 'tab', 'aria-selected': String(choisie), 'aria-label': T(prefixe + r) + (n ? ' · ' + n : ''), title: T(prefixe + r), onclick: () => choisir(r) },
      icone(ic), choisie && !grille ? el('span', { texte: T(prefixe + r) }) : null, n && !choisie ? el('i', { class: 'puce__nombre', texte: nombre(n) }) : null)
  }))
}
/** Faire un geste Sharo : le dire fait seulement quand le PC l'a fait. */
async function gesteSharo(promesse, bouton, fait) {
  if (bouton) bouton.disabled = true
  try {
    const r = await promesse
    if (fait !== false) etat(fait || T('sharo.fait'), true)
    return r
  } catch (x) {
    etat(x.message, false)
    return null
  } finally {
    if (bouton) bouton.disabled = false
  }
}
/** Une feuille de menu (par-dessus la page) : `rendu(contenu)` la remplit. */
const feuilleSharo = (rendu) => ouvrirFeuille('sharo', rendu)
const ligneMenu = (ic, texte, faire, detail, rouge) => el('button', { class: 'menu-ligne' + (rouge ? ' menu-ligne--rouge' : ''), onclick: faire }, icone(ic), el('span', { texte }), detail ? el('small', { texte: detail }) : null)
/** Un interrupteur iOS. */
const interrupteur = (actif, changer, nom) => {
  const b = el('button', { class: 'interrupteur', role: 'switch', 'aria-checked': String(!!actif), 'aria-label': nom })
  b.addEventListener('click', () => { const v = b.getAttribute('aria-checked') !== 'true'; b.setAttribute('aria-checked', String(v)); changer(v) })
  return b
}

// ── Les nouveautés : le chiffre de l'onglet, et un mot quand un message arrive ──
let sharoCompteLe = 0
async function majCompteSharo() {
  const m = capacites && capacites.modules
  if (!m || !m.sharo) return
  if (Date.now() - sharoCompteLe < 4000) return
  sharoCompteLe = Date.now()
  try {
    const c = await api('/api/v1/sharo/compte')
    if (!c.actif) return
    SH.compte = { amis: c.amis || 0, hubs: c.hubs || 0, discussions: (c.amis || 0) + (c.hubs || 0), activite: c.activite || 0 }
    const total = SH.compte.amis + SH.compte.hubs
    const b = [...$('#nav').children].find((x) => x.dataset.vue === 'sharo')
    if (b) {
      let i = b.querySelector('.nav__nombre')
      if (!total && i) i.remove()
      else if (total) { if (!i) b.append(i = el('i', { class: 'nav__nombre' })); i.textContent = nombre(total) }
    }
    // Le même chiffre sur l'icône de l'application, là où le téléphone le permet.
    if (navigator.setAppBadge) (total ? navigator.setAppBadge(total) : navigator.clearAppBadge()).catch(() => null)
  } catch (x) { /* le PC répondra au prochain signal */ }
}
/** Le PC dit que Sharo a changé : on relit ce qui est à l'écran (au plus une fois toutes les 1,5 s). */
let sharoMinuterie = null
let sharoRelu = 0
function surSharo() {
  clearTimeout(sharoMinuterie)
  sharoMinuterie = setTimeout(() => {
    sharoRelu = Date.now()
    majCompteSharo()
    verifierAlertes()
    if (SH.page && pile.at(-1) === SH.page.de) SH.page.f().catch(() => null)
    else if (!pile.length && vueCourante === 'sharo' && SH.vue) SH.vue().catch(() => null)
  }, Math.max(0, 1500 - (Date.now() - sharoRelu)))
}

// ── La vue Sharo : les discussions (amis et hubs ensemble), Activité, Reçus ──
let sharoOnglet = 'discussions'
let discFiltre = 'tout'
const ICONES_SHARO = { discussions: 'bulle', activite: 'activite', recus: 'recu' }
async function vueSharo() {
  const vue = $('#vue')
  const m = capacites.modules
  const onglets = [(m.sharoLire || m.hubs) && 'discussions', (m.sharoLire || m.hubs) && 'activite', (m.sharoLire || m.partages) && 'recus'].filter(Boolean)
  // « Amis » ou « Hubs » demandés d'ailleurs (la molette) : les discussions, filtrées.
  if (['amis', 'hubs'].includes(sharoOnglet)) { discFiltre = sharoOnglet; sharoOnglet = 'discussions' }
  if (!onglets.includes(sharoOnglet)) sharoOnglet = onglets[0]
  const tete = el('div', {})
  const corps = el('div', {}, squelette(5))
  remplir(vue, tete, corps)
  const dessinerPuces = () => remplir(tete, pucesIcones(onglets.map((o) => [o, ICONES_SHARO[o], SH.compte[o] || 0]), sharoOnglet, (o) => { sharoOnglet = o; vueSharo() }, 'sharo.onglet.'))
  dessinerPuces()
  const boutons = []
  if (sharoEcrit()) boutons.push(boutonTete('ajouter', T('sharo.plus.titre'), feuillePlusSharo))
  const moiBouton = m.sharoLire ? el('button', { class: 'tete__bouton tete__bouton--nu', 'aria-label': T('profil.titre'), title: T('profil.titre'), onclick: () => ouvrirProfil('') }, icone('personne')) : null
  if (moiBouton) boutons.push(moiBouton)
  if (sharoOnglet === 'activite' && m.sharoLire) boutons.push(boutonTete('coche', T('sharo.fil.toutVu'), () => gesteSharo(sharoAppel('filVu'), null, false).then(() => vueSharo())))
  actionsVue(...boutons)
  SH.page = null
  const onglet = sharoOnglet
  const charger = async () => {
    sharoCompteLe = 0
    const [e, h] = await Promise.all([api('/api/v1/sharo'), m.hubs && ['discussions', 'activite'].includes(onglet) ? api('/api/v1/sharo/hubs') : null])
    if (vueCourante !== 'sharo' || sharoOnglet !== onglet) return
    SH.e = e
    if (h) SH.hubs = h
    const moi = e.discussions && e.discussions.moi
    if (moiBouton && moi) moiBouton.replaceChildren(avatarProfil({ ...moi, moi: true }, 'avatar--bouton'))
    if (!e.actif) return remplir(corps, el('p', { class: 'note', texte: T('sharo.inactif') }))
    const sig = JSON.stringify([e.amis, e.discussions, h, e.dossier])
    if (corps.dataset.sig === sig && onglet !== 'activite') return
    corps.dataset.sig = sig
    if (onglet === 'discussions') rendreDiscussionsSharo(corps, e, h)
    else if (onglet === 'activite') await rendreActiviteSharo(corps, h)
    else rendreRecusSharo(corps, e)
    majCompteSharo().then(dessinerPuces)
  }
  SH.vue = onglet === 'recus' ? null : charger
  try {
    await charger()
  } catch (x) {
    corps.replaceChildren()
    erreurVue(x, corps)
  }
}

/** Une demande d'ami, une présentation, une invitation dans un hub : ✕ et ✓. */
function carteDemande(nom, id, titre, detail, repondre) {
  const c = el('div', { class: 'demande' }, avatar(nom, id), el('div', { class: 'demande__texte' }, el('b', { texte: titre }), detail ? el('small', { texte: detail }) : null))
  if (sharoEcrit()) {
    const non = el('button', { class: 'rond-choix', 'aria-label': T('sharo.refuser') }, icone('fermer'))
    const oui = el('button', { class: 'rond-choix rond-choix--oui', 'aria-label': T('sharo.accepter') }, icone('coche'))
    non.addEventListener('click', () => gesteSharo(repondre(false), non).then((r) => r && surSharo()))
    oui.addEventListener('click', () => gesteSharo(repondre(true), oui).then((r) => r && surSharo()))
    c.append(el('div', { class: 'oui-non' }, non, oui))
  }
  return c
}

/** Où en est mon message : une horloge (il attend), ✓ parti (des amis communs le portent), ✓✓ remis, ✓✓ en couleur : lu. */
function coches(etat, nom) {
  if (!['envoi', 'porte', 'remis', 'lu'].includes(etat)) return null
  return el('span', { class: 'coches coches--' + etat, role: 'img', 'aria-label': nom || T('sharo.msg.etat.' + etat) }, icone(etat === 'envoi' ? 'horloge' : etat === 'porte' ? 'coche' : 'coches'))
}
/** Combien de membres ont reçu mon message dans un hub. */
const remisHub = (m) => m.remis || (m.synchro && m.synchro.membres) || 0
/** Une discussion dans la liste : l'image, le nom, le dernier message, l'heure, ce qui n'est pas lu. */
function ligneDiscussion(x) {
  return el('li', {}, el('button', { class: 'ligne ligne-conv', onclick: x.ouvrir }, x.image,
    el('span', { class: 'ligne-conv__texte' }, el('b', { texte: x.nom }), el('small', { class: x.nonLus ? 'fort' : null }, x.coches || null, el('span', { texte: x.apercu }))),
    el('span', { class: 'ligne-conv__droite' }, el('small', { class: x.nonLus ? 'neuf' : null, texte: x.le ? quandCourt(x.le) : '' }), x.nonLus ? el('span', { class: 'pastille', texte: nombre(x.nonLus) }) : null)))
}
const vignetteHub = (h) => (h.banniere ? el('img', { class: 'hub-vignette', src: h.banniere, alt: '' }) : el('span', { class: 'hub-vignette', style: 'background:' + teinte(h.id) }, icone('hub')))

/** Les discussions : amis et hubs dans une seule liste, la plus récente d'abord. */
function rendreDiscussionsSharo(c, e, r) {
  const m = capacites.modules
  const d = e.discussions || {}
  const conv = new Map((d.conversations || []).map((x) => [x.ami, x]))
  const amis = (m.sharoLire ? e.amis : []).map((a) => {
    const x = conv.get(a.id)
    const dernier = x && x.dernier
    return { genre: 'amis', nom: a.pseudo, le: dernier ? dernier.le : 0, nonLus: (x && x.nonLus) || 0, ouvrir: () => ouvrirConversation(a),
      image: el('span', { class: 'avatar-presence' }, avatarProfil(a), el('i', { class: 'presence-point', 'data-en-ligne': String(!!a.enLigne) })),
      coches: dernier && dernier.deMoi ? coches(dernier.etat) : null,
      apercu: dernier ? dernier.texte || (dernier.piece ? '📎 ' + dernier.piece : '') : a.phrase || T(a.enLigne ? 'sharo.enLigne' : 'sharo.horsLigne') }
  })
  const hubs = (r && r.actif ? r.hubs : []).map((h) => ({ genre: 'hubs', nom: h.nom, le: h.dernier ? h.dernier.le : 0, nonLus: (h.nonLus || 0) + (h.nonLusSalons || 0), ouvrir: () => ouvrirDiscussion(h.id), image: vignetteHub(h),
    apercu: h.dernier && h.dernier.texte ? (h.dernier.pseudo || '?') + ' : ' + h.dernier.texte : [h.sousTitre || h.description, T('sharo.hub.membres', { n: h.membres })].filter(Boolean).join(' · ') }))
  const tout = [...amis, ...hubs].sort((a, b) => b.le - a.le || a.nom.localeCompare(b.nom))
  const cartes = [
    ...(d.demandes || []).map((p) => carteDemande(p.pseudo, p.id, T('sharo.demande.ami', { pseudo: p.pseudo }), T('sharo.demande.code', { code: p.codeSecurite || '—' }), (oui) => sharoAppel('confirmerAmi', { id: p.id, accepter: oui }))),
    ...(d.presentations || []).map((p) => carteDemande(p.pseudo, p.id, T('sharo.demande.presente', { pseudo: p.pseudo, par: p.parPseudo || '?' }), p.mot || null, (oui) => sharoAppel('repondrePresentation', { id: p.id, accepter: oui }))),
    ...((r && r.invitations) || []).map((i) => carteDemande(i.nom, i.id, T('sharo.hub.invitation', { nom: i.nom }), T('sharo.hub.invitationPar', { pseudo: i.parPseudo || '?' }), (oui) => sharoAppel('repondreInvitationGroupe', { groupe: i.id, accepter: oui }))),
  ]
  const envoyees = m.sharoLire ? (d.envoyees || []).map((p) => el('li', { class: 'ligne ligne-conv ligne-conv--attente' }, avatar(p.pseudo, p.id),
    el('span', { class: 'ligne-conv__texte' }, el('b', { texte: p.pseudo }), el('small', { texte: T('sharo.demande.envoyee') })))) : []
  const champ = tout.length > 6 ? el('input', { class: 'champ champ--recherche', type: 'search', placeholder: T('sharo.disc.chercher'), 'aria-label': T('sharo.disc.chercher') }) : null
  const filtres = el('div', {})
  const liste = el('ul', { class: 'liste' })
  const choix = { tout: () => true, nonLus: (x) => x.nonLus, amis: (x) => x.genre === 'amis', hubs: (x) => x.genre === 'hubs' }
  const dessiner = () => {
    filtres.replaceChildren(...(amis.length && hubs.length ? [el('div', { class: 'puces puces--filtre' }, Object.keys(choix).map((f) => el('button', { class: 'puce', 'aria-selected': String(f === discFiltre), onclick: () => { discFiltre = f; dessiner() } }, el('span', { texte: T('sharo.disc.' + f) }))))] : []))
    const q = sansAccents(champ ? champ.value.trim() : '')
    const vus = tout.filter((x) => (!filtres.children.length || choix[discFiltre](x)) && (!q || sansAccents(x.nom).includes(q)))
    const attente = !q && ['tout', 'amis'].includes(discFiltre) ? envoyees : []
    liste.replaceChildren(...(vus.length || attente.length ? [...vus.map(ligneDiscussion), ...attente] : [el('li', { class: 'discret', texte: T(tout.length ? 'sharo.rien' : 'sharo.aucunAmi') })]))
  }
  if (champ) champ.addEventListener('input', dessiner)
  dessiner()
  remplir(c, e.dossier || !m.sharoLire ? null : el('p', { class: 'note', texte: T('sharo.sansDossier') }), ...cartes, champ, filtres, liste)
}

// ── Une conversation avec un ami ──
const boutonRetour = () => el('button', { class: 'tete__bouton tete__bouton--nu chat-retour', 'aria-label': T('fiche.retour'), onclick: () => history.back() }, icone('gauche'))
const ouvrirConversation = (a) => ouvrirPage((p) => rendreConversation(p, a))
const CACHE_SHARO = 'entube-sharo-copie'
const garderCopie = (cle, v) => { const g = lireLocal(CACHE_SHARO, {}); g[cle] = { le: Date.now(), v }; const cles = Object.keys(g); if (cles.length > 30) delete g[cles.sort((a, b) => g[a].le - g[b].le)[0]]; ecrireLocal(CACHE_SHARO, g) }
const copieGardee = (cle) => (lireLocal(CACHE_SHARO, {})[cle] || null)

async function rendreConversation(c, a) {
  const moi = pile.at(-1)
  const ami = (SH.e && SH.e.amis.find((x) => x.id === a.id)) || a
  // Toucher la photo ou le nom ouvre le profil.
  const tete = el('div', { class: 'chat-haut' }, el('div', { class: 'chat-tete' }, boutonRetour(), el('button', { class: 'chat-tete__qui', onclick: () => ouvrirProfil(ami.id), title: T('sharo.fiche') }, el('span', { class: 'avatar-presence' }, avatarProfil(ami), el('i', { class: 'presence-point', 'data-en-ligne': String(!!ami.enLigne) })),
    el('div', { class: 'chat-tete__nom' }, el('h1', { texte: ami.pseudo }), el('small', { class: ami.enLigne ? 'en-ligne' : null, texte: ami.enCours ? T(ami.enCours.genre === 'video' ? 'profil.regarde' : 'profil.ecoute', { titre: ami.enCours.titre }) : T(ami.enLigne ? 'sharo.enLigne' : 'sharo.horsLigne') }))),
    el('button', { class: 'tete__bouton tete__bouton--nu', 'aria-label': T('sharo.vitrine'), title: T('sharo.vitrine'), onclick: () => ouvrirPage((p) => rendreCatalogueAmi(p, ami)) }, icone('vitrine')),
    el('button', { class: 'tete__bouton tete__bouton--nu', 'aria-label': T('sharo.hub.plus'), title: T('sharo.hub.plus'), onclick: () => feuilleAmi(ami) }, icone('plus'))))
  const fil = el('div', { class: 'chat-fil', role: 'log', 'aria-live': 'polite' })
  const note = el('p', { class: 'note', hidden: true })
  const bas = sharoEcrit()
    ? composeur(T('sharo.msg.ecrire'), async (texte, piece) => {
      await sharoAppel('envoyerMessage', { ami: ami.id, texte, piece })
      fil.dataset.vu = ''
      await charger()
    }, 'lien')
    : el('p', { class: 'discret chat-lecture', texte: T('sharo.msg.sansDroit') })
  remplir(c, tete, note, fil, bas)
  let lus = false
  async function charger() {
    let messages
    try {
      messages = (await sharoAppel('messages', { ami: ami.id })).messages || []
      garderCopie('ami:' + ami.id, messages.slice(-60))
      note.hidden = true
    } catch (x) {
      const g = copieGardee('ami:' + ami.id)
      if (!g) throw x
      messages = g.v
      note.hidden = false
      note.textContent = T('sharo.copie', { quand: quandCourt(g.le / 1000) })
    }
    dessinerMessages(fil, messages, { ami })
    if (!lus && messages.some((m) => !m.deMoi && !m.lu)) { lus = true; sharoAppel('lireConversation', { ami: ami.id }).catch(() => null) }
  }
  SH.page = { de: moi, f: charger, ami: ami.id }
  await charger()
}

/**
 * Les bulles d'une conversation ou d'un salon, jour par jour ; le fil descend en bas. `o.cartes` : les événements et
 * les sondages du hub (`{ le, sig, faire }`), à leur place dans le fil.
 */
function dessinerMessages(fil, messages, o) {
  const cartes = o.cartes || []
  const sig = JSON.stringify([messages.map((m) => [m.id, m.etat, m.lu, m.texte, m.modifications, m.epingle, m.supprimePar, m.deMoi && remisHub(m), (m.reactions || []).map((r) => r.emoji + (r.membres || []).length)]), cartes.map((x) => x.sig)])
  if (fil.dataset.sig === sig) return
  fil.dataset.sig = sig
  const f = $('#fiche')
  const bas = !fil.dataset.vu || f.scrollHeight - f.scrollTop - f.clientHeight < 120
  const enfants = []
  let jour = ''
  const ceJour = (le) => {
    const j = new Date(le * 1000).toDateString()
    if (j !== jour) { jour = j; enfants.push(el('div', { class: 'chat-jour' }, el('span', { texte: dateLongue(le) }))) }
  }
  // Les cartes plus anciennes que le premier message montré ne remontent pas d'un coup en haut du fil.
  const reste = cartes.filter((x) => messages.length < 120 || x.le >= messages[0].le).sort((a, b) => a.le - b.le)
  const poser = (avant) => { while (reste.length && reste[0].le < avant) { const x = reste.shift(); ceJour(x.le); enfants.push(x.faire()) } }
  messages.forEach((m, k) => {
    const avant = messages[k - 1]
    const suite = avant && !(reste.length && reste[0].le < m.le) && avant.auteur === m.auteur && avant.deMoi === m.deMoi && m.le - avant.le < 300 && new Date(m.le * 1000).toDateString() === jour
    poser(m.le)
    ceJour(m.le)
    enfants.push(bulle(m, o, suite))
  })
  poser(Infinity)
  // Un message qui ne passera pas (EnTube trop ancien, refusé) le dit en toutes lettres ; sinon, les coches suffisent.
  const dernier = [...messages].reverse().find((m) => m.deMoi)
  if (dernier && o.ami && ['version', 'ferme', 'echec'].includes(dernier.etat)) enfants.push(el('div', { class: 'chat-etat', texte: T('sharo.msg.etat.' + dernier.etat) }))
  if (!enfants.length) enfants.push(el('p', { class: 'chat-vide', texte: o.cherche ? T('sharo.rien') : T('sharo.msg.vide') }))
  fil.replaceChildren(...enfants)
  // Le fil est en bas de la page : on y descend, sauf si l'on remontait lire (un rond « ⌄ » y ramène alors).
  if (!fil.dataset.suivi) { fil.dataset.suivi = '1'; suivreBas(fil) }
  requestAnimationFrame(() => { if (bas) f.scrollTop = f.scrollHeight; fil.dataset.vu = '1' })
}
/** Le rond « ⌄ », quand on a remonté le fil : d'un toucher, le dernier message. */
function suivreBas(fil) {
  const f = $('#fiche')
  const b = el('button', { class: 'chat-bas', hidden: true, 'aria-label': T('sharo.msg.dernier'), onclick: () => f.scrollTo({ top: f.scrollHeight, behavior: 'smooth' }) }, icone('bas2'))
  fil.after(b)
  const voir = () => {
    if (!b.isConnected) return f.removeEventListener('scroll', voir)
    b.hidden = f.scrollHeight - f.scrollTop - f.clientHeight < 400
  }
  f.addEventListener('scroll', voir, { passive: true })
}
/** Glisser une bulle vers la droite : y répondre. */
function glisserRepondre(b, faire) {
  let x0 = 0
  let y0 = 0
  let dx = 0
  let sens = null
  b.addEventListener('touchstart', (ev) => { x0 = ev.touches[0].clientX; y0 = ev.touches[0].clientY; dx = 0; sens = null }, { passive: true })
  b.addEventListener('touchmove', (ev) => {
    dx = ev.touches[0].clientX - x0
    const dy = Math.abs(ev.touches[0].clientY - y0)
    if (!sens && (dy > 10 || Math.abs(dx) > 10)) sens = dx > dy ? 'glisse' : 'defile'
    if (sens === 'glisse') b.style.transform = 'translateX(' + Math.max(0, Math.min(64, dx)) + 'px)'
  }, { passive: true })
  b.addEventListener('touchend', () => { b.style.transform = ''; if (sens === 'glisse' && dx > 52) { if (navigator.vibrate) navigator.vibrate(10); faire() } sens = null })
  b.addEventListener('touchcancel', () => { b.style.transform = ''; sens = null })
}

/** Une bulle : qui (dans un hub), la réponse citée, le texte (mentions en couleur), la pièce, les réactions. */
function bulle(m, o, suite) {
  const supprime = !!m.supprimePar
  const b = el('div', { 'data-message': m.id, class: 'bulle' + (m.deMoi ? ' bulle--moi' : '') + (suite ? ' bulle--suite' : '') + (m.mentionMoi ? ' bulle--mention' : '') })
  if (o.hub && !m.deMoi && !suite) b.append(el('b', { class: 'bulle__qui', style: 'color:' + teinte(m.auteur).split(',')[1], texte: m.pseudo || '?' }))
  if (m.reponse && o.messages) {
    const cite = o.messages.find((x) => x.id === m.reponse)
    if (cite) b.append(el('button', { class: 'bulle__cite', onclick: () => viserMessage(cite.id) }, el('b', { texte: cite.pseudo || '' }), el('span', { texte: (cite.texte || '').slice(0, 120) })))
  }
  if (supprime) b.append(el('i', { class: 'discret', texte: T('sharo.msg.supprime') }))
  else if (m.texte) b.append(el('span', { class: 'bulle__texte' }, ...avecMentions(m.texte, o.hub && o.hub.membres)))
  if (!supprime && m.piece) b.append(pieceVue(m, o))
  // L'heure et les coches, au bout du texte.
  b.append(el('span', { class: 'bulle__pied' }, m.epingle ? icone('epingle') : null, m.modifications ? el('i', { texte: T('sharo.msg.modifie') }) : null, el('span', { texte: heureCourte(m.le) }),
    m.deMoi ? (o.hub ? coches(remisHub(m) ? 'remis' : 'porte', T('sharo.msg.remisA', { n: remisHub(m) })) : coches(m.etat)) : null))
  if ((m.reactions || []).length) {
    b.append(el('span', { class: 'bulle__reactions' }, m.reactions.map((r) => {
      const mienne = (r.membres || []).includes(o.moi)
      return el('button', { class: 'reaction' + (mienne ? ' reaction--mienne' : ''), disabled: !o.hub || !sharoEcrit(), onclick: () => gesteSharo(sharoAppel('gesteMessageHub', { groupe: o.hub.id, salon: o.salon, message: m.id, action: 'reagir', emoji: r.emoji, actif: !mienne }), null, false).then(() => o.relire && o.relire()) }, r.emoji + ' ' + (r.membres || []).length)
    })))
  }
  if (!supprime) {
    appuiLong(b, () => feuilleMessage(m, o))
    if (o.hub && o.repondre && sharoEcrit() && m.signe !== false && (o.vue || {}).peutEcrire) glisserRepondre(b, () => o.repondre(m))
  }
  return b
}
/** Aller au message cité, le temps de le voir. */
function viserMessage(id) {
  const x = [...document.querySelectorAll('#fiche .bulle')].find((b) => b.dataset.message === id)
  if (!x) return
  x.scrollIntoView({ block: 'center', behavior: 'smooth' })
  x.classList.add('bulle--vise')
  setTimeout(() => x.classList.remove('bulle--vise'), 1400)
}
const echapper = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** Les @pseudo du texte en couleur : d'abord les pseudos connus du hub (les plus longs d'abord), sinon un mot. */
function avecMentions(texte, membres) {
  const noms = (membres || []).map((m) => m.pseudo).filter(Boolean).sort((a, b) => b.length - a.length).map(echapper)
  const motif = new RegExp('(@(?:' + [...noms, '[\\p{L}\\p{N}_.-]+'].join('|') + '))', 'u')
  return texte.split(motif).map((x) => (x.startsWith('@') ? el('b', { class: 'mention', texte: x }) : x))
}
/** Les membres cités (@pseudo) dans un texte. */
const mentionsDe = (texte, membres) => (membres || []).filter((m) => m.pseudo && texte.includes('@' + m.pseudo)).map((m) => m.id)
/** Une pièce jointe : un lien, un fichier, un album. Le fichier d'un ami se demande « sur mon PC ». */
function pieceVue(m, o) {
  const p = m.piece
  if (p.genre === 'lien') {
    let hote = ''
    try { hote = new URL(p.url).host } catch (e) { hote = '' }
    return el('a', { class: 'piece', href: p.url, target: '_blank', rel: 'noopener noreferrer' }, el('span', { class: 'piece__icone' }, icone('lien')), el('span', {}, el('b', { texte: p.titre || hote || p.url }), el('small', { texte: hote })))
  }
  const titre = p.genre === 'album' ? p.titre : (p.element && p.element.titre) || '—'
  const detail = p.genre === 'album' ? T('sharo.msg.album', { n: (p.elements || []).length }) : [p.element && p.element.artiste, p.element && p.element.octets ? octets(p.element.octets) : null].filter(Boolean).join(' · ')
  const carte = el('div', { class: 'piece' }, el('span', { class: 'piece__icone' }, icone(p.genre === 'album' ? 'album' : 'musique')), el('span', {}, el('b', { texte: titre }), el('small', { texte: detail })))
  const element = p.genre === 'fichier' ? p.element : null
  if (o.ami && !m.deMoi && element && element.id && capacites.modules.sharoLire) {
    const b = el('button', { class: 'bouton bouton--doux piece__bouton', texte: T('sharo.surMonPc') })
    b.addEventListener('click', async () => {
      if (!confirm(T('destination.pc', { titre }))) return
      if (await gesteSharo(api('/api/v1/sharo/telecharger', { methode: 'POST', corps: { ami: o.ami.id, id: element.id } }), b, T('sharo.demande'))) b.textContent = T('sharo.demande')
    })
    carte.append(b)
  }
  return carte
}

/** Appui long sur un message : réagir, répondre, copier ; épingler, modifier, supprimer, signaler (hub). */
function feuilleMessage(m, o) {
  feuilleSharo((f) => {
    const h = o.hub
    const v = o.vue || {}
    const ecrit = sharoEcrit()
    const fermerPuis = (p) => { fermerFeuille(); return gesteSharo(p, null, false).then((r) => { if (r && o.relire) o.relire() }) }
    const geste = (action, plus) => fermerPuis(sharoAppel('gesteMessageHub', { groupe: h.id, salon: o.salon, message: m.id, action, ...(plus || {}) }))
    const lignes = []
    if (h && ecrit && m.signe !== false) {
      lignes.push(el('div', { class: 'reactions-rangee' }, (v.emojis || []).map((e) => el('button', { class: 'reaction-choix', 'aria-label': e, onclick: () => geste('reagir', { emoji: e, actif: true }) }, e))))
      if (v.peutEcrire && o.repondre) lignes.push(ligneMenu('repondre', T('sharo.msg.repondre'), () => { fermerFeuille(); o.repondre(m) }))
    }
    if (m.texte && navigator.clipboard) lignes.push(ligneMenu('copier', T('sharo.msg.copier'), () => { fermerFeuille(); navigator.clipboard.writeText(m.texte).then(() => etat(T('sharo.msg.copie'), true), () => null) }))
    if (h && ecrit && m.signe !== false) {
      if (v.peutGererSalons) lignes.push(ligneMenu('epingle', T(m.epingle ? 'sharo.msg.desepingler' : 'sharo.msg.epingler'), () => geste('epingler', { epingle: !m.epingle })))
      if (m.peutModifier) lignes.push(ligneMenu('crayon', T('sharo.msg.modifier'), () => { fermerFeuille(); const t = prompt(T('sharo.msg.modifier'), m.texte || ''); if (t !== null && t.trim() && t !== m.texte) gesteSharo(sharoAppel('gesteMessageHub', { groupe: h.id, salon: o.salon, message: m.id, action: 'modifier', texte: t.trim() }), null, false).then(() => o.relire && o.relire()) }))
      if (m.peutSupprimer) lignes.push(ligneMenu('corbeille', T('sharo.msg.supprimer'), () => { if (confirm(T('sharo.msg.supprimerConfirmer'))) geste('supprimer') }, null, true))
      if (!m.deMoi && v.peutSignaler) lignes.push(ligneMenu('drapeau', T('sharo.msg.signaler'), () => feuilleSharo((g) => remplir(g, el('h3', { class: 'feuille__titre', texte: T('sharo.msg.signalerPourquoi') }),
        el('div', { class: 'liste-choix' }, (v.motifs || []).map((x) => choixFeuille(T('sharo.motif.' + x), null, false, () => fermerPuis(sharoAppel('signalerMessageHub', { groupe: h.id, salon: o.salon, message: m.id, motif: x })).then(() => etat(T('sharo.msg.signale'), true)))))))))
    }
    remplir(f, el('div', { class: 'feuille-apercu' }, el('b', { texte: m.deMoi ? T('sharo.vous') : m.pseudo || (o.ami && o.ami.pseudo) || '' }), el('span', { texte: (m.texte || '').slice(0, 160) }), h && m.deMoi ? el('small', { class: 'discret', texte: T('sharo.msg.remisA', { n: remisHub(m) }) }) : null),
      lignes.length ? lignes : el('p', { class: 'discret', texte: T('sharo.msg.rienAFaire') }))
  })
}

/** La zone d'écriture : le texte, un lien joint, la réponse en cours ; garde le brouillon si l'envoi échoue. */
function composeur(nom, envoyer, joindre, surReponse) {
  const zone = el('textarea', { class: 'chat-zone', rows: '1', maxlength: '4000', placeholder: nom, 'aria-label': nom })
  const bouton = el('button', { class: 'chat-envoyer', 'aria-label': T('sharo.msg.envoyer'), title: T('sharo.msg.envoyer'), disabled: true }, icone('envoyer'))
  const apercu = el('div', { class: 'chat-apercu', hidden: true })
  let piece = null
  let reponse = null
  const etatBouton = () => { bouton.disabled = !zone.value.trim() && !piece }
  const montrerApercu = () => {
    const parts = []
    if (reponse) parts.push(el('span', { class: 'chat-apercu__ligne' }, icone('repondre'), el('span', { texte: T('sharo.msg.reponseA', { pseudo: reponse.pseudo || '?' }) }), el('button', { class: 'chat-apercu__retirer', 'aria-label': T('sharo.retirer'), onclick: () => { reponse = null; montrerApercu() } }, icone('fermer'))))
    if (piece) parts.push(el('span', { class: 'chat-apercu__ligne' }, icone('lien'), el('span', { texte: piece.url }), el('button', { class: 'chat-apercu__retirer', 'aria-label': T('sharo.retirer'), onclick: () => { piece = null; montrerApercu(); etatBouton() } }, icone('fermer'))))
    apercu.replaceChildren(...parts)
    apercu.hidden = !parts.length
  }
  zone.addEventListener('input', () => { zone.style.height = 'auto'; zone.style.height = Math.min(zone.scrollHeight, 140) + 'px'; etatBouton() })
  bouton.addEventListener('click', async () => {
    const texte = zone.value.trim()
    if (!texte && !piece) return
    bouton.disabled = true
    try {
      await envoyer(texte, piece, reponse)
      zone.value = ''
      zone.style.height = 'auto'
      piece = null
      reponse = null
      montrerApercu()
    } catch (x) {
      // Le brouillon reste : rien n'est perdu si le PC ne répond pas.
      etat(T('sharo.msg.pasEnvoye', { raison: x.message }), false)
    }
    etatBouton()
  })
  // « + » : ce qu'on peut joindre (`joindre` : des choix en plus du lien) ; le lien seul, sans détour.
  const nomPlus = T(joindre === 'lien' ? 'sharo.msg.joindreLien' : 'sharo.msg.joindre')
  const plus = joindre ? el('button', { class: 'chat-joindre', 'aria-label': nomPlus, title: nomPlus }, icone(joindre === 'lien' ? 'lien' : 'ajouter')) : null
  if (plus) plus.addEventListener('click', () => {
    if (joindre === 'lien') return joindreLien()
    feuilleSharo((f) => remplir(f, el('div', { class: 'menu-grille menu-grille--joindre' }, [...joindre().filter(Boolean), ['lien', '#0369a1', T('sharo.msg.lien'), joindreLien]].map(([ic, couleur, nomChoix, faire]) => el('button', { onclick: () => { fermerFeuille(); setTimeout(faire, 50) } }, el('span', { class: 'menu-grille__ic', style: 'background:' + couleur + ';color:#fff' }, icone(ic)), nomChoix)))))
  })
  function joindreLien() {
    const u = (prompt(T('sharo.msg.lienQuestion'), 'https://') || '').trim()
    if (!u || u === 'https://') return
    if (!/^https?:\/\/\S+$/.test(u) || u.length > 500) return etat(T('sharo.msg.lienInvalide'), false)
    piece = { genre: 'lien', url: u, titre: '' }
    montrerApercu()
    etatBouton()
  }
  const c = el('div', { class: 'chat-ecrire' }, apercu, el('div', { class: 'chat-ecrire__ligne' }, plus, zone, bouton))
  c.repondre = (m) => { reponse = m; montrerApercu(); zone.focus() }
  if (surReponse) surReponse(c.repondre)
  return c
}

/** ⓘ La fiche d'un ami : sa vitrine, le présenter, effacer la conversation, le retirer. */
function feuilleAmi(a) {
  feuilleSharo((f) => {
    const ecrit = sharoEcrit()
    const autres = ((SH.e && SH.e.amis) || []).filter((x) => x.id !== a.id)
    remplir(f,
      el('div', { class: 'fiche-ami' }, avatarProfil({ couleur: a.fiche && a.fiche.couleur, ...a, moi: false }, 'avatar--grand'), el('b', { texte: a.pseudo }), el('small', { class: 'discret', texte: T(a.enLigne ? 'sharo.enLigne' : 'sharo.horsLigne') })),
      el('div', { class: 'menu-grille' },
        el('button', { onclick: () => { fermerFeuille(); ouvrirPage((p) => rendreCatalogueAmi(p, a)) } }, el('span', { class: 'menu-grille__ic' }, icone('vitrine')), T('sharo.vitrine')),
        ecrit && autres.length ? el('button', { onclick: () => choisirAmi(autres, T('sharo.presenterA', { pseudo: a.pseudo }), (b) => { const mot = prompt(T('sharo.presenterMot', { a: b.pseudo, ami: a.pseudo }), '') ; if (mot === null) return; gesteSharo(sharoAppel('presenter', { a: b.id, ami: a.id, mot }), null, T('sharo.presente', { ami: a.pseudo, a: b.pseudo })) }) }, el('span', { class: 'menu-grille__ic' }, icone('presenter')), T('sharo.presenter')) : null),
      ecrit ? ligneMenu('corbeille', T('sharo.effacerConversation'), () => { if (confirm(T('sharo.effacerConfirmer', { pseudo: a.pseudo }))) { fermerFeuille(); gesteSharo(sharoAppel('effacerConversation', { ami: a.id })).then(() => SH.page && SH.page.f()) } }, null, true) : null,
      ecrit ? ligneMenu('porte', T('sharo.retirerAmi'), () => { if (confirm(T('sharo.retirerAmiConfirmer', { pseudo: a.pseudo }))) { fermerFeuille(); gesteSharo(sharoAppel('retirerAmi', { id: a.id })).then((r) => { if (r) { fermerPages(); afficher('sharo') } }) } }, null, true) : null)
  })
}
/** Choisir un ami dans une feuille. */
function choisirAmi(liste, titre, faire) {
  feuilleSharo((f) => remplir(f, el('h3', { class: 'feuille__titre', texte: titre }), el('div', { class: 'liste-choix' }, liste.map((x) => el('button', { class: 'appareil', onclick: () => { fermerFeuille(); setTimeout(() => faire(x), 50) } }, avatar(x.pseudo, x.id), el('span', { texte: x.pseudo }))))))
}

/** « + » dans Sharo : ajouter un ami, mon code, créer un hub, présenter deux amis. */
function feuillePlusSharo() {
  const m = capacites.modules
  feuilleSharo((f) => {
    const amis = (SH.e && SH.e.amis) || []
    remplir(f,
      el('div', { class: 'menu-grille' },
        m.sharoLire ? el('button', { onclick: ajouterAmi }, el('span', { class: 'menu-grille__ic' }, icone('ajoutAmi')), T('sharo.ajouterAmi')) : null,
        m.sharoLire ? el('button', { onclick: monCode }, el('span', { class: 'menu-grille__ic' }, icone('qr')), T('sharo.monCode')) : null,
        m.hubs ? el('button', { onclick: () => { fermerFeuille(); setTimeout(() => ouvrirPage(rendreCreerHub), 50) } }, el('span', { class: 'menu-grille__ic' }, icone('hub')), T('sharo.creerHub')) : null),
      m.sharoLire && amis.length > 1 ? ligneMenu('presenter', T('sharo.presenterDeux'), () => choisirAmi(amis, T('sharo.presenterQui'), (a) => choisirAmi(amis.filter((x) => x.id !== a.id), T('sharo.presenterA', { pseudo: a.pseudo }), (b) => gesteSharo(sharoAppel('presenter', { a: b.id, ami: a.id, mot: '' }), null, T('sharo.presente', { ami: a.pseudo, a: b.pseudo }))))) : null)
  })
}
async function ajouterAmi() {
  fermerFeuille()
  const code = (prompt(T('sharo.codeQuestion'), '') || '').trim()
  if (!code) return
  const r = await gesteSharo(sharoAppel('rejoindre', { code }), null, false)
  if (r) etat(T('sharo.codeEnvoye', { pseudo: r.pseudo || '?', code: r.codeSecurite || '—' }), true)
  surSharo()
}
async function monCode() {
  const r = await gesteSharo(sharoAppel('inviter'), null, false)
  if (!r) return
  feuilleSharo((f) => remplir(f, el('h3', { class: 'feuille__titre', texte: T('sharo.monCode') }),
    el('p', { class: 'code-ami', texte: r.code }),
    el('p', { class: 'discret centre', texte: T('sharo.codeAide', { heure: heureCourte(r.expire) }) }),
    navigator.share ? el('button', { class: 'bouton bouton--plein', texte: T('sharo.codePartager'), onclick: () => navigator.share({ text: r.code }).catch(() => null) }) : null,
    navigator.clipboard ? el('button', { class: 'bouton bouton--doux', texte: T('sharo.msg.copier'), onclick: () => navigator.clipboard.writeText(r.code).then(() => etat(T('sharo.msg.copie'), true), () => null) }) : null))
}
/** Créer un hub : un nom, une description, des amis invités. */
function rendreCreerHub(c) {
  const nom = el('input', { class: 'champ', maxlength: '80', placeholder: T('sharo.hub.nom'), 'aria-label': T('sharo.hub.nom') })
  const desc = el('textarea', { class: 'champ', rows: '3', maxlength: '500', placeholder: T('sharo.hub.description'), 'aria-label': T('sharo.hub.description') })
  const choisis = new Set()
  const amis = ((SH.e && SH.e.amis) || [])
  const creer = el('button', { class: 'bouton bouton--plein', texte: T('sharo.creerHub') })
  creer.addEventListener('click', async () => {
    if (!nom.value.trim()) return etat(T('sharo.hub.nomManque'), false)
    const r = await gesteSharo(sharoAppel('creerGroupe', { nom: nom.value.trim(), description: desc.value.trim(), image: null, membres: [...choisis] }), creer)
    if (r && r.id) { history.back(); setTimeout(() => ouvrirPage((p) => rendreHub(p, r.id)), 80) }
  })
  remplir(c, el('h1', { class: 'titre-page', texte: T('sharo.creerHub') }), el('div', { class: 'formulaire' }, nom, desc,
    amis.length ? el('h2', { class: 'titre-section', texte: T('sharo.hub.inviterAmis') }) : null,
    el('div', { class: 'liste-coches' }, amis.map((a) => el('label', { class: 'coche-ligne' }, el('input', { type: 'checkbox', onchange: (ev) => (ev.target.checked ? choisis.add(a.id) : choisis.delete(a.id)) }), a.pseudo))),
    creer))
}

// ── Reçus : mes partages et les transferts du PC ──
function rendreRecusSharo(c, e) {
  const m = capacites.modules
  const partages = el('div', {})
  const transferts = el('div', {})
  remplir(c, m.partages ? [el('h2', { class: 'titre-section', texte: T('sharo.onglet.partages') }), partages] : null, m.sharoLire ? [el('h2', { class: 'titre-section', texte: T('sharo.onglet.pc') }), transferts] : null)
  if (m.partages) rendrePartagesSharo(partages, e)
  if (m.sharoLire) rendreTransfertsSharo(transferts, e)
}

// ── Activité : mes prochains événements (tous les hubs), puis le fil ──
async function rendreActiviteSharo(c, h) {
  const m = capacites.modules
  const [fil, prochains] = await Promise.all([m.sharoLire ? sharoAppel('fil').then((r) => r.fil || []).catch(() => []) : [], m.hubs ? prochainsEvenements(h) : []])
  const parties = []
  // Les hubs où mon rôle peut créer un événement : « Nouvel événement » sous mes rendez-vous (3 déc.).
  const createurs = sharoEcrit() ? prochains.createurs || [] : []
  if (prochains.length || createurs.length) parties.push(el('h2', { class: 'titre-section', texte: T('sharo.act.semaine') }))
  parties.push(...prochains.map((x) => carteSeance(x.hub, x.e, x.s, true)))
  if (createurs.length) parties.push(el('button', { class: 'bouton bouton--doux agenda-ajout', onclick: () => nouvelEvenementDans(createurs) }, icone('ajouter'), T('sharo.ev.nouveau')))
  if (fil.length) {
    parties.push(el('h2', { class: 'titre-section', texte: T('sharo.act.nouveau') }))
    parties.push(el('ul', { class: 'liste' }, fil.slice(0, 60).map((x) => {
      const ami = ((SH.e && SH.e.amis) || []).find((a) => a.id === x.ami)
      const texte = T('sharo.fil.' + x.genre, { pseudo: x.pseudo || '?', n: x.n || 0, autre: x.autre || '' })
      const detail = [(x.titres || []).slice(0, 3).join(', '), x.texte, quandCourt(x.le)].filter(Boolean).join(' · ')
      return el('li', {}, el('button', { class: 'ligne ligne-conv' + (x.vu ? '' : ' ligne-conv--neuf'), onclick: () => (ami ? ouvrirConversation(ami) : null) },
        avatar(x.pseudo, x.ami), el('span', { class: 'ligne-conv__texte' }, el('b', { texte }), el('small', { texte: detail }))))
    })))
  }
  remplir(c, parties.length ? parties : el('p', { class: 'discret', texte: T('sharo.act.rien') }))
}
/** Les séances des 14 prochains jours de tous mes hubs (8 hubs au plus), les plus proches d'abord. */
async function prochainsEvenements(h) {
  const hubs = ((h || SH.hubs || {}).hubs || []).slice(0, 8)
  const maintenant = Date.now() / 1000
  const createurs = []
  const listes = await Promise.all(hubs.map((x) => sharoAppel('evenementsHub', { groupe: x.id }).then((r) => {
    if (r.peutCreer) createurs.push(x)
    return (r.evenements || []).filter((e) => !e.archive).flatMap((e) => seancesEntre(e, maintenant - 3 * 3600, maintenant + 14 * 86400).filter((s) => !s.annule).map((s) => ({ hub: x, e, s })))
  }).catch(() => [])))
  // Les hubs où je peux créer, dans l'ordre de ma liste.
  return Object.assign(listes.flat().sort((a, b) => a.s.quand - b.s.quand).slice(0, 8), { createurs: hubs.filter((x) => createurs.includes(x)) })
}

// ── Les séances d'un événement (dates d'une série, changements une à une) ──
/** Les séances qui commencent entre `de` et `a` : `{ quand, origine, annule, titre, lieu }`. */
function seancesEntre(e, de, a) {
  const out = []
  const inst = e.instances || {}
  const exc = new Set(e.exceptions || [])
  const pousser = (t) => {
    if (exc.has(t)) return
    const x = inst[t] || {}
    const q = x.debut || t
    if (q >= de && q < a) out.push({ quand: q, fin: x.fin || (e.fin ? e.fin - e.debut + q : null), origine: t, annule: !!x.annule || e.statut === 'annule', titre: x.titre || e.titre, lieu: x.lieu || e.lieu })
  }
  if (!e.recurrence) { pousser(e.debut); return out }
  const r = e.recurrence
  const pas = Math.max(1, r.intervalle || 1)
  const max = Math.min(r.nombre || 1000, 1000)
  const d = new Date((e.debut + decalage(e.fuseau, e.debut)) * 1000)
  const base = { a: d.getUTCFullYear(), mo: d.getUTCMonth(), j: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() }
  for (let k = 0; k < max; k++) {
    const m = { ...base }
    if (r.freq === 'quotidien') m.j += k * pas
    else if (r.freq === 'hebdo') m.j += 7 * k * pas
    else if (r.freq === 'mensuel') m.mo += k * pas
    else if (r.freq === 'annuel') m.a += k * pas
    else { pousser(e.debut); break }
    const verif = new Date(Date.UTC(m.a, m.mo, m.j))
    if ((r.freq === 'mensuel' || r.freq === 'annuel') && verif.getUTCDate() !== base.j) continue
    const t = depuisMurale(m, e.fuseau)
    if ((r.jusqua && t > r.jusqua) || t >= a + 86400) break
    pousser(t)
  }
  return out
}
const REPONSES = ['oui', 'peutetre', 'non']
/** Une date en pavé, un titre, un détail. */
const carteDate = (quand, titre, detail, ouvrir) => el('button', { class: 'carte carte-seance', onclick: ouvrir }, el('span', { class: 'date-pave' }, el('small', { texte: new Date(quand * 1000).toLocaleDateString(lang(), { weekday: 'short' }) }), el('b', { texte: String(new Date(quand * 1000).getDate()) })),
  el('span', { class: 'carte-seance__texte' }, el('b', { texte: titre || '—' }), el('small', { texte: detail })))
/** Une séance en carte : la date en pavé, le titre, l'heure, le hub ou le lieu, ma réponse. */
function carteSeance(h, e, s, avecHub) {
  const d = new Date(s.quand * 1000)
  return el('button', { class: 'carte carte-seance' + (s.annule ? ' carte-seance--annulee' : ''), onclick: () => ouvrirPage((p) => rendreEvenement(p, h, e, s)) },
    el('span', { class: 'date-pave' }, el('small', { texte: d.toLocaleDateString(lang(), { weekday: 'short' }) }), el('b', { texte: String(d.getDate()) })),
    el('span', { class: 'carte-seance__texte' }, el('b', { texte: s.titre || '—' }), el('small', { texte: [e.journee ? T('sharo.ev.journee') : heureCourte(s.quand), avecHub ? h.nom : s.lieu].filter(Boolean).join(' · ') })),
    e.maReponse ? el('span', { class: 'etiquette etiquette--' + e.maReponse, texte: T('sharo.ev.rep.' + e.maReponse) }) : null)
}

// ── Un hub : sa discussion, et ses rubriques ──
const sansAccents = (t) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
/** D'une page du hub à l'autre : si celle d'avant est déjà la bonne, on y revient au lieu de l'empiler. */
function ouvrirPageHub(cle, rendu) {
  const avant = pile.at(-2)
  if (avant && avant.cle === cle) return history.back()
  rendu.cle = cle
  ouvrirPage(rendu)
}
const ouvrirHub = (id) => ouvrirPageHub('hub:' + id, (p) => rendreHub(p, id))
/** La discussion d'un hub, en pleine page ; toucher son nom ouvre le hub. */
const ouvrirDiscussion = (id) => ouvrirPageHub('disc:' + id, (p) => rendrePageDiscussion(p, id))
async function rendrePageDiscussion(c, id) {
  const moi = pile.at(-1)
  SH.page = { de: moi, hub: id, f: async () => null }
  remplir(c, squelette(5))
  const h = await api('/api/v1/sharo/hub?id=' + encodeURIComponent(id))
  const bandes = el('div', { class: 'une-bandes' })
  const salons = el('div', {})
  const versHub = (onglet) => { hubOnglet = onglet; ouvrirHub(id) }
  const tete = el('div', { class: 'chat-haut' }, el('div', { class: 'chat-tete' }, boutonRetour(),
    el('button', { class: 'chat-tete__qui', title: T('sharo.hub.ouvrir'), onclick: () => versHub('une') }, vignetteHub(h), el('div', { class: 'chat-tete__nom' }, el('h1', { texte: h.nom }), el('small', { texte: h.membres.slice(0, 8).map((m) => (m.moi ? T('sharo.vous') : m.pseudo)).join(', ') }))),
    el('button', { class: 'tete__bouton tete__bouton--nu', 'aria-label': T('sharo.hub.onglet.agenda'), title: T('sharo.hub.onglet.agenda'), onclick: () => versHub('agenda') }, icone('agenda')),
    el('button', { class: 'tete__bouton tete__bouton--nu', 'aria-label': T('sharo.hub.ouvrir'), title: T('sharo.hub.ouvrir'), onclick: () => versHub('une') }, icone('une'))), salons, bandes)
  const corps = el('div', {})
  remplir(c, tete, corps)
  const relire = await rendreDiscussionHub(corps, h, salons, bandes)
  if (pile.at(-1) === moi) SH.page = { de: moi, hub: id, f: relire }
}
/** Le haut de la discussion : le prochain rendez-vous et les sondages où je n'ai pas voté, d'un toucher. */
function bandesUne(h, evenements, sondages) {
  const maintenant = Date.now() / 1000
  const e = evenements.map((x) => ({ x, s: seancesEntre(x, maintenant - 3 * 3600, maintenant + 60 * 86400).filter((y) => !y.annule)[0] })).filter((y) => y.s).sort((a, b) => a.s.quand - b.s.quand)[0]
  return [
    e ? el('button', { class: 'une-bande', onclick: () => ouvrirPage((p) => rendreEvenement(p, h, e.x, e.s)) }, icone('agenda'), el('span', { texte: [jourCourt(e.s.quand), e.x.journee ? null : heureCourte(e.s.quand), e.s.titre].filter(Boolean).join(' · ') })) : null,
    ...sondages.filter((s) => !s.clos && !(s.monVote || []).length).slice(0, 3).map((s) => el('button', { class: 'une-bande', onclick: () => feuilleSharo((f) => remplir(f, carteSondage(h, s, () => fermerFeuille()))) }, icone('sondage'), el('span', { texte: s.question }))),
  ].filter(Boolean)
}
/** Les événements et les sondages, à leur place dans le fil de la discussion. */
function cartesDuFil(h, evenements, sondages, relire) {
  const maintenant = Date.now() / 1000
  const poser = (auteur, ic, titre, ...dedans) => {
    const m = h.membres.find((x) => x.id === auteur) || {}
    return el('div', { class: 'fil-carte' + (m.moi ? ' fil-carte--moi' : '') }, el('div', { class: 'fil-carte__tete' }, icone(ic), el('b', { texte: titre }), el('small', { texte: m.moi ? T('sharo.vous') : m.pseudo || '?' })), ...dedans)
  }
  return [
    ...evenements.map((e) => ({ le: e.cree, sig: [e.id, e.modifie, e.maReponse, (e.oui || []).length, (e.peutetre || []).length, e.statut], faire: () => {
      const s = seancesEntre(e, maintenant - 6 * 3600, maintenant + 366 * 86400)[0] || { quand: e.debut, origine: e.debut, fin: e.fin, titre: e.titre, lieu: e.lieu, annule: e.statut === 'annule' }
      const ouvert = sharoEcrit() && !s.annule && s.quand > maintenant - 6 * 3600 && !(e.limite && e.limite < maintenant)
      return poser(e.organisateur, 'agenda', T('sharo.ev.un'), carteSeance(h, ouvert ? { ...e, maReponse: null } : e, s),
        el('small', { class: 'discret', texte: T('sharo.ev.compte', { oui: (e.oui || []).length, peut: (e.peutetre || []).length }) }),
        ouvert ? choixReponse(e.maReponse, (x) => sharoAppel('repondreEvenementHub', { groupe: h.id, evenement: e.id, reponse: x }).then((v) => { relire(); return v })) : null)
    } })),
    ...sondages.map((s) => ({ le: s.cree, sig: [s.id, s.clos, s.monVote, s.compte, s.votants], faire: () => poser(s.auteur, 'sondage', T('sharo.sond.titre'), carteSondage(h, s, relire)) })),
  ]
}
let hubOnglet = 'une'
const ONGLETS_HUB = [['une', 'une'], ['discussion', 'bulle'], ['agenda', 'agenda'], ['bibliotheque', 'biblio'], ['sondages', 'sondage'], ['ressources', 'ressource'], ['membres', 'sharo']]
async function rendreHub(c, id) {
  const moi = pile.at(-1)
  remplir(c, squelette(5))
  const h = await api('/api/v1/sharo/hub?id=' + encodeURIComponent(id))
  const resume = ((SH.hubs && SH.hubs.hubs) || []).find((x) => x.id === id) || {}
  const corps = el('div', { class: 'hub-corps' })
  const puces = el('div', {})
  const ecrit = sharoEcrit()
  const tete = el('div', { class: 'hub-tete' },
    el('div', { class: 'hub-banniere-v2', style: h.banniere ? null : 'background:' + teinte(h.id) }, h.banniere ? el('img', { src: h.banniere, alt: '' }) : null,
      el('div', { class: 'hub-banniere-v2__texte' }, el('h1', { texte: h.nom }), el('small', { texte: [T('sharo.hub.membres', { n: h.membres.length }), T('sharo.hub.role.' + h.role)].join(' · ') }))),
    el('div', { class: 'hub-tete__boutons' },
      ecrit ? el('button', { class: 'tete__bouton', 'aria-label': T('sharo.hub.alertes'), title: T('sharo.hub.alertes'), onclick: () => feuilleAlertes(h) }, icone('cloche')) : null,
      el('button', { class: 'tete__bouton', 'aria-label': T('sharo.hub.plus'), title: T('sharo.hub.plus'), onclick: () => feuillePlusHub(h) }, icone('plus'))))
  remplir(c, tete, puces, corps)
  const nombres = { discussion: (resume.nonLus || 0) + (resume.nonLusSalons || 0) }
  const montrer = () => {
    remplir(puces, pucesIcones(ONGLETS_HUB.map(([o, ic]) => [o, ic, nombres[o] || 0]), hubOnglet, (o) => { if (o === 'discussion') return ouvrirDiscussion(id); hubOnglet = o; montrer() }, 'sharo.hub.onglet.', true))
    corps.replaceChildren(squelette(4))
    const f = { une: rendreUneHub, agenda: rendreAgendaHub, bibliotheque: rendreBibliothequeHub, sondages: rendreSondagesHub, ressources: rendreRessourcesHub, membres: rendreMembresEtModeration }[hubOnglet]
    const onglet = hubOnglet
    SH.page = { de: moi, hub: id, f: async () => null }
    Promise.resolve().then(() => f(corps, h, () => montrer())).then((relire) => {
      if (hubOnglet === onglet) SH.page = { de: moi, hub: id, f: typeof relire === 'function' ? relire : async () => (hubOnglet === onglet && !['bibliotheque'].includes(onglet) ? montrerSilencieux() : null) }
    }).catch((x) => { corps.replaceChildren(); erreurVue(x, corps) })
  }
  // Relu sans squelette (un vote, une réponse arrivés d'ailleurs) : la rubrique se redessine en place.
  const montrerSilencieux = async () => {
    const f = { une: rendreUneHub, agenda: rendreAgendaHub, sondages: rendreSondagesHub, ressources: rendreRessourcesHub, membres: rendreMembresEtModeration }[hubOnglet]
    if (!f) return
    const tampon = el('div', {})
    await f(tampon, h, () => montrer())
    corps.replaceChildren(...tampon.childNodes)
  }
  montrer()
}

/** 🔔 Mes alertes pour ce hub (gardées sur le PC, jamais publiées). */
async function feuilleAlertes(h) {
  const r = await gesteSharo(sharoAppel('reglagesHub', { groupe: h.id }), null, false)
  if (!r) return
  const a = { messages: true, mentions: true, evenements: true, ...(r.alertes || {}) }
  feuilleSharo((f) => remplir(f, el('h3', { class: 'feuille__titre', texte: T('sharo.hub.alertes') }),
    ['messages', 'mentions', 'evenements'].map((k) => el('div', { class: 'menu-ligne' }, icone(k === 'evenements' ? 'agenda' : 'bulle'), el('span', { texte: T('sharo.alerte.' + k) }),
      interrupteur(a[k], (v) => { a[k] = v; gesteSharo(sharoAppel('alertesHub', { groupe: h.id, alertes: a }), null, false) }, T('sharo.alerte.' + k)))),
    el('p', { class: 'note-feuille', texte: T('sharo.alerte.aide') })))
}
/** ⋯ d'un hub : à propos, quitter. */
function feuillePlusHub(h) {
  feuilleSharo((f) => remplir(f, el('h3', { class: 'feuille__titre', texte: h.nom }),
    ligneMenu('info', T('sharo.hub.onglet.apropos'), () => { fermerFeuille(); setTimeout(() => ouvrirPage((p) => { remplir(p, el('h1', { class: 'titre-page', texte: h.nom }), el('div', {})); rendreAProposHub(p.lastChild, h) }), 50) }),
    sharoEcrit() && h.role !== 'proprietaire' ? ligneMenu('porte', T('sharo.hub.quitter'), () => { if (confirm(T('sharo.hub.quitterConfirmer', { nom: h.nom }))) { fermerFeuille(); gesteSharo(sharoAppel('quitterGroupe', { groupe: h.id })).then((r) => { if (r) { fermerPages(); afficher('sharo') } }) } }, null, true) : null))
}

/** La Une : le prochain rendez-vous (réponse d'un geste), la discussion, les annonces, les collections. */
async function rendreUneHub(c, h) {
  const [u, so] = await Promise.all([api('/api/v1/sharo/hub/une?id=' + encodeURIComponent(h.id)), sharoAppel('sondagesHub', { groupe: h.id }).catch(() => ({}))])
  const resume = ((SH.hubs && SH.hubs.hubs) || []).find((x) => x.id === h.id) || {}
  const sondages = (so.sondages || []).filter((s) => !s.annule && !s.clos).sort((a, b) => b.cree - a.cree)
  const maintenant = Date.now() / 1000
  const evenements = u.evenements.map((e) => ({ ...e, quand: prochaineSeance(e, maintenant) })).filter((e) => e.quand !== null).sort((a, b) => a.quand - b.quand)
  const parties = []
  const prochain = evenements[0]
  // Créer d'ici : un événement, un sondage (ils paraissent aussitôt sur cette page, chez tous les membres).
  const creer = sharoEcrit() ? [
    u.peutCreer ? el('button', { class: 'bouton bouton--doux', onclick: () => ouvrirPage((p) => rendreFormulaireEvenement(p, h, null, null)) }, icone('agenda'), T('sharo.ev.un')) : null,
    so.peutCreer ? el('button', { class: 'bouton bouton--doux', onclick: () => ouvrirPage((p) => rendreFormulaireSondage(p, h)) }, icone('sondage'), T('sharo.sond.titre')) : null,
  ].filter(Boolean) : []
  if (creer.length) parties.push(el('div', { class: 'une-creer' }, creer))
  if (prochain) {
    const carte = el('div', { class: 'carte carte-une' }, el('div', { class: 'carte-une__tete' }, icone('agenda'), el('span', { texte: T('sharo.une.prochain') }),
        el('button', { class: 'lien-doux', onclick: () => { hubOnglet = 'agenda'; montrerOnglet() }, texte: T('sharo.hub.onglet.agenda') + ' ›' })),
      el('div', { class: 'carte-seance carte-seance--nue' }, el('span', { class: 'date-pave' }, el('small', { texte: new Date(prochain.quand * 1000).toLocaleDateString(lang(), { weekday: 'short' }) }), el('b', { texte: String(new Date(prochain.quand * 1000).getDate()) })),
        el('span', { class: 'carte-seance__texte' }, el('b', { texte: prochain.titre || '—' }), el('small', { texte: [heureCourte(prochain.quand), prochain.lieu, T('sharo.ev.compte', { oui: prochain.oui || 0, peut: prochain.peutetre || 0 })].filter(Boolean).join(' · ') }))))
    if (sharoEcrit() && prochain.id && !(prochain.limite && prochain.limite < maintenant)) carte.append(choixReponse(prochain.maReponse, (r) => sharoAppel('repondreEvenementHub', { groupe: h.id, evenement: prochain.id, reponse: r })))
    parties.push(carte)
  }
  parties.push(...sondages.slice(0, 3).map((s) => carteSondage(h, s, () => null)))
  // Les rendez-vous suivants : ils mènent à l'agenda.
  parties.push(...evenements.slice(1, 3).map((e) => carteDate(e.quand, e.titre, [heureCourte(e.quand), e.lieu].filter(Boolean).join(' · '), () => { hubOnglet = 'agenda'; montrerOnglet() })))
  const nonLus = (resume.nonLus || 0) + (resume.nonLusSalons || 0)
  if (resume.dernier) parties.push(el('button', { class: 'carte carte-une', onclick: () => ouvrirDiscussion(h.id) }, el('div', { class: 'carte-une__tete' }, icone('bulle'), el('span', { texte: T('sharo.hub.onglet.discussion') }), nonLus ? el('small', { texte: T('sharo.hub.nonLus', { n: nonLus }) }) : null),
    el('p', { class: 'carte-une__texte' }, el('b', { texte: (resume.dernier.pseudo || '?') + ' : ' }), resume.dernier.texte || '')))
  if (u.annonces.length) parties.push(el('h2', { class: 'titre-section', texte: T('sharo.hub.une.annonces') }), ...u.annonces.slice(0, 3).map((a) => el('div', { class: 'carte' }, el('p', { texte: a.texte }), el('small', { class: 'discret', texte: a.pseudo + ' · ' + jourCourt(a.le) }))))
  if (u.collections.length) parties.push(el('h2', { class: 'titre-section', texte: T('sharo.hub.une.collections') }), ...u.collections.map((x) => el('button', { class: 'carte carte-une', onclick: () => { hubOnglet = 'bibliotheque'; montrerOnglet() } },
    el('b', { texte: x.titre || '—' }), el('small', { class: 'discret', texte: ' · ' + T('sharo.hub.une.contenu', { n: x.n, dispo: x.disponibles, auteur: x.auteur || '?' }) }))))
  remplir(c, parties.length ? parties : el('p', { class: 'discret', texte: T('sharo.hub.une.vide') }))
  // Une carte mène à sa rubrique : on retouche la pastille correspondante.
  function montrerOnglet() { const b = [...document.querySelectorAll('#fiche .puces--grille .puce')][ONGLETS_HUB.findIndex((o) => o[0] === hubOnglet)]; if (b) b.click() }
}
/** Oui · Peut-être · Non, d'un geste. */
function choixReponse(actuelle, repondre) {
  const c = el('div', { class: 'rsvp', role: 'group', 'aria-label': T('sharo.ev.repondre') })
  const dessiner = (r) => c.replaceChildren(...REPONSES.map((x) => el('button', { class: 'rsvp__choix', 'aria-pressed': String(r === x), onclick: async (ev) => {
    const avant = r
    dessiner(x)
    if (!(await gesteSharo(repondre(x), ev.currentTarget, false))) dessiner(avant)
  } }, r === x ? icone('coche') : null, T('sharo.ev.rep.' + x))))
  dessiner(actuelle)
  return c
}

// ── La discussion d'un hub : salons, messages, réponses, réactions ──
async function rendreDiscussionHub(c, h, haut, bandes) {
  let salon = SH.salon[h.id] || 'general'
  let cherche = ''
  let vue = null
  const moiId = (h.membres.find((m) => m.moi) || {}).id
  const salons = el('div', { class: 'salons', role: 'tablist' })
  const fil = el('div', { class: 'chat-fil', role: 'log', 'aria-live': 'polite' })
  const note = el('p', { class: 'note', hidden: true })
  const recherche = el('input', { class: 'champ champ--recherche', type: 'search', hidden: true, placeholder: T('sharo.msg.chercher'), 'aria-label': T('sharo.msg.chercher') })
  let repondre = null
  // Ce que mon rôle peut créer dans ce hub (le « + »).
  const plus = { evenement: false, sondage: false }
  const ecrire = sharoEcrit() ? composeur(T('sharo.msg.ecrireSalon'), async (texte, piece, reponse) => {
    const mentions = mentionsDe(texte, h.membres.filter((m) => !m.moi))
    await sharoAppel('envoyerMessageHub', { groupe: h.id, salon, texte, piece, reponse: reponse ? reponse.id : null, mentions })
    fil.dataset.vu = ''
    await charger()
  }, () => [
    plus.evenement ? ['agenda', '#b45309', T('sharo.ev.un'), () => ouvrirPage((p) => rendreFormulaireEvenement(p, h, null, null))] : null,
    plus.sondage ? ['sondage', '#15803d', T('sharo.sond.titre'), () => ouvrirPage((p) => rendreFormulaireSondage(p, h))] : null,
  ], (f) => { repondre = f }) : el('p', { class: 'discret chat-lecture', texte: T('sharo.msg.sansDroit') })
  const outils = el('div', { class: 'salons-outils' },
    el('button', { class: 'tete__bouton tete__bouton--nu', 'aria-label': T('sharo.msg.chercher'), title: T('sharo.msg.chercher'), onclick: () => { recherche.hidden = !recherche.hidden; if (!recherche.hidden) recherche.focus(); else if (cherche) { recherche.value = ''; cherche = ''; charger() } } }, icone('rechercher')),
    el('button', { class: 'tete__bouton tete__bouton--nu', 'aria-label': T('sharo.salon.menu'), title: T('sharo.salon.menu'), onclick: () => feuilleSalon() }, icone('plus')))
  remplir(haut, el('div', { class: 'salons-rangee' }, salons, outils), recherche)
  remplir(c, note, fil, ecrire)
  let minuterie
  recherche.addEventListener('input', () => { clearTimeout(minuterie); minuterie = setTimeout(() => { cherche = recherche.value.trim(); charger() }, 300) })
  const relire = () => charger()
  async function charger() {
    try {
      vue = await sharoAppel('messagesHub', { groupe: h.id, salon, limite: 120, cherche })
      if (!cherche) garderCopie('hub:' + h.id + ':' + salon, { ...vue, messages: vue.messages.slice(-60) })
      note.hidden = true
    } catch (x) {
      const g = copieGardee('hub:' + h.id + ':' + salon)
      if (!g) throw x
      vue = g.v
      note.hidden = false
      note.textContent = T('sharo.copie', { quand: quandCourt(g.le / 1000) })
    }
    // Les événements et les sondages : dans le fil du salon général, et en haut s'ils attendent une réponse.
    const [ev, so] = await Promise.all(['evenementsHub', 'sondagesHub'].map((x) => sharoAppel(x, { groupe: h.id }).catch(() => ({}))))
    plus.evenement = !!ev.peutCreer
    plus.sondage = !!so.peutCreer
    const evenements = (ev.evenements || []).filter((x) => !x.archive)
    const sondages = (so.sondages || []).filter((x) => !x.annule)
    const ep = [...vue.messages].reverse().find((m) => m.epingle && !m.supprimePar)
    remplir(bandes, ep ? el('button', { class: 'une-bande', title: T('sharo.msg.epingle'), onclick: () => viserMessage(ep.id) }, icone('epingle'), el('span', { texte: ep.texte || '' })) : null, ...bandesUne(h, evenements, sondages))
    const s = vue.salons.find((x) => x.id === salon)
    if (!s && salon !== 'general') { salon = 'general'; return charger() }
    salons.replaceChildren(...vue.salons.map((x) => el('button', { class: 'salon' + (x.sourdine ? ' salon--sourdine' : ''), role: 'tab', 'aria-selected': String(x.id === salon), onclick: () => { salon = SH.salon[h.id] = x.id; fil.dataset.vu = ''; fil.dataset.sig = ''; charger() } },
      icone(x.annonces ? 'cadenas' : x.sourdine ? 'sourdine' : 'diese'), el('span', { texte: x.id === 'general' ? T('sharo.salon.general') : x.nom }), x.nonLus && x.id !== salon ? el('i', { class: 'puce__nombre', texte: nombre(x.nonLus) }) : null)))
    dessinerMessages(fil, vue.messages, { hub: h, salon, vue, moi: moiId, messages: vue.messages, relire, cherche, repondre: repondre || null, cartes: salon === 'general' && !cherche ? cartesDuFil(h, evenements, sondages, relire) : [] })
    if (ecrire.repondre) ecrire.hidden = !vue.peutEcrire
    if (sharoEcrit() && !vue.peutEcrire) note.hidden = false, note.textContent = T(s && s.annonces ? 'sharo.salon.lectureSeule' : 'sharo.msg.pasPermis')
    const nonLu = (s && s.nonLus) || (salon === 'general' && !SH.luGeneral[h.id])
    if (nonLu) { SH.luGeneral[h.id] = true; sharoAppel('lireSalonHub', { groupe: h.id, salon }).catch(() => null) }
  }
  /** ⋯ du salon : sourdine ; pour un responsable, nouveau salon, renommer, archiver. */
  function feuilleSalon() {
    const s = vue && vue.salons.find((x) => x.id === salon)
    if (!s) return
    const geste = (p) => { fermerFeuille(); gesteSharo(p, null, false).then((r) => r && charger()) }
    feuilleSharo((f) => remplir(f, el('h3', { class: 'feuille__titre', texte: s.id === 'general' ? T('sharo.salon.general') : s.nom }),
      sharoEcrit() ? el('div', { class: 'menu-ligne' }, icone('sourdine'), el('span', { texte: T('sharo.salon.sourdine') }), interrupteur(s.sourdine, (v) => gesteSharo(sharoAppel('sourdineSalonHub', { groupe: h.id, salon, actif: v }), null, false))) : null,
      sharoEcrit() && vue.peutGererSalons ? [
        ligneMenu('ajouter', T('sharo.salon.nouveau'), () => { const n = (prompt(T('sharo.salon.nom'), '') || '').trim(); if (n) geste(sharoAppel('salonHub', { groupe: h.id, action: 'creer', nom: n, annonces: false })) }),
        s.id !== 'general' ? ligneMenu('crayon', T('sharo.salon.renommer'), () => { const n = (prompt(T('sharo.salon.nom'), s.nom) || '').trim(); if (n && n !== s.nom) geste(sharoAppel('salonHub', { groupe: h.id, action: 'modifier', salon, nom: n })) }) : null,
        s.id !== 'general' ? ligneMenu('corbeille', T('sharo.salon.archiver'), () => { if (confirm(T('sharo.salon.archiverConfirmer', { nom: s.nom }))) { salon = SH.salon[h.id] = 'general'; geste(sharoAppel('salonHub', { groupe: h.id, action: 'supprimer', salon: s.id })) } }, null, true) : null,
      ] : null,
      el('p', { class: 'note-feuille', texte: T('sharo.salon.sourdineAide') })))
  }
  await charger()
  return relire
}

// ── L'agenda d'un hub : le mois et la liste du jour, ou la liste à venir ──
const MOIS_JOURS = (d) => new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()
async function rendreAgendaHub(c, h) {
  const r = await sharoAppel('evenementsHub', { groupe: h.id })
  const evenements = (r.evenements || []).filter((e) => !e.archive)
  const A = SH.agenda
  const auj = new Date()
  if (!A.mois) A.mois = new Date(auj.getFullYear(), auj.getMonth(), 1)
  if (!A.jour) A.jour = new Date(auj.getFullYear(), auj.getMonth(), auj.getDate())
  const dessiner = () => {
    const debut = A.mois.getTime() / 1000
    const fin = new Date(A.mois.getFullYear(), A.mois.getMonth() + 1, 1).getTime() / 1000
    const seances = evenements.flatMap((e) => seancesEntre(e, A.mode === 'mois' ? debut : Date.now() / 1000 - 3 * 3600, A.mode === 'mois' ? fin : Date.now() / 1000 + 365 * 86400).map((s) => ({ e, s }))).sort((a, b) => a.s.quand - b.s.quand)
    const entete = el('div', { class: 'agenda-tete' },
      el('b', { texte: A.mode === 'mois' ? A.mois.toLocaleDateString(lang(), { month: 'long', year: 'numeric' }) : T('sharo.ev.aVenir') }),
      el('div', { class: 'segment' }, ['mois', 'liste'].map((m) => el('button', { 'aria-pressed': String(A.mode === m), onclick: () => { A.mode = m; dessiner() }, texte: T('sharo.ev.mode.' + m) }))),
      A.mode === 'mois' ? el('button', { class: 'tete__bouton tete__bouton--nu', 'aria-label': T('sharo.ev.moisAvant'), onclick: () => { A.mois = new Date(A.mois.getFullYear(), A.mois.getMonth() - 1, 1); dessiner() } }, icone('gauche')) : null,
      A.mode === 'mois' ? el('button', { class: 'tete__bouton tete__bouton--nu', 'aria-label': T('sharo.ev.moisApres'), onclick: () => { A.mois = new Date(A.mois.getFullYear(), A.mois.getMonth() + 1, 1); dessiner() } }, icone('droite')) : null,
      sharoEcrit() && r.peutCreer ? el('button', { class: 'tete__bouton', 'aria-label': T('sharo.ev.nouveau'), title: T('sharo.ev.nouveau'), onclick: () => ouvrirPage((p) => rendreFormulaireEvenement(p, h, null, A.jour)) }, icone('ajouter')) : null)
    if (A.mode === 'liste') {
      return remplir(c, entete, seances.length ? seances.slice(0, 60).map((x) => carteSeance(h, x.e, x.s)) : el('p', { class: 'discret', texte: T('sharo.ev.aucun') }), boutonNouvelEvenement(h, r.peutCreer, null))
    }
    // La grille du mois, lundi en tête ; un point par jour occupé (couleur de ma réponse).
    const premier = (A.mois.getDay() + 6) % 7
    const cases = []
    for (let k = 0; k < premier; k++) cases.push(el('span', { class: 'mois__case mois__case--hors' }))
    for (let j = 1; j <= MOIS_JOURS(A.mois); j++) {
      const jour = new Date(A.mois.getFullYear(), A.mois.getMonth(), j)
      const du = seances.filter((x) => new Date(x.s.quand * 1000).toDateString() === jour.toDateString())
      const rep = du.some((x) => x.e.maReponse === 'oui') ? 'oui' : du.some((x) => x.e.maReponse === 'peutetre') ? 'peutetre' : 'autre'
      cases.push(el('button', { class: 'mois__case' + (jour.toDateString() === auj.toDateString() ? ' mois__case--auj' : ''), 'aria-pressed': String(jour.toDateString() === A.jour.toDateString()), 'aria-label': dateLongue(jour.getTime() / 1000) + (du.length ? ' · ' + du.length : ''), onclick: () => { A.jour = jour; dessiner() } },
        el('b', { texte: String(j) }), du.length ? el('i', { class: 'mois__point mois__point--' + rep }) : null))
    }
    const jours = [0, 1, 2, 3, 4, 5, 6].map((k) => new Date(2024, 0, 1 + k).toLocaleDateString(lang(), { weekday: 'narrow' }))
    const duJour = seances.filter((x) => new Date(x.s.quand * 1000).toDateString() === A.jour.toDateString())
    remplir(c, entete, el('div', { class: 'mois' }, jours.map((j) => el('span', { class: 'mois__nom', texte: j })), cases),
      el('h2', { class: 'titre-section', texte: dateLongue(A.jour.getTime() / 1000) }),
      duJour.length ? duJour.map((x) => carteSeance(h, x.e, x.s)) : el('p', { class: 'discret', texte: T('sharo.ev.rienCeJour') }),
      boutonNouvelEvenement(h, r.peutCreer, A.jour))
  }
  dessiner()
}
/**
 * Ajouter un événement (3 déc.) : un vrai bouton sous l'agenda, pour le jour choisi ; si les réglages du hub ne
 * le permettent pas à mon rôle, une phrase le dit au lieu d'un bouton qui manque sans raison.
 */
function boutonNouvelEvenement(h, peut, jour) {
  if (!sharoEcrit()) return null
  if (!peut) return el('p', { class: 'discret agenda-droit', texte: T('sharo.ev.pasDeDroit') })
  return el('button', { class: 'bouton bouton--doux agenda-ajout', onclick: () => ouvrirPage((p) => rendreFormulaireEvenement(p, h, null, jour)) }, icone('ajouter'), T(jour ? 'sharo.ev.ajouterCeJour' : 'sharo.ev.nouveau'))
}
/** Nouvel événement sans être dans un hub (Activité) : le hub d'abord, s'il y en a plusieurs où je peux créer. */
function nouvelEvenementDans(hubs) {
  if (hubs.length === 1) return ouvrirPage((p) => rendreFormulaireEvenement(p, hubs[0], null, null))
  ouvrirPage((p) => remplir(p, el('h1', { class: 'titre-page', texte: T('sharo.ev.nouveau') }), el('p', { class: 'discret', texte: T('sharo.ev.quelHub') }),
    el('div', {}, hubs.map((h) => ligneMenu('hub', h.nom, () => rendreFormulaireEvenement(p, h, null, null))))))
}

/** Un événement : quand, où, Oui · Peut-être · Non, mon rappel, le calendrier du téléphone, ses œuvres, sa discussion. */
async function rendreEvenement(c, h, e0, s) {
  const moi = pile.at(-1)
  const charger = async () => {
    const r = await sharoAppel('evenementsHub', { groupe: h.id })
    const e = (r.evenements || []).find((x) => x.id === e0.id) || e0
    const membres = (await api('/api/v1/sharo/hub?id=' + encodeURIComponent(h.id)).catch(() => h)).membres || h.membres || []
    const pseudo = (id) => (membres.find((m) => m.id === id) || {}).pseudo || '?'
    const maintenant = Date.now() / 1000
    const fin = s.fin || (e.fin ? e.fin - e.debut + s.quand : null)
    const quand = e.journee ? dateLongue(s.quand) : dateLongue(s.quand) + ' · ' + heureCourte(s.quand) + (fin ? ' – ' + heureCourte(fin) : '')
    const rappels = lireLocal(RAPPELS_CLE, {})
    const cle = e.id + ':' + s.origine
    const rappel = rappels[cle] ? rappels[cle].min : null
    const choixRappel = el('select', { class: 'champ champ--petit', 'aria-label': T('sharo.ev.rappel') }, [null, 15, 60, 1440].map((m) => el('option', { value: m === null ? '' : String(m), selected: m === rappel, texte: m === null ? T('sharo.ev.rappelAucun') : T('sharo.ev.rappelAvant.' + m) })))
    choixRappel.addEventListener('change', () => {
      const l = lireLocal(RAPPELS_CLE, {})
      if (choixRappel.value) {
        l[cle] = { min: Number(choixRappel.value), quand: s.quand, titre: s.titre || e.titre || '', hub: h.nom }
        if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => null)
      } else delete l[cle]
      ecrireLocal(RAPPELS_CLE, l)
      etat(T('sharo.ev.rappelRegle'), true)
    })
    const ferme = e.limite && e.limite < maintenant
    const actions = []
    if (sharoEcrit() && e.peutModifier) {
      actions.push(ligneMenu('crayon', T('sharo.ev.modifier'), () => ouvrirPage((p) => rendreFormulaireEvenement(p, h, e))))
      actions.push(ligneMenu('fermer', T(s.annule ? 'sharo.ev.retablir' : 'sharo.ev.annulerDate'), () => gesteSharo(sharoAppel('evenementHub', { groupe: h.id, action: 'annuler', evenement: e.id, ...(e.recurrence ? { instance: s.origine } : {}), annule: !s.annule })).then((x) => { if (x) { s.annule = !s.annule; charger() } }), null, !s.annule))
    }
    const discussion = el('div', {})
    remplir(c,
      e.image ? el('img', { class: 'ev-image', src: e.image, alt: '' }) : null,
      el('h1', { class: 'titre-page' + (s.annule ? ' barre' : ''), texte: s.titre || e.titre || '—' }),
      s.annule ? el('p', { class: 'note', texte: T('sharo.ev.annule') }) : null,
      el('p', { class: 'info-ligne' }, icone('agenda'), el('span', { texte: quand })),
      s.lieu || e.lieu ? el('p', { class: 'info-ligne' }, icone('lieu'), el('span', { texte: s.lieu || e.lieu })) : null,
      e.visio ? el('p', { class: 'info-ligne' }, icone('lien'), el('a', { href: e.visio, target: '_blank', rel: 'noopener noreferrer', texte: e.visio })) : null,
      el('p', { class: 'info-ligne discret' }, icone('personne'), el('span', { texte: T('sharo.ev.par', { pseudo: pseudo(e.organisateur), hub: h.nom }) })),
      sharoEcrit() && !s.annule && !ferme ? choixReponse(e.maReponse, (x) => sharoAppel('repondreEvenementHub', { groupe: h.id, evenement: e.id, reponse: x }).then((v) => { charger(); return v })) : null,
      ferme ? el('p', { class: 'discret', texte: T('sharo.ev.ferme') }) : null,
      el('p', { class: 'discret', texte: T('sharo.ev.reponses', { oui: (e.oui || []).length, peut: (e.peutetre || []).length, non: (e.non || []).length }) + ((e.oui || []).length ? ' — ' + e.oui.map(pseudo).join(', ') : '') }),
      e.description ? el('p', { class: 'texte-long', texte: e.description }) : null,
      el('div', { class: 'menu-ligne' }, icone('cloche'), el('span', { texte: T('sharo.ev.rappel') }), choixRappel),
      ligneMenu('partager', T('sharo.ev.calendrier'), () => exporterIcs(e, s, h)),
      ...actions,
      (e.oeuvres || []).length ? [el('h2', { class: 'titre-section', texte: T('sharo.ev.oeuvres') }), el('ul', { class: 'liste' }, e.oeuvres.map((o) => el('li', { class: 'ligne-sharo' }, icone('film'), el('span', { texte: o.titre || '—' }))))] : null,
      el('h2', { class: 'titre-section', texte: T('sharo.ev.discussion') }), discussion)
    const d = await sharoAppel('messagesEvenementHub', { groupe: h.id, evenement: e.id }).catch(() => ({ messages: [] }))
    const fil = el('div', { class: 'chat-fil chat-fil--court' })
    remplir(discussion, fil, sharoEcrit() ? composeur(T('sharo.ev.discussionEcrire'), async (texte) => { await sharoAppel('envoyerMessageHub', { groupe: h.id, salon: 'general', texte, evenement: e.id }); await charger() }, false) : null)
    const msgs = d.messages || []
    fil.replaceChildren(...(msgs.length ? msgs.map((m) => bulle({ ...m, reactions: [] }, { hub: h, salon: 'general', vue: {} }, false)) : [el('p', { class: 'discret', texte: T('sharo.ev.discussionVide') })]))
  }
  SH.page = { de: moi, f: charger }
  await charger()
  $('#fiche').scrollTop = 0
}

/** Le fichier .ics d'une séance, pour le calendrier du téléphone. */
function exporterIcs(e, s, h) {
  const z = (t) => new Date(t * 1000).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  const jour = (t) => { const d = new Date(t * 1000); return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') }
  const esc = (x) => String(x || '').replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/([,;])/g, '\\$1')
  const fin = s.fin || (e.fin ? e.fin - e.debut + s.quand : s.quand + 7200)
  const l = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//EnTube//Sharo//FR', 'BEGIN:VEVENT', 'UID:' + esc(e.id + '-' + s.origine) + '@entube', 'DTSTAMP:' + z(Date.now() / 1000),
    ...(e.journee ? ['DTSTART;VALUE=DATE:' + jour(s.quand), 'DTEND;VALUE=DATE:' + jour(s.quand + 86400)] : ['DTSTART:' + z(s.quand), 'DTEND:' + z(fin)]),
    'SUMMARY:' + esc(s.titre || e.titre), ...(s.lieu || e.lieu ? ['LOCATION:' + esc(s.lieu || e.lieu)] : []), 'DESCRIPTION:' + esc([h.nom, e.description].filter(Boolean).join('\n')), 'END:VEVENT', 'END:VCALENDAR']
  const a = el('a', { href: URL.createObjectURL(new Blob([l.join('\r\n') + '\r\n'], { type: 'text/calendar' })), download: (s.titre || e.titre || 'evenement').replace(/[^\p{L}\p{N} _-]/gu, '').slice(0, 40) + '.ics' })
  document.body.append(a)
  a.click()
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove() }, 4000)
}

/** Mes rappels d'événements : gardés sur ce téléphone, jamais publiés ; dits quand l'app est ouverte. */
const RAPPELS_CLE = 'entube-sharo-rappels'
function verifierRappels() {
  const r = lireLocal(RAPPELS_CLE, {})
  const maintenant = Date.now() / 1000
  let change = false
  for (const [k, x] of Object.entries(r)) {
    if (maintenant > x.quand + 86400) { delete r[k]; change = true; continue }
    if (x.fait || maintenant < x.quand - x.min * 60) continue
    x.fait = true
    change = true
    const texte = T('sharo.ev.rappelMaintenant', { titre: x.titre, heure: heureCourte(x.quand), hub: x.hub || '' })
    etat(texte, true)
    try { if ('Notification' in window && Notification.permission === 'granted') new Notification('EnTube', { body: texte }) } catch (e) { /* pas de notification ici */ }
  }
  if (change) ecrireLocal(RAPPELS_CLE, r)
}
setInterval(verifierRappels, 30000)

/** Créer ou modifier un événement : les champs du PC, en groupes. */
const TYPES_EVENEMENT = ['projection', 'debat', 'sortie', 'festival', 'concert', 'reunion', 'autre']
const versChampDate = (t) => { const d = new Date(t * 1000); const p = (n) => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes()) }
const depuisChampDate = (v) => (v ? Math.floor(new Date(v).getTime() / 1000) : null)
function rendreFormulaireEvenement(c, h, e, jour) {
  const depart = e ? e.debut : Math.floor(new Date(jour || Date.now()).setHours(20, 30, 0, 0) / 1000)
  const champ = (attrs) => el('input', { class: 'champ', ...attrs })
  const titre = champ({ maxlength: '120', value: e ? e.titre : '', placeholder: T('sharo.ev.titre'), 'aria-label': T('sharo.ev.titre') })
  const type = el('select', { class: 'champ', 'aria-label': T('sharo.ev.categorie') }, TYPES_EVENEMENT.map((x) => el('option', { value: x, selected: (e ? e.type : 'projection') === x, texte: T('sharo.ev.type.' + x) })))
  const journee = el('input', { type: 'checkbox', checked: !!(e && e.journee) })
  const debut = champ({ type: 'datetime-local', value: versChampDate(depart), 'aria-label': T('sharo.ev.debut') })
  const fin = champ({ type: 'datetime-local', value: e && e.fin ? versChampDate(e.fin) : '', 'aria-label': T('sharo.ev.fin') })
  const repeter = el('select', { class: 'champ', 'aria-label': T('sharo.ev.repeter') }, ['', 'quotidien', 'hebdo', 'mensuel', 'annuel'].map((x) => el('option', { value: x, selected: ((e && e.recurrence && e.recurrence.freq) || '') === x, texte: T('sharo.ev.freq.' + (x || 'jamais')) })))
  const lieu = champ({ maxlength: '200', value: e ? e.lieu || '' : '', placeholder: T('sharo.ev.lieu'), 'aria-label': T('sharo.ev.lieu') })
  const visio = champ({ type: 'url', maxlength: '500', value: e ? e.visio || '' : '', placeholder: T('sharo.ev.visio'), 'aria-label': T('sharo.ev.visio') })
  const description = el('textarea', { class: 'champ', rows: '4', maxlength: '4000', placeholder: T('sharo.ev.description'), 'aria-label': T('sharo.ev.description') })
  description.value = e ? e.description || '' : ''
  let image = e ? e.image || null : null
  const imageVue = el('img', { class: 'ev-image', alt: '', hidden: !image, src: image || IMAGE_VIDE })
  const choisirImage = el('input', { type: 'file', accept: 'image/*', class: 'cache', 'aria-label': T('sharo.ev.image') })
  choisirImage.addEventListener('change', async () => {
    const f = choisirImage.files && choisirImage.files[0]
    if (!f) return
    image = await imageReduite(f).catch(() => null)
    if (!image) return etat(T('sharo.ev.imageIllisible'), false)
    imageVue.src = image
    imageVue.hidden = false
  })
  const enregistrer = el('button', { class: 'bouton bouton--plein', texte: T(e ? 'sharo.enregistrer' : 'sharo.ev.publier') })
  enregistrer.addEventListener('click', async () => {
    if (!titre.value.trim()) return etat(T('sharo.ev.titreManque'), false)
    const freq = repeter.value
    const champs = {
      titre: titre.value.trim(), type: type.value, journee: journee.checked, debut: depuisChampDate(debut.value), fin: depuisChampDate(fin.value), lieu: lieu.value.trim(), visio: visio.value.trim(), description: description.value.trim(),
      recurrence: freq ? { freq, intervalle: (e && e.recurrence && e.recurrence.intervalle) || 1, nombre: null, jusqua: null } : null, image,
    }
    if (!e || !e.fuseau) champs.fuseau = Intl.DateTimeFormat().resolvedOptions().timeZone
    const r = await gesteSharo(sharoAppel('evenementHub', e ? { groupe: h.id, action: 'modifier', evenement: e.id, champs, base: e.versions || 0 } : { groupe: h.id, action: 'creer', champs }), enregistrer)
    if (r) history.back()
  })
  remplir(c, el('h1', { class: 'titre-page', texte: T(e ? 'sharo.ev.modifier' : 'sharo.ev.nouveau') }),
    el('div', { class: 'formulaire' }, titre, type,
      el('label', { class: 'coche-ligne' }, journee, T('sharo.ev.journee')),
      el('label', { class: 'etiquette-champ', texte: T('sharo.ev.debut') }), debut, el('label', { class: 'etiquette-champ', texte: T('sharo.ev.fin') }), fin,
      el('label', { class: 'etiquette-champ', texte: T('sharo.ev.repeter') }), repeter, lieu, visio, description,
      imageVue, el('label', { class: 'bouton bouton--doux' }, choisirImage, T('sharo.ev.image')),
      enregistrer))
}
/** Une photo réduite pour voyager dans le journal du hub (12 Ko au plus, comme sur le PC). */
async function imageReduite(f) {
  const url = URL.createObjectURL(f)
  try {
    const img = await new Promise((ok, ko) => { const i = new Image(); i.onload = () => ok(i); i.onerror = ko; i.src = url })
    for (const [cote, q] of [[480, 0.7], [400, 0.6], [320, 0.55], [240, 0.5], [180, 0.45]]) {
      const k = Math.min(1, cote / Math.max(img.width, img.height))
      const cv = document.createElement('canvas')
      cv.width = Math.round(img.width * k)
      cv.height = Math.round(img.height * k)
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height)
      const d = cv.toDataURL('image/jpeg', q)
      if (d.length <= 16000) return d
    }
    return null
  } finally { URL.revokeObjectURL(url) }
}

// ── Les sondages d'un hub ──
/** Un sondage : d'un toucher, mon vote ; les résultats en barres. `apres` : quand j'ai voté, ou clos. */
function carteSondage(h, s, apres) {
  const choisis = new Set(s.monVote || [])
  const peutVoter = sharoEcrit() && !s.clos
  const total = (s.compte || []).reduce((a, b) => a + b, 0)
  const options = el('div', { class: 'options' })
  const voter = async (choix) => { if (await gesteSharo(sharoAppel('sondageHub', { groupe: h.id, action: 'voter', sondage: s.id, choix }), null, T('sharo.sond.vote'))) { surSharo(); apres() } }
  const dessiner = () => options.replaceChildren(...s.options.map((o, k) => {
    const n = s.compte ? s.compte[k] || 0 : null
    const mien = choisis.has(k)
    return el('button', { class: 'option' + (mien ? ' option--mienne' : ''), disabled: !peutVoter, 'aria-pressed': String(mien), onclick: () => {
      if (s.multiple) { mien ? choisis.delete(k) : choisis.add(k); dessiner() } else voter([k])
    } }, n !== null && total ? el('i', { class: 'option__rempli', style: 'width:' + Math.round((100 * n) / total) + '%' }) : null,
      el('span', { class: 'option__rond' }, mien ? icone('coche') : null), el('span', { class: 'option__texte', texte: o }), n !== null ? el('small', { texte: String(n) }) : null)
  }))
  dessiner()
  const regles = [s.clos ? T('sharo.sond.clos') : s.fin ? T('sharo.sond.closLe', { quand: jourCourt(s.fin) + ' ' + heureCourte(s.fin) }) : null, T(s.multiple ? 'sharo.sond.plusieurs' : 'sharo.sond.un'), s.masque ? T('sharo.sond.masque') : null, T('sharo.sond.votants', { n: s.votants || 0 })].filter(Boolean).join(' · ')
  return el('div', { class: 'carte sondage' }, el('b', { class: 'sondage__question', texte: s.question }), el('small', { class: 'discret', texte: regles }), options,
    s.compte === null ? el('p', { class: 'discret', texte: T('sharo.sond.apres') }) : null,
    peutVoter && s.multiple ? el('button', { class: 'bouton bouton--plein', texte: T('sharo.sond.voter'), onclick: () => voter([...choisis]) }) : null,
    sharoEcrit() && s.peutClore && !s.clos ? el('button', { class: 'bouton bouton--doux', texte: T('sharo.sond.clore'), onclick: (ev) => { if (confirm(T('sharo.sond.cloreConfirmer'))) gesteSharo(sharoAppel('sondageHub', { groupe: h.id, action: 'clore', sondage: s.id }), ev.currentTarget).then((x) => { if (x) { surSharo(); apres() } }) } }) : null)
}
async function rendreSondagesHub(c, h) {
  const r = await sharoAppel('sondagesHub', { groupe: h.id })
  const l = (r.sondages || []).filter((s) => !s.annule).sort((a, b) => Number(a.clos) - Number(b.clos) || b.cree - a.cree)
  remplir(c, sharoEcrit() && r.peutCreer ? el('button', { class: 'bouton bouton--doux bouton--ligne', onclick: () => ouvrirPage((p) => rendreFormulaireSondage(p, h)) }, icone('ajouter'), T('sharo.sond.nouveau')) : null,
    l.length ? l.map((s) => carteSondage(h, s, () => null)) : el('p', { class: 'discret', texte: T('sharo.sond.aucun') }))
}
function rendreFormulaireSondage(c, h) {
  const question = el('input', { class: 'champ', maxlength: '300', placeholder: T('sharo.sond.question'), 'aria-label': T('sharo.sond.question') })
  const options = el('div', { class: 'formulaire' })
  const ajouterOption = () => { if (options.children.length < 10) options.append(el('input', { class: 'champ', maxlength: '120', placeholder: T('sharo.sond.option', { n: options.children.length + 1 }), 'aria-label': T('sharo.sond.option', { n: options.children.length + 1 }) })) }
  ajouterOption(); ajouterOption()
  const multiple = el('input', { type: 'checkbox' })
  const masque = el('input', { type: 'checkbox' })
  const apres = el('input', { type: 'checkbox' })
  const cloture = el('input', { class: 'champ', type: 'datetime-local', value: versChampDate(Date.now() / 1000 + 7 * 86400), 'aria-label': T('sharo.sond.cloture') })
  const creer = el('button', { class: 'bouton bouton--plein', texte: T('sharo.sond.creer') })
  creer.addEventListener('click', async () => {
    const opts = [...options.children].map((x) => x.value.trim()).filter(Boolean)
    if (!question.value.trim() || opts.length < 2) return etat(T('sharo.sond.manque'), false)
    const r = await gesteSharo(sharoAppel('sondageHub', { groupe: h.id, action: 'creer', champs: { question: question.value.trim(), options: opts, multiple: multiple.checked, masque: masque.checked, apresCloture: apres.checked, cloture: depuisChampDate(cloture.value) || undefined } }), creer)
    if (r) history.back()
  })
  remplir(c, el('h1', { class: 'titre-page', texte: T('sharo.sond.nouveau') }), el('div', { class: 'formulaire' }, question, options,
    el('button', { class: 'bouton bouton--doux', texte: T('sharo.sond.ajouterOption'), onclick: ajouterOption }),
    el('label', { class: 'coche-ligne' }, multiple, T('sharo.sond.plusieurs')), el('label', { class: 'coche-ligne' }, masque, T('sharo.sond.masqueChoix')), el('label', { class: 'coche-ligne' }, apres, T('sharo.sond.apresChoix')),
    el('label', { class: 'etiquette-champ', texte: T('sharo.sond.cloture') }), cloture, creer))
}

// ── Les ressources d'un hub ──
const GENRES_RESSOURCE = ['guide', 'document', 'lien', 'outil', 'modele']
const ICONE_RESSOURCE = { guide: 'ressource', document: 'telecharger', lien: 'lien', outil: 'cle', modele: 'ressource' }
async function rendreRessourcesHub(c, h) {
  const r = await sharoAppel('ressourcesHub', { groupe: h.id })
  const tout = r.ressources || []
  let genre = 'tout'
  let q = ''
  const champ = el('input', { class: 'champ champ--recherche', type: 'search', placeholder: T('sharo.res.chercher'), 'aria-label': T('sharo.res.chercher') })
  const filtres = el('div', {})
  const liste = el('ul', { class: 'liste' })
  const dessiner = () => {
    const genres = ['tout', ...GENRES_RESSOURCE.filter((g) => tout.some((x) => x.genre === g))]
    filtres.replaceChildren(el('div', { class: 'puces puces--filtre' }, genres.map((g) => el('button', { class: 'puce', 'aria-selected': String(g === genre), onclick: () => { genre = g; dessiner() } }, el('span', { texte: T('sharo.res.genre.' + g) })))))
    const qa = sansAccents(q)
    const vus = tout.filter((x) => (genre === 'tout' || x.genre === genre) && (!qa || sansAccents([x.titre, x.description, ...(x.tags || [])].join(' ')).includes(qa)))
    liste.replaceChildren(...(vus.length ? vus.map((x) => el('li', {}, el('button', { class: 'ligne ligne-conv', onclick: () => ouvrirPage((p) => rendreRessource(p, h, x)) },
      el('span', { class: 'hub-vignette', style: 'background:' + teinte(x.genre) }, icone(ICONE_RESSOURCE[x.genre] || 'ressource')),
      el('span', { class: 'ligne-conv__texte' }, el('b', { texte: x.titre || '—' }), el('small', { texte: [T('sharo.res.genre.' + (x.genre || 'guide')), x.document ? x.document.nom + ' · ' + octets(x.document.octets || 0) : null, x.url ? hoteDe(x.url) : null, T('sharo.res.modifie', { pseudo: pseudoMembre(h, x.auteur), quand: quandCourt(x.modifie) })].filter(Boolean).join(' · ') }))))) : [el('li', { class: 'discret', texte: T(tout.length ? 'sharo.rien' : 'sharo.res.aucune') })]))
  }
  let minuterie
  champ.addEventListener('input', () => { clearTimeout(minuterie); minuterie = setTimeout(() => { q = champ.value.trim(); dessiner() }, 250) })
  dessiner()
  remplir(c, sharoEcrit() && r.peutCreer ? el('button', { class: 'bouton bouton--doux bouton--ligne', onclick: () => ouvrirPage((p) => rendreFormulaireRessource(p, h, null)) }, icone('ajouter'), T('sharo.res.ajouter')) : null, champ, filtres, liste)
}
const hoteDe = (u) => { try { return new URL(u).host } catch (e) { return '' } }
const pseudoMembre = (h, id) => (h.membres.find((m) => m.id === id) || {}).pseudo || '?'
function rendreRessource(c, h, x) {
  const doc = x.document
  const bouton = doc ? el('button', { class: 'bouton bouton--plein', texte: T('sharo.surMonPc') }) : null
  if (bouton) bouton.addEventListener('click', async () => {
    if (!confirm(T('destination.pc', { titre: doc.nom }))) return
    if (await gesteSharo(api('/api/v1/sharo/hub/document', { methode: 'POST', corps: { groupe: h.id, hash: doc.hash } }), bouton, T('sharo.demande'))) bouton.textContent = T('sharo.demande')
  })
  remplir(c, el('h1', { class: 'titre-page', texte: x.titre || '—' }),
    el('p', { class: 'discret', texte: [T('sharo.res.genre.' + (x.genre || 'guide')), (x.tags || []).join(', '), T('sharo.res.modifie', { pseudo: pseudoMembre(h, x.auteur), quand: quandCourt(x.modifie) }), x.versions > 1 ? T('sharo.res.versions', { n: x.versions }) : null].filter(Boolean).join(' · ') }),
    x.url ? el('a', { class: 'piece piece--large', href: x.url, target: '_blank', rel: 'noopener noreferrer' }, el('span', { class: 'piece__icone' }, icone('lien')), el('span', {}, el('b', { texte: hoteDe(x.url) || x.url }), el('small', { texte: x.url }))) : null,
    doc ? el('div', { class: 'piece piece--large' }, el('span', { class: 'piece__icone' }, icone('telecharger')), el('span', {}, el('b', { texte: doc.nom }), el('small', { texte: octets(doc.octets || 0) }))) : null,
    bouton, doc ? el('p', { class: 'discret', texte: T('sharo.res.documentAide') }) : null,
    x.description ? el('p', { class: 'texte-long', texte: x.description }) : null,
    sharoEcrit() && x.peutModifier ? [
      ligneMenu('crayon', T('sharo.res.modifier'), () => ouvrirPage((p) => rendreFormulaireRessource(p, h, x))),
      ligneMenu('corbeille', T('sharo.res.supprimer'), () => { if (confirm(T('sharo.res.supprimerConfirmer', { titre: x.titre }))) gesteSharo(sharoAppel('ressourceHub', { groupe: h.id, action: 'supprimer', ressource: x.id })).then((r) => r && history.back()) }, null, true),
    ] : null)
}
function rendreFormulaireRessource(c, h, x) {
  const titre = el('input', { class: 'champ', maxlength: '160', value: x ? x.titre : '', placeholder: T('sharo.res.titre'), 'aria-label': T('sharo.res.titre') })
  const genre = el('select', { class: 'champ', 'aria-label': T('sharo.res.genreLibelle') }, GENRES_RESSOURCE.map((g) => el('option', { value: g, selected: (x ? x.genre : 'guide') === g, texte: T('sharo.res.genre.' + g) })))
  const url = el('input', { class: 'champ', type: 'url', maxlength: '500', value: x ? x.url || '' : '', placeholder: T('sharo.res.url'), 'aria-label': T('sharo.res.url') })
  const description = el('textarea', { class: 'champ', rows: '6', maxlength: '20000', placeholder: T('sharo.res.description'), 'aria-label': T('sharo.res.description') })
  description.value = x ? x.description || '' : ''
  const tags = el('input', { class: 'champ', maxlength: '300', value: x ? (x.tags || []).join(', ') : '', placeholder: T('sharo.res.etiquettes'), 'aria-label': T('sharo.res.etiquettes') })
  const ok = el('button', { class: 'bouton bouton--plein', texte: T(x ? 'sharo.enregistrer' : 'sharo.res.ajouter') })
  ok.addEventListener('click', async () => {
    if (!titre.value.trim()) return etat(T('sharo.res.titreManque'), false)
    if (url.value.trim() && !/^https?:\/\/\S+$/.test(url.value.trim())) return etat(T('sharo.msg.lienInvalide'), false)
    const champs = { titre: titre.value.trim(), genre: genre.value, url: url.value.trim(), description: description.value.trim(), tags: tags.value.split(',').map((t) => t.trim()).filter(Boolean).slice(0, 12) }
    const r = await gesteSharo(sharoAppel('ressourceHub', x ? { groupe: h.id, action: 'modifier', ressource: x.id, champs, base: x.versions } : { groupe: h.id, action: 'creer', champs }), ok, null)
    if (r) { if (r.propose) etat(T('sharo.res.propose'), true); history.back() }
  })
  remplir(c, el('h1', { class: 'titre-page', texte: T(x ? 'sharo.res.modifier' : 'sharo.res.ajouter') }), el('div', { class: 'formulaire' }, titre, genre, url, description, tags, ok))
}

// ── Les membres d'un hub, et ses signalements (pour qui le gère) ──
async function rendreMembresEtModeration(c, h, relire) {
  const membres = el('div', {})
  const moderation = el('div', {})
  remplir(c, moderation, membres)
  rendreMembresHub(membres, h, relire)
  if (!capacites.modules.gererHubs) return
  const r = await sharoAppel('moderationHub', { groupe: h.id }).catch(() => null)
  const ouverts = ((r && r.signalements) || []).filter((s) => !s.traite)
  if (!ouverts.length) return
  remplir(moderation, el('div', { class: 'alerte-carte' }, icone('drapeau'), el('span', { texte: T('sharo.mod.aTraiter', { n: ouverts.length }) })),
    ouverts.map((s) => el('div', { class: 'carte' },
      el('small', { class: 'discret', texte: T('sharo.motif.' + s.motif) + ' · ' + T('sharo.mod.par', { pseudo: s.parPseudo || '?', quand: quandCourt(s.le) }) }),
      el('p', {}, el('b', { texte: (s.auteurMessage || '?') + ' : ' }), s.messageSupprime ? el('i', { texte: T('sharo.msg.supprime') }) : s.apercu || ''),
      el('div', { class: 'rangee-boutons' },
        !s.messageSupprime ? el('button', { class: 'bouton bouton--danger', texte: T('sharo.mod.supprimer'), onclick: (ev) => gesteSharo(sharoAppel('traiterSignalementHub', { groupe: h.id, signalement: s.id, decision: 'supprimer' }), ev.currentTarget).then((x) => x && relire()) }) : null,
        el('button', { class: 'bouton bouton--doux', texte: T('sharo.mod.classer'), onclick: (ev) => gesteSharo(sharoAppel('traiterSignalementHub', { groupe: h.id, signalement: s.id, decision: 'classer' }), ev.currentTarget).then((x) => x && relire()) })))))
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

async function rendrePartagerSharo(c, portee, pour) {
  const [e, a] = await Promise.all([api('/api/v1/sharo'), api('/api/v1/sharo/apercu?' + new URLSearchParams(portee))])
  if (!e.actif) return remplir(c, el('p', { class: 'note', texte: T('sharo.inactif') }))
  const choisis = new Set()
  const nom = portee.genre === 'album' ? portee.artiste + ' — ' + portee.album : portee.artiste
  const bouton = el('button', { class: 'bouton bouton--plein', disabled: true, texte: T('sharo.choisir') })
  const nomDe = (cle) => ((e.publics || []).find((x) => x.cle === cle) || {}).nom || '?'
  const caseDe = (p) => {
    const cb = el('input', { type: 'checkbox' })
    // Venu du profil d'un ami : il est déjà choisi.
    if (p.cle === pour) { cb.checked = true; requestAnimationFrame(() => cb.dispatchEvent(new Event('change'))) }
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
const VUES = { accueil: vueAccueil, musique: vueMusique, videos: vueVideos, sharo: vueSharo, rechercher: vueRechercher }
const ICONES_VUES = { accueil: 'accueil', musique: 'musique', videos: 'film', sharo: 'sharo', rechercher: 'rechercher' }
const defilement = {}
/**
 * Les boutons de l'en-tête (maquette v2) : ceux de la vue (⤨ dans Musique…), puis la molette (rose quand elle est
 * choisie ; la toucher ramène la navigation classique) et l'engrenage, dont la pastille dit l'état de la liaison.
 */
function actionsVue(...propres) {
  const a = $('#actionsVue')
  if (!a || !capacites) return
  const molette = navigationMolette() && !MOL.detour
  remplir(a, ...propres,
    el('button', { id: 'navMolette', class: 'tete__bouton', 'aria-label': T(molette ? 'reglages.style.' + styleNormal() : 'molette.passer'), title: T(molette ? 'reglages.style.' + styleNormal() : 'molette.passer'), 'aria-pressed': String(molette), onclick: () => (MOL.detour ? molRetour() : choisirNavigation(navigationMolette() ? styleNormal() : 'molette')) }, icone('molette')),
    el('button', { class: 'tete__bouton', 'aria-label': T('nav.reglages'), title: T('nav.reglages'), onclick: ouvrirReglages }, icone('reglages'), el('i', { id: 'pointLiaison', class: 'point-liaison', 'data-ok': String(liaisonOk) })))
}
/** Un onglet touché : sa vue ; en navigation Molette, le menu de la molette qui lui répond. */
function toucherOnglet(v) {
  if (navigationMolette() && molOnglet(v)) return
  afficher(v)
}
function afficher(v) {
  if (!VUES[v]) v = 'accueil'
  defilement[vueCourante] = window.scrollY
  vueCourante = v
  fermerPages()
  fermerFeuille()
  for (const b of $('#nav').children) b.setAttribute('aria-current', b.dataset.vue === v ? 'page' : 'false')
  $('#titreVue').textContent = T('nav.' + v)
  actionsVue()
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
  afficher('accueil')
  if (capacites.modules.sharo) verifierAlertes()
  suivreCible()
}

/** Les onglets : seulement ce que l'appareil a le droit de faire (pas de bouton qui ne mènerait nulle part). */
function construireNav() {
  const nav = $('#nav')
  const m = capacites.modules
  // Seulement ce que l'appareil a le droit de faire (pas d'onglet qui ne mènerait nulle part).
  const vues = ['accueil', m.bibliotheque && 'musique', m.bibliotheque && 'videos', m.sharo && 'sharo', m.bibliotheque && 'rechercher'].filter(Boolean)
  remplir(nav, ...vues.map((v) => el('button', { 'data-vue': v, 'aria-current': v === vueCourante ? 'page' : 'false', onclick: () => toucherOnglet(v) }, icone(ICONES_VUES[v]), el('span', { texte: T('nav.' + v) }))))
  nav.hidden = false
  $('#titreVue').textContent = T('nav.' + vueCourante)
  actionsVue()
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
  afficher(vues.includes(vueCourante) ? vueCourante : 'accueil')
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
  // Réglages ▸ Apparence (maquette v2) : clair ou sombre sur ce téléphone, sinon comme le PC.
  const mode = prefs.theme === 'clair' || prefs.theme === 'sombre' ? prefs.theme : a.mode
  if (mode === 'clair' || mode === 'sombre') racine.dataset.theme = mode
  else delete racine.dataset.theme
  const sombre = mode === 'sombre' || (mode !== 'clair' && window.matchMedia('(prefers-color-scheme: dark)').matches)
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
