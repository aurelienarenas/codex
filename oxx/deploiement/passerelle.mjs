import { createPublicKey, verify } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createServer, request } from 'node:http';
import { get as getHttps } from 'node:https';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const hote = '127.0.0.1';
const portAmont = 8507;
const autoriteAmont = hote + ':' + portAmont;
const entetesDeConnexion = new Set([
  'connection', 'expect', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
const marqueurRelais = /^(?:forwarded$|x-forwarded(?:-|$)|cf-|x-real-ip$|true-client-ip$|cdn-loop$)/u;

function origineCanonique(valeur, libelle) {
  let url;
  try { url = new URL(valeur); } catch {}
  if (!url || url.protocol !== 'https:' || url.origin !== valeur) throw new Error(libelle + ' invalide.');
  return url;
}

function filtrerEntetes(entetes) {
  const exclus = new Set((entetes.connection ?? '').split(',').map((nom) => nom.trim().toLowerCase()));
  return Object.fromEntries(Object.entries(entetes).filter(([nom]) => !exclus.has(nom) &&
    !entetesDeConnexion.has(nom) && !marqueurRelais.test(nom) && !nom.startsWith('access-control-')));
}

function lireJson(ouvrir, limite) {
  return new Promise((resolve, reject) => {
    const appel = ouvrir(async (reponse) => {
      try {
        if (reponse.statusCode !== 200 || !/^application\/json(?:\s*;|$)/iu.test(reponse.headers['content-type'] ?? '')) {
          throw new Error('Réponse JSON attendue.');
        }
        let taille = 0;
        const morceaux = [];
        for await (const morceau of reponse) {
          taille += morceau.length;
          if (taille > limite) throw new Error('Réponse JSON trop grande.');
          morceaux.push(morceau);
        }
        resolve(JSON.parse(Buffer.concat(morceaux).toString('utf8')));
      } catch (erreur) {
        reponse.destroy();
        reject(erreur);
      }
    });
    appel.on('error', reject);
  });
}

function lireClesCloudflare(url) {
  return lireJson((recevoir) => getHttps(url, {
    agent: false, signal: AbortSignal.timeout(10_000),
  }, recevoir), 64_000);
}

function extraireJeton(requete) {
  const assertions = requete.headersDistinct['cf-access-jwt-assertion'];
  if (assertions !== undefined) return assertions.length === 1 ? assertions[0] : undefined;

  const prefixe = 'CF_Authorization=';
  const cookies = (requete.headers.cookie ?? '').split(';').map((partie) => partie.trim());
  const jetons = cookies.filter((partie) => partie.startsWith(prefixe));
  if (jetons.length === 1) return decodeURIComponent(jetons[0].slice(prefixe.length));
}

function creerVerificationAccess({ emetteur, audience, chargerCles = lireClesCloudflare }) {
  const centre = origineCanonique(emetteur, 'Émetteur Access');
  if (!/^[a-z0-9][a-z0-9-]*\.cloudflareaccess\.com$/u.test(centre.host) ||
      typeof audience !== 'string' || !/^[a-f0-9]{64}$/u.test(audience)) {
    throw new Error('Émetteur ou audience Access invalide.');
  }
  const url = new URL('/cdn-cgi/access/certs', centre);
  let cles = new Map();
  let dernierSucces = 0;
  let dernierEssai = 0;
  let enCours;

  async function actualiser() {
    if (enCours) return enCours;
    if (Date.now() - dernierEssai < 60_000) return;
    dernierEssai = Date.now();
    enCours = Promise.resolve().then(() => chargerCles(url)).then(({ keys }) => {
      const nouvelles = new Map(keys.filter(({ kty, kid, alg, use }) =>
        kty === 'RSA' && typeof kid === 'string' && (!alg || alg === 'RS256') && (!use || use === 'sig'))
        .map((jwk) => [jwk.kid, createPublicKey({ key: jwk, format: 'jwk' })]));
      if (nouvelles.size === 0) throw new Error('Clés de signature Access absentes.');
      cles = nouvelles;
      dernierSucces = Date.now();
    }).finally(() => { enCours = undefined; });
    return enCours;
  }

  return async function verifier(requete) {
    try {
      const jeton = extraireJeton(requete);
      if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(jeton ?? '')) return false;
      const [entete, corps, signature] = jeton.split('.');
      const { alg, kid } = JSON.parse(Buffer.from(entete, 'base64url'));
      if (alg !== 'RS256' || typeof kid !== 'string') return false;
      const { aud, exp, iss, nbf } = JSON.parse(Buffer.from(corps, 'base64url'));
      const maintenant = Date.now() / 1000;
      if (iss !== emetteur || !(Array.isArray(aud) ? aud : [aud]).includes(audience) ||
          !Number.isFinite(exp) || exp <= maintenant ||
          (nbf !== undefined && (!Number.isFinite(nbf) || nbf > maintenant + 60))) return false;
      if (Date.now() - dernierSucces >= 3_600_000 || !cles.has(kid)) await actualiser();
      const cle = cles.get(kid);
      return Boolean(cle && Date.now() - dernierSucces < 3_600_000 &&
        verify('RSA-SHA256', Buffer.from(entete + '.' + corps), cle, Buffer.from(signature, 'base64url')));
    } catch {
      return false;
    }
  };
}

function repondre(reponse, statut, verdict) {
  reponse.writeHead(statut, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  reponse.end(JSON.stringify({ verdict }));
}

function appelerOxx(appelerAmont, options, recevoir) {
  return appelerAmont({ hostname: hote, port: portAmont, agent: false, ...options }, recevoir);
}

async function estPret(appelerAmont = request) {
  try {
    const configuration = await lireJson((recevoir) => {
      const appel = appelerOxx(appelerAmont, {
        method: 'GET', path: '/configuration', signal: AbortSignal.timeout(3_000),
      }, recevoir);
      appel.end();
      return appel;
    }, 4096);
    return configuration?.authentification === true;
  } catch {
    return false;
  }
}

export function creerPasserelle({
  origineHttps, emetteur, audience, appelerAmont = request, chargerCles, delaiMs = 120_000,
}) {
  const originePublique = origineCanonique(origineHttps, 'Origine HTTPS OXX');
  const verifierAccess = creerVerificationAccess({ emetteur, audience, chargerCles });

  async function traiter(requete, reponse) {
    function refuser(statut, verdict) {
      requete.resume();
      repondre(reponse, statut, verdict);
    }

    const autoriteLocale = hote + ':' + serveur.address().port;
    const origineLocale = 'http://' + autoriteLocale;
    const publique = requete.headers.host === originePublique.host;
    const locale = requete.headers.host === autoriteLocale &&
      !Object.keys(requete.headers).some((nom) => marqueurRelais.test(nom));
    const { origin } = requete.headers;
    if (requete.headersDistinct.host?.length !== 1 || (!publique && !locale) ||
        requete.headersDistinct.origin?.length > 1 ||
        (origin !== undefined && origin !== (publique ? originePublique.origin : origineLocale))) {
      return refuser(403, 'origine_interdite');
    }
    if (!/^\/(?!\/)[^\\#]*$/u.test(requete.url)) return refuser(400, 'cible_invalide');
    if (!['GET', 'HEAD', 'POST'].includes(requete.method)) return refuser(405, 'methode_interdite');
    if (publique && !(await verifierAccess(requete))) return refuser(403, 'acces_interdit');
    if (reponse.destroyed) return;
    if (requete.url === '/health' && ['GET', 'HEAD'].includes(requete.method)) {
      requete.resume();
      const pret = await estPret(appelerAmont);
      if (!reponse.destroyed) repondre(reponse, pret ? 200 : 503, pret ? 'pret' : 'oxx_indisponible');
      return;
    }

    const headers = filtrerEntetes(requete.headers);
    headers.host = publique ? originePublique.host : autoriteAmont;
    if (origin !== undefined) headers.origin = publique ? origin : 'http://' + autoriteAmont;
    if (requete.headers.expect?.toLowerCase() === '100-continue') reponse.writeContinue();
    const appel = appelerOxx(appelerAmont, { method: requete.method, path: requete.url, headers }, (amont) => {
      reponse.writeHead(amont.statusCode, filtrerEntetes(amont.headers));
      amont.on('error', () => reponse.destroy());
      amont.pipe(reponse);
    });
    appel.setTimeout(delaiMs, () => appel.destroy(new Error('Délai OXX écoulé.')));
    appel.on('error', () => {
      if (reponse.destroyed) return;
      if (reponse.headersSent) reponse.destroy();
      else refuser(503, 'oxx_indisponible');
    });
    reponse.on('close', () => appel.destroy());
    requete.on('error', () => appel.destroy());
    requete.pipe(appel);
  }

  function traiterHttp(requete, reponse) {
    traiter(requete, reponse).catch(() => {
      if (reponse.destroyed) return;
      if (reponse.headersSent) reponse.destroy();
      else repondre(reponse, 500, 'erreur_interne');
    });
  }

  const serveur = createServer({ headersTimeout: 15_000, requestTimeout: 120_000 }, traiterHttp);
  serveur.setTimeout(delaiMs + 5_000);
  serveur.on('checkContinue', traiterHttp);
  function fermerTunnel(_requete, socket) {
    socket.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  }
  serveur.on('connect', fermerTunnel);
  serveur.on('upgrade', fermerTunnel);
  return serveur;
}

async function principal() {
  const { values, positionals } = parseArgs({
    options: { port: { type: 'string', default: '8504' } }, allowPositionals: true,
  });
  const port = Number(values.port);
  if (!/^[0-9]+$/u.test(values.port) || !Number.isInteger(port) || port < 1 || port > 65_535 || port === portAmont) {
    throw new Error('Port de passerelle invalide.');
  }
  if (positionals.length === 1 && positionals[0] === 'health') {
    const pret = await estPret();
    console.log(pret ? 'OXX prêt.' : 'OXX indisponible.');
    process.exitCode = pret ? 0 : 1;
    return;
  }
  if (positionals.length) throw new Error('Usage : node passerelle.mjs [--port PORT] ou node passerelle.mjs health');
  const serveur = creerPasserelle({
    origineHttps: process.env.OXX_ORIGINE_HTTPS,
    emetteur: process.env.OXX_ACCESS_ISSUER,
    audience: process.env.OXX_ACCESS_AUDIENCE,
  });
  serveur.listen({ host: hote, port });
  await once(serveur, 'listening');
  console.log('Passerelle OXX en écoute sur http://' + hote + ':' + port);
  const commandes = createInterface({ input: process.stdin });
  let fermeture = false;
  function fermer() {
    if (fermeture) return;
    fermeture = true;
    commandes.close();
    serveur.close();
    serveur.closeIdleConnections();
  }
  commandes.on('line', (ligne) => { if (ligne.trim() === 'q') fermer(); });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, fermer);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  principal().catch((erreur) => {
    console.error(erreur.message);
    process.exitCode = 1;
  });
}
