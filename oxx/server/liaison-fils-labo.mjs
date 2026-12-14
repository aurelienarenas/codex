import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

function verifierProjet(projet) {
  if (typeof projet !== 'string' || !projet || projet !== projet.trim() || projet.length > 255) {
    throw new TypeError('Identifiant de projet invalide.');
  }
}

function verifierFil(fil) {
  if (typeof fil !== 'string' || !uuid.test(fil)) throw new TypeError('Identifiant de fil UUID requis.');
}

function verifierRevision(revision) {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new TypeError('Révision invalide.');
}

export function ouvrirLiaisonFilsLabo(fichier) {
  if (typeof fichier !== 'string' || !isAbsolute(fichier) || /^[\\/]{2}/u.test(fichier)) {
    throw new TypeError('Fichier SQLite local absolu requis.');
  }
  const db = new DatabaseSync(fichier);

  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const resultat = operation();
      db.exec('COMMIT');
      return resultat;
    } catch (erreur) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw erreur;
    }
  }

  let requetes;
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
    transaction(() => db.exec(`
      CREATE TABLE IF NOT EXISTS fils_utilises_labo (
        fil TEXT PRIMARY KEY NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS liaisons_fils_labo (
        projet TEXT PRIMARY KEY NOT NULL,
        revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
        fil TEXT UNIQUE REFERENCES fils_utilises_labo (fil)
      ) STRICT;
    `));
    requetes = {
      lire: db.prepare('SELECT projet, revision, fil FROM liaisons_fils_labo WHERE projet = ?'),
      dejaUtilise: db.prepare('SELECT 1 FROM fils_utilises_labo WHERE fil = ?'),
      retenir: db.prepare('INSERT INTO fils_utilises_labo (fil) VALUES (?)'),
      creer: db.prepare('INSERT INTO liaisons_fils_labo (projet, revision, fil) VALUES (?, 1, ?)'),
      changer: db.prepare('UPDATE liaisons_fils_labo SET revision = revision + 1, fil = ? WHERE projet = ?'),
    };
  } catch (erreur) {
    db.close();
    throw erreur;
  }

  function lire(projet) {
    verifierProjet(projet);
    const ligne = requetes.lire.get(projet);
    if (!ligne) return null;
    const { revision, fil } = ligne;
    return { projet, revision, etat: fil === null ? 'suspendu' : 'actif', fil };
  }

  function initialiser({ projet, fil }) {
    verifierProjet(projet);
    verifierFil(fil);
    return transaction(() => {
      if (lire(projet) || requetes.dejaUtilise.get(fil)) return null;
      requetes.retenir.run(fil);
      requetes.creer.run(projet, fil);
      return lire(projet);
    });
  }

  function suspendre({ projet, revision, ancienFil }) {
    verifierProjet(projet);
    verifierRevision(revision);
    verifierFil(ancienFil);
    return transaction(() => {
      const liaison = lire(projet);
      if (liaison?.revision !== revision || liaison.fil !== ancienFil || revision === Number.MAX_SAFE_INTEGER) {
        return null;
      }
      requetes.changer.run(null, projet);
      return lire(projet);
    });
  }

  // Le callback de laboratoire enfile la trame immédiatement et rend un booléen.
  // L’accusé du transport est traité par l’appelant après la libération du verrou.
  // SQLite ne peut pas annuler un enfilement déjà effectué si la transaction échoue.
  function ordonnerRemise({ projet, revision, fil }, enfiler) {
    verifierProjet(projet);
    verifierRevision(revision);
    verifierFil(fil);
    if (typeof enfiler !== 'function') throw new TypeError('Callback synchrone de remise requis.');
    return transaction(() => {
      const liaison = lire(projet);
      if (liaison?.etat !== 'actif' || liaison.fil !== fil || liaison.revision !== revision) return false;
      const enfilee = enfiler();
      if (typeof enfilee !== 'boolean') throw new TypeError('La remise doit retourner immédiatement un booléen.');
      return enfilee;
    });
  }

  function publier({ projet, revision, nouveauFil, reconstruction }) {
    verifierProjet(projet);
    verifierRevision(revision);
    verifierFil(nouveauFil);
    // Marqueur de reconstruction fourni par l’opérateur du banc.
    if (reconstruction?.valide !== true || reconstruction.projet !== projet ||
        reconstruction.revision !== revision || reconstruction.fil !== nouveauFil) return null;
    return transaction(() => {
      const liaison = lire(projet);
      if (liaison?.revision !== revision || liaison.etat !== 'suspendu' || revision === Number.MAX_SAFE_INTEGER ||
          requetes.dejaUtilise.get(nouveauFil)) return null;
      requetes.retenir.run(nouveauFil);
      requetes.changer.run(nouveauFil, projet);
      return lire(projet);
    });
  }

  return { initialiser, lire, suspendre, ordonnerRemise, publier, fermer: () => db.close() };
}
