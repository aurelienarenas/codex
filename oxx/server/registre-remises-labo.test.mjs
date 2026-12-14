import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { on, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

function ouvrir(fichier, cle) {
  return ouvrirRegistreRemisesLabo(fichier, {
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

  async function lancer() {
    const processus = fork(fichierTest, ['--acteur-remise', fichier, cle.toString('hex')], {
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
  const [, , , fichier, cleHex] = process.argv;
  const messages = on(process, 'message', { close: ['disconnect'] });
  const registre = ouvrir(fichier, Buffer.from(cleHex, 'hex'));
  const liaisons = ouvrirLiaisonFilsLabo(fichier);
  const attendreCoupure = () => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3500);
    assert.fail('Le test doit tuer le processus avant la reprise du callback.');
  };
  let reservation;
  let identite;
  try {
    process.send('pret');
    for await (const [{ action, params }] of messages) {
      if (action === 'preparer') {
        identite = params.identite;
        reservation = registre.preparer(identite);
        process.send({ verdict: reservation.verdict, ...(reservation.etat && { etat: reservation.etat }) });
      } else if (action === 'remettre') {
        if (!reservation?.remettre) {
          process.send({ etape: 'retour', enfilee: false });
          continue;
        }
        const enfilee = reservation.remettre((reference) => {
          if (params.panne === 'avant') {
            process.send({ etape: 'avant-trame' });
            attendreCoupure();
          }
          process.send({ etape: 'trame', identite, reference, decision: 'Annuler' });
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
