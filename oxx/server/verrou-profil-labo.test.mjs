import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as attendre } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { acquerirVerrouProfilLabo } from './verrou-profil-labo.mjs';

const fichierTest = fileURLToPath(import.meta.url);
const adresseTemoin = '127.0.0.1';

if (process.argv[2] === '--temoin') {
  const socket = createConnection(Number(process.argv[3]), adresseTemoin);
  const lignes = createInterface({ input: socket });
  lignes.on('line', (message) => {
    if (message === 'ping') socket.write('present\n');
    if (message === 'fin') socket.end();
  });
  socket.setTimeout(10_000, () => socket.destroy());
} else if (process.argv[2] === '--proprietaire-avec-temoin') {
  const verrou = acquerirVerrouProfilLabo(process.argv[3]);
  assert.ok(verrou);
  const temoin = spawn(process.execPath, [fichierTest, '--temoin', process.argv[4]], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  temoin.unref();
  process.once('message', () => verrou.fermer());
  process.send(temoin.pid);
} else if (process.argv[2] === '--candidat') {
  process.once('message', () => {
    const debut = performance.now();
    const verrou = acquerirVerrouProfilLabo(process.argv[3]);
    if (verrou) {
      process.once('message', () => {
        verrou.fermer();
        process.once('message', () => process.disconnect());
        process.send('ferme');
      });
    }
    process.send({ acquis: verrou !== null, dureeMs: performance.now() - debut }, () => {
      if (!verrou) process.disconnect();
    });
  });
  process.send('pret');
} else {
  test('un seul propriétaire par profil, libéré après arrêt forcé puis fermeture ordinaire', {
    timeout: 10_000,
  }, async (t) => {
    assert.throws(() => acquerirVerrouProfilLabo(':memory:'), /local absolu/u);
    const dossier = await mkdtemp(join(tmpdir(), 'oxx-verrou-profil-labo-'));
    const cheminBase = join(dossier, 'profil.sqlite');
    const candidats = [];

    t.after(async () => {
      for (const { enfant } of candidats) {
        if (enfant.exitCode === null && enfant.signalCode === null) enfant.kill('SIGKILL');
      }
      await Promise.allSettled(candidats.map(({ sortie }) => sortie));
      await rm(dossier, { recursive: true, force: true, maxRetries: 3 });
    });

    function lancerCandidat() {
      const enfant = fork(fichierTest, ['--candidat', cheminBase]);
      const candidat = { enfant, pret: once(enfant, 'message'), sortie: once(enfant, 'exit') };
      candidats.push(candidat);
      return candidat;
    }

    async function proposer(phase, nombre, acquisitionsAttendues) {
      const concurrents = Array.from({ length: nombre }, lancerCandidat);
      await Promise.all(concurrents.map(async ({ pret }) => {
        const [message] = await pret;
        assert.equal(message, 'pret');
      }));
      const debut = performance.now();
      const resultats = await Promise.all(concurrents.map(async ({ enfant }) => {
        const annonce = once(enfant, 'message');
        enfant.send('acquerir');
        const [resultat] = await annonce;
        return resultat;
      }));
      const acquisitions = concurrents.filter((_, index) => resultats[index].acquis);
      const mesures = resultats.map(({ acquis, dureeMs }) => `${acquis ? 'acquis' : 'occupé'} ${dureeMs.toFixed(2)} ms`);
      t.diagnostic(`${phase} en ${(performance.now() - debut).toFixed(1)} ms (${mesures.join(', ')})`);
      assert.equal(acquisitions.length, acquisitionsAttendues);
      await Promise.all(concurrents.filter((_, index) => !resultats[index].acquis).map(async ({ sortie }) => {
        assert.deepEqual(await sortie, [0, null]);
      }));
      return acquisitions[0];
    }

    const proprietaire = await proposer('Course initiale', 2, 1);
    await proposer('Tentative pendant la détention', 1, 0);

    const arret = performance.now();
    assert.equal(proprietaire.enfant.kill('SIGKILL'), true);
    assert.deepEqual(await proprietaire.sortie, [null, 'SIGKILL']);
    t.diagnostic(`Arrêt forcé en ${(performance.now() - arret).toFixed(1)} ms`);

    const successeur = await proposer('Course après arrêt forcé', 2, 1);
    const fermeture = performance.now();
    const annonceFermeture = once(successeur.enfant, 'message');
    successeur.enfant.send('fermer');
    const [message] = await annonceFermeture;
    assert.equal(message, 'ferme');
    // Le candidat reste vivant jusqu’au message suivant.
    const verrou = acquerirVerrouProfilLabo(cheminBase);
    assert.ok(verrou);
    verrou.fermer();
    verrou.fermer();
    t.diagnostic(`Fermeture puis reprise en ${(performance.now() - fermeture).toFixed(1)} ms`);
    successeur.enfant.send('sortir');
    assert.deepEqual(await successeur.sortie, [0, null]);
  });

  test('sur Windows, la reprise du profil laisse un enfant détaché en vie', {
    skip: process.platform !== 'win32',
    timeout: 10_000,
  }, async (t) => {
    const dossier = await mkdtemp(join(tmpdir(), 'oxx-verrou-profil-temoin-'));
    const cheminBase = join(dossier, 'profil.sqlite');
    const serveur = createServer();
    let proprietaire;
    let sortie;
    let socket;
    t.after(async () => {
      socket?.destroy();
      if (proprietaire?.exitCode === null && proprietaire.signalCode === null) proprietaire.kill('SIGKILL');
      await sortie;
      if (serveur.listening) await new Promise((resoudre) => serveur.close(resoudre));
      await rm(dossier, { recursive: true, force: true, maxRetries: 3 });
    });

    const connexion = once(serveur, 'connection').then(([client]) => { socket = client; });
    serveur.listen(0, adresseTemoin);
    await once(serveur, 'listening');
    proprietaire = fork(fichierTest, ['--proprietaire-avec-temoin', cheminBase, String(serveur.address().port)]);
    sortie = once(proprietaire, 'exit');
    const [pidTemoin] = await once(proprietaire, 'message');
    assert.ok(Number.isInteger(pidTemoin) && pidTemoin > 0);
    await connexion;
    const lignes = createInterface({ input: socket });

    assert.equal(acquerirVerrouProfilLabo(cheminBase), null);
    const debut = performance.now();
    assert.equal(proprietaire.kill('SIGKILL'), true);
    assert.deepEqual(await sortie, [null, 'SIGKILL']);
    const verrou = acquerirVerrouProfilLabo(cheminBase);
    assert.ok(verrou);
    try {
      const reponse = once(lignes, 'line');
      socket.write('ping\n');
      assert.deepEqual(await reponse, ['present']);
      t.diagnostic(`Réponse de l’enfant survivant après reprise en ${(performance.now() - debut).toFixed(1)} ms`);
    } finally {
      verrou.fermer();
    }

    const fermeture = once(socket, 'close');
    socket.write('fin\n');
    await fermeture;
    for (let tentative = 0; tentative < 40; tentative++) {
      try {
        process.kill(pidTemoin, 0);
      } catch (erreur) {
        assert.equal(erreur.code, 'ESRCH');
        return;
      }
      await attendre(10);
    }
    assert.fail('Le processus témoin exécute encore du code après la fermeture du canal');
  });
}
