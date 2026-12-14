// Sélection pure du message natif d’un tour, partagée par le registre (items relus par thread/read)
// et par le journal (lignes projetées en direct ou restaurées). Elle désigne au plus un message ;
// elle n’atteste rien : l’issue (complète ou partielle) vient toujours du reçu natif scellé et du statut du tour.
//
// Entrées : suite ordonnée de { type, id, phase, texte, source }, projetée par l’appelant.
//  - Message unique (éligibilité historique) : dernier item, phase absente ou final_answer.
//  - Plusieurs messages : le dernier item est un agentMessage explicitement final_answer, tous les autres
//    agentMessage sont explicitement commentary, aucun ne porte le texte final.
//  - Dans tous les cas : identifiants de message chaînes non vides et uniques parmi toutes les entrées,
//    textes de message chaînes, texte final non blanc.
// Tout autre cas (phase manquante ou inconnue parmi plusieurs messages, deux finales, texte égal, item après
// la finale, identifiant répété) ne désigne rien.
export function selectionnerMessageNatif(entrees) {
  if (!Array.isArray(entrees) || !entrees.length) return;
  const finale = entrees.at(-1);
  if (finale?.type !== 'agentMessage') return;
  const occurrences = new Map();
  for (const entree of entrees) {
    if (typeof entree?.id === 'string') occurrences.set(entree.id, (occurrences.get(entree.id) ?? 0) + 1);
  }
  const messages = entrees.filter((entree) => entree?.type === 'agentMessage');
  if (messages.some((message) => typeof message.id !== 'string' || !message.id ||
      occurrences.get(message.id) !== 1 || typeof message.texte !== 'string')) return;
  if (!finale.texte.trim()) return;
  if (messages.length === 1) {
    return finale.phase == null || finale.phase === 'final_answer' ? finale : undefined;
  }
  if (finale.phase !== 'final_answer') return;
  const texteFinal = finale.texte.trim();
  for (const message of messages) {
    if (message === finale) continue;
    if (message.phase !== 'commentary' || message.texte.trim() === texteFinal) return;
  }
  return finale;
}

// Projection d’un item natif relu (thread/read, itemsView full) vers une entrée de sélection.
export function projeterItemNatif(item) {
  return { type: item?.type, id: item?.id, phase: item?.phase, texte: item?.text, source: item };
}
