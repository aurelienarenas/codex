import { randomUUID } from 'node:crypto';

// L’appelant utilise la transaction SQLite de l’intention. Le registre de
// laboratoire est initialisé indépendamment par l’autorité Core X.
export function attacherAdmissionPartagee(db, { recetteLabo = false } = {}) {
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
    CREATE TABLE IF NOT EXISTS drainages_intentions_oxx (
      client TEXT PRIMARY KEY NOT NULL REFERENCES intentions(client),
      arret_atteste INTEGER NOT NULL DEFAULT 0 CHECK (arret_atteste IN (0, 1))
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
  const exigerDrainage = db.prepare('INSERT INTO drainages_intentions_oxx (client) VALUES (?)');
  const lireDrainage = db.prepare('SELECT arret_atteste FROM drainages_intentions_oxx WHERE client = ?');
  const noterArret = db.prepare('UPDATE drainages_intentions_oxx SET arret_atteste = 1 WHERE client = ?');
  const invalider = () => db.exec(
    'UPDATE admission SET generation = generation + 1 WHERE singleton = 1; DELETE FROM preparations;',
  );

  let recette;
  if (recetteLabo) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS recettes_intentions_oxx_labo (
        epoque TEXT PRIMARY KEY NOT NULL,
        client TEXT NOT NULL UNIQUE REFERENCES intentions(client)
      ) STRICT;
    `);
    const titulaire = db.prepare("SELECT 1 FROM admission WHERE singleton = 1 AND phase = 'reservee' AND epoque = ? AND jeton = ?");
    const dejaConsommee = db.prepare('SELECT 1 FROM recettes_intentions_oxx_labo WHERE epoque = ?');
    const consommer = db.prepare('INSERT INTO recettes_intentions_oxx_labo (epoque, client) VALUES (?, ?)');
    recette = {
      motifRefus(epoque, jeton) {
        if (phase.get()?.phase !== 'reservee') return 'admission_non_reservee';
        if (!titulaire.get(epoque, jeton)) return 'titulaire_invalide';
        if (dejaConsommee.get(epoque)) return 'recette_deja_consommee';
        if (occupe.get()) return 'travail_ouvert';
      },
      consommer: (epoque, clientId) => consommer.run(epoque, clientId),
    };
  }

  return {
    ...(recette && { recette }),
    motifRefus() {
      if (phase.get()?.phase !== 'ouverte') return 'admissions_fermees';
      return occupe.get() ? 'travail_ouvert' : undefined;
    },
    inscrire(clientId, drainageRequis = false) {
      const travail = randomUUID();
      ouvrirTravail.run(travail);
      prendreExclusivite.run(travail);
      associer.run(clientId, travail);
      if (drainageRequis) exigerDrainage.run(clientId);
      invalider();
    },
    attesterDrainage(clientId, verifier) {
      const { travail } = lireAssociation.get(clientId) ?? {};
      if (!travail || lireDrainage.get(clientId)?.arret_atteste !== 0 || verifier(travail) !== true) return false;
      noterArret.run(clientId);
      return true;
    },
    finir(clientId) {
      // L’association conserve sa clé étrangère restrictive tant que le drainage manque.
      if (lireDrainage.get(clientId)?.arret_atteste === 0) return;
      const { travail } = lireAssociation.get(clientId) ?? {};
      if (!travail) throw new Error('Travail associé à l’intention introuvable.');
      detacher.run(clientId);
      if (fermerTravail.run(travail).changes !== 1) throw new Error('Travail introuvable lors de la fin.');
      invalider();
    },
  };
}
