import { basename, dirname, isAbsolute } from 'node:path';
import { projeterItemNatif, selectionnerMessageNatif } from './selection-message-natif.mjs';

const statutsTerminaux = new Set(['completed', 'interrupted', 'failed']);
const outilsVisibles = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall']);

function identite(...parts) {
  return JSON.stringify(parts);
}

function identiteRpc(id) {
  return typeof id === 'string' || Number.isSafeInteger(id);
}

function questionsAChoix(questions) {
  if (!Array.isArray(questions) || !questions.length ||
      new Set(questions.map((q) => q?.id)).size !== questions.length) return null;
  for (const q of questions) {
    if (!q || typeof q.id !== 'string' || typeof q.question !== 'string' || q.isSecret ||
        !Array.isArray(q.options) || !q.options.length ||
        q.options.some((o) => typeof o?.label !== 'string' || !o.label.trim()) ||
        new Set(q.options.map((o) => o.label.normalize('NFKC').trim())).size !== q.options.length) return null;
  }
  return questions.map(({ id, header, question, options }) => ({ id, header, question,
    options: options.map(({ label, description }) => ({ label, description })) }));
}

function permissionPourFichier(params, fichier) {
  const { permissions, cwd } = params;
  const { fileSystem } = permissions ?? {};
  const [entree] = Array.isArray(fileSystem?.entries) ? fileSystem.entries : [];
  if (cwd !== dirname(fichier) || !permissions || Object.keys(permissions).length !== 2 ||
      permissions.network !== null || !fileSystem || Object.keys(fileSystem).length !== 3 ||
      fileSystem.read !== null || !Array.isArray(fileSystem.write) || fileSystem.write.length !== 1 ||
      fileSystem.write[0] !== fichier || fileSystem.entries?.length !== 1 || !entree ||
      Object.keys(entree).length !== 2 || entree.access !== 'write' || entree.path?.type !== 'path' ||
      entree.path.path !== fichier || Object.keys(entree.path).length !== 2) return;
  return { network: null, fileSystem: { read: null, write: [fichier],
    entries: [{ path: { type: 'path', path: fichier }, access: 'write' }] } };
}

// Une instance représente une session du pont et une seule incarnation de l’app-server.
export function creerJournalConversation(session, epoque, profondeur = 512, {
  attesterFinalesLocales = false, preuveFinaleDurable = false, fichierEcrivable, refuserModification,
  preuveNativeStricte = false, verifierPreuveNative,
} = {}) {
  if (typeof session !== 'string' || !session || typeof epoque !== 'string' || !epoque ||
      !Number.isSafeInteger(profondeur) || profondeur < 1) {
    throw new TypeError('Session, époque et profondeur positive requises.');
  }
  // Voie de laboratoire : seule une vérification émise du registre classe une réponse native.
  if (typeof preuveNativeStricte !== 'boolean' ||
      (preuveNativeStricte && (typeof verifierPreuveNative !== 'function' || attesterFinalesLocales || preuveFinaleDurable)) ||
      (!preuveNativeStricte && verifierPreuveNative !== undefined)) {
    throw new TypeError('La preuve native stricte exige son seul vérificateur de registre, sans attestation locale.');
  }
  if (fichierEcrivable !== undefined && (typeof fichierEcrivable !== 'string' || !isAbsolute(fichierEcrivable))) {
    throw new TypeError('Le fichier autorisable doit avoir un chemin absolu.');
  }
  const lignes = new Map();
  const toursClos = new Set();
  const demandes = new Map();
  const permissions = new Map();
  const activitesLocales = new Map();
  const ancragesConfirmations = new Map();
  const historique = [];
  let curseur = 0;
  let ferme = false;
  let tourActif = null;
  let moteurArrete = false;
  let historiqueReconstruit = false;

  function publier(cle, ligne) {
    const position = lignes.get(cle)?.position ?? curseur + 1;
    const version = { ...ligne, cle, position, revision: ++curseur };
    lignes.set(cle, version);
    historique.push(version);
    if (historique.length > profondeur) historique.shift();
  }

  function noterItem(tour, item, termine, heure, recapitulatif = false) {
    if (typeof item?.id !== 'string') return;
    const cle = identite(tour, item.id);
    const ancienne = lignes.get(cle);
    if (ancienne?.etat === 'termine' && !recapitulatif) return;
    const ligne = { tour, heure: ancienne?.heure ?? heure, etat: termine ? 'termine' : 'en_cours' };
    if (item.type === 'agentMessage' || item.type === 'userMessage') {
      const texte = item.type === 'agentMessage' ? item.text : item.content
        ?.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n');
      if (recapitulatif && ancienne?.etat === 'termine' && typeof texte !== 'string') return;
      const clientId = typeof item.clientId === 'string' ? item.clientId : ancienne?.clientId;
      publier(cle, { ...ligne, type: item.type, texte: typeof texte === 'string' ? texte : ancienne?.texte ?? '',
        ...(item.type === 'userMessage' && clientId ? { clientId } : {}),
        phase: item.phase ?? ancienne?.phase ?? null,
        etat: item.type === 'agentMessage' && termine && typeof texte !== 'string' ? 'partiel' : ligne.etat });
    } else if (outilsVisibles.has(item.type)) {
      publier(cle, { ...ligne, type: item.type, titre: item.command ?? item.tool ?? ancienne?.titre ?? item.type,
        texte: item.aggregatedOutput ?? ancienne?.texte ?? '', code: item.exitCode ?? null });
    }
  }

  function observerActivite(tour, method, params, id) {
    const activite = activitesLocales.get(tour);
    if (!activite || (!method.startsWith('item/') && !identiteRpc(id))) return;
    activite.dernier = undefined;
    if (identiteRpc(id)) activite.demandes.add(id);
    const { item } = params;
    if (typeof params.itemId === 'string' && /(?:\/delta|Delta)$/u.test(method)) activite.enCours.add(params.itemId);
    if (typeof item?.id !== 'string') return;
    if (method === 'item/started') activite.enCours.add(item.id);
    if (method !== 'item/completed') return;
    activite.enCours.delete(item.id);
    const precedente = lignes.get(identite(tour, item.id));
    if (precedente?.type === 'agentMessage' && precedente.etat === 'termine' &&
        (item.type !== 'agentMessage' || precedente.texte !== item.text || precedente.phase !== (item.phase ?? null))) {
      activite.incoherente = true;
    }
    if (item.type === 'agentMessage' && item.phase == null && typeof item.text === 'string' && item.text.trim()) {
      activite.dernier = item.id;
    }
  }

  function retrouverFinaleLocale(tour, recapitulatif) {
    const activite = activitesLocales.get(tour);
    activitesLocales.delete(tour);
    if (!activite?.dernier || activite.incoherente || activite.enCours.size || activite.demandes.size ||
        recapitulatif.status !== 'completed' || recapitulatif.error != null ||
        recapitulatif.itemsView !== 'summary' || !Array.isArray(recapitulatif.items) || recapitulatif.items.length !== 1) return;
    // Dans le protocole 0.174, le résumé terminal contient le dernier message
    // assistant retenu par l’app-server. Le recouper avant de rejouer ses items.
    const [item] = recapitulatif.items;
    const cle = identite(tour, activite.dernier);
    const ligne = lignes.get(cle);
    if (item?.id === activite.dernier && item.type === 'agentMessage' && item.phase == null &&
        ligne?.type === 'agentMessage' && ligne.etat === 'termine' && ligne.phase === null &&
        typeof item.text === 'string' && item.text.trim() && item.text === ligne.texte) return cle;
  }

  function candidatFinale(dernier, itemId) {
    const cle = identite(dernier.tour, itemId);
    return {
      tour: dernier.tour, itemId, texte: dernier.texte,
      publier() {
        if (ferme || lignes.get(cle) !== dernier) return false;
        publier(cle, { ...dernier, finaleAttestee: true, preuveFinale: 'resume_app_server' });
        return true;
      },
    };
  }

  // Transition commune au direct et à la restauration : le texte reste affiché tel quel,
  // seul le classement natif (complète ou partielle) s’y ajoute après vérification par le registre.
  // La sélection porte sur toutes les lignes du tour, dans l’ordre de la vue (confirmations comprises) :
  // la ligne classée doit être la dernière, avec la même règle que le registre sur les items relus.
  // La désignation d’une finale sans phase n’ouvre que la sélection : le classement exige ensuite le reçu scellé
  // du registre pour ce même item et ce même texte, sinon rien n’est publié.
  function classerNatif(tour, itemId, attendue) {
    const cle = identite(tour, itemId);
    const ligne = lignes.get(cle);
    const lignesTour = [];
    for (const [cleAutre, autre] of lignes) {
      if (autre.tour === tour) {
        lignesTour.push({ type: autre.type, id: cleAutre, phase: autre.phase, texte: autre.texte, source: autre });
      }
    }
    if (!ligne || selectionnerMessageNatif(lignesTour, { itemDesigne: cle })?.source !== ligne) {
      return { verdict: 'message_indisponible' };
    }
    let issue;
    try { issue = verifierPreuveNative({ session, tour, itemId, texte: ligne.texte })?.issue; }
    catch { issue = undefined; }
    const statutAdmis = issue === 'complete' ? ligne.statutTour === 'completed'
      : issue === 'partielle' && ['completed', 'failed'].includes(ligne.statutTour);
    if (!statutAdmis || (attendue !== undefined && attendue !== issue)) return { verdict: 'preuve_absente' };
    if (ligne.classementNatif === issue) return { verdict: 'deja_classee', issue };
    if (ligne.classementNatif) return { verdict: 'classement_conflictuel' };
    publier(cle, { ...ligne, classementNatif: issue, finaleAttestee: issue === 'complete',
      preuveFinale: 'reponse_native_v2' });
    return { verdict: 'classee', issue };
  }

  // Le pont appelle cette méthode après attestation de fin et jonction du reçu natif par le registre.
  function classerReponseNative({ session: vue, epoque: source, tour, itemId, issue } = {}) {
    if (ferme || vue !== session || source !== epoque) return { verdict: 'contexte_invalide' };
    if (typeof tour !== 'string' || typeof itemId !== 'string' || !['complete', 'partielle'].includes(issue)) {
      return { verdict: 'classement_invalide' };
    }
    if (!toursClos.has(tour)) return { verdict: 'tour_ouvert' };
    return classerNatif(tour, itemId, issue);
  }

  function noterConfirmation(tour, heure, id, questions, permission) {
    if (demandes.has(id)) {
      const cle = demandes.get(id);
      const ancienne = lignes.get(cle);
      if (ancienne?.etat === 'attente' &&
          (ancienne.tour !== tour || JSON.stringify(ancienne.questions) !== JSON.stringify(questions) ||
            Boolean(permissions.get(cle)) !== Boolean(permission))) {
        publier(cle, { ...ancienne, etat: 'expiree' });
        permissions.delete(cle);
      }
      return;
    }
    if (!questions) return;
    const cle = identite('confirmation', id);
    demandes.set(id, cle);
    if (permission) permissions.set(cle, permission);
    publier(cle, { tour, heure, type: 'confirmation', id, questions, etat: 'attente',
      ...(permission && { permission: 'ecriture' }) });
  }

  async function envoyerDecision(cle, ligne, trame, envoyer, preparerRemise) {
    publier(cle, { ...ligne, etat: 'envoi' });
    let remise;
    let capaciteUtilisee = false;
    let terminePreparation = false;
    const refuserAvantRemise = () => {
      const etat = lignes.get(cle);
      if (etat?.etat === 'envoi') publier(cle, { ...etat, etat: 'expiree' });
      permissions.delete(cle);
      return { verdict: 'envoi_refuse' };
    };
    try {
      if (!preparerRemise) await envoyer(trame);
      else {
        try {
          await preparerRemise((autoriser) => {
            if (terminePreparation || capaciteUtilisee || ferme || lignes.get(cle)?.etat !== 'envoi') return false;
            capaciteUtilisee = true;
            if (autoriser() !== true) return false;
            try { remise = Promise.resolve(envoyer(trame)); }
            catch (erreur) { remise = Promise.reject(erreur); }
            remise.catch(() => {});
            return true;
          });
        } finally { terminePreparation = true; }
        if (!remise) return refuserAvantRemise();
        await remise;
      }
    } catch {
      if (preparerRemise && !remise) return refuserAvantRemise();
      const etat = lignes.get(cle);
      if (etat?.etat === 'envoi') publier(cle, { ...etat, etat: 'envoi_incertain' });
      return { verdict: 'envoi_incertain' };
    }
    return { verdict: 'envoyee' };
  }

  function recevoir({ method, params, id, emittedAtMs } = {}, source) {
    if (ferme || source !== epoque || params?.threadId !== session) return;
    const tour = params.turnId ?? params.turn?.id;
    if (method === 'serverRequest/resolved') {
      if (!identiteRpc(params.requestId)) return;
      for (const activite of activitesLocales.values()) {
        if (activite.demandes.delete(params.requestId)) activite.dernier = undefined;
      }
      if (!demandes.has(params.requestId)) demandes.set(params.requestId, null);
      const cle = demandes.get(params.requestId);
      const ligne = lignes.get(cle);
      if (ligne && (['attente', 'envoi', 'envoi_incertain'].includes(ligne.etat) ||
          ligne.refusAutomatique === 'fileChange' && ligne.etat === 'expiree')) {
        publier(cle, { ...ligne, etat: 'resolue' });
        permissions.delete(cle);
      }
      return;
    }
    if (typeof tour !== 'string') {
      if (typeof method === 'string' && identiteRpc(id) && tourActif) observerActivite(tourActif.id, method, params, id);
      return;
    }
    if (toursClos.has(tour)) return;
    const heure = params.startedAtMs ?? emittedAtMs ?? null;
    if (method === 'turn/started') {
      tourActif = { id: tour, statut: 'en_cours' };
      if (attesterFinalesLocales && !activitesLocales.has(tour)) {
        activitesLocales.set(tour, { dernier: undefined, incoherente: false, enCours: new Set(), demandes: new Set() });
      }
    } else if (method === 'item/started' || method === 'item/completed') {
      observerActivite(tour, method, params, id);
      noterItem(tour, params.item, method === 'item/completed', heure);
    } else if (method === 'item/agentMessage/delta' || method === 'item/commandExecution/outputDelta') {
      observerActivite(tour, method, params, id);
      const cle = identite(tour, params.itemId);
      const ancienne = lignes.get(cle);
      if (typeof params.itemId !== 'string' || typeof params.delta !== 'string' || ancienne?.etat === 'termine') return;
      const type = method === 'item/agentMessage/delta' ? 'agentMessage' : 'commandExecution';
      publier(cle, { ...(ancienne ?? { type, tour, heure, etat: 'en_cours' }),
        texte: (ancienne?.texte ?? '') + params.delta });
    } else if (method === 'item/tool/requestUserInput') {
      observerActivite(tour, method, params, id);
      if (!identiteRpc(id)) return;
      noterConfirmation(tour, heure, id, questionsAChoix(params.questions));
    } else if (method === 'item/permissions/requestApproval' && fichierEcrivable && identiteRpc(id)) {
      observerActivite(tour, method, params, id);
      const permission = tourActif?.id === tour ? permissionPourFichier(params, fichierEcrivable) : undefined;
      if (!permission) {
        if (!demandes.has(id)) {
          demandes.set(id, null);
          return { verdict: 'permission_refusee' };
        }
        noterConfirmation(tour, heure, id);
        return;
      }
      noterConfirmation(tour, heure, id, [{ id: 'ecriture', header: 'Permission d’écriture',
        question: `Autoriser l’écriture dans « ${basename(fichierEcrivable)} » pour ce tour ?`,
        options: [{ label: 'Autoriser' }, { label: 'Refuser' }] }], permission);
    } else if (method === 'item/fileChange/requestApproval' && refuserModification) {
      if (tourActif?.id !== tour || !identiteRpc(id) || demandes.has(id) ||
          typeof params.itemId !== 'string' || !params.itemId) return;
      observerActivite(tour, method, params, id);
      // Cette demande d’escalade ne contient pas la liste des fichiers à autoriser.
      const cle = identite('confirmation', id);
      demandes.set(id, cle);
      void envoyerDecision(cle, { type: 'confirmation', id, tour, heure, itemId: params.itemId,
        refusAutomatique: 'fileChange', questions: [],
        texte: 'Autorisation supplémentaire de modification de fichiers refusée automatiquement.' },
      { id, result: { decision: 'decline' } }, (trame) => refuserModification(tour, trame));
    } else if (method === 'turn/completed' && statutsTerminaux.has(params.turn?.status)) {
      const finaleLocale = retrouverFinaleLocale(tour, params.turn);
      toursClos.add(tour);
      if (tourActif?.id === tour) tourActif = null;
      if (params.turn.status === 'completed') {
        for (const item of params.turn.items ?? []) noterItem(tour, item, true, heure, true);
      }
      for (const [cle, ligne] of lignes) {
        if (ligne.tour !== tour) continue;
        permissions.delete(cle);
        const etat = ['termine', 'resolue'].includes(ligne.etat) ? ligne.etat :
          ligne.type === 'confirmation' ? 'expiree' :
            params.turn.status === 'completed' ? 'partiel' : params.turn.status;
        const preuveDirecte = cle === finaleLocale && !preuveFinaleDurable;
        // En voie stricte, la phase app-server ne suffit jamais : le classement natif viendra du registre.
        const phaseFinale = ligne.phase === 'final_answer' && !preuveNativeStricte;
        const finaleAttestee = ligne.type === 'agentMessage' && (phaseFinale || preuveDirecte) &&
          etat === 'termine' && params.turn.status === 'completed' && ligne.texte.length > 0;
        publier(cle, { ...ligne, etat, statutTour: params.turn.status, finaleAttestee,
          ...(preuveDirecte && { preuveFinale: 'resume_app_server' }) });
      }
      if (finaleLocale && preuveFinaleDurable) {
        return candidatFinale(lignes.get(finaleLocale), params.turn.items[0].id);
      }
    } else if (typeof method === 'string') {
      observerActivite(tour, method, params, id);
    }
  }

  function lire({ session: vue, epoque: source, apres } = {}) {
    if (vue !== session) return { verdict: 'session_invalide' };
    const reprendre = source === epoque && Number.isSafeInteger(apres) &&
      apres >= (historique[0]?.revision ?? 1) - 1 && apres <= curseur;
    const elements = reprendre ? historique.filter((ligne) => ligne.revision > apres) : [...lignes.values()];
    return structuredClone({ verdict: reprendre ? 'reprise' : 'instantane', epoque, curseur, tourActif, elements,
      ...(moteurArrete ? { moteurArrete } : {}),
      ...(historiqueReconstruit ? { historiqueReconstruit } : {}) });
  }

  function restaurer({ id, tours } = {}, verifierFinale) {
    if (ferme || tourActif || curseur || toursClos.size || demandes.size || historiqueReconstruit ||
        id !== session || !Array.isArray(tours) ||
        new Set(tours.map((tour) => tour?.id)).size !== tours.length ||
        tours.some((tour) => typeof tour?.id !== 'string' || !statutsTerminaux.has(tour.status) ||
          tour.itemsView !== 'full' || !Array.isArray(tour.items))) {
      throw new Error('Un journal vierge et les tours terminés complets de sa session sont requis.');
    }
    for (const tour of tours) {
      for (const item of tour.items) {
        const heure = item?.startedAtMs ?? (Number.isFinite(tour.startedAt) ? tour.startedAt * 1000 : null);
        const termine = tour.status === 'completed' || item?.type === 'userMessage' ||
          Number.isFinite(item?.completedAtMs);
        noterItem(tour.id, item, termine, heure);
      }
      recevoir({ method: 'turn/completed', params: { threadId: session, turn: { ...tour, items: [] } } }, epoque);
      if (tour.status === 'interrupted') {
        // Réserve une position dans la vue, entre les positions entières du journal natif.
        ancragesConfirmations.set(tour.id, Object.freeze({ tour: tour.id, position: curseur + 0.5, revision: curseur }));
      }
      let classeeNative = false;
      if (preuveNativeStricte && (tour.status === 'completed' || tour.status === 'failed')) {
        // Même sélection que le registre sur les items relus, puis sur les lignes reconstruites. Le dernier item
        // n’est qu’un candidat : seul le reçu scellé du registre pour cet item et ce texte le classe.
        const message = selectionnerMessageNatif(tour.items.map(projeterItemNatif),
          { itemDesigne: tour.items.at(-1)?.id })?.source;
        classeeNative = Boolean(message) && classerNatif(tour.id, message.id).verdict === 'classee';
      }
      // Les preuves historiques (v1) restent lisibles, y compris dans un journal strict.
      if (!classeeNative && (preuveFinaleDurable || preuveNativeStricte) && typeof verifierFinale === 'function' &&
          tour.status === 'completed' && tour.error == null) {
        const dernier = tour.items.at(-1);
        if (dernier?.type === 'agentMessage' && dernier.phase == null && typeof dernier.text === 'string' &&
            dernier.text.trim() && typeof dernier.id === 'string' &&
            tour.items.filter((item) => item?.id === dernier.id).length === 1 &&
            !tour.items.some((item) => item?.type === 'agentMessage' && item.phase === 'final_answer') &&
            verifierFinale({ tour: tour.id, itemId: dernier.id, texte: dernier.text })) {
          const cle = identite(tour.id, dernier.id);
          publier(cle, { ...lignes.get(cle), finaleAttestee: true, preuveFinale: 'resume_app_server_persistant' });
        }
      }
    }
    historiqueReconstruit = true;
  }

  function ancrageConfirmationRestauree(tour) {
    if (ferme) return;
    if (tour !== undefined) return ancragesConfirmations.get(tour);
    if (ancragesConfirmations.size === 1) return ancragesConfirmations.values().next().value;
  }

  async function repondre({ session: vue, epoque: source, tour, id, choix } = {}, envoyer, preparerRemise) {
    if (ferme || vue !== session || source !== epoque) return { verdict: 'contexte_invalide' };
    if (typeof envoyer !== 'function') throw new TypeError('Transport de réponse requis.');
    if (preparerRemise !== undefined && typeof preparerRemise !== 'function') {
      throw new TypeError('Préparation de remise invalide.');
    }
    const cle = demandes.get(id);
    const ligne = lignes.get(cle);
    if (!ligne || ligne.tour !== tour || ligne.etat !== 'attente') return { verdict: 'demande_indisponible' };
    if (!choix || typeof choix !== 'object' || Array.isArray(choix) || Object.keys(choix).length !== ligne.questions.length ||
        ligne.questions.some((q) => !Object.hasOwn(choix, q.id) || !q.options.some((o) => o.label === choix[q.id]))) {
      return { verdict: 'choix_invalide' };
    }
    const permission = permissions.get(cle);
    const result = permission
      ? { permissions: choix.ecriture === 'Autoriser' ? permission : {}, scope: 'turn' }
      : { answers: Object.fromEntries(ligne.questions.map(({ id: question }) =>
        [question, { answers: [choix[question]] }])) };
    return envoyerDecision(cle, ligne, { id, result }, envoyer, preparerRemise);
  }

  function clore({ moteurArrete: panne = false } = {}) {
    if (ferme) return;
    ferme = true;
    ancragesConfirmations.clear();
    activitesLocales.clear();
    permissions.clear();
    moteurArrete = panne;
    const tourInterrompu = tourActif?.id;
    tourActif = null;
    for (const [cle, ligne] of lignes) {
      if (ligne.type === 'confirmation' && ['attente', 'envoi', 'envoi_incertain'].includes(ligne.etat)) {
        const statutTour = panne && ligne.tour === tourInterrompu ? 'interrupted' : ligne.statutTour;
        publier(cle, { ...ligne, etat: 'expiree', ...(statutTour ? { statutTour } : {}) });
      } else if (panne && ligne.tour === tourInterrompu && ligne.etat === 'en_cours') {
        publier(cle, { ...ligne, etat: 'interrupted', statutTour: 'interrupted' });
      }
    }
  }

  return { recevoir, lire, repondre, clore, restaurer, ancrageConfirmationRestauree,
    ...(preuveNativeStricte && { classerReponseNative }) };
}
