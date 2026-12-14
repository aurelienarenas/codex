import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { creerVerificationAccess, lireServicesAccess } from './acces-cloudflare.mjs';
import { creerAuthentification } from './authentification.mjs';
import { demarrerPontLoopback, indexerComptesCloudflare, indexerServicesCloudflare } from './pont-loopback.mjs';
import { ouvrirLiaisonFilsLabo } from './liaison-fils-labo.mjs';

const a = { projet: 'projet-A', session: 'session-A', epoque: 'app-1' };
const b = { projet: 'projet-B', session: 'session-B', epoque: 'app-1' };
const confirmation = { epoque: a.epoque, tour: 'tour-1', id: 0, choix: { remise: 'Annuler' } };
const jetonA = 'jeton-synthetique-A';
const jetonB = 'jeton-synthetique-B';

function client(url, jeton) {
  async function appeler(route, { projet, session }, { query, ...options } = {}) {
    const cible = new URL(route, url);
    cible.search = new URLSearchParams({ projet, session, ...query });
    const headers = new Headers(options.headers);
    if (jeton) headers.set('Authorization', `Bearer ${jeton}`);
    const reponse = await fetch(cible, { signal: AbortSignal.timeout(5_000), ...options, headers });
    return { statut: reponse.status, entetes: reponse.headers, corps: await reponse.json() };
  }

  return {
    lire: (session, query) => appeler('/journal', session, { query }),
    repondre: (session, corps) => appeler('/confirmation', session, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corps),
    }),
    appeler,
  };
}

function demander(journal, { session, epoque }, titre = 'Effectuer la remise fictive ?') {
  journal.recevoir({
    method: 'item/tool/requestUserInput', id: confirmation.id,
    params: {
      threadId: session, turnId: confirmation.tour,
      questions: [{ id: 'remise', question: titre, options: [{ label: 'Oui' }, { label: 'Annuler' }] }],
    },
  }, epoque);
}

function verifier({ statut, corps }, statutAttendu, verdictAttendu) {
  assert.equal(statut, statutAttendu);
  assert.deepEqual(corps, { verdict: verdictAttendu });
}

function ordonnerConfirmationLabo(liaisons, { projet, session: fil, revision }, remettre) {
  return liaisons.ordonnerRemise({ projet, fil, revision }, remettre);
}

async function ouvrirBancConfirmationLabo(t, { envoyer, preparerConfirmationLabo }) {
  const dossier = await mkdtemp(join(tmpdir(), 'oxx-confirmation-liaison-'));
  const fichier = join(dossier, 'fils.sqlite');
  const liaisons = ouvrirLiaisonFilsLabo(fichier);
  let pont;
  t.after(async () => {
    try { await pont?.fermer(); }
    finally {
      liaisons.fermer();
      await rm(dossier, { recursive: true, force: true });
    }
  });
  const cible = { ...a, session: randomUUID() };
  const voisin = { ...b, session: randomUUID() };
  for (const { projet, session } of [cible, voisin]) liaisons.initialiser({ projet, fil: session });
  pont = await demarrerPontLoopback({ envoyer, lireLiaisonFilsLabo: liaisons.lire, preparerConfirmationLabo });
  const journal = pont.ouvrirSession(cible);
  demander(journal, cible);
  demander(pont.ouvrirSession(voisin), voisin);
  for (const jeton of [jetonA, jetonB]) {
    pont.autoriser({ jeton, projet: cible.projet });
    pont.autoriser({ jeton, projet: voisin.projet });
  }
  function suspendreDansUnAutreProcessus(successeur) {
    const module = new URL('./liaison-fils-labo.mjs', import.meta.url).href;
    const operation = `
      import assert from 'node:assert/strict';
      import { ouvrirLiaisonFilsLabo } from ${JSON.stringify(module)};
      const { fichier, projet, ancienFil, successeur } = JSON.parse(process.argv[1]);
      const liaisons = ouvrirLiaisonFilsLabo(fichier);
      try {
        assert.deepEqual(liaisons.suspendre({ projet, revision: 1, ancienFil }),
          { projet, revision: 2, etat: 'suspendu', fil: null });
        if (successeur) {
          assert.deepEqual(liaisons.publier({ projet, revision: 2, nouveauFil: successeur,
            reconstruction: { projet, revision: 2, fil: successeur, valide: true } }),
          { projet, revision: 3, etat: 'actif', fil: successeur });
        }
      } finally { liaisons.fermer(); }
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', operation,
      JSON.stringify({ fichier, projet: cible.projet, ancienFil: cible.session, successeur })],
    { timeout: 5000, windowsHide: true });
  }
  return { pont, cible, voisin, journal, liaisons, suspendreDansUnAutreProcessus,
    fenetreA: client(pont.url, jetonA), fenetreB: client(pont.url, jetonB) };
}

test('la remise gardée autorise une confirmation valide et refuse la capacité rejouée ou l’ancienne époque', async (t) => {
  const envois = [];
  let preparatifs = 0;
  let capacite;
  await assert.rejects(demarrerPontLoopback({ envoyer: assert.fail, preparerConfirmationLabo: assert.fail }),
    /liaison des fils de laboratoire/u);
  const { pont, cible, fenetreA, fenetreB, journal, liaisons } = await ouvrirBancConfirmationLabo(t, {
    envoyer(contexte, trame) {
      envois.push({ contexte, trame });
      assert.equal(capacite(), false, 'La capacité ne peut pas renvoyer pendant la remise synchrone.');
    },
    preparerConfirmationLabo(contexte, remettre) {
      preparatifs++;
      assert.deepEqual(contexte, { ...cible, tour: confirmation.tour, revision: 1 });
      capacite = remettre;
      assert.equal(ordonnerConfirmationLabo(liaisons, contexte, remettre), true);
      assert.equal(remettre(), false);
    },
  });
  verifier(await client(pont.url, 'jeton-sans-droit').repondre(cible, confirmation), 401, 'authentification_requise');
  verifier(await fenetreB.repondre(cible, { ...confirmation, epoque: 'ancienne-epoque' }), 409, 'contexte_invalide');
  assert.equal(preparatifs, 0);
  verifier(await fenetreA.repondre(cible, confirmation), 200, 'envoyee');
  assert.equal(capacite(), false);
  verifier(await fenetreB.repondre(cible, confirmation), 409, 'demande_indisponible');
  assert.equal(preparatifs, 1);
  assert.deepEqual(envois, [{ contexte: { ...cible, tour: confirmation.tour },
    trame: { id: confirmation.id, result: { answers: { remise: { answers: ['Annuler'] } } } } }]);
  journal.recevoir({ method: 'serverRequest/resolved',
    params: { threadId: cible.session, requestId: confirmation.id } }, cible.epoque);
  assert.equal((await fenetreB.lire(cible)).corps.elements[0].etat, 'resolue');
});

for (const remplacer of [false, true]) {
  test(`deux fenêtres, la liaison ${remplacer ? 'remplacée' : 'suspendue'} retient une confirmation avant toute remise`, async (t) => {
    const attend = Promise.withResolvers();
    const liberer = Promise.withResolvers();
    let remisePossible;
    const { pont, cible, voisin, journal, liaisons, suspendreDansUnAutreProcessus, fenetreA, fenetreB } =
      await ouvrirBancConfirmationLabo(t, {
        envoyer: () => assert.fail('Aucune remise native ne doit commencer.'),
        async preparerConfirmationLabo(contexte, remettre) {
          attend.resolve({ contexte, remettre });
          await liberer.promise;
          remisePossible = ordonnerConfirmationLabo(liaisons, contexte, remettre);
        },
      });
    const tentative = fenetreA.repondre(cible, confirmation);
    try {
      const { contexte, remettre } = await Promise.race([attend.promise,
        tentative.then(() => assert.fail('La confirmation doit atteindre la barrière de préparation.'))]);
      assert.deepEqual(contexte, { ...cible, tour: confirmation.tour, revision: 1 });
      verifier(await fenetreB.repondre(cible, confirmation), 409, 'demande_indisponible');
      const successeur = remplacer ? { ...cible, session: randomUUID(), epoque: 'app-2' } : undefined;
      suspendreDansUnAutreProcessus(successeur?.session);
      assert.equal(liaisons.lire(cible.projet).revision, remplacer ? 3 : 2);
      verifier(await fenetreB.repondre(cible, confirmation), 404, 'session_inconnue');
      verifier(await fenetreB.lire(cible), 404, 'session_inconnue');
      assert.equal((await fenetreB.lire(voisin)).statut, 200);
      if (successeur) {
        demander(pont.ouvrirSession(successeur), successeur);
        assert.equal((await fenetreB.lire(successeur)).statut, 200, 'Le même droit couvre toujours le projet.');
        verifier(await fenetreB.repondre(successeur, confirmation), 409, 'contexte_invalide');
      }
      liberer.resolve();
      verifier(await tentative, 409, 'envoi_refuse');
      assert.equal(remisePossible, false);
      assert.equal(remettre(), false);
      assert.equal(journal.lire(cible).elements[0].etat, 'expiree');
    } finally {
      liberer.resolve();
      await tentative.catch(() => {});
    }
  });
}

test('une suspension après le début de la remise garde l’issue incertaine sans renvoyer', async (t) => {
  const commence = Promise.withResolvers();
  const echeance = Promise.withResolvers();
  let envois = 0;
  let capacite;
  const { cible, journal, liaisons, suspendreDansUnAutreProcessus, fenetreA, fenetreB } = await ouvrirBancConfirmationLabo(t, {
    async envoyer() {
      envois++;
      commence.resolve();
      await echeance.promise;
      throw new Error('Résultat du transport perdu.');
    },
    preparerConfirmationLabo(contexte, remettre) {
      capacite = remettre;
      assert.equal(ordonnerConfirmationLabo(liaisons, contexte, remettre), true);
    },
  });
  const tentative = fenetreA.repondre(cible, confirmation);
  try {
    await Promise.race([commence.promise, tentative.then(() => assert.fail('La remise doit être en cours.'))]);
    suspendreDansUnAutreProcessus();
    verifier(await fenetreB.repondre(cible, confirmation), 404, 'session_inconnue');
    echeance.resolve();
    verifier(await tentative, 502, 'envoi_incertain');
    assert.equal(journal.lire(cible).elements[0].etat, 'envoi_incertain');
    assert.equal(capacite(), false);
    assert.equal(envois, 1);
  } finally {
    echeance.resolve();
    await tentative.catch(() => {});
  }
});

test('la liaison durable filtre une session chargée et interdit toutes ses routes pendant la suspension', async (t) => {
  const successeur = { ...a, session: 'session-reconstruite', epoque: 'app-2' };
  const liaisons = new Map([a, b].map(({ projet, session }) => [projet, { projet, etat: 'actif', fil: session }]));
  const lectures = new Map();
  const lireLiaisonFilsLabo = (projet) => {
    lectures.set(projet, (lectures.get(projet) ?? 0) + 1);
    return liaisons.get(projet);
  };
  await assert.rejects(demarrerPontLoopback({ envoyer: assert.fail, port: 18504, lireLiaisonFilsLabo }),
    /port éphémère/u);
  const pont = await demarrerPontLoopback({ envoyer: assert.fail, lireLiaisonFilsLabo,
    tours: { demarrer: assert.fail, interrompre: assert.fail } });
  t.after(() => pont.fermer());
  for (const session of [a, b, successeur]) {
    demander(pont.ouvrirSession(session), session);
    pont.autoriser({ jeton: jetonA, projet: session.projet });
  }
  const navigateur = client(pont.url, jetonA);
  const lister = async () => (await navigateur.appeler('/sessions', a)).corps.sessions.map(({ session }) => session);
  assert.deepEqual(await lister(), [a.session, b.session]);
  assert.equal(lectures.get(a.projet), 1);
  assert.equal((await navigateur.lire(a)).statut, 200);
  verifier(await navigateur.lire(successeur), 404, 'session_inconnue');
  liaisons.set(a.projet, { projet: a.projet, etat: 'suspendu', fil: null });
  assert.deepEqual(await lister(), [b.session]);
  const poster = (route, corps) => navigateur.appeler(route, a, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ epoque: a.epoque, ...corps }) });
  for (const resultat of await Promise.all([
    navigateur.lire(a, { epoque: a.epoque, apres: 0 }),
    navigateur.repondre(a, confirmation),
    poster('/tour/demarrer', { texte: 'Tour synthétique', clientId: '00000000-0000-4000-8000-000000000001' }),
    poster('/tour/interrompre', { tour: confirmation.tour }),
  ])) verifier(resultat, 404, 'session_inconnue');
  liaisons.set(a.projet, { projet: a.projet, etat: 'actif', fil: successeur.session });
  assert.deepEqual(await lister(), [b.session, successeur.session]);
  assert.equal((await navigateur.lire(successeur)).statut, 200);
  verifier(await navigateur.lire(a), 404, 'session_inconnue');
});

test('deux clients HTTP sont isolés par projet et une révocation invalide une lecture antérieure', async (t) => {
  const envois = [];
  const pont = await demarrerPontLoopback({ envoyer: (...args) => envois.push(args) });
  t.after(() => pont.fermer());
  assert.equal(new URL(pont.url).hostname, '127.0.0.1');
  assert.ok(Number(new URL(pont.url).port) > 0);
  pont.autoriser({ jeton: jetonA, projet: a.projet });
  pont.autoriser({ jeton: jetonB, projet: b.projet });
  demander(pont.ouvrirSession(a), a, 'Question A');
  demander(pont.ouvrirSession(b), b, 'Question B');
  const clientA = client(pont.url, jetonA);
  const clientB = client(pont.url, jetonB);

  const [lectureA, lectureB] = await Promise.all([clientA.lire(a), clientB.lire(b)]);
  for (const [resultat, question] of [[lectureA, 'Question A'], [lectureB, 'Question B']]) {
    assert.equal(resultat.statut, 200);
    assert.equal(resultat.entetes.get('cache-control'), 'no-store');
    assert.equal(resultat.entetes.has('access-control-allow-origin'), false);
    assert.equal(resultat.corps.elements.length, 1);
    assert.equal(resultat.corps.elements[0].questions[0].question, question);
    assert.equal(JSON.stringify(resultat.corps).includes('jeton-synthetique'), false);
  }
  for (const [clientCourant, autre] of [[clientA, b], [clientB, a]]) {
    verifier(await clientCourant.lire(autre), 403, 'projet_interdit');
    verifier(await clientCourant.repondre(autre, confirmation), 403, 'projet_interdit');
  }
  verifier(await clientA.lire({ ...a, session: b.session }), 404, 'session_inconnue');
  verifier(await clientA.repondre({ ...a, session: b.session }, confirmation), 404, 'session_inconnue');
  verifier(await client(pont.url).lire(a), 401, 'authentification_requise');
  verifier(await clientA.appeler('/journal', a, { headers: { Origin: 'https://exemple.invalid' } }),
    403, 'origine_interdite');

  pont.autoriser({ jeton: jetonA, projet: b.projet });
  pont.revoquer({ jeton: jetonA, projet: a.projet });
  verifier(await clientA.lire(a), 403, 'projet_interdit');
  verifier(await clientA.repondre(a, confirmation), 403, 'projet_interdit');
  assert.deepEqual(envois, []);
  assert.equal((await clientA.lire(b)).statut, 200);
  verifier(await clientB.repondre(b, confirmation), 200, 'envoyee');
  assert.deepEqual(envois, [[{ ...b, tour: confirmation.tour },
    { id: 0, result: { answers: { remise: { answers: ['Annuler'] } } } }]]);
});

test('pendant le dispatch d’une première fenêtre, une seconde ne peut envoyer la même confirmation', async (t) => {
  const debut = Promise.withResolvers();
  const fin = Promise.withResolvers();
  const envois = [];
  const pont = await demarrerPontLoopback({
    envoyer: async (...args) => {
      envois.push(args);
      debut.resolve();
      await fin.promise;
    },
  });
  t.after(() => pont.fermer());
  for (const jeton of [jetonA, jetonB]) pont.autoriser({ jeton, projet: a.projet });
  const journal = pont.ouvrirSession(a);
  demander(journal, a);
  const clientA = client(pont.url, jetonA);
  const clientB = client(pont.url, jetonB);
  const avant = (await clientB.lire(a)).corps;
  verifier(await clientA.repondre(a, { ...confirmation, choix: { remise: 'Autre' } }), 400, 'choix_invalide');

  const premierEnvoi = clientA.repondre(a, confirmation);
  try {
    await Promise.race([debut.promise, premierEnvoi]);
    verifier(await clientB.repondre(a, confirmation), 409, 'demande_indisponible');
    assert.equal(envois.length, 1);
  } finally {
    fin.resolve();
    verifier(await premierEnvoi, 200, 'envoyee');
  }

  journal.recevoir({ method: 'serverRequest/resolved',
    params: { threadId: a.session, requestId: confirmation.id } }, a.epoque);
  const reprise = await clientB.lire(a, { epoque: avant.epoque, apres: avant.curseur });
  assert.equal(reprise.statut, 200);
  assert.equal(reprise.corps.verdict, 'reprise');
  assert.equal(reprise.corps.curseur, avant.curseur + 2);
  assert.deepEqual(reprise.corps.elements.map(({ etat, position }) => [etat, position]), [
    ['envoi', 1], ['resolue', 1],
  ]);
});

test('une modification supplémentaire est refusée une fois au tour actif, puis réconciliée sans rejeu', async (t) => {
  const envois = [];
  const pont = await demarrerPontLoopback({ envoyer: (...args) => envois.push(args) });
  t.after(() => pont.fermer());
  pont.autoriser({ jeton: jetonA, projet: a.projet });
  const journal = pont.ouvrirSession(a);
  const fenetre = client(pont.url, jetonA);
  const tour = confirmation.tour;
  const demande = { method: 'item/fileChange/requestApproval', id: 0,
    params: { threadId: a.session, turnId: tour, itemId: 'patch-0', grantRoot: '/copie' } };
  journal.recevoir(demande, a.epoque);
  journal.recevoir({ method: 'turn/started', params: { threadId: a.session, turn: { id: tour } } }, a.epoque);
  journal.recevoir(demande, 'ancienne');
  journal.recevoir({ ...demande, params: { ...demande.params, threadId: b.session } }, a.epoque);
  journal.recevoir({ ...demande, params: { ...demande.params, turnId: 'autre' } }, a.epoque);
  assert.deepEqual(envois, []);

  const avant = (await fenetre.lire(a)).corps;
  journal.recevoir(demande, a.epoque);
  journal.recevoir(demande, a.epoque);
  verifier(await fenetre.repondre(a, { ...confirmation, choix: {} }), 409, 'demande_indisponible');
  const resolution = { method: 'serverRequest/resolved', params: { threadId: a.session, requestId: demande.id } };
  journal.recevoir(resolution, 'ancienne');
  journal.recevoir({ ...resolution, params: { ...resolution.params, threadId: b.session } }, a.epoque);
  const avantFin = (await fenetre.lire(a)).corps.elements[0];
  assert.equal(avantFin.etat, 'envoi');
  assert.equal(avantFin.refusAutomatique, 'fileChange');
  assert.equal(avantFin.itemId, 'patch-0');
  assert.match(avantFin.texte, /refusée automatiquement/u);
  assert.deepEqual(avantFin.questions, []);
  const termine = { id: tour, status: 'completed', itemsView: 'full', items: [] };
  journal.recevoir({ method: 'turn/completed', params: { threadId: a.session, turn: termine } }, a.epoque);
  journal.recevoir(resolution, a.epoque);
  journal.recevoir(resolution, a.epoque);
  journal.recevoir(demande, a.epoque);
  const reprise = (await fenetre.lire(a, { epoque: a.epoque, apres: avant.curseur })).corps;
  assert.equal(reprise.verdict, 'reprise');
  assert.deepEqual(reprise.elements.map(({ tour, etat, statutTour }) => [tour, etat, statutTour]), [
    [tour, 'envoi', undefined], [tour, 'expiree', 'completed'], [tour, 'resolue', 'completed'],
  ]);

  const nouvelleEpoque = 'app-2';
  const remplace = pont.ouvrirSession({ ...a, epoque: nouvelleEpoque });
  remplace.restaurer({ id: a.session, tours: [termine] });
  journal.recevoir(demande, a.epoque);
  remplace.recevoir(demande, a.epoque);
  remplace.recevoir(demande, nouvelleEpoque);
  assert.deepEqual(envois, [[{ ...a, tour }, { id: demande.id, result: { decision: 'decline' } }]]);
});

test('un refus de modification au transport incertain n’est jamais renvoyé', async (t) => {
  let tentatives = 0;
  const pont = await demarrerPontLoopback({ envoyer() { tentatives++; throw new Error('Transport indisponible'); } });
  t.after(() => pont.fermer());
  pont.autoriser({ jeton: jetonA, projet: a.projet });
  const journal = pont.ouvrirSession(a);
  const tour = confirmation.tour;
  journal.recevoir({ method: 'turn/started', params: { threadId: a.session, turn: { id: tour } } }, a.epoque);
  const demande = { method: 'item/fileChange/requestApproval', id: 0,
    params: { threadId: a.session, turnId: tour, itemId: 'patch-0' } };
  journal.recevoir(demande, a.epoque);
  journal.recevoir(demande, a.epoque);
  assert.equal((await client(pont.url, jetonA).lire(a)).corps.elements[0].etat, 'envoi_incertain');
  journal.clore({ moteurArrete: true });
  journal.recevoir(demande, a.epoque);
  assert.equal((await client(pont.url, jetonA).lire(a)).corps.elements[0].etat, 'expiree');
  assert.equal(tentatives, 1);
});

test('un identifiant RPC ambigu est bloqué et sa réutilisation exige l’époque active', async (t) => {
  const envois = [];
  const pont = await demarrerPontLoopback({ envoyer: (...args) => envois.push(args) });
  t.after(() => pont.fermer());
  pont.autoriser({ jeton: jetonA, projet: a.projet });
  const fenetre = client(pont.url, jetonA);
  const ancienne = pont.ouvrirSession(a);
  demander(ancienne, a);
  const avant = (await fenetre.lire(a)).corps;
  demander(ancienne, a, 'Question contradictoire avec le même ID');
  verifier(await fenetre.repondre(a, confirmation), 409, 'demande_indisponible');

  const apres = { ...a, epoque: 'app-2' };
  demander(pont.ouvrirSession(apres), apres);
  assert.throws(() => pont.ouvrirSession(a), /Époque déjà utilisée/);
  const lecture = await fenetre.lire(a, { epoque: avant.epoque, apres: avant.curseur });
  assert.equal(lecture.statut, 200);
  assert.equal(lecture.corps.verdict, 'instantane');
  assert.equal(lecture.corps.epoque, apres.epoque);
  assert.equal(lecture.corps.elements[0].etat, 'attente');
  verifier(await fenetre.repondre(a, confirmation), 409, 'contexte_invalide');
  assert.deepEqual(envois, []);
  verifier(await fenetre.repondre(a, { ...confirmation, epoque: apres.epoque }), 200, 'envoyee');
  assert.equal(envois.length, 1);
  assert.deepEqual(envois[0][0], { ...apres, tour: confirmation.tour });
});

test('seuls les corps JSON valides et de taille bornée atteignent le journal', async (t) => {
  const pont = await demarrerPontLoopback({ envoyer: assert.fail });
  t.after(() => pont.fermer());
  pont.autoriser({ jeton: jetonA, projet: a.projet });
  demander(pont.ouvrirSession(a), a);
  const fenetre = client(pont.url, jetonA);
  const envoyer = (body, type = 'application/json') => fenetre.appeler('/confirmation', a, {
    method: 'POST', headers: { 'Content-Type': type }, body,
  });
  verifier(await envoyer(JSON.stringify(confirmation), 'text/plain'), 415, 'type_invalide');
  verifier(await envoyer('{'), 400, 'corps_invalide');
  verifier(await envoyer(' '.repeat(16_385)), 413, 'corps_trop_grand');
  assert.equal((await fenetre.lire(a)).corps.elements[0].etat, 'attente');
});

test('révoquer puis réaccorder un droit invalide la demande dont le corps est encore en transit', async (t) => {
  const pont = await demarrerPontLoopback({ envoyer: assert.fail });
  t.after(() => pont.fermer());
  pont.autoriser({ jeton: jetonA, projet: a.projet });
  demander(pont.ouvrirSession(a), a);
  const cible = new URL('/confirmation', pont.url);
  cible.search = new URLSearchParams({ projet: a.projet, session: a.session });
  const corps = JSON.stringify(confirmation);
  const requete = request(cible, {
    method: 'POST', signal: AbortSignal.timeout(5000), headers: {
      Expect: '100-continue', Authorization: 'Bearer ' + jetonA,
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(corps),
    },
  });
  const attenteCorps = once(requete, 'continue');
  const resultat = once(requete, 'response');
  requete.flushHeaders();
  await attenteCorps;
  pont.revoquer({ jeton: jetonA, projet: a.projet });
  pont.autoriser({ jeton: jetonA, projet: a.projet });
  requete.end(corps);
  const [reponse] = await resultat;
  const morceaux = [];
  for await (const morceau of reponse) morceaux.push(morceau);
  verifier({ statut: reponse.statusCode, corps: JSON.parse(Buffer.concat(morceaux)) }, 409, 'autorisation_modifiee');
  assert.equal((await client(pont.url, jetonA).lire(a)).corps.elements[0].etat, 'attente');
});

test('les ressources de démonstration sont bornées et ne remplacent pas une route protégée', async (t) => {
  const ressource = { type: 'application/json', corps: '{"labo":true}' };
  const pont = await demarrerPontLoopback({ envoyer: assert.fail,
    ressourcesDemo: new Map([['/configuration', ressource], ['/journal', ressource]]) });
  t.after(() => pont.fermer());
  const configuration = await fetch(new URL('/configuration', pont.url), { signal: AbortSignal.timeout(5000) });
  assert.equal(configuration.status, 200);
  assert.deepEqual(await configuration.json(), { labo: true });
  assert.match(configuration.headers.get('content-security-policy'), /frame-ancestors 'none'/u);
  verifier(await client(pont.url).lire(a), 401, 'authentification_requise');
});

test('les commandes de tour vérifient l’autorisation, l’époque et le format avant dispatch', async (t) => {
  const appels = [];
  const pont = await demarrerPontLoopback({ envoyer: assert.fail, tours: {
    demarrer: (contexte, charge) => {
      appels.push([contexte, charge]);
      return { statut: 200, corps: { verdict: 'demarre', tour: 'tour-attendu' } };
    },
    interrompre: (contexte, tour) => {
      appels.push([contexte, tour]);
      return { statut: 200, corps: { verdict: 'interruption_demandee' } };
    },
  } });
  t.after(() => pont.fermer());
  pont.autoriser({ jeton: jetonA, projet: a.projet });
  pont.ouvrirSession(a);
  const envoyer = (jeton, route, corps) => client(pont.url, jeton).appeler(route, a, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corps),
  });
  const charge = { texte: 'Tour synthétique', clientId: '00000000-0000-4000-8000-000000000001' };
  verifier(await envoyer(jetonB, '/tour/demarrer', { ...charge, epoque: a.epoque }), 401, 'authentification_requise');
  verifier(await envoyer(jetonA, '/tour/demarrer', { ...charge, epoque: 'ancien' }), 409, 'epoque_invalide');
  verifier(await envoyer(jetonA, '/tour/demarrer', { ...charge, epoque: a.epoque, clientId: 'sans uuid' }),
    400, 'corps_invalide');
  const lance = await envoyer(jetonA, '/tour/demarrer', { ...charge, epoque: a.epoque });
  assert.equal(lance.statut, 200);
  assert.deepEqual(lance.corps, { verdict: 'demarre', tour: 'tour-attendu' });
  verifier(await envoyer(jetonA, '/tour/interrompre', { epoque: a.epoque, tour: 'tour-attendu' }),
    200, 'interruption_demandee');
  assert.deepEqual(appels.map(([{ autorise, ...contexte }, objet]) => [contexte, objet]),
    [[a, charge], [a, 'tour-attendu']]);
  assert.ok(appels.every(([{ autorise }]) => autorise()));
  pont.revoquer({ jeton: jetonA, projet: a.projet });
  assert.ok(appels.every(([{ autorise }]) => !autorise()));
});

test('liste seulement les sessions du jeton courant', async (t) => {
  const pont = await demarrerPontLoopback({ envoyer: assert.fail });
  t.after(() => pont.fermer());
  pont.ouvrirSession({ ...a, titre: 'Atelier A' });
  pont.ouvrirSession({ ...b, titre: 'Atelier B' });
  pont.autoriser({ jeton: jetonA, projet: a.projet });
  const consulter = (jeton) => fetch(new URL('/sessions', pont.url), {
    headers: jeton ? { Authorization: 'Bearer ' + jeton } : {},
    signal: AbortSignal.timeout(5000),
  });
  assert.equal((await consulter()).status, 401);
  const lecture = await consulter(jetonA);
  assert.equal(lecture.status, 200);
  assert.deepEqual(await lecture.json(), { sessions: [{ projet: a.projet, session: a.session, titre: 'Atelier A' }] });
  pont.revoquer({ jeton: jetonA, projet: a.projet });
  assert.equal((await consulter(jetonA)).status, 401);
});

test('les lectures et confirmations excluent le projet expiré sans retirer un autre droit actif', async (t) => {
  let instant = 100;
  const pont = await demarrerPontLoopback({ envoyer: assert.fail, maintenant: () => instant });
  t.after(() => pont.fermer());
  demander(pont.ouvrirSession(a), a);
  pont.ouvrirSession(b);
  assert.throws(() => pont.autoriser({ jeton: jetonA, projet: a.projet, dureeMs: 0 }), /Durée/);
  pont.autoriser({ jeton: jetonA, projet: a.projet, dureeMs: 10 });
  pont.autoriser({ jeton: jetonA, projet: b.projet, dureeMs: 20 });
  const fenetre = client(pont.url, jetonA);
  instant = 109;
  assert.equal((await fenetre.lire(a)).statut, 200);
  pont.autoriser({ jeton: jetonA, projet: a.projet, dureeMs: 40 });

  instant = 110;
  verifier(await fenetre.lire(a), 403, 'projet_interdit');
  verifier(await fenetre.repondre(a, confirmation), 403, 'projet_interdit');
  assert.deepEqual((await fenetre.appeler('/sessions', a)).corps.sessions,
    [{ projet: b.projet, session: b.session, titre: b.session }]);
  instant = 120;
  verifier(await fenetre.appeler('/sessions', a), 401, 'authentification_requise');
});

test('la rotation du jeton ne redonne pas le droit à un tour en attente de dispatch', async (t) => {
  let instant = 100;
  let mutations = 0;
  const entree = Promise.withResolvers();
  const barriere = Promise.withResolvers();
  const pont = await demarrerPontLoopback({
    envoyer: assert.fail, maintenant: () => instant,
    tours: {
      async demarrer({ autorise }) {
        entree.resolve();
        await barriere.promise;
        if (!autorise()) return { statut: 403, corps: { verdict: 'projet_interdit' } };
        mutations++;
        return { statut: 200, corps: { verdict: 'demarre' } };
      },
    },
  });
  t.after(() => pont.fermer());
  pont.ouvrirSession(a);
  pont.autoriser({ jeton: jetonA, projet: a.projet, dureeMs: 10 });
  const demanderTour = (jeton) => client(pont.url, jeton).appeler('/tour/demarrer', a, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ epoque: a.epoque, texte: 'Tour synthétique',
      clientId: '00000000-0000-4000-8000-000000000001' }),
  });
  const tourSuspendu = demanderTour(jetonA);
  try {
    await Promise.race([tourSuspendu, entree.promise]);
    instant = 110;
    pont.autoriser({ jeton: jetonB, projet: a.projet, dureeMs: 10 });
  } finally {
    barriere.resolve();
  }
  verifier(await tourSuspendu, 403, 'projet_interdit');
  assert.equal(mutations, 0);
  verifier(await demanderTour(jetonB), 200, 'demarre');
  assert.equal(mutations, 1);
});

const originePublique = 'https://oxx.exemple.invalid';
const hotePublic = new URL(originePublique).host;
const emailPublic = 'membre@exemple.invalid';
const identifiantLocal = 'compte-local';
const assertionValide = 'assertion-synthetique';
const sessionPublique = new URLSearchParams({ projet: a.projet, session: a.session });

async function ouvrirAvecCloudflare(t, { tours, envoyer = assert.fail, sondeDisponibilite } = {}) {
  const secret = randomBytes(32).toString('base64url');
  const authentification = await creerAuthentification({
    comptes: [{ identifiant: identifiantLocal, secret, projets: [b.projet] }],
  });
  const identite = { assertion: assertionValide, email: emailPublic, sujet: 'sujet-test', expiration: Date.now() + 60_000 };
  let verifications = 0;
  const pont = await demarrerPontLoopback({
    envoyer, authentification, origineHttps: originePublique, moteur: 'moteur-test', tours, sondeDisponibilite,
    ressourcesDemo: new Map([['/', { type: 'text/html', corps: '<main>OXX</main>' }]]),
    accesCloudflare: {
      async verifier(requete) {
        verifications++;
        const assertion = requete.headers['cf-access-jwt-assertion'];
        if (assertion === assertionValide) return identite;
        if (assertion === 'email-inconnu') return { ...identite, assertion, email: 'inconnu@exemple.invalid' };
        if (assertion === 'sans-projet') return { ...identite, assertion, email: 'vide@exemple.invalid' };
        if (assertion === 'sans-sujet') return { ...identite, assertion, sujet: undefined };
      },
      comptes: [
        { email: emailPublic, identifiant: 'compte-access', projets: [a.projet] },
        { email: 'vide@exemple.invalid', identifiant: 'compte-sans-projet', projets: [] },
      ],
    },
  });
  t.after(() => pont.fermer());
  const journal = pont.ouvrirSession(a);
  demander(journal, a);
  pont.ouvrirSession(b);

  function ouvrirRequete(route, { assertion = assertionValide, publique = true, corps, headers = {},
    attendreCorps = false } = {}) {
    const body = corps && JSON.stringify(corps);
    const requete = request(new URL(route, pont.url), {
      method: corps ? 'POST' : 'GET', signal: AbortSignal.timeout(5000),
      headers: Array.isArray(headers) ? headers : {
        ...(publique && { Host: hotePublic }),
        ...(assertion && { 'Cf-Access-Jwt-Assertion': assertion }),
        ...(corps && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
          Origin: publique ? originePublique : pont.url }),
        ...(attendreCorps && { Expect: '100-continue' }), ...headers,
      },
    });
    const resultat = once(requete, 'response').then(async ([reponse]) => {
      const morceaux = [];
      for await (const morceau of reponse) morceaux.push(morceau);
      const texte = Buffer.concat(morceaux).toString('utf8');
      return { statut: reponse.statusCode, entetes: reponse.headers,
        corps: reponse.headers['content-type'].startsWith('application/json') ? JSON.parse(texte) : texte };
    });
    if (!attendreCorps) requete.end(body);
    return { requete, body, resultat };
  }

  return { pont, ouvrirRequete, appeler: (route, options) => ouvrirRequete(route, options).resultat,
    identite, secret, journal, verifications: () => verifications };
}

test('la disponibilité reste locale et ne communique aucun détail de la sonde', async (t) => {
  let etat = 'pret';
  let appels = 0;
  const { appeler } = await ouvrirAvecCloudflare(t, {
    sondeDisponibilite() {
      appels++;
      if (etat === 'erreur') throw new Error('détail local');
      return { lecture: true, tours: etat, detail: 'détail local' };
    },
  });
  verifier(await appeler('/disponibilite'), 404, 'route_inconnue');
  verifier(await appeler('/disponibilite', { publique: false, headers: { Origin: originePublique } }),
    403, 'origine_interdite');
  verifier(await appeler('/disponibilite', { publique: false, corps: {} }), 404, 'route_inconnue');
  assert.equal(appels, 0);
  for (etat of ['pret', 'occupe', 'indisponible', 'inconnu']) {
    const { statut, entetes, corps } = await appeler('/disponibilite', { publique: false });
    assert.equal(statut, 200);
    assert.equal(entetes['cache-control'], 'no-store');
    assert.deepEqual(corps, { service: 'oxx', version: 1, lecture: true, tours: etat });
  }
  for (etat of ['malforme', 'erreur']) {
    const { corps } = await appeler('/disponibilite', { publique: false });
    assert.deepEqual(corps, { service: 'oxx', version: 1, lecture: false, tours: 'inconnu' });
  }
  assert.equal(appels, 6);
});

test('Cloudflare Access exige une origine HTTPS et une authentification locale', async () => {
  const accesCloudflare = { verifier: assert.fail, comptes: [] };
  await assert.rejects(demarrerPontLoopback({ envoyer: assert.fail, accesCloudflare }), /origine HTTPS authentifiée/u);
  await assert.rejects(demarrerPontLoopback({ envoyer: assert.fail, origineHttps: originePublique, accesCloudflare }),
    /origine HTTPS authentifiée/ui);
});

test('le pont réserve les droits publics à l’email signé et isole les identifiants locaux', async (t) => {
  const envois = [];
  const { appeler, secret, pont, verifications } = await ouvrirAvecCloudflare(t, {
    envoyer: (...args) => envois.push(args),
  });
  const configuration = { authentification: true, tours: false, moteur: 'moteur-test' };
  const connexionLocale = await appeler('/auth/connexion', { publique: false, assertion: null,
    corps: { identifiant: identifiantLocal, secret } });
  assert.equal(connexionLocale.statut, 200);
  assert.equal(verifications(), 0);
  const headers = { Authorization: 'Bearer ' + connexionLocale.corps.jeton,
    Cookie: connexionLocale.entetes['set-cookie'][0].split(';')[0] };

  verifier(await appeler('/configuration', { assertion: null, headers }), 401, 'authentification_requise');
  verifier(await appeler('/configuration', { assertion: 'sans-sujet' }), 401, 'authentification_requise');
  const inconnue = await appeler('/configuration', { assertion: 'email-inconnu' });
  assert.equal(inconnue.statut, 200);
  assert.deepEqual(inconnue.corps, { ...configuration, accesCloudflare: true });
  assert.equal((await appeler('/', { assertion: 'email-inconnu' })).corps, '<main>OXX</main>');
  for (const assertion of ['email-inconnu', 'sans-projet']) {
    verifier(await appeler('/auth/renouveler', { assertion, corps: {}, headers }), 403, 'aucun_projet');
    verifier(await appeler('/sessions', { assertion, headers }), 403, 'aucun_projet');
    verifier(await appeler('/journal?' + sessionPublique, { assertion, headers }), 403, 'aucun_projet');
  }

  verifier(await appeler('/auth/renouveler', { corps: {}, headers: { Origin: pont.url } }), 403, 'origine_interdite');
  verifier(await appeler('/auth/renouveler', { corps: { identifiant: 'compte-access' } }), 400, 'corps_invalide');
  verifier(await appeler('/auth/connexion', { corps: { identifiant: identifiantLocal, secret } }), 404, 'route_inconnue');
  verifier(await appeler('/auth/deconnexion', { corps: {} }), 404, 'route_inconnue');
  const renouvellement = await appeler('/auth/renouveler', { corps: {}, headers });
  assert.equal(renouvellement.statut, 200);
  assert.deepEqual(renouvellement.corps, { identifiant: 'compte-access' });
  assert.equal(renouvellement.entetes['set-cookie'], undefined);

  assert.deepEqual((await appeler('/sessions', { headers })).corps,
    { sessions: [{ projet: a.projet, session: a.session, titre: a.session }] });
  assert.equal((await appeler('/journal?' + sessionPublique, { headers })).statut, 200);
  const autre = new URLSearchParams({ projet: b.projet, session: b.session });
  verifier(await appeler('/journal?' + autre, { headers }), 403, 'projet_interdit');
  verifier(await appeler('/confirmation?' + autre, { corps: confirmation, headers }), 403, 'projet_interdit');
  verifier(await appeler('/confirmation?' + sessionPublique, { corps: confirmation, headers }), 200, 'envoyee');
  assert.equal(envois.length, 1);

  assert.equal((await appeler('/configuration', { publique: false })).corps.accesCloudflare, undefined);
  verifier(await appeler('/sessions', { publique: false }), 401, 'authentification_requise');
  assert.deepEqual((await appeler('/sessions', { publique: false, headers })).corps,
    { sessions: [{ projet: b.projet, session: b.session, titre: b.session }] });
  verifier(await appeler('/sessions', { publique: false, headers: { ...headers, Origin: originePublique } }),
    403, 'origine_interdite');
  for (const doubles of [['Host', hotePublic], ['Origin', originePublique, 'Origin', originePublique]]) {
    verifier(await appeler('/configuration', { headers: ['Host', hotePublic, ...doubles] }), 403, 'origine_interdite');
  }
});

test('le pont recoupe le sujet après le corps et bloque un tour OXX dont le JWT expire avant le dispatch', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const entree = Promise.withResolvers();
  const reprise = Promise.withResolvers();
  let mutations = 0;
  const { appeler, ouvrirRequete, identite, journal, verifications } = await ouvrirAvecCloudflare(t, {
    tours: {
      async demarrer({ autorise }) {
        entree.resolve();
        await reprise.promise;
        if (!autorise()) return { statut: 403, corps: { verdict: 'projet_interdit' } };
        mutations++;
        return { statut: 200, corps: { verdict: 'demarre' } };
      },
    },
  });
  const { requete, body, resultat } = ouvrirRequete('/confirmation?' + sessionPublique, {
    corps: confirmation, attendreCorps: true,
  });
  const attenteCorps = once(requete, 'continue');
  requete.flushHeaders();
  await Promise.race([attenteCorps, resultat]);
  identite.sujet = 'autre-sujet';
  requete.end(body);
  verifier(await resultat, 409, 'autorisation_modifiee');
  assert.equal(verifications(), 2);
  assert.equal(journal.lire({ session: a.session }).elements[0].etat, 'attente');

  const lancer = () => appeler('/tour/demarrer?' + sessionPublique, { corps: {
    epoque: a.epoque, texte: 'Tour synthétique', clientId: '00000000-0000-4000-8000-000000000001',
  } });
  const tourSuspendu = lancer();
  try {
    await Promise.race([entree.promise, tourSuspendu]);
    assert.equal(verifications(), 4);
    t.mock.timers.setTime(identite.expiration);
  } finally {
    reprise.resolve();
  }
  verifier(await tourSuspendu, 403, 'projet_interdit');
  verifier(await lancer(), 401, 'authentification_requise');
  assert.equal(mutations, 0);
});

// Comptes Access multiples : adresses et identités de copie uniquement.
const emailPremiere = 'premiere@copie.invalid';
const emailSeconde = 'seconde@copie.invalid';
const emailTierce = 'tierce@copie.invalid';
const assertionsCopie = new Map([
  ['assertion-premiere', emailPremiere],
  ['assertion-seconde', emailSeconde],
  ['assertion-tierce', emailTierce],
  ['assertion-casse', 'Premiere@copie.invalid'],
]);

test('la validation des comptes Access exige une association explicite, unique et sans écho des adresses', () => {
  const premier = { email: emailPremiere, identifiant: 'identite-1', projets: [a.projet] };
  const second = { email: emailSeconde, identifiant: 'identite-2', projets: [b.projet] };
  const index = indexerComptesCloudflare([premier, second]);
  assert.deepEqual([...index.keys()], [emailPremiere, emailSeconde]);
  assert.deepEqual([...index.get(emailSeconde).projets.keys()], [b.projet]);
  assert.equal(indexerComptesCloudflare([{ ...second, projets: [] }]).get(emailSeconde).projets.size, 0);
  for (const comptes of [
    undefined, [], [null], ['texte'], [premier, premier],
    [premier, { ...second, email: 'PREMIERE@copie.invalid' }],
    [premier, { ...second, identifiant: premier.identifiant }],
    [{ ...premier, role: 'admin' }],
    [{ email: premier.email, identifiant: premier.identifiant }],
    [{ ...premier, projets: a.projet }],
    [{ ...premier, projets: [a.projet, a.projet] }],
    [{ ...premier, projets: [''] }],
    [{ ...premier, email: 'sans-domaine@local' }],
    [{ ...premier, email: ' ' + emailPremiere }],
    [{ ...premier, identifiant: ' identite-1' }],
    [{ ...premier, identifiant: 'identite\u0000' }],
  ]) {
    assert.throws(() => indexerComptesCloudflare(comptes), (erreur) => {
      assert.match(erreur.message, /^Comptes? Cloudflare Access invalides?/u);
      assert.equal(/@|identite/u.test(erreur.message), false);
      return true;
    });
  }
});

async function ouvrirComptesAccess(t, comptes, envois = [], tours = undefined) {
  const secret = randomBytes(32).toString('base64url');
  const authentification = await creerAuthentification({
    comptes: [{ identifiant: identifiantLocal, secret, projets: [a.projet, b.projet] }],
  });
  const expiration = Date.now() + 60_000;
  const pont = await demarrerPontLoopback({
    envoyer: (...args) => envois.push(args), authentification, origineHttps: originePublique, tours,
    accesCloudflare: {
      // Vérificateur injecté : la signature réelle reste éprouvée par acces-cloudflare.mjs.
      async verifier(requete) {
        const assertion = requete.headers['cf-access-jwt-assertion'];
        const email = assertionsCopie.get(assertion);
        return email && { assertion, email, sujet: 'sujet-' + assertion, expiration };
      },
      comptes,
    },
  });
  t.after(() => pont.fermer());
  demander(pont.ouvrirSession(a), a);
  demander(pont.ouvrirSession(b), b);

  async function appeler(route, assertion, { corps, headers = {}, publique = true } = {}) {
    const body = corps && JSON.stringify(corps);
    const requete = request(new URL(route, pont.url), {
      method: corps ? 'POST' : 'GET', signal: AbortSignal.timeout(5000), headers: {
        ...(publique && { Host: hotePublic }),
        ...(assertion && { 'Cf-Access-Jwt-Assertion': assertion }),
        ...(corps && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
          Origin: publique ? originePublique : pont.url }),
        ...headers,
      },
    });
    const attente = once(requete, 'response');
    requete.end(body);
    const [reponse] = await attente;
    const morceaux = [];
    for await (const morceau of reponse) morceaux.push(morceau);
    const texte = Buffer.concat(morceaux).toString('utf8');
    // Aucune réponse du pont ne publie une adresse.
    assert.equal(texte.includes('@'), false);
    return { statut: reponse.statusCode, corps: JSON.parse(texte) };
  }
  const connexion = await appeler('/auth/connexion', null, { publique: false,
    corps: { identifiant: identifiantLocal, secret } });
  assert.equal(connexion.statut, 200);
  return { appeler, jetonLocal: connexion.corps.jeton };
}

test('deux identités Access distinctes gardent leur périmètre et une troisième assertion signée est refusée', async (t) => {
  const envois = [];
  const { appeler, jetonLocal } = await ouvrirComptesAccess(t, [
    { email: emailPremiere, identifiant: 'identite-1', projets: [a.projet] },
    { email: emailSeconde, identifiant: 'identite-2', projets: [b.projet] },
  ], envois);
  const bearer = { Authorization: 'Bearer ' + jetonLocal };
  const cibleA = new URLSearchParams({ projet: a.projet, session: a.session });
  const cibleB = new URLSearchParams({ projet: b.projet, session: b.session });

  for (const assertion of ['assertion-premiere', 'assertion-seconde']) {
    assert.deepEqual((await appeler('/configuration', assertion)).corps,
      { authentification: true, tours: false, accesCloudflare: true });
    verifier(await appeler('/auth/connexion', assertion, { corps: { identifiant: identifiantLocal, secret: 'x' } }),
      404, 'route_inconnue');
  }
  assert.deepEqual((await appeler('/auth/renouveler', 'assertion-premiere', { corps: {} })).corps,
    { identifiant: 'identite-1' });
  assert.deepEqual((await appeler('/auth/renouveler', 'assertion-seconde', { corps: {} })).corps,
    { identifiant: 'identite-2' });
  assert.deepEqual((await appeler('/sessions', 'assertion-premiere')).corps.sessions.map(({ projet }) => projet), [a.projet]);
  assert.deepEqual((await appeler('/sessions', 'assertion-seconde')).corps.sessions.map(({ projet }) => projet), [b.projet]);
  assert.equal((await appeler('/journal?' + cibleA, 'assertion-premiere')).statut, 200);
  assert.equal((await appeler('/journal?' + cibleB, 'assertion-seconde')).statut, 200);
  verifier(await appeler('/journal?' + cibleB, 'assertion-premiere'), 403, 'projet_interdit');
  verifier(await appeler('/journal?' + cibleA, 'assertion-seconde'), 403, 'projet_interdit');
  // Le jeton local valide pour A et B n’élargit pas le périmètre Access et n’ouvre rien sans assertion.
  verifier(await appeler('/journal?' + cibleB, 'assertion-premiere', { headers: bearer }), 403, 'projet_interdit');
  verifier(await appeler('/sessions', null, { headers: bearer }), 401, 'authentification_requise');
  verifier(await appeler('/confirmation?' + cibleB, 'assertion-premiere', { corps: confirmation, headers: bearer }),
    403, 'projet_interdit');

  // Assertion signée mais adresse non associée, ou casse différente : aucun droit, aucun envoi.
  for (const assertion of ['assertion-tierce', 'assertion-casse']) {
    verifier(await appeler('/auth/renouveler', assertion, { corps: {}, headers: bearer }), 403, 'aucun_projet');
    verifier(await appeler('/sessions', assertion, { headers: bearer }), 403, 'aucun_projet');
    verifier(await appeler('/journal?' + cibleA, assertion, { headers: bearer }), 403, 'aucun_projet');
    verifier(await appeler('/confirmation?' + cibleA, assertion, { corps: confirmation, headers: bearer }),
      403, 'aucun_projet');
  }
  verifier(await appeler('/sessions', 'assertion-inconnue'), 401, 'authentification_requise');
  assert.deepEqual(envois, []);

  verifier(await appeler('/confirmation?' + cibleA, 'assertion-premiere', { corps: confirmation }), 200, 'envoyee');
  assert.deepEqual(envois.map(([contexte]) => contexte.projet), [a.projet]);
  // La boucle locale garde le compte local et son propre périmètre.
  assert.deepEqual((await appeler('/sessions', null, { publique: false, headers: bearer })).corps.sessions
    .map(({ projet }) => projet).sort(), [a.projet, b.projet]);
});

test('un projet partagé par deux adresses donne à chacune le même fil et la même confirmation unique', async (t) => {
  const envois = [];
  const { appeler } = await ouvrirComptesAccess(t, [
    { email: emailPremiere, identifiant: 'identite-1', projets: [a.projet] },
    { email: emailSeconde, identifiant: 'identite-2', projets: [a.projet] },
  ], envois);
  const cibleA = new URLSearchParams({ projet: a.projet, session: a.session });
  const cibleB = new URLSearchParams({ projet: b.projet, session: b.session });
  for (const assertion of ['assertion-premiere', 'assertion-seconde']) {
    assert.deepEqual((await appeler('/sessions', assertion)).corps,
      { sessions: [{ projet: a.projet, session: a.session, titre: a.session }] });
    verifier(await appeler('/journal?' + cibleB, assertion), 403, 'projet_interdit');
  }
  verifier(await appeler('/confirmation?' + cibleA, 'assertion-premiere', { corps: confirmation }), 200, 'envoyee');
  verifier(await appeler('/confirmation?' + cibleA, 'assertion-seconde', { corps: confirmation }),
    409, 'demande_indisponible');
  assert.equal(envois.length, 1);
  const vuSeconde = (await appeler('/journal?' + cibleA, 'assertion-seconde')).corps;
  const vuPremiere = (await appeler('/journal?' + cibleA, 'assertion-premiere')).corps;
  assert.equal(vuSeconde.elements.length, 1);
  assert.deepEqual(vuSeconde.elements, vuPremiere.elements);
  verifier(await appeler('/sessions', 'assertion-tierce'), 403, 'aucun_projet');
});

// Liaison Web d’identité : contexte obtenu sous une identité, cookie Access renouvelé avec une autre dans le même onglet.
// Identités et adresses de copie uniquement ; envois et tours sont des effets factices enregistrés.
test('après un changement d’identité Access, aucun état de l’ancien compte n’est autorisé et la liaison ne donne aucun droit', async (t) => {
  const envois = [];
  const appelsTours = [];
  const { appeler } = await ouvrirComptesAccess(t, [
    // Seul a.projet est explicitement commun aux deux comptes.
    { email: emailPremiere, identifiant: 'identite-1', projets: [a.projet, b.projet] },
    { email: emailSeconde, identifiant: 'identite-2', projets: [a.projet] },
  ], envois, {
    demarrer(contexte, charge) {
      appelsTours.push(['demarrer', contexte.projet, charge.texte]);
      return { statut: 200, corps: { verdict: 'demarre', tour: 'tour-factice' } };
    },
    interrompre(contexte, tour) {
      appelsTours.push(['interrompre', contexte.projet, tour]);
      return { statut: 200, corps: { verdict: 'interruption_demandee' } };
    },
  });
  const cibleA = new URLSearchParams({ projet: a.projet, session: a.session });
  const cibleB = new URLSearchParams({ projet: b.projet, session: b.session });
  const lie = (identifiant) => ({ 'X-Oxx-Identite': encodeURIComponent(identifiant) });
  const tour = (route, assertion, headers, corps) => appeler(route + '?' + cibleA, assertion, { headers,
    corps: { epoque: a.epoque, ...corps } });
  const brouillonAncien = { texte: 'Brouillon factice du premier compte', clientId: '00000000-0000-4000-8000-0000000000a1' };

  // Sans liaison (CLI, Windows) : périmètres inchangés, seul a.projet est partagé.
  assert.deepEqual((await appeler('/sessions', 'assertion-premiere')).corps.sessions.map(({ projet }) => projet),
    [a.projet, b.projet]);
  assert.deepEqual((await appeler('/sessions', 'assertion-seconde')).corps.sessions.map(({ projet }) => projet),
    [a.projet]);
  verifier(await appeler('/journal?' + cibleB, 'assertion-seconde'), 403, 'projet_interdit');

  // Renouvellement du même compte : la liaison conforme laisse passer lecture et liste.
  assert.equal((await appeler('/sessions', 'assertion-premiere', { headers: lie('identite-1') })).statut, 200);
  assert.equal((await appeler('/journal?' + cibleA, 'assertion-premiere', { headers: lie('identite-1') })).statut, 200);

  // Cookie renouvelé avec la seconde identité : tout contexte lié à identite-1 est refusé, même sur le projet commun.
  const ancien = lie('identite-1');
  for (const resultat of [
    await appeler('/sessions', 'assertion-seconde', { headers: ancien }),
    await appeler('/journal?' + cibleA, 'assertion-seconde', { headers: ancien }),
    await appeler('/journal?' + cibleB, 'assertion-seconde', { headers: ancien }),
    await appeler('/confirmation?' + cibleA, 'assertion-seconde', { headers: ancien, corps: confirmation }),
    await appeler('/confirmation?' + cibleB, 'assertion-seconde', { headers: ancien, corps: { ...confirmation, epoque: b.epoque } }),
    await tour('/tour/demarrer', 'assertion-seconde', ancien, brouillonAncien),
    await tour('/tour/interrompre', 'assertion-seconde', ancien, { tour: confirmation.tour }),
  ]) verifier(resultat, 409, 'identite_modifiee');
  // Un compte sans association ou une identité inventée n’obtient rien non plus.
  verifier(await appeler('/journal?' + cibleA, 'assertion-tierce', { headers: ancien }), 409, 'identite_modifiee');
  verifier(await appeler('/journal?' + cibleA, 'assertion-premiere', { headers: lie('identite-inventee') }),
    409, 'identite_modifiee');
  assert.deepEqual(envois, []);
  assert.deepEqual(appelsTours, []);
  // La confirmation en attente de l’ancien contexte reste ouverte : aucun effet n’a été produit.
  const etat = (assertion, cible) => appeler('/journal?' + cible, assertion).then(({ corps }) => corps.elements[0].etat);
  assert.equal(await etat('assertion-premiere', cibleA), 'attente');
  assert.equal(await etat('assertion-premiere', cibleB), 'attente');

  // Liaison conforme mais périmètre absent : la liaison n’accorde aucun droit.
  verifier(await appeler('/journal?' + cibleB, 'assertion-seconde', { headers: lie('identite-2') }), 403, 'projet_interdit');
  verifier(await appeler('/confirmation?' + cibleB, 'assertion-seconde',
    { headers: lie('identite-2'), corps: { ...confirmation, epoque: b.epoque } }), 403, 'projet_interdit');
  verifier(await appeler('/sessions', 'assertion-tierce', { headers: lie('identite-2') }), 409, 'identite_modifiee');

  // Liaison malformée ou répétée : refus sans effet.
  for (const headers of [{ 'X-Oxx-Identite': '%E0%A4%A' }, { 'X-Oxx-Identite': '%20identite-1' },
    { 'X-Oxx-Identite': ['identite-1', 'identite-1'] }]) {
    verifier(await appeler('/journal?' + cibleA, 'assertion-premiere', { headers }), 400, 'identite_invalide');
  }

  // Le renouvellement reste le moyen d’apprendre la nouvelle identité ; la liaison y est ignorée.
  assert.deepEqual((await appeler('/auth/renouveler', 'assertion-seconde', { corps: {}, headers: ancien })).corps,
    { identifiant: 'identite-2' });

  // Le nouveau contexte du second compte n’agit que sur le projet commun, une seule fois pour la confirmation.
  const nouveau = lie('identite-2');
  assert.deepEqual((await appeler('/sessions', 'assertion-seconde', { headers: nouveau })).corps.sessions
    .map(({ projet }) => projet), [a.projet]);
  verifier(await appeler('/confirmation?' + cibleA, 'assertion-seconde', { headers: nouveau, corps: confirmation }),
    200, 'envoyee');
  verifier(await appeler('/confirmation?' + cibleA, 'assertion-premiere', { headers: ancien, corps: confirmation }),
    409, 'demande_indisponible');
  assert.deepEqual(envois.map(([contexte]) => contexte.projet), [a.projet]);
  assert.equal((await tour('/tour/demarrer', 'assertion-seconde', nouveau,
    { texte: 'Message factice du second compte', clientId: '00000000-0000-4000-8000-0000000000b2' })).statut, 200);
  assert.deepEqual(appelsTours, [['demarrer', a.projet, 'Message factice du second compte']]);
  // Le brouillon de l’ancien compte n’a jamais atteint le moteur factice.
  assert.equal(appelsTours.some(([, , texte]) => texte === brouillonAncien.texte), false);
});

// Un identifiant valide (128 unités, hors contrôle) doit rester liable : 128 caractères BMP sur 3 octets
// s’encodent en 1152 caractères, au-delà de l’ancienne borne de 1024 qui bloquait ce compte légitime.
test('une identité Access longue et non ASCII reste liable sans élargir ni assouplir le refus', async (t) => {
  const longue = '期'.repeat(128);
  const envois = [];
  const { appeler } = await ouvrirComptesAccess(t, [
    { email: emailPremiere, identifiant: longue, projets: [a.projet] },
    { email: emailSeconde, identifiant: 'identite-2', projets: [a.projet] },
  ], envois);
  const cibleA = new URLSearchParams({ projet: a.projet, session: a.session });
  const cibleB = new URLSearchParams({ projet: b.projet, session: b.session });
  const lie = (identifiant) => ({ 'X-Oxx-Identite': encodeURIComponent(identifiant) });
  assert.equal(lie(longue)['X-Oxx-Identite'].length, 1152);
  assert.deepEqual((await appeler('/auth/renouveler', 'assertion-premiere', { corps: {} })).corps, { identifiant: longue });
  assert.deepEqual((await appeler('/sessions', 'assertion-premiere', { headers: lie(longue) })).corps.sessions
    .map(({ projet }) => projet), [a.projet]);
  assert.equal((await appeler('/journal?' + cibleA, 'assertion-premiere', { headers: lie(longue) })).statut, 200);
  // La liaison conforme n’ouvre aucun projet hors périmètre.
  verifier(await appeler('/journal?' + cibleB, 'assertion-premiere', { headers: lie(longue) }), 403, 'projet_interdit');
  // Autre compte courant ou identité différente : refus.
  verifier(await appeler('/journal?' + cibleA, 'assertion-seconde', { headers: lie(longue) }), 409, 'identite_modifiee');
  verifier(await appeler('/confirmation?' + cibleA, 'assertion-seconde', { headers: lie(longue), corps: confirmation }),
    409, 'identite_modifiee');
  // Au-delà de 128 unités décodées ou de 1152 caractères bruts : invalide.
  verifier(await appeler('/journal?' + cibleA, 'assertion-premiere', { headers: lie('期'.repeat(129)) }), 400, 'identite_invalide');
  verifier(await appeler('/journal?' + cibleA, 'assertion-premiere', { headers: { 'X-Oxx-Identite': 'a'.repeat(1153) } }),
    400, 'identite_invalide');
  assert.deepEqual(envois, []);
  verifier(await appeler('/confirmation?' + cibleA, 'assertion-premiere', { headers: lie(longue), corps: confirmation }),
    200, 'envoyee');
  assert.equal(envois.length, 1);
});

test('le service refuse au démarrage une configuration Access ambiguë ou invalide sans citer les adresses', async (t) => {
  const dossier = await mkdtemp(join(tmpdir(), 'oxx-acces-comptes-'));
  t.after(() => rm(dossier, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('./demo-web-codex.mjs', import.meta.url));
  const base = Object.fromEntries(Object.entries(process.env)
    .filter(([cle]) => /^(path|systemroot|windir|comspec|pathext|temp|tmp|systemdrive)$/iu.test(cle)));
  Object.assign(base, { OXX_IDENTIFIANT: identifiantLocal, OXX_SECRET: randomBytes(32).toString('base64url'),
    OXX_ACCESS_ISSUER: 'https://copie.cloudflareaccess.com', OXX_ACCESS_AUDIENCE: 'ab'.repeat(32) });
  const valides = [
    { email: emailPremiere, identifiant: 'identite-1', projets: ['projets'] },
    { email: emailSeconde, identifiant: 'identite-2', projets: [] },
  ];
  function demarrer(env) {
    try {
      execFileSync(process.execPath, [script, process.execPath, dossier, '--service'],
        { env: { ...base, ...env }, timeout: 30_000, windowsHide: true, stdio: 'pipe' });
      return '';
    } catch (erreur) { return String(erreur.stderr); }
  }
  const comptes = (liste) => ({ OXX_ACCESS_COMPTES: JSON.stringify(liste) });
  for (const [env, attendu] of [
    [{ ...comptes(valides), OXX_ACCESS_EMAIL: emailPremiere }, /ambigu/u],
    [{ OXX_ACCESS_COMPTES: '{' }, /tableau JSON/u],
    [comptes([]), /tableau JSON/u],
    [comptes([{ ...valides[0], projets: ['autre'] }]), /p.rim.tre explicite/u],
    [comptes([{ email: emailPremiere, identifiant: 'identite-1' }]), /exactement email/u],
    [comptes([valides[0], { ...valides[1], identifiant: 'identite-1' }]), /invalides ou ambigus/u],
    [comptes([valides[0], { ...valides[1], email: 'PREMIERE@copie.invalid' }]), /invalides ou ambigus/u],
    [{ ...comptes(valides), OXX_ACCESS_ISSUER: 'https://exemple.invalid' }, /metteur ou audience/u],
    // Configuration acceptée : le refus suivant vient du registre, après le bloc Access et avant l’app-server.
    [comptes(valides), /registre d.admission est requis/u],
    [{ OXX_ACCESS_EMAIL: emailPremiere }, /registre d.admission est requis/u],
  ]) {
    const sortie = demarrer(env);
    assert.match(sortie, attendu);
    assert.equal(/premiere@|seconde@|PREMIERE@/u.test(sortie), false);
  }
});

// Identités de service Access (Service Tokens) : Client ID, clés, émetteur et assertions de copie uniquement.
// La forme common_name/sub vide suit la documentation Cloudflare ; celle du compte réel reste à mesurer.
const emetteurCopie = 'https://copie.cloudflareaccess.com';
const audienceCopie = 'c'.repeat(64);
const paireCopie = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwkCopie = { ...paireCopie.publicKey.export({ format: 'jwk' }), kid: 'cle-copie', alg: 'RS256', use: 'sig' };
const autreCleCopie = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
function signerCopie(charge, { cle = paireCopie.privateKey, entete = {} } = {}) {
  const encoder = (objet) => Buffer.from(JSON.stringify(objet)).toString('base64url');
  const donnees = encoder({ alg: 'RS256', kid: jwkCopie.kid, ...entete }) + '.' + encoder({
    iss: emetteurCopie, aud: [audienceCopie], exp: Math.floor(Date.now() / 1000) + 300, type: 'app', ...charge });
  return donnees + '.' + sign('RSA-SHA256', Buffer.from(donnees), cle).toString('base64url');
}
const clientCli = '0'.repeat(31) + '1.access';
const clientWindows = '0'.repeat(31) + '2.access';
const clientNavigateur = '0'.repeat(31) + '3.access';
const clientInconnu = '0'.repeat(31) + '9.access';
const secretClientCopie = 'secret-synthetique-jamais-journalise';
const jwtService = (clientId, charge = {}, options) => signerCopie({ sub: '', common_name: clientId, ...charge }, options);
const jwtHumain = (email, charge = {}) => signerCopie({ email, sub: 'sujet-' + email.split('@')[0], ...charge });
const servicesCopie = [
  { canal: 'cli', clientId: clientCli, identifiant: 'agent-cli', projets: [a.projet] },
  { canal: 'windows', clientId: clientWindows, identifiant: 'agent-windows', projets: [b.projet] },
  // a.projet est explicitement partagé entre l’agent CLI, l’agent navigateur et le compte humain.
  { canal: 'navigateur', clientId: clientNavigateur, identifiant: 'agent-navigateur', projets: [a.projet] },
];

async function ouvrirServicesAccess(t, { services = servicesCopie, envois = [], journal } = {}) {
  const authentification = await creerAuthentification({
    comptes: [{ identifiant: identifiantLocal, secret: randomBytes(32).toString('base64url'), projets: [a.projet, b.projet] }],
  });
  const pont = await demarrerPontLoopback({
    envoyer: (...args) => envois.push(args), authentification, origineHttps: originePublique,
    accesCloudflare: {
      verifier: creerVerificationAccess({ emetteur: emetteurCopie, audience: audienceCopie,
        chargerCles: async () => ({ keys: [jwkCopie] }) }),
      comptes: [{ email: emailPremiere, identifiant: 'humain-1', projets: [a.projet] }],
      // services: null simule l’absence de configuration des services (mode non choisi).
      ...(services !== null && { services }),
      ...(journal && { journaliser: (evenement) => journal.push(evenement) }),
    },
  });
  t.after(() => pont.fermer());
  const journalA = pont.ouvrirSession(a);
  demander(journalA, a);
  demander(pont.ouvrirSession(b), b);

  function ouvrir(route, assertion, { corps, headers = {}, attendreCorps = false } = {}) {
    const body = corps && JSON.stringify(corps);
    const requete = request(new URL(route, pont.url), {
      method: corps ? 'POST' : 'GET', signal: AbortSignal.timeout(5000), headers: {
        Host: hotePublic,
        ...(assertion && { 'Cf-Access-Jwt-Assertion': assertion }),
        ...(corps && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Origin: originePublique }),
        ...(attendreCorps && { Expect: '100-continue' }), ...headers,
      },
    });
    const resultat = once(requete, 'response').then(async ([reponse]) => {
      const morceaux = [];
      for await (const morceau of reponse) morceaux.push(morceau);
      const texte = Buffer.concat(morceaux).toString('utf8');
      assert.equal(texte.includes('@') || texte.includes('.access'), false, 'Une réponse publie une adresse ou un Client ID.');
      return { statut: reponse.statusCode, corps: JSON.parse(texte) };
    });
    if (!attendreCorps) requete.end(body);
    return { requete, body, resultat };
  }
  return { pont, journalA, ouvrir, appeler: (route, assertion, options) => ouvrir(route, assertion, options).resultat };
}

test('les identités de service sont bornées à trois canaux distincts, sans fusion avec les comptes e-mail', async () => {
  const index = indexerServicesCloudflare(servicesCopie);
  assert.deepEqual([...index.keys()], [clientCli, clientWindows, clientNavigateur]);
  assert.deepEqual([...index.values()].map(({ canal, identifiant, revoque }) => [canal, identifiant, revoque]),
    [['cli', 'agent-cli', false], ['windows', 'agent-windows', false], ['navigateur', 'agent-navigateur', false]]);
  assert.equal(indexerServicesCloudflare([{ ...servicesCopie[0], projets: [] }]).get(clientCli).projets.size, 0);
  assert.equal(indexerServicesCloudflare([{ ...servicesCopie[0], revoque: true }]).get(clientCli).revoque, true);
  const [cli, windows, navigateur] = servicesCopie;
  for (const [services, options] of [
    [undefined], [[]], [[null]], [['texte']], [[[cli]]],
    [[cli, windows, navigateur, { ...cli, canal: 'autre', clientId: clientInconnu, identifiant: 'agent-4' }]],
    [[cli, { ...windows, canal: 'cli' }]],
    [[cli, { ...windows, clientId: cli.clientId }]],
    [[cli, { ...windows, clientId: cli.clientId.toUpperCase() }]],
    [[cli, { ...windows, identifiant: cli.identifiant }]],
    [[cli], { identifiantsReserves: new Set([cli.identifiant]) }],
    [[{ ...cli, canal: 'mobile' }]],
    [[{ ...cli, role: 'admin' }]],
    [[{ ...cli, email: emailPremiere }]],
    [[{ ...cli, secret: secretClientCopie }]],
    [[{ canal: 'cli', clientId: cli.clientId, identifiant: cli.identifiant }]],
    [[{ ...cli, clientId: emailPremiere }]],
    [[{ ...cli, clientId: 'a'.repeat(129) }]],
    [[{ ...cli, clientId: ' ' + cli.clientId }]],
    [[{ ...cli, identifiant: 'x'.repeat(129) }]],
    [[{ ...cli, identifiant: 'agent\u0000' }]],
    [[{ ...cli, projets: a.projet }]],
    [[{ ...cli, projets: [a.projet, a.projet] }]],
    [[{ ...cli, projets: Array.from({ length: 65 }, (_, i) => 'projet-' + i) }]],
    [[{ ...cli, projets: ['p'.repeat(129)] }]],
    [[{ ...cli, revoque: 'oui' }]],
  ]) {
    assert.throws(() => indexerServicesCloudflare(services, options), (erreur) => {
      assert.match(erreur.message, /^Services? Cloudflare Access invalides?/u);
      assert.equal(/\.access|agent-|@|secret-/u.test(erreur.message), false);
      return true;
    });
  }
  // Au démarrage : un identifiant OXX de service ne peut pas reprendre celui d’un compte e-mail.
  const authentification = await creerAuthentification({
    comptes: [{ identifiant: identifiantLocal, secret: randomBytes(32).toString('base64url'), projets: [a.projet] }],
  });
  try {
    for (const accesCloudflare of [
      { verifier: assert.fail, comptes: [{ email: emailPremiere, identifiant: 'agent-cli', projets: [] }], services: servicesCopie },
      { verifier: assert.fail, comptes: [{ email: emailPremiere, identifiant: 'humain-1', projets: [] }], services: servicesCopie,
        journaliser: 'console' },
    ]) {
      await assert.rejects(demarrerPontLoopback({ envoyer: assert.fail, authentification, origineHttps: originePublique,
        accesCloudflare }), /Service Cloudflare Access invalide|Journal des accès/u);
    }
  } finally { authentification.fermer(); }
});

test('trois identités de service signées gardent leur périmètre et seule une assertion signée accorde un droit', async (t) => {
  const envois = [];
  const journal = [];
  const { appeler } = await ouvrirServicesAccess(t, { envois, journal });
  const cibleA = new URLSearchParams({ projet: a.projet, session: a.session });
  const cibleB = new URLSearchParams({ projet: b.projet, session: b.session });
  const [jwtCli, jwtWindows, jwtNavigateur] = [clientCli, clientWindows, clientNavigateur].map((client) => jwtService(client));

  for (const [jwt, identifiant, projets] of [[jwtCli, 'agent-cli', [a.projet]], [jwtWindows, 'agent-windows', [b.projet]],
    [jwtNavigateur, 'agent-navigateur', [a.projet]]]) {
    assert.deepEqual((await appeler('/configuration', jwt)).corps, { authentification: true, tours: false, accesCloudflare: true });
    assert.deepEqual((await appeler('/auth/renouveler', jwt, { corps: {} })).corps, { identifiant });
    assert.deepEqual((await appeler('/sessions', jwt)).corps.sessions.map(({ projet }) => projet), projets);
  }
  assert.equal((await appeler('/journal?' + cibleA, jwtCli)).statut, 200);
  assert.equal((await appeler('/journal?' + cibleB, jwtWindows)).statut, 200);
  verifier(await appeler('/journal?' + cibleB, jwtCli), 403, 'projet_interdit');
  verifier(await appeler('/journal?' + cibleB, jwtNavigateur), 403, 'projet_interdit');
  verifier(await appeler('/journal?' + cibleA, jwtWindows), 403, 'projet_interdit');
  verifier(await appeler('/confirmation?' + cibleA, jwtWindows, { corps: confirmation }), 403, 'projet_interdit');

  // Parcours humain inchangé, sans fusion avec les services.
  assert.deepEqual((await appeler('/auth/renouveler', jwtHumain(emailPremiere), { corps: {} })).corps, { identifiant: 'humain-1' });
  verifier(await appeler('/journal?' + cibleB, jwtHumain(emailPremiere)), 403, 'projet_interdit');

  // L’en-tête Web de cohérence s’applique aux services sans rien accorder.
  assert.equal((await appeler('/journal?' + cibleA, jwtNavigateur, { headers: { 'X-Oxx-Identite': 'agent-navigateur' } })).statut, 200);
  for (const autre of ['agent-cli', 'humain-1']) {
    verifier(await appeler('/journal?' + cibleA, jwtNavigateur, { headers: { 'X-Oxx-Identite': autre } }), 409, 'identite_modifiee');
  }
  verifier(await appeler('/journal?' + cibleB, jwtNavigateur, { headers: { 'X-Oxx-Identite': 'agent-navigateur' } }),
    403, 'projet_interdit');

  // Assertions signées mais sans association exacte : aucun droit (pas de repli sur la casse).
  for (const assertion of [jwtService(clientInconnu), jwtService(clientCli.toUpperCase()), jwtHumain(emailTierce)]) {
    verifier(await appeler('/auth/renouveler', assertion, { corps: {} }), 403, 'aucun_projet');
    verifier(await appeler('/sessions', assertion), 403, 'aucun_projet');
    verifier(await appeler('/journal?' + cibleA, assertion), 403, 'aucun_projet');
    verifier(await appeler('/confirmation?' + cibleA, assertion, { corps: confirmation }), 403, 'aucun_projet');
  }

  // Absente, ambiguë, mal formée, forgée, expirée, hors audience ou émetteur, trop grande : personne n’est identifié.
  const tropGrande = jwtService(clientCli, { remplissage: 'x'.repeat(6200) });
  assert.ok(tropGrande.length > 8192);
  for (const assertion of [
    undefined,
    jwtService(clientCli, { email: emailPremiere }),
    jwtHumain(emailPremiere, { common_name: clientCli }),
    jwtService(clientCli, { sub: 'sujet-inattendu' }),
    jwtService(clientCli, { type: 'org' }),
    jwtService('a'.repeat(129)),
    jwtService(clientCli, {}, { cle: autreCleCopie }),
    jwtService(clientCli, {}, { entete: { alg: 'none' } }),
    jwtService(clientCli, { exp: Math.floor(Date.now() / 1000) - 1 }),
    jwtService(clientCli, { aud: ['d'.repeat(64)] }),
    jwtService(clientCli, { iss: 'https://autre.cloudflareaccess.com' }),
    tropGrande,
  ]) {
    verifier(await appeler('/sessions', assertion), 401, 'authentification_requise');
    verifier(await appeler('/confirmation?' + cibleA, assertion, { corps: confirmation }), 401, 'authentification_requise');
  }

  // En-têtes client non signés (Client ID/Secret, e-mail relayé) : ignorés, ils n’ouvrent ni n’étendent rien.
  const nonSignes = { 'Cf-Access-Client-Id': clientCli, 'Cf-Access-Client-Secret': secretClientCopie,
    'Cf-Access-Authenticated-User-Email': emailPremiere };
  verifier(await appeler('/sessions', undefined, { headers: { ...nonSignes, 'X-Oxx-Identite': 'agent-cli' } }),
    401, 'authentification_requise');
  verifier(await appeler('/journal?' + cibleA, jwtWindows, { headers: nonSignes }), 403, 'projet_interdit');
  verifier(await appeler('/confirmation?' + cibleA, jwtService(clientInconnu), { corps: confirmation, headers: nonSignes }),
    403, 'aucun_projet');
  assert.deepEqual(envois, []);

  // Journal : trois identités distinctes, sans assertion, Client ID, secret, adresse ni paramètre de requête.
  await appeler('/configuration', jwtCli);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(Object.keys(journal[0]).sort(), ['canal', 'identifiant', 'methode', 'nature', 'route', 'statut']);
  for (const [identifiant, canal] of [['agent-cli', 'cli'], ['agent-windows', 'windows'], ['agent-navigateur', 'navigateur']]) {
    const evenements = journal.filter((evenement) => evenement.identifiant === identifiant);
    assert.ok(evenements.length > 0);
    assert.ok(evenements.every((evenement) => evenement.nature === 'service' && evenement.canal === canal));
  }
  assert.ok(journal.filter(({ identifiant }) => identifiant === 'humain-1').every(({ nature, canal }) => nature === 'humain' && canal === null));
  assert.ok(journal.some(({ nature, identifiant, statut }) => nature === 'service' && identifiant === null && statut === 403));
  assert.ok(journal.some(({ nature, statut }) => nature === 'anonyme' && statut === 401));
  const texteJournal = JSON.stringify(journal);
  for (const interdit of [clientCli, clientWindows, clientNavigateur, clientInconnu, '.access', jwtCli, secretClientCopie,
    '@', a.session, '?']) {
    assert.equal(texteJournal.includes(interdit), false, 'Le journal contient une valeur interdite.');
  }
});

test('un projet explicitement partagé par deux services et un humain garde un seul fil et une seule confirmation', async (t) => {
  const envois = [];
  const { appeler } = await ouvrirServicesAccess(t, { envois });
  const cibleA = new URLSearchParams({ projet: a.projet, session: a.session });
  const [jwtCli, jwtWindows, jwtNavigateur] = [clientCli, clientWindows, clientNavigateur].map((client) => jwtService(client));
  const humain = jwtHumain(emailPremiere);
  for (const jwt of [jwtCli, jwtNavigateur, humain]) {
    assert.deepEqual((await appeler('/sessions', jwt)).corps, { sessions: [{ projet: a.projet, session: a.session, titre: a.session }] });
  }
  verifier(await appeler('/journal?' + cibleA, jwtWindows), 403, 'projet_interdit');
  verifier(await appeler('/confirmation?' + cibleA, jwtCli, { corps: confirmation }), 200, 'envoyee');
  verifier(await appeler('/confirmation?' + cibleA, jwtNavigateur, { corps: confirmation }), 409, 'demande_indisponible');
  verifier(await appeler('/confirmation?' + cibleA, humain, { corps: confirmation }), 409, 'demande_indisponible');
  verifier(await appeler('/confirmation?' + cibleA, jwtWindows, { corps: confirmation }), 403, 'projet_interdit');
  assert.equal(envois.length, 1);
  assert.deepEqual(envois[0][0], { ...a, tour: confirmation.tour });
  const vues = await Promise.all([jwtCli, jwtNavigateur, humain].map((jwt) => appeler('/journal?' + cibleA, jwt)));
  assert.ok(vues.every(({ statut, corps }) => statut === 200 && corps.elements.length === 1));
  assert.deepEqual(vues[1].corps.elements, vues[0].corps.elements);
  assert.deepEqual(vues[2].corps.elements, vues[0].corps.elements);
});

test('révocation et expiration d’un service sont recoupées après le corps et avant tout effet', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const envois = [];
  const services = [servicesCopie[0], { ...servicesCopie[1], projets: [a.projet], revoque: true }, servicesCopie[2]];
  const { pont, ouvrir, appeler, journalA } = await ouvrirServicesAccess(t, { services, envois });
  const cibleA = new URLSearchParams({ projet: a.projet, session: a.session });
  const jwtWindows = jwtService(clientWindows);
  for (const resultat of [
    await appeler('/configuration', jwtWindows), await appeler('/sessions', jwtWindows),
    await appeler('/auth/renouveler', jwtWindows, { corps: {} }), await appeler('/journal?' + cibleA, jwtWindows),
    await appeler('/confirmation?' + cibleA, jwtWindows, { corps: confirmation }),
  ]) verifier(resultat, 403, 'acces_revoque');

  async function suspendre(assertion, pendant) {
    const { requete, body, resultat } = ouvrir('/confirmation?' + cibleA, assertion, { corps: confirmation, attendreCorps: true });
    const attente = once(requete, 'continue');
    requete.flushHeaders();
    await Promise.race([attente, resultat]);
    pendant();
    requete.end(body);
    return resultat;
  }
  const jwtCli = jwtService(clientCli);
  verifier(await suspendre(jwtCli, () => assert.equal(pont.revoquerServiceAccess('agent-cli'), true)), 403, 'acces_revoque');
  verifier(await appeler('/sessions', jwtCli), 403, 'acces_revoque');
  assert.equal(pont.revoquerServiceAccess('identifiant-absent'), false);
  // Le navigateur n’est pas touché par la révocation du CLI, puis son assertion expire pendant le transit du corps.
  const jwtNavigateur = jwtService(clientNavigateur);
  assert.equal((await appeler('/journal?' + cibleA, jwtNavigateur)).statut, 200);
  verifier(await suspendre(jwtNavigateur, () => t.mock.timers.setTime(Date.now() + 301_000)), 401, 'authentification_requise');
  assert.deepEqual(envois, []);
  assert.equal(journalA.lire({ session: a.session }).elements[0].etat, 'attente');
});

test('la configuration privée des services se lit depuis un chemin absolu borné sans citer son contenu', async (t) => {
  const dossier = await mkdtemp(join(tmpdir(), 'oxx-services-access-'));
  t.after(() => rm(dossier, { recursive: true, force: true }));
  const valide = JSON.stringify({ version: 1, services: servicesCopie });
  const chemin = join(dossier, 'services-access.json');
  await writeFile(chemin, valide);
  const services = await lireServicesAccess(chemin);
  assert.deepEqual(services, servicesCopie);
  assert.equal(indexerServicesCloudflare(services).size, 3);
  await mkdir(join(dossier, 'repertoire.json'));
  for (const [fichier, contenu] of [
    ['services-access.json', undefined],
    [join(dossier, 'services-access.txt'), valide],
    [join(dossier, 'absent.json'), undefined],
    [join(dossier, 'repertoire.json'), undefined],
    [join(dossier, 'trop-grand.json'), valide + ' '.repeat(16_384)],
    [join(dossier, 'malforme.json'), '{"version":1,"services":[{"clientId":"' + clientCli + '"'],
    [join(dossier, 'latin1.json'), Buffer.from([0x7b, 0xe9, 0x7d])],
    [join(dossier, 'version.json'), JSON.stringify({ version: 2, services: servicesCopie })],
    [join(dossier, 'cle-inconnue.json'), JSON.stringify({ version: 1, services: servicesCopie, secret: secretClientCopie })],
    [join(dossier, 'liste.json'), JSON.stringify(servicesCopie)],
  ]) {
    if (contenu !== undefined) await writeFile(fichier, contenu);
    await assert.rejects(lireServicesAccess(fichier), (erreur) => {
      assert.match(erreur.message, /services Access/u);
      assert.equal(erreur.message.includes(clientCli) || erreur.message.includes(dossier) ||
        erreur.message.includes(secretClientCopie), false);
      return true;
    });
  }
});

// Démarrage réel du backend en mode service : le bloc Access (comptes puis services) est franchi avant le registre.
// Le refus « registre d’admission requis » prouve donc que le fichier a été lu et validé sans lancer l’app-server.
test('le démarrage opt-in charge le fichier privé des services et refuse sans fuite une configuration incohérente', async (t) => {
  const dossier = await mkdtemp(join(tmpdir(), 'oxx-demarrage-services-'));
  t.after(() => rm(dossier, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('./demo-web-codex.mjs', import.meta.url));
  const base = Object.fromEntries(Object.entries(process.env)
    .filter(([cle]) => /^(path|systemroot|windir|comspec|pathext|temp|tmp|systemdrive)$/iu.test(cle)));
  Object.assign(base, { OXX_IDENTIFIANT: identifiantLocal, OXX_SECRET: randomBytes(32).toString('base64url'),
    OXX_ACCESS_ISSUER: emetteurCopie, OXX_ACCESS_AUDIENCE: audienceCopie,
    OXX_ACCESS_COMPTES: JSON.stringify([{ email: emailPremiere, identifiant: 'humain-1', projets: ['projets'] }]) });
  const [cli, windows, navigateur] = servicesCopie.map((service) => ({ ...service, projets: ['projets'], revoque: false }));
  const valides = [cli, windows, navigateur];
  let rang = 0;
  async function fichier(contenu) {
    const chemin = join(dossier, `services-${++rang}.json`);
    await writeFile(chemin, typeof contenu === 'string' ? contenu : JSON.stringify(contenu));
    return chemin;
  }
  const services = (liste) => ({ version: 1, services: liste });
  function demarrer(env) {
    try {
      execFileSync(process.execPath, [script, process.execPath, dossier, '--service'],
        { env: { ...base, ...env }, timeout: 30_000, windowsHide: true, stdio: 'pipe' });
      return '';
    } catch (erreur) { return String(erreur.stderr); }
  }
  const accepte = /registre d.admission est requis/u;
  const illisible = /services Cloudflare Access illisible ou invalide/u;
  const incoherent = /Services Cloudflare Access invalides ou ambigus/u;
  for (const [env, attendu] of [
    // Opt-in valide : trois canaux, puis un seul canal, puis un canal révoqué ; tous chargés au démarrage.
    [{ OXX_ACCESS_SERVICES: await fichier(services(valides)) }, accepte],
    [{ OXX_ACCESS_SERVICES: await fichier(services([navigateur])) }, accepte],
    [{ OXX_ACCESS_SERVICES: await fichier(services([cli, { ...windows, revoque: true }])) }, accepte],
    // Mode non choisi : variable vide ignorée, comportement humain inchangé.
    [{ OXX_ACCESS_SERVICES: '' }, accepte],
    // Services sans configuration humaine Access : refus.
    [{ OXX_ACCESS_COMPTES: '', OXX_ACCESS_SERVICES: await fichier(services(valides)) }, /exigent accessComptes ou accessEmail/u],
    // Fichier absent, relatif, mauvaise extension, JSON mal formé, enveloppe inattendue.
    [{ OXX_ACCESS_SERVICES: join(dossier, 'absent.json') }, illisible],
    [{ OXX_ACCESS_SERVICES: 'services-access.json' }, illisible],
    [{ OXX_ACCESS_SERVICES: (await fichier(services(valides))).replace(/\.json$/u, '.json.txt') }, illisible],
    [{ OXX_ACCESS_SERVICES: await fichier('{"version":1,"services":[{"clientId":"' + clientCli + '"') }, illisible],
    [{ OXX_ACCESS_SERVICES: await fichier({ ...services(valides), version: 2 }) }, illisible],
    [{ OXX_ACCESS_SERVICES: await fichier({ ...services(valides), secret: secretClientCopie }) }, illisible],
    // Champs incohérents : chaque cas fait échouer le démarrage.
    [{ OXX_ACCESS_SERVICES: await fichier(services([])) }, incoherent],
    [{ OXX_ACCESS_SERVICES: await fichier(services([{ ...cli, secret: secretClientCopie }])) }, incoherent],
    [{ OXX_ACCESS_SERVICES: await fichier(services([{ ...cli, revoque: undefined }])) }, incoherent],
    [{ OXX_ACCESS_SERVICES: await fichier(services([{ ...cli, revoque: 'non' }])) }, incoherent],
    [{ OXX_ACCESS_SERVICES: await fichier(services([{ ...cli, projets: [] }])) }, incoherent],
    [{ OXX_ACCESS_SERVICES: await fichier(services([{ ...cli, projets: ['autre'] }])) }, incoherent],
    [{ OXX_ACCESS_SERVICES: await fichier(services([{ ...cli, canal: 'mobile' }])) }, incoherent],
    [{ OXX_ACCESS_SERVICES: await fichier(services([cli, { ...windows, canal: 'cli' }])) }, incoherent],
    [{ OXX_ACCESS_SERVICES: await fichier(services([cli, { ...windows, clientId: clientCli.toUpperCase() }])) }, incoherent],
    [{ OXX_ACCESS_SERVICES: await fichier(services([{ ...cli, clientId: emailPremiere }])) }, incoherent],
    [{ OXX_ACCESS_SERVICES: await fichier(services([{ ...cli, identifiant: 'humain-1' }])) }, incoherent],
    [{ OXX_ACCESS_SERVICES: await fichier(services([{ ...cli, identifiant: 'HUMAIN-1' }])) }, incoherent],
    [{ OXX_ACCESS_SERVICES: await fichier(services([{ ...cli, identifiant: identifiantLocal }])) }, incoherent],
    [{ OXX_ACCESS_SERVICES: await fichier(services([cli, { ...windows, identifiant: cli.identifiant }])) }, incoherent],
    [{ OXX_ACCESS_SERVICES: await fichier(services([...valides, { ...cli, clientId: clientInconnu, identifiant: 'agent-4' }])) },
      incoherent],
  ]) {
    const sortie = demarrer(env);
    assert.match(sortie, attendu);
    // Ni chemin du fichier, ni Client ID, ni identifiant de service, ni adresse, ni secret dans l’erreur.
    for (const interdit of [dossier, 'services-', '.access', 'agent-', '@', secretClientCopie]) {
      assert.equal(sortie.includes(interdit), false, 'Le refus de démarrage cite une valeur privée.');
    }
  }
});

test('un fichier de services chargé applique la révocation et son absence n’ouvre aucun droit aux services', async (t) => {
  const dossier = await mkdtemp(join(tmpdir(), 'oxx-services-charges-'));
  t.after(() => rm(dossier, { recursive: true, force: true }));
  const chemin = join(dossier, 'services-access.json');
  await writeFile(chemin, JSON.stringify({ version: 1, services: [
    { ...servicesCopie[0], revoque: false }, { ...servicesCopie[1], projets: [a.projet], revoque: true },
    { ...servicesCopie[2], revoque: false },
  ] }));
  const cibleA = new URLSearchParams({ projet: a.projet, session: a.session });
  const envois = [];
  const charge = await ouvrirServicesAccess(t, { services: await lireServicesAccess(chemin), envois });
  const [jwtCli, jwtWindows] = [clientCli, clientWindows].map((client) => jwtService(client));
  assert.equal((await charge.appeler('/journal?' + cibleA, jwtCli)).statut, 200);
  for (const resultat of [await charge.appeler('/sessions', jwtWindows), await charge.appeler('/journal?' + cibleA, jwtWindows),
    await charge.appeler('/confirmation?' + cibleA, jwtWindows, { corps: confirmation })]) {
    verifier(resultat, 403, 'acces_revoque');
  }
  assert.deepEqual(envois, []);

  // Sans configuration des services : toute assertion de service signée reste sans droit ; l’humain est inchangé.
  const absent = await ouvrirServicesAccess(t, { services: null, envois });
  for (const jwt of [jwtCli, jwtWindows, jwtService(clientNavigateur)]) {
    verifier(await absent.appeler('/sessions', jwt), 403, 'aucun_projet');
    verifier(await absent.appeler('/journal?' + cibleA, jwt), 403, 'aucun_projet');
    verifier(await absent.appeler('/confirmation?' + cibleA, jwt, { corps: confirmation }), 403, 'aucun_projet');
  }
  assert.deepEqual((await absent.appeler('/auth/renouveler', jwtHumain(emailPremiere), { corps: {} })).corps,
    { identifiant: 'humain-1' });
  assert.deepEqual(envois, []);
});
