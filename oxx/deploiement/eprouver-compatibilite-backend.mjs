import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as attendre } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { creerPasserelle } from './passerelle.mjs';
import { ouvrirControleurCandidat, ouvrirRelanceBackend } from './eprouver-relance-backend.mjs';
import { examinerEtatReprise } from './verifier-etat-reprise.mjs';

const [binaire, option, ...extra] = process.argv.slice(2);
const migrationFermee = option === '--migration-fermee';
const repriseFermee = option === '--reprise-fermee' || migrationFermee;
const epuiserBudget = option === '--relance-supervisee-budget';
const cycleFerme = option === '--cycles-service-candidat-fermee';
const cyclesCandidat = option === '--cycles-service-candidat' || cycleFerme;
const candidatFerme = option === '--relance-service-candidat-fermee' || cycleFerme;
const controleurCandidat = option === '--relance-service-candidat' || candidatFerme || cyclesCandidat;
const conserverIntention = option === '--relance-supervisee-fermee' || candidatFerme;
const crashBackend = option === '--relance-supervisee-crash';
const perteSuperviseur = option === '--relance-service-labo-perte';
const controleurService = option === '--relance-service-labo' || perteSuperviseur;
const repriseSupervisee = option === '--relance-supervisee' || epuiserBudget || conserverIntention || crashBackend ||
  controleurService || controleurCandidat;
const reprisePlanifiee = option === '--relance-planifiee' || repriseSupervisee;
assert.ok(isAbsolute(binaire ?? '') && !extra.length &&
  (reprisePlanifiee || repriseFermee || [undefined, '--migration', '--transfert-passerelle'].includes(option)),
  'Usage : node eprouver-compatibilite-backend.mjs CHEMIN_ABSOLU_CODEX ' +
    '[--migration|--migration-fermee|--transfert-passerelle|--reprise-fermee|--relance-planifiee|' +
    '--relance-supervisee|--relance-supervisee-budget|--relance-supervisee-fermee|--relance-supervisee-crash|' +
    '--relance-service-labo|--relance-service-labo-perte|--relance-service-candidat|--relance-service-candidat-fermee|' +
    '--cycles-service-candidat|--cycles-service-candidat-fermee]');

const hote = '127.0.0.1';
const portService = 8507;
const autoriteService = `${hote}:${portService}`;
const demo = fileURLToPath(new URL('../server/demo-web-codex.mjs', import.meta.url));
const depot = fileURLToPath(new URL('../../', import.meta.url));
const revisionHistorique = '54a85d5c9844486979dc69fc9dec9be34d581112';
const parent = await realpath(tmpdir());
const dossier = await mkdtemp(join(parent, 'oxx-compatibilite-'));
const etat = join(dossier, 'etat');
const registre = join(dossier, 'admission.sqlite');
const compte = { identifiant: 'compatibilite', secret: randomBytes(32).toString('hex') };
const envSysteme = Object.fromEntries(Object.entries(process.env).filter(([cle]) =>
  /^(path|systemroot|windir|comspec|pathext|systemdrive|processor_architecture)$/iu.test(cle)));
Object.assign(envSysteme, { TMP: dossier, TEMP: dossier, TMPDIR: dossier, CODEX_HOME: dossier });
const env = { ...envSysteme, OXX_IDENTIFIANT: compte.identifiant, OXX_SECRET: compte.secret,
  OXX_ETAT_LABO: etat, OXX_REGISTRE_ADMISSION_LABO: registre, OXX_CLE_INTENTIONS_LABO: randomBytes(32).toString('hex') };

let portBackend;
let backend;
let planification;
const interruption = new AbortController();
const interrompre = () => interruption.abort(new Error('Banc interrompu.'));
const passerelle = creerPasserelle({
  origineHttps: 'https://compatibilite.example.invalid', emetteur: 'https://exemple.cloudflareaccess.com',
  audience: 'a'.repeat(64), chargerCles: () => assert.fail('Le banc local ne consulte pas Cloudflare.'),
  appelerAmont(options, recevoir) {
    assert.equal(options.hostname, hote);
    assert.equal(options.port, portService);
    // Pendant l’arrêt, ne pas joindre un port déjà rendu au système.
    if (!portBackend) throw new Error('Backend de laboratoire arrêté.');
    const headers = { ...options.headers };
    // Raccorder le transport et l’autorité HTTP au même port éphémère.
    if (headers.host === autoriteService) headers.host = `${hote}:${portBackend}`;
    if (headers.origin === `http://${autoriteService}`) headers.origin = `http://${hote}:${portBackend}`;
    return request({ ...options, port: portBackend, headers }, recevoir);
  },
});

async function extraireBackendHistorique() {
  const racine = join(dossier, 'revision-historique');
  const archive = join(dossier, 'oxx-historique.tar');
  await mkdir(racine);
  const options = { cwd: depot, env: envSysteme, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 10_000 };
  execFileSync('git', ['archive', '--format=tar', `--output=${archive}`, revisionHistorique, 'oxx'], options);
  execFileSync('tar', ['-xf', archive, '-C', racine], options);
  return join(racine, 'oxx', 'server', 'demo-web-codex.mjs');
}

async function demarrerBackend(script = demo) {
  if (planification) {
    portBackend = Number(new URL(await planification.demarrer()).port);
    assert.ok(portBackend >= 49152 && portBackend !== passerelle.address().port);
    return;
  }
  const lancement = spawn(process.execPath, [script, binaire, dossier, '--labo-authentifie'],
    { windowsHide: true, cwd: dossier, env });
  const fin = once(lancement, 'close');
  const lignes = createInterface({ input: lancement.stdout });
  backend = { lancement, fin, lignes, diagnostic: '' };
  const courant = backend;
  lancement.stderr.on('data', (data) => { courant.diagnostic += data.toString('utf8'); });
  lancement.stdin.on('error', () => {});
  const [url] = await Promise.race([
    once(lignes, 'line', { signal: AbortSignal.any([interruption.signal, AbortSignal.timeout(10_000)]) }),
    fin.then(() => assert.fail('Arrêt avant écoute du backend. ' + courant.diagnostic)),
  ]);
  assert.match(url, /^http:\/\/127\.0\.0\.1:[0-9]+$/u);
  const port = Number(new URL(url).port);
  assert.ok(port > 0 && ![8504, portService, passerelle.address().port].includes(port));
  portBackend = port;
}

async function arreterBackend(panne = false, motifRefus) {
  if (planification) {
    const etatArrete = await planification.arreter(panne, motifRefus);
    portBackend = undefined;
    return etatArrete;
  }
  if (!backend) return;
  const { lancement, fin, lignes } = backend;
  const delai = setTimeout(() => lancement.kill(), 8000);
  lancement.stdin.end('q\n');
  try {
    const [code, signal] = await fin;
    assert.equal(signal, null);
    assert.equal(code, 0, backend.diagnostic);
  } finally {
    clearTimeout(delai);
    lignes.close();
    portBackend = undefined;
    backend = undefined;
  }
}

function mesurer(debut) { return Math.round(performance.now() - debut); }

async function appeler(route, { jeton, cookie, donnees } = {}) {
  const origine = `http://${hote}:${passerelle.address().port}`;
  const headers = { Origin: origine };
  if (jeton) headers.Authorization = 'Bearer ' + jeton;
  if (cookie) headers.Cookie = cookie;
  if (donnees) headers['Content-Type'] = 'application/json';
  const reponse = await fetch(origine + route, { headers, method: donnees ? 'POST' : 'GET',
    body: donnees && JSON.stringify(donnees), redirect: 'error',
    signal: AbortSignal.any([interruption.signal, AbortSignal.timeout(5000)]) });
  return { statut: reponse.status, corps: await reponse.json(), cookie: reponse.headers.get('set-cookie')?.split(';')[0] };
}

async function connecter() {
  const connexion = await appeler('/auth/connexion', { donnees: compte });
  assert.equal(connexion.statut, 200);
  assert.equal(connexion.corps.identifiant, compte.identifiant);
  assert.match(connexion.corps.jeton, /^[A-Za-z0-9_-]{43}$/u);
  assert.match(connexion.cookie, /^oxx_renouvellement=[A-Za-z0-9_-]{43}$/u);
  return { jeton: connexion.corps.jeton, cookie: connexion.cookie };
}

async function verifierEtat(statut, verdict, lecture) {
  const health = await appeler('/health');
  assert.equal(health.statut, statut);
  assert.deepEqual(health.corps, { verdict, lecture });
  if (!portBackend) return;
  const disponibilite = await appeler('/disponibilite');
  if (statut === 503 && verdict === 'inconnu') {
    assert.equal(disponibilite.statut, 404);
    assert.deepEqual(disponibilite.corps, { verdict: 'route_inconnue' });
    return;
  }
  assert.equal(disponibilite.statut, 200);
  assert.deepEqual(disponibilite.corps, { service: 'oxx', version: 1, lecture, tours: verdict });
}

function cibler(route, { projet, session }) { return route + '?' + new URLSearchParams({ projet, session }); }

async function verifierRefus(cible, acces) {
  const anonyme = await appeler(cibler('/journal', cible));
  assert.equal(anonyme.statut, 401);
  assert.deepEqual(anonyme.corps, { verdict: 'authentification_requise' });
  const interdit = await appeler(cibler('/journal', { ...cible, projet: 'stock' }), acces);
  assert.equal(interdit.statut, 403);
  assert.deepEqual(interdit.corps, { verdict: 'projet_interdit' });
}

async function lireJournal(cible, acces) {
  const journal = await appeler(cibler('/journal', cible), acces);
  assert.equal(journal.statut, 200);
  return journal.corps;
}

function lirePreuves() {
  const db = new DatabaseSync(registre, { readOnly: true });
  try {
    return db.prepare(`
      SELECT client, session, tour, phase, statut_terminal, preuves_finales.empreinte
      FROM intentions LEFT JOIN preuves_finales USING (client) ORDER BY client
    `).all();
  } finally { db.close(); }
}

function basculerAdmissionTemoin(phaseOrigine, phaseCible) {
  const db = new DatabaseSync(registre);
  try {
    // Le fichier temporaire n’est accessible à aucun moteur réel. Cette bascule simule l’autorité de maintenance.
    const changement = db.prepare(`
      UPDATE admission SET phase = ?, generation = generation + 1
      WHERE singleton = 1 AND phase = ? AND NOT EXISTS (SELECT 1 FROM travaux_ouverts)
    `).run(phaseCible, phaseOrigine);
    assert.equal(changement.changes, 1);
  } finally { db.close(); }
}

const selectionnerHistorique = (journal) => journal.elements.map(({ cle, tour, type, texte, statutTour,
  finaleAttestee }) => ({ cle, tour, type, texte, statutTour, finaleAttestee: Boolean(finaleAttestee) }));

async function transfererPasserelle(cible, acces, journal) {
  assert.equal(process.platform, 'win32');
  assert.ok(portBackend >= 49152 && portBackend !== passerelle.address().port);
  const copie = join(dossier, 'deploiement');
  await mkdir(copie);
  for (const nom of ['service-windows.ps1', 'eprouver-tache-passerelle.ps1']) {
    await copyFile(fileURLToPath(new URL(nom, import.meta.url)), join(copie, nom));
  }
  const temoin = join(copie, 'journal.json');
  await writeFile(temoin, JSON.stringify({
    ...cible, jeton: acces.jeton, epoque: journal.epoque, entrees: selectionnerHistorique(journal),
  }), { flag: 'wx' });
  const passerelleOriginale = new URL('./passerelle.mjs', import.meta.url).href;
  await writeFile(join(copie, 'passerelle.mjs'), `
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createInterface } from 'node:readline';
import { creerPasserelle } from ${JSON.stringify(passerelleOriginale)};
const [option, valeur, ...reste] = process.argv.slice(2);
const port = Number(valeur);
const amont = ${portBackend};
assert.ok(option === '--port' && !reste.length && Number.isInteger(port) && port >= 49152 && port !== amont);
const autorite = '127.0.0.1:' + amont;
const serveur = creerPasserelle({
  origineHttps: process.env.OXX_ORIGINE_HTTPS,
  emetteur: process.env.OXX_ACCESS_ISSUER,
  audience: process.env.OXX_ACCESS_AUDIENCE,
  chargerCles() { throw new Error('Aucun accès externe dans le banc de transfert.'); },
  appelerAmont(options, recevoir) {
    assert.equal(options.hostname, '127.0.0.1');
    assert.equal(options.port, 8507);
    const headers = { ...options.headers };
    if (headers.host === '127.0.0.1:8507') headers.host = autorite;
    if (headers.origin === 'http://127.0.0.1:8507') headers.origin = 'http://' + autorite;
    return request({ ...options, port: amont, headers }, recevoir);
  },
});
serveur.listen(port, '127.0.0.1');
const controle = createInterface({ input: process.stdin });
controle.on('line', (ligne) => {
  if (ligne.trim() !== 'q') return;
  controle.close();
  serveur.close();
  serveur.closeIdleConnections();
});
`, { flag: 'wx' });
  const { stdout } = await promisify(execFile)('pwsh', ['-NoProfile', '-NonInteractive', '-File',
    join(copie, 'eprouver-tache-passerelle.ps1'), '-Transfert', '-TemoinJournal', temoin], {
    cwd: copie, windowsHide: true, encoding: 'utf8', timeout: 55_000,
  });
  const bilan = JSON.parse(stdout);
  assert.equal(bilan.lecturesJournal, 3);
  assert.equal(bilan.connexionsIndisponibles, 2);
  assert.equal(bilan.configurationIdentique, true);
  assert.equal(bilan.refusDoubleLancement, true);
  return bilan;
}

const debut = performance.now();
let bilan;
let erreurCampagne;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, interrompre);
campagne: try {
  const version = execFileSync(binaire, ['--version'], { cwd: dossier, env: envSysteme, encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 5000 }).trim();
  assert.equal(version, 'codex-cli 0.174.0');
  const historiqueDemo = option === '--migration' || migrationFermee ? await extraireBackendHistorique() : undefined;
  const verifierEtatInitial = () => historiqueDemo ? verifierEtat(503, 'inconnu', false) : verifierEtat(200, 'pret', true);
  await mkdir(etat);
  const db = new DatabaseSync(registre);
  try {
    db.exec(`
      CREATE TABLE admission (singleton INTEGER PRIMARY KEY, phase TEXT, generation INTEGER);
      INSERT INTO admission VALUES (1, 'ouverte', 0);
      CREATE TABLE preparations (id TEXT PRIMARY KEY);
      CREATE TABLE travaux_ouverts (id TEXT PRIMARY KEY);
      CREATE TABLE travail_exclusif (
        singleton INTEGER PRIMARY KEY, id TEXT REFERENCES travaux_ouverts (id) ON DELETE CASCADE
      );
    `);
  } finally { db.close(); }

  if (reprisePlanifiee) {
    planification = controleurCandidat ? await ouvrirControleurCandidat({ dossier, binaire, env, signal: interruption.signal,
      campagneAutomatique: cyclesCandidat }) :
      await ouvrirRelanceBackend({ dossier, demo, binaire, env, signal: interruption.signal,
        superviser: repriseSupervisee, retenirAppServer: crashBackend, controleurService });
  }

  passerelle.listen(0, hote);
  await once(passerelle, 'listening');
  const ecoute = passerelle.address();
  assert.equal(ecoute.address, hote);
  assert.ok(ecoute.port > 0 && ![8504, portService].includes(ecoute.port));
  const lancement = performance.now();
  await demarrerBackend(historiqueDemo);
  await verifierEtatInitial();
  const demarrageMs = mesurer(lancement);

  const accesAvant = await connecter();
  const sessionsAvant = await appeler('/sessions', accesAvant);
  assert.equal(sessionsAvant.statut, 200);
  assert.equal(sessionsAvant.corps.sessions.length, 1);
  const [cible] = sessionsAvant.corps.sessions;
  assert.equal(cible.projet, 'catalogue');
  await verifierRefus(cible, accesAvant);
  const initial = await lireJournal(cible, accesAvant);
  assert.deepEqual(initial.elements, []);
  const intention = { epoque: initial.epoque, texte: 'Tour synthétique de compatibilité OXX.', clientId: randomUUID() };
  const demarrageTour = cibler('/tour/demarrer', cible);
  const tour = await appeler(demarrageTour, { ...accesAvant, donnees: intention });
  assert.equal(tour.statut, 200);
  assert.equal(tour.corps.verdict, 'demarre');
  const attente = performance.now();
  let avant;
  for (;;) {
    avant = await lireJournal(cible, accesAvant);
    if (avant.elements.some((ligne) => ligne.tour === tour.corps.tour && ligne.finaleAttestee)) break;
    assert.ok(mesurer(attente) < 8000, 'Le journal du simulateur doit présenter une réponse attestée.');
    await attendre(35);
  }
  const historique = selectionnerHistorique(avant);
  assert.ok(historique.some((ligne) => ligne.type === 'userMessage' && ligne.texte === intention.texte));
  assert.ok(historique.some((ligne) => ligne.type === 'agentMessage' && ligne.statutTour === 'completed' &&
    ligne.finaleAttestee && ligne.texte === 'Le message est arrivé dans le simulateur OXX.'));
  const preuves = lirePreuves();
  assert.equal(preuves.length, 1);
  assert.equal(preuves[0].client, intention.clientId);
  assert.equal(preuves[0].session, cible.session);
  assert.equal(preuves[0].tour, tour.corps.tour);
  assert.equal(preuves[0].phase, 'terminee');
  assert.equal(preuves[0].statut_terminal, 'completed');
  assert.equal(preuves[0].empreinte.length, 32);
  await verifierEtatInitial();

  if (option === '--transfert-passerelle') {
    const transfert = await transfererPasserelle(cible, accesAvant, avant);
    assert.deepEqual(await lireJournal(cible, accesAvant), avant);
    assert.deepEqual(lirePreuves(), preuves);
    await arreterBackend();
    const artefacts = (await readdir(dossier)).filter((nom) => nom.startsWith('web-codex-cpu-'));
    assert.equal(artefacts.length, 1);
    const { requetes, confirmations, remisesJsonRpc, proxy, panne } =
      JSON.parse(await readFile(join(dossier, artefacts[0], 'bilan.json'), 'utf8'));
    assert.equal(requetes, 1);
    assert.equal(confirmations + remisesJsonRpc + proxy, 0);
    assert.equal(panne, undefined);
    bilan = { version, transfert, memeSessionEtEpoque: true, empreinteFinaleConservee: true,
      entreesJournal: historique.length, requetesSimulateur: requetes, dureeMs: mesurer(debut) };
    break campagne;
  }

  async function verifierContinuite(ancienAcces, ancienneEpoque) {
    const ancienJeton = await appeler(cibler('/journal', cible), ancienAcces);
    assert.deepEqual(ancienJeton.corps, { verdict: 'authentification_requise' });
    assert.equal(ancienJeton.statut, 401);
    const renouvellement = await appeler('/auth/renouveler', { cookie: ancienAcces.cookie, donnees: {} });
    assert.deepEqual(renouvellement.corps, { verdict: 'connexion_requise' });
    assert.equal(renouvellement.statut, 401);

    const acces = await connecter();
    const sessions = await appeler('/sessions', acces);
    assert.deepEqual(sessions.corps, sessionsAvant.corps);
    assert.equal(sessions.statut, 200);
    await verifierRefus(cible, acces);
    const journal = await lireJournal(cible, acces);
    assert.notEqual(journal.epoque, ancienneEpoque);
    assert.deepEqual(selectionnerHistorique(journal), historique);
    assert.ok(journal.elements.some((ligne) => ligne.finaleAttestee &&
      ligne.preuveFinale === 'resume_app_server_persistant'));
    const contextePerime = await appeler(demarrageTour, { ...acces, donnees: { ...intention, epoque: ancienneEpoque } });
    assert.equal(contextePerime.statut, 409);
    assert.deepEqual(contextePerime.corps, { verdict: 'epoque_invalide' });
    const doublon = await appeler(demarrageTour, { ...acces, donnees: { ...intention, epoque: journal.epoque } });
    assert.equal(doublon.statut, 409);
    assert.deepEqual(doublon.corps, { verdict: 'demande_deja_traitee' });
    assert.deepEqual(lirePreuves(), preuves);
    return { acces, epoque: journal.epoque };
  }

  async function verifierFermeture(acces, epoque, estHistorique = false) {
    if (estHistorique) await verifierEtat(503, 'inconnu', false);
    else await verifierEtat(503, 'indisponible', true);
    const lecture = await lireJournal(cible, acces);
    assert.equal(lecture.epoque, epoque);
    assert.deepEqual(selectionnerHistorique(lecture), historique);
    const depart = await appeler(demarrageTour, {
      ...acces, donnees: { epoque, texte: 'Tour interdit pendant la maintenance de copie.', clientId: randomUUID() },
    });
    assert.equal(depart.statut, 409);
    assert.deepEqual(depart.corps, { verdict: 'corex_occupe' });
    assert.deepEqual(lirePreuves(), preuves);
    const etat = examinerEtatReprise(dossier);
    assert.equal(etat.verdict, 'coherent');
    assert.equal(etat.registre.phase, 'reservee');
  }

  if (repriseFermee) {
    basculerAdmissionTemoin('ouverte', 'reservee');
    await verifierFermeture(accesAvant, avant.epoque, migrationFermee);
  }

  if (conserverIntention) {
    const demandeOuverte = { epoque: avant.epoque, texte: 'Attends une interruption.', clientId: randomUUID() };
    const tourOuvert = await appeler(demarrageTour, { ...accesAvant, donnees: demandeOuverte });
    assert.equal(tourOuvert.statut, 200);
    const attenteOuverture = performance.now();
    for (;;) {
      const journal = await lireJournal(cible, accesAvant);
      if (journal.elements.some((ligne) => ligne.tour === tourOuvert.corps.tour && ligne.texte?.includes('Le flux reste ouvert'))) break;
      assert.ok(mesurer(attenteOuverture) < 8000, 'Le simulateur doit signaler que son flux reste ouvert.');
      await attendre(35);
    }
    const etatArrete = await arreterBackend(!cycleFerme, 'etat_incoherent');
    assert.equal(etatArrete.registre.intentionsOuvertes, 1);
    assert.equal(etatArrete.profilVerrouille, false);
    const preuvesApres = lirePreuves();
    assert.deepEqual(preuvesApres.find(({ client }) => client === intention.clientId), preuves[0]);
    assert.equal(preuvesApres.find(({ client }) => client === demandeOuverte.clientId)?.statut_terminal, null);
    await verifierEtat(503, 'inconnu', false);
    const budgetDurable = candidatFerme && !cycleFerme ? await planification.verifierBudgetDurable() : undefined;
    const cycle = cycleFerme ? await planification.verifierCycleTache(true) : undefined;
    bilan = { version, superviseur: planification.bilan(), etatArrete,
      ...(budgetDurable && { budgetDurable }), ...(cycle && { cycle }), dureeMs: mesurer(debut) };
    break campagne;
  }

  if (cyclesCandidat) {
    await arreterBackend();
    portBackend = Number(new URL(await planification.demarrer(true)).port);
    const seconde = await verifierContinuite(accesAvant, avant.epoque);
    await arreterBackend();
    const cycle = await planification.verifierCycleTache();
    portBackend = Number(new URL(await planification.demarrerDirect()).port);
    await verifierContinuite(seconde.acces, seconde.epoque);
    await planification.arreterDirect();
    portBackend = undefined;
    const artefacts = (await readdir(dossier)).filter((nom) => nom.startsWith('web-codex-cpu-'));
    const requetes = await Promise.all(artefacts.map(async (nom) =>
      JSON.parse(await readFile(join(dossier, nom, 'bilan.json'), 'utf8')).requetes));
    assert.deepEqual(requetes.sort(), [0, 0, 1]);
    bilan = { version, cycle, retourDirect: true, entreesJournal: historique.length,
      empreinteFinaleConservee: true, requetesSimulateur: 1, dureeMs: mesurer(debut) };
    break campagne;
  }

  if (crashBackend) {
    const crash = await planification.crasher();
    portBackend = undefined;
    assert.deepEqual(lirePreuves(), preuves);
    assert.equal((await readdir(dossier)).filter((nom) => nom.startsWith('web-codex-cpu-')).length, 1);
    await verifierEtat(503, 'inconnu', false);
    bilan = { version, superviseur: planification.bilan(), crash, empreinteFinaleConservee: true,
      intentionsConservees: preuves.length, dureeMs: mesurer(debut) };
    break campagne;
  }

  const arret = performance.now();
  const etatEntreProcessus = await arreterBackend(reprisePlanifiee);
  const arretMs = mesurer(arret);
  const reprise = performance.now();
  const etatArrete = etatEntreProcessus ?? examinerEtatReprise(dossier);
  assert.equal(etatArrete.verdict, 'coherent');
  assert.equal(etatArrete.profilVerrouille, false);
  assert.equal(etatArrete.tracesLocales, 1);
  assert.equal(etatArrete.registre.preuvesFinales, 1);
  if (repriseFermee) assert.equal(etatArrete.registre.phase, 'reservee');
  await verifierEtat(503, 'inconnu', false);
  await demarrerBackend();
  if (repriseFermee) await verifierEtat(503, 'indisponible', true);
  else await verifierEtat(200, 'pret', true);
  const repriseMs = mesurer(reprise);
  const apres = await verifierContinuite(accesAvant, avant.epoque);
  const compteEtJournalMs = mesurer(reprise);
  if (repriseFermee) {
    await verifierFermeture(apres.acces, apres.epoque);
    if (!migrationFermee) {
      basculerAdmissionTemoin('reservee', 'ouverte');
      await verifierEtat(200, 'pret', true);
      assert.deepEqual(selectionnerHistorique(await lireJournal(cible, apres.acces)), historique);
    }
  }

  let retourHistorique;
  if (historiqueDemo) {
    const retour = performance.now();
    await arreterBackend();
    await verifierEtat(503, 'inconnu', false);
    await demarrerBackend(historiqueDemo);
    await verifierEtatInitial();
    const disponibiliteMs = mesurer(retour);
    const journalRetour = await verifierContinuite(apres.acces, apres.epoque);
    if (migrationFermee) await verifierFermeture(journalRetour.acces, journalRetour.epoque, true);
    retourHistorique = { health: 503, disponibiliteBackend: 404, disponibiliteMs, compteEtJournalMs: mesurer(retour) };
  }

  if (perteSuperviseur) {
    await planification.perdreSuperviseur();
    portBackend = undefined;
    const budgetDurable = await planification.verifierBudgetDurable();
    assert.deepEqual(lirePreuves(), preuves);
    assert.equal((await readdir(dossier)).filter((nom) => nom.startsWith('web-codex-cpu-')).length, 2);
    await verifierEtat(503, 'inconnu', false);
    bilan = { version, superviseur: planification.bilan(), budgetDurable,
      compteReauthentifie: true, journalAtteste: true, empreinteFinaleConservee: true, dureeMs: mesurer(debut) };
    break campagne;
  }

  await arreterBackend(epuiserBudget);
  const budgetDurable = epuiserBudget || controleurCandidat ? await planification.verifierBudgetDurable() : undefined;
  const artefacts = (await readdir(dossier)).filter((nom) => nom.startsWith('web-codex-cpu-'));
  assert.equal(artefacts.length, historiqueDemo ? 3 : 2);
  const mesures = await Promise.all(artefacts.map(async (nom) =>
    JSON.parse(await readFile(join(dossier, nom, 'bilan.json'), 'utf8'))));
  assert.deepEqual(mesures.map(({ requetes }) => requetes).sort(), historiqueDemo ? [0, 0, 1] : [0, 1]);
  for (const { confirmations, remisesJsonRpc, proxy, panne } of mesures) {
    assert.equal(confirmations + remisesJsonRpc + proxy, 0);
    assert.equal(panne, undefined);
  }
  bilan = { version, ...(historiqueDemo && { revisionHistorique, disponibiliteBackendHistorique: 404, retourHistorique }),
    ...(planification && (repriseSupervisee ? { superviseur: planification.bilan() } : { planificateur: planification.bilan() })),
    ...(budgetDurable && { budgetDurable }),
    disponibilite: migrationFermee ? [503, 503, 503] : repriseFermee ? [200, 503, 503, 503, 200]
      : [historiqueDemo ? 503 : 200, 503, 200],
    ...(repriseFermee && { maintenance: { lecturesAuthentifiees: migrationFermee ? 3 : 2,
      refusAvantAdmission: migrationFermee ? 3 : 2, requetesAjoutees: 0 } }),
    disponibiliteBackend: migrationFermee ? 'indisponible' : 'pret', compteReauthentifie: true,
    memeSession: true, journalAtteste: true, empreinteFinaleConservee: true, entreesJournal: historique.length,
    requetesSimulateur: 1, etatArrete,
    refus: { anonyme: 401, horsProjet: 403, ancienJeton: 401, ancienCookie: 401, ancienneEpoque: 409, doublon: 409 },
    demarrageMs, arretMs, repriseMs, compteEtJournalMs, dureeMs: mesurer(debut) };
} catch (erreur) {
  erreurCampagne = erreur;
  throw erreur;
} finally {
  try {
    if (planification) await planification.nettoyer();
    else await arreterBackend();
  }
  finally {
    if (passerelle.listening) {
      const fin = once(passerelle, 'close');
      passerelle.close();
      passerelle.closeAllConnections();
      await fin;
    }
    assert.match(relative(parent, await realpath(dossier)), /^oxx-compatibilite-[a-zA-Z0-9]+$/u);
    assert.ok(dossier.startsWith(parent + sep));
    try { await rm(dossier, { recursive: true, force: true, maxRetries: 3 }); }
    catch (erreur) {
      if (erreurCampagne) throw new AggregateError([erreurCampagne, erreur], 'Échec du banc et du nettoyage temporaire.');
      throw erreur;
    }
    for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, interrompre);
  }
}
interruption.signal.throwIfAborted();
console.log(JSON.stringify({ ...bilan, nettoyage: true }));
