import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const deriver = promisify(scrypt);
const coutDerivation = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const nomCookie = 'oxx_renouvellement';
const formatJeton = /^[A-Za-z0-9_-]{43}$/u;
const formatIdentifiant = /^[A-Za-z0-9_.@-]{1,100}$/u;
const secretValide = (secret) => typeof secret === 'string' && secret.length >= 16 && secret.length <= 256;
const jetonAleatoire = () => randomBytes(32).toString('base64url');

function lireCookie(entete = '') {
  const valeurs = entete.split(';').map((partie) => partie.trim())
    .filter((partie) => partie.startsWith(nomCookie + '='));
  const valeur = valeurs[0]?.slice(nomCookie.length + 1);
  return valeurs.length === 1 && formatJeton.test(valeur ?? '') ? valeur : undefined;
}

function cookie(valeur, dureeMs) {
  return `${nomCookie}=${valeur}; Path=/auth; HttpOnly; Secure; SameSite=Strict; Max-Age=${Math.ceil(dureeMs / 1000)}`;
}

function projetsValides(projets) {
  if (!Array.isArray(projets) || projets.some((projet) => typeof projet !== 'string' || !projet)) {
    throw new TypeError('Projets du compte invalides.');
  }
  return new Set(projets);
}

export async function creerAuthentification({
  comptes, dureeAccesMs = 5 * 60_000, dureeConnexionMs = 4 * 60 * 60_000,
  maintenant = () => performance.now(),
} = {}) {
  if (!Number.isSafeInteger(dureeAccesMs) || !Number.isSafeInteger(dureeConnexionMs) ||
      dureeAccesMs < 1 || dureeConnexionMs < dureeAccesMs) throw new TypeError('Durées de connexion invalides.');
  const identites = new Map();
  for (const { identifiant, secret, projets } of comptes ?? []) {
    if (typeof identifiant !== 'string' || !formatIdentifiant.test(identifiant) ||
        !secretValide(secret) || identites.has(identifiant)) throw new TypeError('Compte OXX invalide.');
    const sel = randomBytes(16);
    identites.set(identifiant, { identifiant, sel, preuve: await deriver(secret, sel, 32, coutDerivation),
      projets: projetsValides(projets) });
  }
  if (!identites.size) throw new TypeError('Au moins un compte authentifié est requis.');
  const compteInconnu = { sel: randomBytes(16), preuve: randomBytes(32) };
  const connexions = new Map();
  let minuteur;
  let liaisons;
  let essais = [];
  let verificationEnCours = false;
  let fermee = false;

  function retirerAcces(connexion) {
    if (!connexion.acces) return;
    for (const projet of connexion.compte.projets) liaisons.revoquer({ jeton: connexion.acces.jeton, projet });
    connexion.acces = undefined;
  }

  function supprimer(cle, connexion) {
    retirerAcces(connexion);
    connexions.delete(cle);
  }

  function purger(instant) {
    for (const [cle, connexion] of connexions) {
      if (instant >= connexion.expiration) supprimer(cle, connexion);
    }
  }

  function modifierProjets(identifiant, projets) {
    const compte = identites.get(identifiant);
    if (!compte || fermee) throw new Error('Compte indisponible.');
    const nouveaux = projetsValides(projets);
    for (const connexion of connexions.values()) {
      if (connexion.compte === compte) retirerAcces(connexion);
    }
    compte.projets = nouveaux;
  }

  function acces(connexion, instant) {
    if (!connexion.acces || instant >= connexion.acces.expiration) {
      retirerAcces(connexion);
      const jeton = jetonAleatoire();
      const expiration = Math.min(instant + dureeAccesMs, connexion.expiration);
      for (const projet of connexion.compte.projets) liaisons.autoriser({ jeton, projet, expiration });
      connexion.acces = { jeton, expiration };
    }
    return { jeton: connexion.acces.jeton, identifiant: connexion.compte.identifiant };
  }

  async function traiter(route, corps, enteteCookie) {
    const instant = maintenant();
    purger(instant);
    const cle = lireCookie(enteteCookie);
    const connexion = connexions.get(cle);
    if (route === '/auth/deconnexion') {
      if (connexion) supprimer(cle, connexion);
      return { corps: { verdict: 'deconnecte' }, cookie: cookie('', 0) };
    }
    if (route === '/auth/renouveler') {
      if (!connexion) return { statut: 401, corps: { verdict: 'connexion_requise' } };
      if (!connexion.compte.projets.size) return { statut: 403, corps: { verdict: 'aucun_projet' } };
      return { corps: acces(connexion, instant) };
    }
    const { identifiant, secret } = corps;
    if (Object.keys(corps).length !== 2 || typeof identifiant !== 'string' ||
        !formatIdentifiant.test(identifiant) || !secretValide(secret)) {
      return { statut: 400, corps: { verdict: 'connexion_invalide' } };
    }
    essais = essais.filter((essai) => instant - essai < 60_000);
    if (verificationEnCours || essais.length >= 8) return { statut: 429, corps: { verdict: 'connexion_differee' } };
    essais.push(instant);
    verificationEnCours = true;
    const compte = identites.get(identifiant);
    const { sel, preuve } = compte ?? compteInconnu;
    try {
      const resultat = await deriver(secret, sel, 32, coutDerivation);
      if (!timingSafeEqual(resultat, preuve) || !compte || fermee) {
        return { statut: 401, corps: { verdict: 'connexion_invalide' } };
      }
      const debut = maintenant();
      purger(debut);
      if (connexion && connexions.get(cle) !== connexion) {
        return { statut: 409, corps: { verdict: 'connexion_modifiee' } };
      }
      if (!compte.projets.size) return { statut: 403, corps: { verdict: 'aucun_projet' } };
      if (connexions.has(cle)) supprimer(cle, connexions.get(cle));
      if (connexions.size >= 64) return { statut: 429, corps: { verdict: 'connexion_differee' } };
      const renouvellement = jetonAleatoire();
      const nouvelle = { compte, expiration: debut + dureeConnexionMs };
      connexions.set(renouvellement, nouvelle);
      return { corps: acces(nouvelle, debut), cookie: cookie(renouvellement, dureeConnexionMs) };
    } finally {
      verificationEnCours = false;
    }
  }

  return {
    lier(pont) {
      if (liaisons || fermee) throw new Error('Authentification déjà raccordée.');
      liaisons = pont;
      minuteur = setInterval(() => purger(maintenant()), 60_000).unref();
    },
    traiter,
    modifierProjets,
    fermer() {
      fermee = true;
      clearInterval(minuteur);
      connexions.clear();
    },
  };
}
