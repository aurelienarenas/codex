import assert from 'node:assert/strict';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { examinerEtatReprise, qualifierRepriseAutomatique } from './verifier-etat-reprise.mjs';

const [action, dossier, campagne, preuveSortie, ...argumentsEnTrop] = process.argv.slice(2);
assert.ok(isAbsolute(dossier ?? '') && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu.test(campagne ?? '') &&
  !argumentsEnTrop.length && ['prendre', 'consommer', 'terminer'].includes(action));

const db = new DatabaseSync(join(dossier, 'backend-supervision.sqlite'));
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
  } else if (action === 'consommer') {
    const etat = examinerEtatReprise(dossier);
    const qualification = qualifierRepriseAutomatique(etat, preuveSortie === 'attestee');
    if (qualification.autorisee) {
      const consommee = db.prepare('UPDATE campagnes SET relances = 1 WHERE id = ? AND relances = 0 AND terminee = 0')
        .run(campagne);
      if (!consommee.changes) Object.assign(qualification, { autorisee: false, motif: 'budget_epuise' });
    }
    console.log(JSON.stringify({ ...qualification, etat, sortieNativeAttestee: preuveSortie === 'attestee' }));
  } else {
    assert.equal(db.prepare('UPDATE campagnes SET terminee = 1 WHERE id = ? AND terminee = 0').run(campagne).changes, 1);
    console.log(JSON.stringify({ autorisee: true }));
  }
} finally { db.close(); }
