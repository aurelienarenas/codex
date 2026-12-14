import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, cp, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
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
const etatService = (dossier) => join(dossier, 'backend-processus.json');
const serviceLabo = (dossier) => ['-NoProfile', '-NonInteractive', '-File',
  join(dossier, 'copie', 'oxx', 'deploiement', 'service-windows.ps1'),
  '-Labo', '-Composant', 'Backend', '-Configuration', join(dossier, 'service-labo.json')];
const arreterServiceLabo = (dossier) => promisify(execFile)('pwsh', [...serviceLabo(dossier), '-Arreter'],
  { windowsHide: true, cwd: dossier, timeout: 8000 });

async function preparerServiceLabo(dossier, binaire, env) {
  const oxx = join(dossier, 'copie', 'oxx');
  await mkdir(join(oxx, 'deploiement'), { recursive: true });
  await cp(fileURLToPath(new URL('../server', import.meta.url)), join(oxx, 'server'), { recursive: true });
  await copyFile(fileURLToPath(new URL('service-windows.ps1', import.meta.url)),
    join(oxx, 'deploiement', 'service-windows.ps1'));
  for (const nom of ['budget-supervision-backend.mjs', 'verifier-etat-reprise.mjs']) {
    await copyFile(fileURLToPath(new URL(nom, import.meta.url)), join(oxx, 'deploiement', nom));
  }
  await writeFile(join(dossier, 'service-labo.json'), JSON.stringify({ codex: binaire, identifiant: env.OXX_IDENTIFIANT,
    secret: env.OXX_SECRET, cleIntentions: env.OXX_CLE_INTENTIONS_LABO }), { flag: 'wx' });
}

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

async function executerBackend({ dossier, demo, binaire, env, superviser, identifiant, retenirAppServer, controleurService }) {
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
  const backend = controleurService ? spawn('pwsh', [...serviceLabo(dossier), '-ActionLabo', action],
    { windowsHide: true, cwd: dossier }) : spawn(process.execPath,
    ['--import', 'data:text/javascript,' + encodeURIComponent(injection), demo, binaire, dossier, '--labo-authentifie'],
    { windowsHide: true, cwd: dossier, env });
  const fin = once(backend, 'close');
  let diagnostic = '';
  backend.stderr.on('data', (data) => { diagnostic += data.toString('utf8'); });
  backend.stdin.on('error', () => {});
  const lignes = createInterface({ input: backend.stdout });
  const attenteOrdre = new AbortController();
  const demanderArretService = () => arreterServiceLabo(dossier);
  try {
    const [url] = await Promise.race([
      once(lignes, 'line', { signal: AbortSignal.timeout(10_000) }),
      fin.then(async () => {
        const trace = controleurService ? await lireSiPresent(join(dossier, 'backend.err')) : '';
        assert.fail('Le backend planifié a quitté avant écoute. ' + diagnostic + (trace ?? ''));
      }),
    ]);
    assert.match(url, /^http:\/\/127\.0\.0\.1:[0-9]+$/u);
    const port = new URL(url).port;
    const service = controleurService ? JSON.parse(await readFile(etatService(dossier), 'utf8')) : undefined;
    if (service) {
      assert.equal(service.composant, 'Backend');
      assert.equal(service.port, Number(port));
      assert.match(service.nonce, /^[a-f0-9-]{36}$/u);
    }
    const pid = service?.pid ?? backend.pid;
    const parentBackend = service ? backend.pid : process.pid;
    const options = ['-Backend', String(pid), '-Controleur', String(parentBackend), '-Port', port];
    let appServer;
    if (superviser) {
      const observation = await appelerPlanificateur(dossier, identifiant, 'Observer', options);
      assert.equal(observation.ecouteVerifiee, true);
      assert.equal(observation.descendants.length, 1, 'Le superviseur doit identifier le descendant avant la panne.');
      [appServer] = observation.descendants;
    }
    await preuve('ecoute', { action, url, pid, controleur: process.pid, ecouteMs: Date.now(),
      ...(service && { controleurService: parentBackend, nonceService: service.nonce }) });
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
    } else if (service) {
      await demanderArretService();
      assert.deepEqual(JSON.parse(await readFile(join(dossier, 'backend-arreter.json'), 'utf8')),
        { nonce: service.nonce, pid });
    } else backend.stdin.end('q\n');
    const [code, signal] = await fin;
    if (service) assert.equal(await lireSiPresent(etatService(dossier)), undefined);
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
    if (backend.exitCode === null && backend.signalCode === null) {
      if (controleurService && await lireSiPresent(etatService(dossier))) await demanderArretService();
      else backend.kill();
    }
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

export async function ouvrirRelanceBackend({ dossier, demo, binaire, env, signal, superviser = false,
  retenirAppServer = false, controleurService = false }) {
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
    const echec = await lireSiPresent(join(dossier, 'echec-action.json'));
    if (echec) assert.fail(JSON.parse(echec).message);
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
      '-Controleur', String(ecoute.controleurService ?? ecoute.controleur), '-Port', new URL(ecoute.url).port]);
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
    const { action, pid, controleur, url, controleurService } = actif;
    await writeFile(commande(dossier, action), panne ? 'panne' : 'arreter', { flag: 'wx' });
    const sortie = await attendrePreuve(() => lireSiPresent(join(dossier, `sortie-${action}.json`)),
      20_000, 'Aucune sortie du backend planifié.');
    const preuve = JSON.parse(sortie);
    assert.equal(preuve.code, panne ? codePanne : 0);
    assert.equal(preuve.signal, null);
    actif = undefined;
    const options = ['-Backend', String(pid), '-Controleur', String(controleurService ?? controleur), '-Port', new URL(url).port];
    const etat = await planificateur('Observer', options);
    assert.deepEqual(etat.descendants, [], 'L’ancien backend possède encore un descendant app-server.');
    assert.equal(etat.backendPresent, false);
    assert.equal(etat.portLibre, true);
    if (controleurService) assert.equal(etat.controleurPresent, false);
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

  if (controleurService) await preparerServiceLabo(dossier, binaire, env);
  await writeFile(join(dossier, 'planificateur.json'),
    JSON.stringify({ dossier, demo, binaire, env, superviser, identifiant, retenirAppServer, controleurService }), { flag: 'wx' });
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
          '-Controleur', String(premier.controleurService ?? premier.controleur), '-Port', new URL(premier.url).port,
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
      if (controleurService) {
        assert.notEqual(relance.controleurService, premier.controleurService);
        assert.notEqual(relance.nonceService, premier.nonceService);
      }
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
    async perdreSuperviseur() {
      assert.ok(controleurService && actif && relance);
      const { pid, controleur, appServer, url } = relance;
      assert.equal(await lireSiPresent(join(dossier, 'superviseur.json')), undefined);
      await planificateur('InterrompreSuperviseur', ['-Controleur', String(controleur)]);
      actif = undefined;
      const options = ['-Backend', String(pid), '-Controleur', String(relance.controleurService),
        '-Port', new URL(url).port, '-AppServer', String(appServer)];
      const interruption = await planificateur('Observer', options);
      if (interruption.controleurPresent && interruption.backendPresent) await arreterServiceLabo(dossier);
      const fin = await attendrePreuve(async () => {
        const etat = await planificateur('Observer', options);
        if (etat.etat === 'Ready' && !etat.controleurPresent && !etat.backendPresent &&
            etat.portLibre && etat.appServerAbsent) return etat;
      }, 10_000, 'Les processus de copie n’ont pas tous quitté après perte du superviseur.');
      assert.notEqual(fin.dernierCode, 0);
      assert.equal(await lireSiPresent(join(dossier, `sortie-${relance.action}.json`)), undefined);
      assert.equal(await lireSiPresent(join(dossier, 'superviseur.json')), undefined);
      bilanSuperviseur = { controleur, relances: 1, codeFinal: fin.dernierCode,
        motif: 'perte_superviseur', portLibere: true, appServerAbsent: true };
    },
    async verifierBudgetDurable() {
      assert.ok(['budget_epuise', 'perte_superviseur'].includes(bilanSuperviseur?.motif));
      const fichierBudget = join(dossier, 'budget-superviseur.sqlite');
      const avant = await readdir(dossier);
      assert.equal(avant.filter((nom) => /^ecoute-[a-f0-9-]+\.json$/u.test(nom)).length, 2);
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
        ...(controleurService && { servicePids: processus.map((episode) => episode.controleurService),
          etatsEtArretsCorreles: bilanSuperviseur.motif === 'perte_superviseur' ? 1 : processus.length }),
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

export async function ouvrirControleurCandidat({ dossier, binaire, env, signal, campagneAutomatique = false }) {
  const campagne = randomUUID();
  const planifier = (operation, options) => appelerPlanificateur(dossier, campagne, operation, options);
  const episodes = [];
  let actif;
  let decision;
  let empreinteTache;
  let demarrages = 0;
  let direct;

  await preparerServiceLabo(dossier, binaire, env);

  async function lireEtat(chemin) {
    const contenu = await lireSiPresent(chemin);
    try { return JSON.parse(contenu); }
    catch (erreur) { if (contenu && !(erreur instanceof SyntaxError)) throw erreur; }
  }

  async function verifierSortie(episode, code) {
    const fin = await attendrePreuve(async () => {
      const observation = await observer(episode);
      if (observation.etat === 'Ready' && observation.dernierCode === code && observation.portLibre &&
          !observation.controleurPresent && !observation.backendPresent && observation.appServerAbsent) return true;
    }, 12_000, 'Le contrôleur candidat ou un descendant est encore actif.');
    assert.ok(fin);
    assert.equal(await lireSiPresent(etatService(dossier)), undefined);
  }

  function observer({ pid, controleur, port, appServer }) {
    return planifier('Observer', ['-Backend', String(pid), '-Controleur', String(controleur),
      '-Port', String(port), '-AppServer', String(appServer)]);
  }

  async function redemarrerTache() {
    assert.ok(campagneAutomatique);
    const execution = await planifier('RedemarrerCandidat');
    assert.equal(execution.empreinte, empreinteTache);
    demarrages++;
    return execution;
  }

  function lireCampagnes() {
    const budget = new DatabaseSync(join(dossier, 'backend-supervision.sqlite'), { readOnly: true });
    try { return budget.prepare('SELECT id, relances, terminee FROM campagnes ORDER BY rowid').all().map((ligne) => ({ ...ligne })); }
    finally { budget.close(); }
  }

  return {
    async demarrer(nouvelleCampagne = false) {
      if (!episodes.length) {
        const enregistrement = await planifier('Demarrer', ['-Node', process.execPath, '-Candidat',
          ...(campagneAutomatique ? ['-CampagneAutomatique'] : [])]);
        empreinteTache = enregistrement?.empreinte;
        if (campagneAutomatique) assert.match(empreinteTache, /^[A-F0-9]{64}$/u);
        demarrages++;
      } else if (nouvelleCampagne) await redemarrerTache();
      const dernier = episodes.at(-1);
      actif = await attendrePreuve(async () => {
        const etat = await lireEtat(etatService(dossier));
        if (etat && etat.nonce !== dernier?.nonce) return etat;
      }, 20_000, 'Aucune nouvelle écoute du contrôleur candidat.', signal);
      if (campagneAutomatique) assert.match(actif.supervision, /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu);
      else assert.equal(actif.supervision, campagne);
      const observation = await observer(actif);
      assert.equal(observation.ecouteVerifiee, true);
      assert.deepEqual(observation.descendants, [actif.appServer]);
      if (dernier) {
        assert.equal(actif.controleur !== dernier.controleur, nouvelleCampagne);
        assert.equal(actif.supervision !== dernier.supervision, nouvelleCampagne);
        assert.notEqual(actif.pid, dernier.pid);
        assert.notEqual(actif.appServer, dernier.appServer);
      }
      episodes.push(actif);
      return `http://127.0.0.1:${actif.port}`;
    },
    async arreter(panne = false, motifRefus) {
      if (!actif) return;
      const episode = actif;
      if (panne) {
        await writeFile(commande(dossier, episode.nonce), 'panne', { flag: 'wx' });
        decision = await attendrePreuve(async () => {
          const observation = await lireEtat(join(dossier, 'backend-supervision.json'));
          if (observation?.nonce === episode.nonce) return observation;
        },
          20_000, 'Le contrôleur candidat n’a publié aucune décision de reprise.');
        actif = undefined;
        assert.equal(decision.sortieNativeAttestee, true);
        if (motifRefus) {
          assert.equal(decision.autorisee, false);
          assert.equal(decision.motif, motifRefus);
          await verifierSortie(episode, codePanne);
        } else assert.equal(decision.autorisee, true);
        return decision.etat;
      }
      await arreterServiceLabo(dossier);
      assert.deepEqual(await lireEtat(join(dossier, 'backend-arreter.json')),
        { nonce: episode.nonce, pid: episode.pid, supervision: episode.supervision });
      await verifierSortie(episode, motifRefus ? codeCrash : 0);
      const cloture = await lireEtat(join(dossier, 'backend-supervision.json'));
      assert.equal(cloture?.campagne, episode.supervision);
      assert.equal(cloture?.nonce, episode.nonce);
      assert.equal(cloture?.sortieNativeAttestee, true);
      assert.equal(cloture?.autorisee, !motifRefus);
      actif = undefined;
      if (motifRefus) {
        assert.equal(cloture.motif, motifRefus);
        decision = cloture;
        return cloture.etat;
      }
    },
    async verifierCycleTache(fermee = false) {
      const campagneAttendue = episodes.map(({ supervision }) => ({ id: supervision, relances: 0, terminee: fermee ? 0 : 1 }));
      assert.deepEqual(lireCampagnes(), campagneAttendue);
      if (fermee) {
        const registre = join(dossier, 'backend-supervision.sqlite');
        const traces = [registre, join(dossier, 'backend.out'), join(dossier, 'backend.err')];
        const fichiers = (await readdir(dossier)).sort();
        const avant = await Promise.all(traces.map((chemin) => readFile(chemin)));
        async function verifierAucunDepart() {
          assert.equal(await lireSiPresent(etatService(dossier)), undefined);
          assert.deepEqual((await readdir(dossier)).sort(), fichiers);
        }
        const tentative = await redemarrerTache();
        const dernier = episodes.at(-1);
        await attendrePreuve(async () => {
          const observation = await observer(dernier);
          if (Date.parse(observation.derniereExecution) > Date.parse(tentative.derniereExecution) &&
              observation.etat === 'Ready' && observation.dernierCode === codeCampagneDejaPrise) return true;
        }, 12_000, 'Le Planificateur n’a pas constaté le refus de la nouvelle campagne.');
        await verifierAucunDepart();
        const tenterDirect = () => promisify(execFile)('pwsh', [...serviceLabo(dossier), '-ActionLabo', randomUUID()],
          { windowsHide: true, cwd: dossier, timeout: 8000 });
        await assert.rejects(tenterDirect(), { code: codeCampagneDejaPrise });
        await verifierAucunDepart();
        assert.deepEqual(await Promise.all(traces.map((chemin) => readFile(chemin))), avant);
        assert.deepEqual(lireCampagnes(), campagneAttendue);

        const invalide = Buffer.from('registre de supervision invalide\n');
        try {
          await writeFile(registre, invalide);
          await assert.rejects(tenterDirect(), { code: 1 });
          await verifierAucunDepart();
          assert.deepEqual(await readFile(registre), invalide);
        } finally { await writeFile(registre, avant[0]); }
        assert.deepEqual(lireCampagnes(), campagneAttendue);
      }
      return { tacheUnique: true, demarragesManuels: demarrages, campagnes: campagneAttendue,
        backendPids: episodes.map(({ pid }) => pid), controleurs: episodes.map(({ controleur }) => controleur),
        appServerPids: episodes.map(({ appServer }) => appServer), ports: episodes.map(({ port }) => port),
        ...(fermee && { codeRefus: codeCampagneDejaPrise, codeRefusDirect: codeCampagneDejaPrise,
          codeRefusRegistreInvalide: 1, departsRefuses: 3 }) };
    },
    async demarrerDirect() {
      assert.ok(campagneAutomatique && !actif && !direct);
      const enfant = spawn('pwsh', [...serviceLabo(dossier), '-ActionLabo', randomUUID()], { windowsHide: true, cwd: dossier });
      const fin = once(enfant, 'close');
      const lignes = createInterface({ input: enfant.stdout });
      enfant.stderr.resume();
      direct = { enfant, fin, lignes };
      const [url] = await Promise.race([once(lignes, 'line', { signal: AbortSignal.timeout(10_000) }),
        fin.then(() => assert.fail('Le contrôle direct a quitté sans ouvrir son écoute.'))]);
      assert.match(url, /^http:\/\/127\.0\.0\.1:[0-9]+$/u);
      const etat = await lireEtat(etatService(dossier));
      assert.equal(etat.supervision, undefined);
      assert.equal(etat.port, Number(new URL(url).port));
      direct.episode = { ...etat, controleur: enfant.pid, appServer: 0 };
      const observation = await observer(direct.episode);
      assert.equal(observation.ecouteVerifiee, true);
      assert.equal(observation.descendants.length, 1);
      [direct.episode.appServer] = observation.descendants;
      return url;
    },
    async arreterDirect() {
      if (!direct) return;
      const lancement = direct;
      await arreterServiceLabo(dossier);
      assert.deepEqual(await lancement.fin, [0, null]);
      lancement.lignes.close();
      const observation = await observer(lancement.episode);
      assert.ok(observation.portLibre && observation.appServerAbsent && !observation.controleurPresent);
      assert.equal(await lireSiPresent(etatService(dossier)), undefined);
      direct = undefined;
    },
    async verifierBudgetDurable() {
      const fichierBudget = join(dossier, 'backend-supervision.sqlite');
      const avant = (await readdir(dossier)).sort();
      const relances = Number(decision.autorisee);
      const campagneTentative = decision.autorisee ? campagne : randomUUID();
      await assert.rejects(promisify(execFile)('pwsh', [...serviceLabo(dossier), '-Superviser', '-CampagneSupervision', campagneTentative],
        { windowsHide: true, cwd: dossier, timeout: 8000 }), { code: codeCampagneDejaPrise });
      const budget = new DatabaseSync(fichierBudget, { readOnly: true });
      try {
        assert.deepEqual({ ...budget.prepare('SELECT id, relances, terminee FROM campagnes').get() },
          { id: campagne, relances, terminee: relances });
      } finally { budget.close(); }
      assert.deepEqual((await readdir(dossier)).sort(), avant);
      return { instancesRefusees: 1, codeRefus: codeCampagneDejaPrise, relancesConsommees: relances };
    },
    bilan() {
      return { demarragesManuels: demarrages, controleur: episodes[0].controleur,
        relances: episodes.length - 1, decision, backendPids: episodes.map(({ pid }) => pid),
        appServerPids: episodes.map(({ appServer }) => appServer), ports: episodes.map(({ port }) => port) };
    },
    async nettoyer() {
      try { if (await lireSiPresent(etatService(dossier))) await arreterServiceLabo(dossier); }
      finally { await planifier('Nettoyer', ['-Superviser']); }
    },
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { await executerAction(process.argv[2]); }
  catch (erreur) {
    await publier(join(fileURLToPath(new URL('.', pathToFileURL(process.argv[2]))), 'echec-action.json'), { message: erreur.message });
    throw erreur;
  }
}
