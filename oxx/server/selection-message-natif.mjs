// Sélection pure du message natif d’un tour, partagée par le registre (items relus par thread/read)
// et par le journal (lignes projetées en direct ou restaurées). Elle désigne au plus un message ;
// elle n’atteste rien : l’issue (complète ou partielle) vient toujours du reçu natif scellé et du statut du tour.
//
// Entrées : suite ordonnée de { type, id, phase, texte, source }, projetée par l’appelant.
//  - Message unique (éligibilité historique) : dernier item, phase absente ou final_answer.
//  - Plusieurs messages : le dernier item est la finale, tous les autres agentMessage sont explicitement
//    commentary et aucun ne porte le texte final. La finale est :
//      * soit explicitement final_answer ;
//      * soit sans phase (absente ou nulle, forme relue sur l’app-server 0.174 après un appel MCP), à la double
//        condition que l’item qui la précède immédiatement soit un mcpToolCall et que l’appelant fournisse
//        `itemDesigne` égal à son identifiant. `itemDesigne` doit provenir d’un reçu natif concluant (registre) ou
//        d’un classement que le registre vérifie ensuite sur son reçu scellé (journal) : ni la position, ni le
//        texte, ni la phase ne suffisent seuls.
//  - Dans tous les cas : identifiants chaînes uniques parmi toutes les entrées (un appel rejoué sous le même
//    identifiant est refusé), identifiants de message non vides, textes de message chaînes, texte final non blanc.
// Tout autre cas (phase manquante ou inconnue d’un commentaire, deux finales, texte égal, item après la finale,
// finale sans phase non désignée ou sans appel MCP qui la précède, identifiant répété) ne désigne rien.
export function selectionnerMessageNatif(entrees, options) {
  if (!Array.isArray(entrees) || !entrees.length) return;
  const finale = entrees.at(-1);
  if (finale?.type !== 'agentMessage') return;
  const occurrences = new Map();
  for (const entree of entrees) {
    if (typeof entree?.id === 'string') occurrences.set(entree.id, (occurrences.get(entree.id) ?? 0) + 1);
  }
  for (const total of occurrences.values()) if (total !== 1) return;
  const messages = entrees.filter((entree) => entree?.type === 'agentMessage');
  if (messages.some((message) => typeof message.id !== 'string' || !message.id ||
      typeof message.texte !== 'string')) return;
  if (!finale.texte.trim()) return;
  if (messages.length === 1) {
    return finale.phase == null || finale.phase === 'final_answer' ? finale : undefined;
  }
  const itemDesigne = options?.itemDesigne;
  const finaleExplicite = finale.phase === 'final_answer';
  const finaleDesignee = finale.phase == null && typeof itemDesigne === 'string' && itemDesigne === finale.id &&
    entrees.at(-2)?.type === 'mcpToolCall';
  if (!finaleExplicite && !finaleDesignee) return;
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
