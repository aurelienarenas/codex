import assert from 'node:assert/strict';
import { test } from 'node:test';
import { creerJournalConversation } from './journal-conversation.mjs';

const session = 'session-synthetique';
const epoque = 'app-1';
const tour = 'tour-1';
const options = [{ label: 'Oui', description: 'Autoriser la remise fictive' }, { label: 'Annuler' }];
const demande = [{ id: 'remise', question: 'Effectuer la remise fictive ?', options }];
const choix = { session, epoque, tour, id: 0, choix: { remise: 'Annuler' } };

function emettre(journal, method, params, extra) {
  journal.recevoir({ ...extra, method, params: { threadId: session, turnId: tour, ...params } },
    extra?.source ?? epoque);
}

function confirmer(journal, questions = demande) {
  emettre(journal, 'item/tool/requestUserInput', { questions }, { id: 0, emittedAtMs: 200 });
}

test('la reconstruction exige un historique complet de la bonne session et n’importe aucune confirmation', async () => {
  const journal = creerJournalConversation(session, epoque);
  const premier = { id: 'premier', status: 'completed', itemsView: 'full', items: [
    { type: 'agentMessage', id: 'historique', text: 'Repère archivé.', startedAtMs: 300 },
    { type: 'confirmation', id: 0, questions: demande, etat: 'resolue' },
  ] };
  const second = { id: tour, status: 'interrupted', itemsView: 'full', items: [
    { type: 'userMessage', id: 'message', content: [{ type: 'text', text: 'Continuer.' }], startedAtMs: 100 },
  ] };
  assert.throws(() => journal.restaurer({ id: 'autre', tours: [premier, second] }), /session/u);
  assert.throws(() => journal.restaurer({ id: session, tours: [premier, { ...second, itemsView: 'notLoaded' }] }),
    /complets/u);
  assert.deepEqual(journal.lire({ session }).elements, []);
  journal.restaurer({ id: session, tours: [premier, second] });
  confirmer(journal);
  assert.equal((await journal.repondre(choix, assert.fail)).verdict, 'demande_indisponible');
  const vue = journal.lire({ session });
  assert.equal(vue.historiqueReconstruit, true);
  assert.equal(vue.tourActif, null);
  assert.deepEqual(vue.elements.map(({ tour, texte, statutTour }) => [tour, texte, statutTour]), [
    ['premier', 'Repère archivé.', 'completed'], [tour, 'Continuer.', 'interrupted'],
  ]);
  assert.throws(() => journal.restaurer({ id: session, tours: [premier, second] }), /vierge/u);
});

test('les commandes et la confirmation gardent leur position avant la finale malgré un horodatage tardif', () => {
  const journal = creerJournalConversation(session, epoque);
  emettre(journal, 'item/started', { item: { id: 'commande', type: 'commandExecution', command: 'Affichage fictif' } },
    { emittedAtMs: 100 });
  confirmer(journal);
  emettre(journal, 'item/agentMessage/delta', { itemId: 'message', delta: 'Prêt.' }, { emittedAtMs: 250 });
  emettre(journal, 'item/commandExecution/outputDelta', { itemId: 'commande', delta: 'ok' }, { emittedAtMs: 260 });
  emettre(journal, 'item/completed', { item: { id: 'commande', type: 'commandExecution', exitCode: 0 } },
    { emittedAtMs: 270 });
  emettre(journal, 'item/completed', { item: { id: 'message', type: 'agentMessage', text: 'Prêt.' } },
    { emittedAtMs: 280 });
  const { elements } = journal.lire({ session });
  assert.deepEqual(elements.map((e) => [e.type, e.position, e.heure]), [
    ['commandExecution', 1, 100], ['confirmation', 2, 200], ['agentMessage', 3, 250],
  ]);
  assert.equal(elements[0].texte, 'ok');
  assert.equal(elements[0].titre, 'Affichage fictif');
  assert.equal(elements[2].texte, 'Prêt.');
});

test('une confirmation ne peut être envoyée qu’une fois et reste liée à la session, au tour et à l’époque', async () => {
  const journal = creerJournalConversation(session, epoque);
  confirmer(journal);
  const recus = [];
  const envoyer = (frame) => recus.push(frame);
  assert.equal((await journal.repondre({ ...choix, session: 'autre' }, envoyer)).verdict, 'contexte_invalide');
  assert.equal((await journal.repondre({ ...choix, epoque: 'app-0' }, envoyer)).verdict, 'contexte_invalide');
  assert.equal((await journal.repondre({ ...choix, tour: 'autre' }, envoyer)).verdict, 'demande_indisponible');
  assert.equal((await journal.repondre({ ...choix, choix: { remise: 'Inconnu' } }, envoyer)).verdict, 'choix_invalide');
  const verdicts = await Promise.all([journal.repondre(choix, envoyer), journal.repondre(choix, envoyer)]);
  assert.deepEqual(verdicts.map((v) => v.verdict), ['envoyee', 'demande_indisponible']);
  assert.deepEqual(recus, [{ id: 0, result: { answers: { remise: { answers: ['Annuler'] } } } }]);
  assert.equal(journal.lire({ session }).elements[0].etat, 'envoi');
  emettre(journal, 'serverRequest/resolved', { requestId: 0, threadId: 'autre' });
  assert.equal(journal.lire({ session }).elements[0].etat, 'envoi');
  emettre(journal, 'serverRequest/resolved', { requestId: 0 });
  assert.equal(journal.lire({ session }).elements[0].etat, 'resolue');
});

test('la reconnexion par curseur donne les nouvelles versions et revient à un instantané après expiration', () => {
  const journal = creerJournalConversation(session, epoque, 2);
  confirmer(journal);
  const initial = journal.lire({ session });
  assert.equal(initial.elements[0].etat, 'attente');
  emettre(journal, 'item/agentMessage/delta', { itemId: 'message', delta: 'ok' });
  emettre(journal, 'item/agentMessage/delta', { itemId: 'message', delta: 'ok' });
  const { verdict, elements, curseur } = journal.lire({ session, epoque, apres: initial.curseur });
  assert.equal(verdict, 'reprise');
  assert.deepEqual(elements.map((e) => [e.position, e.texte]), [[2, 'ok'], [2, 'okok']]);
  assert.equal(journal.lire({ session, epoque, apres: 0 }).verdict, 'instantane');
  assert.equal(journal.lire({ session, epoque: 'ancien', apres: curseur }).verdict, 'instantane');
  assert.deepEqual(journal.lire({ session, epoque, apres: curseur }).elements, []);
  assert.equal(journal.lire({ session: 'autre' }).verdict, 'session_invalide');
  assert.equal(journal.lire({ session }).elements[0].etat, 'attente');
});

test('un envoi d’issue incertaine ne peut pas être rejoué et expire à la fin du tour', async () => {
  const journal = creerJournalConversation(session, epoque);
  confirmer(journal);
  const resultat = await journal.repondre(choix, async () => { throw new Error('transport perdu'); });
  assert.equal(resultat.verdict, 'envoi_incertain');
  assert.equal((await journal.repondre(choix, assert.fail)).verdict, 'demande_indisponible');
  emettre(journal, 'turn/completed', { turn: { id: tour, status: 'interrupted' } });
  assert.equal(journal.lire({ session }).elements[0].etat, 'expiree');
  assert.equal(journal.lire({ session }).elements[0].statutTour, 'interrupted');
});

test('un texte interrompu reste partiel et les ajouts tardifs ne le transforment pas en finale', () => {
  const journal = creerJournalConversation(session, epoque);
  emettre(journal, 'item/agentMessage/delta', { itemId: 'm', delta: 'Partiel' });
  emettre(journal, 'turn/completed', { turn: { id: tour, status: 'interrupted',
    items: [{ id: 'm', type: 'agentMessage', text: 'Partiel' }] } });
  emettre(journal, 'item/completed', { item: { id: 'm', type: 'agentMessage', text: 'Finale tardive' } });
  const [message] = journal.lire({ session }).elements;
  assert.equal(message.texte, 'Partiel');
  assert.equal(message.etat, 'interrupted');
});

test('les demandes secrètes et les événements d’une autre session restent hors du journal', () => {
  const journal = creerJournalConversation(session, epoque);
  confirmer(journal, [{ ...demande[0], isSecret: true }]);
  emettre(journal, 'item/agentMessage/delta', { threadId: 'autre', itemId: 'm', delta: 'Texte externe' });
  assert.deepEqual(journal.lire({ session }).elements, []);
});

test('un texte vide ou un delta seul ne devient pas une finale après la fin du tour', () => {
  const journal = creerJournalConversation(session, epoque);
  emettre(journal, 'item/agentMessage/delta', { itemId: 'vide', delta: 'Provisoire' });
  emettre(journal, 'item/agentMessage/delta', { itemId: 'partiel', delta: 'Sans item final' });
  emettre(journal, 'item/completed', { item: { id: 'vide', type: 'agentMessage', text: 'Provisoire' } });
  emettre(journal, 'turn/completed', { turn: { id: tour, status: 'completed',
    items: [{ id: 'vide', type: 'agentMessage', phase: 'final_answer', text: '' }] } });
  const [vide, partiel] = journal.lire({ session }).elements;
  assert.equal(vide.texte, '');
  assert.equal(vide.finaleAttestee, false);
  assert.equal(partiel.etat, 'partiel');
  assert.equal(partiel.finaleAttestee, false);
});

test('un item achevé dans un tour échoué garde le statut du tour et aucune finale attestée', () => {
  const journal = creerJournalConversation(session, epoque);
  emettre(journal, 'item/completed', { item: { id: 'm', type: 'agentMessage', phase: 'final_answer', text: 'Conclusion' } });
  emettre(journal, 'turn/completed', { turn: { id: tour, status: 'failed' } });
  const [message] = journal.lire({ session }).elements;
  assert.equal(message.etat, 'termine');
  assert.equal(message.statutTour, 'failed');
  assert.equal(message.finaleAttestee, false);
});

test('le tour actif et l’identifiant du message client survivent à la lecture par curseur', () => {
  const journal = creerJournalConversation(session, epoque);
  emettre(journal, 'turn/started', { turn: { id: tour } });
  assert.deepEqual(journal.lire({ session }).tourActif, { id: tour, statut: 'en_cours' });
  emettre(journal, 'item/completed', { item: { id: 'm', type: 'userMessage', clientId: 'message-client',
    content: [{ type: 'text', text: 'Question synthétique' }] } });
  const { curseur } = journal.lire({ session });
  emettre(journal, 'turn/completed', { turn: { id: tour, status: 'completed',
    items: [{ id: 'm', type: 'userMessage', content: [{ type: 'text', text: 'Question synthétique' }] }] } });
  const lecture = journal.lire({ session, epoque, apres: curseur });
  assert.equal(lecture.tourActif, null);
  assert.equal(lecture.elements.at(-1).clientId, 'message-client');
  assert.equal(journal.lire({ session }).elements[0].clientId, 'message-client');
});

test('une résolution anticipée, un ID conflictuel ou une époque fermée n’autorisent aucun nouvel envoi', async () => {
  const journal = creerJournalConversation(session, epoque);
  emettre(journal, 'item/tool/requestUserInput', { questions: demande }, { id: 0, source: 'app-0' });
  assert.deepEqual(journal.lire({ session }).elements, []);
  emettre(journal, 'serverRequest/resolved', { requestId: 0 });
  confirmer(journal);
  assert.deepEqual(journal.lire({ session }).elements, []);
  emettre(journal, 'item/tool/requestUserInput', { questions: demande }, { id: 1 });
  emettre(journal, 'item/tool/requestUserInput', { questions: [{ ...demande[0], options: [{ label: 'Autre décision' }] }] },
    { id: 1 });
  assert.equal((await journal.repondre({ ...choix, id: 1 }, assert.fail)).verdict, 'demande_indisponible');
  emettre(journal, 'item/tool/requestUserInput', { questions: demande }, { id: 2 });
  journal.clore();
  assert.equal(journal.lire({ session }).elements[1].etat, 'expiree');
  assert.equal((await journal.repondre({ ...choix, id: 2 }, assert.fail)).verdict, 'contexte_invalide');
});
