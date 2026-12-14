import { createPublicKey, verify } from 'node:crypto';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

const enteteAssertion = 'cf-access-jwt-assertion';
const nomCookieAccess = 'CF_Authorization=';
const tailleMaxJeton = 8192;
const dureeCacheMs = 3_600_000;
const delaiEntreChargementsMs = 60_000;
const tailleMaxConfigurationServices = 16_384;

// Client ID d’un Service Token tel que signé par Access dans common_name (forme réelle à mesurer sur le compte).
// Jamais une adresse : le caractère @ est exclu, ce qui sépare structurellement services et humains.
export const formeIdentifiantService = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

// Configuration privée des identités de service : { "version": 1, "services": [...] }, chemin absolu .json.
// Les erreurs ne reprennent ni le chemin ni le contenu (JSON.parse peut citer un extrait du fichier).
export async function lireServicesAccess(chemin) {
  if (typeof chemin !== 'string' || chemin.length > 1024 || !isAbsolute(chemin) || !/\.json$/iu.test(chemin)) {
    throw new TypeError('Chemin de configuration des services Access invalide.');
  }
  let fichier;
  try {
    fichier = await open(chemin, 'r');
    const etat = await fichier.stat();
    if (!etat.isFile() || etat.size > tailleMaxConfigurationServices) throw new Error();
    const octets = await fichier.readFile();
    if (octets.length > tailleMaxConfigurationServices) throw new Error();
    const valeur = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(octets));
    const cles = valeur && typeof valeur === 'object' && !Array.isArray(valeur) ? Object.keys(valeur).sort().join(',') : '';
    if (cles !== 'services,version' || valeur.version !== 1 || !Array.isArray(valeur.services)) throw new Error();
    return valeur.services;
  } catch {
    throw new TypeError('Configuration des services Access illisible ou invalide.');
  } finally {
    await fichier?.close();
  }
}

async function lireClesCloudflare(url) {
  const reponse = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if (reponse.status !== 200 || !/^application\/json(?:\s*;|$)/iu.test(reponse.headers.get('content-type') ?? '')) {
    await reponse.body?.cancel();
    throw new Error('Réponse JSON attendue.');
  }
  let taille = 0;
  const morceaux = [];
  for await (const morceau of reponse.body) {
    taille += morceau.length;
    if (taille > 64_000) throw new Error('Réponse JSON trop grande.');
    morceaux.push(morceau);
  }
  return JSON.parse(Buffer.concat(morceaux).toString('utf8'));
}

function extraireJeton(requete) {
  const assertions = requete.headersDistinct[enteteAssertion];
  const cookies = (requete.headers.cookie ?? '').split(';').map((partie) => partie.trim());
  const jetons = cookies.filter((partie) => partie.startsWith(nomCookieAccess));
  if ((assertions && assertions.length !== 1) || jetons.length > 1) return;
  if (assertions) return assertions[0];
  if (jetons.length === 1) return decodeURIComponent(jetons[0].slice(nomCookieAccess.length));
}

export function creerVerificationAccess({ emetteur, audience, chargerCles = lireClesCloudflare }) {
  if (typeof emetteur !== 'string' || !/^https:\/\/[a-z0-9][a-z0-9-]*\.cloudflareaccess\.com$/u.test(emetteur) ||
      new URL(emetteur).origin !== emetteur || typeof audience !== 'string' || audience.length !== 64 ||
      !/^[a-f0-9]+$/u.test(audience)) {
    throw new Error('Émetteur ou audience Access invalide.');
  }
  const url = new URL('/cdn-cgi/access/certs', emetteur);
  let cles = new Map();
  let dernierSucces = 0;
  let dernierEssai = -Infinity;
  let enCours;

  async function actualiser() {
    if (enCours) return enCours;
    if (Date.now() - dernierEssai < delaiEntreChargementsMs) return;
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
      const assertion = extraireJeton(requete);
      if (!assertion || assertion.length > tailleMaxJeton || assertion.trim() !== assertion ||
          !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(assertion)) return;
      const [entete, corps, signature] = assertion.split('.');
      const { alg, kid } = JSON.parse(Buffer.from(entete, 'base64url'));
      if (alg !== 'RS256' || typeof kid !== 'string' || !kid) return;
      const { aud, exp, iss, nbf, type, email, sub, common_name: nomCommun } = JSON.parse(Buffer.from(corps, 'base64url'));
      const audiences = Array.isArray(aud) ? aud : [aud];
      const maintenant = Date.now();
      const expiration = typeof exp === 'number' ? exp * 1000 : NaN;
      if (iss !== emetteur || !audiences.every((valeur) => typeof valeur === 'string') || !audiences.includes(audience) ||
          !Number.isFinite(expiration) || expiration <= maintenant ||
          (nbf !== undefined && (!Number.isFinite(nbf) || nbf > maintenant / 1000 + 60))) return;
      if (Date.now() - dernierSucces >= dureeCacheMs || !cles.has(kid)) await actualiser();
      const cle = cles.get(kid);
      if (!cle || Date.now() >= Math.min(expiration, dernierSucces + dureeCacheMs) ||
          !verify('RSA-SHA256', Buffer.from(entete + '.' + corps), cle, Buffer.from(signature, 'base64url'))) return;
      // Humain : e-mail et sujet, sans common_name. Service : common_name seul, sans e-mail ni sujet renseigné.
      // Une assertion portant les deux formes est ambiguë et n’identifie personne.
      const identite = type === 'app' && nomCommun === undefined && typeof email === 'string' && email.length <= 254 &&
        /^[^\s@\p{C}]+@[^\s@\p{C}.]+(?:\.[^\s@\p{C}.]+)+$/u.test(email) &&
        typeof sub === 'string' && /^[A-Za-z0-9._:-]{1,255}$/u.test(sub);
      const service = type === 'app' && email === undefined && (sub === undefined || sub === '') &&
        typeof nomCommun === 'string' && formeIdentifiantService.test(nomCommun);
      if (service) return { assertion, email: undefined, sujet: undefined, service: nomCommun, expiration };
      return { assertion, email: identite ? email : undefined, sujet: identite ? sub : undefined, expiration };
    } catch {
      return undefined;
    }
  };
}
