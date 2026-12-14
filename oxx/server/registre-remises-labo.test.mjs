import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { on, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ouvrirLiaisonFilsLabo } from './liaison-fils-labo.mjs';
import { ouvrirRegistreRemisesLabo } from './registre-remises-labo.mjs';

const fichierTest = fileURLToPath(import.meta.url);

function signer(cle, { identite: { projet, revision, fil, generation, tour, id }, reference, effet, decision }) {
  return createHmac('sha256', cle).update(JSON.stringify([
    'oxx/faux-destinataire-confirmation', projet, revision, fil, generation, tour, id, reference, effet, decision,
  ])).digest('hex');
}

const sha = (valeur) => createHash('sha256').update(valeur).digest('hex');
function intentionTemoin({ id, ...identite }, variantes = {}) {
  return { ...identite, requestId: id, epoqueOrigine: randomUUID(), generationMoteur: randomUUID(), appel: 'call_' + randomUUID(),
    argumentsSha256: sha('{"question":"Remise synthétique ?"}'),
    sortieSha256: sha('{"answers":{"remise":{"answers":["Annuler"]}}}'), ...variantes };
}

function certifierIntention(cle, { projet, fil, revision, generation, tour, epoqueOrigine, requestId, appel,
  argumentsSha256, sortieSha256, generationMoteur }) {
  return createHmac('sha256', cle).update(JSON.stringify([
    'oxx/fournisseur-fictif-intention', projet, fil, revision, generation, tour, epoqueOrigine, requestId,
    appel, argumentsSha256, sortieSha256, generationMoteur ?? null,
  ])).digest('hex');
}

function ouvrir(fichier, cle, avecIntention = false) {
  return ouvrirRegistreRemisesLabo(fichier, {
    ...(avecIntention && {
      verifierIntention(intention, certificat) {
        return typeof certificat === 'string' && /^[a-f0-9]{64}$/u.test(certificat) &&
          timingSafeEqual(Buffer.from(certificat, 'hex'), Buffer.from(certifierIntention(cle, intention), 'hex'));
      },
    }),
    verifierPreuveAval(_identite, preuve) {
      return preuve.decision === 'Annuler' && typeof preuve.signature === 'string' && /^[0-9a-f]{64}$/u.test(preuve.signature) &&
        timingSafeEqual(Buffer.from(preuve.signature, 'hex'), Buffer.from(signer(cle, preuve), 'hex'));
    },
  });
}

function emettrePreuve(cle, trame, modifications = {}) {
  const preuve = { identite: trame.identite, reference: trame.reference, effet: 'decision_appliquee',
    decision: trame.decision, ...modifications };
  return { ...preuve, signature: signer(cle, preuve) };
}

async function banc(t) {
  const dossier = await mkdtemp(join(tmpdir(), 'oxx-registre-remises-'));
  const fichier = join(dossier, 'fils.sqlite');
  const cle = randomBytes(32);
  const enfants = [];
  t.after(async () => {
    await Promise.all(enfants.map(async ({ processus, fin }) => {
      if (processus.exitCode === null && processus.signalCode === null) processus.kill('SIGKILL');
      await fin;
    }));
    await rm(dossier, { recursive: true, force: true, maxRetries: 3 });
  });
  const identite = { projet: 'projet-remise-synthetique', revision: 1, fil: randomUUID(),
    generation: randomUUID(), tour: randomUUID(), id: 7 };
  const liaisons = ouvrirLiaisonFilsLabo(fichier);
  try { assert.equal(liaisons.initialiser({ projet: identite.projet, fil: identite.fil }).revision, 1); }
  finally { liaisons.fermer(); }

  async function lancer(avecIntention = false) {
    const processus = fork(fichierTest, ['--acteur-remise', fichier, cle.toString('hex'), ...(avecIntention ? ['intention'] : [])], {
      execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
    });
    const fin = once(processus, 'exit');
    const messages = on(processus, 'message', { signal: AbortSignal.timeout(8000), close: ['exit'] });
    enfants.push({ processus, fin });
    async function recevoir() {
      const reponse = await messages.next();
      assert.ok(!reponse.done, 'Acteur arrêté avant sa réponse.');
      return reponse.value[0];
    }
    function envoyer(action, params = {}) {
      processus.send({ action, params });
    }
    async function appeler(action, params = {}) {
      envoyer(action, params);
      return recevoir();
    }
    async function couper() {
      assert.equal(processus.kill('SIGKILL'), true);
      assert.deepEqual(await fin, [null, 'SIGKILL']);
    }
    assert.equal(await recevoir(), 'pret');
    return { envoyer, recevoir, appeler, couper };
  }
  return { fichier, cle, identite, lancer };
}

if (process.argv[2] === '--acteur-remise') {
  const [, , , fichier, cleHex, mode] = process.argv;
  const messages = on(process, 'message', { close: ['disconnect'] });
  const registre = ouvrir(fichier, Buffer.from(cleHex, 'hex'), mode === 'intention');
  const liaisons = ouvrirLiaisonFilsLabo(fichier);
  const attendreCoupure = () => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3500);
    assert.fail('Le test doit tuer le processus avant la reprise du callback.');
  };
  let reservation;
  let identite;
  let jetonCourant = 'jeton-synthetique-initial';
  let epoqueCourante;
  try {
    process.send('pret');
    for await (const [{ action, params }] of messages) {
      if (action === 'preparer') {
        identite = params.identite;
        const { intention, preuveSource, jeton } = params;
        const options = intention && { intention, preuveSource,
          autoriser: ({ epoqueOrigine }) => jeton === jetonCourant && (epoqueCourante === undefined || epoqueCourante === epoqueOrigine) };
        reservation = registre.preparer(identite, options);
        process.send({ verdict: reservation.verdict, ...(reservation.etat && { etat: reservation.etat }) });
      } else if (action === 'renouvelerJeton') {
        jetonCourant = params.jeton;
        process.send('jeton-remplace');
      } else if (action === 'changerEpoque') {
        epoqueCourante = params.epoque;
        process.send('epoque-remplacee');
      } else if (action === 'remettre') {
        if (!reservation?.remettre) {
          process.send({ etape: 'retour', enfilee: false });
          continue;
        }
        const enfilee = reservation.remettre((reference, intentionRemise) => {
          if (params.panne === 'avant') {
            process.send({ etape: 'avant-trame' });
            attendreCoupure();
          }
          process.send({ etape: 'trame', identite, reference, decision: 'Annuler', ...(intentionRemise && { intentionRemise }) });
          if (params.panne === 'apres') attendreCoupure();
          return true;
        });
        process.send({ etape: 'retour', enfilee });
      } else if (action === 'attester') {
        process.send({ attestee: registre.attester(params.identite, params.preuve) });
      } else if (action === 'suspendre') {
        process.send(liaisons.suspendre(params));
      }
    }
  } finally { registre.fermer(); liaisons.fermer(); }
} else {
  test('l’intention certifiée survit à la coupure avant IPC et interdit le rejeu sous une autre demande', async (t) => {
    const { fichier, cle, identite, lancer } = await banc(t);
    const intention = intentionTemoin(identite);
    const preuveSource = certifierIntention(cle, intention);
    const tentative = { identite, intention, preuveSource, jeton: 'jeton-synthetique-initial' };
    const premier = await lancer(true);
    const debut = performance.now();
    assert.deepEqual(await premier.appeler('preparer', tentative), { verdict: 'reservee' });
    const lectureAvant = ouvrir(fichier, cle);
    try {
      assert.deepEqual(lectureAvant.lireIntention(identite), intention);
      assert.deepEqual(Object.keys(lectureAvant.lire(identite)).sort(), ['etat', 'reference']);
    } finally { lectureAvant.fermer(); }
    premier.envoyer('remettre', { panne: 'avant' });
    assert.deepEqual(await premier.recevoir(), { etape: 'avant-trame' });
    await premier.couper();

    const successeur = await lancer(true);
    const lectureApres = ouvrir(fichier, cle);
    try {
      assert.deepEqual(lectureApres.lireIntention(identite), intention);
      assert.equal(lectureApres.lire(identite).etat, 'incertaine');
      assert.equal(lectureApres.lireIntention({ ...identite, id: String(identite.id) }), null);
      assert.deepEqual(await successeur.appeler('preparer', tentative),
        { verdict: 'remise_deja_enregistree', etat: 'incertaine' });
      assert.deepEqual(await successeur.appeler('remettre'), { etape: 'retour', enfilee: false });
      const autreDemande = { ...intention, requestId: String(identite.id) };
      assert.deepEqual(await successeur.appeler('preparer', { ...tentative, identite: { ...identite, id: autreDemande.requestId },
        intention: autreDemande, preuveSource: certifierIntention(cle, autreDemande) }), { verdict: 'intention_conflictuelle' });
      const autreEpoque = { ...intention, epoqueOrigine: randomUUID() };
      assert.deepEqual(await successeur.appeler('preparer', { ...tentative, intention: autreEpoque,
        preuveSource: certifierIntention(cle, autreEpoque) }), { verdict: 'intention_conflictuelle' });
    } finally { lectureApres.fermer(); }
    t.diagnostic('Intention relue avant et après SIGKILL, zéro trame IPC, ' + (performance.now() - debut).toFixed(2) + ' ms');
  });

  test('le consentement courant est contrôlé à la réservation puis au moment de la remise', async (t) => {
    const { fichier, cle, identite, lancer } = await banc(t);
    const acteur = await lancer(true);
    const jeton = 'jeton-synthetique-initial';
    const suivant = 'jeton-synthetique-renouvele';
    const intention = intentionTemoin(identite, { generationMoteur: undefined });
    const preuveSource = certifierIntention(cle, intention);
    assert.equal(await acteur.appeler('changerEpoque', { epoque: randomUUID() }), 'epoque-remplacee');
    assert.deepEqual(await acteur.appeler('preparer', { identite, intention, preuveSource, jeton }),
      { verdict: 'autorisation_inactive' });
    assert.equal(await acteur.appeler('changerEpoque', { epoque: intention.epoqueOrigine }), 'epoque-remplacee');
    assert.deepEqual(await acteur.appeler('preparer', { identite, intention, preuveSource, jeton: suivant }),
      { verdict: 'autorisation_inactive' });
    assert.deepEqual(await acteur.appeler('preparer', { identite, intention, preuveSource, jeton }), { verdict: 'reservee' });
    assert.equal(await acteur.appeler('renouvelerJeton', { jeton: suivant }), 'jeton-remplace');
    assert.deepEqual(await acteur.appeler('remettre'), { etape: 'retour', enfilee: false });
    assert.deepEqual(await acteur.appeler('remettre'), { etape: 'retour', enfilee: false });
    assert.deepEqual(await acteur.appeler('preparer', { identite, intention, preuveSource, jeton: suivant }),
      { verdict: 'remise_deja_enregistree', etat: 'incertaine' });
    const lecture = ouvrir(fichier, cle);
    try {
      const { generationMoteur, ...persistante } = intention;
      assert.equal(generationMoteur, undefined);
      assert.deepEqual(lecture.lireIntention(identite), persistante);
    } finally { lecture.fermer(); }
  });

  test('le registre opt-in refuse les intentions de portée divergente et les certificats non concordants', async (t) => {
    const { fichier, cle, identite } = await banc(t);
    const intention = intentionTemoin(identite);
    const preuveSource = certifierIntention(cle, intention);
    const registre = ouvrir(fichier, cle, true);
    const options = { intention, preuveSource, autoriser: () => true };
    try {
      assert.deepEqual(registre.preparer(identite), { verdict: 'intention_invalide' });
      for (const [champ, valeur] of Object.entries({ projet: 'autre-projet', fil: randomUUID(), revision: 2,
        generation: randomUUID(), tour: randomUUID(), requestId: String(identite.id) })) {
        const divergente = { ...intention, [champ]: valeur };
        assert.deepEqual(registre.preparer(identite, { ...options, intention: divergente,
          preuveSource: certifierIntention(cle, divergente) }), { verdict: 'intention_invalide' }, champ);
      }
      for (const [champ, valeur] of Object.entries({ epoqueOrigine: randomUUID(), appel: 'appel-divergent',
        argumentsSha256: sha('Arguments divergents'), sortieSha256: sha('Sortie divergente'), generationMoteur: randomUUID() })) {
        assert.deepEqual(registre.preparer(identite, { ...options, intention: { ...intention, [champ]: valeur } }),
          { verdict: 'intention_invalide' }, champ);
      }
      assert.deepEqual(registre.preparer(identite, { ...options, autoriser: async () => true }),
        { verdict: 'autorisation_inactive' });
      assert.deepEqual(registre.preparer(identite, { ...options, autoriser: async () => { throw new Error('Droit distant'); } }),
        { verdict: 'autorisation_inactive' });
      assert.equal(registre.lire(identite), null);
      assert.equal(registre.lireIntention(identite), null);
      const reservation = registre.preparer(identite, options);
      assert.equal(reservation.verdict, 'reservee');
      assert.equal(reservation.remettre((reference, prete) => {
        assert.equal(reference, registre.lire(identite).reference);
        assert.deepEqual(prete, intention);
        assert.equal(Object.isFrozen(prete), true);
        return true;
      }), true);
      assert.equal(reservation.remettre(() => assert.fail('Aucune remise bis.')), false);
    } finally { registre.fermer(); }
  });

  test('deux acteurs certifiés pour le même appel et des IDs RPC différents ne produisent qu’une trame', async (t) => {
    const { fichier, cle, identite, lancer } = await banc(t);
    const intention = intentionTemoin(identite);
    const deuxDemandes = [identite, { ...identite, id: String(identite.id) }].map((cible) => {
      const preuve = { ...intention, requestId: cible.id };
      return { identite: cible, intention: preuve, preuveSource: certifierIntention(cle, preuve), jeton: 'jeton-synthetique-initial' };
    });
    const acteurs = await Promise.all([lancer(true), lancer(true)]);
    const verdicts = await Promise.all(acteurs.map((acteur, index) => acteur.appeler('preparer', deuxDemandes[index])));
    assert.deepEqual(verdicts.map(({ verdict }) => verdict).sort(), ['intention_conflictuelle', 'reservee']);
    const gagnant = verdicts.findIndex(({ verdict }) => verdict === 'reservee');
    const perdant = 1 - gagnant;
    acteurs[gagnant].envoyer('remettre');
    const trame = await acteurs[gagnant].recevoir();
    assert.equal(trame.etape, 'trame');
    assert.deepEqual(trame.intentionRemise, deuxDemandes[gagnant].intention);
    assert.deepEqual(await acteurs[gagnant].recevoir(), { etape: 'retour', enfilee: true });
    assert.deepEqual(await acteurs[gagnant].appeler('remettre'), { etape: 'retour', enfilee: false });
    assert.deepEqual(await acteurs[perdant].appeler('remettre'), { etape: 'retour', enfilee: false });
    const lecture = ouvrir(fichier, cle);
    try {
      assert.equal(lecture.lire(deuxDemandes[perdant].identite), null);
      assert.deepEqual(lecture.lireIntention(deuxDemandes[gagnant].identite), deuxDemandes[gagnant].intention);
    } finally { lecture.fermer(); }
  });

  test('un échec SQLite d’écriture de l’intention annule aussi la réservation', async (t) => {
    const { fichier, cle, identite } = await banc(t);
    const intention = intentionTemoin(identite);
    const options = { intention, preuveSource: certifierIntention(cle, intention), autoriser: () => true };
    const registre = ouvrir(fichier, cle, true);
    const controle = new DatabaseSync(fichier);
    try {
      controle.exec(`
        CREATE TRIGGER refuser_intention BEFORE INSERT ON intentions_confirmations_labo
        BEGIN SELECT RAISE(ABORT, 'echec synthétique'); END;
      `);
      assert.throws(() => registre.preparer(identite, options), /echec synthétique/u);
      assert.equal(registre.lire(identite), null);
      assert.equal(registre.lireIntention(identite), null);
      controle.exec('DROP TRIGGER refuser_intention');
      assert.equal(registre.preparer(identite, options).verdict, 'reservee');
      assert.deepEqual(registre.lireIntention(identite), intention);
    } finally {
      controle.close();
      registre.fermer();
    }
  });

  test('la suspension gagne entre la réservation durable et l’enfilement dans un autre processus', async (t) => {
    const { fichier, cle, identite, lancer } = await banc(t);
    const [remise, retrait] = await Promise.all([lancer(), lancer()]);
    const debut = performance.now();
    assert.deepEqual(await remise.appeler('preparer', { identite }), { verdict: 'reservee' });
    const lecture = ouvrir(fichier, cle);
    try {
      assert.equal(lecture.lire(identite).etat, 'incertaine');
      assert.deepEqual(await retrait.appeler('suspendre', {
        projet: identite.projet, revision: 1, ancienFil: identite.fil,
      }), { projet: identite.projet, revision: 2, etat: 'suspendu', fil: null });
      assert.deepEqual(await remise.appeler('remettre'), { etape: 'retour', enfilee: false });
      assert.deepEqual(await remise.appeler('remettre'), { etape: 'retour', enfilee: false });
      const nouvelle = { ...identite, id: 8 };
      assert.deepEqual(await retrait.appeler('preparer', { identite: nouvelle }), { verdict: 'liaison_inactive' });
      assert.equal(lecture.lire(nouvelle), null);
      assert.equal(lecture.lire(identite).etat, 'incertaine');
      t.diagnostic('Suspension prioritaire ' + (performance.now() - debut).toFixed(2) + ' ms, aucune trame');
    } finally { lecture.fermer(); }
  });

  test('deux processus concurrents obtiennent une seule capacité et elle ne se réutilise pas', async (t) => {
    const { identite, lancer } = await banc(t);
    const acteurs = await Promise.all([lancer(), lancer()]);
    const debut = performance.now();
    const tentatives = await Promise.all(acteurs.map((acteur) => acteur.appeler('preparer', { identite })));
    assert.equal(tentatives.filter(({ verdict }) => verdict === 'reservee').length, 1);
    assert.deepEqual(tentatives.find(({ verdict }) => verdict !== 'reservee'),
      { verdict: 'remise_deja_enregistree', etat: 'incertaine' });
    const gagnant = acteurs[tentatives.findIndex(({ verdict }) => verdict === 'reservee')];
    const perdant = acteurs.find((acteur) => acteur !== gagnant);
    gagnant.envoyer('remettre');
    const trame = await gagnant.recevoir();
    assert.equal(trame.etape, 'trame');
    assert.deepEqual(trame.identite, identite);
    assert.deepEqual(await gagnant.recevoir(), { etape: 'retour', enfilee: true });
    for (const acteur of [gagnant, perdant]) {
      assert.deepEqual(await acteur.appeler('remettre'), { etape: 'retour', enfilee: false });
    }
    t.diagnostic('Capacité unique et trame IPC reçue ' + (performance.now() - debut).toFixed(2) + ' ms');
  });

  for (const panne of ['avant', 'apres']) {
    const position = panne === 'avant' ? 'avant' : 'après';
    test('panne ' + position + ' enfilement, la reprise conserve le doute sans renvoi', async (t) => {
      const { fichier, cle, identite, lancer } = await banc(t);
      const premier = await lancer();
      assert.deepEqual(await premier.appeler('preparer', { identite }), { verdict: 'reservee' });
      const debut = performance.now();
      premier.envoyer('remettre', { panne });
      const observe = await premier.recevoir();
      assert.equal(observe.etape, panne === 'avant' ? 'avant-trame' : 'trame');
      await premier.couper();
      const successeur = await lancer();
      assert.deepEqual(await successeur.appeler('preparer', { identite }),
        { verdict: 'remise_deja_enregistree', etat: 'incertaine' });
      assert.deepEqual(await successeur.appeler('remettre'), { etape: 'retour', enfilee: false });
      for (const variante of [{ fil: randomUUID() }, { generation: randomUUID() }, { tour: randomUUID() },
        { revision: 2 }, { projet: 'autre-projet' }]) {
        assert.deepEqual(await successeur.appeler('preparer', { identite: { ...identite, ...variante } }),
          { verdict: 'identite_conflictuelle' });
      }
      const lecture = ouvrir(fichier, cle);
      try {
        const ligne = lecture.lire(identite);
        assert.equal(ligne.etat, 'incertaine');
        const attester = (preuve) => successeur.appeler('attester', { identite, preuve });
        assert.deepEqual(await attester({ method: 'serverRequest/resolved',
          params: { threadId: identite.fil, requestId: identite.id } }), { attestee: false });
        assert.deepEqual(await attester(emettrePreuve(cle, { identite, reference: ligne.reference, decision: 'Annuler' },
          { effet: 'acquittement_ipc' })), { attestee: false });
        if (panne === 'apres') {
          assert.equal(observe.reference, ligne.reference);
          assert.deepEqual(observe.identite, identite);
          assert.deepEqual(await attester({ reference: observe.reference, identite: observe.identite,
            effet: 'decision_appliquee', decision: observe.decision, signature: '0'.repeat(64) }), { attestee: false });
          for (const variante of [{ generation: randomUUID() }, { id: String(identite.id) }, { fil: randomUUID() },
            { tour: randomUUID() }, { revision: 2 }, { projet: 'autre-projet' }]) {
            assert.deepEqual(await attester(emettrePreuve(cle, observe, { identite: { ...identite, ...variante } })),
              { attestee: false });
          }
          assert.deepEqual(await attester(emettrePreuve(cle, observe, { reference: randomUUID() })), { attestee: false });
          assert.deepEqual(await attester(emettrePreuve(cle, observe, { decision: 'Autoriser' })), { attestee: false });
          assert.equal(lecture.lire(identite).etat, 'incertaine');
          // Le destinataire fictif applique la décision reçue à son état local avant de livrer sa preuve.
          const decisionAval = new Map();
          decisionAval.set(observe.reference, observe.decision);
          assert.equal(decisionAval.get(observe.reference), 'Annuler');
          const preuve = emettrePreuve(cle, observe, { decision: decisionAval.get(observe.reference) });
          assert.deepEqual(await attester(preuve), { attestee: true });
          assert.deepEqual(await attester(preuve), { attestee: false });
          assert.deepEqual(await successeur.appeler('preparer', { identite }),
            { verdict: 'remise_deja_enregistree', etat: 'attestee' });
          assert.equal(lecture.lire(identite).etat, 'attestee');
        } else {
          assert.equal(lecture.lire(identite).etat, 'incertaine');
        }
      } finally { lecture.fermer(); }
      t.diagnostic('Panne ' + position + ' enfilement et reprise ' + (performance.now() - debut).toFixed(2) + ' ms');
    });
  }
}
