import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ouvrirEtatLabo } from './etat-labo.mjs';

const sessions = ['catalogue', 'stock'].map((projet) => ({ projet, session: randomUUID() }));

async function preparer(t) {
  const temporaire = await mkdtemp(join(tmpdir(), 'oxx-etat-labo-'));
  t.after(() => rm(temporaire, { recursive: true, force: true }));
  const parent = join(await realpath(temporaire), 'artefacts');
  const dossier = join(parent, 'etat');
  const dehors = join(temporaire, 'exterieur');
  await Promise.all([mkdir(dossier, { recursive: true }), mkdir(dehors)]);
  const options = { parent, projets: ['catalogue', 'stock'] };
  return { dossier, dehors, options };
}

test('rouvre les mêmes sessions et les mêmes dossiers de projet sous verrou exclusif', async (t) => {
  const { dossier, options } = await preparer(t);
  const etat = await ouvrirEtatLabo(dossier, options);
  try {
    assert.equal(etat.sessions, null);
    assert.equal(etat.maison, join(dossier, 'codex'));
    assert.equal(etat.dossierProjet('stock'), join(dossier, 'projets', 'stock'));
    assert.throws(() => etat.dossierProjet('..'), /inconnu/u);
    await assert.rejects(ouvrirEtatLabo(dossier, options), /verrouillé/u);
    await etat.enregistrerSessions([...sessions].reverse());
    await etat.enregistrerSessions(sessions);
    await assert.rejects(etat.enregistrerSessions([{ ...sessions[0], session: randomUUID() }, sessions[1]]), /existe déjà/u);
  } finally { await etat.fermer(); }

  const rouvert = await ouvrirEtatLabo(dossier, options);
  try {
    assert.deepEqual(rouvert.sessions, sessions);
    assert.equal(rouvert.dossierProjet('stock'), etat.dossierProjet('stock'));
  } finally { await rouvert.fermer(); }
});

test('refuse un manifeste incohérent et ne régénère pas les fils d’un profil existant', async (t) => {
  const { dossier, options } = await preparer(t);
  const etat = await ouvrirEtatLabo(dossier, options);
  try {
    for (const invalide of [[], [sessions[0], sessions[0]], [...sessions, sessions[1]],
      [sessions[0], { ...sessions[1], session: 'invalide' }],
      [sessions[0], { ...sessions[1], session: sessions[0].session.toUpperCase() }],
      [sessions[0], { ...sessions[1], titre: 'Stock' }]]) {
      await assert.rejects(etat.enregistrerSessions(invalide), /invalide/u);
    }
  } finally { await etat.fermer(); }
  const manifeste = join(dossier, 'sessions.json');
  await writeFile(manifeste, JSON.stringify([sessions[0], { ...sessions[1], projet: 'autre' }]));
  await assert.rejects(ouvrirEtatLabo(dossier, options), /invalide/u);
  await rm(manifeste);
  await writeFile(join(etat.maison, 'historique.jsonl'), '');
  await assert.rejects(ouvrirEtatLabo(dossier, options), /absent/u);
});

test('refuse les chemins hors des artefacts et les entrées liées du profil', async (t) => {
  const { dossier, dehors, options } = await preparer(t);
  await assert.rejects(ouvrirEtatLabo(options.parent, options), /strictement/u);
  const alias = join(options.parent, 'alias');
  await symlink(dehors, alias, 'junction');
  await assert.rejects(ouvrirEtatLabo(alias, options), /strictement/u);
  const etat = await ouvrirEtatLabo(dossier, options);
  await etat.fermer();
  const entree = join(etat.maison, 'exterieur');
  await symlink(dehors, entree, 'junction');
  await assert.rejects(ouvrirEtatLabo(dossier, options), /liée/u);
  await rm(entree);
  const source = join(dehors, 'config.toml');
  await writeFile(source, 'hors laboratoire');
  await link(source, join(etat.maison, 'config.toml'));
  await assert.rejects(ouvrirEtatLabo(dossier, options), /liée/u);
});

test('conserve un verrou préexistant ou remplacé au moment de la fermeture', async (t) => {
  const { dossier, options } = await preparer(t);
  const chemin = join(dossier, '.verrou');
  await writeFile(chemin, 'ancien');
  await assert.rejects(ouvrirEtatLabo(dossier, options), /verrouillé/u);
  assert.equal(await readFile(chemin, 'utf8'), 'ancien');
  await rm(chemin);
  const etat = await ouvrirEtatLabo(dossier, options);
  try {
    await rename(chemin, join(dossier, '.verrou-déplacé'));
    await writeFile(chemin, 'remplacé');
  } finally { await etat.fermer(); }
  assert.equal(await readFile(chemin, 'utf8'), 'remplacé');
});
