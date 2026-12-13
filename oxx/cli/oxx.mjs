#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { debuglog, parseArgs } from 'node:util';

const aide = `OXX · CLI Node.js 24+

Usage
  node oxx.mjs sessions [options]
  node oxx.mjs journal --projet PROJET --session SESSION [--epoque EPOQUE --apres CURSEUR]
  node oxx.mjs demarrer --projet PROJET --session SESSION --epoque EPOQUE --texte TEXTE [--client-id UUID]
  node oxx.mjs interrompre --projet PROJET --session SESSION --epoque EPOQUE --tour TOUR
  node oxx.mjs confirmer --projet PROJET --session SESSION --epoque EPOQUE --tour TOUR --id-json ID
    (--choix-json OBJET | --choix-fichier CHEMIN)

Options communes
  --url ORIGINE       Origine du pont, ou variable OXX_URL
  --demo              Démonstration sur http://127.0.0.1:PORT uniquement
  --delai-ms N        Délai maximal par requête, 15000 ms par défaut
  --aide, -h          Afficher cette aide

En accès authentifié, fournir le jeton via OXX_TOKEN.
Les résultats sont écrits en JSON sur la sortie standard.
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
const communes = ['url', 'demo', 'delai-ms', 'aide'];
const options = Object.fromEntries([...new Set(Object.values(routes).flatMap(({ options }) => options))]
  .concat(['url', 'delai-ms']).map((nom) => [nom, { type: 'string' }]));
options.demo = { type: 'boolean' };
options.aide = { type: 'boolean', short: 'h' };

const formatJeton = /^[A-Za-z0-9._~-]+$/u;
const formatUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const limiteCorps = 16_384;
const limiteReponse = 16 * 1024 * 1024;
const delaiParDefaut = 15_000;

class ErreurCLI extends Error {
  constructor(message, code = 2) {
    super(message);
    this.code = code;
  }
}

function lireOptions() {
  let analyse;
  try {
    analyse = parseArgs({ options, allowPositionals: true, tokens: true });
  } catch {
    throw new ErreurCLI('Arguments invalides. Voir --aide.');
  }
  const { values, positionals, tokens } = analyse;
  if (values.aide || process.argv.length === 2) return {};
  const [commande] = positionals;
  if (positionals.length !== 1 || !Object.hasOwn(routes, commande)) {
    throw new ErreurCLI('Commande invalide. Voir --aide.');
  }
  const permis = new Set([...communes, ...routes[commande].options]);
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

async function preparer(commande, values) {
  const cible = new URL(routes[commande].chemin, origine(values.url ?? process.env.OXX_URL, values.demo));
  const delai = values['delai-ms'] === undefined ? delaiParDefaut
    : entier(values['delai-ms'], 'delai-ms', 1, 300_000);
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

function nettoyer(texte, jeton) {
  if (!jeton) return texte;
  return texte.replace(/"(?:[^"\\]|\\.)*"/gu, (chaine) => chaine.replaceAll(jeton, '[jeton masqué]'));
}

function afficher(resultat, jeton) {
  console.log(nettoyer(JSON.stringify(resultat, null, 2), jeton));
}

async function appeler({ cible, jeton, corps, delai, clientId, succes }) {
  const headers = { Accept: 'application/json' };
  if (corps !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(corps);
  }
  const envoyer = cible.protocol === 'https:' ? httpsRequest : httpRequest;
  function incertain() {
    const ref = clientId && clientId !== jeton ? ` Identifiant de départ ${clientId}.` : '';
    return new ErreurCLI('État de l’action incertain. Consultez le journal avant toute nouvelle action.' + ref, 3);
  }

  let statut;
  let resultat;
  try {
    const retour = await new Promise((resolve, reject) => {
      const requete = envoyer(cible, {
        method: corps === undefined ? 'GET' : 'POST',
        headers, agent: false, rejectUnauthorized: true, signal: AbortSignal.timeout(delai),
      }, async (reponse) => {
        try {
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
          resolve({ statut: reponse.statusCode, resultat });
        } catch { reject(); }
      });
      if (jeton) requete.setHeader('Authorization', 'Bearer ' + jeton);
      requete.once('error', reject);
      requete.end(corps);
    });
    ({ statut, resultat } = retour);
  } catch {
    if (corps !== undefined) throw incertain();
    throw new ErreurCLI('Le pont ne répond pas avec un objet JSON exploitable.', 1);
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
    (!jeton || !resultat.verdict.includes(jeton)) ? ` (${resultat.verdict})` : '';
  throw new ErreurCLI(`Requête refusée par le pont OXX · HTTP ${statut}${verdict}.`, 1);
}

async function main() {
  const { commande, values } = lireOptions();
  if (!commande) {
    console.log(aide);
    return;
  }
  const requete = await preparer(commande, values);
  if (['http', 'https', 'net', 'tls'].some((section) => debuglog(section).enabled)) {
    throw new ErreurCLI('Désactiver les traces NODE_DEBUG du transport avant de lancer OXX.');
  }
  let jeton;
  if (values.demo) {
    const cible = new URL('/configuration', requete.cible);
    const configuration = await appeler({ cible, delai: requete.delai });
    jeton = configuration.sessionJeton;
    if (typeof jeton !== 'string' || !formatJeton.test(jeton)) {
      throw new ErreurCLI('Jeton de démonstration indisponible.', 1);
    }
    if (commande === 'sessions') {
      afficher(listes(configuration), jeton);
      return;
    }
  } else {
    jeton = process.env.OXX_TOKEN;
    if (!jeton || !formatJeton.test(jeton)) throw new ErreurCLI('Renseigner OXX_TOKEN avant tout accès authentifié.');
  }
  const resultat = await appeler({ ...requete, jeton });
  afficher(commande === 'sessions' ? listes(resultat) : resultat, jeton);
}

try {
  await main();
} catch (erreur) {
  console.error(erreur instanceof ErreurCLI ? erreur.message : 'Erreur CLI OXX.');
  process.exitCode = erreur instanceof ErreurCLI ? erreur.code : 1;
}
