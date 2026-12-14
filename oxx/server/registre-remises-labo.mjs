import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ouvrirLiaisonFilsLabo } from './liaison-fils-labo.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const champs = ['projet', 'fil', 'revision', 'generation', 'tour', 'demande'];

function normaliser({ projet, fil, revision, generation, tour, id } = {}) {
  if (typeof projet !== 'string' || !projet || projet !== projet.trim() || projet.length > 255 ||
      [fil, generation, tour].some((valeur) => typeof valeur !== 'string' || !uuid.test(valeur)) ||
      !Number.isSafeInteger(revision) || revision < 1 ||
      !(Number.isSafeInteger(id) || (typeof id === 'string' && id.length > 0 && id.length <= 256))) {
    throw new TypeError('Identité de remise de laboratoire invalide.');
  }
  return { projet, fil, revision, generation, tour, demande: JSON.stringify(id) };
}

function correspond(ligne, identite) {
  return ligne !== null && champs.every((champ) => ligne[champ] === identite[champ]);
}

export function ouvrirRegistreRemisesLabo(fichier, { verifierPreuveAval } = {}) {
  if (typeof verifierPreuveAval !== 'function') throw new TypeError('Vérificateur aval de laboratoire requis.');
  const liaisons = ouvrirLiaisonFilsLabo(fichier);
  let db;
  try {
    db = new DatabaseSync(fichier, { timeout: 5000 });
    db.exec(`
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS remises_confirmations_labo (
        projet TEXT NOT NULL, fil TEXT NOT NULL, revision INTEGER NOT NULL, generation TEXT NOT NULL,
        tour TEXT NOT NULL, demande TEXT NOT NULL, reference TEXT NOT NULL UNIQUE,
        etat TEXT NOT NULL CHECK (etat IN ('incertaine', 'attestee')),
        PRIMARY KEY (fil, demande), UNIQUE (generation, demande)
      ) STRICT;
    `);
  } catch (erreur) {
    try { db?.close(); }
    finally { liaisons.fermer(); }
    throw erreur;
  }

  const inscrire = db.prepare(`
    INSERT INTO remises_confirmations_labo (projet, fil, revision, generation, tour, demande, reference, etat)
    SELECT :projet, :fil, :revision, :generation, :tour, :demande, :reference, 'incertaine'
    WHERE EXISTS (SELECT 1 FROM liaisons_fils_labo WHERE projet = :projet AND fil = :fil AND revision = :revision)
    ON CONFLICT DO NOTHING
  `);
  const chercher = db.prepare("SELECT * FROM remises_confirmations_labo WHERE demande = ? AND (fil = ? OR generation = ?)");
  const confirmer = db.prepare("UPDATE remises_confirmations_labo SET etat = 'attestee' WHERE reference = ? AND etat = 'incertaine'");

  function trouver(cible) {
    const lignes = chercher.all(cible.demande, cible.fil, cible.generation);
    if (!lignes.length) return null;
    return lignes.length === 1 && correspond(lignes[0], cible) ? lignes[0] : false;
  }

  function lire(identite) {
    const ligne = trouver(normaliser(identite));
    return ligne ? { etat: ligne.etat, reference: ligne.reference } : null;
  }

  function preparer(identite) {
    const cible = normaliser(identite);
    const reference = randomUUID();
    // L’INSERT en autocommit précède l’octroi de la capacité en mémoire.
    // Une réservation incertaine survit même si aucun octet n’a encore été enfilé.
    if (!inscrire.run({ ...cible, reference }).changes) {
      const ligne = trouver(cible);
      if (ligne === false) return { verdict: 'identite_conflictuelle' };
      if (ligne) return { verdict: 'remise_deja_enregistree', etat: ligne.etat };
      return { verdict: 'liaison_inactive' };
    }
    let utilisee = false;
    return {
      verdict: 'reservee',
      remettre(enfiler) {
        if (utilisee) return false;
        if (typeof enfiler !== 'function') throw new TypeError('Callback synchrone de remise requis.');
        utilisee = true;
        // Réexamine la liaison sous le même ordre SQLite que suspendre.
        return liaisons.ordonnerRemise(cible, () => {
          if (trouver(cible)?.etat !== 'incertaine') return false;
          return enfiler(reference);
        });
      },
    };
  }

  function attester(identite, preuve) {
    const cible = normaliser(identite);
    const ligne = trouver(cible);
    if (!ligne || ligne.etat !== 'incertaine' || preuve?.reference !== ligne.reference ||
        preuve.effet !== 'decision_appliquee') return false;
    let observee;
    try { observee = normaliser(preuve.identite); }
    catch { return false; }
    if (!correspond(cible, observee) ||
        verifierPreuveAval(Object.freeze({ ...cible, id: JSON.parse(cible.demande), reference: ligne.reference }), preuve) !== true) return false;
    return confirmer.run(ligne.reference).changes === 1;
  }

  function fermer() {
    try { db.close(); }
    finally { liaisons.fermer(); }
  }

  return { preparer, lire, attester, fermer };
}
