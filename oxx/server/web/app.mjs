const sessions = document.querySelector('#sessions');
const titre = document.querySelector('#session-title');
const projet = document.querySelector('#session-project');
const connexion = document.querySelector('#connexion');
const attente = document.querySelector('#placeholder');
const historiqueReconstruit = document.querySelector('#historique-reconstruit');
const journal = document.querySelector('#entries');
const journalScroll = document.querySelector('#journal-scroll');
const petitEcran = matchMedia('(max-width: 720px)');
const sidebarFils = document.querySelector('#sidebar-fils');
const navigationFils = document.querySelector('#navigation-fils');
const voletFils = document.querySelector('#volet-fils');
const ouvrirFils = document.querySelector('#ouvrir-fils');
const fermerFils = document.querySelector('#fermer-fils');
const reessayer = document.querySelector('#retry');
const moteur = document.querySelector('#tour-moteur');
const formulaireTour = document.querySelector('#tour-form');
const champTour = document.querySelector('#tour-texte');
const envoyerTour = document.querySelector('#tour-envoyer');
const arreterTour = document.querySelector('#tour-arreter');
const statutTour = document.querySelector('#tour-statut');
const retourTour = document.querySelector('#tour-retour');
const voirConfirmation = document.querySelector('#tour-confirmation');
const workspace = document.querySelector('#workspace');
const lienJournal = document.querySelector('.skip');
const panneauConnexion = document.querySelector('#auth');
const formulaireConnexion = document.querySelector('#auth-form');
const champIdentifiant = document.querySelector('#auth-identifiant');
const champSecret = document.querySelector('#auth-secret');
const boutonConnexion = document.querySelector('#auth-envoyer');
const boutonDeconnexion = document.querySelector('#auth-deconnexion');
const boutonCloudflare = document.querySelector('#auth-cloudflare');

const libellesTypes = {
  userMessage: 'Utilisateur', agentMessage: 'Agent',
  commandExecution: 'Commande', fileChange: 'Fichiers',
  mcpToolCall: 'Outil MCP', dynamicToolCall: 'Outil',
  confirmation: 'Confirmation',
};
const libellesEtats = {
  en_cours: 'En cours', termine: 'Terminé', partiel: 'Partiel',
  interrupted: 'Interrompu', failed: 'Échec', attente: 'En attente',
  envoi: 'Transmission en cours', envoi_incertain: 'Envoi incertain',
  resolue: 'Résolue', expiree: 'Expirée',
};
const libellesVerdicts = {
  envoyee: 'Réponse transmise.',
  contexte_invalide: 'Le contexte de cette demande a changé.',
  demande_indisponible: 'Cette demande n’est plus disponible.',
  choix_invalide: 'Les choix transmis ont été refusés.',
  envoi_incertain: 'La transmission de la réponse reste incertaine.',
};
const refusTour = {
  tour_actif: 'Un tour est déjà en cours. Votre message est conservé.',
  epoque_invalide: 'La session a changé. Votre message est conservé.',
  tour_inactif: 'Ce tour s’est déjà terminé.',
};
const heureLocale = new Intl.DateTimeFormat('fr-FR', { timeStyle: 'medium' });
const dateLocale = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'full', timeStyle: 'long' });

let autorite;
let accesExpire = false;
let modeTours = false;
let modeAuthentifie = false;
let accesCloudflare = false;
let identite;
let operationAuth = false;
let deconnexionEnAttente;
let verificationIdentite = false;
let sessionActive;
let amorcage = false;
let minuterie;
let repriseCatalogue;
const cartes = new Map();
const listeSessions = [];
let journalAuBas = true;

function procheDuBas() {
  return journalScroll.scrollHeight - journalScroll.scrollTop - journalScroll.clientHeight <= 48;
}

function releverPositionJournal() {
  if (!petitEcran.matches || !journalScroll.clientHeight) return;
  const haut = journalScroll.getBoundingClientRect().top;
  const ancre = [...journal.children].find((ligne) => ligne.getBoundingClientRect().bottom > haut);
  return { bas: procheDuBas(), defilement: journalScroll.scrollTop,
    cle: ancre?.dataset.cle, decalage: ancre && ancre.getBoundingClientRect().top - haut };
}

function restaurerPositionJournal(position) {
  if (!petitEcran.matches || !position) return;
  const ancre = cartes.get(position.cle)?.element;
  if (position.bas) journalScroll.scrollTop = journalScroll.scrollHeight;
  else if (ancre) {
    journalScroll.scrollTop += ancre.getBoundingClientRect().top - journalScroll.getBoundingClientRect().top - position.decalage;
  } else journalScroll.scrollTop = position.defilement;
  journalAuBas = procheDuBas();
}

function noeud(balise, texte, classe) {
  const element = document.createElement(balise);
  if (texte !== undefined) element.textContent = texte;
  if (classe) element.className = classe;
  return element;
}

function afficherConnexion(etat, texte, action = false) {
  connexion.dataset.state = etat;
  if (connexion.textContent !== texte) connexion.textContent = texte;
  reessayer.hidden = !action;
}

function urlSession(route, session) {
  const url = new URL(route, location.origin);
  url.searchParams.set('projet', session.projet);
  url.searchParams.set('session', session.session);
  return url;
}

function signalRequete(...signaux) {
  return AbortSignal.any([...signaux, AbortSignal.timeout(6000)]);
}

// Liaison de cohérence Access : le pont compare l’identité attendue et refuse un écart, sans jamais accorder de droit.
function entetesAcces(jeton, identiteAttendue) {
  return {
    ...(jeton && { Authorization: `Bearer ${jeton}` }),
    ...(accesCloudflare && identiteAttendue && { 'X-Oxx-Identite': encodeURIComponent(identiteAttendue) }),
  };
}

// Le pont a constaté que l’identité Access courante n’est plus celle du contexte : les états locaux
// (brouillons, confirmations en attente, envois incertains) restent à l’ancien compte et sont effacés.
function constaterChangementIdentite() {
  verrouillerAcces();
  arreterRepriseCatalogue();
  effacerCatalogue();
  afficherConnexion('loading', 'Compte Cloudflare modifié. Vérification…');
  void authentifier('renouveler');
}

function afficherEspace(visible) {
  if (!visible && voletFils.open) voletFils.close();
  workspace.hidden = lienJournal.hidden = !visible;
  moteur.hidden = !visible || !modeTours;
}

function posterAuth(action, corps, jeton) {
  const headers = { 'Content-Type': 'application/json' };
  if (jeton) headers.Authorization = `Bearer ${jeton}`;
  return fetch(`/auth/${action}`, {
    method: 'POST', headers, body: JSON.stringify(corps),
    credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: signalRequete(),
  });
}

function demanderConnexion(texte, action = false, changerCompte = false) {
  panneauConnexion.hidden = accesCloudflare;
  boutonCloudflare.hidden = !accesCloudflare;
  boutonCloudflare.dataset.changerCompte = String(changerCompte);
  boutonCloudflare.textContent = changerCompte ? 'Changer de compte Cloudflare' : 'Se reconnecter';
  champSecret.value = '';
  afficherConnexion('offline', texte, action);
}

function verrouillerAcces(conserverReprise = false) {
  const precedente = autorite;
  autorite = undefined;
  precedente?.controle.abort();
  const reprise = repriseCatalogue;
  arreterRepriseCatalogue();
  if (conserverReprise && reprise) repriseCatalogue = { ...reprise, minuterie: undefined, lecture: false };
  suspendreAffichage();
  afficherEspace(false);
  boutonDeconnexion.hidden = true;
}

function effacerCatalogue() {
  sessionActive = undefined;
  for (const session of listeSessions) effacerSession(session);
  listeSessions.length = 0;
  sessions.replaceChildren();
}

function cleSession({ projet, session }) {
  return JSON.stringify([projet, session]);
}

function afficherCatalogue(descriptions, projetAttendu, garderLecture = false) {
  if (!Array.isArray(descriptions) || descriptions.some((description) =>
    typeof description?.projet !== 'string' || typeof description.session !== 'string')) {
    throw new Error('Liste de sessions invalide');
  }
  const precedentes = new Map(listeSessions.map((session) => [cleSession(session), session]));
  const selection = sessionActive?.session;
  listeSessions.length = 0;
  for (const description of descriptions) {
    const cle = cleSession(description);
    const session = precedentes.get(cle) ?? creerSession(description);
    precedentes.delete(cle);
    session.titre = description.titre;
    afficherNomSession(session);
    listeSessions.push(session);
  }
  for (const session of precedentes.values()) effacerSession(session);
  sessions.replaceChildren(...listeSessions.map((session) => session.bouton));
  afficherEspace(true);
  const candidates = projetAttendu === undefined ? listeSessions : listeSessions.filter((session) => session.projet === projetAttendu);
  const cible = listeSessions.includes(selection) ? selection
    : projetAttendu === undefined || candidates.length === 1 ? candidates[0] : undefined;
  if (cible) {
    if (!garderLecture || cible !== selection) ouvrir(cible, true);
    return;
  }
  sessionActive?.controle.abort();
  clearTimeout(minuterie);
  sessionActive = undefined;
  if (projetAttendu !== undefined) {
    masquerJournal(projetAttendu, candidates.length ? 'Choisissez une session.' : 'En attente de la nouvelle session…');
    afficherConnexion('loading', 'Actualisation des sessions…', true);
  } else {
    masquerJournal(modeAuthentifie ? 'Sessions OXX' : 'Sessions du banc',
      'Aucune session disponible dans' + (modeAuthentifie ? ' votre compte.' : ' le banc.'));
    afficherConnexion('online', 'Connecté');
  }
}

function creerSession(description) {
  const session = {
    projet: description.projet, session: description.session,
    elements: new Map(), transmissions: new Map(), selection: new Map(),
    echecs: 0, versionAcces: 0, brouillon: '', envoisIncertains: new Map(), mutationTour: 0,
  };
  const bouton = noeud('button', undefined, 'session');
  bouton.type = 'button';
  bouton.dataset.testid = 'session';
  bouton.addEventListener('click', () => {
    if (voletFils.open) voletFils.close();
    ouvrir(session);
  });
  session.bouton = bouton;
  return session;
}

async function authentifier(action, corps = {}) {
  if (operationAuth || deconnexionEnAttente) return;
  operationAuth = true;
  boutonConnexion.disabled = true;
  afficherConnexion('loading', action === 'connexion' ? 'Connexion…' : 'Vérification de la connexion…');
  try {
    const reponse = await posterAuth(action, corps);
    if (reponse.status === 401) {
      demanderConnexion(action === 'connexion' ? 'Identifiant ou secret incorrect' : 'Connexion requise');
      return;
    }
    if (reponse.status === 400 && action === 'connexion') {
      demanderConnexion('Vérifiez votre identifiant et votre secret');
      return;
    }
    if (reponse.status === 403 && (await reponse.json()).verdict === 'aucun_projet') {
      arreterRepriseCatalogue();
      effacerCatalogue();
      demanderConnexion('Aucun projet autorisé', false, true);
      return;
    }
    if (reponse.status === 429) {
      demanderConnexion('Trop de tentatives. Réessayez dans quelques instants.');
      return;
    }
    if (!reponse.ok) throw new Error('Connexion indisponible');
    const { jeton, identifiant } = await reponse.json();
    if ((!accesCloudflare && (typeof jeton !== 'string' || !jeton)) || typeof identifiant !== 'string' || !identifiant) {
      throw new Error('Authentification invalide');
    }
    if (identite !== undefined && identite !== identifiant) {
      arreterRepriseCatalogue();
      effacerCatalogue();
    }
    identite = identifiant;
    champIdentifiant.value = identifiant;
    const catalogue = await fetch('/sessions', {
      headers: entetesAcces(jeton, identifiant),
      cache: 'no-store', redirect: 'error', signal: signalRequete(),
    });
    if (catalogue.status === 401) {
      demanderConnexion('Connexion requise');
      return;
    }
    if (catalogue.status === 409 && (await catalogue.json()).verdict === 'identite_modifiee') {
      arreterRepriseCatalogue();
      effacerCatalogue();
      identite = undefined;
      demanderConnexion('Le compte Cloudflare a changé pendant la vérification', true);
      return;
    }
    if (!catalogue.ok) throw new Error('Sessions indisponibles');
    const resultat = await catalogue.json();
    autorite = { jeton, identite: identifiant, controle: new AbortController() };
    if (repriseCatalogue) {
      projeterCatalogue(repriseCatalogue, resultat.sessions, false);
      void actualiserCatalogue();
    } else afficherCatalogue(resultat.sessions);
    panneauConnexion.hidden = true;
    boutonCloudflare.hidden = true;
    boutonDeconnexion.hidden = false;
  } catch {
    verrouillerAcces();
    demanderConnexion(navigator.onLine ? 'Connexion indisponible' : 'Hors ligne', true);
  } finally {
    boutonConnexion.disabled = false;
    operationAuth = false;
  }
}

async function deconnecter() {
  if (operationAuth) return;
  operationAuth = true;
  deconnexionEnAttente ??= { jeton: autorite?.jeton };
  verrouillerAcces();
  effacerCatalogue();
  panneauConnexion.hidden = true;
  champIdentifiant.value = '';
  identite = undefined;
  afficherConnexion('loading', 'Déconnexion…');
  if (accesCloudflare) {
    location.assign('/cdn-cgi/access/logout');
    return;
  }
  try {
    const reponse = await posterAuth('deconnexion', {}, deconnexionEnAttente.jeton);
    if (!reponse.ok) throw new Error('Déconnexion indisponible');
    deconnexionEnAttente = undefined;
    demanderConnexion('Déconnecté');
  } catch {
    afficherConnexion('offline', 'Déconnexion à confirmer', true);
  } finally {
    operationAuth = false;
  }
}

async function initialiser() {
  if (amorcage || autorite || accesExpire) return;
  if (!navigator.onLine) {
    afficherConnexion('offline', 'Hors ligne', true);
    return;
  }
  amorcage = true;
  afficherConnexion('loading', 'Connexion au banc…');
  try {
    const reponse = await fetch('/configuration', {
      cache: 'no-store', signal: signalRequete(),
    });
    if (!reponse.ok) throw new Error('Configuration indisponible');
    const configuration = await reponse.json();
    modeTours = configuration.tours === true;
    modeAuthentifie = configuration.authentification === true;
    accesCloudflare = modeAuthentifie && configuration.accesCloudflare === true;
    if (accesCloudflare) boutonDeconnexion.textContent = 'Déconnexion Cloudflare';
    moteur.textContent = ['Qwen4', 'Qwen4 · labo'].includes(configuration.moteur)
      ? configuration.moteur : 'Moteur simulé';
    if (modeAuthentifie) {
      afficherEspace(false);
      await authentifier('renouveler');
      return;
    }
    autorite = { jeton: configuration.sessionJeton, controle: new AbortController() };
    afficherCatalogue(configuration.sessions);
  } catch {
    autorite = undefined;
    afficherConnexion('offline', 'Connexion indisponible', true);
    attente.textContent = 'Les sessions du banc sont indisponibles.';
  } finally {
    amorcage = false;
  }
}

function afficherNomSession(session) {
  if (session.inaccessible) {
    session.bouton.textContent = 'Session inaccessible';
    return;
  }
  session.bouton.replaceChildren(noeud('span', session.titre || session.session, 'session-name'),
    noeud('span', session.projet, 'session-label'));
}

function ouvrir(session, revalidation = false) {
  if (!autorite || verificationIdentite || (!revalidation && sessionActive?.session === session)) return;
  if (sessionActive?.autorise) sessionActive.session.positionLecture = releverPositionJournal();
  if (!revalidation && repriseCatalogue) repriseCatalogue.projetSelectionne = undefined;
  clearTimeout(minuterie);
  sessionActive?.controle.abort();
  sessionActive?.session.bouton.removeAttribute('aria-current');
  // Identité Access attendue au moment où le contexte est obtenu ; confirmations et tours y restent liés.
  const contexte = { session, controle: new AbortController(), connecte: false, autorise: false,
    identite: autorite.identite };
  sessionActive = contexte;
  session.bouton.setAttribute('aria-current', 'true');
  afficherJournal(contexte);
  afficherConnexion('loading', 'Synchronisation…');
  void lire(contexte);
}

function programmerLecture(contexte, delai) {
  clearTimeout(minuterie);
  if (!document.hidden && navigator.onLine) {
    minuterie = setTimeout(() => void lire(contexte), delai);
  }
}

function effacerSession(session) {
  session.versionAcces++;
  session.inaccessible = true;
  session.historiqueReconstruit = false;
  session.epoque = undefined;
  session.curseur = undefined;
  session.elements.clear();
  session.selection.clear();
  session.transmissions.clear();
  session.brouillon = '';
  session.positionLecture = undefined;
  session.tourActif = null;
  session.moteurArrete = false;
  session.actionTour = undefined;
  session.arretDemande = undefined;
  session.attenteTour = false;
  session.envoisIncertains.clear();
  afficherNomSession(session);
}

function effacerProjet(projetRefuse) {
  repriseCatalogue?.sessionsRetirees.delete(projetRefuse);
  if (modeAuthentifie) {
    afficherCatalogue(listeSessions.filter((session) => session.projet !== projetRefuse));
    return;
  }
  for (const session of listeSessions) {
    if (session.projet === projetRefuse) effacerSession(session);
  }
  if (sessionActive?.session.projet === projetRefuse) {
    clearTimeout(minuterie);
    sessionActive.controle.abort();
    sessionActive.connecte = false;
    sessionActive.autorise = false;
    afficherConnexion('offline', 'Accès refusé', true);
    afficherJournal(sessionActive);
  }
}

function invaliderJeton() {
  if (modeAuthentifie) {
    verrouillerAcces(true);
    void authentifier('renouveler');
    return;
  }
  accesExpire = true;
  arreterRepriseCatalogue();
  autorite.controle.abort();
  autorite = undefined;
  clearTimeout(minuterie);
  sessionActive?.controle.abort();
  effacerCatalogue();
  moteur.hidden = true;
  masquerJournal('Accès expiré', 'Rouvrez le démonstrateur pour ouvrir une nouvelle session.');
  afficherConnexion('offline', 'Accès expiré');
}

function arreterRepriseCatalogue() {
  clearTimeout(repriseCatalogue?.minuterie);
  repriseCatalogue = undefined;
}

function attendreSuccesseur(session) {
  repriseCatalogue ??= { sessionsRetirees: new Map(), echecs: 0 };
  const { sessionsRetirees } = repriseCatalogue;
  const retirees = sessionsRetirees.get(session.projet) ?? new Set();
  retirees.add(session.session);
  sessionsRetirees.set(session.projet, retirees);
  repriseCatalogue.projetSelectionne = session.projet;
  afficherCatalogue(listeSessions.filter((candidate) => candidate !== session), session.projet, true);
  void actualiserCatalogue();
}

function projeterCatalogue(reprise, descriptions, garderLecture) {
  const visibles = descriptions.filter(({ projet, session }) => !reprise.sessionsRetirees.get(projet)?.has(session));
  afficherCatalogue(visibles, reprise.projetSelectionne, garderLecture);
  for (const { projet } of visibles) reprise.sessionsRetirees.delete(projet);
  reprise.echecs = 0;
  if (!reprise.sessionsRetirees.size) arreterRepriseCatalogue();
}

async function actualiserCatalogue() {
  const reprise = repriseCatalogue;
  const autoriteRequete = autorite;
  if (!reprise || reprise.lecture || !autoriteRequete || document.hidden || !navigator.onLine) return;
  clearTimeout(reprise.minuterie);
  reprise.lecture = true;
  try {
    const reponse = await fetch('/sessions', {
      headers: entetesAcces(autoriteRequete.jeton, autoriteRequete.identite), cache: 'no-store', redirect: 'error',
      signal: signalRequete(autoriteRequete.controle.signal),
    });
    if (reprise !== repriseCatalogue || autoriteRequete !== autorite) return;
    if (reponse.status === 401) {
      invaliderJeton();
      return;
    }
    if (await identiteModifiee(reponse, autoriteRequete)) return;
    if (reponse.status === 403) {
      verrouillerAcces();
      effacerCatalogue();
      demanderConnexion('Accès refusé', false, true);
      return;
    }
    if (!reponse.ok) throw new Error('Sessions indisponibles');
    const { sessions: descriptions } = await reponse.json();
    if (reprise !== repriseCatalogue || autoriteRequete !== autorite) return;
    projeterCatalogue(reprise, descriptions, true);
  } catch {
    if (reprise !== repriseCatalogue || autoriteRequete !== autorite) return;
    reprise.echecs++;
    if (!sessionActive) afficherConnexion('offline', navigator.onLine ? 'Sessions indisponibles' : 'Hors ligne', true);
  } finally {
    reprise.lecture = false;
    if (reprise === repriseCatalogue && autoriteRequete === autorite && !document.hidden && navigator.onLine) {
      reprise.minuterie = setTimeout(() => void actualiserCatalogue(), 1000 * 2 ** Math.min(reprise.echecs, 4));
    }
  }
}

// Vrai si le pont signale un écart d’identité Access ; les états de l’ancien compte sont alors effacés.
async function identiteModifiee(reponse, autoriteRequete) {
  if (!accesCloudflare || reponse.status !== 409) return false;
  const { verdict } = await reponse.clone().json().catch(() => ({}));
  if (verdict !== 'identite_modifiee') return false;
  if (autoriteRequete === autorite) constaterChangementIdentite();
  return true;
}

async function verifierAutorisation(reponse, autoriteRequete, session, versionAcces) {
  if (autoriteRequete !== autorite) return false;
  if (reponse.status === 401) {
    invaliderJeton();
    return false;
  }
  if (await identiteModifiee(reponse, autoriteRequete) || autoriteRequete !== autorite) return false;
  if (versionAcces !== session.versionAcces) return false;
  if (reponse.status === 403) {
    effacerProjet(session.projet);
    return false;
  }
  return true;
}

async function lire(contexte) {
  if (!autorite || verificationIdentite || !contexte || contexte !== sessionActive || contexte.lecture ||
      contexte.controle.signal.aborted || contexte.identite !== autorite.identite) return;
  clearTimeout(minuterie);
  if (!navigator.onLine) {
    horsLigne();
    return;
  }
  const { session, controle } = contexte;
  const autoriteRequete = autorite;
  const { versionAcces, mutationTour } = session;
  contexte.lecture = true;
  const url = urlSession('/journal', session);
  if (session.epoque !== undefined) {
    url.searchParams.set('epoque', session.epoque);
    url.searchParams.set('apres', session.curseur);
  }
  let delai = 2000;
  try {
    const reponse = await fetch(url, {
      headers: entetesAcces(autoriteRequete.jeton, contexte.identite),
      cache: 'no-store', redirect: 'error', signal: signalRequete(controle.signal, autoriteRequete.controle.signal),
    });
    if (contexte !== sessionActive || controle.signal.aborted) return;
    if (!(await verifierAutorisation(reponse, autoriteRequete, session, versionAcces))) {
      delai = undefined;
      return;
    }
    if (!reponse.ok) {
      if (reponse.status < 500) delai = undefined;
      if (reponse.status === 404) {
        const { verdict } = await reponse.json();
        if (contexte !== sessionActive || controle.signal.aborted || autoriteRequete !== autorite ||
            versionAcces !== session.versionAcces) return;
        if (verdict === 'session_inconnue') {
          attendreSuccesseur(session);
          return;
        }
      }
      throw new Error('Journal indisponible');
    }
    const resultat = await reponse.json();
    if (contexte !== sessionActive || controle.signal.aborted) return;
    if (autoriteRequete !== autorite || versionAcces !== session.versionAcces) {
      delai = undefined;
      return;
    }
    if (!['instantane', 'reprise'].includes(resultat.verdict)) throw new Error('Lecture invalide');
    if (resultat.verdict === 'instantane') {
      session.elements.clear();
      if (session.epoque !== resultat.epoque) {
        session.selection.clear();
        session.transmissions.clear();
        session.arretDemande = undefined;
        session.moteurArrete = false;
      }
    }
    for (const ligne of resultat.elements) {
      const precedente = session.elements.get(ligne.cle);
      if (!precedente || ligne.revision > precedente.revision) {
        session.elements.set(ligne.cle, ligne);
        if (ligne.type === 'confirmation' && ligne.etat !== 'attente') {
          session.selection.delete(ligne.cle);
        }
      }
    }
    session.epoque = resultat.epoque;
    session.curseur = resultat.curseur;
    session.historiqueReconstruit = resultat.historiqueReconstruit === true;
    if (modeTours) {
      session.tourActif = resultat.tourActif ?? null;
      session.moteurArrete ||= resultat.moteurArrete === true;
      if (session.arretDemande !== session.tourActif?.id) session.arretDemande = undefined;
      if (mutationTour === session.mutationTour) session.attenteTour = false;
      reconcilierEnvois(session, resultat.elements);
      if (session.tourActif) delai = 1000;
    }
    if (session.inaccessible) {
      session.inaccessible = false;
      afficherNomSession(session);
    }
    session.echecs = 0;
    contexte.connecte = navigator.onLine;
    contexte.autorise = contexte.connecte;
    if (contexte.connecte && session.moteurArrete) {
      afficherConnexion('offline', 'Moteur arrêté');
      delai = undefined;
    } else if (contexte.connecte) afficherConnexion('online', 'Connecté');
    else afficherConnexion('offline', 'Hors ligne', true);
    afficherJournal(contexte);
  } catch {
    if (contexte !== sessionActive || controle.signal.aborted || autoriteRequete !== autorite ||
        versionAcces !== session.versionAcces) return;
    contexte.connecte = false;
    contexte.autorise = false;
    if (delai !== undefined) delai = Math.min(20_000, 1000 * 2 ** Math.min(++session.echecs, 5));
    afficherConnexion('offline', navigator.onLine ? 'Connexion interrompue' : 'Hors ligne', true);
    afficherJournal(contexte);
  } finally {
    contexte.lecture = false;
    if (contexte === sessionActive && !controle.signal.aborted) {
      if (contexte.relire) {
        contexte.relire = false;
        void lire(contexte);
      } else if (delai !== undefined && !session.inaccessible) {
        programmerLecture(contexte, delai);
      }
    }
  }
}

function afficherJournal(contexte) {
  const { session } = contexte;
  if (!contexte.autorise) {
    if (session.inaccessible) masquerJournal('Session inaccessible', 'L’accès au journal de cette session est refusé.');
    else masquerJournal('Journal de conversation', 'Vérification de l’accès au journal…');
    return;
  }
  const positionAvant = session.positionLecture ?? releverPositionJournal();
  let journalModifie = Boolean(session.positionLecture);
  session.positionLecture = undefined;
  titre.textContent = session.titre || session.session;
  projet.textContent = session.projet;
  projet.hidden = false;
  journal.dataset.epoque = session.epoque ?? '';
  journal.dataset.curseur = session.curseur ?? '';
  historiqueReconstruit.hidden = !session.historiqueReconstruit;
  const lignes = [...session.elements.values()].sort((a, b) => a.position - b.position);
  attente.hidden = lignes.length > 0;
  if (!attente.hidden) attente.textContent = 'Le journal de cette session est vide.';
  for (const [cle, carte] of cartes) {
    if (!session.elements.has(cle)) {
      carte.element.remove();
      cartes.delete(cle);
      journalModifie = true;
    }
  }
  let suivant = journal.firstElementChild;
  for (const ligne of lignes) {
    let carte = cartes.get(ligne.cle);
    if (!carte || carte.revision !== ligne.revision || carte.epoque !== session.epoque) {
      journalModifie = true;
      const nouvelle = creerCarte(contexte, ligne);
      if (carte) {
        if (suivant === carte.element) suivant = nouvelle.element;
        carte.element.replaceWith(nouvelle.element);
      }
      carte = nouvelle;
      cartes.set(ligne.cle, carte);
    }
    if (carte.element !== suivant) {
      journal.insertBefore(carte.element, suivant);
      journalModifie = true;
    }
    suivant = carte.element.nextElementSibling;
    carte.actualiser?.(contexte.connecte && !session.moteurArrete);
  }
  if (modeTours) afficherTour(contexte);
  if (journalModifie) restaurerPositionJournal(positionAvant);
}

function masquerJournal(entete, message) {
  titre.textContent = entete;
  projet.textContent = '';
  projet.hidden = true;
  cartes.clear();
  journal.replaceChildren();
  delete journal.dataset.epoque;
  delete journal.dataset.curseur;
  historiqueReconstruit.hidden = true;
  attente.textContent = message;
  attente.hidden = false;
  formulaireTour.hidden = true;
  champTour.value = '';
  statutTour.textContent = '';
  retourTour.textContent = '';
  envoyerTour.disabled = true;
  arreterTour.disabled = true;
  arreterTour.hidden = true;
  voirConfirmation.hidden = true;
}

// Confirmations ouvertes du tour actif, dans l'ordre du journal, dont la carte est
// affichée et encore actionnable (mêmes conditions que le formulaire de la carte).
function confirmationsEnAttente({ session, connecte, autorise }) {
  const tour = session.tourActif?.id;
  if (!autorise || !connecte || session.moteurArrete || session.inaccessible ||
      session.epoque === undefined || tour === undefined || tour === null) return [];
  return [...session.elements.values()]
    .filter((ligne) => ligne.type === 'confirmation' && ligne.etat === 'attente' &&
      String(ligne.tour) === String(tour))
    .sort((a, b) => a.position - b.position)
    .filter((ligne) => {
      const transmission = session.transmissions.get(ligne.cle);
      return !(transmission?.encours || transmission?.verdict === 'envoyee' || transmission?.incertaine) &&
        cartes.get(ligne.cle)?.element.isConnected;
    });
}

function brouillonIncertain(session) {
  const texte = session.brouillon.trim();
  return [...session.envoisIncertains.values()].some((action) => action.texte === texte);
}

function afficherTour(contexte) {
  const { session, connecte, autorise } = contexte;
  if (!autorise) return;
  formulaireTour.hidden = false;
  if (champTour.value !== session.brouillon) champTour.value = session.brouillon;
  const { actionTour, tourActif } = session;
  const arretEnCours = Boolean(tourActif && (
    session.arretDemande === tourActif.id ||
    (actionTour?.type === 'interrompre' && actionTour.encours) ||
    ['interruption_demandee', 'interrupting', 'stopping'].includes(tourActif.statut)
  ));
  const disponible = connecte && !session.inaccessible && !session.moteurArrete && session.epoque !== undefined &&
    !session.attenteTour && !actionTour?.encours;
  const incertain = brouillonIncertain(session);
  envoyerTour.disabled = !disponible || Boolean(tourActif) ||
    !session.brouillon.trim() || incertain || session.brouillon.length > 2000;
  arreterTour.hidden = !tourActif;
  arreterTour.disabled = !disponible || arretEnCours;
  const enAttente = arretEnCours ? [] : confirmationsEnAttente(contexte);
  const libelleVoir = enAttente.length > 1 ? `Voir la confirmation (1 sur ${enAttente.length})` : 'Voir la confirmation';
  voirConfirmation.hidden = enAttente.length === 0;
  if (voirConfirmation.textContent !== libelleVoir) voirConfirmation.textContent = libelleVoir;
  const statut = arretEnCours ? 'Arrêt demandé'
    : tourActif ? (enAttente.length ? 'Tour en cours · réponse attendue' : 'Tour en cours') : '';
  if (statutTour.textContent !== statut) statutTour.textContent = statut;
  let message = actionTour?.message ?? '';
  if (incertain) message = 'L’envoi de ce message reste à vérifier dans le journal.';
  if (message === statut) message = '';
  if (retourTour.textContent !== message) retourTour.textContent = message;
}

function reconcilierEnvois(session, lignes) {
  if (session.envoisIncertains.size === 0) return;
  for (const ligne of lignes) {
    if (ligne.type !== 'userMessage') continue;
    const action = session.envoisIncertains.get(ligne.clientId);
    if (!action) continue;
    session.envoisIncertains.delete(ligne.clientId);
    if (session.brouillon.trim() === action.texte) session.brouillon = '';
    action.message = 'Message envoyé.';
  }
}

async function modifierTour(contexte, type, corps) {
  const autoriteRequete = autorite;
  if (!autoriteRequete || verificationIdentite || !contexte.autorise || contexte.identite !== autoriteRequete.identite) return;
  const { session } = contexte;
  const { versionAcces, epoque } = session;
  const demarrage = type === 'demarrer';
  const action = {
    type, encours: true, texte: corps.texte,
    message: demarrage ? 'Envoi du message…' : 'Demande d’arrêt…',
  };
  session.actionTour = action;
  afficherTour(contexte);
  try {
    const reponse = await fetch(urlSession(`/tour/${type}`, session), {
      method: 'POST',
      headers: { ...entetesAcces(autoriteRequete.jeton, contexte.identite), 'Content-Type': 'application/json' },
      body: JSON.stringify({ epoque, ...corps }),
      signal: signalRequete(autoriteRequete.controle.signal),
    });
    if (!(await verifierAutorisation(reponse, autoriteRequete, session, versionAcces))) {
      if (modeAuthentifie && reponse.status === 401) {
        action.message = demarrage ? 'Message refusé. Votre brouillon est conservé.' : 'La demande d’arrêt a été refusée.';
      } else if (modeAuthentifie && autoriteRequete !== autorite) {
        throw new Error('Résultat du tour indisponible');
      }
      return;
    }
    const { verdict } = await reponse.json();
    if (versionAcces !== session.versionAcces) return;
    if (autoriteRequete !== autorite) throw new Error('Résultat du tour indisponible');
    if (verdict === 'moteur_arrete') {
      session.moteurArrete = true;
      action.message = 'Moteur arrêté.';
      return;
    }
    if (reponse.status >= 500 && !['tour_refuse', 'interruption_refusee'].includes(verdict)) {
      throw new Error('Résultat du tour indisponible');
    }
    if (verdict === 'demande_deja_traitee') throw new Error('Action déjà traitée');
    if (demarrage && reponse.ok && verdict === 'demarre') {
      if (session.brouillon.trim() === corps.texte) session.brouillon = '';
      action.message = 'Message envoyé.';
    } else if (!demarrage && ((reponse.ok && verdict === 'interruption_demandee') ||
        verdict === 'interruption_deja_demandee')) {
      if (session.epoque === epoque) session.arretDemande = corps.tour;
      action.message = 'Arrêt demandé.';
    } else if (!reponse.ok) {
      action.message = refusTour[verdict] ??
        (demarrage ? 'Message refusé. Votre brouillon est conservé.' : 'La demande d’arrêt a été refusée.');
    } else {
      throw new Error('Verdict du tour inattendu');
    }
  } catch {
    if (versionAcces !== session.versionAcces) return;
    if (demarrage) {
      action.message = 'L’envoi du message reste à vérifier dans le journal.';
      session.envoisIncertains.set(corps.clientId, action);
      reconcilierEnvois(session, session.elements.values());
    } else {
      action.message = 'Le résultat de la demande d’arrêt est inconnu.';
      if (session.epoque === epoque) session.arretDemande = corps.tour;
    }
  } finally {
    action.encours = false;
    if (versionAcces === session.versionAcces) {
      session.mutationTour++;
      session.attenteTour = true;
      if (sessionActive?.session === session) {
        afficherTour(sessionActive);
        synchroniser();
      }
    }
  }
}

champTour.addEventListener('input', () => {
  if (!sessionActive?.autorise) return;
  sessionActive.session.brouillon = champTour.value;
  afficherTour(sessionActive);
});
champTour.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
    event.preventDefault();
    if (!envoyerTour.disabled) formulaireTour.requestSubmit();
  }
});
formulaireTour.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!sessionActive || envoyerTour.disabled || !modeTours || !navigator.onLine) return;
  const texte = sessionActive.session.brouillon.trim();
  void modifierTour(sessionActive, 'demarrer', { texte, clientId: crypto.randomUUID() });
});
voirConfirmation.addEventListener('click', () => {
  if (!sessionActive || voirConfirmation.hidden || !modeTours || !navigator.onLine) return;
  const [ligne] = confirmationsEnAttente(sessionActive);
  const element = ligne && cartes.get(ligne.cle)?.element;
  if (!element) return;
  const controle = element.querySelector('input:not(:disabled), button:not(:disabled)');
  (controle ?? element).scrollIntoView({ block: controle ? 'center' : 'nearest', inline: 'nearest' });
  controle?.focus({ preventScroll: true });
});
arreterTour.addEventListener('click', () => {
  const tour = sessionActive?.session.tourActif?.id;
  if (!tour || arreterTour.disabled || !modeTours || !navigator.onLine) return;
  void modifierTour(sessionActive, 'interrompre', { tour });
});

function creerCarte(contexte, ligne) {
  const element = noeud('li', undefined, 'entry');
  element.dataset.type = ligne.type;
  element.dataset.cle = ligne.cle;
  element.dataset.position = ligne.position;
  element.dataset.revision = ligne.revision;
  const date = new Date(ligne.heure ?? NaN);
  const position = Number.isFinite(date.getTime())
    ? noeud('time', heureLocale.format(date), 'entry-position')
    : noeud('span', '—', 'entry-position');
  if (position.tagName === 'TIME') {
    position.dateTime = date.toISOString();
    position.title = dateLocale.format(date);
  } else {
    position.setAttribute('aria-label', 'Heure indisponible');
  }
  const article = noeud('article', undefined, 'entry-card');
  const entete = noeud('div', undefined, 'entry-header');
  const type = libellesTypes[ligne.type] ?? ligne.type;
  entete.append(noeud('h2', type, 'entry-type'));
  // Classement natif : seulement pour un agentMessage dont classement et attestation concordent.
  const complete = ligne.type === 'agentMessage' && ligne.classementNatif === 'complete' && ligne.finaleAttestee === true;
  const partielle = ligne.type === 'agentMessage' && ligne.classementNatif === 'partielle' && ligne.finaleAttestee === false;
  const etat = noeud('span', complete ? 'Réponse complète' : partielle ? 'Réponse partielle'
    : libellesEtats[ligne.etat] ?? ligne.etat, 'entry-state');
  etat.dataset.state = complete ? 'termine' : partielle ? 'partiel' : ligne.etat;
  entete.append(etat);
  article.append(entete);
  if (ligne.titre) article.append(noeud('p', ligne.titre, 'entry-title'));
  if (ligne.texte) {
    const message = ['userMessage', 'agentMessage'].includes(ligne.type);
    article.append(noeud(message ? 'p' : 'pre', ligne.texte, message ? 'entry-text' : 'entry-output'));
  }
  const carte = { element, revision: ligne.revision, epoque: contexte.session.epoque };
  if (ligne.type === 'confirmation') {
    article.dataset.testid = 'confirmation';
    const formulaire = creerConfirmation(contexte, ligne);
    article.append(formulaire.element);
    carte.actualiser = formulaire.actualiser;
  }
  element.append(position, article);
  return carte;
}

function creerConfirmation(contexte, ligne) {
  const { session } = contexte;
  const epoqueDemande = session.epoque;
  const formulaire = noeud('form', undefined, 'confirmation');
  const choix = session.selection.get(ligne.cle) ?? new Map();
  if (ligne.etat === 'attente') session.selection.set(ligne.cle, choix);
  const questions = ligne.etat === 'attente' ? ligne.questions : [];
  const groupes = questions.map((question, index) => {
    const groupe = noeud('fieldset');
    groupe.append(noeud('legend', question.question));
    const options = noeud('div', undefined, 'options');
    for (const option of question.options) {
      const label = noeud('label', undefined, 'option');
      const bouton = noeud('input');
      bouton.type = 'radio';
      bouton.name = `question-${index}`;
      bouton.value = option.label;
      bouton.required = true;
      bouton.checked = choix.get(question.id) === option.label;
      bouton.addEventListener('change', () => {
        choix.set(question.id, option.label);
        actualiser(contexte.connecte);
      });
      const description = noeud('span', undefined, 'option-description');
      description.append(noeud('strong', option.label));
      if (option.description) description.append(noeud('small', option.description));
      label.append(bouton, description);
      options.append(label);
    }
    groupe.append(options);
    formulaire.append(groupe);
    return groupe;
  });
  const actions = noeud('div', undefined, 'confirmation-actions');
  const envoyer = noeud('button', 'Envoyer la réponse', 'send');
  envoyer.type = 'submit';
  const retour = noeud('p', undefined, 'confirmation-feedback');
  retour.setAttribute('role', 'status');
  actions.append(envoyer, retour);
  formulaire.append(actions);

  function actualiser(connecte) {
    const transmission = session.transmissions.get(ligne.cle);
    const demandeOuverte = ligne.etat === 'attente';
    const occupe = transmission?.encours || transmission?.verdict === 'envoyee' || transmission?.incertaine;
    for (const groupe of groupes) groupe.disabled = !demandeOuverte || !connecte || occupe;
    envoyer.hidden = !demandeOuverte;
    envoyer.disabled = !connecte || occupe || choix.size < groupes.length;
    let texte = transmission?.message ?? '';
    if (demandeOuverte && !connecte && !transmission?.encours) {
      texte = 'La réponse pourra être envoyée après synchronisation.';
    }
    if (retour.textContent !== texte) retour.textContent = texte;
  }

  formulaire.addEventListener('submit', (event) => {
    event.preventDefault();
    if (contexte !== sessionActive || !contexte.autorise || contexte.identite !== autorite?.identite ||
        session.epoque !== epoqueDemande ||
        session.elements.get(ligne.cle)?.revision !== ligne.revision || envoyer.disabled) return;
    void confirmer(contexte, ligne, epoqueDemande, Object.fromEntries(choix));
  });
  return { element: formulaire, actualiser };
}

async function confirmer(contexte, ligne, epoqueDemande, choix) {
  const autoriteRequete = autorite;
  if (!autoriteRequete || verificationIdentite || !contexte.autorise || contexte.identite !== autoriteRequete.identite) return;
  const { session } = contexte;
  const { versionAcces } = session;
  const transmission = { encours: true, message: 'Envoi de la réponse…' };
  session.transmissions.set(ligne.cle, transmission);
  afficherJournal(contexte);
  try {
    const reponse = await fetch(urlSession('/confirmation', session), {
      method: 'POST',
      headers: { ...entetesAcces(autoriteRequete.jeton, contexte.identite), 'Content-Type': 'application/json' },
      body: JSON.stringify({ epoque: epoqueDemande, tour: ligne.tour, id: ligne.id, choix }),
      signal: signalRequete(autoriteRequete.controle.signal),
    });
    if (!(await verifierAutorisation(reponse, autoriteRequete, session, versionAcces))) {
      if (modeAuthentifie && reponse.status === 401) {
        transmission.message = 'La réponse a été refusée.';
      } else if (modeAuthentifie && autoriteRequete !== autorite) {
        throw new Error('Résultat de la réponse indisponible');
      }
      return;
    }
    const resultat = await reponse.json();
    if (versionAcces !== session.versionAcces) return;
    if (autoriteRequete !== autorite) throw new Error('Résultat de la réponse indisponible');
    transmission.verdict = resultat.verdict;
    transmission.message = libellesVerdicts[resultat.verdict] ?? 'La réponse a été refusée.';
  } catch {
    if (versionAcces === session.versionAcces) {
      transmission.message = 'Impossible de vérifier l’envoi de la réponse.';
      transmission.incertaine = modeAuthentifie;
    }
  } finally {
    transmission.encours = false;
    const actif = sessionActive;
    if (actif?.session === session && versionAcces === session.versionAcces && autorite) {
      actif.connecte = false;
      afficherJournal(actif);
      if (actif.lecture) actif.relire = true;
      else void lire(actif);
    }
  }
}

function suspendreAffichage() {
  clearTimeout(minuterie);
  clearTimeout(repriseCatalogue?.minuterie);
  if (sessionActive) {
    if (sessionActive.autorise) sessionActive.session.positionLecture = releverPositionJournal();
    sessionActive.controle.abort();
    sessionActive.connecte = false;
    sessionActive.autorise = false;
    afficherJournal(sessionActive);
  }
}

function horsLigne() {
  if (accesExpire) return;
  suspendreAffichage();
  afficherConnexion('offline', 'Hors ligne', true);
}

function synchroniser() {
  if (sessionActive?.lecture) sessionActive.relire = true;
  else void lire(sessionActive);
}

function reprendreAffichage() {
  if (sessionActive) ouvrir(sessionActive.session, true);
  else if (repriseCatalogue) afficherConnexion('loading', 'Actualisation des sessions…', true);
  else afficherConnexion('online', 'Connecté');
  void actualiserCatalogue();
}

// Cloudflare : la session Access a pu être renouvelée avec une autre identité dans le même onglet.
// L’affichage reste suspendu jusqu’à ce que /auth/renouveler confirme l’identité du contexte.
async function verifierIdentiteAvantReprise() {
  const autoriteRequete = autorite;
  if (!autoriteRequete || verificationIdentite || operationAuth || document.hidden || !navigator.onLine) return;
  verificationIdentite = true;
  suspendreAffichage();
  afficherConnexion('loading', 'Vérification du compte…');
  let statut;
  let identifiant;
  try {
    const reponse = await posterAuth('renouveler', {});
    statut = reponse.status;
    if (reponse.ok) ({ identifiant } = await reponse.json());
  } catch {
    statut = undefined;
  } finally {
    verificationIdentite = false;
  }
  if (autoriteRequete !== autorite) return;
  if (statut === 200 && typeof identifiant === 'string' && identifiant) {
    // Même compte : renouvellement transparent, brouillons et lecture conservés.
    if (identifiant === autoriteRequete.identite) reprendreAffichage();
    else constaterChangementIdentite();
    return;
  }
  if (statut === 401 || statut === 403) {
    verrouillerAcces(true);
    void authentifier('renouveler');
    return;
  }
  afficherConnexion('offline', navigator.onLine ? 'Vérification du compte impossible' : 'Hors ligne', true);
}

function revalider() {
  if (autorite && accesCloudflare) {
    void verifierIdentiteAvantReprise();
  } else if (autorite) {
    if (sessionActive) ouvrir(sessionActive.session, true);
    void actualiserCatalogue();
  } else if (deconnexionEnAttente) {
    if (navigator.onLine) void deconnecter();
  } else if (modeAuthentifie) {
    if (panneauConnexion.hidden && navigator.onLine) void authentifier('renouveler');
  } else {
    void initialiser();
  }
}

formulaireConnexion.addEventListener('submit', (event) => {
  event.preventDefault();
  if (operationAuth || !navigator.onLine) return;
  const corps = { identifiant: champIdentifiant.value, secret: champSecret.value };
  champSecret.value = '';
  void authentifier('connexion', corps);
});
ouvrirFils.addEventListener('click', () => {
  if (!petitEcran.matches || voletFils.open) return;
  voletFils.append(navigationFils);
  voletFils.showModal();
  ouvrirFils.setAttribute('aria-expanded', 'true');
});
fermerFils.addEventListener('click', () => voletFils.close());
voletFils.addEventListener('close', () => {
  if (voletFils.open) return;
  sidebarFils.append(navigationFils);
  ouvrirFils.setAttribute('aria-expanded', 'false');
  if (petitEcran.matches && !workspace.hidden) ouvrirFils.focus({ preventScroll: true });
});
function actualiserEcran() {
  journalScroll.tabIndex = petitEcran.matches ? 0 : -1;
  if (!petitEcran.matches && voletFils.open) voletFils.close();
}
petitEcran.addEventListener('change', actualiserEcran);
actualiserEcran();
journalScroll.addEventListener('scroll', () => { journalAuBas = procheDuBas(); }, { passive: true });
new ResizeObserver(() => {
  if (petitEcran.matches && journalAuBas && journalScroll.clientHeight) journalScroll.scrollTop = journalScroll.scrollHeight;
}).observe(journalScroll);
boutonDeconnexion.addEventListener('click', () => void deconnecter());
boutonCloudflare.addEventListener('click', () => {
  if (boutonCloudflare.dataset.changerCompte === 'true') location.assign('/cdn-cgi/access/logout');
  else location.reload();
});
reessayer.addEventListener('click', () => {
  if (modeAuthentifie && !autorite && !deconnexionEnAttente && navigator.onLine) void authentifier('renouveler');
  else revalider();
});
window.addEventListener('offline', horsLigne);
window.addEventListener('online', revalider);
window.addEventListener('pagehide', suspendreAffichage);
window.addEventListener('pageshow', (event) => { if (event.persisted) revalider(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) suspendreAffichage();
  else revalider();
});
void initialiser();
