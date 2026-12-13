import { createHmac, timingSafeEqual } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { attacherAdmissionPartagee } from './admission-partagee.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const statutsTerminaux = new Set(['completed', 'interrupted', 'failed']);

function verifierIdentites(...identites) {
  if (identites.some((id) => typeof id !== 'string' || !uuid.test(id))) {
    throw new TypeError('Identifiants opaques UUID requis.');
  }
}

export function ouvrirRegistreIntentions(chemin, cleEmpreinte, { admissionPartagee = false } = {}) {
  if (typeof chemin !== 'string' || !isAbsolute(chemin) || !Buffer.isBuffer(cleEmpreinte) || cleEmpreinte.length !== 32) {
    throw new TypeError('Fichier SQLite local absolu et clé stable de 32 octets requis.');
  }
  const db = new DatabaseSync(chemin);
  const cle = Buffer.from(cleEmpreinte);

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

  let admission;
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
    transaction(() => {
      db.exec(`
      CREATE TABLE IF NOT EXISTS intentions (
        client TEXT PRIMARY KEY NOT NULL,
        session TEXT NOT NULL,
        generation TEXT NOT NULL,
        empreinte BLOB NOT NULL CHECK (length(empreinte) = 32),
        phase TEXT NOT NULL CHECK (phase IN ('reservee', 'depart_atteste', 'terminee')),
        tour TEXT,
        statut_terminal TEXT CHECK (statut_terminal IN ('completed', 'interrupted', 'failed')),
        CHECK ((phase = 'reservee') = (tour IS NULL)),
        CHECK ((phase = 'terminee') = (statut_terminal IS NOT NULL))
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS une_intention_ouverte
        ON intentions ((1)) WHERE phase <> 'terminee';
      CREATE UNIQUE INDEX IF NOT EXISTS un_depart_par_tour
        ON intentions (session, generation, tour) WHERE tour IS NOT NULL;
      `);
      if (admissionPartagee) admission = attacherAdmissionPartagee(db);
      else if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'travaux_intentions_oxx'").get()) {
        throw new Error('L’admission commune est requise pour ce registre.');
      }
    });
  } catch (erreur) {
    db.close();
    throw erreur;
  }

  const lire = db.prepare('SELECT * FROM intentions WHERE client = ?');
  const intentionOuverte = db.prepare("SELECT * FROM intentions WHERE phase <> 'terminee' LIMIT 1");
  const tourExistant = db.prepare('SELECT 1 FROM intentions WHERE session = ? AND generation = ? AND tour = ?');
  const reserverLigne = db.prepare(`
    INSERT INTO intentions (client, session, generation, empreinte, phase) VALUES (?, ?, ?, ?, 'reservee')
  `);
  const noterDepart = db.prepare("UPDATE intentions SET phase = 'depart_atteste', tour = ? WHERE client = ?");
  const noterFin = db.prepare("UPDATE intentions SET phase = 'terminee', statut_terminal = ? WHERE client = ?");

  function hacher(session, texte) {
    return createHmac('sha256', cle).update(JSON.stringify([session, texte])).digest();
  }

  function reserver({ clientId, session, generation, texte }, { admettreNouvelle = true } = {}) {
    verifierIdentites(clientId, session, generation);
    if (typeof texte !== 'string' || !texte.trim() || texte.length > 2000) throw new TypeError('Texte invalide.');
    const empreinte = hacher(session, texte);
    return transaction(() => {
      const ancienne = lire.get(clientId);
      if (ancienne) {
        return { verdict: timingSafeEqual(ancienne.empreinte, empreinte)
          ? 'intention_deja_enregistree' : 'intention_conflictuelle' };
      }
      if (!admettreNouvelle || intentionOuverte.get()) return { verdict: 'intention_en_attente' };
      const motif = admission?.motifRefus();
      if (motif) return { verdict: 'admission_indisponible', motif };
      reserverLigne.run(clientId, session, generation, empreinte);
      admission?.inscrire(clientId);
      return { verdict: 'reservee' };
    });
  }

  function lireSessionEnAttente() {
    return intentionOuverte.get()?.session ?? null;
  }

  function verifierHistorique({ id, turns } = {}) {
    verifierIdentites(id);
    if (!Array.isArray(turns)) return false;
    return turns.every((tour) => {
      if (!statutsTerminaux.has(tour?.status) || tour.itemsView !== 'full' || !Array.isArray(tour.items)) return false;
      const entrees = tour.items.filter((item) => item?.type === 'userMessage');
      if (entrees.length !== 1) return false;
      const [{ clientId, content }] = entrees;
      if (typeof clientId !== 'string' || !uuid.test(clientId) || !Array.isArray(content) ||
          content.length !== 1 || content[0]?.type !== 'text' || typeof content[0].text !== 'string') return false;
      const ligne = lire.get(clientId);
      return ligne?.phase === 'terminee' && ligne.session === id && ligne.tour === tour.id &&
        ligne.statut_terminal === tour.status && timingSafeEqual(ligne.empreinte, hacher(id, content[0].text));
    });
  }

  // La génération identifie l’app-server de confiance, pas le processus qui lit ce registre.
  function reconcilier({ generation, thread } = {}) {
    return transaction(() => {
      const ligne = intentionOuverte.get();
      const refus = { verdict: 'preuve_insuffisante' };
      if (!ligne) return { verdict: 'aucune_intention_ouverte' };
      if (generation !== ligne.generation || thread?.id !== ligne.session ||
          !Array.isArray(thread.turns) || new Set(thread.turns.map((tour) => tour?.id)).size !== thread.turns.length ||
          thread.turns.some((tour) =>
            !tour || tour.itemsView !== 'full' || !Array.isArray(tour.items))) return refus;
      const correspondances = thread.turns.flatMap((tour) => tour.items
        .filter((item) => item?.type === 'userMessage' && item.clientId === ligne.client)
        .map((item) => ({ tour, contenu: item.content })));
      if (correspondances.length !== 1) return refus;
      const [{ tour, contenu }] = correspondances;
      if (!statutsTerminaux.has(tour.status) || typeof tour.id !== 'string' || !uuid.test(tour.id) ||
          (ligne.tour && ligne.tour !== tour.id) || !Array.isArray(contenu) || contenu.length !== 1 ||
          contenu[0]?.type !== 'text' || typeof contenu[0].text !== 'string' ||
          !timingSafeEqual(ligne.empreinte, hacher(ligne.session, contenu[0].text))) return refus;
      if (!ligne.tour) {
        if (tourExistant.get(ligne.session, generation, tour.id)) return refus;
        noterDepart.run(tour.id, ligne.client);
      }
      noterFin.run(tour.status, ligne.client);
      admission?.finir(ligne.client);
      return { verdict: 'reconciliee', statut: tour.status };
    });
  }

  // Appeler ces méthodes seulement avec des faits corrélés par l’adaptateur local de l’app-server.
  function attesterDepart({ clientId, session, generation, tour }) {
    verifierIdentites(clientId, session, generation, tour);
    return transaction(() => {
      const ligne = lire.get(clientId);
      if (!ligne || ligne.session !== session || ligne.generation !== generation) return false;
      if (ligne.tour) return ligne.tour === tour;
      if (tourExistant.get(session, generation, tour)) return false;
      noterDepart.run(tour, clientId);
      return true;
    });
  }

  function attesterFin({ clientId, session, generation, tour, statut }) {
    verifierIdentites(clientId, session, generation, tour);
    if (!statutsTerminaux.has(statut)) return false;
    return transaction(() => {
      const ligne = lire.get(clientId);
      if (!ligne || ligne.session !== session || ligne.generation !== generation || ligne.tour !== tour) return false;
      if (ligne.phase === 'terminee') return ligne.statut_terminal === statut;
      noterFin.run(statut, clientId);
      admission?.finir(clientId);
      return true;
    });
  }

  return { reserver, attesterDepart, attesterFin, lireSessionEnAttente, verifierHistorique,
    reconcilier, fermer: () => db.close() };
}
