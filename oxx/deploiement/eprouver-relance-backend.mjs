import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as attendre } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { examinerEtatReprise, qualifierRepriseAutomatique } from './verifier-etat-reprise.mjs';

const codePanne = 42;
const codeCrash = 43;
const codeCampagneDejaPrise = 44;
const commande = (dossier, action) => join(dossier, `ordre-${action}`);
const arretCampagne = (dossier) => join(dossier, 'ordre-arret-campagne');
const scriptPlanificateur = fileURLToPath(new URL('eprouver-relance-backend.ps1', import.meta.url));

async function appelerPlanificateur(dossier, identifiant, operation, options = []) {
  const { stdout } = await promisify(execFile)('pwsh', ['-NoProfile', '-NonInteractive', '-File', scriptPlanificateur,
    '-Operation', operation, '-Dossier', dossier, '-Identifiant', identifiant, ...options],
  { windowsHide: true, timeout: 15_000 });
  if (stdout.trim()) return JSON.parse(stdout);
}

async function lireSiPresent(chemin) {
  try { return await readFile(chemin, 'utf8'); }
  catch (erreur) { if (erreur.code !== 'ENOENT') throw erreur; }
}

async function attendrePreuve(lire, delai, message, signal) {
  const limite = performance.now() + delai;
  do {
    signal?.throwIfAborted();
    const preuve = await lire();
    if (preuve !== undefined) return preuve;
    await attendre(100, undefined, { signal });
  } while (performance.now() < limite);
  assert.fail(message);
}

async function publier(chemin, valeur) {
  await writeFile(chemin + '.tmp', JSON.stringify(valeur), { flag: 'wx' });
  await rename(chemin + '.tmp', chemin);
}

async function executerBackend({ dossier, demo, binaire, env, superviser, identifiant, retenirAppServer }) {
  const action = randomUUID();
  const preuve = (nom, valeur) => publier(join(dossier, `${nom}-${action}.json`), valeur);
  const detachement = retenirAppServer ? `
    import processus from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const spawn = processus.spawn;
    processus.spawn = (fichier, args, options) => {
      if (fichier !== ${JSON.stringify(binaire)} || args?.[0] !== 'app-server') return spawn(fichier, args, options);
      const debut = Date.now();
      const enfant = spawn(fichier, args, { ...options, detached: true });
      if (enfant.pid) writeFileSync(${JSON.stringify(join(dossier, 'app-server-lance.json'))},
        JSON.stringify({ pid: enfant.pid, backend: process.pid, debut, fin: Date.now() }), { flag: 'wx' });
      return enfant;
    };
    syncBuiltinESMExports();` : '';
  const injection = `import { readFileSync, writeFileSync } from 'node:fs'; ${detachement}
    process.once('beforeExit', () => {
      try {
        if (readFileSync(${JSON.stringify(commande(dossier, action))}, 'utf8') === 'panne') process.exitCode = ${codePanne};
      } catch (erreur) { if (erreur.code !== 'ENOENT') throw erreur; }
    });`;
  const backend = spawn(process.execPath,
    ['--import', 'data:text/javascript,' + encodeURIComponent(injection), demo, binaire, dossier, '--labo-authentifie'],
    { windowsHide: true, cwd: dossier, env });
  const fin = once(backend, 'close');
  let diagnostic = '';
  backend.stderr.on('data', (data) => { diagnostic += data.toString('utf8'); });
  backend.stdin.on('error', () => {});
  const lignes = createInterface({ input: backend.stdout });
  const attenteOrdre = new AbortController();
  try {
    const [url] = await Promise.race([
      once(lignes, 'line', { signal: AbortSignal.timeout(10_000) }),
      fin.then(() => assert.fail('Le backend planifié a quitté avant écoute. ' + diagnostic)),
    ]);
    assert.match(url, /^http:\/\/127\.0\.0\.1:[0-9]+$/u);
    const options = ['-Backend', String(backend.pid), '-Controleur', String(process.pid), '-Port', new URL(url).port];
    let appServer;
    if (superviser) {
      const observation = await appelerPlanificateur(dossier, identifiant, 'Observer', options);
      assert.equal(observation.ecouteVerifiee, true);
      assert.equal(observation.descendants.length, 1, 'Le superviseur doit identifier le descendant avant la panne.');
      [appServer] = observation.descendants;
    }
    await preuve('ecoute', { action, url, pid: backend.pid, controleur: process.pid, ecouteMs: Date.now() });
    async function lireOrdre() {
      return await lireSiPresent(commande(dossier, action)) ?? await lireSiPresent(arretCampagne(dossier));
    }
    const ordre = await Promise.race([
      attendrePreuve(lireOrdre, 130_000, 'Aucun ordre terminal du banc.', attenteOrdre.signal),
      fin.then(() => assert.fail('Le backend planifié a quitté sans ordre. ' + diagnostic)),
    ]);
    assert.ok(ordre === 'panne' || ordre === 'arreter' || (superviser && ordre === 'crash'), 'Ordre de laboratoire inconnu.');
    if (ordre === 'crash') {
      await appelerPlanificateur(dossier, identifiant, 'ImmobiliserAppServer', [...options, '-AppServer', String(appServer)]);
      assert.equal(backend.kill('SIGKILL'), true);
    } else backend.stdin.end('q\n');
    const [code, signal] = await fin;
    const sortieMs = Date.now();
    let etatArrete;
    let reprise;
    let arbre;
    if (superviser && (code === codePanne || ordre === 'crash')) {
      const observation = await appelerPlanificateur(dossier, identifiant, 'Observer', [...options, '-AppServer', String(appServer)]);
      arbre = { appServer, appServerVivant: observation.appServerFilsVivant,
        backendPresent: observation.backendPresent, portLibre: observation.portLibre };
      const sortieAppServer = observation.appServerAbsent === true && !observation.descendants.length &&
        !observation.backendPresent && observation.portLibre;
      etatArrete = examinerEtatReprise(dossier);
      reprise = qualifierRepriseAutomatique(etatArrete, sortieAppServer);
    }
    if (ordre === 'crash') {
      assert.equal(code, null);
      assert.equal(signal, 'SIGKILL');
      await preuve('sortie', { code, signal, sortieMs, etatArrete, reprise, arbre });
      return { code: codeCrash, ordre, reprise };
    }
    await preuve('sortie', { code, signal, sortieMs, etatArrete, reprise });
    assert.equal(signal, null);
    assert.ok(code === 0 || code === codePanne, diagnostic);
    return { code, ordre, reprise };
  } finally {
    attenteOrdre.abort();
    lignes.close();
    backend.stdin.end();
    if (backend.exitCode === null && backend.signalCode === null) backend.kill();
    await fin;
  }
}

async function executerAction(configuration) {
  const labo = JSON.parse(await readFile(configuration, 'utf8'));
  if (!labo.superviser) {
    process.exitCode = (await executerBackend(labo)).code;
    return;
  }
  const budget = new DatabaseSync(join(labo.dossier, 'budget-superviseur.sqlite'));
  try {
    budget.exec(`PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS campagne (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), identifiant TEXT NOT NULL,
        relances INTEGER NOT NULL CHECK (relances IN (0, 1))
      ) STRICT;`);
    const prise = budget.prepare('INSERT OR IGNORE INTO campagne VALUES (1, ?, 0)').run(labo.identifiant);
    if (prise.changes === 0) {
      process.exitCode = codeCampagneDejaPrise;
      return;
    }
    let resultat = await executerBackend(labo);
    const abandon = await lireSiPresent(arretCampagne(labo.dossier)) === 'arreter';
    const relances = Number(!abandon && resultat.code === codePanne &&
      resultat.ordre !== 'arreter' && resultat.reprise?.autorisee === true);
    if (relances) {
      const consommee = budget.prepare('UPDATE campagne SET relances = 1 WHERE identifiant = ? AND relances = 0')
        .run(labo.identifiant);
      assert.equal(consommee.changes, 1, 'Réservation durable de la relance indisponible.');
      resultat = await executerBackend(labo);
    }
    let motif = resultat.reprise?.motif ?? 'budget_epuise';
    if (resultat.ordre === 'crash') motif = 'sortie_brutale';
    if (abandon || resultat.ordre === 'arreter') motif = 'arret_volontaire';
    await publier(join(labo.dossier, 'superviseur.json'), {
      controleur: process.pid, relances, codeFinal: resultat.code, motif,
    });
    process.exitCode = resultat.code;
  } finally { budget.close(); }
}

export async function ouvrirRelanceBackend({ dossier, demo, binaire, env, signal, superviser = false, retenirAppServer = false }) {
  assert.equal(process.platform, 'win32');
  const identifiant = randomUUID();
  const connus = new Set();
  let actif;
  let premier;
  let relance;
  let premiereSortie;
  let bilanSuperviseur;

  const planificateur = (operation, options) => appelerPlanificateur(dossier, identifiant, operation, options);

  async function lireEcoute() {
    const entrees = (await readdir(dossier)).filter((nom) =>
      /^ecoute-[a-f0-9-]+\.json$/u.test(nom) && !connus.has(nom));
    if (!entrees.length) return undefined;
    assert.equal(entrees.length, 1);
    const [nom] = entrees;
    const contenu = await lireSiPresent(join(dossier, nom));
    if (!contenu) return undefined;
    connus.add(nom);
    actif = JSON.parse(contenu);
    return actif;
  }

  async function verifierEcoute(ecoute) {
    const etat = await planificateur('Observer', ['-Backend', String(ecoute.pid),
      '-Controleur', String(ecoute.controleur), '-Port', new URL(ecoute.url).port]);
    assert.equal(etat.etat, 'Running');
    assert.equal(etat.ecouteVerifiee, true, 'Le port loopback doit appartenir au backend planifié.');
    assert.equal(etat.descendants.length, 1, 'Le descendant app-server est absent ou ambigu.');
    assert.ok(Number.isFinite(Date.parse(etat.creationBackend)), 'La création du backend doit être datée par CIM.');
    return { ...ecoute, appServer: etat.descendants[0], creation: etat.creationBackend };
  }

  async function attendreArretSuperviseur(attendu, options, ecoutesAttendues) {
    const recu = await attendrePreuve(() => lireSiPresent(join(dossier, 'superviseur.json')),
      5000, 'Le superviseur n’a pas attesté sa sortie.');
    bilanSuperviseur = JSON.parse(recu);
    assert.deepEqual(bilanSuperviseur, attendu);
    await attendrePreuve(async () => {
      const fin = await planificateur('Observer', options);
      if (fin.etat === 'Ready' && !fin.controleurPresent && fin.dernierCode === attendu.codeFinal) return true;
    }, 5000, 'Le superviseur ou la tâche de laboratoire ne s’est pas arrêté.');
    const ecoutes = (await readdir(dossier)).filter((nom) => /^ecoute-[a-f0-9-]+\.json$/u.test(nom));
    assert.equal(ecoutes.length, ecoutesAttendues, 'Un backend supplémentaire a démarré.');
  }

  async function arreter(panne = false, motifRefus) {
    if (!actif) return;
    const { action, pid, controleur, url } = actif;
    await writeFile(commande(dossier, action), panne ? 'panne' : 'arreter', { flag: 'wx' });
    const sortie = await attendrePreuve(() => lireSiPresent(join(dossier, `sortie-${action}.json`)),
      20_000, 'Aucune sortie du backend planifié.');
    const preuve = JSON.parse(sortie);
    assert.equal(preuve.code, panne ? codePanne : 0);
    assert.equal(preuve.signal, null);
    actif = undefined;
    const options = ['-Backend', String(pid), '-Controleur', String(controleur), '-Port', new URL(url).port];
    const etat = await planificateur('Observer', options);
    assert.deepEqual(etat.descendants, [], 'L’ancien backend possède encore un descendant app-server.');
    assert.equal(etat.backendPresent, false);
    assert.equal(etat.portLibre, true);
    if (!superviser && panne) {
      assert.equal(etat.dernierCode, codePanne, 'Le Planificateur doit constater la sortie en échec.');
    }
    if (superviser && panne && !relance) {
      premiereSortie = preuve;
      assert.deepEqual(preuve.reprise, motifRefus ? { autorisee: false, motif: motifRefus } : { autorisee: true });
    }
    if (superviser && (!panne || relance || motifRefus)) {
      await attendreArretSuperviseur({ controleur, relances: Number(Boolean(relance)),
        codeFinal: panne ? codePanne : 0, motif: motifRefus ?? (panne ? 'budget_epuise' : 'arret_volontaire') },
      options, relance ? 2 : 1);
    }
    return preuve.etatArrete;
  }

  await writeFile(join(dossier, 'planificateur.json'),
    JSON.stringify({ dossier, demo, binaire, env, superviser, identifiant, retenirAppServer }), { flag: 'wx' });
  return {
    async demarrer() {
      if (!premier) {
        await planificateur('Demarrer', ['-Node', process.execPath, ...(superviser ? ['-Superviser'] : [])]);
        const ecoute = await attendrePreuve(lireEcoute, 20_000, 'Le Planificateur n’a pas lancé le backend.', signal);
        premier = await verifierEcoute(ecoute);
        return premier.url;
      }
      const attenteMs = superviser ? 20_000 : 78_000;
      const limite = performance.now() + attenteMs;
      let ecoute;
      while (performance.now() < limite && !ecoute) {
        signal?.throwIfAborted();
        ecoute = await lireEcoute();
        if (!ecoute) await attendre(100, undefined, { signal });
      }
      if (!ecoute) {
        const etat = await planificateur('Observer', ['-Backend', String(premier.pid),
          '-Controleur', String(premier.controleur), '-Port', new URL(premier.url).port,
          '-AppServer', String(premier.appServer)]);
        assert.fail(`Aucune relance dans les ${attenteMs / 1000} s après un seul Start-ScheduledTask et une sortie 42 attestée. ` +
          JSON.stringify({ etat, backend: premier }));
      }
      relance = await verifierEcoute(ecoute);
      assert.notEqual(relance.action, premier.action);
      assert.notEqual(relance.pid, premier.pid);
      assert.equal(relance.controleur === premier.controleur, superviser);
      assert.notEqual(relance.appServer, premier.appServer);
      assert.ok(Date.parse(relance.creation) > Date.parse(premier.creation));
      return relance.url;
    },
    arreter,
    async crasher() {
      assert.ok(superviser && actif && premier && !relance);
      const { action, pid, controleur, url, appServer } = premier;
      await writeFile(commande(dossier, action), 'crash', { flag: 'wx' });
      const sortie = await attendrePreuve(() => lireSiPresent(join(dossier, `sortie-${action}.json`)),
        25_000, 'Aucune preuve du crash du backend de laboratoire.');
      actif = undefined;
      premiereSortie = JSON.parse(sortie);
      assert.equal(premiereSortie.code, null);
      assert.equal(premiereSortie.signal, 'SIGKILL');
      assert.equal(premiereSortie.reprise.autorisee, false);
      assert.deepEqual(premiereSortie.arbre, { appServer, appServerVivant: true, backendPresent: false, portLibre: true });
      const options = ['-Backend', String(pid), '-Controleur', String(controleur), '-Port', new URL(url).port,
        '-AppServer', String(appServer)];
      await attendreArretSuperviseur({ controleur, relances: 0, codeFinal: codeCrash, motif: 'sortie_brutale' }, options, 1);
      const arbreFinal = await planificateur('Observer', options);
      assert.equal(arbreFinal.appServerFilsVivant, true);
      return premiereSortie;
    },
    async verifierBudgetDurable() {
      assert.equal(bilanSuperviseur?.motif, 'budget_epuise');
      const fichierBudget = join(dossier, 'budget-superviseur.sqlite');
      const avant = await readdir(dossier);
      await assert.rejects(promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url),
        join(dossier, 'planificateur.json')], { cwd: dossier, windowsHide: true, timeout: 5000 }),
      { code: codeCampagneDejaPrise });
      const budget = new DatabaseSync(fichierBudget, { readOnly: true });
      try {
        assert.deepEqual({ ...budget.prepare('SELECT identifiant, relances FROM campagne').get() }, { identifiant, relances: 1 });
      } finally { budget.close(); }
      assert.deepEqual((await readdir(dossier)).sort(), avant.sort());
      return { instancesRefusees: 1, codeRefus: codeCampagneDejaPrise, relancesConsommees: 1 };
    },
    bilan() {
      const processus = [premier, relance].filter(Boolean);
      return { demarragesManuels: 1, codePanne,
        ...(superviser ? { ...bilanSuperviseur, repriseQualifiee: premiereSortie.reprise.autorisee,
          ...(relance && { repriseEnMs: relance.ecouteMs - premiereSortie.sortieMs }) } :
          { sortiesInjectees: 1, relancesNatives: 1 }),
        backendPids: processus.map(({ pid }) => pid), appServerPids: processus.map(({ appServer }) => appServer),
        ports: processus.map(({ url }) => Number(new URL(url).port)) };
    },
    async nettoyer() {
      try {
        if (superviser) await writeFile(arretCampagne(dossier), 'arreter', { flag: 'wx' });
        await arreter();
      } finally {
        await planificateur('Nettoyer', superviser ? ['-Superviser'] : []);
      }
    },
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await executerAction(process.argv[2]);
}
