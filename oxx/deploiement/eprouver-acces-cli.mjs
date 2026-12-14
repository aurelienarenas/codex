import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:https';
import { isAbsolute, join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { creerPasserelle } from './passerelle.mjs';
import { creerVerificationAccess } from '../server/acces-cloudflare.mjs';
import { creerAuthentification } from '../server/authentification.mjs';
import { demarrerPontLoopback } from '../server/pont-loopback.mjs';
import { chargerRessourcesWeb } from '../server/ressources-web.mjs';

const [artefacts, openssl, ...extra] = process.argv.slice(2);
const optionsExtra = new Map();
const extraAvecChemin = [];
for (let i = 0; i < extra.length; i++) {
  // --agents : parcours jeton de service (CLI, puis navigateur automatisé si --web-cli). Sans valeur.
  // --tache-labo : tâche d’agent de laboratoire (moteur simulé), exige --agents et --captures. Sans valeur.
  if (['--agents', '--tache-labo'].includes(extra[i]) && !optionsExtra.has(extra[i])) { optionsExtra.set(extra[i], true); continue; }
  assert.ok(['--web-cli', '--windows-exe', '--captures'].includes(extra[i]) && !optionsExtra.has(extra[i]) && isAbsolute(extra[i + 1] ?? ''),
    'Option inconnue, répétée ou sans chemin absolu : ' + extra[i]);
  optionsExtra.set(extra[i], extra[i + 1]);
  extraAvecChemin.push(extra[i], extra[++i]);
}
const agents = optionsExtra.has('--agents');
const tacheLabo = optionsExtra.has('--tache-labo');
assert.ok(!tacheLabo || (agents && optionsExtra.has('--captures')), '--tache-labo exige --agents et --captures CHEMIN_ABSOLU.');
assert.ok(extraAvecChemin.length % 2 === 0 && [artefacts, openssl].every((chemin) => isAbsolute(chemin ?? '')) &&
  (!optionsExtra.has('--web-cli') || /\.[cm]?js$/u.test(optionsExtra.get('--web-cli'))) &&
  (!optionsExtra.has('--windows-exe') || (process.platform === 'win32' && /\.exe$/iu.test(optionsExtra.get('--windows-exe')))),
  'Indiquer les chemins absolus du dossier d’artefacts existant et d’OpenSSL, puis éventuellement --web-cli CHEMIN_ABSOLU, --windows-exe CHEMIN_ABSOLU, ' +
  '--captures CHEMIN_ABSOLU, --agents et --tache-labo.');
const webCli = optionsExtra.get('--web-cli');
const windowsExe = optionsExtra.has('--windows-exe') ? await realpath(optionsExtra.get('--windows-exe')) : undefined;
const depot = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
const parent = await realpath(artefacts);
const versParent = relative(depot, parent);
assert.ok(isAbsolute(versParent) || versParent === '..' || versParent.startsWith('..' + sep));
const debut = performance.now();
const dossier = await mkdtemp(join(parent, 'oxx-access-cli-'));
// Captures facultatives : hors dépôt, fil synthétique uniquement, chacune qualifiée dans captures.json.
let dossierCaptures;
const captures = [];
if (optionsExtra.has('--captures')) {
  const racineCaptures = await realpath(optionsExtra.get('--captures'));
  const versCaptures = relative(depot, racineCaptures);
  assert.ok(isAbsolute(versCaptures) || versCaptures === '..' || versCaptures.startsWith('..' + sep),
    'Le dossier de captures doit rester hors dépôt.');
  dossierCaptures = await mkdtemp(join(racineCaptures, 'oxx-captures-'));
}
const qualification = 'Banc local synthétique, non production ; aucun secret ni conversation réelle.';
const cleTls = join(dossier, 'boucle.key');
const certificat = join(dossier, 'boucle.crt');
const configTls = join(dossier, 'boucle.cnf');
await writeFile(configTls, '[req]\nprompt=no\ndistinguished_name=nom\nx509_extensions=extensions\n' +
  '[nom]\nCN=OXX CLI loopback fixture\n[extensions]\nbasicConstraints=critical,CA:TRUE\n' +
  'keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign\nsubjectAltName=IP:127.0.0.1\n');
execFileSync(openssl, ['req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
  '-config', configTls, '-keyout', cleTls, '-out', certificat],
  { stdio: 'ignore', windowsHide: true, timeout: 5000 });
const tls = { key: await readFile(cleTls), cert: await readFile(certificat) };
await unlink(cleTls);

const emetteur = 'https://exemple.cloudflareaccess.com';
const audience = 'a'.repeat(64);
const email = 'compte@example.invalid';
const identifiant = 'compte-synthetique';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'cle-labo', use: 'sig', alg: 'RS256' };
const encoder = (valeur) => Buffer.from(JSON.stringify(valeur)).toString('base64url');
function emettreJwt(modifications = {}) {
  const charge = { iss: emetteur, aud: [audience], exp: Math.floor(Date.now() / 1000) + 60,
    type: 'app', email, sub: 'sujet-labo', ...modifications };
  const corps = encoder({ alg: 'RS256', kid: jwk.kid }) + '.' + encoder(charge);
  return corps + '.' + sign('RSA-SHA256', Buffer.from(corps), privateKey).toString('base64url');
}
const valide = emettreJwt();
const expire = emettreJwt({ exp: 1 });
const autreAudience = emettreJwt({ aud: ['b'.repeat(64)] });
const fil = { projet: 'projet-labo', session: 'fil-labo', epoque: 'epoque-labo' };
const texte = 'Finale synthétique conservée.';
let erreurRelais;
let tours = 0;
let portPasserelle;
let origineHttps;
let pont;
let passerelle;
let appelsCles = 0;
let jetonEnCours;
const versEdge = [];
const versPont = [];
const erreursTls = [];
// Trois Service Tokens synthétiques (format Cloudflare), un par canal : CLI, Windows, navigateur. Le bord simulé
// applique le mode strict (paire sur chaque requête, aucun cookie), n’accepte que la paire du canal en cours et
// relaie l’assertion de service signée de ce canal : { sub: '', common_name: Client ID }, sans e-mail. Le pont
// ne reconnaît l’agent que par ce common_name signé (accesCloudflare.services), jamais par un e-mail humain.
const canauxService = ['cli', 'windows', 'navigateur'];
// Secrets synthétiques au nouveau format Cloudflare complet : cfast_ + 48 alphanumériques (54 caractères).
// La checksum n’est vérifiée que par Cloudflare ; l’ancien format hexadécimal reste couvert par les bancs unitaires.
function alphanumerique(n) {
  let texte = '';
  while (texte.length < n) texte += randomBytes(n).toString('base64').replace(/[^A-Za-z0-9]/gu, '');
  return texte.slice(0, n);
}
const pairesService = Object.fromEntries(canauxService.map((canal) =>
  [canal, { id: randomBytes(16).toString('hex') + '.access', secret: 'cfast_' + alphanumerique(48) }]));
assert.ok(canauxService.every((canal) => /^cfast_[A-Za-z0-9]{48}$/u.test(pairesService[canal].secret)),
  'Secret de service synthétique hors format cfast_.');
const identifiantsService = { cli: 'agent-cli-labo', windows: 'agent-windows-labo', navigateur: 'agent-navigateur-labo' };
// Canal de service en cours au bord (null : parcours humain ou Web humain).
let canalService = null;
const secretsService = canauxService.flatMap((canal) => [pairesService[canal].id, pairesService[canal].secret]);
assert.equal(new Set(secretsService.map((s) => s.toLowerCase())).size, 6, 'Paires de service non distinctes.');
// email: undefined retire l’adresse par défaut de la charge (JSON.stringify omet la clé). Émises une fois pour tout
// le banc : durée de 15 min, car les parcours Web et de tâche dépassent la minute des JWT humains synthétiques.
const jwtServices = Object.fromEntries(canauxService.map((canal) => [canal, emettreJwt({ email: undefined, sub: '',
  common_name: pairesService[canal].id, exp: Math.floor(Date.now() / 1000) + 900 })]));
// Étiquettes publiques du pont (nature, canal, identifiant OXX, route, statut) : aucune assertion ni Client ID.
const journalAcces = [];
const attendreJournalAcces = () => new Promise((resolve) => setImmediate(resolve));
function verifierIdentitesPont(depuis, { nature, canal, identifiant }, libelle) {
  const evenements = journalAcces.slice(depuis);
  assert.ok(evenements.length > 0 && evenements.every((e) => e.nature === nature && e.canal === canal &&
    e.identifiant === identifiant), 'Identité inattendue côté pont (' + libelle + ') : ' +
    JSON.stringify(evenements.map(({ nature: n, canal: c, identifiant: i, route, statut }) => [n, c, i, route, statut])));
  return evenements.length;
}

// Banc Web (facultatif) : deux comptes synthétiques et un troisième JWT valide mais absent de la liste.
const emailB = 'autre-compte@example.invalid';
const emailC = 'troisieme-compte@example.invalid';
const identifiantB = 'compte-synthetique-b';
const filB = { projet: 'projet-labo-b', session: 'fil-labo-b', epoque: 'epoque-labo-b' };
const texteB = 'Finale synthétique du second compte.';
const jetonsWeb = new Set();
let modeWeb = false;
const ressourcesWeb = webCli || windowsExe ? await chargerRessourcesWeb() : undefined;
// JWT humain attendu par la passerelle hors modes service et Web (inchangé par défaut).
let jwtHumainAttendu = valide;
let outilsWeb;

// Tâche de laboratoire (--tache-labo) : série 1 seulement, moteur simulé dans ce banc. Compte Access dédié,
// projet dédié, aucun fil des parcours de lecture par défaut. La série 2 (vrai Qwen4 Core X) n’est jamais simulée.
const qualificationTache = 'Série 1 — laboratoire synthétique, moteur simulé (pas Qwen4 Core X) ; ' +
  'aucun secret ni conversation réelle.';
const emailTache = 'agent-tache-labo@example.invalid';
const identifiantTache = 'compte-tache-labo';
const filTache = { projet: 'projet-boutique-fictive', session: 'fil-tache-labo', epoque: 'epoque-tache-labo' };
const tourTache = 'tour-tache-labo';
const journalTacheRoute = 'GET /journal?' + new URLSearchParams({ projet: filTache.projet, session: filTache.session });
const promptTache = 'Analyse le petit projet fictif boutique-fictive : vérifie les stocks du catalogue ' +
  'et dis-moi quoi réapprovisionner en premier.';
const commentaireTache = 'Je lance la vérification des stocks du catalogue fictif.';
const commandeTache = 'node outils/verifier-stocks.mjs --catalogue donnees/catalogue.json';
const sortieLignesTache = ['article          stock  seuil', 'tasse-ceramique     14      5', 'carnet-lin           0      3',
  'bougie-cedre         2      5', 'affiche-a3          27      4', '4 articles lus, 1 en rupture, 1 sous le seuil'];
const sortiePartielleTache = sortieLignesTache.slice(0, 3).join('\n') + '\n';
const sortieCompleteTache = sortieLignesTache.join('\n') + '\n';
const finaleTache = 'Conclusion tirée de la sortie : carnet-lin est en rupture (stock 0 pour un seuil de 3) et ' +
  'bougie-cedre est sous le seuil (2 pour 5). Réapprovisionner d’abord carnet-lin, puis bougie-cedre ; ' +
  'tasse-ceramique et affiche-a3 suffisent.';
const jetonsTache = [];
let jwtTache;
let moteurTache;
let toursLabo = 0;

// La conclusion doit découler de la sortie de la commande : recalcul indépendant à partir des lignes affichées.
{
  const stocks = sortieLignesTache.slice(1, -1).map((ligne) => {
    const [article, stock, seuil] = ligne.trim().split(/\s+/u);
    return { article, stock: Number(stock), seuil: Number(seuil) };
  });
  const rupture = stocks.filter(({ stock }) => stock === 0);
  const sousSeuil = stocks.filter(({ stock, seuil }) => stock > 0 && stock < seuil);
  assert.equal(sortieLignesTache.at(-1),
    `${stocks.length} articles lus, ${rupture.length} en rupture, ${sousSeuil.length} sous le seuil`);
  for (const { article, stock, seuil } of [...rupture, ...sousSeuil]) {
    assert.ok(finaleTache.includes(article) && finaleTache.includes(String(stock)) && finaleTache.includes(String(seuil)),
      'La finale ne reprend pas la sortie : ' + article);
  }
  assert.ok(finaleTache.indexOf(rupture[0].article + ', puis ' + sousSeuil[0].article) > 0, 'Priorité incohérente avec la sortie.');
}

// Moteur simulé : n’émet que les événements acceptés par journal-conversation (turn/started, item/started,
// item/completed, deltas, turn/completed). Il n’accepte qu’un démarrage, sur le fil de tâche, avec le prompt prévu ;
// toute autre demande retombe sur tourInterdit, comme dans le parcours par défaut.
function creerMoteurTache(journal) {
  let etat = 'arme';
  const emettre = (method, params) => journal.recevoir({ method, emittedAtMs: Date.now(),
    params: { threadId: filTache.session, turnId: tourTache, ...params } }, filTache.epoque);
  const finale = { id: 'finale-tache', type: 'agentMessage', phase: 'final_answer', text: finaleTache };
  return {
    get etat() { return etat; },
    demarrer(contexte, { texte, clientId }) {
      if (etat !== 'arme' || contexte.projet !== filTache.projet || contexte.session !== filTache.session ||
          contexte.epoque !== filTache.epoque || texte !== promptTache || contexte.autorise() !== true) return undefined;
      etat = 'en_cours';
      toursLabo++;
      emettre('turn/started', { turn: { id: tourTache } });
      emettre('item/completed', { item: { id: 'invite-tache', type: 'userMessage', clientId,
        content: [{ type: 'text', text: texte }] } });
      emettre('item/completed', { item: { id: 'commentaire-tache', type: 'agentMessage', phase: 'commentary',
        text: commentaireTache } });
      emettre('item/started', { item: { id: 'commande-tache', type: 'commandExecution', command: commandeTache } });
      emettre('item/commandExecution/outputDelta', { itemId: 'commande-tache', delta: sortiePartielleTache });
      return { statut: 200, corps: { verdict: 'demarre', tour: tourTache } };
    },
    avancer() {
      assert.equal(etat, 'en_cours', 'Tâche de laboratoire non démarrée.');
      etat = 'termine';
      emettre('item/commandExecution/outputDelta', { itemId: 'commande-tache',
        delta: sortieCompleteTache.slice(sortiePartielleTache.length) });
      emettre('item/completed', { item: { id: 'commande-tache', type: 'commandExecution', command: commandeTache,
        exitCode: 0, aggregatedOutput: sortieCompleteTache } });
      emettre('item/agentMessage/delta', { itemId: finale.id, delta: finaleTache });
      emettre('item/completed', { item: finale });
      emettre('turn/completed', { turn: { id: tourTache, status: 'completed', itemsView: 'summary', items: [finale] } });
    },
  };
}

// Nombre, ordre, états et contenu exacts du journal de tâche, en cours puis à la fin.
function verifierJournalTache(lecture, phase, clientId) {
  const fin = phase === 'fin';
  assert.equal(lecture.epoque, filTache.epoque);
  assert.deepEqual(lecture.elements.map(({ type, etat, texte }) => [type, etat, texte]), [
    ['userMessage', 'termine', promptTache], ['agentMessage', 'termine', commentaireTache],
    ['commandExecution', fin ? 'termine' : 'en_cours', fin ? sortieCompleteTache : sortiePartielleTache],
    ...(fin ? [['agentMessage', 'termine', finaleTache]] : []),
  ], 'Journal de tâche inattendu (' + phase + ').');
  assert.ok(lecture.elements.every((element, i) => element.tour === tourTache &&
    (i === 0 || element.position > lecture.elements[i - 1].position)), 'Positions non croissantes.');
  const [invite, commentaire, commande, finale] = lecture.elements;
  assert.equal(invite.clientId, clientId);
  assert.deepEqual([commentaire.phase, commentaire.finaleAttestee === true], ['commentary', false]);
  assert.deepEqual([commande.titre, commande.code], [commandeTache, fin ? 0 : null]);
  if (fin) {
    assert.equal(lecture.tourActif, null);
    assert.deepEqual([finale.phase, finale.finaleAttestee], ['final_answer', true]);
    assert.ok(lecture.elements.every(({ statutTour }) => statutTour === 'completed'));
  } else {
    assert.deepEqual(lecture.tourActif, { id: tourTache, statut: 'en_cours' });
    assert.ok(lecture.elements.every(({ statutTour, finaleAttestee }) => statutTour === undefined && finaleAttestee !== true));
  }
}

const ordonne = (bloc, marqueurs) => marqueurs.every((marqueur, i) => bloc.includes(marqueur) &&
  (i === 0 || bloc.indexOf(marqueur) > bloc.indexOf(marqueurs[i - 1])));

function aucunIdentifiantOxx(entetes) {
  for (const nom of ['authorization', 'cookie', 'set-cookie', 'proxy-authorization']) {
    assert.ok(!Object.hasOwn(entetes, nom), 'En-tête inattendu : ' + nom);
  }
}

const edge = createServer(tls, async (entree, sortie) => {
  try {
    assert.ok(entree.headers.host === new URL(origineHttps).host);
    let jwt;
    let headers;
    if (canalService) {
      const { 'cf-access-client-id': id, 'cf-access-client-secret': secretRecu, ...reste } = entree.headers;
      for (const nom of ['authorization', 'proxy-authorization', 'cookie', 'cf-access-token', 'cf-access-jwt-assertion']) {
        assert.ok(!Object.hasOwn(reste, nom), 'En-tête inattendu en mode service : ' + nom);
      }
      // Paire exacte du canal en cours : une paire d’un autre canal, mêlée ou partielle est refusée (sans la citer).
      const canalRecu = canauxService.find((canal) => pairesService[canal].id === id);
      assert.ok(canalRecu === canalService, 'Paire de service absente ou d’un autre canal (' +
        (canalRecu ?? 'inconnue') + ' au lieu de ' + canalService + ').');
      assert.ok(secretRecu === pairesService[canalService].secret, 'Secret de service différent sur une requête.');
      jwt = jwtServices[canalService];
      headers = reste;
    } else if (modeWeb) {
      // Cookie signé CF_Authorization simulé : accepté ici, supprimé avant relais, jamais renvoyé.
      const { cookie, ...reste } = entree.headers;
      for (const nom of ['authorization', 'proxy-authorization', 'cf-access-token', 'cf-access-jwt-assertion']) {
        assert.ok(!Object.hasOwn(reste, nom), 'En-tête inattendu : ' + nom);
      }
      const paires = String(cookie ?? '').split(/;\s*/u).filter(Boolean);
      assert.ok(paires.length === 1 && paires[0].startsWith('CF_Authorization='), 'Seul CF_Authorization est attendu.');
      jwt = paires[0].slice('CF_Authorization='.length);
      assert.ok(jetonsWeb.has(jwt), 'Le cookie du bord doit porter un JWT synthétique prévu.');
      headers = reste;
    } else {
      aucunIdentifiantOxx(entree.headers);
      assert.ok(!Object.hasOwn(entree.headers, 'cf-access-client-id') && !Object.hasOwn(entree.headers, 'cf-access-client-secret'),
        'Jeton de service mêlé au jeton humain.');
      ({ 'cf-access-token': jwt, ...headers } = entree.headers);
      assert.ok(jwt === jetonEnCours, 'Le bord TLS doit recevoir uniquement le JWT Access prévu.');
      assert.ok(!Object.hasOwn(headers, 'cf-access-jwt-assertion'));
    }
    const releve = { route: entree.method + ' ' + entree.url, canal: canalService };
    versEdge.push(releve);
    // Fixture de bord TLS : la passerelle et le pont restent seuls à vérifier le JWT.
    const appel = request({ hostname: '127.0.0.1', port: portPasserelle, method: entree.method, path: entree.url,
      headers: { ...headers, 'cf-access-jwt-assertion': jwt }, agent: false, signal: AbortSignal.timeout(3000) });
    const amont = once(appel, 'response');
    entree.pipe(appel);
    const [reponse] = await amont;
    aucunIdentifiantOxx(reponse.headers);
    assert.ok(!Object.hasOwn(reponse.headers, 'cf-access-jwt-assertion') && !Object.hasOwn(reponse.headers, 'cf-access-token'));
    releve.statut = reponse.statusCode;
    sortie.writeHead(reponse.statusCode, reponse.headers);
    await pipeline(reponse, sortie);
  } catch (erreur) {
    erreurRelais = erreur;
    if (!sortie.headersSent) sortie.writeHead(502);
    sortie.end();
  }
});
edge.on('tlsClientError', (erreur) => erreursTls.push(erreur.code));

async function ecouter(serveur) {
  const pret = once(serveur, 'listening');
  serveur.listen(0, '127.0.0.1');
  await pret;
  return serveur.address().port;
}

async function lancerCli(args, jeton, entree = '', ajouterCertificat = true) {
  jetonEnCours = jeton;
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([nom]) => /^(path|systemroot|windir|comspec|pathext|temp|tmp)$/iu.test(nom)));
  Object.assign(env, { OXX_ACCESS_TOKEN: jeton, ...(ajouterCertificat && { NODE_EXTRA_CA_CERTS: certificat }) });
  const script = fileURLToPath(new URL('../cli/oxx.mjs', import.meta.url));
  const enfant = spawn(process.execPath, [script, ...args, '--url', origineHttps, '--access-origine', origineHttps,
    '--delai-ms', '3000'], { cwd: dossier, env, windowsHide: true });
  const fin = once(enfant, 'close');
  const alarme = setTimeout(() => enfant.kill(), 8000);
  let stdout = '';
  let stderr = '';
  enfant.stdout.setEncoding('utf8').on('data', (data) => { stdout += data; });
  enfant.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
  enfant.stdin.on('error', () => {});
  enfant.stdin.end(entree);
  try {
    const [code, signal] = await fin;
    assert.equal(signal, null);
    assert.ok(!stdout.includes(jeton) && !stderr.includes(jeton), 'Un secret figure dans une sortie de la CLI.');
    assert.ifError(erreurRelais);
    let lignes;
    try { lignes = [JSON.parse(stdout.trim())]; }
    catch { lignes = stdout.trim().split('\n').filter(Boolean).map((ligne) => JSON.parse(ligne)); }
    return { code, stderr, lignes };
  } finally { clearTimeout(alarme); }
}

// CLI en mode agent : seule la paire du canal CLI est transmise, jamais OXX_ACCESS_TOKEN ni une autre paire.
async function lancerCliService(args, entree = '', origineService = origineHttps) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([nom]) => /^(path|systemroot|windir|comspec|pathext|temp|tmp)$/iu.test(nom)));
  Object.assign(env, { OXX_ACCESS_CLIENT_ID: pairesService.cli.id, OXX_ACCESS_CLIENT_SECRET: pairesService.cli.secret,
    NODE_EXTRA_CA_CERTS: certificat });
  const script = fileURLToPath(new URL('../cli/oxx.mjs', import.meta.url));
  const enfant = spawn(process.execPath, [script, ...args, '--url', origineHttps, '--access-service-origine', origineService,
    '--delai-ms', '3000'], { cwd: dossier, env, windowsHide: true });
  const fin = once(enfant, 'close');
  const alarme = setTimeout(() => enfant.kill(), 8000);
  let stdout = '';
  let stderr = '';
  enfant.stdout.setEncoding('utf8').on('data', (data) => { stdout += data; });
  enfant.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
  enfant.stdin.on('error', () => {});
  enfant.stdin.end(entree);
  try {
    const [code, signal] = await fin;
    assert.equal(signal, null);
    for (const secret of [...secretsService, ...Object.values(jwtServices)]) {
      assert.ok(!stdout.includes(secret) && !stderr.includes(secret), 'Un jeton de service figure dans une sortie de la CLI.');
    }
    assert.ifError(erreurRelais);
    return { code, stderr, stdout, lignes: stdout.trim().split('\n').filter(Boolean).map((ligne) => JSON.parse(ligne)) };
  } finally { clearTimeout(alarme); }
}

async function ecrireCapture(nom, contenu, nature, qualif = qualification) {
  const tout = [...secretsService, ...Object.values(jwtServices), valide, expire, autreAudience, ...jetonsWeb, ...jetonsTache];
  if (typeof contenu === 'string') assert.ok(tout.every((s) => !contenu.includes(s)), 'Secret présent dans une capture.');
  await writeFile(join(dossierCaptures, nom), contenu, { flag: 'wx' });
  captures.push({ fichier: nom, nature, qualification: qualif });
}

// Fenêtre Windows réelle pour la tâche de laboratoire : tentée seulement si le bureau est déverrouillé.
// Sinon blocage rapporté, aucune image produite. Capture PrintWindow de la seule fenêtre OXX.
async function observerWindowsTache({ attendus, absents, nomCapture }) {
  const envPs = Object.fromEntries(Object.entries(process.env).filter(([nom]) =>
    /^(path|systemroot|windir|comspec|pathext|temp|tmp|localappdata|appdata|userprofile|homedrive|homepath|programdata|programfiles(\(x86\))?)$/iu.test(nom)));
  const pwsh = join(process.env.WINDIR, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const litteral = (valeur) => "'" + valeur.replaceAll("'", "''") + "'";
  const executerPs = (script, delai) => execFileSync(pwsh, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, timeout: delai, env: envPs, encoding: 'utf8' }).trim();
  let bureau;
  try { bureau = executerPs("if (Get-Process -Name LogonUI -ErrorAction SilentlyContinue) { 'verrouille' } else { 'ouvert' }", 8000); }
  catch { bureau = 'inconnu'; }
  if (bureau !== 'ouvert') return { blocage: bureau === 'verrouille' ? 'bureau verrouillé' : 'état du bureau indéterminé, aucune tentative' };
  const debutEdge = versEdge.length;
  const debutTls = erreursTls.length;
  const debutJournal = journalAcces.length;
  // Canal Windows : seule la paire Windows, même convention que la CLI agent (variables + --access-service-origine).
  // Aucun OXX_ACCESS_TOKEN : un client qui retomberait sur le parcours humain est refusé par le bord strict.
  modeWeb = false;
  canalService = 'windows';
  const spki = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' });
  const empreinte = createHash('sha256').update(spki).digest('base64');
  const client = spawn(windowsExe, ['--access-service-origine', origineHttps], { windowsHide: false, stdio: 'ignore', env: { ...envPs,
    OXX_ACCESS_CLIENT_ID: pairesService.windows.id, OXX_ACCESS_CLIENT_SECRET: pairesService.windows.secret,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--ignore-certificate-errors-spki-list=' + empreinte +
      ' --host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"' } });
  const ferme = once(client, 'close');
  let vue;
  let resultatCapture;
  try {
    const scriptUia = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$client = Get-Process -Id ${client.pid}
$attendus = @(${attendus.map(litteral).join(', ')})
$absents = @(${absents.map(litteral).join(', ')})
$interdits = @('Connexion à OXX', 'Se connecter', 'Identifiant', 'Secret')
$limite = (Get-Date).AddSeconds(20)
do {
  $client.Refresh()
  $handle = $client.MainWindowHandle
  if ($handle -ne [IntPtr]::Zero) {
    $racine = [Windows.Automation.AutomationElement]::FromHandle($handle)
    $noms = @($racine.FindAll([Windows.Automation.TreeScope]::Descendants,
      [Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name })
    $vus = @($attendus | Where-Object { $noms -ccontains $_ })
    if ($vus.Count -eq $attendus.Count) {
      $absentsVus = @($absents | Where-Object { $noms -ccontains $_ })
      $presents = @($interdits | Where-Object { $noms -contains $_ })
      @{attendusVisibles=$true; absentsVisibles=$absentsVus.Count; formulaireConnexion=($presents.Count -gt 0); handle=$handle.ToInt64()} | ConvertTo-Json -Compress
      exit 0
    }
  }
  Start-Sleep -Milliseconds 150
} while ((Get-Date) -lt $limite)
throw 'Textes exacts de la tâche absents de la fenêtre.'
`;
    const observation = new Promise((resolve, reject) => {
      const ps = spawn(pwsh, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
        Buffer.from(scriptUia, 'utf16le').toString('base64')], { windowsHide: true, env: envPs, stdio: ['ignore', 'pipe', 'pipe'] });
      let sortiePs = '';
      let erreurPs = '';
      const alarme = setTimeout(() => ps.kill(), 25000);
      ps.stdout.setEncoding('utf8').on('data', (data) => { sortiePs += data; });
      ps.stderr.setEncoding('utf8').on('data', (data) => { erreurPs += data; });
      ps.on('error', reject);
      ps.on('close', (code) => {
        clearTimeout(alarme);
        if (code === 0) resolve(sortiePs); else reject(new Error('Observation UI Automation de la tâche impossible. ' + erreurPs));
      });
    });
    vue = JSON.parse(await Promise.race([observation,
      ferme.then(() => { throw new Error('Le client Windows s’est arrêté avant la preuve de tâche.'); })]));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const scriptCapture = `
$ErrorActionPreference = 'Stop'
if (Get-Process -Name LogonUI -ErrorAction SilentlyContinue) { 'BLOCAGE:bureau verrouillé'; exit 0 }
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class Pw{[DllImport("user32.dll")]public static extern bool PrintWindow(IntPtr h,IntPtr dc,uint f);[DllImport("user32.dll")]public static extern bool GetWindowRect(IntPtr h,out R r);public struct R{public int L,T,Ri,B;}}'
$h = [IntPtr]${Number(vue.handle)}
$r = New-Object Pw+R
if (-not [Pw]::GetWindowRect($h, [ref]$r)) { 'BLOCAGE:GetWindowRect a échoué'; exit 0 }
$l = $r.Ri - $r.L; $t = $r.B - $r.T
if ($l -le 0 -or $t -le 0) { 'BLOCAGE:fenêtre sans surface visible'; exit 0 }
$b = New-Object System.Drawing.Bitmap $l, $t
$g = [System.Drawing.Graphics]::FromImage($b)
$dc = $g.GetHdc(); $ok = [Pw]::PrintWindow($h, $dc, 2); $g.ReleaseHdc($dc); $g.Dispose()
if (-not $ok) { 'BLOCAGE:PrintWindow a échoué'; exit 0 }
$couleurs = @{}; for ($x = 0; $x -lt $l; $x += [Math]::Max(1, [int]($l / 24))) { for ($y = 0; $y -lt $t; $y += [Math]::Max(1, [int]($t / 24))) { $couleurs[$b.GetPixel($x, $y).ToArgb()] = 1 } }
if ($couleurs.Count -lt 3) { 'BLOCAGE:image uniforme, rendu WebView2 non capturé'; exit 0 }
$b.Save(${litteral(join(dossierCaptures, nomCapture))}, [System.Drawing.Imaging.ImageFormat]::Png); 'OK'
`;
    try { resultatCapture = executerPs(scriptCapture, 15000); }
    catch { resultatCapture = 'BLOCAGE:script de capture interrompu'; }
  } finally {
    if (client.exitCode === null && client.signalCode === null && client.pid) {
      const limite = setTimeout(() => client.kill(), 6000);
      try {
        execFileSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command',
          '[void](Get-Process -Id ' + client.pid + ').CloseMainWindow()'], { windowsHide: true, timeout: 4000, env: envPs });
        await ferme;
      } finally { clearTimeout(limite); if (client.exitCode === null && client.signalCode === null) client.kill(); }
    }
    canalService = null;
  }
  assert.equal(client.exitCode, 0, 'Fermeture propre du client Windows attendue.');
  assert.ifError(erreurRelais);
  assert.deepEqual([vue.attendusVisibles, vue.absentsVisibles, vue.formulaireConnexion], [true, 0, false]);
  await attendreJournalAcces();
  verifierIdentitesPont(debutJournal, { nature: 'service', canal: 'windows', identifiant: identifiantsService.windows },
    'Windows tâche');
  const routes = versEdge.slice(debutEdge);
  assert.ok(routes.every(({ canal }) => canal === 'windows'));
  assert.ok(routes.some(({ route, statut }) => route === journalTacheRoute && statut === 200), 'Lecture du fil de tâche absente.');
  assert.ok(routes.every(({ route, statut }) => statut === 200 && !/\/auth\/connexion|\/tour(\/|\?|$)/u.test(route)),
    'Requête inattendue du client Windows : ' + JSON.stringify(routes));
  assert.ok(!routes.some(({ route }) => route.startsWith('GET /journal?') && route !== journalTacheRoute), 'Lecture d’un autre fil.');
  assert.equal(erreursTls.length, debutTls);
  return resultatCapture === 'OK' ? { fichier: nomCapture, requetes: routes.length }
    : { blocage: resultatCapture.replace(/^BLOCAGE:/u, ''), requetes: routes.length };
}

try {
  origineHttps = 'https://127.0.0.1:' + await ecouter(edge);
  const chargerCles = async (url) => {
    assert.equal(url.href, emetteur + '/cdn-cgi/access/certs');
    appelsCles++;
    return { keys: [jwk] };
  };
  const authentification = await creerAuthentification({ comptes: [
    { identifiant, secret: 'secret-synthetique-inutilise', projets: [fil.projet] },
    ...(webCli ? [{ identifiant: identifiantB, secret: 'secret-synthetique-inutilise-b', projets: [filB.projet] }] : []),
    ...(tacheLabo ? [{ identifiant: identifiantTache, secret: 'secret-synthetique-inutilise-t', projets: [filTache.projet] }] : []),
  ] });
  function tourInterdit() { tours++; assert.fail('Tour interdit dans cette épreuve de lecture.'); }
  pont = await demarrerPontLoopback({ origineHttps, authentification, envoyer: tourInterdit,
    ...(ressourcesWeb && { ressourcesDemo: ressourcesWeb }),
    // Sans --tache-labo, moteurTache reste indéfini : tout démarrage est interdit comme auparavant.
    tours: { demarrer: (contexte, demande) => moteurTache?.demarrer(contexte, demande) ?? tourInterdit(),
      interrompre: tourInterdit }, accesCloudflare: {
      verifier: creerVerificationAccess({ emetteur, audience, chargerCles }),
      comptes: [{ email, identifiant, projets: [fil.projet] },
        ...(webCli ? [{ email: emailB, identifiant: identifiantB, projets: [filB.projet] }] : []),
        ...(tacheLabo ? [{ email: emailTache, identifiant: identifiantTache, projets: [filTache.projet] }] : [])],
      // Trois canaux, trois Client ID, trois identifiants OXX distincts des comptes humains (réservés par le pont).
      // Le projet de tâche est explicitement partagé par les trois services (et par le compte humain de tâche).
      // Le navigateur agent ne garde fil.projet que hors tâche : sous --tache-labo, sa vue doit montrer un seul fil.
      services: [
        { canal: 'cli', clientId: pairesService.cli.id, identifiant: identifiantsService.cli,
          projets: [fil.projet, filTache.projet], revoque: false },
        { canal: 'windows', clientId: pairesService.windows.id, identifiant: identifiantsService.windows,
          projets: [filTache.projet], revoque: false },
        { canal: 'navigateur', clientId: pairesService.navigateur.id, identifiant: identifiantsService.navigateur,
          projets: tacheLabo ? [filTache.projet] : [fil.projet, filTache.projet], revoque: false },
      ],
      journaliser: (evenement) => journalAcces.push(evenement),
    } });
  pont.ouvrirSession(fil).recevoir({ method: 'item/completed', params: { threadId: fil.session, turnId: 'tour-historique',
    item: { id: 'message-historique', type: 'agentMessage', text: texte } } }, fil.epoque);
  if (webCli) {
    pont.ouvrirSession(filB).recevoir({ method: 'item/completed', params: { threadId: filB.session, turnId: 'tour-historique-b',
      item: { id: 'message-historique-b', type: 'agentMessage', text: texteB } } }, filB.epoque);
  }
  const urlPont = new URL(pont.url);
  assert.equal(urlPont.hostname, '127.0.0.1');
  passerelle = creerPasserelle({ origineHttps, emetteur, audience, chargerCles, delaiMs: 3000,
    appelerAmont(options, recevoir) {
      assert.deepEqual([options.hostname, options.port, options.agent], ['127.0.0.1', 8507, false]);
      aucunIdentifiantOxx(options.headers);
      assert.ok(canalService ? options.headers['cf-access-jwt-assertion'] === jwtServices[canalService]
        : modeWeb ? jetonsWeb.has(options.headers['cf-access-jwt-assertion'])
          : options.headers['cf-access-jwt-assertion'] === jwtHumainAttendu);
      assert.ok(!Object.hasOwn(options.headers, 'cf-access-client-id') && !Object.hasOwn(options.headers, 'cf-access-client-secret'),
        'Le jeton de service doit s’arrêter au bord.');
      assert.ok(!Object.hasOwn(options.headers, 'cookie'), 'Le cookie doit être supprimé avant le relais.');
      assert.ok(!Object.hasOwn(options.headers, 'cf-access-token'));
      versPont.push({ route: options.method + ' ' + options.path });
      return request({ ...options, port: Number(urlPont.port) }, (reponse) => {
        try { aucunIdentifiantOxx(reponse.headers); }
        catch (erreur) { erreurRelais = erreur; reponse.destroy(erreur); }
        recevoir(reponse);
      });
    } });
  portPasserelle = await ecouter(passerelle);

  const cible = ['journal', '--projet', fil.projet, '--session', fil.session];
  const commandes = [['connexion'], ['sessions'], cible, ['renouveler'], ['sessions'], cible, ['deconnexion']];
  const session = await lancerCli(['session'], valide, commandes.map((commande) => JSON.stringify(commande)).join('\n'));
  assert.equal(session.code, 0, JSON.stringify({ diagnosticCli: session.stderr, versEdge, versPont, erreursTls }));
  assert.equal(session.stderr, '');
  assert.equal(session.lignes.length, commandes.length);
  const [connexion, catalogueAvant, avant, renouvellement, catalogueApres, apres, deconnexion] = session.lignes;
  assert.deepEqual([connexion, renouvellement, deconnexion], [
    { verdict: 'connexion' }, { verdict: 'renouveler' }, { verdict: 'deconnexion', portee: 'locale' },
  ]);
  assert.deepEqual(catalogueAvant.sessions.map(({ projet, session }) => ({ projet, session })),
    [{ projet: fil.projet, session: fil.session }]);
  assert.deepEqual(catalogueApres, catalogueAvant);
  assert.equal(avant.epoque, fil.epoque);
  assert.deepEqual(avant.elements.map((element) => element.texte), [texte]);
  assert.deepEqual(apres, avant);

  for (const jeton of [expire, autreAudience]) {
    const resultat = await lancerCli(cible, jeton);
    assert.equal(resultat.code, 1);
    assert.deepEqual(resultat.lignes, []);
    assert.match(resultat.stderr, /HTTP 403 \(acces_interdit\)/u);
  }
  const avantTLSInconnu = versEdge.length;
  assert.equal((await lancerCli(cible, valide, '', false)).code, 1);
  assert.equal(versEdge.length, avantTLSInconnu);

  const journal = 'GET /journal?' + new URLSearchParams({ projet: fil.projet, session: fil.session });
  const routes = ['GET /configuration', 'POST /auth/renouveler', 'GET /sessions', journal,
    'POST /auth/renouveler', 'GET /sessions', journal];
  assert.deepEqual(versPont.map(({ route }) => route), routes);
  assert.deepEqual(versEdge.map(({ route, statut }) => [route, statut]),
    [...routes.map((route) => [route, 200]), ['GET /configuration', 403], ['GET /configuration', 403]]);
  assert.equal(appelsCles, 2);
  assert.equal(tours, 0);
  // Parcours humain par défaut : chaque requête parvenue au pont porte l’identité humaine, jamais un service.
  await attendreJournalAcces();
  assert.equal(verifierIdentitesPont(0, { nature: 'humain', canal: null, identifiant }, 'humain par défaut'), routes.length);
  const bilan = { commandesCliSession: commandes.length, requetesTls: versEdge.length, requetesPont: versPont.length,
    lecturesMemeFil: 2, refusJwt: 2, tlsNonApprouveSansRequeteHttp: true, bearerOuCookie: 0, tours,
    lecturesLocalesJwk: appelsCles, secondes: (performance.now() - debut) / 1000 };

  if (dossierCaptures) {
    await ecrireCapture('cli-humain.txt', '# ' + qualification + '\n# Sortie CLI après connexion Access humaine, fil synthétique.\n' +
      session.lignes.map((ligne) => JSON.stringify(ligne)).join('\n') + '\n', 'sortie texte CLI (pas une image)');
  }

  if (agents) {
    canalService = 'cli';
    const debutEdgeAgent = versEdge.length;
    const debutPontAgent = versPont.length;
    const debutJournalAgent = journalAcces.length;
    const commandesAgent = [['connexion'], ['sessions'], cible, ['renouveler'], cible, ['deconnexion'], ['sessions'], ['renouveler']];
    const agent = await lancerCliService(['session'], commandesAgent.map((c) => JSON.stringify(c)).join('\n'));
    assert.equal(agent.stderr, '');
    const [cx, cat, lu1, ren, lu2, dec, apresDec, renApresDec] = agent.lignes;
    assert.deepEqual([cx, ren, dec], [{ verdict: 'connexion' }, { verdict: 'renouveler' }, { verdict: 'deconnexion', portee: 'locale' }]);
    assert.deepEqual(cat.sessions.map(({ projet, session }) => ({ projet, session })), [{ projet: fil.projet, session: fil.session }]);
    assert.deepEqual(lu1.elements.map((element) => element.texte), [texte]);
    assert.deepEqual(lu2, lu1);
    assert.ok(apresDec.code && renApresDec.code, 'Requête possible après déconnexion du jeton de service.');
    const routesAgent = versEdge.slice(debutEdgeAgent);
    assert.deepEqual(routesAgent.map(({ route, statut }) => [route, statut]),
      ['GET /configuration', 'POST /auth/renouveler', 'GET /sessions', journal, 'POST /auth/renouveler', journal]
        .map((route) => [route, 200]));
    assert.equal(versPont.length - debutPontAgent, routesAgent.length);
    await attendreJournalAcces();
    assert.equal(verifierIdentitesPont(debutJournalAgent,
      { nature: 'service', canal: 'cli', identifiant: identifiantsService.cli }, 'CLI agent'), routesAgent.length);
    // Origine divergente et HTTP : refus local, aucune requête au bord.
    const avantRefus = versEdge.length;
    for (const autreOrigine of ['https://127.0.0.2:1', origineHttps.replace('https:', 'http:')]) {
      const refus = await lancerCliService(['sessions'], '', autreOrigine);
      assert.equal(refus.code, 2);
      assert.match(refus.stderr, /origine HTTPS exacte/u);
    }
    assert.equal(versEdge.length, avantRefus);
    canalService = null;
    bilan.agentCli = { formatSecret: 'cfast_ + 48 alphanumériques', requetesAvecJetonService: routesAgent.length,
      cookiesAccess: 0, bloqueApresDeconnexion: true,
      identiteRelayee: 'assertion de service signée (common_name du canal cli, sans e-mail)', identifiantPont: identifiantsService.cli };
    if (dossierCaptures) {
      await ecrireCapture('cli-agent.txt', '# ' + qualification + '\n# Sortie CLI agent (jeton de service), fil synthétique.\n' +
        agent.stdout, 'sortie texte CLI agent (pas une image)');
    }
  }

  if (windowsExe) {
    const chronoWindows = performance.now();
    const debutEdgeWin = versEdge.length;
    const debutPontWin = versPont.length;
    const debutTlsWin = erreursTls.length;
    jetonEnCours = valide;
    const spki = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' });
    const empreinte = createHash('sha256').update(spki).digest('base64');
    const envPs = Object.fromEntries(Object.entries(process.env).filter(([nom]) =>
      /^(path|systemroot|windir|comspec|pathext|temp|tmp|localappdata|appdata|userprofile|homedrive|homepath|programdata|programfiles(\(x86\))?)$/iu.test(nom)));
    // Confiance TLS limitée à la clé de la fixture ; toute résolution hors boucle locale est refusée.
    const envClient = { ...envPs, OXX_ACCESS_TOKEN: valide, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
      '--ignore-certificate-errors-spki-list=' + empreinte + ' --host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"' };
    const pwsh = join(process.env.WINDIR, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const litteral = (valeur) => "'" + valeur.replaceAll("'", "''") + "'";
    const client = spawn(windowsExe, ['--access-origine', origineHttps],
      { windowsHide: false, stdio: 'ignore', env: envClient });
    const ferme = once(client, 'close');
    let vueUia;
    try {
      const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$client = Get-Process -Id ${client.pid}
$attendu = ${litteral(texte)}
$interdits = @('Connexion à OXX', 'Se connecter', 'Identifiant', 'Secret')
$limite = (Get-Date).AddSeconds(20)
$noms = @()
do {
  $client.Refresh()
  $handle = $client.MainWindowHandle
  if ($handle -ne [IntPtr]::Zero) {
    $racine = [Windows.Automation.AutomationElement]::FromHandle($handle)
    $noms = @($racine.FindAll([Windows.Automation.TreeScope]::Descendants,
      [Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name })
    if ($noms -ccontains $attendu) {
      $presents = @($interdits | Where-Object { $noms -contains $_ })
      @{texteExactVisible=$true; formulaireConnexion=($presents.Count -gt 0); handle=$handle.ToInt64()} | ConvertTo-Json -Compress
      exit 0
    }
  }
  Start-Sleep -Milliseconds 150
} while ((Get-Date) -lt $limite)
throw 'Texte exact du fil absent de la fenêtre.'
`;
      const observation = new Promise((resolve, reject) => {
        const ps = spawn(pwsh, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
          Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, env: envPs, stdio: ['ignore', 'pipe', 'pipe'] });
        let sortiePs = '';
        let erreurPs = '';
        const alarme = setTimeout(() => ps.kill(), 25000);
        ps.stdout.setEncoding('utf8').on('data', (data) => { sortiePs += data; });
        ps.stderr.setEncoding('utf8').on('data', (data) => { erreurPs += data; });
        ps.on('error', reject);
        ps.on('close', (code) => {
          clearTimeout(alarme);
          if (code === 0) resolve(sortiePs); else reject(new Error('Observation UI Automation impossible. ' + erreurPs));
        });
      });
      const sortieClient = await Promise.race([observation,
        ferme.then(() => { throw new Error('Le client Windows s’est arrêté avant la preuve.'); })]);
      vueUia = JSON.parse(sortieClient);
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (dossierCaptures) {
        // Capture de la seule fenêtre OXX (PrintWindow), jamais de l’écran : aucune autre fenêtre ne peut y figurer.
        // Bureau verrouillé ou image uniforme : blocage exact rapporté, aucune image simulée.
        const cheminPng = join(dossierCaptures, 'windows-humain.png');
        const scriptCapture = `
$ErrorActionPreference = 'Stop'
if (Get-Process -Name LogonUI -ErrorAction SilentlyContinue) { 'BLOCAGE:bureau verrouillé (LogonUI actif)'; exit 0 }
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class Pw{[DllImport("user32.dll")]public static extern bool PrintWindow(IntPtr h,IntPtr dc,uint f);[DllImport("user32.dll")]public static extern bool GetWindowRect(IntPtr h,out R r);public struct R{public int L,T,Ri,B;}}'
$h = [IntPtr]${Number(vueUia.handle)}
$r = New-Object Pw+R
if (-not [Pw]::GetWindowRect($h, [ref]$r)) { 'BLOCAGE:GetWindowRect a échoué'; exit 0 }
$l = $r.Ri - $r.L; $t = $r.B - $r.T
if ($l -le 0 -or $t -le 0) { 'BLOCAGE:fenêtre sans surface visible'; exit 0 }
$b = New-Object System.Drawing.Bitmap $l, $t
$g = [System.Drawing.Graphics]::FromImage($b)
$dc = $g.GetHdc(); $ok = [Pw]::PrintWindow($h, $dc, 2); $g.ReleaseHdc($dc); $g.Dispose()
if (-not $ok) { 'BLOCAGE:PrintWindow a échoué'; exit 0 }
$couleurs = @{}; for ($x = 0; $x -lt $l; $x += [Math]::Max(1, [int]($l / 24))) { for ($y = 0; $y -lt $t; $y += [Math]::Max(1, [int]($t / 24))) { $couleurs[$b.GetPixel($x, $y).ToArgb()] = 1 } }
if ($couleurs.Count -lt 3) { 'BLOCAGE:image uniforme, rendu WebView2 non capturé'; exit 0 }
$b.Save(${litteral(cheminPng)}, [System.Drawing.Imaging.ImageFormat]::Png); 'OK'
`;
        let resultatCapture;
        try {
          resultatCapture = execFileSync(pwsh, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
            Buffer.from(scriptCapture, 'utf16le').toString('base64')], { windowsHide: true, timeout: 15000, env: envPs, encoding: 'utf8' }).trim();
        } catch { resultatCapture = 'BLOCAGE:script de capture interrompu'; }
        if (resultatCapture === 'OK') captures.push({ fichier: 'windows-humain.png', nature: 'image PrintWindow de la fenêtre OXX',
          contenu: 'fil synthétique ' + fil.session, qualification });
        else captures.push({ fichier: null, nature: 'capture Windows', blocage: resultatCapture.replace(/^BLOCAGE:/u, ''), qualification });
      }
    } finally {
      if (client.exitCode === null && client.signalCode === null && client.pid) {
        const limite = setTimeout(() => client.kill(), 6000);
        try {
          execFileSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command',
            '[void](Get-Process -Id ' + client.pid + ').CloseMainWindow()'],
          { windowsHide: true, timeout: 4000, env: envPs });
          await ferme;
        } finally { clearTimeout(limite); if (client.exitCode === null && client.signalCode === null) client.kill(); }
      }
    }
    assert.equal(client.exitCode, 0, 'Fermeture propre du client Windows attendue.');
    assert.ifError(erreurRelais);
    assert.equal(vueUia.texteExactVisible, true);
    assert.equal(vueUia.formulaireConnexion, false, 'Formulaire « Connexion à OXX » visible.');
    const routesWin = versEdge.slice(debutEdgeWin);
    const lectureJournal = routesWin.filter(({ route, statut }) => route === journal && statut === 200);
    assert.ok(lectureJournal.length >= 1, 'Requête /journal du fil exact en HTTP 200 absente.');
    assert.ok(routesWin.every(({ route, statut }) => statut === 200 && !/\/auth\/connexion|\/tour(\/|\?|$)/u.test(route)),
      'Requête inattendue du client Windows : ' + JSON.stringify(routesWin));
    assert.ok(!routesWin.some(({ route }) => route.startsWith('GET /journal?') && route !== journal),
      'Lecture d’un autre fil.');
    assert.equal(versPont.length - debutPontWin, routesWin.length);
    assert.equal(erreursTls.length, debutTlsWin);
    assert.equal(tours, 0);
    Object.assign(bilan, { windows: { texteMemeFilVisible: true, formulaireConnexion: false,
      journalExact200: lectureJournal.length, requetesTls: routesWin.length, authConnexionEtTour: 0, tours,
      secondes: (performance.now() - chronoWindows) / 1000 } });
  }

  if (webCli) {
    const chronoWeb = performance.now();
    modeWeb = true;
    const jwtA = emettreJwt();
    const jwtB = emettreJwt({ email: emailB, sub: 'sujet-labo-b' });
    const jwtC = emettreJwt({ email: emailC, sub: 'sujet-labo-c' });
    for (const jeton of [jwtA, jwtB, jwtC]) jetonsWeb.add(jeton);
    const origine = origineHttps;
    const debutWeb = versEdge.length;
    const debutPont = versPont.length;
    const envCli = {};
    for (const [nom, valeur] of Object.entries(process.env)) {
      if (/^(path|systemroot|windir|comspec|pathext|temp|tmp|localappdata|appdata|userprofile|home|homedrive|homepath|programdata|programfiles(\(x86\))?|playwright_browsers_path)$/iu.test(nom)) envCli[nom] = valeur;
    }

    const lancerPlaywright = async (nomSession, args) => {
      const enfant = spawn(process.execPath, [webCli, '-s=' + nomSession, ...args],
        { cwd: dossier, env: envCli, windowsHide: true });
      const fin = once(enfant, 'close');
      const alarme = setTimeout(() => enfant.kill(), 60000);
      let sortieStd = '';
      let sortieErr = '';
      enfant.stdout.setEncoding('utf8').on('data', (data) => { sortieStd += data; });
      enfant.stderr.setEncoding('utf8').on('data', (data) => { sortieErr += data; });
      enfant.stdin.end();
      try {
        const [code, signal] = await fin;
        for (const jeton of jetonsWeb) {
          assert.ok(!sortieStd.includes(jeton) && !sortieErr.includes(jeton), 'Un secret figure dans une sortie Playwright.');
        }
        // Playwright peut rappeler le code exécuté : les valeurs de service synthétiques sont masquées avant tout message.
        const masquer = (texteSortie) => secretsService.reduce((acc, s) => acc.replaceAll(s, '[secret masqué]'), texteSortie);
        return { code, signal, stdout: masquer(sortieStd), stderr: masquer(sortieErr) };
      } finally { clearTimeout(alarme); }
    };

    // Script exécuté dans le CLI Playwright : filtre loopback avant toute navigation, aucune réponse remplacée.
    const scriptCommun = `
      const origine = ${JSON.stringify(origine)};
      await page.context().route('**/*', (route) => {
        let url;
        try { url = new URL(route.request().url()); } catch { return route.abort(); }
        return url.origin === origine || ['about:', 'data:', 'blob:'].includes(url.protocol) ? route.continue() : route.abort();
      });
      const demandes = [];
      const lectures = [];
      page.on('request', (requete) => {
        const url = new URL(requete.url());
        demandes.push(requete.method() + ' ' + url.pathname);
      });
      page.on('response', (reponse) => {
        const url = new URL(reponse.url());
        if (url.origin === origine && url.pathname === '/journal') lectures.push({
          projet: url.searchParams.get('projet'), session: url.searchParams.get('session'), statut: reponse.status(),
        });
      });
      const etat = () => page.evaluate(() => {
        const visible = (selecteur) => { const e = document.querySelector(selecteur); return Boolean(e && !e.hidden && e.getClientRects().length); };
        return {
          textes: [...document.querySelectorAll('#entries .entry-text')].map((e) => e.textContent),
          projet: document.querySelector('#session-project').textContent,
          sessions: document.querySelectorAll('[data-testid=session]').length,
          panneauConnexion: visible('#auth'), espace: visible('#workspace'),
          connexion: document.querySelector('#connexion').dataset.state,
          message: document.querySelector('#connexion').textContent,
          corps: document.body.innerText,
          largeur: document.documentElement.scrollWidth, fenetre: window.innerWidth,
          stockage: localStorage.length + sessionStorage.length,
        };
      });`;
    const scriptAutorise = (c) => `async (page) => {${scriptCommun}
      const attendre = async () => {
        await page.waitForFunction(() => document.querySelector('#connexion')?.dataset.state === 'online' &&
          document.querySelectorAll('#entries .entry-text').length > 0, null, { timeout: 20000 });
        return etat();
      };
      await page.goto(origine + '/', { waitUntil: 'domcontentloaded' });
      const large = await attendre();
      await page.setViewportSize({ width: 320, height: 640 });
      await page.reload({ waitUntil: 'domcontentloaded' });
      const etroit = await attendre();
      ${c.capture ? `await page.screenshot({ path: ${JSON.stringify(c.capture)} });` : ''}
      const autre = await page.evaluate(async ([url, extrait]) => {
        const reponse = await fetch(url, { cache: 'no-store', redirect: 'error' });
        const corps = await reponse.text();
        return { statut: reponse.status, fuite: corps.includes(extrait) };
      }, [origine + '/journal?' + new URLSearchParams(${JSON.stringify(c.autre)}), ${JSON.stringify(c.texteAutre)}]);
      const cookies = (await page.context().cookies()).map((cookie) => cookie.name);
      return { large, etroit, autre, cookies, demandes, lectures };
    }`;
    const scriptRefuse = `async (page) => {${scriptCommun}
      await page.goto(origine + '/', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => ['online', 'offline'].includes(document.querySelector('#connexion')?.dataset.state),
        null, { timeout: 20000 });
      await page.waitForTimeout(1500);
      const final = await etat();
      const cookies = (await page.context().cookies()).map((cookie) => cookie.name);
      return { final, cookies, demandes };
    }`;

    const executerContexte = async (nom, jeton, script) => {
      const nomSession = 'oxx-' + nom + '-' + process.pid;
      const cheminEtat = join(dossier, 'etat-' + nom + '.json');
      const cheminConfig = join(dossier, 'playwright-' + nom + '.json');
      const cheminScript = join(dossier, 'preuve-' + nom + '.js');
      await writeFile(cheminEtat, JSON.stringify({ cookies: jeton === null ? [] : [{ name: 'CF_Authorization', value: jeton,
        domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }], origins: [] }),
      { flag: 'wx' });
      // ignoreHTTPSErrors ne vaut que pour ce contexte neuf ; le filtre loopback est posé avant toute navigation.
      try {
        await writeFile(cheminConfig, JSON.stringify({ browser: { isolated: true, contextOptions: {
          ignoreHTTPSErrors: true, serviceWorkers: 'block', storageState: cheminEtat, viewport: { width: 1280, height: 800 },
        } } }), { flag: 'wx' });
        await writeFile(cheminScript, script, { flag: 'wx' });
        const ouverture = await lancerPlaywright(nomSession, ['open', '--config=' + cheminConfig]);
        assert.equal(ouverture.code, 0, 'Ouverture Playwright impossible : ' + ouverture.stderr + ouverture.stdout);
        await unlink(cheminEtat);
        const execution = await lancerPlaywright(nomSession, ['run-code', '--filename', cheminScript]);
        assert.equal(execution.code, 0, 'Exécution Playwright impossible : ' + execution.stderr + execution.stdout);
        assert.ok(!/###\s*Error/iu.test(execution.stdout), 'Erreur Playwright : ' + execution.stdout);
        const bloc = /###\s*Result\s*([\s\S]*?)(?:\n###|$)/u.exec(execution.stdout)?.[1].trim();
        assert.ok(bloc, 'Résultat Playwright absent : ' + execution.stdout);
        let resultat = JSON.parse(bloc);
        if (typeof resultat === 'string') resultat = JSON.parse(resultat);
        return resultat;
      } finally {
        await lancerPlaywright(nomSession, ['close']).catch(() => {});
        await unlink(cheminEtat).catch(() => {});
        await unlink(cheminConfig).catch(() => {});
        await unlink(cheminScript).catch(() => {});
      }
    };

    outilsWeb = { executerContexte, scriptCommun };

    const verifierAutorise = (resultat, filPropre, textePropre, texteAutre) => {
      for (const [libelle, vue] of [['large', resultat.large], ['320', resultat.etroit]]) {
        assert.deepEqual(vue.textes, [textePropre], 'Journal inattendu (' + libelle + ')');
        assert.equal(vue.projet, filPropre.projet);
        assert.equal(vue.sessions, 1);
        assert.equal(vue.panneauConnexion, false, 'Panneau de connexion locale visible.');
        assert.ok(!vue.corps.includes(texteAutre));
        assert.equal(vue.stockage, 0);
      }
      assert.equal(resultat.etroit.fenetre, 320);
      assert.ok(resultat.etroit.largeur <= 320, 'Débordement horizontal à 320 pixels.');
      assert.equal(resultat.autre.statut, 403);
      assert.equal(resultat.autre.fuite, false);
      const lectures = resultat.lectures.filter(({ statut }) => statut === 200);
      assert.ok(lectures.length >= 2);
      assert.ok(lectures.every(({ projet, session }) => projet === filPropre.projet && session === filPropre.session));
      assert.deepEqual(resultat.cookies, ['CF_Authorization']);
    };

    const captureWeb = dossierCaptures && join(dossierCaptures, 'web-humain-a.png');
    const compteA = await executerContexte('a', jwtA, scriptAutorise({ autre: { projet: filB.projet, session: filB.session },
      texteAutre: texteB, capture: captureWeb }));
    verifierAutorise(compteA, fil, texte, texteB);
    if (captureWeb) captures.push({ fichier: 'web-humain-a.png', nature: 'image Playwright, compte A seul',
      contenu: 'fil synthétique ' + fil.session, qualification });
    const compteB = await executerContexte('b', jwtB, scriptAutorise({ autre: { projet: fil.projet, session: fil.session }, texteAutre: texte }));
    verifierAutorise(compteB, filB, texteB, texte);
    const compteC = await executerContexte('c', jwtC, scriptRefuse);
    const { final } = compteC;
    assert.deepEqual(final.textes, []);
    assert.equal(final.sessions, 0);
    assert.equal(final.espace, false);
    assert.equal(final.panneauConnexion, false);
    assert.equal(final.connexion, 'offline');
    assert.equal(final.message, 'Aucun projet autorisé');
    assert.ok(!final.corps.includes(texte) && !final.corps.includes(texteB) &&
      !final.corps.includes(fil.projet) && !final.corps.includes(filB.projet));
    assert.deepEqual(compteC.cookies, ['CF_Authorization']);

    let agentWeb;
    if (agents && tacheLabo) {
      // Sous --tache-labo, l’identité navigateur n’a droit qu’au projet de tâche (vue à un seul fil exigée plus bas) :
      // ce parcours de lecture de fil est remplacé par le parcours navigateur de tâche, sous la même paire.
      captures.push({ fichier: null, nature: 'image Playwright, navigateur agent hors tâche',
        blocage: 'remplacée par web-tache-en-cours.png et web-tache-fin.png (même identité navigateur)', qualification });
    }
    if (agents && !tacheLabo) {
      // Navigateur automatisé : aucun cookie, paire du canal navigateur ajoutée au contexte réseau pour l’origine
      // HTTPS exacte seulement ; toute autre origine est abandonnée. Le JS de l’application ne la voit jamais.
      modeWeb = false;
      canalService = 'navigateur';
      const debutJournalWebAgent = journalAcces.length;
      const captureAgent = dossierCaptures && join(dossierCaptures, 'web-agent.png');
      const scriptAgent = `async (page) => {${scriptCommun}
        await page.route('**/*', (route) => {
          let url;
          try { url = new URL(route.request().url()); } catch { return route.abort(); }
          if (url.origin !== origine || url.protocol !== 'https:') return route.abort();
          return route.continue({ headers: { ...route.request().headers(),
            'cf-access-client-id': ${JSON.stringify(pairesService.navigateur.id)},
            'cf-access-client-secret': ${JSON.stringify(pairesService.navigateur.secret)} } });
        });
        await page.goto(origine + '/', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => document.querySelector('#connexion')?.dataset.state === 'online' &&
          document.querySelectorAll('#entries .entry-text').length > 0, null, { timeout: 20000 });
        const vue = await etat();
        ${captureAgent ? `await page.screenshot({ path: ${JSON.stringify(captureAgent)} });` : ''}
        const visibleParJs = await page.evaluate(() => document.documentElement.outerHTML + document.cookie +
          JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + location.href);
        const cookies = (await page.context().cookies()).map((cookie) => cookie.name);
        return { vue, cookies, demandes, lectures, fuiteJs: ${JSON.stringify(secretsService)}
          .some((s) => visibleParJs.includes(s)) };
      }`;
      agentWeb = await executerContexte('agent', null, scriptAgent);
      await attendreJournalAcces();
      verifierIdentitesPont(debutJournalWebAgent,
        { nature: 'service', canal: 'navigateur', identifiant: identifiantsService.navigateur }, 'navigateur agent');
      assert.deepEqual(agentWeb.vue.textes, [texte]);
      assert.equal(agentWeb.vue.panneauConnexion, false);
      assert.equal(agentWeb.vue.stockage, 0);
      assert.deepEqual(agentWeb.cookies, [], 'Access strict ne doit poser aucun cookie.');
      assert.equal(agentWeb.fuiteJs, false, 'Jeton de service visible du JS, du DOM, du stockage ou de l’URL.');
      assert.ok(agentWeb.lectures.every(({ projet, session }) => projet === fil.projet && session === fil.session));
      canalService = null;
      modeWeb = true;
      if (captureAgent) captures.push({ fichier: 'web-agent.png', nature: 'image Playwright, navigateur agent',
        contenu: 'fil synthétique ' + fil.session, qualification });
    }

    assert.ifError(erreurRelais);
    const routesWeb = versEdge.slice(debutWeb);
    const interdites = (routes) => routes.filter((route) => /\/auth\/connexion|\/tour(\/|\?|$)/u.test(route)).length;
    const interditesNavigateur = [compteA, compteB, compteC, agentWeb].filter(Boolean).reduce((total, resultat) => total + interdites(resultat.demandes ?? []), 0);
    assert.equal(interdites(routesWeb.map(({ route }) => route)), 0);
    assert.equal(interditesNavigateur, 0);
    assert.equal(tours, 0);
    assert.ok(versPont.length > debutPont);
    assert.ok(routesWeb.every(({ route, statut }) => statut !== undefined && (statut === 200 || statut === 403)),
      'Statut inattendu : ' + JSON.stringify(routesWeb));
    Object.assign(bilan, { web: { contextes: 3, requetesTlsWeb: routesWeb.length, requetesPontWeb: versPont.length - debutPont,
      comptesLus: 2, relectures320: 2, refusAutreCompte: 2, troisiemeCompteSansFil: true, authConnexionEtTour: 0,
      cookieApplicatifOuBearer: 0, secondes: (performance.now() - chronoWeb) / 1000 },
      secondes: (performance.now() - debut) / 1000 });
  }
  if (tacheLabo) {
    // Exécuté après tous les parcours par défaut, qui gardent tours === 0. Projet dédié, explicitement partagé par
    // les trois identités de service (CLI, Windows, navigateur) et le seul compte humain de tâche ; les comptes
    // humains des parcours de lecture n’y ont aucun droit.
    const chronoTache = performance.now();
    assert.equal(tours, 0);
    const journalTache = pont.ouvrirSession(filTache);
    moteurTache = creerMoteurTache(journalTache);
    jwtTache = emettreJwt({ email: emailTache, sub: 'sujet-tache-labo' });
    jetonsTache.push(jwtTache);
    const clientIdTache = randomUUID();
    const cibleTache = ['journal', '--projet', filTache.projet, '--session', filTache.session];
    const lireTache = () => journalTache.lire({ session: filTache.session });
    const enService = (canal) => { modeWeb = false; canalService = canal; };
    const identitesTache = {};
    const identiteService = (canal) => ({ nature: 'service', canal, identifiant: identifiantsService[canal] });

    // 0. Séparation humaine : le compte humain du parcours par défaut n’a aucun droit sur le projet de tâche.
    modeWeb = false;
    canalService = null;
    const debutJournalHumain = journalAcces.length;
    const debutEdgeHumain = versEdge.length;
    // JWT neuf du même compte humain (adresse par défaut) : valide peut avoir expiré après les parcours Web.
    const jwtHumainA = emettreJwt();
    jetonsTache.push(jwtHumainA);
    jwtHumainAttendu = jwtHumainA;
    let humainHorsTache;
    try { humainHorsTache = await lancerCli(cibleTache, jwtHumainA); }
    finally { jwtHumainAttendu = valide; }
    assert.equal(humainHorsTache.code, 1);
    assert.deepEqual(humainHorsTache.lignes, []);
    assert.match(humainHorsTache.stderr, /HTTP 403/u);
    assert.deepEqual(versEdge.slice(debutEdgeHumain).at(-1), { route: journalTacheRoute, canal: null, statut: 403 });
    await attendreJournalAcces();
    verifierIdentitesPont(debutJournalHumain, { nature: 'humain', canal: null, identifiant }, 'humain hors tâche');
    assert.ok(journalAcces.slice(debutJournalHumain).some(({ route, statut }) => route === '/journal' && statut === 403));
    assert.equal(moteurTache.etat, 'arme');

    // 1. CLI agent (paire et assertion du canal cli) : fil vide, démarrage avec le prompt synthétique, lecture en cours.
    enService('cli');
    const debutA = versEdge.length;
    const debutJournalA = journalAcces.length;
    const phaseA = await lancerCliService(['session'], [['renouveler'], cibleTache,
      ['demarrer', '--projet', filTache.projet, '--session', filTache.session, '--epoque', filTache.epoque,
        '--texte', promptTache, '--client-id', clientIdTache], cibleTache, ['deconnexion']]
      .map((commande) => JSON.stringify(commande)).join('\n'));
    assert.equal(phaseA.code, 0, phaseA.stderr + phaseA.stdout);
    assert.equal(phaseA.stderr, '');
    assert.equal(phaseA.lignes.length, 5);
    const [renA, videA, demarreA, enCoursA, decA] = phaseA.lignes;
    assert.deepEqual([renA, decA], [{ verdict: 'renouveler' }, { verdict: 'deconnexion', portee: 'locale' }]);
    assert.deepEqual([videA.epoque, videA.elements, videA.tourActif], [filTache.epoque, [], null]);
    assert.deepEqual(demarreA, { verdict: 'demarre', tour: tourTache });
    verifierJournalTache(enCoursA, 'en_cours', clientIdTache);
    assert.deepEqual(enCoursA, lireTache(), 'La CLI doit montrer exactement le journal du pont.');
    assert.deepEqual(versEdge.slice(debutA).map(({ route, statut }) => [route, statut]),
      ['GET /configuration', 'POST /auth/renouveler', journalTacheRoute,
        'POST /tour/demarrer?projet=' + encodeURIComponent(filTache.projet) + '&session=' + encodeURIComponent(filTache.session),
        journalTacheRoute]
        .map((route) => [route, 200]));
    await attendreJournalAcces();
    identitesTache.cliEnCours = verifierIdentitesPont(debutJournalA, identiteService('cli'), 'CLI tâche en cours');
    await ecrireCapture('cli-tache-en-cours.txt', '# ' + qualificationTache + '\n# Stdout exact de la CLI agent ' +
      '(identité de service cli) : démarrage puis lecture en cours.\n' + phaseA.stdout, 'sortie texte CLI agent (pas une image)',
    qualificationTache);
    canalService = null;

    // 2. Fenêtre Windows réelle pendant la tâche, si le bureau est déverrouillé.
    const windowsTache = [];
    const tenterWindows = async (phase, attendus, absents) => {
      if (!windowsExe) {
        captures.push({ fichier: null, nature: 'capture Windows tâche ' + phase, blocage: 'non demandée (--windows-exe absent)',
          qualification: qualificationTache });
        return;
      }
      const resultat = await observerWindowsTache({ attendus, absents, nomCapture: 'windows-tache-' + phase + '.png' });
      windowsTache.push({ phase, ...resultat });
      captures.push(resultat.fichier
        ? { fichier: resultat.fichier, nature: 'image PrintWindow de la fenêtre OXX, tâche ' + phase,
          contenu: 'fil synthétique ' + filTache.session, qualification: qualificationTache }
        : { fichier: null, nature: 'capture Windows tâche ' + phase, blocage: resultat.blocage, qualification: qualificationTache });
    };
    await tenterWindows('en-cours', [promptTache], [finaleTache]);
    assert.equal(moteurTache.etat, 'en_cours');

    // 3. Navigateur agent : capture en cours, puis le moteur avance seulement une fois cette image écrite.
    let webTache;
    if (webCli) {
      assert.ok(outilsWeb, 'Outils Web indisponibles.');
      enService('navigateur');
      const debutWeb = versEdge.length;
      const debutJournalWeb = journalAcces.length;
      const captureEnCours = join(dossierCaptures, 'web-tache-en-cours.png');
      const captureFin = join(dossierCaptures, 'web-tache-fin.png');
      const scriptTache = `async (page) => {${outilsWeb.scriptCommun}
        await page.route('**/*', (route) => {
          let url;
          try { url = new URL(route.request().url()); } catch { return route.abort(); }
          if (url.origin !== origine || url.protocol !== 'https:') return route.abort();
          return route.continue({ headers: { ...route.request().headers(),
            'cf-access-client-id': ${JSON.stringify(pairesService.navigateur.id)},
            'cf-access-client-secret': ${JSON.stringify(pairesService.navigateur.secret)} } });
        });
        const vueTache = async () => ({ ...(await etat()), ...(await page.evaluate(() => ({
          bloc: document.querySelector('#entries')?.innerText ?? '' }))) });
        await page.goto(origine + '/', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(([invite, partiel]) => {
          const bloc = document.querySelector('#entries')?.innerText ?? '';
          return document.querySelector('#connexion')?.dataset.state === 'online' && bloc.includes(invite) && bloc.includes(partiel);
        }, [${JSON.stringify(promptTache)}, 'carnet-lin'], { timeout: 20000 });
        const enCours = await vueTache();
        await page.screenshot({ path: ${JSON.stringify(captureEnCours)} });
        await page.waitForFunction((finale) => (document.querySelector('#entries')?.innerText ?? '').includes(finale),
          ${JSON.stringify(finaleTache)}, { timeout: 30000 });
        const fin = await vueTache();
        await page.screenshot({ path: ${JSON.stringify(captureFin)} });
        const visibleParJs = await page.evaluate(() => document.documentElement.outerHTML + document.cookie +
          JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + location.href);
        const cookies = (await page.context().cookies()).map((cookie) => cookie.name);
        return { enCours, fin, cookies, demandes, lectures, fuiteJs: ${JSON.stringify(secretsService)}
          .some((s) => visibleParJs.includes(s)) };
      }`;
      let arret = false;
      const avance = (async () => {
        const limite = Date.now() + 45000;
        while (!arret && Date.now() < limite) {
          if (await stat(captureEnCours).then(() => true, () => false)) { moteurTache.avancer(); return true; }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return false;
      })();
      try { webTache = await outilsWeb.executerContexte('tache', null, scriptTache); }
      finally { arret = true; }
      assert.equal(await avance, true, 'Le moteur simulé n’a pas avancé après la capture en cours.');
      assert.ifError(erreurRelais);
      const marqueurs = [promptTache, commentaireTache, commandeTache, 'tasse-ceramique'];
      for (const [phase, vue, nombre, attendus] of [['en cours', webTache.enCours, 2, marqueurs],
        ['fin', webTache.fin, 3, [...marqueurs, finaleTache]]]) {
        // .entry-text couvre les messages ; la commande possède son propre rendu, vérifié par l'ordre du bloc.
        assert.equal(vue.textes.length, nombre, 'Nombre d’éléments Web (' + phase + ') : ' + JSON.stringify(vue.textes));
        assert.ok(ordonne(vue.bloc, attendus), 'Ordre Web inattendu (' + phase + ') : ' + JSON.stringify(vue.bloc));
        assert.equal(vue.projet, filTache.projet);
        assert.equal(vue.sessions, 1);
        assert.equal(vue.panneauConnexion, false);
        assert.equal(vue.stockage, 0);
        assert.ok(!vue.corps.includes(texte) && !vue.corps.includes(fil.projet), 'Fil d’un autre compte visible.');
      }
      assert.ok(!webTache.enCours.bloc.includes(finaleTache) && !webTache.enCours.bloc.includes('bougie-cedre'),
        'La capture « en cours » montre déjà la suite de la tâche.');
      assert.deepEqual(webTache.cookies, [], 'Access strict ne doit poser aucun cookie.');
      assert.equal(webTache.fuiteJs, false, 'Jeton de service visible du JS, du DOM, du stockage ou de l’URL.');
      assert.ok(webTache.lectures.length >= 2 && webTache.lectures.every(({ projet, session, statut }) =>
        projet === filTache.projet && session === filTache.session && statut === 200));
      assert.ok(!webTache.demandes.some((route) => /\/auth\/connexion|\/tour(\/|\?|$)/u.test(route)),
        'Le navigateur agent ne doit ni se connecter localement ni piloter le tour.');
      assert.ok(versEdge.slice(debutWeb).every(({ route, statut, canal }) => statut === 200 && canal === 'navigateur' &&
        !/\/tour(\/|\?|$)/u.test(route)));
      await attendreJournalAcces();
      identitesTache.navigateur = verifierIdentitesPont(debutJournalWeb, identiteService('navigateur'), 'navigateur tâche');
      canalService = null;
      for (const [fichier, phase] of [['web-tache-en-cours.png', 'en cours de tâche'], ['web-tache-fin.png', 'fin de tâche']]) {
        captures.push({ fichier, nature: 'image Playwright, navigateur agent, ' + phase,
          contenu: 'fil synthétique ' + filTache.session, qualification: qualificationTache });
      }
    } else {
      moteurTache.avancer();
      captures.push({ fichier: null, nature: 'capture Web tâche', blocage: 'non demandée (--web-cli absent)',
        qualification: qualificationTache });
    }
    assert.equal(moteurTache.etat, 'termine');

    // 4. CLI agent (canal cli) : lecture finale.
    enService('cli');
    const debutB = versEdge.length;
    const debutJournalB = journalAcces.length;
    const phaseB = await lancerCliService(['session'], [['renouveler'], cibleTache, ['deconnexion']]
      .map((commande) => JSON.stringify(commande)).join('\n'));
    assert.equal(phaseB.code, 0, phaseB.stderr + phaseB.stdout);
    assert.equal(phaseB.stderr, '');
    assert.equal(phaseB.lignes.length, 3);
    verifierJournalTache(phaseB.lignes[1], 'fin', clientIdTache);
    assert.deepEqual(phaseB.lignes[1], lireTache());
    assert.deepEqual(versEdge.slice(debutB).map(({ route, statut }) => [route, statut]),
      ['GET /configuration', 'POST /auth/renouveler', journalTacheRoute].map((route) => [route, 200]));
    await attendreJournalAcces();
    identitesTache.cliFin = verifierIdentitesPont(debutJournalB, identiteService('cli'), 'CLI tâche fin');
    canalService = null;
    await ecrireCapture('cli-tache-fin.txt', '# ' + qualificationTache + '\n# Stdout exact de la CLI agent ' +
      '(identité de service cli) : lecture après la fin du tour.\n' + phaseB.stdout, 'sortie texte CLI agent (pas une image)',
    qualificationTache);

    // 4 bis. Compte humain de tâche : identité distincte des trois services, même fil partagé, lecture identique.
    const debutJournalHumainTache = journalAcces.length;
    // JWT humain neuf : celui du début de tâche (60 s) peut avoir expiré après le parcours Web.
    jwtTache = emettreJwt({ email: emailTache, sub: 'sujet-tache-labo' });
    jetonsTache.push(jwtTache);
    jwtHumainAttendu = jwtTache;
    let humainTache;
    try { humainTache = await lancerCli(cibleTache, jwtTache); }
    finally { jwtHumainAttendu = valide; }
    assert.equal(humainTache.code, 0, humainTache.stderr);
    assert.deepEqual(humainTache.lignes.at(-1), lireTache());
    await attendreJournalAcces();
    verifierIdentitesPont(debutJournalHumainTache, { nature: 'humain', canal: null, identifiant: identifiantTache },
      'humain de tâche');
    captures.push({ fichier: null, nature: 'image CLI', blocage: 'non produite : aucun rendu natif du terminal sans simuler ' +
      'une capture d’écran ; stdout exact conservé', qualification: qualificationTache });

    // 5. Fenêtre Windows réelle à la fin, si le bureau est déverrouillé.
    await tenterWindows('fin', [promptTache, finaleTache], []);
    canalService = null;
    modeWeb = false;
    // Aucune requête de la tâche n’a atteint le pont sous un identifiant de service inattendu.
    assert.ok(journalAcces.every(({ nature, canal, identifiant: id }) => nature !== 'service' || identifiantsService[canal] === id),
      'Service étiqueté sur un autre canal.');
    assert.ifError(erreurRelais);
    assert.equal(tours, 0, 'Un démarrage hors scénario de laboratoire a été demandé.');
    assert.equal(toursLabo, 1);

    captures.push({ fichier: null, nature: 'série 2 — vrai Qwen4 Core X', blocage: 'non produite par ce banc : ' +
      'moteur réel requis, jamais simulé', qualification: 'non applicable' });
    bilan.tacheLabo = { serie: 'laboratoire synthétique, moteur simulé', toursLabo,
      journal: { elementsEnCours: enCoursA.elements.length, elementsFin: phaseB.lignes[1].elements.length,
        ordre: phaseB.lignes[1].elements.map(({ type, phase }) => type + (phase ? ':' + phase : '')) },
      cli: { lectures: 3, demarrages: 1 },
      web: webTache ? { elementsEnCours: webTache.enCours.textes.length, elementsFin: webTache.fin.textes.length,
        captures: 2, cookies: 0 } : 'non demandé',
      windows: windowsExe ? windowsTache.map(({ phase, fichier, blocage }) => ({ phase, resultat: fichier ?? 'bloquée : ' + blocage }))
        : 'non demandé',
      // Requêtes vues par le pont pour chaque identité de service (étiquettes du pont, sans Client ID).
      identites: {
        cli: { identifiant: identifiantsService.cli, requetes: identitesTache.cliEnCours + identitesTache.cliFin },
        navigateur: webTache ? { identifiant: identifiantsService.navigateur, requetes: identitesTache.navigateur } : 'non demandé',
        windows: !windowsExe ? 'non demandé' : windowsTache.some(({ requetes }) => requetes > 0)
          ? { identifiant: identifiantsService.windows, requetes: windowsTache.reduce((n, { requetes = 0 }) => n + requetes, 0) }
          : 'non exercée : ' + windowsTache.map(({ blocage }) => blocage).filter(Boolean).join(' ; '),
        humainHorsTache: 'refus 403 sur le projet de tâche', humainTache: identifiantTache,
      },
      serieQwen4CoreX: 'non produite (vrai Qwen4 Core X absent, jamais simulé)', secondes: (performance.now() - chronoTache) / 1000 };
  }
  if (dossierCaptures) {
    if (!windowsExe) captures.push({ fichier: null, nature: 'capture Windows', blocage: 'non demandée (--windows-exe absent)', qualification });
    if (!webCli) captures.push({ fichier: null, nature: 'capture Web', blocage: 'non demandée (--web-cli absent)', qualification });
    await writeFile(join(dossierCaptures, 'captures.json'), JSON.stringify({ qualification, captures }, null, 2) + '\n', { flag: 'wx' });
    bilan.captures = captures.map(({ fichier, blocage }) => fichier ?? 'bloquée : ' + blocage);
  }
  // Ni paire de service, ni assertion, ni JWT dans le bilan, captures.json ou stdout.
  const texteBilan = JSON.stringify(bilan) + JSON.stringify(captures);
  assert.ok([...secretsService, ...Object.values(jwtServices), valide, ...jetonsWeb, ...jetonsTache]
    .every((s) => !texteBilan.includes(s)), 'Secret ou Client ID présent dans le bilan.');
  await writeFile(join(dossier, 'bilan-acces-cli.json'), JSON.stringify(bilan) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(bilan));
} finally {
  for (const serveur of [edge, passerelle].filter(Boolean)) { serveur.closeAllConnections(); serveur.close(); }
  await pont?.fermer();
}
