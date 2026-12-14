import assert from 'node:assert/strict';
import { test } from 'node:test';
import { creerJournalConversation } from '../server/journal-conversation.mjs';

const session = 'session-synthetique';
const epoque = 'app-1';
const tour = 'tour-1';

function emettre(journal, method, params) {
  journal.recevoir({ method, params: { threadId: session, turnId: tour, ...params } }, epoque);
}

// Plafond de génération. b13083 renvoie `response.completed` à 24/24 jetons. Le budget déclaré et
// `usage.output_tokens` restent dans le flux Responses du relais. Aucun événement app-server reçu par
// le journal ne les porte. Ces faits amont servent uniquement d'oracle au test.
const budgetDeclare = 24;
const amonts = {
  complete: { texte: 'Réponse close avant la limite.', statut: 'completed', jetons: 9 },
  plafonnee: { texte: 'Réponse coupée au plafond de vingt-quatre', statut: 'completed', jetons: 24 },
};
const limiteRespectee = ({ statut, jetons }) =>
  statut === 'completed' && Number.isSafeInteger(jetons) && jetons < budgetDeclare;
// Options de demo-web-codex.mjs:596 en mode --service et --qwen4-labo.
const optionsService = { attesterFinalesLocales: true, preuveFinaleDurable: true };

function jouerTourQwen(journal, { texte }, phase = null) {
  const item = { id: 'm', type: 'agentMessage', phase, text: texte };
  emettre(journal, 'turn/started', { turn: { id: tour } });
  emettre(journal, 'item/agentMessage/delta', { itemId: item.id, delta: texte });
  emettre(journal, 'item/completed', { item });
  return journal.recevoir({ method: 'turn/completed', params: { threadId: session, turnId: tour,
    turn: { id: tour, status: 'completed', itemsView: 'summary', items: [item] } } }, epoque);
}

test('une réponse plafonnée annoncée completed reste un texte partiel et jamais une finale attestée', async (t) => {
  const voies = [
    ['live, attestation directe', { attesterFinalesLocales: true },
      (journal, amont) => { jouerTourQwen(journal, amont); }, 'resume_app_server'],
    // Reproduit demo-web-codex.mjs:322-327. finaleConcordante (registre-intentions.mjs:32-40) ne reçoit
    // aucun budget et persiste donc toute candidate concordante, puis le pont la publie.
    ['live, preuve durable du service', optionsService,
      (journal, amont) => { jouerTourQwen(journal, amont)?.publier(); }, 'resume_app_server'],
    ['live, phase final_answer en service', optionsService,
      (journal, amont) => { jouerTourQwen(journal, amont, 'final_answer'); }, undefined],
    // Reproduit demo-web-codex.mjs:607-610. verifierFinale reconnaît l'empreinte que le registre a
    // persistée pour la candidate concordante, plafonnée ou non.
    ['restaurée depuis le registre', optionsService, (journal, amont) => {
      journal.restaurer({ id: session, tours: [{ id: tour, status: 'completed', itemsView: 'full', items: [
        { id: 'u', type: 'userMessage', content: [{ type: 'text', text: 'Question synthétique' }] },
        { id: 'm', type: 'agentMessage', phase: null, text: amont.texte },
      ] }] }, () => true);
    }, 'resume_app_server_persistant'],
  ];
  for (const [voie, options, jouer, preuve] of voies) {
    for (const [cas, amont] of Object.entries(amonts)) {
      await t.test(`${voie} · ${cas}`, () => {
        const journal = creerJournalConversation(session, epoque, 512, options);
        jouer(journal, amont);
        const message = journal.lire({ session }).elements.find((element) => element.type === 'agentMessage');
        assert.equal(message.texte, amont.texte);
        assert.equal(message.statutTour, 'completed');
        if (limiteRespectee(amont)) {
          assert.equal(message.finaleAttestee, true);
          assert.equal(message.preuveFinale, preuve);
        } else {
          assert.equal(message.finaleAttestee, false, `plafond ${amont.jetons}/${budgetDeclare} attesté comme finale`);
          assert.equal(message.preuveFinale, undefined);
        }
      });
    }
  }
});
