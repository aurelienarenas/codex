import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as attendre } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const codePanne = 42;
const commande = (dossier, action) => join(dossier, `ordre-${action}`);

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

async function executerAction(configuration) {
  const { dossier, demo, binaire, env } = JSON.parse(await readFile(configuration, 'utf8'));
  const action = randomUUID();
  async function preuve(nom, valeur) {
    const chemin = join(dossier, `${nom}-${action}.json`);
    await writeFile(chemin + '.tmp', JSON.stringify(valeur), { flag: 'wx' });
    await rename(chemin + '.tmp', chemin);
  }
  const injection = `import { readFileSync } from 'node:fs';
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
    await preuve('ecoute', { action, url, pid: backend.pid, controleur: process.pid });
    await Promise.race([
      attendrePreuve(() => lireSiPresent(commande(dossier, action)), 130_000, 'Aucun ordre terminal du banc.', attenteOrdre.signal),
      fin.then(() => assert.fail('Le backend planifié a quitté sans ordre. ' + diagnostic)),
    ]);
    backend.stdin.end('q\n');
    const [code, signal] = await fin;
    await preuve('sortie', { code, signal });
    assert.equal(signal, null);
    assert.ok(code === 0 || code === codePanne, diagnostic);
    process.exitCode = code;
  } finally {
    attenteOrdre.abort();
    lignes.close();
    backend.stdin.end();
    if (backend.exitCode === null && backend.signalCode === null) backend.kill();
    await fin;
  }
}

export async function ouvrirRelanceBackend({ dossier, demo, binaire, env, signal }) {
  assert.equal(process.platform, 'win32');
  const identifiant = randomUUID();
  const script = fileURLToPath(new URL('eprouver-relance-backend.ps1', import.meta.url));
  const connus = new Set();
  let actif;
  let premier;
  let relance;

  async function planificateur(operation, options = []) {
    const { stdout } = await promisify(execFile)('pwsh', ['-NoProfile', '-NonInteractive', '-File', script,
      '-Operation', operation, '-Dossier', dossier, '-Identifiant', identifiant, ...options],
    { windowsHide: true, timeout: 15_000 });
    if (stdout.trim()) return JSON.parse(stdout);
  }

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
    return { ...ecoute, appServer: etat.descendants[0] };
  }

  async function arreter(panne = false) {
    if (!actif) return;
    const { action, pid } = actif;
    await writeFile(commande(dossier, action), panne ? 'panne' : 'arreter', { flag: 'wx' });
    const sortie = await attendrePreuve(() => lireSiPresent(join(dossier, `sortie-${action}.json`)),
      10_000, 'Aucune sortie du backend planifié.');
    assert.deepEqual(JSON.parse(sortie), { code: panne ? codePanne : 0, signal: null });
    actif = undefined;
    const etat = await planificateur('Observer', ['-Backend', String(pid)]);
    assert.deepEqual(etat.descendants, [], 'L’ancien backend possède encore un descendant app-server.');
    if (panne) assert.equal(etat.dernierCode, codePanne, 'Le Planificateur doit constater la sortie en échec.');
  }

  await writeFile(join(dossier, 'planificateur.json'), JSON.stringify({ dossier, demo, binaire, env }), { flag: 'wx' });
  return {
    async demarrer() {
      if (!premier) {
        await planificateur('Demarrer', ['-Node', process.execPath]);
        const ecoute = await attendrePreuve(lireEcoute, 12_000, 'Le Planificateur n’a pas lancé le backend.', signal);
        premier = await verifierEcoute(ecoute);
        return premier.url;
      }
      const limite = performance.now() + 78_000;
      let ecoute;
      while (performance.now() < limite && !ecoute) {
        signal?.throwIfAborted();
        ecoute = await lireEcoute();
        if (!ecoute) await attendre(100, undefined, { signal });
      }
      if (!ecoute) {
        const etat = await planificateur('Observer', ['-Backend', String(premier.pid)]);
        assert.fail('Aucune relance native dans les 78 s après un seul Start-ScheduledTask et une sortie 42 attestée. ' +
          JSON.stringify({ etat, backend: premier }));
      }
      relance = await verifierEcoute(ecoute);
      assert.notEqual(relance.pid, premier.pid);
      assert.notEqual(relance.controleur, premier.controleur);
      assert.notEqual(relance.appServer, premier.appServer);
      assert.notEqual(relance.url, premier.url);
      return relance.url;
    },
    arreter,
    bilan() {
      return { demarragesManuels: 1, sortiesInjectees: 1, relancesNatives: 1, codePanne,
        backendPids: [premier.pid, relance.pid], appServerPids: [premier.appServer, relance.appServer],
        ports: [premier.url, relance.url].map((url) => Number(new URL(url).port)) };
    },
    async nettoyer() {
      try { await arreter(); }
      finally { await planificateur('Nettoyer'); }
    },
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await executerAction(process.argv[2]);
}
