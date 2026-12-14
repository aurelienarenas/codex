#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createInterface } from 'node:readline';
import { debuglog, parseArgs } from 'node:util';

const aide = `OXX · CLI Node.js 24+

Usage
  node oxx.mjs session [--loopback]
  node oxx.mjs sessions [options]
  node oxx.mjs journal --projet PROJET --session SESSION [--epoque EPOQUE --apres CURSEUR]
  node oxx.mjs demarrer --projet PROJET --session SESSION --epoque EPOQUE --texte TEXTE [--client-id UUID]
  node oxx.mjs interrompre --projet PROJET --session SESSION --epoque EPOQUE --tour TOUR
  node oxx.mjs confirmer --projet PROJET --session SESSION --epoque EPOQUE --tour TOUR --id-json ID
    (--choix-json OBJET | --choix-fichier CHEMIN)

Options communes
  --url ORIGINE       Origine du pont, ou variable OXX_URL
  --access-origine ORIGINE  HTTPS exact pour envoyer OXX_ACCESS_TOKEN à Cloudflare Access
  --access-service-origine ORIGINE  Mode agent exclusif : HTTPS exact recevant CF-Access-Client-Id
                      et CF-Access-Client-Secret, lus dans OXX_ACCESS_CLIENT_ID et
                      OXX_ACCESS_CLIENT_SECRET ou dans le fichier JSON OXX_ACCESS_SERVICE_FICHIER
  --demo              Démonstration sur http://127.0.0.1:PORT uniquement
  --delai-ms N        Délai maximal par requête, 15000 ms par défaut
  --aide, -h          Afficher cette aide

En accès authentifié, fournir le jeton via OXX_TOKEN.
Les résultats sont écrits en JSON sur la sortie standard.
La commande session lit une commande par ligne JSON. Utiliser ["connexion"],
["renouveler"] ou ["deconnexion"], puis les arguments des commandes ci-dessus.
La connexion lit OXX_IDENTIFIANT et OXX_SECRET. --loopback autorise HTTP
sur 127.0.0.1 pour la session authentifiée locale.
Un renouvellement indéterminé (délai, 5xx, réponse invalide) retire le cookie sans
nouvelle tentative : reconnecter avec ["connexion"], puis consulter le journal.
`;

const routes = {
  sessions: { chemin: '/sessions', options: [] },
  journal: { chemin: '/journal', options: ['projet', 'session', 'epoque', 'apres'] },
  demarrer: { chemin: '/tour/demarrer', succes: 'demarre',
    options: ['projet', 'session', 'epoque', 'texte', 'client-id'] },
  interrompre: { chemin: '/tour/interrompre', succes: 'interruption_demandee',
    options: ['projet', 'session', 'epoque', 'tour'] },
  confirmer: { chemin: '/confirmation', succes: 'envoyee', options: ['projet', 'session', 'epoque', 'tour', 'id-json',
    'choix-json', 'choix-fichier'] },
};
const communes = ['url', 'access-origine', 'access-service-origine', 'demo', 'delai-ms', 'aide'];
const options = Object.fromEntries([...new Set(Object.values(routes).flatMap(({ options }) => options))]
  .concat(['url', 'access-origine', 'access-service-origine', 'delai-ms']).map((nom) => [nom, { type: 'string' }]));
options.demo = { type: 'boolean' };
options.aide = { type: 'boolean', short: 'h' };
options.loopback = { type: 'boolean' };

const formatJeton = /^[A-Za-z0-9._~-]+$/u;
const formatAccess = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){2}$/u;
const formatUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const limiteCorps = 16_384;
const limiteReponse = 16 * 1024 * 1024;
const delaiParDefaut = 15_000;
const nomCookie = 'oxx_renouvellement';
const routesAuth = {
  connexion: '/auth/connexion',
  renouveler: '/auth/renouveler',
  deconnexion: '/auth/deconnexion',
};

class ErreurCLI extends Error {
  constructor(message, code = 2, statut, indetermine = false) {
    super(message);
    this.code = code;
    this.statut = statut;
    this.indetermine = indetermine;
  }
}

// Complète l'erreur précise d'un POST /auth/renouveler sans en changer le message initial ni le code.
function diagnosticRenouvellement(erreur, cloudflare) {
  if (!(erreur instanceof ErreurCLI)) return erreur;
  let complement = '';
  if (erreur.indetermine) {
    complement = ' Renouvellement indéterminé : ' + (cloudflare ? '' : 'cookie retiré, ') +
      'aucune nouvelle tentative automatique. Reconnectez explicitement le compte avec ["connexion"], ' +
      'puis consultez le journal avant toute nouvelle action.';
  } else if (cloudflare && erreur.statut >= 300 && erreur.statut < 400) {
    complement = ' Si Cloudflare Access demande une reconnexion, obtenez un nouveau jeton ' +
      'OXX_ACCESS_TOKEN, relancez la session, puis utilisez ["connexion"].';
  }
  return complement ? new ErreurCLI(erreur.message + complement, erreur.code, erreur.statut) : erreur;
}

function lireOptions(args, session = false) {
  let analyse;
  try {
    analyse = parseArgs({ args, options, allowPositionals: true, tokens: true });
  } catch {
    throw new ErreurCLI('Arguments invalides. Voir --aide.');
  }
  const { values, positionals, tokens } = analyse;
  if (!session && (values.aide || !args.length)) return {};
  const [commande] = positionals;
  const ouvrirSession = !session && commande === 'session';
  if (positionals.length !== 1 || (!ouvrirSession && !Object.hasOwn(routes, commande))) {
    throw new ErreurCLI('Commande invalide. Voir --aide.');
  }
  const permis = new Set(ouvrirSession ? ['url', 'access-origine', 'access-service-origine', 'delai-ms', 'loopback']
    : session ? routes[commande].options : [...communes, ...routes[commande].options]);
  for (const token of tokens) {
    if (token.kind === 'option' && !permis.delete(token.name)) {
      throw new ErreurCLI('Option répétée ou indisponible pour cette commande. Voir --aide.');
    }
  }
  return { commande, values };
}

function requis(values, nom) {
  const valeur = values[nom];
  if (!valeur?.trim()) throw new ErreurCLI(`Option --${nom} requise.`);
  return valeur;
}

function entier(valeur, nom, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  const nombre = Number(valeur);
  if (!/^\d+$/u.test(valeur) || !Number.isSafeInteger(nombre) || nombre < minimum || nombre > maximum) {
    throw new ErreurCLI(`Valeur invalide pour --${nom}.`);
  }
  return nombre;
}

function json(texte, erreur) {
  try { return JSON.parse(texte); }
  catch { throw new ErreurCLI(erreur); }
}

function origine(raw, demo) {
  let url;
  try {
    if (!/^https?:\/\/[^/\\?#@\s]+\/?$/u.test(raw)) throw new Error();
    url = new URL(raw);
  } catch {
    throw new ErreurCLI('Origine HTTP(S) invalide. Fournir uniquement le schéma, l’hôte et le port éventuel.');
  }
  const boucleLocale = /^http:\/\/127\.0\.0\.1(?::\d+)?\/?$/u.test(raw);
  if (demo ? !boucleLocale : !boucleLocale && url.protocol !== 'https:') {
    throw new ErreurCLI(demo ? 'La démonstration exige http://127.0.0.1:PORT.'
      : 'Un pont distant exige HTTPS. HTTP est réservé à 127.0.0.1.');
  }
  return url.origin;
}

function delaiRequete(values) {
  return values['delai-ms'] === undefined ? delaiParDefaut
    : entier(values['delai-ms'], 'delai-ms', 1, 300_000);
}

const formatServiceId = /^[A-Za-z0-9]{16,128}\.access$/u;
// Formats Cloudflare documentés : cfast_ + 48 alphanumériques (54 caractères), ou ancien 64 hexadécimaux.
// La checksum du nouveau format est vérifiée par Cloudflare, pas ici.
const formatServiceSecret = /^(?:cfast_[A-Za-z0-9]{48}|[0-9A-Fa-f]{64})$/u;
const variablesService = ['OXX_ACCESS_CLIENT_ID', 'OXX_ACCESS_CLIENT_SECRET', 'OXX_ACCESS_SERVICE_FICHIER'];

// Lit et efface au plus tôt les variables du jeton de service, avant toute validation.
function extraireEnvService() {
  const lues = Object.fromEntries(variablesService.map((nom) => [nom, process.env[nom]]));
  for (const nom of variablesService) delete process.env[nom];
  return lues;
}

async function preparerService(values, pont, env) {
  const humain = process.env.OXX_ACCESS_TOKEN;
  delete process.env.OXX_ACCESS_TOKEN;
  const origineService = origine(values['access-service-origine'], false);
  if (values.demo || values['access-origine'] !== undefined || humain !== undefined || process.env.OXX_TOKEN !== undefined ||
      process.env.OXX_IDENTIFIANT !== undefined || process.env.OXX_SECRET !== undefined) {
    throw new ErreurCLI('Le mode jeton de service est exclusif : retirer --demo, --access-origine, OXX_ACCESS_TOKEN, ' +
      'OXX_TOKEN, OXX_IDENTIFIANT et OXX_SECRET.');
  }
  if (!origineService.startsWith('https:') || origineService !== pont) {
    throw new ErreurCLI('L’origine du jeton de service doit être l’origine HTTPS exacte du pont.');
  }
  let id = env.OXX_ACCESS_CLIENT_ID;
  let secret = env.OXX_ACCESS_CLIENT_SECRET;
  const fichier = env.OXX_ACCESS_SERVICE_FICHIER;
  if (fichier !== undefined) {
    if (id !== undefined || secret !== undefined) {
      throw new ErreurCLI('Fournir le jeton de service soit par variables, soit par fichier, pas les deux.');
    }
    let contenu;
    try { contenu = await readFile(fichier, 'utf8'); }
    catch { throw new ErreurCLI('Lecture du fichier de jeton de service impossible.'); }
    if (contenu.length > 4096) throw new ErreurCLI('Fichier de jeton de service invalide.');
    let lu;
    const sansBom = contenu.charCodeAt(0) === 0xFEFF ? contenu.slice(1) : contenu;
    try { lu = JSON.parse(sansBom); } catch { lu = undefined; }
    if (!objet(lu) || Object.keys(lu).sort().join() !== 'clientId,clientSecret') {
      throw new ErreurCLI('Fichier de jeton de service invalide.');
    }
    ({ clientId: id, clientSecret: secret } = lu);
  }
  if (typeof id !== 'string' || typeof secret !== 'string' || !formatServiceId.test(id) || !formatServiceSecret.test(secret)) {
    throw new ErreurCLI('Fournir un jeton de service valide (OXX_ACCESS_CLIENT_ID et OXX_ACCESS_CLIENT_SECRET, ' +
      'ou OXX_ACCESS_SERVICE_FICHIER).');
  }
  return { type: 'service', origine: origineService, id, secret };
}

function secretsAccess(access) {
  return access ? [access.jeton, access.id, access.secret].filter(Boolean) : [];
}

function preparerAccess(values, pont) {
  if (values['access-origine'] === undefined) return undefined;
  const origineAccess = origine(values['access-origine'], false);
  if (values.demo || !origineAccess.startsWith('https:') || origineAccess !== pont) {
    throw new ErreurCLI('L’origine Cloudflare Access doit être l’origine HTTPS exacte du pont.');
  }
  const jeton = process.env.OXX_ACCESS_TOKEN;
  delete process.env.OXX_ACCESS_TOKEN;
  if (!jeton || jeton.length > 8192 || !formatAccess.test(jeton)) {
    throw new ErreurCLI('Fournir le jeton Cloudflare Access dans OXX_ACCESS_TOKEN.');
  }
  return { origine: origineAccess, jeton };
}

async function preparer(commande, values, pont, delai) {
  const cible = new URL(routes[commande].chemin, pont);
  if (commande === 'sessions') return { cible, delai };
  for (const nom of ['projet', 'session']) cible.searchParams.set(nom, requis(values, nom));
  if (commande === 'journal') {
    if (values.epoque !== undefined || values.apres !== undefined) {
      cible.searchParams.set('epoque', requis(values, 'epoque'));
      cible.searchParams.set('apres', entier(requis(values, 'apres'), 'apres'));
    }
    return { cible, delai };
  }

  const epoque = requis(values, 'epoque');
  let donnees;
  if (commande === 'demarrer') {
    const texte = requis(values, 'texte');
    const clientId = values['client-id'] ?? randomUUID();
    if (texte.length > 2000) throw new ErreurCLI('Le texte est limité à 2000 caractères.');
    if (!formatUuid.test(clientId)) throw new ErreurCLI('L’option --client-id exige un UUID.');
    donnees = { epoque, texte: texte.trim(), clientId };
  } else {
    donnees = { epoque, tour: requis(values, 'tour') };
    if (commande === 'confirmer') {
      const id = json(requis(values, 'id-json'), 'Identifiant de confirmation JSON invalide.');
      if (typeof id !== 'string' && !Number.isSafeInteger(id)) {
        throw new ErreurCLI('L’identifiant de confirmation JSON doit être une chaîne ou un entier exact.');
      }
      if ((values['choix-json'] === undefined) === (values['choix-fichier'] === undefined)) {
        throw new ErreurCLI('Fournir --choix-json ou --choix-fichier.');
      }
      let source = values['choix-json'];
      if (source === undefined) {
        const chemin = requis(values, 'choix-fichier');
        try { source = (await readFile(chemin, 'utf8')).replace(/^\uFEFF/u, ''); }
        catch { throw new ErreurCLI('Lecture du fichier de choix impossible.'); }
      }
      const choix = json(source, 'Objet JSON de choix invalide.');
      if (!objet(choix) || !Object.keys(choix).length ||
          Object.values(choix).some((libelle) => typeof libelle !== 'string' || !libelle.trim())) {
        throw new ErreurCLI('Pour chaque identifiant de question, fournir le libellé exact d’une réponse.');
      }
      Object.assign(donnees, { id, choix });
    }
  }
  const corps = JSON.stringify(donnees);
  if (Buffer.byteLength(corps) > limiteCorps) throw new ErreurCLI('Le formulaire dépasse la limite du pont.');
  return { cible, delai, corps, clientId: donnees.clientId, succes: routes[commande].succes };
}

function objet(valeur) {
  return valeur !== null && typeof valeur === 'object' && !Array.isArray(valeur);
}

function listes(resultat) {
  if (!objet(resultat) || !Array.isArray(resultat.sessions) || resultat.sessions.some((element) =>
    !objet(element) || typeof element.projet !== 'string' || !element.projet ||
    typeof element.session !== 'string' || !element.session)) {
    throw new ErreurCLI('Liste de sessions invalide.', 1);
  }
  return { sessions: resultat.sessions.map(({ projet, session, titre }) =>
    ({ projet, session, ...(typeof titre === 'string' && { titre }) })) };
}

function afficher(resultat, secrets, indent) {
  const valeurs = [...secrets].filter(Boolean).sort((a, b) => b.length - a.length);
  let sortie = JSON.stringify(resultat, null, indent);
  if (valeurs.length) {
    const motif = new RegExp(valeurs.map((valeur) => RegExp.escape(valeur)).join('|'), 'gu');
    sortie = sortie.replace(/"(?:[^"\\]|\\.)*"/gu,
      (chaine) => JSON.stringify(JSON.parse(chaine).replace(motif, '[secret masqué]')));
  }
  console.log(sortie);
}

async function appeler({ cible, jeton, access, cloudflare, renouvellement, corps, delai, clientId, succes, auth }) {
  const headers = { Accept: 'application/json' };
  if (access) {
    if (cible.protocol !== 'https:' || cible.origin !== access.origine) {
      throw new ErreurCLI('Destination refusée pour le jeton Cloudflare Access.');
    }
    if (access.type === 'service') {
      if (!access.id || !access.secret) {
        throw new ErreurCLI('Jeton de service retiré après déconnexion. Relancer la session.', 1);
      }
      headers['CF-Access-Client-Id'] = access.id;
      headers['CF-Access-Client-Secret'] = access.secret;
    } else {
      headers['CF-Access-Token'] = access.jeton;
    }
  }
  if (corps !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(corps);
  }
  if (auth || (cloudflare && corps !== undefined)) headers.Origin = cible.origin;
  if (renouvellement) headers.Cookie = nomCookie + '=' + renouvellement;
  const envoyer = cible.protocol === 'https:' ? httpsRequest : httpRequest;
  function incertain(statut) {
    const ref = clientId && [jeton, ...secretsAccess(access)].every((secret) => !secret || !clientId.includes(secret))
      ? ` Identifiant de départ ${clientId}.` : '';
    return new ErreurCLI('État de l’action incertain. Consultez le journal avant toute nouvelle action.' + ref, 3, statut);
  }

  let retour;
  try {
    retour = await new Promise((resolve, reject) => {
      const requete = envoyer(cible, {
        method: corps === undefined ? 'GET' : 'POST',
        headers, agent: false, rejectUnauthorized: true, signal: AbortSignal.timeout(delai),
      }, async (reponse) => {
        try {
          const statut = reponse.statusCode;
          if ((statut >= 300 && statut < 400) || (auth && (statut < 200 || statut >= 300))) {
            reponse.destroy();
            resolve({ statut });
            return;
          }
          if (reponse.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
            reponse.destroy();
            throw new Error();
          }
          const morceaux = [];
          let taille = 0;
          for await (const morceau of reponse) {
            taille += morceau.length;
            if (taille > limiteReponse) throw new Error();
            morceaux.push(morceau);
          }
          const resultat = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(morceaux)));
          if (!objet(resultat)) throw new Error();
          resolve({ statut, resultat, cookies: reponse.headers['set-cookie'] });
        } catch { reject(); }
      });
      if (jeton) requete.setHeader('Authorization', 'Bearer ' + jeton);
      requete.once('error', reject);
      requete.end(corps);
    });
  } catch {
    if (corps !== undefined && !auth) throw incertain();
    throw new ErreurCLI('Le pont ne répond pas avec un objet JSON exploitable.', 1, undefined, auth === 'renouveler');
  }
  const { statut, resultat, cookies } = retour;
  if (statut >= 300 && statut < 400) {
    if (corps !== undefined && !auth) throw incertain(statut);
    throw new ErreurCLI(`Redirection refusée · HTTP ${statut}.`, 1, statut);
  }
  if (auth) {
    if (statut === 401) throw new ErreurCLI('Connexion requise. Utilisez ["connexion"].', 1);
    if (statut < 200 || statut >= 300) {
      // 429, 403 et les autres refus explicites restent distincts : seuls 408 et 5xx sont indéterminés.
      throw new ErreurCLI(`Authentification refusée par le pont OXX · HTTP ${statut}.`, 1, undefined,
        auth === 'renouveler' && (statut === 408 || statut >= 500));
    }
    return { resultat, cookies };
  }
  if (statut >= 200 && statut < 300) {
    if (succes && resultat.verdict !== succes) throw incertain();
    return resultat;
  }
  if (corps !== undefined &&
      (statut < 400 || statut === 408 || statut >= 500 || resultat.verdict === 'demande_deja_traitee')) {
    throw incertain();
  }
  const verdict = typeof resultat.verdict === 'string' && /^[a-z_]{1,60}$/u.test(resultat.verdict) &&
    [jeton, ...secretsAccess(access)].every((secret) => !secret || !resultat.verdict.includes(secret)) ? ` (${resultat.verdict})` : '';
  throw new ErreurCLI(`Requête refusée par le pont OXX · HTTP ${statut}${verdict}.`, 1, statut);
}

async function lireModeCloudflare(pont, delai, access) {
  if (!access) return false;
  const { accesCloudflare } = await appeler({ cible: new URL('/configuration', pont), delai, access });
  if (accesCloudflare !== undefined && typeof accesCloudflare !== 'boolean') {
    throw new ErreurCLI('Mode Cloudflare invalide dans la configuration du pont.', 1);
  }
  return accesCloudflare === true;
}

function lireRenouvellement(cookies = []) {
  const correspondances = cookies.map((cookie) => cookie.split(';', 1)[0].trim())
    .filter((cookie) => cookie.startsWith(nomCookie + '='));
  if (!correspondances.length) return undefined;
  if (correspondances.length !== 1) return null;
  const renouvellement = correspondances[0].slice(nomCookie.length + 1);
  return formatJeton.test(renouvellement) ? renouvellement : null;
}

async function tenirSession(pont, delai, access, cloudflare) {
  const { OXX_IDENTIFIANT: identifiant, OXX_SECRET: secret } = process.env;
  let renouvellementInitial = process.env.OXX_RENOUVELLEMENT;
  const secrets = new Set([secret, renouvellementInitial, ...secretsAccess(access)]);
  let jeton;
  let renouvellement;
  let admise = false;
  const lignes = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const ligne of lignes) {
    if (!ligne.trim()) continue;
    try {
      const args = json(ligne, 'Commande JSON invalide.');
      if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
        throw new ErreurCLI('Fournir un tableau JSON d’arguments.');
      }
      const [action] = args;
      if (args.length === 1 && Object.hasOwn(routesAuth, action)) {
        if (cloudflare) {
          admise = false;
          if (action === 'deconnexion') {
            // Mode service : les deux valeurs sont oubliées, toute requête suivante est bloquée localement.
            if (access?.type === 'service') access.id = access.secret = undefined;
            afficher({ verdict: action, portee: 'locale' }, secrets);
          } else {
            const cible = new URL(routesAuth.renouveler, pont);
            try {
              const { resultat } = await appeler({ cible, delai, corps: '{}', access, auth: 'renouveler' });
              if (typeof resultat.identifiant !== 'string' || !resultat.identifiant.trim()) {
                throw new ErreurCLI('Le pont n’a pas confirmé le compte Cloudflare Access.', 1, undefined, true);
              }
            } catch (erreur) {
              throw diagnosticRenouvellement(erreur, true);
            }
            admise = true;
            afficher({ verdict: action }, secrets);
          }
          continue;
        }
        let donnees = {};
        let cookie = renouvellement;
        if (action === 'connexion') {
          if (!identifiant?.trim() || !secret) throw new ErreurCLI('Renseigner OXX_IDENTIFIANT et OXX_SECRET.');
          donnees = { identifiant, secret };
        } else {
          cookie ??= renouvellementInitial;
          if (!cookie || !formatJeton.test(cookie)) throw new ErreurCLI('Connexion requise. Utilisez ["connexion"].', 1);
        }
        const corps = JSON.stringify(donnees);
        if (Buffer.byteLength(corps) > limiteCorps) throw new ErreurCLI('Le formulaire dépasse la limite du pont.');
        jeton = undefined;
        renouvellement = undefined;
        renouvellementInitial = undefined;
        const cible = new URL(routesAuth[action], pont);
        let reponse;
        try {
          reponse = await appeler({ cible, delai, corps, access, renouvellement: cookie, auth: action });
        } catch (erreur) {
          throw diagnosticRenouvellement(erreur, false);
        }
        const { resultat, cookies } = reponse;
        if (action === 'deconnexion') {
          if (resultat.verdict !== 'deconnecte') {
            throw new ErreurCLI('Le pont n’a pas confirmé la déconnexion.', 1);
          }
        } else {
          const recu = lireRenouvellement(cookies);
          const suivant = recu === undefined && action === 'renouveler' ? cookie : recu;
          if (typeof resultat.jeton !== 'string' || !formatJeton.test(resultat.jeton) || !suivant) {
            throw diagnosticRenouvellement(new ErreurCLI('Le pont n’a pas fourni une session exploitable. ' +
              'Utilisez ["connexion"].', 1, undefined, action === 'renouveler'), false);
          }
          jeton = resultat.jeton;
          renouvellement = suivant;
          secrets.add(jeton);
          secrets.add(renouvellement);
        }
        afficher({ verdict: action }, secrets);
        continue;
      }
      const { commande, values } = lireOptions(args, true);
      const requete = await preparer(commande, values, pont, delai);
      if (cloudflare ? !admise : !jeton) throw new ErreurCLI('Connexion requise. Utilisez ["connexion"] ou ["renouveler"].', 1);
      const resultat = await appeler({ ...requete, jeton, access, cloudflare });
      afficher(commande === 'sessions' ? listes(resultat) : resultat, secrets);
    } catch (erreur) {
      if (cloudflare && (erreur.statut === 401 || (erreur.statut >= 300 && erreur.statut < 400))) admise = false;
      const code = erreur instanceof ErreurCLI ? erreur.code : 1;
      afficher({ code, erreur: erreur instanceof ErreurCLI ? erreur.message : 'Erreur CLI OXX.' }, secrets);
      process.exitCode = code;
    }
  }
}

async function main() {
  const envService = extraireEnvService();
  const { commande, values } = lireOptions(process.argv.slice(2));
  if (!commande) {
    console.log(aide);
    return;
  }
  const service = values['access-service-origine'] !== undefined;
  if (!service && Object.values(envService).some((valeur) => valeur !== undefined)) {
    throw new ErreurCLI('Jeton de service fourni sans --access-service-origine : aucun envoi.');
  }
  const pont = origine(values.url ?? process.env.OXX_URL, values.demo);
  const delai = delaiRequete(values);
  if (['http', 'https', 'net', 'tls'].some((section) => debuglog(section).enabled)) {
    throw new ErreurCLI('Désactiver les traces NODE_DEBUG du transport avant de lancer OXX.');
  }
  const access = service ? await preparerService(values, pont, envService) : preparerAccess(values, pont);
  if (commande === 'session') {
    if (pont.startsWith('http:') && !values.loopback) {
      throw new ErreurCLI('La session authentifiée exige HTTPS. Utiliser --loopback pour un pont local en HTTP.');
    }
    const modeCloudflare = await lireModeCloudflare(pont, delai, access);
    if (service && !modeCloudflare) throw new ErreurCLI('Le pont n’annonce pas Cloudflare Access : jeton de service refusé.', 1);
    await tenirSession(pont, delai, access, modeCloudflare);
    return;
  }
  const requete = await preparer(commande, values, pont, delai);
  const cloudflare = await lireModeCloudflare(pont, delai, access);
  if (service && !cloudflare) throw new ErreurCLI('Le pont n’annonce pas Cloudflare Access : jeton de service refusé.', 1);
  let jeton;
  if (values.demo) {
    const cible = new URL('/configuration', requete.cible);
    const configuration = await appeler({ cible, delai: requete.delai });
    jeton = configuration.sessionJeton;
    if (typeof jeton !== 'string' || !formatJeton.test(jeton)) {
      throw new ErreurCLI('Jeton de démonstration indisponible.', 1);
    }
    if (commande === 'sessions') {
      afficher(listes(configuration), [jeton], 2);
      return;
    }
  } else if (!cloudflare) {
    jeton = process.env.OXX_TOKEN;
    if (!jeton || !formatJeton.test(jeton)) throw new ErreurCLI('Renseigner OXX_TOKEN avant tout accès authentifié.');
  }
  const resultat = await appeler({ ...requete, jeton, access, cloudflare });
  afficher(commande === 'sessions' ? listes(resultat) : resultat, [jeton, ...secretsAccess(access)], 2);
}

try {
  await main();
} catch (erreur) {
  console.error(erreur instanceof ErreurCLI ? erreur.message : 'Erreur CLI OXX.');
  process.exitCode = erreur instanceof ErreurCLI ? erreur.code : 1;
}
