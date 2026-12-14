import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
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

const messageSansPhase = { id: 'm', type: 'agentMessage', phase: null, text: 'Conclusion du tour.' };

function terminerAvecResume(journal, items = [messageSansPhase], status = 'completed', itemsView = 'summary') {
  emettre(journal, 'turn/completed', { turn: { id: tour, status, itemsView, items } });
}

test('le journal local atteste une finale sans phase confirmée par le résumé du tour', () => {
  const journal = creerJournalConversation(session, epoque, 512, { attesterFinalesLocales: true });
  emettre(journal, 'turn/started', { turn: { id: tour } });
  const commande = { id: 'commande', type: 'commandExecution' };
  emettre(journal, 'item/started', { item: commande });
  emettre(journal, 'item/completed', { item: commande });
  confirmer(journal);
  emettre(journal, 'serverRequest/resolved', { requestId: 0 });
  emettre(journal, 'item/agentMessage/delta', { itemId: 'm', delta: 'Conclusion du tour.' });
  emettre(journal, 'item/completed', { item: messageSansPhase });
  const avant = journal.lire({ session });
  assert.notEqual(avant.elements.at(-1).finaleAttestee, true);

  terminerAvecResume(journal);
  const { elements } = journal.lire({ session, epoque, apres: avant.curseur });
  const message = elements.filter((element) => element.type === 'agentMessage').at(-1);
  assert.equal(message.position, avant.elements.at(-1).position);
  assert.equal(message.texte, messageSansPhase.text);
  assert.equal(message.phase, null);
  assert.equal(message.finaleAttestee, true);
  assert.equal(message.preuveFinale, 'resume_app_server');
});

test('la finale locale sans phase exige des événements concordants et un tour achevé', async (t) => {
  const commande = { id: 'commande', type: 'commandExecution' };
  const cas = [
    ['tour sans démarrage observé', { demarrer: false }],
    ['texte divergent', { items: [{ ...messageSansPhase, text: 'Une autre conclusion.' }] }],
    ['identifiant divergent', { items: [{ ...messageSansPhase, id: 'autre' }] }],
    ['identifiant répété', { items: [messageSansPhase, messageSansPhase] }],
    ['récapitulatif complet', { vue: 'full' }],
    ['tour interrompu', { statut: 'interrupted' }],
    ['tour échoué', { statut: 'failed' }],
    ['delta seul', { achever: (journal) =>
      emettre(journal, 'item/agentMessage/delta', { itemId: 'm', delta: messageSansPhase.text }) }],
    ['texte blanc', { item: { ...messageSansPhase, text: ' \n ' } }],
    ['commentaire', { item: { ...messageSansPhase, phase: 'commentary' } }],
    ['phase divergente', { items: [{ ...messageSansPhase, phase: 'commentary' }] }],
    ['outil achevé après le message', { apres: (journal) => {
      emettre(journal, 'item/started', { item: commande });
      emettre(journal, 'item/completed', { item: commande });
    } }],
    ['confirmation résolue après le message', { apres: (journal) => {
      confirmer(journal);
      emettre(journal, 'serverRequest/resolved', { requestId: 0 });
    } }],
    ['second achèvement avec un texte divergent', { apres: (journal) =>
      emettre(journal, 'item/completed', { item: { ...messageSansPhase, text: 'Autre texte achevé.' } }) }],
    ['outil déjà commencé et toujours en cours', { avant: (journal) =>
      emettre(journal, 'item/started', { item: commande }) }],
    ['autre message en cours observé par delta', { avant: (journal) =>
      emettre(journal, 'item/agentMessage/delta', { itemId: 'partiel', delta: 'Message en cours.' }) }],
    ['confirmation déjà demandée et toujours en attente', { avant: confirmer }],
    ['demande MCP du tour toujours en attente', { avant: (journal) =>
      emettre(journal, 'mcpServer/elicitation/request', { serverName: 'mcp-synthetique' }, { id: 1 }) }],
  ];
  for (const [nom, { demarrer = true, item = messageSansPhase, avant, apres, achever, items = [item], statut, vue }] of cas) {
    await t.test(nom, () => {
      const journal = creerJournalConversation(session, epoque, 512, { attesterFinalesLocales: true });
      if (demarrer) emettre(journal, 'turn/started', { turn: { id: tour } });
      avant?.(journal);
      if (achever) achever(journal);
      else emettre(journal, 'item/completed', { item });
      apres?.(journal);
      terminerAvecResume(journal, items, statut, vue);
      const messages = journal.lire({ session }).elements.filter((element) => element.type === 'agentMessage');
      assert.ok(messages.length > 0);
      for (const message of messages) {
        assert.equal(message.finaleAttestee, false);
        assert.notEqual(message.preuveFinale, 'resume_app_server');
      }
    });
  }
});

test('l’attestation locale exclut l’historique restauré et requiert une activation explicite', () => {
  const journalRestaure = creerJournalConversation(session, epoque, 512, { attesterFinalesLocales: true });
  journalRestaure.restaurer({ id: session, tours: [
    { id: tour, status: 'completed', itemsView: 'full', items: [messageSansPhase] },
  ] });
  const journal = creerJournalConversation(session, epoque);
  emettre(journal, 'turn/started', { turn: { id: tour } });
  emettre(journal, 'item/completed', { item: messageSansPhase });
  terminerAvecResume(journal);
  for (const instance of [journalRestaure, journal]) {
    const [message] = instance.lire({ session }).elements;
    assert.equal(message.finaleAttestee, false);
    assert.notEqual(message.preuveFinale, 'resume_app_server');
  }
});

test('une phase finale explicite reste attestée dans le journal par défaut', () => {
  const journal = creerJournalConversation(session, epoque);
  const item = { ...messageSansPhase, phase: 'final_answer' };
  emettre(journal, 'item/completed', { item });
  terminerAvecResume(journal, [item]);
  const [message] = journal.lire({ session }).elements;
  assert.equal(message.phase, 'final_answer');
  assert.equal(message.finaleAttestee, true);
});

const textePartiel = 'Réponse coupée au plafond fictif.';
const texteComplet = 'Réponse complète fictive.';
const issuesRegistre = new Map([[textePartiel, 'partielle'], [texteComplet, 'complete']]);
const verifierRegistre = ({ texte }) => issuesRegistre.has(texte) ? { issue: issuesRegistre.get(texte) } : null;
const strict = (verifierPreuveNative = verifierRegistre) =>
  creerJournalConversation(session, epoque, 512, { preuveNativeStricte: true, verifierPreuveNative });

test('en mode strict, une phase final_answer seule n’atteste aucune finale', () => {
  const journal = strict(() => null);
  const item = { id: 'm', type: 'agentMessage', phase: 'final_answer', text: texteComplet };
  emettre(journal, 'item/completed', { item });
  emettre(journal, 'turn/completed', { turn: { id: tour, status: 'completed', items: [item] } });
  const [message] = journal.lire({ session }).elements;
  assert.equal(message.texte, texteComplet);
  assert.equal(message.finaleAttestee, false);
  assert.equal(message.classementNatif, undefined);
  assert.equal(journal.classerReponseNative({ session, epoque, tour, itemId: 'm', issue: 'complete' }).verdict,
    'preuve_absente');
  assert.equal(journal.lire({ session }).elements[0].finaleAttestee, false);
});

test('en mode strict, le registre classe explicitement le texte partiel et le texte complet', () => {
  const journal = strict();
  const tourPartiel = 'tour-partiel';
  const item = (id, text) => ({ id, type: 'agentMessage', phase: null, text });
  emettre(journal, 'item/completed', { item: item('m1', texteComplet) });
  emettre(journal, 'turn/completed', { turn: { id: tour, status: 'completed' } });
  emettre(journal, 'item/completed', { turnId: tourPartiel, item: item('m2', textePartiel) });
  emettre(journal, 'turn/completed', { turnId: tourPartiel, turn: { id: tourPartiel, status: 'failed' } });
  assert.equal(journal.classerReponseNative({ session, epoque, tour, itemId: 'm1', issue: 'partielle' }).verdict,
    'preuve_absente');
  assert.deepEqual(journal.classerReponseNative({ session, epoque, tour, itemId: 'm1', issue: 'complete' }),
    { verdict: 'classee', issue: 'complete' });
  assert.deepEqual(journal.classerReponseNative({ session, epoque, tour: tourPartiel, itemId: 'm2', issue: 'partielle' }),
    { verdict: 'classee', issue: 'partielle' });
  const [complet, partiel] = journal.lire({ session }).elements;
  assert.deepEqual([complet.classementNatif, complet.finaleAttestee, complet.preuveFinale],
    ['complete', true, 'reponse_native_v2']);
  assert.deepEqual([partiel.texte, partiel.classementNatif, partiel.finaleAttestee, partiel.statutTour],
    [textePartiel, 'partielle', false, 'failed']);
});

test('en mode strict, la restauration garde le texte et ne classe que sur preuve du registre', () => {
  const journal = strict();
  const tours = [['t-complet', 'completed', texteComplet, null], ['t-partiel', 'failed', textePartiel, null],
    ['t-sans-preuve', 'completed', 'Texte historique sans reçu.', 'final_answer']].map(([id, status, text, phase]) => ({
    id, status, itemsView: 'full', items: [
      { type: 'userMessage', id: 'u-' + id, content: [{ type: 'text', text: 'Question fictive.' }] },
      { type: 'agentMessage', id: 'm-' + id, phase, text },
    ] }));
  journal.restaurer({ id: session, tours });
  const messages = journal.lire({ session }).elements.filter(({ type }) => type === 'agentMessage');
  assert.deepEqual(messages.map(({ texte, classementNatif, finaleAttestee }) => [texte, classementNatif, finaleAttestee]), [
    [texteComplet, 'complete', true], [textePartiel, 'partielle', false],
    ['Texte historique sans reçu.', undefined, false],
  ]);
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

test('la confirmation d’écriture transmet une seule décision limitée au fichier et au tour', async () => {
  const fichierEcrivable = resolve('copie-synthetique', 'temoin.txt');
  const permission = { network: null, fileSystem: { read: null, write: [fichierEcrivable],
    entries: [{ path: { type: 'path', path: fichierEcrivable }, access: 'write' }] } };
  for (const choixEcriture of ['Autoriser', 'Refuser']) {
    const journal = creerJournalConversation(session, epoque, undefined, { fichierEcrivable });
    emettre(journal, 'turn/started', {});
    emettre(journal, 'item/permissions/requestApproval', { cwd: dirname(fichierEcrivable), permissions: permission }, { id: 0 });
    const [ligne] = journal.lire({ session }).elements;
    assert.equal(ligne.permission, 'ecriture');
    assert.ok(ligne.questions[0].question.includes('temoin.txt'));
    assert.ok(!JSON.stringify(ligne).includes(dirname(fichierEcrivable)));
    const reponse = { ...choix, choix: { ecriture: choixEcriture } };
    const envois = [];
    assert.deepEqual(await journal.repondre(reponse, (trame) => envois.push(trame)), { verdict: 'envoyee' });
    assert.deepEqual(await journal.repondre(reponse, assert.fail), { verdict: 'demande_indisponible' });
    assert.deepEqual(envois, [{ id: 0, result: { scope: 'turn',
      permissions: choixEcriture === 'Autoriser' ? permission : {} } }]);
  }
});

test('une demande d’écriture hors du périmètre est refusée avant publication', async () => {
  const fichierEcrivable = resolve('copie-synthetique', 'temoin.txt');
  const journal = creerJournalConversation(session, epoque, undefined, { fichierEcrivable });
  emettre(journal, 'turn/started', {});
  const voisin = resolve('copie-synthetique', 'voisin.txt');
  const params = { threadId: session, turnId: tour, cwd: dirname(fichierEcrivable), permissions: {
    network: null, fileSystem: { read: null, write: [fichierEcrivable, voisin],
      entries: [fichierEcrivable, voisin].map((path) => ({ path: { type: 'path', path }, access: 'write' })) },
  } };
  assert.deepEqual(journal.recevoir({ method: 'item/permissions/requestApproval', id: 0, params }, epoque),
    { verdict: 'permission_refusee' });
  assert.deepEqual(journal.lire({ session }).elements, []);
  assert.deepEqual(await journal.repondre({ ...choix, choix: { ecriture: 'Autoriser' } }, assert.fail),
    { verdict: 'demande_indisponible' });
});

// Tour natif après un appel MCP écho (forme relue sur l’app-server 0.174) : commentaire, appel, finale explicite.
const commentaireOutil = 'Je consulte l’outil écho fictif.';
const tourOutil = (texteFinal = texteComplet) => [
  { id: 'u', type: 'userMessage', content: [{ type: 'text', text: 'Question fictive.' }] },
  { id: 'c', type: 'agentMessage', phase: 'commentary', text: commentaireOutil },
  { id: 'call_echo', type: 'mcpToolCall', server: 'echo-synthetique', tool: 'echo', status: 'completed' },
  { id: 'f', type: 'agentMessage', phase: 'final_answer', text: texteFinal },
];
// Vérificateur volontairement permissif : seule la sélection du journal peut alors refuser un classement.
const permissif = ({ texte }) => ({ issue: texte === textePartiel ? 'partielle' : 'complete' });

function jouerTour(journal, items, status = 'completed') {
  emettre(journal, 'turn/started', { turn: { id: tour } });
  for (const item of items) {
    emettre(journal, 'item/started', { item });
    emettre(journal, 'item/completed', { item });
  }
  emettre(journal, 'turn/completed', { turn: { id: tour, status, itemsView: 'summary',
    items: [items.findLast(({ type }) => type === 'agentMessage')] } });
}

const classer = (journal, itemId, issue = 'complete') =>
  journal.classerReponseNative({ session, epoque, tour, itemId, issue });

test('en mode strict, la finale explicite après commentaire et appel MCP est seule classée, sans rien déplacer', () => {
  const journal = strict(permissif);
  jouerTour(journal, tourOutil());
  const avant = journal.lire({ session });
  const vue = (elements) => elements.map(({ type, position, etat, texte, phase }) => [type, position, etat, texte, phase]);
  assert.deepEqual(avant.elements.map(({ type, etat }) => [type, etat]), [
    ['userMessage', 'termine'], ['agentMessage', 'termine'], ['mcpToolCall', 'termine'], ['agentMessage', 'termine'],
  ]);
  const [, commentaire, appel, finale] = avant.elements;
  assert.ok(commentaire.position < appel.position && appel.position < finale.position);
  assert.deepEqual([commentaire.phase, commentaire.texte, commentaire.finaleAttestee], ['commentary', commentaireOutil, false]);
  assert.equal(appel.titre, 'echo');
  // Aucune attestation déduite de la phase final_answer.
  assert.deepEqual([finale.phase, finale.finaleAttestee, finale.classementNatif], ['final_answer', false, undefined]);

  // Un reçu désignant le commentaire ou l’appel n’est jamais classé, même avec un vérificateur complaisant.
  assert.equal(classer(journal, 'c').verdict, 'message_indisponible');
  assert.equal(classer(journal, 'c', 'partielle').verdict, 'message_indisponible');
  assert.equal(classer(journal, 'call_echo').verdict, 'message_indisponible');
  assert.deepEqual(classer(journal, 'f'), { verdict: 'classee', issue: 'complete' });
  assert.deepEqual(classer(journal, 'f'), { verdict: 'deja_classee', issue: 'complete' });
  assert.equal(classer(journal, 'f', 'partielle').verdict, 'preuve_absente');

  // Reprise par curseur : seule la finale est republiée, à sa position.
  const reprise = journal.lire({ session, epoque, apres: avant.curseur });
  assert.deepEqual(reprise.elements.map(({ type, position, classementNatif, finaleAttestee, preuveFinale }) =>
    [type, position, classementNatif, finaleAttestee, preuveFinale]),
  [['agentMessage', finale.position, 'complete', true, 'reponse_native_v2']]);
  const apres = journal.lire({ session }).elements;
  assert.deepEqual(vue(apres), vue(avant.elements));
  assert.deepEqual([apres[1].classementNatif, apres[1].finaleAttestee], [undefined, false]);
});

test('en mode strict, la finale explicite coupée garde son texte partiel, et une panne du registre ne classe rien', () => {
  const journal = strict(permissif);
  jouerTour(journal, tourOutil(textePartiel), 'failed');
  assert.equal(classer(journal, 'f').verdict, 'preuve_absente');
  assert.deepEqual(classer(journal, 'f', 'partielle'), { verdict: 'classee', issue: 'partielle' });
  const [, commentaire, appel, finale] = journal.lire({ session }).elements;
  assert.deepEqual([finale.texte, finale.classementNatif, finale.finaleAttestee, finale.statutTour],
    [textePartiel, 'partielle', false, 'failed']);
  assert.deepEqual([commentaire.etat, commentaire.statutTour, commentaire.finaleAttestee, commentaire.classementNatif],
    ['termine', 'failed', false, undefined]);
  assert.deepEqual([appel.type, appel.etat, appel.statutTour], ['mcpToolCall', 'termine', 'failed']);

  const enPanne = strict(() => { throw new Error('Registre indisponible fictif.'); });
  jouerTour(enPanne, tourOutil(textePartiel), 'failed');
  assert.equal(classer(enPanne, 'f', 'partielle').verdict, 'preuve_absente');
  const restant = enPanne.lire({ session }).elements.at(-1);
  assert.deepEqual([restant.texte, restant.classementNatif, restant.finaleAttestee], [textePartiel, undefined, false]);
});

test('en mode strict, phases implicites, deux finales, texte égal ou item après la finale ne sont pas classés', async (t) => {
  // La finale sans phase juste après l’appel MCP est le cas natif réel, couvert positivement plus bas.
  const cas = [
    ['finale sans phase sans appel MCP juste avant', (items) => { delete items[3].phase; items.splice(2, 1); }],
    ['finale et commentaire sans phase', (items) => { items[3].phase = null; delete items[1].phase; }],
    ['finale sans phase suivie d’un rappel MCP', (items) => {
      items[3].phase = null;
      items.push({ ...items[2], id: 'call_echo_rejoue' });
    }],
    ['finale de phase inconnue', (items) => { items[3].phase = 'answer'; }],
    ['commentaire sans phase', (items) => { delete items[1].phase; }],
    ['commentaire de phase inconnue', (items) => { items[1].phase = 'analysis'; }],
    ['deux finales', (items) => { items[1].phase = 'final_answer'; }],
    ['texte égal', (items) => { items[1].text = items[3].text; }],
    ['appel MCP après la finale', (items) => { items.push(...items.splice(2, 1)); }],
    ['commentaire après la finale', (items) => { items.push(...items.splice(1, 1)); }],
  ];
  for (const [nom, modifier] of cas) {
    await t.test(nom, () => {
      const items = structuredClone(tourOutil());
      modifier(items);
      const journal = strict(permissif);
      jouerTour(journal, items);
      for (const itemId of ['f', 'c']) assert.equal(classer(journal, itemId).verdict, 'message_indisponible');
      for (const element of journal.lire({ session }).elements) {
        assert.equal(element.finaleAttestee === true, false);
        assert.equal(element.classementNatif, undefined);
      }
    });
  }
});

test('en mode strict, la finale sans phase après commentaire et appel MCP n’est classée que sur le reçu de son item', () => {
  // Vérificateur à l’image du reçu scellé : un seul tour, un seul item, un seul texte.
  const recu = ({ tour: tourRecu, itemId, texte }) =>
    tourRecu === tour && itemId === 'f' && texte === texteComplet ? { issue: 'complete' } : null;
  const items = structuredClone(tourOutil());
  items[3].phase = null;
  const journal = strict(recu);
  jouerTour(journal, items);
  const avant = journal.lire({ session });
  assert.deepEqual(avant.elements.map(({ type, phase, finaleAttestee }) => [type, phase, finaleAttestee]), [
    ['userMessage', null, false], ['agentMessage', 'commentary', false], ['mcpToolCall', undefined, false],
    ['agentMessage', null, false],
  ]);
  assert.equal(classer(journal, 'c').verdict, 'message_indisponible');
  assert.equal(classer(journal, 'call_echo').verdict, 'message_indisponible');
  assert.equal(classer(journal, 'f', 'partielle').verdict, 'preuve_absente');
  assert.deepEqual(classer(journal, 'f'), { verdict: 'classee', issue: 'complete' });
  const [, commentaire, , finale] = journal.lire({ session }).elements;
  assert.deepEqual([commentaire.classementNatif, commentaire.finaleAttestee], [undefined, false]);
  assert.deepEqual([finale.texte, finale.classementNatif, finale.finaleAttestee, finale.preuveFinale],
    [texteComplet, 'complete', true, 'reponse_native_v2']);

  // Sans reçu pour cet item (vérificateur qui refuse), la même forme reste non classée.
  const sansRecu = strict(() => null);
  jouerTour(sansRecu, structuredClone(items));
  assert.equal(classer(sansRecu, 'f').verdict, 'preuve_absente');
  for (const element of sansRecu.lire({ session }).elements) {
    assert.deepEqual([element.classementNatif, element.finaleAttestee], [undefined, false]);
  }
});

test('en mode strict, la restauration classe la finale après commentaire et appel MCP, jamais ses variantes', () => {
  const journal = strict(permissif);
  const restaure = (id, status, modifier, texteFinal = texteComplet) => {
    const items = tourOutil(texteFinal).map((item) => ({ ...item, id: item.id + '-' + id }));
    modifier?.(items);
    return { id, status, itemsView: 'full', items };
  };
  const tours = [
    restaure('t-complet', 'completed'),
    restaure('t-partiel', 'failed', undefined, textePartiel),
    restaure('t-deux-finales', 'completed', (items) => { items[1].phase = 'final_answer'; }),
    // Cas natif 0.174 : finale sans phase juste après l’appel MCP, classée ici par le vérificateur permissif.
    restaure('t-finale-sans-phase', 'completed', (items) => { delete items[3].phase; }),
    restaure('t-finale-phase-nulle', 'completed', (items) => { items[3].phase = null; }),
    restaure('t-finale-sans-phase-sans-appel', 'completed', (items) => { delete items[3].phase; items.splice(2, 1); }),
    restaure('t-finale-sans-phase-rappel-rejoue', 'completed', (items) => {
      items[3].phase = null;
      items.splice(3, 0, { ...items[2] });
    }),
    restaure('t-commentaire-sans-phase', 'completed', (items) => { delete items[1].phase; }),
    restaure('t-texte-egal', 'completed', (items) => { items[1].text = items[3].text; }),
    restaure('t-mcp-apres', 'completed', (items) => { items.push(...items.splice(2, 1)); }),
    // Un item non affiché après la finale suffit à refuser : la sélection porte d’abord sur les items relus.
    restaure('t-raisonnement-apres', 'completed', (items) => { items.push({ type: 'reasoning', id: 'rs' }); }),
    { id: 't-historique', status: 'completed', itemsView: 'full', items: [
      { type: 'userMessage', id: 'u-h', content: [{ type: 'text', text: 'Question fictive.' }] },
      { type: 'agentMessage', id: 'm-h', text: texteComplet },
    ] },
  ];
  journal.restaurer({ id: session, tours });
  const { elements } = journal.lire({ session });
  const classements = (id) => elements.filter((element) => element.tour === id && element.type === 'agentMessage')
    .map(({ classementNatif, finaleAttestee }) => [classementNatif ?? null, finaleAttestee]);
  assert.deepEqual(classements('t-complet'), [[null, false], ['complete', true]]);
  assert.deepEqual(classements('t-partiel'), [[null, false], ['partielle', false]]);
  // Seule la finale est classée ; le commentaire reste non attesté.
  assert.deepEqual(classements('t-finale-sans-phase'), [[null, false], ['complete', true]]);
  assert.deepEqual(classements('t-finale-phase-nulle'), [[null, false], ['complete', true]]);
  for (const id of ['t-deux-finales', 't-finale-sans-phase-sans-appel', 't-finale-sans-phase-rappel-rejoue',
    't-commentaire-sans-phase', 't-texte-egal', 't-mcp-apres', 't-raisonnement-apres']) {
    assert.deepEqual(classements(id), [[null, false], [null, false]], id);
  }
  assert.deepEqual(classements('t-historique'), [['complete', true]]);
  assert.deepEqual(elements.filter((element) => element.tour === 't-complet')
    .map(({ type, etat, titre }) => [type, etat, titre ?? null]), [
    ['userMessage', 'termine', null], ['agentMessage', 'termine', null], ['mcpToolCall', 'termine', 'echo'],
    ['agentMessage', 'termine', null],
  ]);
  const partiel = elements.filter((element) => element.tour === 't-partiel').at(-1);
  assert.deepEqual([partiel.texte, partiel.statutTour], [textePartiel, 'failed']);
});
