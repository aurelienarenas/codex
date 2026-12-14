import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ouvrirLiaisonFilsLabo } from './liaison-fils-labo.mjs';

const projet = 'projet-retire';
const voisin = 'projet-voisin';
const actif = (projet, revision, fil) => ({ projet, revision, etat: 'actif', fil });
const suspendu = (revision) => ({ projet, revision, etat: 'suspendu', fil: null });
const publication = (nouveauFil, revision = 2) => ({
  projet, revision, nouveauFil, reconstruction: { projet, revision, fil: nouveauFil, valide: true },
});

async function preparer(t) {
  const dossier = await mkdtemp(join(tmpdir(), 'oxx-liaison-labo-'));
  const fichier = join(dossier, 'fils.sqlite');
  const ancienFil = randomUUID();
  const filVoisin = randomUUID();
  const liaisons = ouvrirLiaisonFilsLabo(fichier);
  t.after(() => liaisons.fermer());
  t.after(() => rm(dossier, { recursive: true, force: true }));
  assert.deepEqual(liaisons.initialiser({ projet, fil: ancienFil }), actif(projet, 1, ancienFil));
  assert.deepEqual(liaisons.initialiser({ projet: voisin, fil: filVoisin }), actif(voisin, 1, filVoisin));
  return { fichier, liaisons, ancienFil, filVoisin };
}

async function enfant(t, fichier) {
  const processus = fork(fileURLToPath(import.meta.url), ['--acteur', fichier],
    { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
  const fin = once(processus, 'exit');
  t.after(async () => {
    if (processus.exitCode === null && processus.signalCode === null) processus.kill('SIGKILL');
    await fin;
  });
  const recevoir = async () => {
    const [reponse] = await once(processus, 'message', { signal: AbortSignal.timeout(6000) });
    return reponse;
  };
  assert.equal(await recevoir(), 'pret');
  async function executer(method, params) {
    const resultat = recevoir();
    processus.send({ method, params });
    return (await resultat).resultat;
  }
  async function couper() {
    assert.ok(processus.kill('SIGKILL'));
    assert.deepEqual(await fin, [null, 'SIGKILL']);
  }
  return { executer, couper };
}

if (process.argv[2] === '--acteur') {
  const fichier = process.argv[3];
  const liaisons = ouvrirLiaisonFilsLabo(fichier);
  const ordre = once(process, 'message');
  process.send('pret');
  const [{ method, params }] = await ordre;
  if (method === 'publication-non-validee') {
    const db = new DatabaseSync(fichier);
    db.exec('PRAGMA foreign_keys = ON; BEGIN IMMEDIATE;');
    db.prepare('INSERT INTO fils_utilises_labo (fil) VALUES (?)').run(params.nouveauFil);
    db.prepare('UPDATE liaisons_fils_labo SET revision = revision + 1, fil = ? WHERE projet = ?')
      .run(params.nouveauFil, params.projet);
    process.send({ resultat: 'transaction ouverte' });
    await once(process, 'disconnect');
    db.close();
  } else {
    process.send({ resultat: liaisons[method](params) });
    await once(process, 'disconnect');
  }
  liaisons.fermer();
} else {
  test('la suspension vérifie le fil et la révision, puis retire le fil exposable', async (t) => {
    const { liaisons, ancienFil, filVoisin } = await preparer(t);
    assert.equal(liaisons.lire('absent'), null);
    assert.throws(() => liaisons.publier({ projet, revision: 1, nouveauFil: 'invalide' }), /UUID/u);
    assert.throws(() => liaisons.suspendre({ projet, revision: 0, ancienFil }), /révision/i);
    assert.equal(liaisons.initialiser({ projet, fil: randomUUID() }), null);
    assert.equal(liaisons.initialiser({ projet: 'autre', fil: ancienFil }), null);
    assert.equal(liaisons.suspendre({ projet, revision: 2, ancienFil }), null);
    assert.equal(liaisons.suspendre({ projet, revision: 1, ancienFil: filVoisin }), null);
    assert.equal(liaisons.publier(publication(randomUUID(), 1)), null);
    assert.deepEqual(liaisons.suspendre({ projet, revision: 1, ancienFil }), suspendu(2));
    assert.deepEqual(liaisons.lire(projet), suspendu(2));
    assert.deepEqual(liaisons.lire(voisin), actif(voisin, 1, filVoisin));
    assert.equal(liaisons.suspendre({ projet, revision: 2, ancienFil }), null);
  });

  test('la publication lie la reconstruction au projet, à la révision et au fil, et refuse tous les anciens fils', async (t) => {
    const { liaisons, ancienFil, filVoisin } = await preparer(t);
    const nouveauFil = randomUUID();
    assert.deepEqual(liaisons.suspendre({ projet, revision: 1, ancienFil }), suspendu(2));
    for (const reconstruction of [undefined, { valide: false }, { projet: voisin }, { revision: 1 }, { fil: ancienFil }]) {
      const essai = publication(nouveauFil);
      essai.reconstruction = reconstruction && { ...essai.reconstruction, ...reconstruction };
      assert.equal(liaisons.publier(essai), null);
      assert.deepEqual(liaisons.lire(projet), suspendu(2));
    }
    for (const fil of [ancienFil, filVoisin]) assert.equal(liaisons.publier(publication(fil)), null);
    assert.equal(liaisons.initialiser({ projet: 'encore-un-autre', fil: ancienFil }), null);
    assert.deepEqual(liaisons.publier(publication(nouveauFil)), actif(projet, 3, nouveauFil));
    assert.equal(liaisons.publier(publication(nouveauFil)), null);
    assert.equal(liaisons.suspendre({ projet, revision: 1, ancienFil }), null);
    assert.deepEqual(liaisons.suspendre({ projet, revision: 3, ancienFil: nouveauFil }), suspendu(4));
    for (const fil of [ancienFil, nouveauFil, filVoisin]) assert.equal(liaisons.publier(publication(fil, 4)), null);
    assert.deepEqual(liaisons.lire(projet), suspendu(4));
    assert.deepEqual(liaisons.lire(voisin), actif(voisin, 1, filVoisin));
  });

  test('après la perte du processus, le retrait validé persiste et une publication non validée disparaît', async (t) => {
    const { fichier, liaisons, ancienFil, filVoisin } = await preparer(t);
    const auteur = await enfant(t, fichier);
    assert.deepEqual(await auteur.executer('suspendre', { projet, revision: 1, ancienFil }), suspendu(2));
    await auteur.couper();
    const nouveauFil = randomUUID();
    const interrompu = await enfant(t, fichier);
    assert.equal(await interrompu.executer('publication-non-validee', publication(nouveauFil)), 'transaction ouverte');
    assert.deepEqual(liaisons.lire(projet), suspendu(2));
    assert.deepEqual(liaisons.lire(voisin), actif(voisin, 1, filVoisin));
    await interrompu.couper();

    const repris = ouvrirLiaisonFilsLabo(fichier);
    try {
      assert.deepEqual(repris.lire(projet), suspendu(2));
      assert.deepEqual(repris.lire(voisin), actif(voisin, 1, filVoisin));
      assert.equal(repris.publier(publication(ancienFil)), null);
      assert.equal(repris.publier(publication(nouveauFil, 1)), null);
      assert.deepEqual(repris.publier(publication(nouveauFil)), actif(projet, 3, nouveauFil));
    } finally { repris.fermer(); }
  });

  test('deux processus concurrents publient au plus un fil et la reprise rejette les relectures obsolètes', async (t) => {
    const { fichier, liaisons, ancienFil, filVoisin } = await preparer(t);
    assert.deepEqual(liaisons.suspendre({ projet, revision: 1, ancienFil }), suspendu(2));
    const premiers = await Promise.all([enfant(t, fichier), enfant(t, fichier)]);
    const publications = [publication(randomUUID()), publication(randomUUID())];
    const verdicts = await Promise.all(premiers.map((acteur, index) => acteur.executer('publier', publications[index])));
    const gagnes = verdicts.filter(Boolean);
    assert.equal(gagnes.length, 1);
    assert.deepEqual(gagnes[0], actif(projet, 3, gagnes[0].fil));
    await Promise.all(premiers.map((acteur) => acteur.couper()));

    const repris = ouvrirLiaisonFilsLabo(fichier);
    try {
      assert.deepEqual(repris.lire(projet), gagnes[0]);
      assert.deepEqual(repris.lire(voisin), actif(voisin, 1, filVoisin));
      for (const essai of publications) assert.equal(repris.publier(essai), null);
      assert.equal(repris.suspendre({ projet, revision: 1, ancienFil }), null);
      assert.deepEqual(repris.suspendre({ projet, revision: 3, ancienFil: gagnes[0].fil }), suspendu(4));
      for (const fil of [ancienFil, gagnes[0].fil]) assert.equal(repris.publier(publication(fil, 4)), null);
      assert.deepEqual(repris.lire(projet), suspendu(4));
    } finally { repris.fermer(); }
  });
}
