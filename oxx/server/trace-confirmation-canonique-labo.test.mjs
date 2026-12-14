import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { renameSync, writeFileSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { lireTraceConfirmationCanoniqueLabo } from './trace-confirmation-canonique-labo.mjs';

async function ouvrirBanc(t) {
  const racine = await realpath(await mkdtemp(join(tmpdir(), 'oxx-trace-canonique-')));
  const [session, tour] = [randomUUID(), randomUUID()];
  const projet = 'atelier';
  const maison = join(racine, 'codex');
  const cwd = join(racine, 'projets', projet);
  const nom = 'rollout-factice-' + session + '.jsonl';
  const dossierTrace = join(maison, 'sessions', '2026', '12');
  const chemin = join(dossierTrace, nom);
  await Promise.all([mkdir(dossierTrace, { recursive: true }), mkdir(cwd, { recursive: true })]);
  const encoder = (meta = {}) => [
    { type: 'session_meta', payload: { id: session, cwd, ...meta } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: tour } },
  ].map((ligne) => JSON.stringify(ligne)).join('\n') + '\n';
  const trace = encoder();
  await writeFile(chemin, trace);
  const index = new DatabaseSync(join(maison, 'state_5.sqlite'));
  index.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT NOT NULL, rollout_path TEXT NOT NULL)');
  index.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(session, cwd, chemin);
  const ligne = index.prepare('SELECT id, cwd, rollout_path AS rolloutPath FROM threads WHERE id = ?');
  let consultations = 0;
  const entrees = {
    etat: { maison, sessions: [{ projet, session }], dossierProjet: () => cwd },
    filNatif: { id: session, cwd, path: chemin }, portee: { projet, session, tour },
    lireFilIndexe(id) { consultations++; return ligne.get(id); },
  };
  t.after(async () => {
    index.close();
    await rm(racine, { recursive: true, force: true });
  });
  const lire = (surcharges = {}, peutLire = () => true) =>
    lireTraceConfirmationCanoniqueLabo({ ...entrees, ...surcharges }, peutLire);
  return { lire, entrees, chemin, dossierTrace, maison, nom, racine, trace, encoder,
    consultations: () => consultations, changerIndex: (path) =>
      index.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run(path, session) };
}

test('recoupe le manifeste, la trace native et son index stable sans modifier le journal', async (t) => {
  const banc = await ouvrirBanc(t);
  assert.equal(await banc.lire(), banc.trace);
  assert.equal(banc.consultations(), 2);
  assert.equal(await readFile(banc.chemin, 'utf8'), banc.trace);
  assert.equal(await banc.lire({}, () => false), undefined);
  assert.equal(banc.consultations(), 2);
});

test('refuse un index modifié pour le même fil et des octets de portée différente', async (t) => {
  const banc = await ouvrirBanc(t);
  const autre = join(banc.maison, 'sessions', banc.nom);
  await writeFile(autre, banc.trace);
  const lue = await banc.lire({
    lireFilIndexe(id) {
      const ligne = banc.entrees.lireFilIndexe(id);
      banc.changerIndex(autre);
      return ligne;
    },
  });
  assert.equal(lue, undefined);
  banc.changerIndex(banc.chemin);
  const { portee, etat } = banc.entrees;
  assert.equal(await banc.lire({ portee: { ...portee, projet: 'voisin' } }), undefined);
  assert.equal(await banc.lire({ etat: { ...etat, sessions: [...etat.sessions, { projet: 'voisin', session: portee.session }] } }),
    undefined);
  for (const meta of [{ id: randomUUID() }, { cwd: banc.racine }]) {
    await writeFile(banc.chemin, banc.encoder(meta));
    assert.equal(await banc.lire(), undefined);
  }
});

test('refuse un chemin hors profil, une jonction interne et un lien physique', async (t) => {
  const banc = await ouvrirBanc(t);
  const externe = join(banc.racine, banc.nom);
  await writeFile(externe, banc.trace);
  const jonction = join(banc.maison, 'sessions', 'alias');
  await symlink(banc.dossierTrace, jonction, 'junction');
  for (const path of [externe, join(jonction, banc.nom)]) {
    banc.changerIndex(path);
    assert.equal(await banc.lire({ filNatif: { ...banc.entrees.filNatif, path } }), undefined);
  }
  banc.changerIndex(banc.chemin);
  await link(banc.chemin, join(banc.racine, 'lien-physique.jsonl'));
  assert.equal(await banc.lire(), undefined);
});

test('refuse une trace agrandie, illisible ou remplacée pendant la lecture', async (t) => {
  const banc = await ouvrirBanc(t);
  await writeFile(banc.chemin, Buffer.alloc(256 * 1024 + 1));
  assert.equal(await banc.lire(), undefined);
  await writeFile(banc.chemin, Buffer.concat([Buffer.from(banc.trace), Buffer.from([0xff])]));
  assert.equal(await banc.lire(), undefined);
  await writeFile(banc.chemin, banc.trace);
  let controles = 0;
  const lue = await banc.lire({}, () => {
    if (++controles === 5) {
      renameSync(banc.chemin, banc.chemin + '.ancien');
      writeFileSync(banc.chemin, banc.trace);
    }
    return true;
  });
  assert.ok(controles >= 5);
  assert.equal(lue, undefined);
});

test('revérifie l’autorisation quand la consultation de l’index attend', async (t) => {
  const banc = await ouvrirBanc(t);
  const debut = Promise.withResolvers();
  const continuer = Promise.withResolvers();
  let autorise = true;
  const lecture = banc.lire({ async lireFilIndexe(id) {
    debut.resolve();
    await continuer.promise;
    return banc.entrees.lireFilIndexe(id);
  } }, () => autorise);
  await Promise.race([debut.promise, lecture.then(() => assert.fail('L’index doit avoir été consulté.'))]);
  autorise = false;
  continuer.resolve();
  assert.equal(await lecture, undefined);
  assert.equal(banc.consultations(), 1);
});
