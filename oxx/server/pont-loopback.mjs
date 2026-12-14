import { once } from 'node:events';
import { createServer } from 'node:http';
import { formeIdentifiantService } from './acces-cloudflare.mjs';
import { creerJournalConversation } from './journal-conversation.mjs';
import { rapprocherConfirmationNative } from './projection-confirmation-native-labo.mjs';

const hote = '127.0.0.1';
const tailleMaximale = 16_384;
const routesDemo = new Set(['/', '/app.mjs', '/style.css', '/configuration']);
const routesAuth = new Set(['/auth/connexion', '/auth/renouveler', '/auth/deconnexion']);
const etatsDisponibilite = new Set(['pret', 'occupe', 'indisponible', 'inconnu']);
const statutConfirmation = {
  envoyee: 200,
  contexte_invalide: 409,
  demande_indisponible: 409,
  choix_invalide: 400,
  envoi_refuse: 409,
  envoi_incertain: 502,
};

function terminer(reponse, statut, corps, cookie) {
  reponse.writeHead(statut, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(cookie ? { 'Set-Cookie': cookie } : {}),
  });
  reponse.end(JSON.stringify(corps));
}

function refuser(reponse, statut, verdict) {
  terminer(reponse, statut, { verdict });
}

async function lireJson(requete, reponse) {
  if (requete.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    refuser(reponse, 415, 'type_invalide');
    return;
  }

  let taille = 0;
  const morceaux = [];
  for await (const morceau of requete.iterator({ destroyOnReturn: false })) {
    taille += morceau.length;
    if (taille > tailleMaximale) {
      requete.resume();
      refuser(reponse, 413, 'corps_trop_grand');
      return;
    }
    morceaux.push(morceau);
  }

  try {
    const corps = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(morceaux)));
    if (corps && typeof corps === 'object' && !Array.isArray(corps)) return corps;
  } catch {
  }
  refuser(reponse, 400, 'corps_invalide');
}

function cleSession(projet, session) {
  return JSON.stringify([projet, session]);
}

function chaineRenseignee(valeur) {
  return typeof valeur === 'string' && valeur.length > 0 && valeur.trim() === valeur;
}

// Liaison Web de cohérence : identité Access attendue par le contexte du navigateur (en-tête facultatif).
// Elle sert uniquement à refuser une requête dont l’identité signée courante diffère ; elle n’accorde,
// n’étend ni ne remplace aucun droit. Absente (CLI, Windows), le comportement reste inchangé.
const enteteIdentiteAttendue = 'x-oxx-identite';
// encodeURIComponent produit au plus 9 caractères par unité UTF-16 (BMP sur 3 octets) : 128 unités → 1152.
const tailleMaxIdentiteEncodee = 128 * 9;
function lireIdentiteAttendue(requete) {
  const valeurs = requete.headersDistinct[enteteIdentiteAttendue];
  if (valeurs === undefined) return { presente: false };
  if (valeurs.length === 1 && valeurs[0].length <= tailleMaxIdentiteEncodee) {
    try {
      const valeur = decodeURIComponent(valeurs[0]);
      if (chaineRenseignee(valeur) && valeur.length <= 128 && !/\p{C}/u.test(valeur)) return { presente: true, valeur };
    } catch { /* Encodage invalide : refus ci-dessous. */ }
  }
  return { presente: true, invalide: true };
}

// Association explicite adresse → identité → périmètre. Une adresse et une identité désignent un seul compte.
// Les messages d’erreur ne citent jamais l’adresse ni l’identifiant.
const formeEmailAccess = /^[^\s@\p{C}]+@[^\s@\p{C}.]+(?:\.[^\s@\p{C}.]+)+$/u;
export function indexerComptesCloudflare(comptes) {
  if (!Array.isArray(comptes) || comptes.length === 0) throw new TypeError('Comptes Cloudflare Access invalides.');
  const index = new Map();
  const adresses = new Set();
  const identifiants = new Set();
  for (const compte of comptes) {
    const cles = compte && typeof compte === 'object' && !Array.isArray(compte) ? Object.keys(compte).sort() : [];
    const { email, identifiant, projets } = cles.join(',') === 'email,identifiant,projets' ? compte : {};
    if (typeof email !== 'string' || email.length > 254 || !formeEmailAccess.test(email) ||
        adresses.has(email.toLowerCase()) || !chaineRenseignee(identifiant) || identifiant.length > 128 ||
        /\p{C}/u.test(identifiant) || identifiants.has(identifiant) || !Array.isArray(projets) ||
        !projets.every(chaineRenseignee) || new Set(projets).size !== projets.length) {
      throw new TypeError('Compte Cloudflare Access invalide ou ambigu.');
    }
    adresses.add(email.toLowerCase());
    identifiants.add(identifiant);
    index.set(email, { identifiant, projets: new Map(projets.map((projet) => [projet, {}])) });
  }
  return index;
}

// Identités de service Access (Service Tokens) : au plus une par canal, trois au total, indexées par le Client ID
// signé dans common_name. Index distinct des comptes e-mail : aucun identifiant OXX commun, aucune fusion.
// Les messages d’erreur ne citent ni Client ID ni identifiant.
export const canauxServicesAccess = Object.freeze(['cli', 'windows', 'navigateur']);
const maxProjetsService = 64;
const clesService = new Set(['canal', 'clientId', 'identifiant', 'projets', 'revoque']);
export function indexerServicesCloudflare(services, { identifiantsReserves = new Set() } = {}) {
  if (!Array.isArray(services) || services.length === 0 || services.length > canauxServicesAccess.length) {
    throw new TypeError('Services Cloudflare Access invalides.');
  }
  const index = new Map();
  const canaux = new Set();
  const clients = new Set();
  const identifiants = new Set();
  for (const service of services) {
    const cles = service && typeof service === 'object' && !Array.isArray(service) &&
      Object.getPrototypeOf(service) === Object.prototype ? Object.keys(service) : [];
    const { canal, clientId, identifiant, projets, revoque = false } =
      service && cles.every((cle) => clesService.has(cle)) ? service : {};
    if (!canauxServicesAccess.includes(canal) || canaux.has(canal) ||
        typeof clientId !== 'string' || !formeIdentifiantService.test(clientId) || clients.has(clientId.toLowerCase()) ||
        !chaineRenseignee(identifiant) || identifiant.length > 128 || /\p{C}/u.test(identifiant) ||
        identifiants.has(identifiant) || identifiantsReserves.has(identifiant) ||
        !Array.isArray(projets) || projets.length > maxProjetsService ||
        !projets.every((projet) => chaineRenseignee(projet) && projet.length <= 128) ||
        new Set(projets).size !== projets.length || typeof revoque !== 'boolean') {
      throw new TypeError('Service Cloudflare Access invalide ou ambigu.');
    }
    canaux.add(canal);
    clients.add(clientId.toLowerCase());
    identifiants.add(identifiant);
    index.set(clientId, { service: true, canal, identifiant, revoque,
      projets: new Map(projets.map((projet) => [projet, {}])) });
  }
  return index;
}

export async function demarrerPontLoopback({
  envoyer, ressourcesDemo = new Map(), tours, maintenant = () => performance.now(),
  authentification, origineHttps, accesCloudflare, moteur,
  attesterFinalesLocales = false, preuveFinaleDurable = false, port = 0, sondeDisponibilite,
  lireLiaisonFilsLabo, preparerConfirmationLabo, preuveNativeStricte = false, verifierPreuveNative,
} = {}) {
  if (typeof envoyer !== 'function') throw new TypeError('Dispatch de confirmation requis.');
  // Opt-in de laboratoire : journaux stricts classés par le seul registre, jamais par une attestation locale.
  if (typeof preuveNativeStricte !== 'boolean' ||
      (preuveNativeStricte && (typeof verifierPreuveNative !== 'function' || attesterFinalesLocales ||
        preuveFinaleDurable || port !== 0 || accesCloudflare !== undefined)) ||
      (!preuveNativeStricte && verifierPreuveNative !== undefined)) {
    throw new TypeError('La preuve native stricte exige un pont de laboratoire éphémère et le seul vérificateur du registre.');
  }
  if (sondeDisponibilite !== undefined && typeof sondeDisponibilite !== 'function') {
    throw new TypeError('Sonde de disponibilité invalide.');
  }
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new TypeError('Port du pont invalide.');
  if (lireLiaisonFilsLabo !== undefined &&
      (typeof lireLiaisonFilsLabo !== 'function' || port !== 0 || origineHttps !== undefined)) {
    throw new TypeError('La liaison des fils exige un pont de laboratoire local sur un port éphémère.');
  }
  if (preparerConfirmationLabo !== undefined &&
      (typeof preparerConfirmationLabo !== 'function' || !lireLiaisonFilsLabo)) {
    throw new TypeError('La préparation de confirmation exige une liaison des fils de laboratoire.');
  }
  const externe = origineHttps && new URL(origineHttps);
  if (externe && (!authentification || externe.protocol !== 'https:' || externe.origin !== origineHttps)) {
    throw new TypeError('Origine HTTPS authentifiée requise.');
  }
  if (accesCloudflare !== undefined && (!externe || typeof accesCloudflare?.verifier !== 'function')) {
    throw new TypeError('Cloudflare Access exige une origine HTTPS authentifiée et un vérificateur.');
  }
  const verifierCloudflare = accesCloudflare?.verifier;
  const comptesCloudflare = accesCloudflare && indexerComptesCloudflare(accesCloudflare.comptes);
  const servicesCloudflare = accesCloudflare?.services === undefined ? new Map()
    : indexerServicesCloudflare(accesCloudflare.services,
      { identifiantsReserves: new Set([...comptesCloudflare.values()].map(({ identifiant }) => identifiant)) });
  const journaliserAcces = accesCloudflare?.journaliser;
  if (journaliserAcces !== undefined && typeof journaliserAcces !== 'function') {
    throw new TypeError('Journal des accès Cloudflare invalide.');
  }
  // Étiquette de journal par réponse publique : nature, canal et identifiant OXX seulement.
  const etiquettesAcces = new WeakMap();
  const droits = new Map();
  const sessions = new Map();
  let fermeture;

  function filVisible(projet, session, lire = lireLiaisonFilsLabo) {
    if (!lire) return true;
    const liaison = lire(projet);
    return liaison?.etat === 'actif' && liaison.projet === projet && liaison.fil === session;
  }

  function autoriser({ jeton, projet, dureeMs, expiration }) {
    if (fermeture) throw new Error('Pont fermé.');
    if (typeof jeton !== 'string' || !/^[A-Za-z0-9._~-]+$/.test(jeton) || typeof projet !== 'string' || !projet) {
      throw new TypeError('Jeton et projet requis.');
    }
    if (dureeMs !== undefined && (expiration !== undefined || !Number.isSafeInteger(dureeMs) || dureeMs <= 0)) {
      throw new TypeError('Durée du droit invalide.');
    }
    if (expiration !== undefined && !Number.isFinite(expiration)) throw new TypeError('Expiration du droit invalide.');
    if (!droits.has(jeton)) droits.set(jeton, new Map());
    const projets = droits.get(jeton);
    const echeance = expiration ?? (dureeMs === undefined ? Infinity : maintenant() + dureeMs);
    if (!projets.has(projet)) projets.set(projet, { expiration: echeance });
  }

  function revoquer({ jeton, projet }) {
    const projets = droits.get(jeton);
    projets?.delete(projet);
    if (projets?.size === 0) droits.delete(jeton);
  }

  function projetsActifs(jeton) {
    const projets = droits.get(jeton);
    if (!projets) return;
    const instant = maintenant();
    for (const [projet, { expiration }] of projets) {
      if (instant >= expiration) projets.delete(projet);
    }
    if (projets.size === 0) {
      droits.delete(jeton);
      return;
    }
    return projets;
  }

  function ouvrirSession({ projet, session, titre, epoque, profondeur, fichierEcrivable, preuveConfirmationCopieLabo }) {
    if (fermeture) throw new Error('Pont fermé.');
    if (typeof projet !== 'string' || !projet) throw new TypeError('Projet requis.');
    const { epoqueOrigine, lire: lirePreuve, tour: tourPreuve } = preuveConfirmationCopieLabo ?? {};
    if (preuveConfirmationCopieLabo !== undefined && (!lireLiaisonFilsLabo || typeof lirePreuve !== 'function' ||
        !chaineRenseignee(epoqueOrigine) || epoqueOrigine === epoque ||
        (tourPreuve !== undefined && !chaineRenseignee(tourPreuve)))) {
      throw new TypeError('La preuve sur copie exige un pont de laboratoire, une époque antérieure et un tour valide s’il est précisé.');
    }
    const cle = cleSession(projet, session);
    const ancienne = sessions.get(cle);
    const epoques = ancienne?.epoques ?? new Set();
    if (epoques.has(epoque)) throw new Error('Époque déjà utilisée pour cette session.');
    const journal = creerJournalConversation(session, epoque, profondeur, {
      attesterFinalesLocales, preuveFinaleDurable, fichierEcrivable,
      ...(preuveNativeStricte && { preuveNativeStricte, verifierPreuveNative }),
      refuserModification: (tour, trame) => envoyer({ projet, session, epoque, tour }, trame),
    });
    ancienne?.journal.clore();
    epoques.add(epoque);
    sessions.set(cle, { projet, session, titre, journal, epoques, epoque, lirePreuve, epoqueOrigine, tourPreuve });
    return journal;
  }

  function verifierDroits(reponse, projets, projet) {
    if (!projets) {
      refuser(reponse, 401, 'authentification_requise');
      return false;
    }
    if (!projets.has(projet)) {
      refuser(reponse, 403, 'projet_interdit');
      return false;
    }
    return projets.get(projet);
  }

  async function lireIdentiteCloudflare(requete) {
    const preuve = await verifierCloudflare(requete);
    if (!preuve) return;
    const { assertion, email, sujet, service, expiration } = preuve;
    if (!chaineRenseignee(assertion) || !Number.isFinite(expiration) || expiration <= Date.now()) return;
    // Exactement une forme : humaine (e-mail + sujet) ou service (Client ID signé). Jamais les deux.
    if (service === undefined && typeof email === 'string' && /^[^\s@]+@[^\s@]+$/u.test(email) && chaineRenseignee(sujet)) {
      return { assertion, email, sujet, expiration };
    }
    if (email === undefined && sujet === undefined && typeof service === 'string' && formeIdentifiantService.test(service)) {
      return { assertion, service, expiration };
    }
  }

  function compteCloudflare(identite) {
    if (!identite) return;
    return identite.service === undefined ? comptesCloudflare.get(identite.email) : servicesCloudflare.get(identite.service);
  }

  // Recoupe après lecture du corps et avant tout effet : même assertion signée, même compte, compte non révoqué.
  async function confirmerIdentiteCloudflare(requete, reponse, identite, compte) {
    const actuelle = await lireIdentiteCloudflare(requete);
    if (!actuelle || identite.expiration <= Date.now()) {
      refuser(reponse, 401, 'authentification_requise');
      return false;
    }
    if (actuelle.assertion !== identite.assertion || actuelle.email !== identite.email ||
        actuelle.sujet !== identite.sujet || actuelle.service !== identite.service ||
        actuelle.expiration !== identite.expiration || compteCloudflare(actuelle) !== compte) {
      refuser(reponse, 409, 'autorisation_modifiee');
      return false;
    }
    if (compte?.revoque) {
      refuser(reponse, 403, 'acces_revoque');
      return false;
    }
    return true;
  }

  function revoquerServiceAccess(identifiant) {
    for (const service of servicesCloudflare.values()) {
      if (service.identifiant === identifiant) {
        service.revoque = true;
        return true;
      }
    }
    return false;
  }

  async function traiter(requete, reponse) {
    const autorite = `${hote}:${serveur.address().port}`;
    const origineLocale = `http://${autorite}`;
    const { host: autoriteRecue, origin: origineRecue } = requete.headers;
    const hoteExterne = Boolean(externe && autoriteRecue === externe.host);
    const publique = Boolean(verifierCloudflare && hoteExterne);
    const origine = hoteExterne ? externe.origin : origineLocale;
    if ((autoriteRecue !== autorite && !hoteExterne) || (verifierCloudflare &&
        (requete.headersDistinct.host?.length !== 1 || requete.headersDistinct.origin?.length > 1)) ||
        (origineRecue !== undefined && origineRecue !== origine &&
          (verifierCloudflare || origineRecue !== externe?.origin))) {
      return refuser(reponse, 403, 'origine_interdite');
    }
    if (!requete.url.startsWith('/') || requete.url.startsWith('//')) {
      return refuser(reponse, 400, 'cible_invalide');
    }
    const cible = new URL(requete.url, origine);
    if (cible.origin !== origine) return refuser(reponse, 400, 'cible_invalide');
    if (cible.pathname === '/disponibilite') {
      if (hoteExterne || requete.method !== 'GET' || !sondeDisponibilite ||
          (origineRecue !== undefined && origineRecue !== origineLocale)) {
        return refuser(reponse, 404, 'route_inconnue');
      }
      let disponibilite;
      try { disponibilite = await sondeDisponibilite(); }
      catch {}
      const { lecture, tours: etat } = disponibilite ?? {};
      if (typeof lecture !== 'boolean' || !etatsDisponibilite.has(etat)) {
        return terminer(reponse, 200, { service: 'oxx', version: 1, lecture: false, tours: 'inconnu' });
      }
      return terminer(reponse, 200, { service: 'oxx', version: 1, lecture, tours: etat });
    }
    const identite = publique ? await lireIdentiteCloudflare(requete) : undefined;
    const compte = compteCloudflare(identite);
    if (publique) {
      etiquettesAcces.set(reponse, {
        nature: !identite ? 'anonyme' : identite.service === undefined ? 'humain' : 'service',
        canal: compte?.canal ?? null, identifiant: compte?.identifiant ?? null,
        methode: requete.method, route: cible.pathname.slice(0, 128),
      });
    }
    if (publique && !identite) return refuser(reponse, 401, 'authentification_requise');
    if (publique && compte?.revoque) return refuser(reponse, 403, 'acces_revoque');
    const projetsDuCompte = () => (compte && !compte.revoque ? compte.projets : undefined);
    // Refus seulement : une identité attendue conforme ne dispense d’aucun contrôle de droit qui suit.
    const identiteLieeRefusee = () => {
      if (!publique) return false;
      const attendue = lireIdentiteAttendue(requete);
      if (!attendue.presente) return false;
      if (attendue.invalide) refuser(reponse, 400, 'identite_invalide');
      else if (attendue.valeur !== compte?.identifiant) refuser(reponse, 409, 'identite_modifiee');
      else return false;
      return true;
    };
    if (authentification && requete.method === 'GET' && cible.pathname === '/configuration') {
      return terminer(reponse, 200, { authentification: true, tours: Boolean(tours),
        ...(moteur && { moteur }), ...(publique && { accesCloudflare: true }) });
    }
    const demandeAuth = authentification && routesAuth.has(cible.pathname);
    if (requete.method === 'POST' && (publique || demandeAuth) && (origineRecue === undefined ||
        (requete.headers['sec-fetch-site'] !== undefined && requete.headers['sec-fetch-site'] !== 'same-origin'))) {
      return refuser(reponse, 403, 'origine_interdite');
    }
    if (requete.method === 'POST' && demandeAuth) {
      if (publique && cible.pathname !== '/auth/renouveler') return refuser(reponse, 404, 'route_inconnue');
      if (requete.headers.expect?.toLowerCase() === '100-continue') reponse.writeContinue();
      const corps = await lireJson(requete, reponse);
      if (!corps) return;
      if (cible.pathname !== '/auth/connexion' && Object.keys(corps).length !== 0) {
        return refuser(reponse, 400, 'corps_invalide');
      }
      if (publique) {
        if (!(await confirmerIdentiteCloudflare(requete, reponse, identite, compte))) return;
        if (!projetsDuCompte()?.size) return refuser(reponse, 403, 'aucun_projet');
        return terminer(reponse, 200, { identifiant: compte.identifiant });
      }
      const resultat = await authentification.traiter(cible.pathname, corps, requete.headers.cookie);
      return terminer(reponse, resultat.statut ?? 200, resultat.corps, resultat.cookie);
    }
    const ressource = requete.method === 'GET' && routesDemo.has(cible.pathname) && ressourcesDemo.get(cible.pathname);
    if (ressource) {
      reponse.writeHead(200, {
        'Content-Type': ressource.type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; "
          + "connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
      });
      reponse.end(ressource.corps);
      return;
    }
    const jeton = !publique && /^Bearer ([A-Za-z0-9._~-]+)$/i.exec(requete.headers.authorization ?? '')?.[1];
    const projetsCourants = () => publique ? projetsDuCompte() : projetsActifs(jeton);
    if (requete.method === 'GET' && cible.pathname === '/sessions') {
      if (identiteLieeRefusee()) return;
      if (publique && !projetsDuCompte()?.size) return refuser(reponse, 403, 'aucun_projet');
      const projets = projetsCourants();
      if (!projets) return refuser(reponse, 401, 'authentification_requise');
      const liaisons = lireLiaisonFilsLabo && new Map([...projets.keys()].map((projet) =>
        [projet, lireLiaisonFilsLabo(projet)]));
      const lireLiaisonListe = liaisons?.get.bind(liaisons);
      const visibles = [...sessions.values()]
        .filter(({ projet, session }) => projets.has(projet) && filVisible(projet, session, lireLiaisonListe))
        .map(({ projet, session, titre }) => ({ projet, session, titre: titre ?? session }));
      return terminer(reponse, 200, { sessions: visibles });
    }
    const lecture = requete.method === 'GET' && cible.pathname === '/journal';
    const confirmation = requete.method === 'POST' && cible.pathname === '/confirmation';
    const demarrage = tours && requete.method === 'POST' && cible.pathname === '/tour/demarrer';
    const interruption = tours && requete.method === 'POST' && cible.pathname === '/tour/interrompre';
    if (!lecture && !confirmation && !demarrage && !interruption) return refuser(reponse, 404, 'route_inconnue');
    // Avant le corps : confirmerIdentiteCloudflare garantit ensuite la même assertion, donc le même compte.
    if (identiteLieeRefusee()) return;

    const parametres = cible.searchParams;
    const projet = parametres.get('projet');
    const session = parametres.get('session');
    if (!projet || !session || parametres.getAll('projet').length !== 1 ||
        parametres.getAll('session').length !== 1) {
      return refuser(reponse, 400, 'cible_invalide');
    }
    if (publique && !projetsDuCompte()?.size) return refuser(reponse, 403, 'aucun_projet');
    const autorisation = verifierDroits(reponse, projetsCourants(), projet);
    if (!autorisation) return;

    const cle = cleSession(projet, session);
    if (lecture) {
      const active = sessions.get(cle);
      if (!active || !filVisible(projet, session)) return refuser(reponse, 404, 'session_inconnue');
      const { journal, epoque, lirePreuve, epoqueOrigine, tourPreuve } = active;
      if (lirePreuve) {
        const ancrage = journal.ancrageConfirmationRestauree(tourPreuve);
        if (!ancrage) return terminer(reponse, 200, journal.lire({ session }));
        const { tour, position } = ancrage;
        const lireLiaisonCourante = () => {
          const liaison = lireLiaisonFilsLabo(projet);
          if (sessions.get(cle) === active && filVisible(projet, session, () => liaison)) return liaison;
        };
        const revision = lireLiaisonCourante()?.revision;
        let portee;
        let preuve;
        if (Number.isSafeInteger(revision) && revision > 0) {
          portee = Object.freeze({ projet, session, epoque, epoqueOrigine, revision, tour });
          let lectureActive = true;
          const peutLire = () => lectureActive && !fermeture && !reponse.destroyed &&
            projetsCourants()?.get(projet) === autorisation && lireLiaisonCourante()?.revision === revision;
          try { preuve = await lirePreuve(portee, peutLire); }
          catch { /* La lecture ordinaire reste disponible si la copie manque. */ }
          finally { lectureActive = false; }
        }
        if (fermeture || reponse.destroyed) return;
        const actuelle = verifierDroits(reponse, projetsCourants(), projet);
        if (!actuelle) return;
        if (actuelle !== autorisation) return refuser(reponse, 409, 'autorisation_modifiee');
        const liaison = lireLiaisonCourante();
        if (!liaison) return refuser(reponse, 404, 'session_inconnue');
        let clePreuve;
        if (preuve && revision === liaison.revision && journal.ancrageConfirmationRestauree(tourPreuve) === ancrage) {
          try { clePreuve = rapprocherConfirmationNative(portee, preuve); }
          catch { /* La lecture ordinaire reste disponible si la copie est invalide. */ }
        }
        const instantane = journal.lire({ session });
        // Un instantané complet efface une projection devenue indisponible sur la copie.
        if (clePreuve) {
          const index = instantane.elements.findIndex((ligne) => ligne.position > position);
          instantane.elements.splice(index < 0 ? instantane.elements.length : index, 0,
            { ...ancrage, cle: clePreuve, heure: null, type: 'confirmation', etat: 'resolue',
              statutTour: 'interrupted', preuveConfirmation: 'trace_native' });
        }
        return terminer(reponse, 200, instantane);
      }
      const apres = parametres.get('apres');
      const position = /^\d+$/.test(apres ?? '') ? Number(apres) : undefined;
      return terminer(reponse, 200, journal.lire({ session, epoque: parametres.get('epoque'), apres: position }));
    }

    const sessionAvantCorps = publique ? sessions.get(cle) : undefined;
    if (requete.headers.expect?.toLowerCase() === '100-continue') reponse.writeContinue();
    const corps = await lireJson(requete, reponse);
    if (!corps) return;
    if (publique && !(await confirmerIdentiteCloudflare(requete, reponse, identite, compte))) return;
    const autorisationActuelle = verifierDroits(reponse, projetsCourants(), projet);
    if (!autorisationActuelle) return;
    if (autorisationActuelle !== autorisation) {
      return refuser(reponse, 409, 'autorisation_modifiee');
    }
    const active = sessions.get(cle);
    if (!active || !filVisible(projet, session)) return refuser(reponse, 404, 'session_inconnue');
    if (publique && active !== sessionAvantCorps) return refuser(reponse, 409, 'epoque_invalide');
    const autoriseSession = () => (!publique || (!fermeture && identite.expiration > Date.now())) &&
      projetsCourants()?.get(projet) === autorisation && sessions.get(cle) === active;
    const autorise = () => autoriseSession() && filVisible(projet, session);
    const { epoque, tour, id, choix, texte, clientId } = corps;
    if (typeof epoque !== 'string') return refuser(reponse, 400, 'corps_invalide');
    if (demarrage || interruption) {
      if (epoque !== active.epoque) return refuser(reponse, 409, 'epoque_invalide');
      const contexte = { projet, session, epoque, autorise };
      if (demarrage) {
        if (Object.keys(corps).length !== 3 || typeof texte !== 'string' || !texte.trim() || texte.length > 2000 ||
            typeof clientId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(clientId)) {
          return refuser(reponse, 400, 'corps_invalide');
        }
        const resultat = await tours.demarrer(contexte, { texte: texte.trim(), clientId });
        return terminer(reponse, resultat.statut, resultat.corps);
      }
      if (Object.keys(corps).length !== 2 || typeof tour !== 'string') return refuser(reponse, 400, 'corps_invalide');
      const resultat = await tours.interrompre(contexte, tour);
      return terminer(reponse, resultat.statut, resultat.corps);
    }
    if (typeof tour !== 'string' || !(typeof id === 'string' || Number.isSafeInteger(id)) ||
        Object.keys(corps).length !== 4 || !Object.hasOwn(corps, 'choix')) {
      return refuser(reponse, 400, 'corps_invalide');
    }
    if (publique && !autorise()) return refuser(reponse, 401, 'authentification_requise');
    let preparerRemise;
    if (preparerConfirmationLabo) {
      const contexte = { projet, session, epoque, tour };
      const revision = lireLiaisonFilsLabo(projet)?.revision;
      preparerRemise = (remettre) => preparerConfirmationLabo({ ...contexte, revision }, () => remettre(() => {
        if (fermeture || reponse.destroyed || !Number.isSafeInteger(revision) || revision < 1 || !autoriseSession()) return false;
        // Le contrôle et la remise n’ont pas d’attente JS entre eux. La liaison et l’IPC restent distincts.
        const liaison = lireLiaisonFilsLabo(projet);
        return liaison?.etat === 'actif' && liaison.projet === projet && liaison.fil === session && liaison.revision === revision;
      }));
    }
    const resultat = await active.journal.repondre({ session, epoque, tour, id, choix },
      (trame) => envoyer({ projet, session, epoque, tour }, trame), preparerRemise);
    terminer(reponse, statutConfirmation[resultat.verdict], resultat);
  }

  function traiterHttp(requete, reponse) {
    if (journaliserAcces) {
      reponse.once('finish', () => {
        const etiquette = etiquettesAcces.get(reponse);
        if (!etiquette) return;
        try { journaliserAcces(Object.freeze({ ...etiquette, statut: reponse.statusCode })); }
        catch { /* Le journal ne modifie jamais la réponse. */ }
      });
    }
    traiter(requete, reponse).catch(() => {
      if (reponse.destroyed) return;
      if (reponse.headersSent) reponse.destroy();
      else refuser(reponse, 500, 'erreur_interne');
    });
  }
  const serveur = createServer(traiterHttp);
  serveur.on('checkContinue', traiterHttp);
  authentification?.lier({ autoriser, revoquer });
  serveur.listen({ host: hote, port });
  try { await once(serveur, 'listening'); }
  catch (erreur) {
    authentification?.fermer();
    throw erreur;
  }

  function fermer() {
    if (fermeture) return fermeture;
    authentification?.fermer();
    droits.clear();
    for (const { journal } of sessions.values()) journal.clore();
    fermeture = new Promise((resolve, reject) => {
      serveur.close((erreur) => erreur ? reject(erreur) : resolve());
      serveur.closeAllConnections();
    });
    return fermeture;
  }

  return { url: `http://${hote}:${serveur.address().port}`, autoriser, revoquer, ouvrirSession, fermer,
    revoquerServiceAccess };
}
