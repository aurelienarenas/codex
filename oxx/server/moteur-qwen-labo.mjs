import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, get, request } from 'node:http';
import { pipeline } from 'node:stream/promises';

export const MODELE_QWEN_LABO = 'qwen4-35b-a3b';
export const ADRESSE_MOTEUR_QWEN_LABO = 'http://127.0.0.1:18081/v1';
const catalogueQwenLabo = ADRESSE_MOTEUR_QWEN_LABO + '/models';
const reponsesQwenLabo = ADRESSE_MOTEUR_QWEN_LABO + '/responses';
const delaiMaxMs = 5000;
const tailleMaxCatalogue = 256 * 1024;
const tailleMaxRequete = 512 * 1024;
const delaiMaxInactiviteMs = 90_000;

function cleValide(cle) {
  return typeof cle === 'string' && cle.length > 0 && !/[^!-~]/u.test(cle);
}

async function lireCatalogue(reponse) {
  const morceaux = [];
  let taille = 0;
  for await (const morceau of reponse) {
    taille += morceau.length;
    if (taille > tailleMaxCatalogue) throw new Error('Catalogue trop volumineux.');
    morceaux.push(morceau);
  }
  return JSON.parse(Buffer.concat(morceaux, taille).toString('utf8'));
}

function requeteDirecte(url, { method, headers, signal }) {
  return new Promise((ok, echec) => {
    // Une connexion HTTP dédiée ignore les variables de proxy et ne suit aucun en-tête Location.
    const requete = get(url, { agent: false, method, headers, signal }, (reponse) => {
      const { statusCode: status } = reponse;
      if (status !== 200) reponse.destroy();
      ok({ status, json: () => lireCatalogue(reponse) });
    });
    requete.once('error', echec);
  });
}

export async function verifierMoteurQwenLabo({
  fetchImpl = requeteDirecte, env = process.env, delaiMs = delaiMaxMs,
} = {}) {
  const cle = env.COREX_LAB_API_KEY;
  if (!cleValide(cle)) {
    throw new Error('Renseigner COREX_LAB_API_KEY avec une clé de laboratoire valide.');
  }
  if (!Number.isInteger(delaiMs) || delaiMs < 1 || delaiMs > delaiMaxMs) {
    throw new Error('Délai de contrôle du moteur Qwen4 de laboratoire invalide.');
  }

  const controleur = new AbortController();
  const { signal } = controleur;
  const minuterie = setTimeout(() => controleur.abort(), delaiMs);
  try {
    let reponse;
    try {
      reponse = await fetchImpl(catalogueQwenLabo, {
        method: 'GET', headers: { Accept: 'application/json', Authorization: 'Bearer ' + cle },
        signal, redirect: 'error',
      });
    } catch {
      throw new Error('Moteur Qwen4 de laboratoire inaccessible sur 127.0.0.1:18081.');
    }
    if (reponse?.redirected || (reponse?.status >= 300 && reponse.status < 400)) {
      throw new Error('Redirection refusée pour le catalogue Qwen4 de laboratoire.');
    }
    if (reponse?.status === 401 || reponse?.status === 403) {
      throw new Error('Le moteur Qwen4 de laboratoire a refusé la clé COREX_LAB_API_KEY.');
    }
    if (reponse?.status !== 200) throw new Error('Catalogue Qwen4 de laboratoire indisponible.');

    let catalogue;
    try {
      catalogue = await reponse.json();
    } catch {
      throw new Error('Catalogue Qwen4 de laboratoire illisible.');
    }
    if (catalogue?.object !== 'list' || !Array.isArray(catalogue.data)
        || !catalogue.data.every((modele) => typeof modele?.id === 'string' && modele.id.length > 0)) {
      throw new Error('Format du catalogue Qwen4 de laboratoire invalide.');
    }
    if (!catalogue.data.some(({ id }) => id === MODELE_QWEN_LABO)) {
      throw new Error('Le catalogue de laboratoire ne contient pas le modèle ' + MODELE_QWEN_LABO + '.');
    }
    return MODELE_QWEN_LABO;
  } catch (erreur) {
    if (signal.aborted) throw new Error('Délai de contrôle du moteur Qwen4 de laboratoire écoulé.');
    throw erreur;
  } finally {
    clearTimeout(minuterie);
  }
}

export async function demarrerRelaisQwenLabo({
  cleMoteur, cleApp, ouvrirRequete = request, delaiInactiviteMs = delaiMaxInactiviteMs,
}) {
  if (!cleValide(cleMoteur) || !cleValide(cleApp)) throw new Error('Clés du relais Qwen4 de laboratoire invalides.');
  if (!Number.isInteger(delaiInactiviteMs) || delaiInactiviteMs < 1 || delaiInactiviteMs > delaiMaxInactiviteMs) {
    throw new Error('Délai du relais Qwen4 de laboratoire invalide.');
  }
  const autorisationApp = Buffer.from('Bearer ' + cleApp);
  const serveur = createServer({ headersTimeout: 5000, requestTimeout: 10_000, connectionsCheckingInterval: 1000 },
    async (entree, sortie) => {
      if (entree.method !== 'POST' || entree.url !== '/v1/responses') {
        sortie.writeHead(404, { Connection: 'close' }).end();
        return;
      }
      const recu = Buffer.from(entree.headers.authorization ?? '');
      if (recu.length !== autorisationApp.length || !timingSafeEqual(recu, autorisationApp)) {
        sortie.writeHead(401, { Connection: 'close' }).end();
        return;
      }

      const controleur = new AbortController();
      sortie.once('close', () => { if (!sortie.writableFinished) controleur.abort(); });
      try {
        let taille = 0;
        const morceaux = [];
        for await (const partie of entree.iterator({ destroyOnReturn: false })) {
          taille += partie.length;
          if (taille > tailleMaxRequete) {
            sortie.writeHead(413, { Connection: 'close' }).end();
            return;
          }
          morceaux.push(partie);
        }
        const corps = Buffer.concat(morceaux, taille);
        let selection;
        try { selection = JSON.parse(corps.toString('utf8')); }
        catch { sortie.writeHead(400).end(); return; }
        if (selection?.model !== MODELE_QWEN_LABO || selection.stream !== true) {
          sortie.writeHead(400).end();
          return;
        }

        const appel = ouvrirRequete(reponsesQwenLabo, {
          agent: false, method: 'POST', signal: controleur.signal,
          headers: { Authorization: 'Bearer ' + cleMoteur, 'Content-Type': 'application/json',
            'Content-Length': taille, Accept: 'text/event-stream' },
        });
        appel.on('error', () => {});
        appel.setTimeout(delaiInactiviteMs, () => appel.destroy(new Error('Délai du flux Qwen4 écoulé.')));
        const attente = setTimeout(() => appel.destroy(new Error('Délai du moteur Qwen4 écoulé.')), delaiInactiviteMs);
        let flux;
        try {
          const reception = once(appel, 'response');
          appel.end(corps);
          [flux] = await reception;
        } finally {
          clearTimeout(attente);
        }
        const type = flux.headers['content-type'];
        if (flux.statusCode !== 200 || !/^text\/event-stream(?:;|$)/iu.test(type ?? '')) {
          flux.destroy();
          sortie.writeHead(502).end();
          return;
        }
        sortie.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
        await pipeline(flux, sortie);
      } catch {
        if (sortie.destroyed) return;
        if (sortie.headersSent) sortie.destroy();
        else sortie.writeHead(502).end();
      }
    });
  const enEcoute = once(serveur, 'listening');
  serveur.listen(0, '127.0.0.1');
  await enEcoute;
  let fermeture;
  return {
    url: 'http://127.0.0.1:' + serveur.address().port,
    fermer() {
      fermeture ??= new Promise((ok, echec) => serveur.close((erreur) => erreur ? echec(erreur) : ok()));
      serveur.closeAllConnections();
      return fermeture;
    },
  };
}
