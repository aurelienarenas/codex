import assert from 'node:assert/strict';
import { lstatSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { examinerEtatReprise, qualifierRepriseAutomatique } from './verifier-etat-reprise.mjs';

const [action, dossier, campagne, preuveSortie, ...argumentsEnTrop] = process.argv.slice(2);
const guid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu;
assert.ok(isAbsolute(dossier ?? '') && !argumentsEnTrop.length);
const fichier = join(dossier, 'backend-supervision.sqlite');

function verifierDemarrageDirect() {
  const entre = lstatSync(fichier, { throwIfNoEntry: false });
  if (!entre) return { autorisee: true };
  assert.ok(entre.isFile() && entre.nlink === 1, 'Registre de supervision invalide.');
  const db = new DatabaseSync(fichier, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok', 'Registre de supervision incohérent.');
    const table = db.prepare('PRAGMA main.table_list').all().find(({ name }) => name === 'campagnes');
    assert.ok(table?.type === 'table' && table.ncol === 3 && table.strict === 1, 'Table des campagnes invalide.');
    const lignes = db.prepare('SELECT id, relances, terminee FROM main.campagnes').all();
    assert.ok(lignes.every(({ id, relances, terminee }) => typeof id === 'string' && guid.test(id) &&
      [0, 1].includes(relances) && [0, 1].includes(terminee)), 'Campagne de supervision invalide.');
    assert.equal(new Set(lignes.map(({ id }) => id.toLowerCase())).size, lignes.length, 'Identifiants de campagne en double.');
    const ouvertes = lignes.filter(({ terminee }) => terminee === 0).length;
    assert.ok(ouvertes <= 1, 'Plusieurs campagnes de supervision ouvertes.');
    return { autorisee: ouvertes === 0 };
  } finally { db.close(); }
}

if (action === 'verifier-direct') {
  assert.ok(campagne === undefined && preuveSortie === undefined);
  console.log(JSON.stringify(verifierDemarrageDirect()));
} else {
  assert.ok(guid.test(campagne ?? '') && ['prendre', 'consommer', 'terminer'].includes(action));
  gererCampagne();
}

function gererCampagne() {
  const db = new DatabaseSync(fichier);
  try {
    db.exec(`PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS campagnes (
        id TEXT PRIMARY KEY, relances INTEGER NOT NULL CHECK (relances IN (0, 1)),
        terminee INTEGER NOT NULL CHECK (terminee IN (0, 1))
      ) STRICT;`);

    if (action === 'prendre') {
      const prise = db.prepare(`INSERT OR IGNORE INTO campagnes
        SELECT ?, 0, 0 WHERE NOT EXISTS (SELECT 1 FROM campagnes WHERE terminee = 0)`).run(campagne);
      console.log(JSON.stringify({ autorisee: prise.changes === 1 }));
    } else {
      const etat = examinerEtatReprise(dossier);
      const qualification = qualifierRepriseAutomatique(etat, preuveSortie === 'attestee');
      if (qualification.autorisee) {
        if (action === 'terminer') {
          assert.equal(db.prepare('UPDATE campagnes SET terminee = 1 WHERE id = ? AND terminee = 0').run(campagne).changes, 1);
        } else {
          const consommee = db.prepare('UPDATE campagnes SET relances = 1 WHERE id = ? AND relances = 0 AND terminee = 0')
            .run(campagne);
          if (!consommee.changes) Object.assign(qualification, { autorisee: false, motif: 'budget_epuise' });
        }
      }
      console.log(JSON.stringify({ ...qualification, campagne, etat, sortieNativeAttestee: preuveSortie === 'attestee' }));
    }
  } finally { db.close(); }
}
