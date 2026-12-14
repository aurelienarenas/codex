import { createHmac, timingSafeEqual } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { attacherAdmissionPartagee } from './admission-partagee.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const statutsTerminaux = new Set(['completed', 'interrupted', 'failed']);
const champsRecette = ['session', 'generation', 'clientId', 'texte'];
const champsMandat = ['epoque', 'jeton', ...champsRecette];

function verifierIdentites(...identites) {
  if (identites.some((id) => typeof id !== 'string' || !uuid.test(id))) {
    throw new TypeError('Identifiants opaques UUID requis.');
  }
}

function lireRecette(recette, champs) {
  if (recette === null || typeof recette !== 'object' || Reflect.ownKeys(recette).length !== champs.length) return;
  const valeurs = champs.map((champ) => Object.getOwnPropertyDescriptor(recette, champ)?.value);
  const texte = valeurs.at(-1);
  if (valeurs.slice(0, -1).some((valeur) => typeof valeur !== 'string' || !uuid.test(valeur)) ||
      typeof texte !== 'string' || !texte.trim() || texte.length > 2000) return;
  return Object.fromEntries(champs.map((champ, index) => [champ, valeurs[index]]));
}

function finaleRenseignee(finale) {
  return typeof finale?.projet === 'string' && finale.projet.length > 0 &&
    typeof finale.itemId === 'string' && finale.itemId.length > 0 &&
    typeof finale.texte === 'string' && finale.texte.trim().length > 0;
}

function finaleConcordante(finale, tour) {
  if (!finaleRenseignee(finale) || tour.status !== 'completed' || tour.error != null) return false;
  const dernier = tour.items.at(-1);
  return dernier?.id === finale.itemId && dernier.type === 'agentMessage' &&
    dernier.phase == null && dernier.text === finale.texte &&
    tour.items.filter((item) => item?.id === finale.itemId).length === 1 &&
    tour.items.filter((item) => item?.type === 'userMessage').length === 1 &&
    !tour.items.some((item) => item?.type === 'agentMessage' && item.phase === 'final_answer');
}

export function ouvrirRegistreIntentions(chemin, cleEmpreinte, {
  admissionPartagee = false, verifierPreuveDrainageLabo, verifierPreuveOrphelineLabo, mandatRecetteLabo,
} = {}) {
  if (typeof chemin !== 'string' || !isAbsolute(chemin) || !Buffer.isBuffer(cleEmpreinte) || cleEmpreinte.length !== 32) {
    throw new TypeError('Fichier SQLite local absolu et clé stable de 32 octets requis.');
  }
  if (verifierPreuveDrainageLabo !== undefined &&
      (!admissionPartagee || typeof verifierPreuveDrainageLabo !== 'function')) {
    throw new TypeError('La preuve de drainage exige le registre partagé et un vérificateur de laboratoire.');
  }
  if (verifierPreuveOrphelineLabo !== undefined &&
      (!verifierPreuveDrainageLabo || typeof verifierPreuveOrphelineLabo !== 'function')) {
    throw new TypeError('La clôture orpheline exige le drainage et un vérificateur de laboratoire.');
  }
  const mandat = mandatRecetteLabo === undefined ? undefined : lireRecette(mandatRecetteLabo, champsMandat);
  if (mandatRecetteLabo !== undefined && (!mandat || admissionPartagee !== true ||
      !verifierPreuveDrainageLabo || /^[\\/]{2}/u.test(chemin))) {
    throw new TypeError('La recette locale exige un mandat exact, le registre partagé et un vérificateur de drainage.');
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
      CREATE TABLE IF NOT EXISTS preuves_finales (
        client TEXT PRIMARY KEY NOT NULL REFERENCES intentions (client),
        empreinte BLOB NOT NULL CHECK (length(empreinte) = 32)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS clotures_orphelines_labo (
        client TEXT PRIMARY KEY NOT NULL REFERENCES intentions (client),
        successeur TEXT NOT NULL
      ) STRICT;
      `);
      if (admissionPartagee) admission = attacherAdmissionPartagee(db, { recetteLabo: Boolean(mandat) });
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
  const compterToursTermines = db.prepare(`
    SELECT count(*) AS total FROM intentions WHERE session = ? AND tour IS NOT NULL AND phase = 'terminee'
  `);
  const reserverLigne = db.prepare(`
    INSERT INTO intentions (client, session, generation, empreinte, phase) VALUES (?, ?, ?, ?, 'reservee')
  `);
  const noterDepart = db.prepare("UPDATE intentions SET phase = 'depart_atteste', tour = ? WHERE client = ?");
  const noterFin = db.prepare("UPDATE intentions SET phase = 'terminee', statut_terminal = ? WHERE client = ?");
  const inscrireClotureOrpheline = db.prepare('INSERT INTO clotures_orphelines_labo (client, successeur) VALUES (?, ?)');
  const lireClotureOrpheline = db.prepare('SELECT 1 FROM clotures_orphelines_labo WHERE client = ?');
  const inscrireFinale = db.prepare('INSERT INTO preuves_finales (client, empreinte) VALUES (?, ?)');
  const lireFinale = db.prepare(`
    SELECT intentions.client, intentions.generation, intentions.phase, intentions.statut_terminal,
      preuves_finales.empreinte
    FROM intentions LEFT JOIN preuves_finales USING (client)
    WHERE intentions.session = ? AND intentions.tour = ?
    LIMIT 2
  `);

  function hacher(session, texte) {
    return createHmac('sha256', cle).update(JSON.stringify([session, texte])).digest();
  }

  function hacherFinale({ projet, itemId, texte }, { session, client, generation, tour, statut }) {
    return createHmac('sha256', cle).update(JSON.stringify([
      'oxx/finale-app-server', 1, projet, session, client, generation, tour, itemId, texte, statut,
    ])).digest();
  }

  function verifierFinale(finale) {
    if (!finaleRenseignee(finale)) return false;
    const { session, tour } = finale;
    if (typeof session !== 'string' || !uuid.test(session) || typeof tour !== 'string' || !uuid.test(tour)) return false;
    try {
      const lignes = lireFinale.all(session, tour);
      if (lignes.length !== 1) return false;
      const [{ client, generation, phase, statut_terminal: statut, empreinte }] = lignes;
      if (phase !== 'terminee' || statut !== 'completed' || !uuid.test(client) || !uuid.test(generation) ||
          !(empreinte instanceof Uint8Array) || empreinte.length !== 32) return false;
      return timingSafeEqual(empreinte, hacherFinale(finale, { session, client, generation, tour, statut }));
    } catch {
      return false;
    }
  }

  function reserver({ clientId, session, generation, texte }, {
    admettreNouvelle = true, exigerDrainageLabo = false,
  } = {}) {
    verifierIdentites(clientId, session, generation);
    if (typeof texte !== 'string' || !texte.trim() || texte.length > 2000) throw new TypeError('Texte invalide.');
    if (typeof exigerDrainageLabo !== 'boolean' || (exigerDrainageLabo && !verifierPreuveDrainageLabo)) {
      throw new TypeError('Vérificateur de drainage de laboratoire requis.');
    }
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
      admission?.inscrire(clientId, exigerDrainageLabo);
      return { verdict: 'reservee' };
    });
  }

  function reserverRecetteLabo(intention) {
    // La preuve du titulaire vient du mandat local d’ouverture, jamais d’une demande de tour.
    const demande = lireRecette(intention, champsRecette);
    return transaction(() => {
      const refuser = (motif) => ({ verdict: 'admission_indisponible', motif });
      if (!demande || champsRecette.some((champ) => demande[champ] !== mandat[champ])) return refuser('mandat_invalide');
      const { epoque, jeton } = mandat;
      const { session, generation, clientId, texte } = demande;
      const motif = admission.recette.motifRefus(epoque, jeton);
      if (motif) return refuser(motif);
      if (lire.get(clientId) || intentionOuverte.get()) return refuser('intention_indisponible');
      reserverLigne.run(clientId, session, generation, hacher(session, texte));
      admission.recette.consommer(epoque, clientId);
      admission.inscrire(clientId, true);
      return { verdict: 'reservee' };
    });
  }

  function lireSessionEnAttente() {
    return intentionOuverte.get()?.session ?? null;
  }

  function lireDisponibilite() {
    // Une lecture de santé ne doit pas bloquer le service sur le délai des écritures.
    db.exec('PRAGMA busy_timeout = 50');
    try {
      db.exec('BEGIN');
      try {
        const ligne = intentionOuverte.get();
        const motif = admission?.motifRefus();
        db.exec('COMMIT');
        return { motif, intention: ligne && {
          clientId: ligne.client, session: ligne.session, generation: ligne.generation, tour: ligne.tour,
        } };
      } finally {
        if (db.isTransaction) db.exec('ROLLBACK');
      }
    } finally {
      db.exec('PRAGMA busy_timeout = 5000');
    }
  }

  function verifierHistorique({ id, turns } = {}) {
    verifierIdentites(id);
    if (!Array.isArray(turns) || turns.length !== compterToursTermines.get(id).total) return false;
    const toursVus = new Set();
    return turns.every((tour) => {
      if (!statutsTerminaux.has(tour?.status) || tour.itemsView !== 'full' || !Array.isArray(tour.items) ||
          toursVus.has(tour.id)) return false;
      toursVus.add(tour.id);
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

  function lireTourNatif(ligne, thread) {
    if (thread?.id !== ligne.session ||
        !Array.isArray(thread.turns) || new Set(thread.turns.map((tour) => tour?.id)).size !== thread.turns.length ||
        thread.turns.some((tour) => !tour || tour.itemsView !== 'full' || !Array.isArray(tour.items))) return;
    const correspondances = thread.turns.flatMap((tour) => tour.items
      .filter((item) => item?.type === 'userMessage' && item.clientId === ligne.client)
      .map((item) => ({ tour, contenu: item.content })));
    if (correspondances.length !== 1) return;
    const [{ tour, contenu }] = correspondances;
    if (!statutsTerminaux.has(tour.status) || typeof tour.id !== 'string' || !uuid.test(tour.id) ||
        (ligne.tour && ligne.tour !== tour.id) || !Array.isArray(contenu) || contenu.length !== 1 ||
        contenu[0]?.type !== 'text' || typeof contenu[0].text !== 'string' ||
        !timingSafeEqual(ligne.empreinte, hacher(ligne.session, contenu[0].text))) return;
    return tour;
  }

  // La génération identifie l’app-server de confiance, pas le processus qui lit ce registre.
  function reconcilier({ generation, thread, finale } = {}) {
    return transaction(() => {
      const ligne = intentionOuverte.get();
      const refus = { verdict: 'preuve_insuffisante' };
      if (!ligne) return { verdict: 'aucune_intention_ouverte' };
      if (generation !== ligne.generation) return refus;
      const tour = lireTourNatif(ligne, thread);
      if (!tour) return refus;
      if (!ligne.tour) {
        if (tourExistant.get(ligne.session, generation, tour.id)) return refus;
        noterDepart.run(tour.id, ligne.client);
      }
      noterFin.run(tour.status, ligne.client);
      admission?.finir(ligne.client);
      const resultat = { verdict: 'reconciliee', statut: tour.status };
      if (!finaleConcordante(finale, tour)) return resultat;
      inscrireFinale.run(ligne.client, hacherFinale(finale, {
        session: ligne.session, client: ligne.client, generation: ligne.generation, tour: tour.id, statut: tour.status,
      }));
      return { ...resultat, finalePersistee: true };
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
      if (ligne.phase === 'terminee') return ligne.statut_terminal === statut && !lireClotureOrpheline.get(clientId);
      noterFin.run(statut, clientId);
      admission?.finir(clientId);
      return true;
    });
  }

  function attesterDrainageLabo({ clientId, session, generation, tour, preuve }) {
    verifierIdentites(clientId, session, generation, tour);
    if (!verifierPreuveDrainageLabo) return false;
    return transaction(() => {
      const ligne = lire.get(clientId);
      if (ligne?.phase !== 'terminee' || ligne.session !== session ||
          ligne.generation !== generation || ligne.tour !== tour) return false;
      // Vérifier le repos actuel après la fin native, quand le tour ne peut plus continuer.
      const valide = admission.attesterDrainage(clientId, (travail) =>
        verifierPreuveDrainageLabo({ clientId, session, generation, tour, travail }, preuve));
      if (valide) admission.finir(clientId);
      return valide;
    });
  }

  function cloreOrphelineLabo({ clientId, session, generation, tour = null, successeur, thread, preuve }) {
    verifierIdentites(clientId, session, generation, successeur);
    if (tour !== null) verifierIdentites(tour);
    if (!verifierPreuveOrphelineLabo || successeur === generation) return false;
    return transaction(() => {
      const ligne = lire.get(clientId);
      if (!ligne || ligne.phase === 'terminee' || ligne.session !== session || ligne.generation !== generation) return false;
      const departNonAtteste = ligne.phase === 'reservee';
      if (ligne.tour !== tour) return false;
      const historique = lireTourNatif(ligne, thread);
      if (historique?.status !== 'interrupted' || thread.turns.at(-1) !== historique ||
          thread.turns.some((lu) => !statutsTerminaux.has(lu.status)) ||
          historique.items.filter((item) => item?.type === 'userMessage').length !== 1) return false;
      const { id: tourAtteste } = historique;
      if (departNonAtteste && tourExistant.get(session, generation, tourAtteste)) return false;
      const arretProuve = admission.attesterDrainage(clientId, (travail) => {
        const attendue = { clientId, session, generation, tour: tourAtteste, travail };
        // Le successeur reconstruit l’interruption. Le vérificateur doit relier cette lecture au processus réel.
        return verifierPreuveOrphelineLabo({ ...attendue, successeur }, preuve, thread) === true &&
          verifierPreuveDrainageLabo(attendue, preuve) === true;
      });
      if (!arretProuve) return false;
      if (departNonAtteste) noterDepart.run(tourAtteste, clientId);
      inscrireClotureOrpheline.run(clientId, successeur);
      noterFin.run('interrupted', clientId);
      admission.finir(clientId);
      return true;
    });
  }

  return { reserver, ...(mandat && { reserverRecetteLabo }), attesterDepart, attesterFin, lireSessionEnAttente, lireDisponibilite, verifierHistorique,
    reconcilier, attesterDrainageLabo, cloreOrphelineLabo, verifierFinale, fermer: () => db.close() };
}
