import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as attendre } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const [binaire, sortie] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
assert.equal(process.argv.length, 4);
assert.ok(isAbsolute(binaire ?? '') && isAbsolute(sortie ?? ''),
  'Indiquer Codex et un dossier d’artefacts existant par leurs chemins absolus.');
const depart = performance.now();
const depot = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
const parent = await realpath(sortie);
const versParent = relative(depot, parent);
assert.ok(isAbsolute(versParent) || versParent === '..' || versParent.startsWith('..' + sep),
  'Les artefacts doivent rester hors du dépôt.');
const passage = await mkdtemp(join(parent, 'panne-oxx-'));
const demo = fileURLToPath(new URL('demo-web-codex.mjs', import.meta.url));
const version = execFileSync(binaire, ['--version'],
  { cwd: passage, encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
assert.equal(version, 'codex-cli 0.174.0');

async function observer(lire, correspond) {
  const limite = performance.now() + 5000;
  for (;;) {
    const resultat = await lire();
    if (correspond(resultat)) return resultat;
    assert.ok(performance.now() < limite, 'Délai de lecture du nouvel état de la session.');
    await attendre(35);
  }
}

async function eprouver({ scenario, message, type, etatActif, etatFinal }) {
  const debut = performance.now();
  const dossier = await mkdtemp(join(passage, scenario + '-'));
  // Hors mode service, OXX_ACCESS_SERVICES est ignorée et retirée : un chemin absent ne bloque pas le démarrage.
  const servicesIgnores = join(dossier, 'services-access-absent.json');
  const processus = spawn(process.execPath, [demo, binaire, dossier, '--sonde-panne'],
    { windowsHide: true, env: { ...process.env, OXX_ACCESS_SERVICES: servicesIgnores } });
  const stdout = createInterface({ input: processus.stdout });
  const sortieEnfant = once(processus, 'close');
  let diagnostic = '';
  processus.stderr.on('data', (data) => { diagnostic += data.toString('utf8'); });
  processus.stdin.on('error', () => {});
  const obtenirUrl = once(stdout, 'line', { signal: AbortSignal.timeout(6000) });
  let etat;
  try {
    const [url] = await Promise.race([obtenirUrl, sortieEnfant.then(() => {
      throw new Error('Démonstrateur arrêté avant démarrage : ' + diagnostic);
    })]);
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/u);
    const reponseConfig = await fetch(url + '/configuration', { signal: AbortSignal.timeout(4000) });
    assert.equal(reponseConfig.status, 200);
    const { sessionJeton, sessions, tours } = await reponseConfig.json();
    assert.equal(tours, true);
    assert.equal(sessions.length, 2);
    async function lireDisponibilite() {
      const reponse = await fetch(url + '/disponibilite', { signal: AbortSignal.timeout(4000) });
      assert.equal(reponse.status, 200);
      return reponse.json();
    }
    const disponibilite = (tours) => ({ service: 'oxx', version: 1, lecture: true, tours });
    assert.deepEqual(await lireDisponibilite(), disponibilite('pret'));
    async function consulter(session, route, query = {}, corps) {
      const cible = new URL(route, url);
      cible.search = new URLSearchParams({ projet: session.projet, session: session.session, ...query });
      const headers = { Authorization: 'Bearer ' + sessionJeton };
      const options = { headers, signal: AbortSignal.timeout(4000) };
      if (corps) {
        headers['Content-Type'] = 'application/json';
        Object.assign(options, { method: 'POST', body: JSON.stringify(corps) });
      }
      const reponse = await fetch(cible, options);
      return { statut: reponse.status, corps: await reponse.json() };
    }

    const [session, autre] = sessions;
    const demarrage = (s, corps) => consulter(s, '/tour/demarrer', {}, corps);
    const initial = await consulter(session, '/journal');
    assert.equal(initial.statut, 200);
    const { epoque } = initial.corps;
    const demande = { epoque, texte: message, clientId: randomUUID() };
    const lance = await demarrage(session, demande);
    assert.equal(lance.statut, 200);
    assert.equal(lance.corps.verdict, 'demarre');
    const { tour } = lance.corps;
    const avant = await observer(async () => (await consulter(session, '/journal')).corps,
      (j) => j.elements.some((e) => e.type === type && e.etat === etatActif));
    const ligneAvant = avant.elements.find((e) => e.type === type);
    assert.equal(avant.tourActif?.id, tour);
    assert.equal(ligneAvant.tour, tour);
    assert.deepEqual(await lireDisponibilite(), disponibilite('occupe'));
    const momentPanne = performance.now();
    processus.stdin.write('panne\n');

    const apres = await observer(async () => {
      const lecture = await consulter(session, '/journal', { epoque, apres: String(avant.curseur) });
      assert.equal(lecture.statut, 200);
      return lecture.corps;
    }, (j) => j.moteurArrete === true);
    assert.deepEqual(await lireDisponibilite(), disponibilite('indisponible'));
    assert.equal(apres.verdict, 'reprise');
    assert.equal(apres.tourActif, null);
    const ligneApres = apres.elements.find((e) => e.cle === ligneAvant.cle);
    assert.equal(ligneApres.etat, etatFinal);
    assert.equal(ligneApres.statutTour, 'interrupted');
    assert.equal(ligneApres.position, ligneAvant.position);
    assert.ok(ligneApres.revision > ligneAvant.revision);
    assert.equal(ligneApres.finaleAttestee ?? false, false);
    const detectionMs = performance.now() - momentPanne;
    const autreJournal = await consulter(autre, '/journal');
    assert.equal(autreJournal.statut, 200);
    assert.equal(autreJournal.corps.moteurArrete, true);
    assert.deepEqual(autreJournal.corps.elements, []);
    let confirmationTardive;
    if (type === 'confirmation') {
      confirmationTardive = await consulter(session, '/confirmation', {}, {
        epoque, tour, id: ligneAvant.id, choix: { remise: 'Confirmer' },
      });
      assert.deepEqual(confirmationTardive, { statut: 409, corps: { verdict: 'contexte_invalide' } });
    }
    const verdictArrete = { statut: 503, corps: { verdict: 'moteur_arrete' } };
    assert.deepEqual(await demarrage(session, demande), verdictArrete);
    assert.deepEqual(await demarrage(autre, { epoque: autreJournal.corps.epoque, texte: message,
      clientId: randomUUID() }), verdictArrete);
    assert.deepEqual(await consulter(session, '/tour/interrompre', {}, { epoque, tour }), verdictArrete);
    await attendre(350);
    const stable = await consulter(session, '/journal', { epoque, apres: String(apres.curseur) });
    assert.deepEqual(stable, { statut: 200, corps: { verdict: 'reprise', epoque, curseur: apres.curseur,
      tourActif: null, elements: [], moteurArrete: true } });
    etat = { scenario, etat: ligneApres.etat, refusConfirmation: confirmationTardive?.statut ?? null,
      refusNouveauTour: verdictArrete.statut, disponibilite: ['pret', 'occupe', 'indisponible'],
      detectionMs, observationMs: 350 };
  } finally {
    processus.stdin.end('q\n');
    const tuer = setTimeout(() => processus.kill(), 5000);
    tuer.unref();
    try { await sortieEnfant; }
    finally { clearTimeout(tuer); }
  }
  assert.equal(processus.exitCode, 0, diagnostic);
  assert.match(diagnostic, /App-server arrêté\. Le journal reste consultable\./u);
  assert.equal(diagnostic.includes(servicesIgnores) || /services Cloudflare Access/iu.test(diagnostic), false);
  const [artefacts] = await readdir(dossier);
  const mesures = JSON.parse(await readFile(join(dossier, artefacts, 'bilan.json'), 'utf8'));
  assert.deepEqual(mesures, { requetes: 1, fluxInterrompus: type === 'agentMessage' ? 1 : 0,
    confirmations: 0, remisesJsonRpc: 0, proxy: 0, panne: { code: null, signal: 'SIGKILL' } });
  return { ...etat, mesures, secondes: (performance.now() - debut) / 1000 };
}

const recus = [];
for (const scenario of [
  { scenario: 'confirmation', message: 'Demande de confirmation synthétique.', type: 'confirmation',
    etatActif: 'attente', etatFinal: 'expiree' },
  { scenario: 'flux', message: 'Attends une interruption.', type: 'agentMessage',
    etatActif: 'en_cours', etatFinal: 'interrupted' },
]) {
  recus.push(await eprouver(scenario));
}
const resultat = { version, qualifies: recus.length, prevus: 2, scenarios: recus,
  secondes: (performance.now() - depart) / 1000 };
await writeFile(join(passage, 'bilan.json'), JSON.stringify(resultat, null, 2) + '\n');
console.log(JSON.stringify({ dossierLocal: passage, ...resultat }, null, 2));
