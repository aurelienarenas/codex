import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { examinerEtatReprise, qualifierRepriseAutomatique } from './verifier-etat-reprise.mjs';

test('observe sans écriture le profil local, une référence extérieure et une intention ouverte', async (t) => {
  const racine = await mkdtemp(join(tmpdir(), 'oxx-etat-reprise-'));
  t.after(() => rm(racine, { recursive: true, force: true }));
  const etat = join(racine, 'etat');
  const maison = join(etat, 'codex');
  await mkdir(maison, { recursive: true });
  const id = randomUUID();
  const nom = `rollout-fictif-${id}.jsonl`;
  const local = join(maison, nom);
  const externe = join(racine, nom);
  const manifeste = join(etat, 'sessions.json');
  await writeFile(manifeste, JSON.stringify([{ projet: 'catalogue', session: id }]));
  await writeFile(local, 'Témoin local.');
  await writeFile(externe, 'Témoin extérieur.');
  const fNatif = join(maison, 'state_5.sqlite');
  const fRegistre = join(racine, 'admission.sqlite');
  const natif = new DatabaseSync(fNatif);
  const registre = new DatabaseSync(fRegistre);
  try {
    natif.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, history_mode TEXT, rollout_path TEXT)');
    natif.prepare("INSERT INTO threads VALUES (?, 'paginated', ?)").run(id, local);
    registre.exec(`
      CREATE TABLE admission (singleton INTEGER PRIMARY KEY, phase TEXT);
      INSERT INTO admission VALUES (1, 'ouverte');
      CREATE TABLE intentions (phase TEXT);
      CREATE TABLE travaux_ouverts (id INTEGER);
      CREATE TABLE travail_exclusif (id INTEGER);
      CREATE TABLE travaux_intentions_oxx (id INTEGER);
      CREATE TABLE preuves_finales (id INTEGER);
      INSERT INTO preuves_finales VALUES (1);
    `);
    const fichiers = [manifeste, fNatif, fRegistre, local];
    const avant = await Promise.all(fichiers.map((fichier) => readFile(fichier)));
    const positif = examinerEtatReprise(racine);
    assert.equal(positif.verdict, 'coherent');
    assert.equal(positif.tracesLocales, 1);
    assert.equal(positif.registre.preuvesFinales, 1);
    assert.equal(positif.profilVerrouille, false);
    assert.deepEqual(await Promise.all(fichiers.map((fichier) => readFile(fichier))), avant);
    assert.deepEqual(qualifierRepriseAutomatique(positif, true), { autorisee: true });
    for (const sortie of [false, undefined, 'observee']) {
      assert.deepEqual(qualifierRepriseAutomatique(positif, sortie),
        { autorisee: false, motif: 'sortie_app_server_non_prouvee' });
    }
    await writeFile(join(etat, '.verrou'), 'Témoin de verrou.');
    const profilOccupe = examinerEtatReprise(racine);
    assert.equal(profilOccupe.verdict, 'coherent');
    assert.deepEqual(qualifierRepriseAutomatique(profilOccupe, true), { autorisee: false, motif: 'profil_verrouille' });

    const mettreAJour = natif.prepare('UPDATE threads SET rollout_path = ?');
    mettreAJour.run(externe);
    assert.equal(examinerEtatReprise(racine).tracesLocales, 0);
    assert.equal(examinerEtatReprise(racine).verdict, 'a_verifier');
    mettreAJour.run(local);
    registre.exec("INSERT INTO intentions VALUES ('depart_atteste')");
    await rm(join(etat, '.verrou'));
    const enCours = examinerEtatReprise(racine);
    assert.equal(enCours.verdict, 'a_verifier');
    assert.equal(enCours.registre.intentionsOuvertes, 1);
    assert.equal(enCours.profilVerrouille, false);
    assert.deepEqual(qualifierRepriseAutomatique(enCours, true), { autorisee: false, motif: 'etat_incoherent' });
  } finally {
    natif.close();
    registre.close();
  }
});
