import { randomUUID } from 'node:crypto';

// L’appelant utilise la transaction SQLite de l’intention. Le registre de
// laboratoire est initialisé indépendamment par l’autorité Core X.
export function attacherAdmissionPartagee(db) {
  const phase = db.prepare('SELECT phase FROM admission WHERE singleton = 1');
  if (!phase.get()) throw new Error('Registre d’admission Core X absent.');
  const occupe = db.prepare('SELECT 1 FROM travaux_ouverts LIMIT 1');
  const ouvrirTravail = db.prepare('INSERT INTO travaux_ouverts (id) VALUES (?)');
  const prendreExclusivite = db.prepare('INSERT INTO travail_exclusif (singleton, id) VALUES (1, ?)');
  const fermerTravail = db.prepare('DELETE FROM travaux_ouverts WHERE id = ?');
  db.exec(`
    CREATE TABLE IF NOT EXISTS travaux_intentions_oxx (
      client TEXT PRIMARY KEY NOT NULL REFERENCES intentions(client),
      travail TEXT NOT NULL UNIQUE REFERENCES travaux_ouverts(id)
    ) STRICT;
  `);
  const sansTravail = db.prepare(`
    SELECT 1 FROM intentions
      WHERE phase <> 'terminee'
      AND NOT EXISTS (SELECT 1 FROM travaux_intentions_oxx WHERE client = intentions.client)
  `).get();
  if (sansTravail) throw new Error('Une intention ouverte est absente du registre d’admission.');
  const associer = db.prepare('INSERT INTO travaux_intentions_oxx (client, travail) VALUES (?, ?)');
  const lireAssociation = db.prepare('SELECT travail FROM travaux_intentions_oxx WHERE client = ?');
  const detacher = db.prepare('DELETE FROM travaux_intentions_oxx WHERE client = ?');
  const invalider = () => db.exec(
    'UPDATE admission SET generation = generation + 1 WHERE singleton = 1; DELETE FROM preparations;',
  );

  return {
    motifRefus() {
      if (phase.get()?.phase !== 'ouverte') return 'admissions_fermees';
      return occupe.get() ? 'travail_ouvert' : undefined;
    },
    inscrire(clientId) {
      const travail = randomUUID();
      ouvrirTravail.run(travail);
      prendreExclusivite.run(travail);
      associer.run(clientId, travail);
      invalider();
    },
    finir(clientId) {
      const { travail } = lireAssociation.get(clientId) ?? {};
      if (!travail) throw new Error('Travail associé à l’intention introuvable.');
      detacher.run(clientId);
      if (fermerTravail.run(travail).changes !== 1) throw new Error('Travail introuvable lors de la fin.');
      invalider();
    },
  };
}
