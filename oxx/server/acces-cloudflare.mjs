import { createPublicKey, verify } from 'node:crypto';

const enteteAssertion = 'cf-access-jwt-assertion';
const nomCookieAccess = 'CF_Authorization=';
const tailleMaxJeton = 8192;
const dureeCacheMs = 3_600_000;
const delaiEntreChargementsMs = 60_000;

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
      const { aud, exp, iss, nbf, type, email, sub } = JSON.parse(Buffer.from(corps, 'base64url'));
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
      const identite = type === 'app' && typeof email === 'string' && email.length <= 254 &&
        /^[^\s@\p{C}]+@[^\s@\p{C}.]+(?:\.[^\s@\p{C}.]+)+$/u.test(email) &&
        typeof sub === 'string' && /^[A-Za-z0-9._:-]{1,255}$/u.test(sub);
      return { assertion, email: identite ? email : undefined, sujet: identite ? sub : undefined, expiration };
    } catch {
      return undefined;
    }
  };
}
