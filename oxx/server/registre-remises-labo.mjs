import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ouvrirLiaisonFilsLabo } from './liaison-fils-labo.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const empreinte = /^[a-f0-9]{64}$/u;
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

function identifiant(valeur) {
  return typeof valeur === 'string' && valeur.length > 0 && valeur.length <= 256 && valeur === valeur.trim();
}

function normaliserIntention(cible, intention) {
  if (!intention || typeof intention !== 'object' ||
      !identifiant(intention.epoqueOrigine) || !identifiant(intention.appel) ||
      typeof intention.argumentsSha256 !== 'string' || !empreinte.test(intention.argumentsSha256) ||
      typeof intention.sortieSha256 !== 'string' || !empreinte.test(intention.sortieSha256) ||
      (intention.generationMoteur !== undefined && !identifiant(intention.generationMoteur))) return;
  const { projet, fil, revision, generation, tour, epoqueOrigine, requestId, appel, argumentsSha256, sortieSha256,
    generationMoteur } = intention;
  let portee;
  try { portee = normaliser({ projet, fil, revision, generation, tour, id: requestId }); }
  catch { return; }
  if (!correspond(cible, portee)) return;
  return Object.freeze({ projet, fil, revision, generation, tour, epoqueOrigine, requestId, appel, argumentsSha256, sortieSha256,
    ...(generationMoteur !== undefined && { generationMoteur }) });
}

function autorisationConfirmee(verifier, ...args) {
  try {
    const verdict = verifier(...args);
    if (verdict instanceof Promise) verdict.catch(() => {});
    return verdict === true;
  }
  catch { return false; }
}

export function ouvrirRegistreRemisesLabo(fichier, { verifierPreuveAval, verifierIntention } = {}) {
  if (typeof verifierPreuveAval !== 'function') throw new TypeError('Vérificateur aval de laboratoire requis.');
  if (verifierIntention !== undefined && typeof verifierIntention !== 'function') {
    throw new TypeError('Le vérificateur de la source d’intention doit être synchrone.');
  }
  const liaisons = ouvrirLiaisonFilsLabo(fichier);
  let db;
  try {
    db = new DatabaseSync(fichier, { timeout: 5000 });
    db.exec(`
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS remises_confirmations_labo (
        projet TEXT NOT NULL, fil TEXT NOT NULL, revision INTEGER NOT NULL, generation TEXT NOT NULL,
        tour TEXT NOT NULL, demande TEXT NOT NULL, reference TEXT NOT NULL UNIQUE,
        etat TEXT NOT NULL CHECK (etat IN ('incertaine', 'attestee')),
        PRIMARY KEY (fil, demande), UNIQUE (generation, demande)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS intentions_confirmations_labo (
        reference TEXT PRIMARY KEY REFERENCES remises_confirmations_labo (reference),
        fil TEXT NOT NULL, appel TEXT NOT NULL, intention TEXT NOT NULL CHECK (json_valid(intention)),
        UNIQUE (fil, appel)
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
  const inscrireIntention = db.prepare(`
    INSERT INTO intentions_confirmations_labo (reference, fil, appel, intention) VALUES (?, ?, ?, ?)
  `);
  const intentionParReference = db.prepare('SELECT intention FROM intentions_confirmations_labo WHERE reference = ?');
  const appelDejaReserve = db.prepare('SELECT 1 FROM intentions_confirmations_labo WHERE fil = ? AND appel = ?');

  function trouver(cible) {
    const lignes = chercher.all(cible.demande, cible.fil, cible.generation);
    if (!lignes.length) return null;
    return lignes.length === 1 && correspond(lignes[0], cible) ? lignes[0] : false;
  }

  function lire(identite) {
    const ligne = trouver(normaliser(identite));
    return ligne ? { etat: ligne.etat, reference: ligne.reference } : null;
  }

  function lireIntention(identite) {
    const cible = normaliser(identite);
    const ligne = trouver(cible);
    const stockee = ligne && intentionParReference.get(ligne.reference);
    return decoderIntention(cible, stockee);
  }

  function decoderIntention(cible, stockee) {
    if (!stockee) return null;
    try { return normaliserIntention(cible, JSON.parse(stockee.intention)) ?? null; }
    catch { return null; }
  }

  function inscrireAvecIntention(cible, reference, intention, autoriser) {
    const json = JSON.stringify(intention);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!autorisationConfirmee(autoriser, intention)) return { verdict: 'autorisation_inactive' };
      const ligne = trouver(cible);
      if (ligne === false) return { verdict: 'identite_conflictuelle' };
      if (ligne) {
        const stockee = intentionParReference.get(ligne.reference);
        return stockee && stockee.intention !== json ? { verdict: 'intention_conflictuelle' }
          : { verdict: 'remise_deja_enregistree', etat: ligne.etat };
      }
      if (appelDejaReserve.get(cible.fil, intention.appel)) return { verdict: 'intention_conflictuelle' };
      if (!inscrire.run({ ...cible, reference }).changes) return { verdict: 'liaison_inactive' };
      inscrireIntention.run(reference, cible.fil, intention.appel, json);
      db.exec('COMMIT');
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
    }
  }

  function preparer(identite, options) {
    const cible = normaliser(identite);
    const reference = randomUUID();
    // Une réservation incertaine survit même si aucun octet n’a encore été enfilé.
    let intention;
    let autoriser;
    if (verifierIntention || options !== undefined) {
      intention = normaliserIntention(cible, options?.intention);
      autoriser = options?.autoriser;
      // Le vérificateur de laboratoire recoupe le certificat avec la preuve issue de sa propre source.
      if (!verifierIntention || !intention || typeof autoriser !== 'function' ||
          options.preuveSource === undefined || !autorisationConfirmee(verifierIntention, intention, options.preuveSource)) {
        return { verdict: 'intention_invalide' };
      }
      // Le garde reste en mémoire. L’intention et la réservation deviennent visibles ensemble avant la remise.
      const refus = inscrireAvecIntention(cible, reference, intention, autoriser);
      if (refus) return refus;
    } else if (!inscrire.run({ ...cible, reference }).changes) {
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
          if (intention) {
            if (!autorisationConfirmee(autoriser, intention)) return false;
            return enfiler(reference, intention);
          }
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
    if (!correspond(cible, observee)) return false;
    const stockee = intentionParReference.get(ligne.reference);
    const intention = decoderIntention(cible, stockee);
    if (stockee && !intention) return false;
    if (verifierPreuveAval(Object.freeze({ ...cible, id: JSON.parse(cible.demande), reference: ligne.reference,
      ...(intention && { intention }) }), preuve) !== true) return false;
    return confirmer.run(ligne.reference).changes === 1;
  }

  function fermer() {
    try { db.close(); }
    finally { liaisons.fermer(); }
  }

  return { preparer, lire, lireIntention, attester, fermer };
}
