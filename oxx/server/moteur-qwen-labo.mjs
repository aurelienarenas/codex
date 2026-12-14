import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, get, request } from 'node:http';
import { pipeline } from 'node:stream/promises';

export const MODELE_QWEN_LABO = 'qwen4-35b-a3b';
export const ADRESSE_MOTEUR_QWEN_LABO = 'http://127.0.0.1:18081/v1';
export const ADRESSE_MOTEUR_QWEN_PROD = 'http://127.0.0.1:8081/v1';
const delaiMaxMs = 5000;
const tailleMaxCatalogue = 256 * 1024;
const tailleMaxRequete = 512 * 1024;
const delaiMaxInactiviteMs = 90_000;

function choisirMoteur(production) {
  return production === true
    ? { adresse: ADRESSE_MOTEUR_QWEN_PROD, nomCle: 'COREX_PROD_API_KEY', usage: 'de production' }
    : { adresse: ADRESSE_MOTEUR_QWEN_LABO, nomCle: 'COREX_LAB_API_KEY', usage: 'de laboratoire' };
}

function cleValide(cle) {
  return typeof cle === 'string' && cle.length > 0 && !/[^!-~]/u.test(cle);
}

function moteurIndisponible(message) {
  return Object.assign(new Error(message), { code: 'moteur_indisponible' });
}

const typesTexte = new Set([
  'input_text', 'output_text', 'text', 'reasoning_text', 'summary_text', 'refusal', 'encrypted_content',
]);
const typesEntree = new Set([
  'message', 'agent_message', 'reasoning', 'function_call', 'function_call_output',
  'custom_tool_call', 'custom_tool_call_output', 'local_shell_call', 'tool_search_call',
  'tool_search_output', 'additional_tools', 'web_search_call', 'compaction', 'compaction_summary',
  'configuration_update', 'compaction_trigger', 'context_compaction',
]);
const champsPiecesJointes = [
  'attachments', 'image_url', 'image', 'image_id', 'file_id', 'file_data', 'file_url',
  'audio_url', 'audio_id', 'audio', 'input_audio', 'video_url', 'video',
];

function sansPieceJointe(element) {
  return element !== null && typeof element === 'object' && !Array.isArray(element)
    && !champsPiecesJointes.some((champ) => Object.hasOwn(element, champ));
}

function partieTexte(partie) {
  if (!sansPieceJointe(partie) || !typesTexte.has(partie.type)) return false;
  if (partie.type === 'encrypted_content') return typeof partie.encrypted_content === 'string';
  if (partie.type === 'refusal') return typeof partie.refusal === 'string';
  return typeof partie.text === 'string';
}

function contenuTexte(contenu) {
  return typeof contenu === 'string' || (Array.isArray(contenu) && contenu.every(partieTexte));
}

function entreeTexte(input) {
  // Les arguments JSON et les résultats textuels des fonctions restent des chaînes opaques.
  return typeof input === 'string' || (Array.isArray(input) && input.every((item) => {
    if (!sansPieceJointe(item)) return false;
    if (typesTexte.has(item.type)) return partieTexte(item);
    if (!typesEntree.has(item.type) && !(item.type === undefined && typeof item.role === 'string')) return false;
    return ['content', 'output', 'summary'].every((champ) => !Object.hasOwn(item, champ) || contenuTexte(item[champ]));
  }));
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
  production = false, fetchImpl = requeteDirecte, env = process.env, delaiMs = delaiMaxMs,
} = {}) {
  const { adresse, nomCle, usage } = choisirMoteur(production);
  const cle = env[nomCle];
  if (!cleValide(cle)) {
    throw new Error(`Renseigner ${nomCle} avec une clé ${usage} valide.`);
  }
  if (!Number.isInteger(delaiMs) || delaiMs < 1 || delaiMs > delaiMaxMs) {
    throw new Error(`Délai de contrôle du moteur Qwen4 ${usage} invalide.`);
  }

  const controleur = new AbortController();
  const { signal } = controleur;
  const minuterie = setTimeout(() => controleur.abort(), delaiMs);
  try {
    let reponse;
    try {
      reponse = await fetchImpl(adresse + '/models', {
        method: 'GET', headers: { Accept: 'application/json', Authorization: 'Bearer ' + cle },
        signal, redirect: 'error',
      });
    } catch (erreur) {
      const message = `Moteur Qwen4 ${usage} inaccessible sur ${new URL(adresse).host}.`;
      if (erreur?.code === 'ECONNREFUSED') throw moteurIndisponible(message);
      throw new Error(message);
    }
    if (reponse?.redirected || (reponse?.status >= 300 && reponse.status < 400)) {
      throw new Error(`Redirection refusée pour le catalogue Qwen4 ${usage}.`);
    }
    if (reponse?.status === 401 || reponse?.status === 403) {
      throw moteurIndisponible(`Le moteur Qwen4 ${usage} a refusé la clé ${nomCle}.`);
    }
    if (reponse?.status !== 200) throw moteurIndisponible(`Catalogue Qwen4 ${usage} indisponible.`);

    let catalogue;
    try {
      catalogue = await reponse.json();
    } catch {
      throw new Error(`Catalogue Qwen4 ${usage} illisible.`);
    }
    if (catalogue?.object !== 'list' || !Array.isArray(catalogue.data)
        || !catalogue.data.every((modele) => typeof modele?.id === 'string' && modele.id.length > 0)) {
      throw new Error(`Format du catalogue Qwen4 ${usage} invalide.`);
    }
    if (!catalogue.data.some(({ id }) => id === MODELE_QWEN_LABO)) {
      throw moteurIndisponible(`Le catalogue ${usage} ne contient pas le modèle ${MODELE_QWEN_LABO}.`);
    }
    return MODELE_QWEN_LABO;
  } catch (erreur) {
    if (signal.aborted) throw new Error(`Délai de contrôle du moteur Qwen4 ${usage} écoulé.`);
    throw erreur;
  } finally {
    clearTimeout(minuterie);
  }
}

export async function demarrerRelaisQwenLabo({
  production = false, env = process.env, cleMoteur, cleApp,
  ouvrirRequete = request, lireCatalogueMoteur = requeteDirecte, delaiInactiviteMs = delaiMaxInactiviteMs,
  adaptateurPatchLabo,
}) {
  const { adresse, nomCle, usage } = choisirMoteur(production);
  const cle = production === true ? env[nomCle] : cleMoteur;
  if (production === true && !cleValide(cle)) {
    throw new Error(`Renseigner ${nomCle} avec une clé ${usage} valide.`);
  }
  if (!cleValide(cle) || !cleValide(cleApp)) throw new Error(`Clés du relais Qwen4 ${usage} invalides.`);
  if (!Number.isInteger(delaiInactiviteMs) || delaiInactiviteMs < 1 || delaiInactiviteMs > delaiMaxInactiviteMs) {
    throw new Error(`Délai du relais Qwen4 ${usage} invalide.`);
  }
  if (adaptateurPatchLabo !== undefined && (production === true ||
      typeof adaptateurPatchLabo?.demande !== 'function' || typeof adaptateurPatchLabo?.flux !== 'function' ||
      (adaptateurPatchLabo.texteAnticipe !== undefined && typeof adaptateurPatchLabo.texteAnticipe !== 'boolean'))) {
    throw new Error('L’adaptateur apply_patch est réservé au relais de laboratoire.');
  }
  const autorisationApp = Buffer.from('Bearer ' + cleApp);
  const entetesSse = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' };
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
        const brut = Buffer.concat(morceaux, taille);
        let selection;
        try { selection = JSON.parse(brut.toString('utf8')); }
        catch { sortie.writeHead(400).end(); return; }
        if (selection?.model !== MODELE_QWEN_LABO || selection.stream !== true) {
          sortie.writeHead(400).end();
          return;
        }
        if (production === true && !entreeTexte(selection.input)) {
          sortie.writeHead(400).end();
          return;
        }
        const demande = adaptateurPatchLabo ? adaptateurPatchLabo.demande(selection) : selection;
        const adapte = demande !== selection;
        const corps = adapte ? Buffer.from(JSON.stringify(demande)) : brut;
        if (corps.length > tailleMaxRequete) {
          sortie.writeHead(413, { Connection: 'close' }).end();
          return;
        }

        const appel = ouvrirRequete(adresse + '/responses', {
          agent: false, method: 'POST', signal: controleur.signal,
          headers: { Authorization: 'Bearer ' + cle, 'Content-Type': 'application/json',
            'Content-Length': corps.length, Accept: 'text/event-stream' },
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
        if (adapte) {
          const optionsFlux = adaptateurPatchLabo.texteAnticipe === true ? {
            async publierTexte(fragment) {
              controleur.signal.throwIfAborted();
              if (!sortie.headersSent) sortie.writeHead(200, entetesSse);
              if (!sortie.write(fragment)) {
                const signal = AbortSignal.any([controleur.signal, AbortSignal.timeout(delaiInactiviteMs)]);
                await once(sortie, 'drain', { signal });
              }
            },
          } : undefined;
          const converti = await adaptateurPatchLabo.flux(flux, selection.model, demande.max_output_tokens, optionsFlux);
          if (controleur.signal.aborted) return;
          if (!sortie.headersSent) sortie.writeHead(200, entetesSse);
          sortie.end(converti);
          return;
        }
        sortie.writeHead(200, entetesSse);
        await pipeline(flux, sortie);
      } catch {
        controleur.abort();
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
    async verifierMoteur(delaiMs) {
      if (fermeture) throw moteurIndisponible('Relais Qwen4 fermé.');
      return verifierMoteurQwenLabo({ production, env: { [nomCle]: cle }, delaiMs, fetchImpl: lireCatalogueMoteur });
    },
    fermer() {
      fermeture ??= new Promise((ok, echec) => serveur.close((erreur) => erreur ? echec(erreur) : ok()));
      serveur.closeAllConnections();
      return fermeture;
    },
  };
}
