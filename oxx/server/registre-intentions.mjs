import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { attacherAdmissionPartagee } from './admission-partagee.mjs';
import { projeterItemNatif, selectionnerMessageNatif } from './selection-message-natif.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const statutsTerminaux = new Set(['completed', 'interrupted', 'failed']);
const champsRecette = ['session', 'generation', 'clientId', 'texte'];
const champsMandat = ['epoque', 'jeton', ...champsRecette];

// Preuve native stricte v2, produite par le relais pour un tour et son message natif sélectionné.
const champsPreuveNative = ['concluante', 'finAttestable', 'threadId', 'tourId', 'reponseId', 'itemIdNatif',
  'empreinteMessage', 'motifNatif', 'issue'];
const champsMotifNatif = ['type', 'truncated'];
const idNatif = /^[A-Za-z0-9_-]{1,128}$/u;
const empreinteSha256 = /^sha256:[0-9a-f]{64}$/u;
const motifsNatifs = new Set(['eos', 'word', 'limit']);
const motifsComplets = new Set(['eos', 'word']);
const issuesNatives = new Set(['complete', 'partielle']);
const longueurMaxMessageNatif = 1 << 20;
const itemsMaxTourNatif = 4096;

function valeursExactes(objet, champs) {
  if (objet === null || typeof objet !== 'object' || Reflect.ownKeys(objet).length !== champs.length) return;
  const valeurs = {};
  for (const champ of champs) {
    const descripteur = Object.getOwnPropertyDescriptor(objet, champ);
    if (!descripteur || !Object.hasOwn(descripteur, 'value')) return;
    valeurs[champ] = descripteur.value;
  }
  return valeurs;
}

function lirePreuveNative(preuve) {
  const lue = valeursExactes(preuve, champsPreuveNative);
  const motif = lue && valeursExactes(lue.motifNatif, champsMotifNatif);
  if (!motif || typeof lue.concluante !== 'boolean' || typeof lue.finAttestable !== 'boolean' ||
      typeof lue.threadId !== 'string' || !uuid.test(lue.threadId) ||
      typeof lue.tourId !== 'string' || !uuid.test(lue.tourId) ||
      typeof lue.reponseId !== 'string' || !idNatif.test(lue.reponseId) ||
      typeof lue.itemIdNatif !== 'string' || !idNatif.test(lue.itemIdNatif) ||
      typeof lue.empreinteMessage !== 'string' || !empreinteSha256.test(lue.empreinteMessage) ||
      !motifsNatifs.has(motif.type) || typeof motif.truncated !== 'boolean' || !issuesNatives.has(lue.issue)) return;
  return { ...lue, motifNatif: motif };
}

export function empreinteMessageNatif(texte) {
  return 'sha256:' + createHash('sha256').update(texte, 'utf8').digest('hex');
}

// Le message natif est le dernier item du tour relu : soit son unique agentMessage (phase absente ou
// final_answer), soit une finale explicite après des commentaires explicites, soit une finale sans phase juste
// après un appel MCP, désignée par l’item du reçu concluant (voir selection-message-natif.mjs).
// La sélection désigne l’item ; seule la preuve scellée et le statut du tour décident de l’issue.
// N’appeler qu’avec l’item d’une preuve déjà lue et concluante : l’empreinte est vérifiée ensuite par l’appelant.
function messageNatifSelectionne(tour, itemDesigne) {
  if (tour.items.length > itemsMaxTourNatif) return;
  const message = selectionnerMessageNatif(tour.items.map(projeterItemNatif), { itemDesigne })?.source;
  if (!message || !idNatif.test(message.id) || message.text.length > longueurMaxMessageNatif) return;
  return message;
}

// complète : arrêt naturel sans troncature et tour achevé sans erreur ; partielle : plafond ou troncature,
// tour achevé ou échoué. Un tour interrompu n’est jamais attesté par la voie stricte.
function issueCoherente({ issue, motifNatif: { type, truncated } }, tour) {
  const complete = motifsComplets.has(type) && !truncated;
  if (issue === 'complete') return complete && tour.status === 'completed' && tour.error == null;
  return !complete && (tour.status === 'completed' || tour.status === 'failed');
}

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
  preuveNativeStricteLabo = false,
} = {}) {
  if (typeof chemin !== 'string' || !isAbsolute(chemin) || !Buffer.isBuffer(cleEmpreinte) || cleEmpreinte.length !== 32) {
    throw new TypeError('Fichier SQLite local absolu et clé stable de 32 octets requis.');
  }
  if (typeof preuveNativeStricteLabo !== 'boolean') {
    throw new TypeError('L’option de preuve native stricte doit être un booléen.');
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
  // Politique d’attestation propre au registre : fixée pour chaque nouvelle intention à sa réservation.
  const politiqueOuverture = preuveNativeStricteLabo ? 'stricte_native' : 'historique';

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

  function tableRecusPresente() {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'recus_natifs_labo'").get());
  }

  function recuNatifPresent(client) {
    return tableRecusPresente() &&
      Boolean(db.prepare('SELECT 1 FROM recus_natifs_labo WHERE client = ?').get(client));
  }

  // Classement d’une ligne sans politique (base antérieure au correctif, ou réservée depuis par un binaire antérieur).
  //  - Sans table des reçus natifs, aucun registre strict n’a jamais ouvert la base : la ligne est historique,
  //    ses preuves v1 restent valides et peuvent encore être écrites.
  //  - Avec un reçu natif, la ligne garde son classement natif et devient stricte : une preuve v1 voisine,
  //    issue du défaut corrigé, n’est plus acceptée (elle reste en base, non supprimée).
  //  - Sinon la provenance est ambiguë : indeterminee. Impact exact : une preuve v1 déjà écrite reste acceptée tant
  //    qu’aucun reçu natif n’est joint ; aucune nouvelle preuve v1 n’est écrite pour elle ; un reçu natif tardif
  //    authentique reste joignable et, une fois joint, la preuve v1 n’est plus acceptée.
  function politiqueHeritee(client) {
    if (!tableRecusPresente()) return 'historique';
    return recuNatifPresent(client) ? 'stricte_native' : 'indeterminee';
  }

  // Idempotente : n’inscrit que les lignes encore sans politique et ne modifie jamais une politique déjà fixée.
  function migrerPolitiques() {
    const classement = tableRecusPresente()
      ? `CASE WHEN EXISTS (SELECT 1 FROM recus_natifs_labo AS recu WHERE recu.client = intentions.client)
          THEN 'stricte_native' ELSE 'indeterminee' END`
      : "'historique'";
    db.exec(`
      INSERT INTO politiques_recu (client, politique, origine)
      SELECT client, ${classement}, 'migration' FROM intentions
      WHERE NOT EXISTS (SELECT 1 FROM politiques_recu AS fixee WHERE fixee.client = intentions.client)
    `);
  }

  // Une preuve v1 ne classe qu’une intention historique, ou ambiguë sans aucun reçu natif.
  function finaleV1Admise(client, politique) {
    return politique === 'historique' || (politique === 'indeterminee' && !recuNatifPresent(client));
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
      // Politique d’attestation par intention, dans une table annexe : le schéma des tables existantes ne change pas,
      // si bien qu’un binaire antérieur rouvre la base, lit et écrit ses lignes comme avant (voir migrerPolitiques).
      //  - historique : seule la preuve finale v1 peut classer le tour ; aucun reçu natif n’y est joint.
      //  - stricte_native : seul un reçu natif v2 classe le tour ; aucune preuve v1 n’est écrite ni acceptée.
      //  - indeterminee : ligne antérieure sans provenance (voir migrerPolitiques).
      // Les déclencheurs protègent aussi contre un binaire antérieur : la politique est immuable, et une preuve v1
      // n’est jamais insérée pour une intention non historique (insertion ignorée, la fin reste enregistrée).
      db.exec(`
      CREATE TABLE IF NOT EXISTS politiques_recu (
        client TEXT PRIMARY KEY NOT NULL REFERENCES intentions (client),
        politique TEXT NOT NULL CHECK (politique IN ('historique', 'stricte_native', 'indeterminee')),
        origine TEXT NOT NULL CHECK (origine IN ('reservation', 'migration'))
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS politique_recu_immuable BEFORE UPDATE ON politiques_recu BEGIN
        SELECT RAISE(ABORT, 'politique de reçu immuable');
      END;
      CREATE TRIGGER IF NOT EXISTS politique_recu_permanente BEFORE DELETE ON politiques_recu BEGIN
        SELECT RAISE(ABORT, 'politique de reçu immuable');
      END;
      CREATE TRIGGER IF NOT EXISTS finale_v1_politique_historique BEFORE INSERT ON preuves_finales
      WHEN EXISTS (SELECT 1 FROM politiques_recu WHERE client = NEW.client AND politique <> 'historique') BEGIN
        SELECT RAISE(IGNORE);
      END;
      `);
      // La migration précède la création éventuelle de la table des reçus : sa présence signale qu’un registre
      // strict a déjà ouvert cette base avant le correctif.
      migrerPolitiques();
      // Reçus v2 séparés : aucune colonne de texte ni d’en-tête, seulement des identifiants et un sceau HMAC.
      if (preuveNativeStricteLabo) db.exec(`
      CREATE TABLE IF NOT EXISTS recus_natifs_labo (
        client TEXT PRIMARY KEY NOT NULL REFERENCES intentions (client),
        session TEXT NOT NULL,
        tour TEXT NOT NULL,
        reponse TEXT NOT NULL UNIQUE,
        item TEXT NOT NULL,
        statut TEXT NOT NULL CHECK (statut IN ('completed', 'failed')),
        issue TEXT NOT NULL CHECK (issue IN ('complete', 'partielle')),
        motif TEXT NOT NULL CHECK (motif IN ('eos', 'word', 'limit')),
        tronque INTEGER NOT NULL CHECK (tronque IN (0, 1)),
        sceau BLOB NOT NULL CHECK (length(sceau) = 32),
        CHECK (issue = 'partielle' OR statut = 'completed'),
        UNIQUE (session, tour),
        UNIQUE (session, item)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS recu_natif_politique_compatible BEFORE INSERT ON recus_natifs_labo
      WHEN EXISTS (SELECT 1 FROM politiques_recu WHERE client = NEW.client AND politique = 'historique') BEGIN
        SELECT RAISE(ABORT, 'reçu natif refusé pour une intention historique');
      END;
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
      preuves_finales.empreinte, politiques_recu.politique
    FROM intentions LEFT JOIN preuves_finales ON preuves_finales.client = intentions.client
      LEFT JOIN politiques_recu ON politiques_recu.client = intentions.client
    WHERE intentions.session = ? AND intentions.tour = ?
    LIMIT 2
  `);
  const lirePolitique = db.prepare('SELECT politique FROM politiques_recu WHERE client = ?');
  const inscrirePolitique = db.prepare('INSERT INTO politiques_recu (client, politique, origine) VALUES (?, ?, ?)');

  // Dans une transaction : lit la politique fixée, ou fixe celle d’une ligne écrite par un binaire antérieur.
  function politiqueFixee(client) {
    const lue = lirePolitique.get(client)?.politique;
    if (lue) return lue;
    const heritee = politiqueHeritee(client);
    inscrirePolitique.run(client, heritee, 'migration');
    return heritee;
  }

  // Réservation : intention et politique sont inscrites dans la même transaction.
  function inscrireIntention(clientId, session, generation, empreinte) {
    reserverLigne.run(clientId, session, generation, empreinte);
    inscrirePolitique.run(clientId, politiqueOuverture, 'reservation');
  }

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
      const [{ client, generation, phase, statut_terminal: statut, empreinte, politique }] = lignes;
      if (phase !== 'terminee' || statut !== 'completed' || !uuid.test(client) || !uuid.test(generation) ||
          !(empreinte instanceof Uint8Array) || empreinte.length !== 32) return false;
      // Une intention stricte n’est jamais classée par une empreinte v1, même présente ou injectée.
      if (!finaleV1Admise(client, politique ?? politiqueHeritee(client))) return false;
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
      inscrireIntention(clientId, session, generation, empreinte);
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
      inscrireIntention(clientId, session, generation, hacher(session, texte));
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
      // La politique fixée à la réservation décide, pas le mode du registre qui reconcilie : une intention stricte
      // ou ambiguë est close avec son statut natif, sans preuve v1 ; son reçu natif reste joignable ensuite.
      if (politiqueFixee(ligne.client) !== 'historique' || !finaleConcordante(finale, tour)) return resultat;
      const { changes } = inscrireFinale.run(ligne.client, hacherFinale(finale, {
        session: ligne.session, client: ligne.client, generation: ligne.generation, tour: tour.id, statut: tour.status,
      }));
      return changes === 1 ? { ...resultat, finalePersistee: true } : resultat;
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

  const natif = preuveNativeStricteLabo && {
    recuParClient: db.prepare('SELECT sceau FROM recus_natifs_labo WHERE client = ?'),
    recuConcurrent: db.prepare(`
      SELECT 1 FROM recus_natifs_labo WHERE (session = ? AND tour = ?) OR reponse = ? OR (session = ? AND item = ?) LIMIT 1
    `),
    inscrire: db.prepare(`
      INSERT INTO recus_natifs_labo (client, session, tour, reponse, item, statut, issue, motif, tronque, sceau)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    lire: db.prepare(`
      SELECT recus.client, recus.reponse, recus.item, recus.statut, recus.issue, recus.motif, recus.tronque, recus.sceau,
        intentions.session, intentions.tour, intentions.generation, intentions.phase, intentions.statut_terminal,
        politiques_recu.politique
      FROM recus_natifs_labo AS recus JOIN intentions ON intentions.client = recus.client
        LEFT JOIN politiques_recu ON politiques_recu.client = recus.client
      WHERE recus.session = ? AND recus.tour = ?
      LIMIT 2
    `),
  };

  function scellerRecuNatif({ session, client, generation, tour, reponse, item, empreinte, statut, issue, motif, tronque }) {
    return createHmac('sha256', cle).update(JSON.stringify([
      'oxx/preuve-native', 2, session, client, generation, tour, reponse, item, empreinte, statut, issue, motif, tronque,
    ])).digest();
  }

  // Joint une preuve native v2 à une intention exacte, ouverte (départ attesté) ou close.
  // Ne modifie ni la phase de l’intention, ni l’admission, ni le drainage : transaction courte, sans attente.
  // Une preuve précise tardive d’un ancien tour clos peut être jointe après un autre tour : identifiants, état natif,
  // génération et empreinte doivent concorder, et aucun autre tour n’est modifié.
  // finAttestable vaut true uniquement pour l’issue complète, false pour l’issue partielle.
  function attesterPreuveNativeLabo({ clientId, generation, thread, preuve } = {}) {
    const lue = lirePreuveNative(preuve);
    if (!lue || typeof clientId !== 'string' || !uuid.test(clientId) ||
        typeof generation !== 'string' || !uuid.test(generation)) return { verdict: 'preuve_invalide' };
    if (!lue.concluante || lue.finAttestable !== (lue.issue === 'complete')) return { verdict: 'preuve_non_concluante' };
    return transaction(() => {
      const refus = (verdict) => ({ verdict });
      const ligne = lire.get(clientId);
      if (!ligne) return refus('intention_inconnue');
      if (ligne.generation !== generation) return refus('generation_invalide');
      if (politiqueFixee(clientId) === 'historique') return refus('politique_historique');
      if (ligne.phase === 'reservee' || ligne.tour !== lue.tourId || ligne.session !== lue.threadId ||
          lireClotureOrpheline.get(clientId)) return refus('tour_non_atteste');
      const tour = lireTourNatif(ligne, thread);
      if (!tour || tour.id !== lue.tourId ||
          (ligne.phase === 'terminee' && ligne.statut_terminal !== tour.status)) return refus('lecture_insuffisante');
      // lue.concluante est acquis ici : seul un reçu concluant peut désigner une finale sans phase.
      const message = messageNatifSelectionne(tour, lue.itemIdNatif);
      if (!message) return refus('lecture_insuffisante');
      const empreinte = empreinteMessageNatif(message.text);
      if (message.id !== lue.itemIdNatif || empreinte !== lue.empreinteMessage) return refus('message_discordant');
      if (!issueCoherente(lue, tour)) return refus('issue_incoherente');
      const recu = {
        session: ligne.session, client: clientId, generation, tour: tour.id, reponse: lue.reponseId, item: message.id,
        empreinte, statut: tour.status, issue: lue.issue, motif: lue.motifNatif.type, tronque: lue.motifNatif.truncated ? 1 : 0,
      };
      const sceau = scellerRecuNatif(recu);
      const existant = natif.recuParClient.get(clientId);
      if (existant) {
        return refus(timingSafeEqual(existant.sceau, sceau) ? 'preuve_deja_enregistree' : 'preuve_conflictuelle');
      }
      if (natif.recuConcurrent.get(recu.session, recu.tour, recu.reponse, recu.session, recu.item)) {
        return refus('preuve_conflictuelle');
      }
      natif.inscrire.run(clientId, recu.session, recu.tour, recu.reponse, recu.item, recu.statut, recu.issue,
        recu.motif, recu.tronque, sceau);
      return { verdict: 'preuve_enregistree', tour: recu.tour, itemId: recu.item, issue: recu.issue };
    });
  }

  // Classement émis du registre : seulement pour un tour clos par le registre avec le même statut,
  // le même item natif et le texte relu dont l’empreinte concorde avec le reçu scellé.
  function verifierPreuveNativeLabo({ session, tour, itemId, texte } = {}) {
    if (typeof session !== 'string' || !uuid.test(session) || typeof tour !== 'string' || !uuid.test(tour) ||
        typeof itemId !== 'string' || !idNatif.test(itemId) || typeof texte !== 'string' || !texte.trim() ||
        texte.length > longueurMaxMessageNatif) return null;
    try {
      const lignes = natif.lire.all(session, tour);
      if (lignes.length !== 1) return null;
      const [recu] = lignes;
      if (recu.session !== session || recu.tour !== tour ||
          recu.politique === 'historique' ||
          recu.phase !== 'terminee' || recu.statut_terminal !== recu.statut || recu.item !== itemId ||
          !uuid.test(recu.generation) || lireClotureOrpheline.get(recu.client) ||
          !(recu.sceau instanceof Uint8Array) || recu.sceau.length !== 32) return null;
      const attendu = scellerRecuNatif({ ...recu, session, tour, empreinte: empreinteMessageNatif(texte) });
      if (!timingSafeEqual(recu.sceau, attendu) || !issuesNatives.has(recu.issue)) return null;
      return Object.freeze({ issue: recu.issue });
    } catch {
      return null;
    }
  }

  return { reserver, ...(mandat && { reserverRecetteLabo }), attesterDepart, attesterFin, lireSessionEnAttente, lireDisponibilite, verifierHistorique,
    reconcilier, attesterDrainageLabo, cloreOrphelineLabo, verifierFinale,
    ...(natif && { attesterPreuveNativeLabo, verifierPreuveNativeLabo }), fermer: () => db.close() };
}
