import { createHash, timingSafeEqual } from 'node:crypto';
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

// Preuve de budget de laboratoire : observation passive du SSE natif, bornée en mémoire, sans texte brut.
const budgetMaxPreuve = 131_072;
const tailleMaxTrameSse = 1024 * 1024;
const motifIdentifiant = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const motifIdReponse = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const typesTerminaux = new Map([
  ['response.completed', 'completed'], ['response.incomplete', 'incomplete'], ['response.failed', 'failed'],
]);

function identifiantTransport(entree, nom) {
  // Absent, répété (y compris fusionné par virgule) ou hors format : non concluant.
  const valeurs = entree.headersDistinct?.[nom];
  return Array.isArray(valeurs) && valeurs.length === 1 && motifIdentifiant.test(valeurs[0]) ? valeurs[0] : null;
}

function empreinteMessage(sortie) {
  if (!Array.isArray(sortie)) return null;
  const messages = sortie.filter((element) => element?.type === 'message');
  if (messages.length !== 1 || sortie.some((element) => element?.type !== 'message' && element?.type !== 'reasoning')) {
    return null;
  }
  const [{ role, content }] = messages;
  if (role !== 'assistant' || !Array.isArray(content) || content.length === 0
      || !content.every((partie) => partie?.type === 'output_text' && typeof partie.text === 'string')) return null;
  return 'sha256:' + createHash('sha256').update(content.map((partie) => partie.text).join(''), 'utf8').digest('hex');
}

function resumerTerminal(type, evenement, modeleAttendu) {
  const reponse = evenement?.response;
  const usage = reponse?.usage;
  const entier = (valeur) => Number.isSafeInteger(valeur) && valeur >= 0;
  if (reponse === null || typeof reponse !== 'object' || reponse.status !== typesTerminaux.get(type)
      || typeof reponse.id !== 'string' || !motifIdReponse.test(reponse.id) || reponse.model !== modeleAttendu
      || !entier(usage?.input_tokens) || !entier(usage?.output_tokens) || !entier(usage?.total_tokens)
      || usage.total_tokens !== usage.input_tokens + usage.output_tokens
      || (reponse.max_output_tokens != null && !entier(reponse.max_output_tokens))
      || (reponse.status === 'completed' && reponse.incomplete_details != null)) return null;
  return {
    statut: reponse.status, reponseId: reponse.id,
    usage: { entree: usage.input_tokens, sortie: usage.output_tokens, total: usage.total_tokens },
    maximumDeclare: reponse.max_output_tokens ?? null,
    troncatureNative: reponse.status === 'incomplete' && reponse.incomplete_details?.reason === 'max_output_tokens',
    empreinte: empreinteMessage(reponse.output),
  };
}

function creerObservationSse(modeleAttendu) {
  const etat = { illisible: false, incoherent: false, terminaux: 0, terminal: null, idReponse: null };
  const decodeur = new TextDecoder('utf-8', { fatal: true });
  let tampon = '';
  let nom = '';
  let donnees = [];
  let tailleDonnees = 0;
  function evenement(type, texte) {
    if (texte === '[DONE]') return;
    let objet;
    try { objet = JSON.parse(texte); } catch { etat.illisible = true; return; }
    const genre = typeof objet?.type === 'string' ? objet.type : type;
    if (type !== '' && typeof objet?.type === 'string' && objet.type !== type) etat.incoherent = true;
    if (genre === 'error' || genre === 'response.error') etat.incoherent = true;
    const id = objet?.response?.id;
    if (id !== undefined) {
      etat.idReponse ??= id;
      if (id !== etat.idReponse) etat.incoherent = true;
    }
    if (typesTerminaux.has(genre)) {
      etat.terminaux += 1;
      if (etat.terminaux === 1) etat.terminal = resumerTerminal(genre, objet, modeleAttendu);
    }
  }
  function ligne(texte) {
    if (texte === '') {
      if (donnees.length > 0) evenement(nom, donnees.join('\n'));
      nom = ''; donnees = []; tailleDonnees = 0;
      return;
    }
    if (texte.startsWith(':')) return;
    const position = texte.indexOf(':');
    const champ = position < 0 ? texte : texte.slice(0, position);
    let valeur = position < 0 ? '' : texte.slice(position + 1);
    if (valeur.startsWith(' ')) valeur = valeur.slice(1);
    if (champ === 'event') nom = valeur;
    else if (champ === 'data') {
      tailleDonnees += valeur.length + 1;
      if (tailleDonnees > tailleMaxTrameSse) throw new Error('Trame SSE trop volumineuse.');
      donnees.push(valeur);
    }
  }
  return {
    pousser(morceau) {
      if (etat.illisible) return;
      try {
        tampon += decodeur.decode(morceau, { stream: true });
        const separateur = /\r\n?|\n/gu;
        let debut = 0;
        for (let trouve; (trouve = separateur.exec(tampon)) !== null;) {
          // Un CR final peut être suivi d’un LF dans le fragment suivant.
          if (trouve[0] === '\r' && trouve.index === tampon.length - 1) break;
          ligne(tampon.slice(debut, trouve.index));
          debut = trouve.index + trouve[0].length;
        }
        tampon = tampon.slice(debut);
        if (tampon.length > tailleMaxTrameSse) throw new Error('Ligne SSE trop volumineuse.');
      } catch {
        etat.illisible = true;
        tampon = ''; donnees = [];
      }
    },
    terminer() {
      // Une trame sans ligne vide finale n'est jamais distribuée (SSE) ; du data orphelin est inconcluant.
      try {
        tampon += decodeur.decode();
        // Le CR final retenu est un séparateur standard : il termine la ligne en cours.
        if (tampon.endsWith('\r')) {
          const derniere = tampon.slice(0, -1);
          tampon = '';
          ligne(derniere);
        }
        if (tampon !== '' || donnees.length > 0) etat.illisible = true;
      } catch {
        etat.illisible = true;
      }
      tampon = ''; donnees = [];
      return etat;
    },
  };
}

function etablirPreuve({ etat, budget, maximum, declare, threadId, requeteClientId, dureeMs }) {
  const terminal = etat.terminal;
  let motif = 'ok';
  if (etat.illisible) motif = 'flux_illisible';
  else if (etat.terminaux === 0) motif = 'terminal_absent';
  else if (etat.terminaux > 1) motif = 'terminal_duplique';
  else if (terminal === null || etat.incoherent || terminal.usage.sortie > budget
      || (terminal.maximumDeclare !== null && terminal.maximumDeclare !== budget)) motif = 'terminal_incoherent';
  else if (threadId === null || requeteClientId === null) motif = 'correlation_absente';
  const retenu = motif === 'ok' || motif === 'correlation_absente' ? terminal : null;
  let issue = 'indeterminee';
  if (retenu?.statut === 'completed') issue = retenu.usage.sortie < budget ? 'sous_plafond' : 'plafond_atteint';
  else if (retenu?.troncatureNative) issue = 'troncature_native';
  if (motif === 'ok' && issue === 'indeterminee') motif = 'issue_indeterminee';
  return Object.freeze({
    version: 1, concluante: motif === 'ok', motif, threadId, requeteClientId,
    budget: Object.freeze({ origine: declare ? 'declare' : 'injecte', transmis: budget, maximum }),
    issue, statut: retenu?.statut ?? null, reponseId: retenu?.reponseId ?? null,
    modele: retenu ? MODELE_QWEN_LABO : null, usage: retenu ? Object.freeze({ ...retenu.usage }) : null,
    empreinteMessage: retenu?.empreinte ?? null, dureeMs,
  });
}

function publierPreuve(observer, preuve) {
  try { Promise.resolve(observer(preuve)).catch(() => {}); } catch { /* L’observateur ne touche jamais au flux. */ }
}

export async function demarrerRelaisQwenLabo({
  production = false, env = process.env, cleMoteur, cleApp,
  ouvrirRequete = request, lireCatalogueMoteur = requeteDirecte, delaiInactiviteMs = delaiMaxInactiviteMs,
  adaptateurPatchLabo, preuveBudgetLabo,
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
  if (preuveBudgetLabo !== undefined && (production === true || adaptateurPatchLabo !== undefined
      || !Number.isSafeInteger(preuveBudgetLabo?.maximum) || preuveBudgetLabo.maximum < 1
      || preuveBudgetLabo.maximum > budgetMaxPreuve || typeof preuveBudgetLabo.observer !== 'function')) {
    throw new Error('La preuve de budget est réservée au relais de laboratoire sans adaptateur.');
  }
  const preuve = preuveBudgetLabo && { maximum: preuveBudgetLabo.maximum, observer: preuveBudgetLabo.observer };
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

      const debut = performance.now();
      const threadId = preuve ? identifiantTransport(entree, 'thread-id') : null;
      const requeteClientId = preuve ? identifiantTransport(entree, 'x-client-request-id') : null;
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
        let budget;
        if (preuve) {
          // Budget déclaré : transmis tel quel s’il est valide ; absent : maximum explicite injecté.
          const declare = Object.hasOwn(selection, 'max_output_tokens');
          const valeur = declare ? selection.max_output_tokens : preuve.maximum;
          if (!Number.isSafeInteger(valeur) || valeur < 1 || valeur > preuve.maximum) {
            sortie.writeHead(400).end();
            return;
          }
          budget = { declare, valeur };
        }
        const demande = adaptateurPatchLabo ? adaptateurPatchLabo.demande(selection)
          : budget && !budget.declare ? { ...selection, max_output_tokens: budget.valeur } : selection;
        const adapte = adaptateurPatchLabo !== undefined && demande !== selection;
        const corps = demande !== selection ? Buffer.from(JSON.stringify(demande)) : brut;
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
        // Écouteur passif : mêmes fragments que le tuyau, sans copie ni effet sur la contre-pression.
        const observation = preuve ? creerObservationSse(selection.model) : undefined;
        if (observation) flux.on('data', observation.pousser);
        await pipeline(flux, sortie);
        if (observation) {
          publierPreuve(preuve.observer, etablirPreuve({
            etat: observation.terminer(), budget: budget.valeur, maximum: preuve.maximum, declare: budget.declare,
            threadId, requeteClientId, dureeMs: Math.round(performance.now() - debut),
          }));
        }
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
