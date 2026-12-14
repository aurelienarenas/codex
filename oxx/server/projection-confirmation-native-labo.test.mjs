import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ouvrirLiaisonFilsLabo } from './liaison-fils-labo.mjs';
import { demarrerPontLoopback } from './pont-loopback.mjs';

const sha = (valeur) => createHash('sha256').update(valeur).digest('hex');
const jeton = 'jeton-synthetique';

async function ouvrirBanc(t) {
  const dossier = await mkdtemp(join(tmpdir(), 'oxx-projection-confirmation-'));
  const fichierLiaisons = join(dossier, 'fils.sqlite');
  const cible = { projet: 'cible', session: randomUUID(), epoque: randomUUID() };
  const voisin = { projet: 'voisin', session: randomUUID(), epoque: randomUUID() };
  const epoqueOrigine = randomUUID();
  const tour = randomUUID();
  const appel = 'call_' + randomUUID();
  const requestId = 0;
  const argumentsAppel = JSON.stringify({ questions: [{ id: 'remise' }] });
  const sortie = JSON.stringify({ answers: { remise: { answers: ['Oui'] } } });
  const tentative = { projet: cible.projet, session: cible.session, epoque: epoqueOrigine, tour, revision: 1,
    appel, requestId, argumentsSha256: sha(argumentsAppel), sortieSha256: sha(sortie) };
  const lignes = [
    { type: 'session_meta', payload: { id: cible.session } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: tour } },
    { type: 'response_item', payload: { type: 'function_call', name: 'request_user_input', call_id: appel, arguments: argumentsAppel } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: appel, output: sortie } },
  ];
  const jsonl = (evenements) => evenements.map((ligne) => JSON.stringify(ligne)).join('\n') + '\n';
  const origine = join(dossier, 'origine.jsonl');
  const copie = join(dossier, 'copie.jsonl');
  const fichierTentative = join(dossier, 'tentative.json');
  await writeFile(origine, jsonl(lignes));
  await copyFile(origine, copie);
  await writeFile(fichierTentative, JSON.stringify(tentative));
  let liaisons = ouvrirLiaisonFilsLabo(fichierLiaisons);
  for (const { projet, session: fil } of [cible, voisin]) liaisons.initialiser({ projet, fil });
  let dispatchs = 0;
  let lectures = 0;
  let instant = 100;
  const options = () => ({ lireLiaisonFilsLabo: liaisons.lire, maintenant: () => instant, envoyer() { dispatchs++; } });
  const premierPont = await demarrerPontLoopback(options());
  premierPont.ouvrirSession({ ...cible, epoque: epoqueOrigine });
  premierPont.autoriser({ jeton: 'ancien-jeton', projet: cible.projet });
  await premierPont.fermer();
  liaisons.fermer();
  liaisons = ouvrirLiaisonFilsLabo(fichierLiaisons);
  const pont = await demarrerPontLoopback(options());
  t.after(async () => {
    try { await pont.fermer(); }
    finally {
      liaisons.fermer();
      await rm(dossier, { recursive: true, force: true });
    }
  });
  const historique = { id: cible.session, tours: [{ id: tour, status: 'interrupted', itemsView: 'full', items: [
    { id: randomUUID(), type: 'userMessage', content: [{ type: 'text', text: 'Question synthétique' }] },
  ] }] };
  const lireCopie = async () => {
    lectures++;
    return {
      trace: new TextDecoder('utf-8', { fatal: true }).decode(await readFile(copie)),
      tentative: JSON.parse(await readFile(fichierTentative, 'utf8')),
    };
  };
  function restaurer(lire = lireCopie, lecture = historique) {
    const journal = pont.ouvrirSession({ ...cible, preuveConfirmationCopieLabo: { epoqueOrigine, lire } });
    journal.restaurer(lecture);
    return journal;
  }
  async function appeler({ route = '/journal', contexte = cible, autorisation = jeton, query = {}, corps } = {}) {
    const url = new URL(route, pont.url);
    url.search = new URLSearchParams({ projet: contexte.projet, session: contexte.session, ...query });
    const reponse = await fetch(url, { signal: AbortSignal.timeout(5_000),
      headers: { authorization: 'Bearer ' + autorisation, ...(corps && { 'Content-Type': 'application/json' }) },
      ...(corps && { method: 'POST', body: JSON.stringify(corps) }) });
    assert.equal(reponse.headers.get('Cache-Control'), 'no-store');
    return { statut: reponse.status, corps: await reponse.json() };
  }
  pont.ouvrirSession(voisin);
  pont.autoriser({ jeton, projet: cible.projet, dureeMs: 50 });
  pont.autoriser({ jeton, projet: voisin.projet });
  return { cible, voisin, epoqueOrigine, tour, requestId, tentative, lignes, pont, restaurer, lireCopie, appeler,
    changerTrace: (trace) => writeFile(copie, typeof trace === 'string' ? trace : jsonl(trace)),
    changerTentative: (tentative) => writeFile(fichierTentative, JSON.stringify(tentative)),
    retirerFichier: () => rm(copie), lectures: () => lectures, dispatchs: () => dispatchs, expirer: () => { instant = 150; },
    suspendre: () => liaisons.suspendre({ projet: cible.projet, revision: 1, ancienFil: cible.session }) };
}

const confirmations = ({ corps }) => corps.elements.filter(({ type }) => type === 'confirmation');

test('le pont successeur projette la confirmation de la copie exacte dans son tour sans la remettre', async (t) => {
  const banc = await ouvrirBanc(t);
  banc.restaurer();
  assert.deepEqual(await banc.appeler({ autorisation: 'ancien-jeton' }),
    { statut: 401, corps: { verdict: 'authentification_requise' } });
  assert.equal(banc.lectures(), 0);
  const vue = await banc.appeler();
  assert.equal(vue.statut, 200);
  assert.equal(vue.corps.historiqueReconstruit, true);
  assert.deepEqual(confirmations(vue), [{
    cle: JSON.stringify(['confirmation_native', banc.tour, sha(banc.tentative.appel)]),
    position: vue.corps.curseur, revision: vue.corps.curseur, tour: banc.tour, heure: null,
    type: 'confirmation', etat: 'resolue', statutTour: 'interrupted', preuveConfirmation: 'trace_native',
  }]);
  assert.deepEqual(await banc.appeler({ query: { epoque: banc.cible.epoque, apres: vue.corps.curseur } }), vue);
  assert.deepEqual(confirmations(await banc.appeler({ contexte: banc.voisin })), []);
  for (const [epoque, verdict] of [[banc.epoqueOrigine, 'contexte_invalide'], [banc.cible.epoque, 'demande_indisponible']]) {
    assert.deepEqual(await banc.appeler({ route: '/confirmation', corps: { epoque, tour: banc.tour,
      id: banc.requestId, choix: { remise: 'Oui' } } }), { statut: 409, corps: { verdict } });
  }
  assert.equal(banc.dispatchs(), 0);

  await banc.retirerFichier();
  const absente = await banc.appeler({ query: { epoque: banc.cible.epoque, apres: vue.corps.curseur } });
  assert.equal(absente.statut, 200);
  assert.equal(absente.corps.verdict, 'instantane');
  assert.deepEqual(confirmations(absente), []);
});

test('une divergence de portée ou de trace laisse uniquement l’historique natif dans le journal HTTP', async (t) => {
  const banc = await ouvrirBanc(t);
  banc.restaurer();
  for (const [champ, valeur] of Object.entries({
    projet: banc.voisin.projet, session: banc.voisin.session, tour: randomUUID(), epoque: randomUUID(),
    revision: 2, appel: randomUUID(), requestId: null, argumentsSha256: sha('Autres arguments'),
    sortieSha256: sha('Autre résultat'),
  })) {
    await banc.changerTentative({ ...banc.tentative, [champ]: valeur });
    assert.deepEqual(confirmations(await banc.appeler()), [], champ);
  }
  await banc.changerTentative(banc.tentative);
  const [meta, debut, appel, sortie] = banc.lignes;
  for (const trace of [
    [meta, debut, appel], [meta, debut, appel, sortie, sortie], [meta, debut, sortie, appel],
    [meta, appel, debut, sortie], [meta, { ...debut, payload: { ...debut.payload, turn_id: randomUUID() } }, appel, sortie],
    [{ ...meta, payload: { id: banc.voisin.session } }, debut, appel, sortie],
    [meta, debut, appel, { ...sortie, payload: { ...sortie.payload, output: 'Autre résultat' } }],
    '{', ' '.repeat(256 * 1024 + 1),
  ]) {
    await banc.changerTrace(trace);
    const resultat = await banc.appeler();
    assert.equal(resultat.statut, 200);
    assert.deepEqual(confirmations(resultat), []);
    assert.deepEqual(resultat.corps.elements.map(({ texte }) => texte), ['Question synthétique']);
  }
  assert.equal(banc.dispatchs(), 0);
});

test('un nouveau tour retire la confirmation projetée même si sa preuve est déjà en cours de lecture', async (t) => {
  const banc = await ouvrirBanc(t);
  const debut = Promise.withResolvers();
  const reprise = Promise.withResolvers();
  const journal = banc.restaurer(async () => {
    const preuve = await banc.lireCopie();
    if (banc.lectures() === 2) {
      debut.resolve();
      await reprise.promise;
    }
    return preuve;
  });
  const precedente = await banc.appeler();
  assert.equal(confirmations(precedente).length, 1);
  const query = { epoque: banc.cible.epoque, apres: precedente.corps.curseur };
  const lecture = banc.appeler({ query });
  await Promise.race([debut.promise, lecture.then(() => assert.fail('La lecture doit atteindre la preuve.'))]);
  const tour = randomUUID();
  const params = { threadId: banc.cible.session, turnId: tour };
  journal.recevoir({ method: 'turn/started', params }, banc.cible.epoque);
  journal.recevoir({ method: 'item/completed', params: { ...params,
    item: { id: randomUUID(), type: 'userMessage', content: [{ type: 'text', text: 'Tour suivant' }] },
  } }, banc.cible.epoque);
  reprise.resolve();
  const resultat = await lecture;
  assert.equal(resultat.corps.verdict, 'instantane');
  assert.deepEqual(confirmations(resultat), []);
  assert.deepEqual(resultat.corps.elements.map(({ texte }) => texte), ['Question synthétique', 'Tour suivant']);
  assert.deepEqual(await banc.appeler({ query }), resultat);
  assert.equal(banc.lectures(), 2);
});

for (const [cas, arreter, statut, verdict] of [
  ['révocation du droit', (banc) => banc.pont.revoquer({ jeton, projet: banc.cible.projet }), 403, 'projet_interdit'],
  ['expiration du droit', (banc) => banc.expirer(), 403, 'projet_interdit'],
  ['suspension du fil', (banc) => banc.suspendre(), 404, 'session_inconnue'],
  ['remplacement de la session', (banc) => banc.pont.ouvrirSession({ ...banc.cible, epoque: randomUUID() }), 404, 'session_inconnue'],
]) {
  test(`le pont relit le périmètre après la preuve en cas de ${cas}`, async (t) => {
    const banc = await ouvrirBanc(t);
    const debut = Promise.withResolvers();
    const reprise = Promise.withResolvers();
    banc.restaurer(async () => {
      const preuve = await banc.lireCopie();
      debut.resolve();
      await reprise.promise;
      return preuve;
    });
    const lecture = banc.appeler();
    await Promise.race([debut.promise, lecture.then(() => assert.fail('La lecture doit atteindre la preuve.'))]);
    arreter(banc);
    reprise.resolve();
    assert.deepEqual(await lecture, { statut, corps: { verdict } });
    assert.deepEqual(confirmations(await banc.appeler({ contexte: banc.voisin })), []);
    assert.equal(banc.dispatchs(), 0);
  });
}

test('l’option de preuve exige une liaison locale de laboratoire et une époque antérieure', async (t) => {
  const envoyer = () => {};
  const lireLiaisonFilsLabo = () => ({});
  await assert.rejects(demarrerPontLoopback({ envoyer, lireLiaisonFilsLabo, origineHttps: 'https://exemple.invalid' }), TypeError);
  await assert.rejects(demarrerPontLoopback({ envoyer, lireLiaisonFilsLabo, port: 8507 }), TypeError);
  const pont = await demarrerPontLoopback({ envoyer });
  t.after(() => pont.fermer());
  assert.throws(() => pont.ouvrirSession({ projet: 'cible', session: randomUUID(), epoque: randomUUID(),
    preuveConfirmationCopieLabo: { epoqueOrigine: randomUUID(), lire() {} } }), TypeError);
  const labo = await demarrerPontLoopback({ envoyer, lireLiaisonFilsLabo });
  t.after(() => labo.fermer());
  const epoque = randomUUID();
  assert.throws(() => labo.ouvrirSession({ projet: 'cible', session: randomUUID(), epoque,
    preuveConfirmationCopieLabo: { epoqueOrigine: epoque, lire() {} } }), TypeError);
});
