import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as attendre } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { canauxServicesAccess, demarrerPontLoopback, indexerServicesCloudflare } from './pont-loopback.mjs';
import { chargerRessourcesWeb } from './ressources-web.mjs';
import { ouvrirRegistreIntentions } from './registre-intentions.mjs';
import { creerAuthentification } from './authentification.mjs';
import { creerVerificationAccess, lireServicesAccess } from './acces-cloudflare.mjs';

const [binaire, dossier, variante, ...extra] = process.argv.slice(2);
const sondePanne = variante === '--sonde-panne';
const sondeRegistre = variante === '--sonde-registre';
// Variante exacte, strictement dérivée de --qwen4-labo (relais labo fixe 127.0.0.1:18081).
const preuveNative = variante === '--qwen4-labo-preuve-native';
const qwenLabo = variante === '--qwen4-labo' || preuveNative;
const service = variante === '--service';
const moteurLocal = qwenLabo || service;
const laboAuthentifie = variante === '--labo-authentifie' || moteurLocal;
const nomProjet = service ? 'projets' : 'catalogue';
const perteDemarrage = /^--sonde-demarrage=(perte|retard|inconnu)$/u.exec(variante ?? '')?.[1];
if (extra.length || (variante && !sondePanne && !sondeRegistre && !laboAuthentifie && !perteDemarrage)
    || !isAbsolute(binaire ?? '') || !isAbsolute(dossier ?? '')) {
  throw new Error('Indiquer un binaire Codex et un dossier d’artefacts existant par leurs chemins absolus.');
}
const authentification = laboAuthentifie ? await creerAuthentification({
  comptes: [{ identifiant: process.env.OXX_IDENTIFIANT, secret: process.env.OXX_SECRET, projets: [nomProjet] }],
  dureeAccesMs: process.env.OXX_DUREE_ACCES_MS === undefined ? undefined : Number(process.env.OXX_DUREE_ACCES_MS),
}) : undefined;
if (laboAuthentifie) delete process.env.OXX_SECRET;
// Comptes Cloudflare Access du service : tableau explicite OXX_ACCESS_COMPTES (adresse, identité, périmètre),
// ou ancien OXX_ACCESS_EMAIL seul lié au compte local. Les deux à la fois sont refusés. Aucune adresse n’est
// reprise dans un message, un journal ou l’environnement de l’app-server.
const comptesCloudflareBruts = service ? process.env.OXX_ACCESS_COMPTES || undefined : undefined;
const emailCloudflare = service ? process.env.OXX_ACCESS_EMAIL || undefined : undefined;
delete process.env.OXX_ACCESS_COMPTES;
delete process.env.OXX_ACCESS_EMAIL;
if (comptesCloudflareBruts && emailCloudflare) {
  throw new Error('Configuration Cloudflare Access ambiguë : OXX_ACCESS_COMPTES et OXX_ACCESS_EMAIL sont exclusifs.');
}
function lireComptesCloudflare(brut) {
  let comptes;
  try { comptes = JSON.parse(brut); } catch { /* Refus explicite ci-dessous, sans écho du contenu. */ }
  if (!Array.isArray(comptes) || comptes.length === 0 || comptes.length > 16) {
    throw new Error('OXX_ACCESS_COMPTES invalide : tableau JSON de 1 à 16 comptes attendu.');
  }
  return comptes.map((compte, rang) => {
    const cles = compte && typeof compte === 'object' && !Array.isArray(compte) ? Object.keys(compte).sort() : [];
    if (cles.join(',') !== 'email,identifiant,projets' || !Array.isArray(compte.projets) ||
        !compte.projets.every((projet) => projet === nomProjet)) {
      throw new Error(`OXX_ACCESS_COMPTES invalide : l’entrée ${rang + 1} exige exactement email, identifiant ` +
        `et projets, avec un périmètre explicite parmi ["${nomProjet}"].`);
    }
    return { email: compte.email, identifiant: compte.identifiant, projets: [...compte.projets] };
  });
}
const comptesCloudflare = comptesCloudflareBruts ? lireComptesCloudflare(comptesCloudflareBruts)
  : emailCloudflare ? [{ email: emailCloudflare, identifiant: process.env.OXX_IDENTIFIANT, projets: [nomProjet] }]
    : undefined;
if (comptesCloudflare) {
  const { indexerComptesCloudflare } = await import('./pont-loopback.mjs');
  // Même validation que le pont, mais avant le lancement de l’app-server.
  try { indexerComptesCloudflare(comptesCloudflare); }
  catch { throw new Error('Comptes Cloudflare Access invalides ou ambigus (adresse, identité unique, périmètre).'); }
}
// Identités de service Access (opt-in) : OXX_ACCESS_SERVICES ne porte que le chemin absolu d’un fichier privé
// { "version": 1, "services": [...] } (Client IDs publics, identifiants, projets, révocation ; jamais de Client
// Secret). Hors mode service, la variable est ignorée et retirée. Aucun message ne cite le chemin ni le contenu.
const cheminServicesCloudflare = service ? process.env.OXX_ACCESS_SERVICES || undefined : undefined;
delete process.env.OXX_ACCESS_SERVICES;
if (cheminServicesCloudflare && !comptesCloudflare) {
  throw new Error('Les identités de service Cloudflare Access exigent accessComptes ou accessEmail pour les humains.');
}
const clesServiceFichier = 'canal,clientId,identifiant,projets,revoque';
function validerServicesCloudflare(services) {
  // Forme stricte au démarrage : cinq champs explicites, canal connu, périmètre non vide parmi les projets servis.
  if (!Array.isArray(services) || services.length === 0 || services.length > canauxServicesAccess.length) {
    throw new Error();
  }
  const copie = services.map((entree) => {
    const cles = entree && typeof entree === 'object' && !Array.isArray(entree) &&
      Object.getPrototypeOf(entree) === Object.prototype ? Object.keys(entree).sort().join(',') : '';
    if (cles !== clesServiceFichier || !canauxServicesAccess.includes(entree.canal) ||
        typeof entree.revoque !== 'boolean' || !Array.isArray(entree.projets) || entree.projets.length === 0 ||
        !entree.projets.every((projet) => projet === nomProjet)) {
      throw new Error();
    }
    return { canal: entree.canal, clientId: entree.clientId, identifiant: entree.identifiant,
      projets: [...entree.projets], revoque: entree.revoque };
  });
  // Aucun identifiant de service ne reprend celui du compte local ou d’un humain, casse comprise.
  const reserves = [process.env.OXX_IDENTIFIANT, ...comptesCloudflare.map(({ identifiant }) => identifiant)]
    .filter((identifiant) => typeof identifiant === 'string');
  const reservesMinuscules = new Set(reserves.map((identifiant) => identifiant.toLowerCase()));
  if (copie.some(({ identifiant }) => typeof identifiant !== 'string' || reservesMinuscules.has(identifiant.toLowerCase()))) {
    throw new Error();
  }
  indexerServicesCloudflare(copie, { identifiantsReserves: new Set(reserves) });
  return copie;
}
let servicesCloudflare;
if (cheminServicesCloudflare) {
  let services;
  try { services = await lireServicesAccess(cheminServicesCloudflare); }
  catch { throw new Error('Configuration des services Cloudflare Access illisible ou invalide.'); }
  try { servicesCloudflare = validerServicesCloudflare(services); }
  catch {
    throw new Error('Services Cloudflare Access invalides ou ambigus (canal cli/windows/navigateur unique, ' +
      `Client ID, identifiant distinct des humains et du compte local, projets explicites parmi ["${nomProjet}"], ` +
      'revoque booléen).');
  }
}
const accesCloudflare = comptesCloudflare ? {
  verifier: creerVerificationAccess({
    emetteur: process.env.OXX_ACCESS_ISSUER, audience: process.env.OXX_ACCESS_AUDIENCE,
  }),
  comptes: comptesCloudflare,
  ...(servicesCloudflare && { services: servicesCloudflare }),
} : undefined;
const depot = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
const parent = await realpath(dossier);
const chemin = relative(depot, parent);
if (!isAbsolute(chemin) && chemin !== '..' && !chemin.startsWith('..' + sep)) {
  throw new Error('Le dossier des artefacts doit être extérieur au dépôt.');
}
const passage = await mkdtemp(join(parent, 'web-codex-cpu-'));
let maison = join(passage, 'codex');
const registrePartage = laboAuthentifie ? process.env.OXX_REGISTRE_ADMISSION_LABO : undefined;
const cheminEtat = laboAuthentifie ? process.env.OXX_ETAT_LABO : undefined;
const preuveFinaleDurable = moteurLocal || Boolean(cheminEtat);
const cheminProjet = service ? process.env.OXX_PROJET_SERVICE : undefined;
if ((moteurLocal || cheminEtat) && !registrePartage) throw new Error('Un registre d’admission est requis.');
const budgetBrut = preuveNative ? process.env.OXX_BUDGET_PREUVE_NATIVE_LABO : undefined;
const budgetPreuveNative = /^[1-9][0-9]{0,5}$/u.test(budgetBrut ?? '') ? Number(budgetBrut) : undefined;
if (preuveNative && (service || !cheminEtat || !registrePartage || !budgetPreuveNative || budgetPreuveNative > 131_072)) {
  throw new Error('La preuve native de laboratoire exige OXX_ETAT_LABO, OXX_REGISTRE_ADMISSION_LABO et ' +
    'OXX_BUDGET_PREUVE_NATIVE_LABO entier explicite entre 1 et 131072.');
}
if (service && (!cheminEtat || !isAbsolute(cheminProjet ?? '') || !process.env.OXX_ORIGINE_HTTPS)) {
  throw new Error('Le service exige une origine HTTPS, un état durable et un projet local absolu.');
}
const projetService = service ? await realpath(cheminProjet) : undefined;
let fichierRegistre = join(passage, 'intentions.sqlite');
let cleRegistre = randomBytes(32);
if (registrePartage) {
  if (!isAbsolute(registrePartage)) throw new Error('Chemin absolu du registre de laboratoire requis.');
  fichierRegistre = await realpath(registrePartage);
  const relatif = relative(parent, fichierRegistre);
  if (isAbsolute(relatif) || relatif === '..' || relatif.startsWith('..' + sep)) {
    throw new Error('Le registre doit se trouver dans le dossier du laboratoire.');
  }
  const secretIntention = process.env.OXX_CLE_INTENTIONS_LABO;
  if (!/^[0-9a-f]{64}$/iu.test(secretIntention ?? '')) throw new Error('Clé du registre de laboratoire invalide.');
  cleRegistre = Buffer.from(secretIntention, 'hex');
  delete process.env.OXX_CLE_INTENTIONS_LABO;
}

const modele = 'qwen4-35b-a3b';
const cleSimulateur = randomUUID();
const delaiSondeMs = 1200;
const consigneArret = 'attends une interruption';
const demande = { id: 'remise', header: 'Remise', question: 'Valider cette remise simulée ?', options: [
  { label: 'Confirmer', description: 'Clôturer la remise fictive.' },
  { label: 'Annuler', description: 'Conserver le brouillon.' },
] };
const appels = new Map();
const statutsTerminaux = new Set(['completed', 'interrupted', 'failed']);
const mesures = { requetes: 0, fluxInterrompus: 0, confirmations: 0, remisesJsonRpc: 0, proxy: 0 };
const mesureRegistre = { lecturesNatives: 0, preuvesAcceptees: 0, departsRpc: 0, reouvertures: 0 };
// Reçus natifs v2 : mémoire bornée en nombre de reçus et de contextes de tour, jamais d’attente indéfinie.
const delaiRecuNatifMs = 240_000;
const recusNatifsMax = 32;
const contextesNatifsMax = 8;
const recusNatifs = new Map();
const contextesNatifs = new Map();
const orphelinsNatifs = new Map();
const filsNatifs = new Map();
let sequenceRecus = 0;
const mesurePreuveNative = { recus: 0, ecartes: 0, sansTour: 0, enregistrees: 0, classees: 0, refus: {} };

function emettre(res, numero, item, texte, attendre) {
  const response = { id: 'resp_web_' + numero, object: 'response', model: modele,
    usage: { input_tokens: 32, input_tokens_details: { cached_tokens: 0 }, output_tokens: 8,
      output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 40 } };
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  let sequence_number = 0;
  const send = (type, params) => res.write('event: ' + type + '\ndata: ' +
    JSON.stringify({ type, ...params, sequence_number: sequence_number++ }) + '\n\n');
  send('response.created', { response: { ...response, output: [], status: 'in_progress' } });
  const initial = item.type === 'message' ? { content: [] } : { arguments: '' };
  send('response.output_item.added', { output_index: 0, item: { ...item, ...initial, status: 'in_progress' } });
  if (item.type === 'message') {
    send('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: texte });
  }
  if (attendre) {
    res.once('close', () => { if (!res.writableEnded) mesures.fluxInterrompus += 1; });
    return;
  }
  send('response.output_item.done', { output_index: 0, item });
  send('response.completed', { response: { ...response, output: [item], status: 'completed' } });
  res.end();
}

const mock = createServer(async (req, res) => {
  const demandeActive = actif;
  try {
    if (req.method === 'GET' && req.url === '/v1/models' &&
        req.headers.authorization === 'Bearer ' + cleSimulateur) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ object: 'list', data: [{ id: modele }] }));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/responses' ||
        req.headers.authorization !== 'Bearer ' + cleSimulateur) { res.writeHead(404).end(); return; }
    let brut = '';
    req.setEncoding('utf8');
    for await (const partie of req) {
      brut += partie;
      if (brut.length > 512 * 1024) { res.writeHead(413).end(); return; }
    }
    const body = JSON.parse(brut);
    if (body.model !== modele || body.stream !== true || !Array.isArray(body.input)) {
      res.writeHead(422).end();
      return;
    }
    const numero = ++mesures.requetes;
    const debutTour = body.input.findLastIndex((item) => item.type === 'message' && item.role === 'user');
    const texte = body.input[debutTour]?.content?.find((i) => i.type === 'input_text')?.text ?? '';
    const derniers = body.input.slice(debutTour + 1);
    const retours = derniers.filter((item) => item.type === 'function_call_output');
    const [retour] = retours;
    if (!demandeActive || actif !== demandeActive || retours.length > 1 ||
        (retour && appels.get(retour.call_id) !== demandeActive)) {
      res.writeHead(422).end();
      return;
    }
    if (!retour && /confirmation/iu.test(texte)) {
      if (!body.tools?.some(({ name }) => name === 'request_user_input')) { res.writeHead(422).end(); return; }
      const call_id = 'confirm_web_' + numero;
      appels.set(call_id, demandeActive);
      emettre(res, numero, { type: 'function_call', id: call_id, call_id, name: 'request_user_input',
        arguments: JSON.stringify({ questions: [demande] }), status: 'completed' });
      return;
    }
    let reponse = 'Le message est arrivé dans le simulateur OXX.';
    if (retour) {
      const decision = JSON.parse(retour.output).answers.remise?.answers[0];
      if (!['Confirmer', 'Annuler'].includes(decision)) { res.writeHead(422).end(); return; }
      appels.delete(retour.call_id);
      mesures.confirmations += 1;
      reponse = decision === 'Confirmer' ? 'Remise fictive confirmée.' : 'Remise fictive annulée.';
    }
    const attente = texte.toLowerCase().includes(consigneArret);
    if (attente) reponse = 'Le flux reste ouvert en attendant votre interruption.';
    emettre(res, numero, { type: 'message', id: 'msg_web_' + numero, role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: reponse, annotations: [] }] }, reponse, attente);
  } catch {
    if (!res.headersSent) res.writeHead(400).end();
    else res.end();
  }
});
const proxy = createServer((_, res) => { mesures.proxy += 1; res.writeHead(403).end(); });
proxy.on('connect', (_, socket) => { mesures.proxy += 1; socket.destroy(); });

let pont;
let relaisQwen;
let etatLabo;
let enfant;
let ferme = false;
let moteurArrete = false;
let arret;
let registre;
let reconciliation;
let generationMoteur = randomUUID();
const journaux = new Map();
let ep = randomUUID();
const pactes = new Map();
const fins = new Map();
let sequenceFin = 0;
let rpcId = 0;
let actif;
let defautDemarrage;

function reponse(statut, verdict, autres = {}) {
  return { statut, corps: { verdict, ...autres } };
}

function verifierProfil(resultat, production) {
  return resultat?.sandbox?.type === 'readOnly' && resultat.sandbox.networkAccess === false &&
    resultat.approvalPolicy === 'never' &&
    (!production || resultat.activePermissionProfile?.id === 'oxx_service');
}

function envoyer(trame) {
  if (ferme || moteurArrete || !enfant?.stdin.writable) throw new Error('App-server fermé.');
  return new Promise((ok, echec) =>
    enfant.stdin.write(JSON.stringify(trame) + '\n', (erreur) => erreur ? echec(erreur) : ok()));
}

function appeler(method, params, delaiMs = 5000) {
  return new Promise((ok, echec) => {
    const id = ++rpcId;
    const avecDefaut = perteDemarrage && !defautDemarrage && method === 'turn/start';
    if (avecDefaut) {
      defautDemarrage = { id, session: params.threadId };
      mesures.sondeDemarrage = { mode: perteDemarrage, reponsesInterceptees: 0, finNative: false };
    }
    const delai = setTimeout(() => {
      pactes.delete(id);
      echec(new Error('Délai JSON-RPC écoulé.'));
    }, avecDefaut ? 800 : delaiMs);
    const refuser = (erreur) => { pactes.delete(id); clearTimeout(delai); echec(erreur); };
    pactes.set(id, { recevoir: (message) => { clearTimeout(delai); ok(message); }, refuser });
    try { envoyer({ id, method, params }).catch(refuser); }
    catch (erreur) { refuser(erreur); }
  });
}

function libererTour(entree) {
  if (actif !== entree) return;
  for (const [id, appel] of appels) if (appel === entree) appels.delete(id);
  actif = null;
}

async function constaterFinTour(entree) {
  if (!registrePartage) {
    libererTour(entree);
    return;
  }
  if (entree.finObservee) return;
  entree.finObservee = true;
  for (let tentative = 0; tentative < 3; tentative++) {
    if (actif !== entree || ferme || moteurArrete || await reconcilierIntention()) return;
    await attendre(50);
  }
}

function associerTour(entree, id) {
  if (typeof id !== 'string' || !id || (entree.tour && entree.tour !== id)) return false;
  const fin = fins.get(JSON.stringify([entree.session, id]));
  if (fin !== undefined && fin <= entree.depuis) return false;
  entree.tour = id;
  if (fin !== undefined) void constaterFinTour(entree);
  return true;
}

function recevoir(message) {
  if (moteurArrete) return;
  if (message.id !== undefined && !message.method) {
    const attente = pactes.get(message.id);
    pactes.delete(message.id);
    attente?.recevoir(message);
    return;
  }
  const { threadId: session, turn: tour, turnId, item } = message.params ?? {};
  const candidate = journaux.get(session)?.recevoir(message, ep);
  if (candidate && actif?.session === session && (!actif.tour || actif.tour === candidate.tour)) {
    actif.finale = candidate;
  }
  if (preuveNative && message.method === 'turn/completed' && typeof tour?.id === 'string') {
    // Reçu déjà scellé alors que le journal n’avait pas encore clos le tour : classer maintenant.
    const contexte = contextesNatifs.get(JSON.stringify([session, tour.id]));
    if (contexte?.etat === 'scelle') classerPreuveNative(contexte);
  }
  if (actif && actif.session === session && ['item/started', 'item/completed'].includes(message.method)
      && item?.type === 'userMessage' && item.clientId === actif.clientId
      && item.content?.some(({ type, text }) => type === 'text' && text === actif.texte)) {
    associerTour(actif, turnId);
  }
  if (message.method !== 'turn/completed' || typeof session !== 'string' ||
      typeof tour?.id !== 'string' || !statutsTerminaux.has(tour.status)) return;
  const cle = JSON.stringify([session, tour.id]);
  if (!fins.has(cle)) fins.set(cle, ++sequenceFin);
  if (actif?.session === session && actif.tour === tour.id) void constaterFinTour(actif);
}

function transmettre(message) {
  // Le banc seul intercepte la réponse de la première demande. Les notifications viennent de l’app-server réel.
  if (!defautDemarrage) return recevoir(message);
  const controle = mesures.sondeDemarrage;
  if (message.id === defautDemarrage.id && !message.method) {
    controle.reponsesInterceptees++;
    if (perteDemarrage === 'retard') {
      if (controle.finNative) recevoir(message);
      else defautDemarrage.reponse = message;
    }
    return;
  }
  if (message.params?.threadId !== defautDemarrage.session || controle.finNative) return recevoir(message);
  if (perteDemarrage !== 'inconnu') recevoir(message);
  if (message.method === 'turn/completed' && statutsTerminaux.has(message.params.turn?.status)) {
    controle.finNative = true;
    if (defautDemarrage.reponse) recevoir(defautDemarrage.reponse);
  }
}

function constaterPanne(code, signal) {
  if (ferme || moteurArrete) return;
  moteurArrete = true;
  mesures.panne = { code, signal };
  actif = null;
  appels.clear();
  for (const pacte of pactes.values()) pacte.refuser(new Error('App-server arrêté.'));
  for (const journal of journaux.values()) journal.clore({ moteurArrete: true });
  console.error('App-server arrêté. Le journal reste consultable.');
}

function reconcilierIntention() {
  if (reconciliation) return reconciliation;
  const courant = registre;
  const generation = generationMoteur;
  let session;
  try { session = courant?.lireSessionEnAttente(); }
  catch { return false; }
  if (!journaux.has(session)) return false;
  const entree = actif;
  reconciliation = (async () => {
    try {
      mesureRegistre.lecturesNatives++;
      const { result } = await appeler('thread/read', { threadId: session, includeTurns: true });
      if (courant !== registre || generation !== generationMoteur || moteurArrete || ferme) return false;
      const candidate = entree?.finale;
      const finale = result?.thread?.historyMode === 'paginated' && candidate && candidate.tour === entree.tour
        ? { projet: entree.projet, itemId: candidate.itemId, texte: candidate.texte } : undefined;
      const { verdict, finalePersistee } = courant.reconcilier({ generation, thread: result?.thread, finale });
      if (verdict !== 'reconciliee') return false;
      if (finalePersistee) candidate.publier();
      mesureRegistre.preuvesAcceptees++;
      // Fin et admission déjà closes par le registre ; le reçu natif ne fait que s’y joindre ensuite.
      if (preuveNative) {
        try { ouvrirContextePreuveNative(entree, session, generation, courant, result.thread); }
        catch { noterRefusNatif('contexte_impossible'); }
      }
      if (entree?.session === session) libererTour(entree);
      return true;
    } catch { return false; }
    finally { reconciliation = undefined; }
  })();
  return reconciliation;
}

function empreinteTexte(texte) {
  return 'sha256:' + createHash('sha256').update(texte, 'utf8').digest('hex');
}

function noterRefusNatif(motif, scelle = false) {
  mesurePreuveNative.refus[motif] = (mesurePreuveNative.refus[motif] ?? 0) + 1;
  console.error(scelle
    ? `Reçu natif scellé, classement reporté (${motif}) : la restauration durable le reclassera.`
    : `Fin native non prouvée (${motif}) : la réponse reste visible, sans classement ni rejeu.`);
}

// Projection EXACTE attendue par le registre ; undefined : étape non finale ignorée ; null : reçu douteux.
function projeterRecuNatif(recu) {
  if (recu.concluante !== true) return null;
  const partielle = recu.finAttestable === false &&
    (recu.issue === 'troncature_native' || recu.issue === 'troncature_contexte');
  if (recu.finAttestable !== true && !partielle) return undefined;
  const motif = recu.motifNatif;
  if (typeof recu.tourId !== 'string' || typeof recu.reponseId !== 'string' || typeof recu.itemIdNatif !== 'string' ||
      typeof recu.empreinteMessage !== 'string' || motif === null || typeof motif !== 'object' ||
      typeof motif.type !== 'string' || typeof motif.truncated !== 'boolean') return null;
  return Object.freeze({
    concluante: true, finAttestable: recu.finAttestable, threadId: recu.threadId, tourId: recu.tourId,
    reponseId: recu.reponseId, itemIdNatif: recu.itemIdNatif, empreinteMessage: recu.empreinteMessage,
    motifNatif: Object.freeze({ type: motif.type, truncated: motif.truncated }),
    issue: recu.finAttestable ? 'complete' : 'partielle',
  });
}

function conclurePreuveNative(contexte, motif) {
  if (contexte.etat === 'close') return;
  const scelle = contexte.etat === 'scelle';
  contexte.etat = 'close';
  contexte.thread = undefined;
  clearTimeout(contexte.minuterie);
  if (contextesNatifs.get(contexte.cle) === contexte) contextesNatifs.delete(contexte.cle);
  recusNatifs.delete(contexte.cle);
  if (motif === 'classee') mesurePreuveNative.classees++;
  else noterRefusNatif(motif, scelle);
}

function classerPreuveNative(contexte) {
  if (contexte.etat !== 'scelle') return;
  const journal = journaux.get(contexte.session);
  if (ferme || journal !== contexte.journal || ep !== contexte.epoque || typeof journal?.classerReponseNative !== 'function') {
    return conclurePreuveNative(contexte, 'journal_renouvele');
  }
  let verdict;
  try {
    ({ verdict } = journal.classerReponseNative({ session: contexte.session, epoque: contexte.epoque,
      tour: contexte.tour, itemId: contexte.itemId, issue: contexte.issue }));
  } catch { verdict = 'impossible'; }
  if (verdict === 'classee' || verdict === 'deja_classee') return conclurePreuveNative(contexte, 'classee');
  // tour_ouvert : le turn/completed du journal reprendra le classement, sous la même échéance.
  if (verdict !== 'tour_ouvert') conclurePreuveNative(contexte, 'classement_' + verdict);
}

function tenterPreuveNative(contexte) {
  if (contexte.etat !== 'attente') return;
  if (ferme || registre !== contexte.registre || generationMoteur !== contexte.generation) {
    return conclurePreuveNative(contexte, 'contexte_perime');
  }
  if ((orphelinsNatifs.get(contexte.session) ?? 0) > contexte.debutRecus) {
    return conclurePreuveNative(contexte, 'recu_sans_tour');
  }
  const seau = recusNatifs.get(contexte.cle);
  if (!seau) return;
  if (seau.douteux || seau.generation !== contexte.generation || seau.projetables.length > 1) {
    return conclurePreuveNative(contexte, 'recu_ambigu');
  }
  const [preuve] = seau.projetables;
  if (!preuve) return;
  if (preuve.threadId !== contexte.session || preuve.tourId !== contexte.tour || filsNatifs.get(preuve.threadId) !== contexte.projet ||
      preuve.itemIdNatif !== contexte.itemId || preuve.empreinteMessage !== contexte.empreinte) {
    return conclurePreuveNative(contexte, 'recu_discordant');
  }
  let verdict;
  try {
    ({ verdict } = contexte.registre.attesterPreuveNativeLabo({ clientId: contexte.clientId,
      generation: contexte.generation, thread: contexte.thread, preuve }));
  } catch { verdict = 'indisponible'; }
  if (verdict !== 'preuve_enregistree' && verdict !== 'preuve_deja_enregistree') {
    return conclurePreuveNative(contexte, 'registre_' + verdict);
  }
  mesurePreuveNative.enregistrees++;
  contexte.etat = 'scelle';
  contexte.issue = preuve.issue;
  contexte.thread = undefined;
  classerPreuveNative(contexte);
}

// Observateur passif du relais : filtre fil connu, tour, génération ; ne touche jamais au flux ni aux tours.
function recevoirRecuNatif(recu) {
  mesurePreuveNative.recus++;
  const sequence = ++sequenceRecus;
  const session = recu?.threadId;
  if (ferme || recu?.version !== 2 || typeof session !== 'string' || !filsNatifs.has(session)) {
    mesurePreuveNative.ecartes++;
    return;
  }
  if (typeof recu.tourId !== 'string') {
    // Reçu non attribuable sur ce fil : tout tour en attente du même fil devient ambigu.
    mesurePreuveNative.sansTour++;
    orphelinsNatifs.set(session, sequence);
    for (const contexte of [...contextesNatifs.values()]) {
      if (contexte.session === session && contexte.etat === 'attente') conclurePreuveNative(contexte, 'recu_sans_tour');
    }
    return;
  }
  const instant = performance.now();
  const cle = JSON.stringify([session, recu.tourId]);
  let seau = recusNatifs.get(cle);
  if (!seau) {
    for (const [ancienne, autre] of recusNatifs) {
      if (recusNatifs.size < recusNatifsMax && instant - autre.instant < delaiRecuNatifMs) break;
      recusNatifs.delete(ancienne);
      const lie = contextesNatifs.get(ancienne);
      if (lie?.etat === 'attente') conclurePreuveNative(lie, 'memoire_recus_saturee');
    }
    seau = { instant, generation: generationMoteur, projetables: [], douteux: false };
    recusNatifs.set(cle, seau);
  }
  if (seau.generation !== generationMoteur) seau.douteux = true;
  const projection = projeterRecuNatif(recu);
  if (projection === null) seau.douteux = true;
  else if (projection && seau.projetables.length < 2) seau.projetables.push(projection);
  const contexte = contextesNatifs.get(cle);
  if (contexte) tenterPreuveNative(contexte);
}

function ouvrirContextePreuveNative(entree, session, generation, courant, thread) {
  if (entree?.session !== session || typeof entree.clientId !== 'string') return noterRefusNatif('intention_hors_contexte');
  const candidats = Array.isArray(thread?.turns) ? thread.turns.filter((tour) => Array.isArray(tour?.items) &&
    tour.items.some((item) => item?.type === 'userMessage' && item.clientId === entree.clientId)) : [];
  const [tour] = candidats;
  if (candidats.length !== 1 || typeof tour.id !== 'string' || (entree.tour && entree.tour !== tour.id)) {
    return noterRefusNatif('relecture_ambigue');
  }
  const cle = JSON.stringify([session, tour.id]);
  if (contextesNatifs.has(cle)) return;
  const contexte = { cle, projet: entree.projet, session, tour: tour.id, clientId: entree.clientId, generation,
    registre: courant, thread, journal: journaux.get(session), epoque: ep, debutRecus: entree.debutRecus ?? 0,
    etat: 'attente' };
  const dernier = tour.items.at(-1);
  if (thread.historyMode !== 'paginated') return conclurePreuveNative(contexte, 'historique_non_pagine');
  if (filsNatifs.get(session) !== entree.projet) return conclurePreuveNative(contexte, 'projet_discordant');
  if (tour.status !== 'completed' && tour.status !== 'failed') return conclurePreuveNative(contexte, 'tour_' + tour.status);
  if (dernier?.type !== 'agentMessage' || typeof dernier.id !== 'string' || typeof dernier.text !== 'string' ||
      !dernier.text.trim()) return conclurePreuveNative(contexte, 'message_natif_absent');
  contexte.itemId = dernier.id;
  contexte.empreinte = empreinteTexte(dernier.text);
  for (const ancien of [...contextesNatifs.values()]) {
    if (contextesNatifs.size < contextesNatifsMax) break;
    conclurePreuveNative(ancien, 'memoire_contextes_saturee');
  }
  contexte.minuterie = setTimeout(() => conclurePreuveNative(contexte,
    contexte.etat === 'scelle' ? 'classement_hors_delai' : 'delai_recu_depasse'), delaiRecuNatifMs);
  contexte.minuterie.unref?.();
  contextesNatifs.set(cle, contexte);
  tenterPreuveNative(contexte);
}

async function verifierFilsCharges(sessions) {
  try {
    const { error, result } = await appeler('thread/loaded/list', {}, delaiSondeMs);
    if (error || !Array.isArray(result?.data) || !result.data.every((id) => typeof id === 'string')) return null;
    if (sessions.every(({ session }) => result.data.includes(session))) return true;
    return result.nextCursor === null ? false : null;
  } catch { return null; }
}

async function verifierMoteur(urlMoteur) {
  try {
    if (relaisQwen) {
      await relaisQwen.verifierMoteur(delaiSondeMs);
      return true;
    }
    if (!mock.listening) return false;
    const reponse = await fetch(urlMoteur + '/v1/models', {
      headers: { Authorization: 'Bearer ' + cleSimulateur }, redirect: 'error',
      signal: AbortSignal.timeout(delaiSondeMs),
    });
    if (reponse.status !== 200) {
      await reponse.body?.cancel();
      return false;
    }
    const catalogue = await reponse.json();
    if (catalogue?.object !== 'list' || !Array.isArray(catalogue.data)) return null;
    return catalogue.data.some((entree) => entree?.id === modele);
  } catch (erreur) {
    return erreur?.code === 'moteur_indisponible' || erreur?.cause?.code === 'ECONNREFUSED' ? false : null;
  }
}

async function fermer() {
  if (arret) return arret;
  ferme = true;
  arret = (async () => {
    process.stdin.pause();
    await pont?.fermer();
    if (enfant?.pid && enfant.exitCode === null && enfant.signalCode === null) {
      const fin = once(enfant, 'exit', { signal: AbortSignal.timeout(3000) });
      enfant.stdin.end();
      try { await fin; }
      catch {
        if (enfant.exitCode === null && enfant.signalCode === null) {
          const finForcee = once(enfant, 'exit', { signal: AbortSignal.timeout(3000) });
          enfant.kill();
          await finForcee;
        }
      }
    }
    await relaisQwen?.fermer();
    for (const serveur of [mock, proxy]) {
      if (serveur.listening) { serveur.closeAllConnections(); serveur.close(); }
    }
    registre?.fermer();
    await etatLabo?.fermer();
    if (sondeRegistre || registrePartage) mesures.registre = mesureRegistre;
    for (const contexte of contextesNatifs.values()) clearTimeout(contexte.minuterie);
    if (preuveNative) mesures.preuveNative = { ...mesurePreuveNative, enAttente: contextesNatifs.size };
    await writeFile(join(passage, 'bilan.json'), JSON.stringify(mesures, null, 2) + '\n');
  })();
  return arret;
}

try {
  const projets = new Map([[nomProjet, service ? 'Projets locaux' : 'Atelier catalogue']]);
  if (!cheminEtat) projets.set('stock', 'Atelier stock');
  if (cheminEtat) {
    const { ouvrirEtatLabo } = await import('./etat-labo.mjs');
    etatLabo = await ouvrirEtatLabo(cheminEtat, { parent, projets: [...projets.keys()] });
    maison = etatLabo.maison;
  } else {
    await mkdir(maison);
  }
  registre = ouvrirRegistreIntentions(fichierRegistre, cleRegistre, { admissionPartagee: Boolean(registrePartage),
    ...(preuveNative && { preuveNativeStricteLabo: true }) });
  if (preuveNative && (typeof registre.attesterPreuveNativeLabo !== 'function' ||
      typeof registre.verifierPreuveNativeLabo !== 'function')) {
    throw new Error('Le registre de laboratoire n’offre pas la preuve native stricte.');
  }
  for (const serveur of moteurLocal ? [proxy] : [mock, proxy]) {
    const pret = once(serveur, 'listening');
    serveur.listen(0, '127.0.0.1');
    await pret;
  }
  const url = (serveur) => 'http://127.0.0.1:' + serveur.address().port;
  let urlMoteur = moteurLocal ? undefined : url(mock);
  if (moteurLocal) {
    const { demarrerRelaisQwenLabo } = await import('./moteur-qwen-labo.mjs');
    relaisQwen = await demarrerRelaisQwenLabo({ cleMoteur: service ? undefined : process.env.COREX_LAB_API_KEY,
      cleApp: cleSimulateur, production: service,
      ...(preuveNative && { preuveBudgetLabo: { maximum: budgetPreuveNative, observer: recevoirRecuNatif,
        exigerMotifNatif: true } }) });
    await relaisQwen.verifierMoteur();
    urlMoteur = relaisQwen.url;
    delete process.env.COREX_LAB_API_KEY;
    delete process.env.COREX_PROD_API_KEY;
  }
  const config = await readFile(new URL('config-labo.example.toml', import.meta.url), 'utf8');
  let isolement = config
    .replace('http://127.0.0.1:18081/v1', urlMoteur + '/v1')
    .replace('wire_api = "responses"', 'wire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0')
    .replace('sandbox_mode = "workspace-write"', 'sandbox_mode = "read-only"')
    .replace('approval_policy = "on-request"', 'approval_policy = "never"')
    .replace('[features]', '[features]\nshell_tool = false\nshell_snapshot = false\ndefault_mode_request_user_input = true');
  if (service) {
    isolement = isolement.replace('sandbox_mode = "read-only"', 'default_permissions = "oxx_service"')
      .replace(/\[sandbox_workspace_write\]\r?\nnetwork_access = false/u, '[windows]\nsandbox = "mxc"\n\n' +
        '[permissions.oxx_service.filesystem]\n":minimal" = "read"\n' +
        JSON.stringify(projetService) + ' = "read"\n\n[permissions.oxx_service.network]\nenabled = false');
  }
  for (const ligne of [`base_url = "${urlMoteur}/v1"`, service ? 'default_permissions = "oxx_service"' : 'sandbox_mode = "read-only"',
    'approval_policy = "never"', 'shell_tool = false', 'requires_openai_auth = false']) {
    if (!isolement.split(/\r?\n/u).includes(ligne)) throw new Error('Profil synthétique incompatible.');
  }
  await writeFile(join(maison, 'config.toml'), isolement);
  const clesEnv = service
    ? /^(path|systemroot|windir|comspec|pathext|temp|tmp|systemdrive|processor_architecture|localappdata|userprofile)$/iu
    : /^(path|systemroot|windir|comspec|pathext|temp|tmp|systemdrive|processor_architecture)$/iu;
  const env = Object.fromEntries(Object.entries(process.env).filter(([cle]) => clesEnv.test(cle)));
  Object.assign(env, { CODEX_HOME: maison, COREX_LAB_API_KEY: cleSimulateur, NO_PROXY: '127.0.0.1',
    HTTP_PROXY: url(proxy), HTTPS_PROXY: url(proxy), ALL_PROXY: url(proxy) });
  enfant = spawn(binaire, ['app-server', '--listen', 'stdio://', '--strict-config',
    '-c', 'project_doc_max_bytes=0'], { cwd: passage, env, windowsHide: true });
  enfant.stdin.on('error', () => {});
  enfant.stderr.resume();
  enfant.once('error', () => constaterPanne(null, null));
  enfant.once('close', constaterPanne);
  createInterface({ input: enfant.stdout }).on('line', (ligne) => {
    try { transmettre(JSON.parse(ligne)); }
    catch {
      constaterPanne(null, null);
      enfant.kill();
    }
  });
  const init = await appeler('initialize', { clientInfo: { name: 'oxx_web_cpu', version: '0.1' },
    capabilities: { experimentalApi: true } });
  if (!init.result?.userAgent) throw new Error('Initialisation refusée.');
  await envoyer({ method: 'initialized' });
  if (service && (await appeler('windowsSandbox/readiness')).result?.status !== 'ready') {
    throw new Error('Le bac à sable Windows MXC du service doit être prêt.');
  }
  const sessions = [];
  const historiques = new Map();
  for (const [projet, titre] of projets) {
    const cwd = projetService ?? etatLabo?.dossierProjet(projet) ?? join(passage, projet);
    if (!etatLabo) await mkdir(cwd);
    const permissions = service ? { permissions: 'oxx_service' } : { sandbox: 'read-only' };
    const ancien = etatLabo?.sessions?.find((session) => session.projet === projet);
    if (ancien) {
      const { result } = await appeler('thread/resume', { threadId: ancien.session, cwd, ...permissions });
      if (result?.thread?.id !== ancien.session || await realpath(result.thread.cwd) !== await realpath(cwd) ||
          !verifierProfil(result, service)) {
        throw new Error('Le fil persistant ne correspond plus à son projet de laboratoire.');
      }
      const lecture = await appeler('thread/read', { threadId: ancien.session, includeTurns: true });
      const historique = lecture.result?.thread;
      if (historique?.id !== ancien.session || !registre.verifierHistorique(historique)) {
        throw new Error('L’historique natif ne correspond pas au registre du laboratoire.');
      }
      historiques.set(ancien.session, historique);
      sessions.push({ projet, titre, session: ancien.session });
      continue;
    }
    const { result } = await appeler('thread/start', { cwd, ephemeral: false, ...permissions,
      ...(preuveFinaleDurable && { historyMode: 'paginated' }) });
    const thread = result?.thread;
    if (!thread?.id || !verifierProfil(result, service) || (service && await realpath(thread.cwd) !== projetService)) {
      throw new Error('Création de session refusée.');
    }
    sessions.push({ projet, titre, session: thread.id });
  }
  for (const { projet, session } of sessions) filsNatifs.set(session, projet);
  if (etatLabo && !etatLabo.sessions) {
    await etatLabo.enregistrerSessions(sessions.map(({ projet, session }) => ({ projet, session })));
  }
  const sessionJeton = laboAuthentifie ? undefined : randomUUID();
  const ressourcesDemo = await chargerRessourcesWeb(laboAuthentifie ? undefined : { sessions, sessionJeton, tours: true });
  let reouverture = false;
  let controleDisponibilite;

  async function lireDisponibilite() {
    const etat = (tours) => ({ lecture: !ferme && sessions.every(({ session }) => journaux.has(session)), tours });
    const pontIndisponible = () => ferme || moteurArrete || reouverture || !enfant?.stdin.writable;
    if (pontIndisponible()) return etat('indisponible');
    const courant = registre;
    const generation = generationMoteur;
    const [fils, moteur] = await Promise.all([verifierFilsCharges(sessions), verifierMoteur(urlMoteur)]);
    if (pontIndisponible() || fils === false || moteur === false) return etat('indisponible');
    if (courant !== registre || generation !== generationMoteur) return etat('inconnu');

    let admission;
    try { admission = courant.lireDisponibilite(); }
    catch { return etat('inconnu'); }
    const { motif, intention } = admission;
    if (motif === 'admissions_fermees') return etat('indisponible');
    if (fils !== true || moteur !== true) return etat('inconnu');
    if (intention || actif) {
      if (registrePartage && motif !== 'travail_ouvert') return etat('inconnu');
      const tourActif = actif?.tour && !actif.finObservee && intention &&
        intention.clientId === actif.clientId && intention.session === actif.session &&
        intention.generation === generation && (!intention.tour || intention.tour === actif.tour);
      return etat(tourActif ? 'occupe' : 'inconnu');
    }
    return etat(motif === 'travail_ouvert' ? 'occupe' : 'pret');
  }

  function sonderDisponibilite() {
    controleDisponibilite ??= lireDisponibilite().finally(() => { controleDisponibilite = undefined; });
    return controleDisponibilite;
  }

  const tours = {
    async demarrer({ projet, session, autorise }, { texte, clientId }) {
      if (moteurArrete || ferme) return reponse(503, 'moteur_arrete');
      if (reouverture) return reponse(503, 'pont_indisponible');
      if (!autorise()) return reponse(403, 'projet_interdit');
      const courant = registre;
      const intention = { session, clientId, texte, generation: generationMoteur };
      let admission;
      try {
        admission = courant.reserver(intention, { admettreNouvelle: !actif });
        if (admission.verdict === 'intention_en_attente' && await reconcilierIntention()) {
          if (moteurArrete || ferme) return reponse(503, 'moteur_arrete');
          if (reouverture || courant !== registre || intention.generation !== generationMoteur) {
            return reponse(503, 'pont_indisponible');
          }
          if (!autorise()) return reponse(403, 'projet_interdit');
          admission = courant.reserver(intention, { admettreNouvelle: !actif });
        }
      } catch { return reponse(503, 'registre_indisponible'); }
      if (admission.verdict === 'intention_deja_enregistree') return reponse(409, 'demande_deja_traitee');
      if (admission.verdict === 'intention_conflictuelle') return reponse(409, 'demande_conflictuelle');
      if (admission.verdict === 'admission_indisponible') return reponse(409, 'corex_occupe');
      if (admission.verdict !== 'reservee') return reponse(409, 'tour_actif');
      const entree = { projet, session, clientId, texte, tour: null, depuis: sequenceFin, debutRecus: sequenceRecus };
      actif = entree;
      try {
        mesureRegistre.departsRpc++;
        const resultat = await appeler('turn/start', { threadId: session, clientUserMessageId: clientId,
          input: [{ type: 'text', text: texte, text_elements: [] }] });
        if (!resultat.error && associerTour(entree, resultat.result?.turn?.id)) {
          return reponse(200, 'demarre', { tour: entree.tour });
        }
        return reponse(502, 'envoi_incertain');
      } catch {
        return entree.tour ? reponse(200, 'demarre', { tour: entree.tour }) : reponse(502, 'envoi_incertain');
      }
    },
    async interrompre({ session, autorise }, tour) {
      if (moteurArrete) return reponse(503, 'moteur_arrete');
      if (!autorise()) return reponse(403, 'projet_interdit');
      if (actif?.tour !== tour || actif.session !== session) return reponse(409, 'tour_inactif');
      if (actif.interruption) return reponse(409, 'interruption_deja_demandee');
      const entree = actif;
      entree.interruption = true;
      try {
        const resultat = await appeler('turn/interrupt', { threadId: session, turnId: tour });
        if (resultat.error && actif === entree) entree.interruption = false;
        return resultat.error ? reponse(502, 'interruption_refusee') : reponse(200, 'interruption_demandee');
      } catch {
        return reponse(502, 'envoi_incertain');
      }
    },
  };
  async function ouvrirPont() {
    pont = await demarrerPontLoopback({
      ressourcesDemo, authentification, accesCloudflare, tours, sondeDisponibilite: sonderDisponibilite,
      moteur: service ? 'Qwen4' : qwenLabo ? 'Qwen4 · labo' : undefined,
      // Voie stricte : historique paginé conservé, mais aucune attestation locale ; seul le registre classe.
      attesterFinalesLocales: preuveFinaleDurable && !preuveNative,
      preuveFinaleDurable: preuveFinaleDurable && !preuveNative, port: service ? 8507 : 0,
      ...(preuveNative && { preuveNativeStricte: true,
        verifierPreuveNative: (requete) => registre?.verifierPreuveNativeLabo(requete) ?? null }),
      origineHttps: laboAuthentifie ? process.env.OXX_ORIGINE_HTTPS : undefined,
      envoyer: async (_, trame) => {
        await envoyer(trame);
        mesures.remisesJsonRpc++;
      },
    });
    for (const session of sessions) {
      if (sessionJeton) pont.autoriser({ jeton: sessionJeton, projet: session.projet });
      const journal = pont.ouvrirSession({ ...session, epoque: ep });
      const historique = historiques.get(session.session);
      if (historique) journal.restaurer({ id: historique.id, tours: historique.turns },
        historique.historyMode === 'paginated' ? (preuve) => registre.verifierFinale({
          ...preuve, projet: session.projet, session: session.session,
        }) : undefined);
      if (moteurArrete) journal.clore({ moteurArrete: true });
      journaux.set(session.session, journal);
    }
    console.log(pont.url);
  }
  async function reouvrirPont(changerGeneration) {
    if (actif || reouverture || moteurArrete || ferme) return;
    reouverture = true;
    try {
      await pont.fermer();
      const ancienRegistre = registre;
      registre = undefined;
      ancienRegistre.fermer();
      registre = ouvrirRegistreIntentions(fichierRegistre, cleRegistre);
      journaux.clear();
      fins.clear();
      ep = randomUUID();
      if (changerGeneration) generationMoteur = randomUUID();
      mesureRegistre.reouvertures++;
      if (!ferme) await ouvrirPont();
    } finally { reouverture = false; }
  }
  await ouvrirPont();
  process.stdin.setEncoding('utf8');
  createInterface({ input: process.stdin }).on('line', (ordre) => {
    const commande = ordre.trim();
    if (commande === 'q') void fermer();
    if (sondePanne && commande === 'panne' && actif && !moteurArrete) enfant.kill('SIGKILL');
    if (sondeRegistre && (commande === 'reouvrir' || commande === 'autre-generation')) {
      reouvrirPont(commande === 'autre-generation').catch(() => { process.exitCode = 1; void fermer(); });
    }
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void fermer(); });
} catch (erreur) {
  await fermer();
  throw erreur;
}
