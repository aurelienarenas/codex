import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ouvrirRegistreIntentions } from './registre-intentions.mjs';

const texte = 'Message strictement fictif INT-58.';
const conflit = 'Message fictif différent INT-59.';

async function traiterEnfant() {
  const [{ fichier, cle, url, jeton, intention, mode }] = await once(process, 'message');
  const registre = ouvrirRegistreIntentions(fichier, Buffer.from(cle, 'base64'));
  try {
    const { verdict } = registre.reserver(intention);
    if (verdict !== 'reservee') return process.send({ verdict });
    if (mode === 'avant-envoi') {
      process.send({ verdict, etape: mode });
      await once(process, 'disconnect');
      return;
    }
    const reponse = await fetch(url, {
      method: 'POST', headers: { Authorization: 'Bearer ' + jeton, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(6000),
      body: JSON.stringify({ method: 'turn/start', params: intention }),
    });
    assert.equal(reponse.status, 200);
    const preuve = await reponse.json();
    if (mode !== 'apres-envoi') assert.equal(registre.attesterDepart(preuve), true);
    if (mode) {
      process.send({ verdict, etape: mode });
      await once(process, 'disconnect');
      return;
    }
    process.send({ verdict, preuve });
  } finally {
    registre.fermer();
    if (process.connected) process.disconnect();
  }
}

async function executer(banc, intention, mode) {
  const enfant = fork(fileURLToPath(import.meta.url), ['--enfant'], {
    execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
  });
  const diagnostique = once(enfant, 'message', { signal: AbortSignal.timeout(8000) });
  const fin = once(enfant, 'exit', { signal: AbortSignal.timeout(8000) });
  try {
    enfant.send({ fichier: banc.fichier, cle: banc.cle.toString('base64'), url: banc.url,
      jeton: banc.jeton, intention, mode });
    const [resultat] = await Promise.race([diagnostique, fin.then(([code]) => {
      throw new Error('Pont auxiliaire arrêté avant verdict : ' + code);
    })]);
    if (resultat.etape) assert.ok(enfant.kill('SIGKILL'));
    const [code, signal] = await fin;
    assert.deepEqual([code, signal], resultat.etape ? [null, 'SIGKILL'] : [0, null]);
    return resultat;
  } finally {
    if (enfant.exitCode === null && enfant.signalCode === null) enfant.kill();
  }
}

async function creerBanc(t) {
  const dossier = await mkdtemp(join(tmpdir(), 'oxx-intentions-'));
  const fichier = join(dossier, 'intentions.sqlite');
  const cle = randomBytes(32);
  const jeton = randomUUID();
  const intention = { session: randomUUID(), generation: randomUUID(), clientId: randomUUID(), texte };
  const departs = [];
  const fins = new Map();
  const moteur = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/rpc');
      assert.equal(req.headers.authorization, 'Bearer ' + jeton);
      let corps = '';
      req.setEncoding('utf8');
      for await (const partie of req) {
        corps += partie;
        assert.ok(corps.length <= 16_384);
      }
      const { method, params } = JSON.parse(corps);
      if (method === 'thread/read') {
        const fin = fins.get(params.clientId);
        assert.ok(!fin || fin.session === params.session);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(fin ?? null));
        return;
      }
      assert.equal(method, 'turn/start');
      assert.equal(params.texte, texte);
      const { clientId, session, generation } = params;
      const preuve = { clientId, session, generation, tour: randomUUID() };
      departs.push(preuve);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(preuve));
    } catch {
      res.writeHead(400).end();
    }
  });
  const ecoute = once(moteur, 'listening');
  moteur.listen(0, '127.0.0.1');
  await ecoute;
  t.after(() => {
    moteur.close();
    moteur.closeAllConnections();
  });
  t.diagnostic(dossier);
  const url = `http://127.0.0.1:${moteur.address().port}/rpc`;
  return {
    fichier, cle, jeton, intention, departs, url,
    terminer(clientId, statut) {
      const preuve = departs.find((depart) => depart.clientId === clientId);
      assert.ok(preuve);
      fins.set(clientId, { ...preuve, statut });
    },
    async lireFin(clientId) {
      const reponse = await fetch(url, {
        method: 'POST', headers: { Authorization: 'Bearer ' + jeton, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(6000),
        body: JSON.stringify({ method: 'thread/read', params: { clientId, session: intention.session } }),
      });
      assert.equal(reponse.status, 200);
      return reponse.json();
    },
  };
}

async function verifierRejeux(banc) {
  const { intention } = banc;
  const essais = [
    intention,
    { ...intention, texte: conflit },
    { ...intention, texte: texte + ' ' },
    { ...intention, session: randomUUID() },
    { ...intention, clientId: randomUUID() },
  ];
  const resultats = await Promise.all(essais.map((essai) => executer(banc, essai)));
  assert.deepEqual(resultats.map(({ verdict }) => verdict), [
    'intention_deja_enregistree', 'intention_conflictuelle', 'intention_conflictuelle',
    'intention_conflictuelle', 'intention_en_attente',
  ]);
}

function colonnes(banc) {
  const db = new DatabaseSync(banc.fichier, { readOnly: true });
  try { return db.prepare('SELECT * FROM intentions').all(); }
  finally { db.close(); }
}

async function creerBancFinale(t, { admissionPartagee = false } = {}) {
  const dossier = await mkdtemp(join(tmpdir(), 'oxx-finales-'));
  t.after(() => rm(dossier, { recursive: true, force: true }));
  const fichier = join(dossier, 'intentions.sqlite');
  const cle = randomBytes(32);
  const intention = { session: randomUUID(), generation: randomUUID(), clientId: randomUUID(), texte };
  const finale = { projet: 'projet-A', itemId: 'message-final', texte: 'Réponse finale strictement fictive.' };
  const item = { type: 'agentMessage', id: finale.itemId, text: finale.texte };
  const tour = { id: randomUUID(), itemsView: 'full', status: 'completed', error: null, items: [
    { type: 'userMessage', clientId: intention.clientId, content: [{ type: 'text', text: intention.texte }] },
    item,
  ] };
  const thread = { id: intention.session, turns: [tour] };
  const verification = { ...finale, session: thread.id, tour: tour.id };
  function lireDb(operation) {
    const db = new DatabaseSync(fichier);
    try { return operation(db); }
    finally { db.close(); }
  }
  if (admissionPartagee) {
    lireDb((db) => db.exec(`
      CREATE TABLE admission (singleton INTEGER PRIMARY KEY, phase TEXT, generation INTEGER, epoque TEXT, jeton TEXT);
      INSERT INTO admission (singleton, phase, generation) VALUES (1, 'ouverte', 0);
      CREATE TABLE preparations (id TEXT PRIMARY KEY);
      CREATE TABLE travaux_ouverts (id TEXT PRIMARY KEY);
      CREATE TABLE travail_exclusif (
        singleton INTEGER PRIMARY KEY, id TEXT REFERENCES travaux_ouverts (id) ON DELETE CASCADE
      );
    `));
  }
  return {
    fichier, cle, intention, finale, item, tour, thread, verification, lireDb,
    ouvrir: (options) => ouvrirRegistreIntentions(fichier, cle, { admissionPartagee, ...options }),
  };
}

async function creerBancRecette(t) {
  const banc = await creerBancFinale(t, { admissionPartagee: true });
  const mandat = { ...banc.intention, epoque: randomUUID(), jeton: randomUUID() };
  banc.lireDb((db) => db.prepare("UPDATE admission SET phase = 'reservee', epoque = ?, jeton = ?").run(mandat.epoque, mandat.jeton));
  const verifierPreuveDrainageLabo = (attendu, preuve) => attendu.travail === preuve?.travail;
  return { ...banc, mandat, verifierPreuveDrainageLabo,
    ouvrirRecette: (mandatRecetteLabo = mandat) => banc.ouvrir({ mandatRecetteLabo, verifierPreuveDrainageLabo }) };
}

if (process.argv[2] === '--enfant') {
  await traiterEnfant();
} else if (process.argv[2] === '--enfant-recette') {
  const [{ fichier, cle, mandat, intention }] = await once(process, 'message');
  const registre = ouvrirRegistreIntentions(fichier, Buffer.from(cle, 'base64'), {
    admissionPartagee: true, mandatRecetteLabo: mandat, verifierPreuveDrainageLabo: () => false,
  });
  try {
    process.send('pret');
    await once(process, 'message');
    process.send('depart');
    process.send(registre.reserverRecetteLabo(intention));
  } finally { registre.fermer(); process.disconnect(); }
} else {
  test('la disponibilité lit les intentions et les admissions sans ouvrir de travail ni changer leur génération', async (t) => {
    const banc = await creerBancFinale(t, { admissionPartagee: true });
    const registre = banc.ouvrir();
    try {
      const { texte: _, ...identite } = banc.intention;
      assert.deepEqual(registre.lireDisponibilite(), { motif: undefined, intention: undefined });
      assert.equal(registre.reserver(banc.intention).verdict, 'reservee');
      const avant = banc.lireDb((db) => db.prepare('SELECT * FROM admission').get());
      assert.deepEqual(registre.lireDisponibilite(), {
        motif: 'travail_ouvert', intention: { ...identite, tour: null },
      });
      assert.deepEqual(banc.lireDb((db) => db.prepare('SELECT * FROM admission').get()), avant);
      banc.lireDb((db) => db.exec("UPDATE admission SET phase = 'drainage'"));
      assert.equal(registre.lireDisponibilite().motif, 'admissions_fermees');
      banc.lireDb((db) => {
        db.exec('BEGIN EXCLUSIVE');
        try { assert.throws(() => registre.lireDisponibilite(), /locked/u); }
        finally { db.exec('ROLLBACK'); }
      });
      assert.equal(registre.lireDisponibilite().motif, 'admissions_fermees');
    } finally { registre.fermer(); }
  });

  test('après persistance et avant RPC, la mort du pont conserve le doute sans aucun envoi', async (t) => {
    const banc = await creerBanc(t);
    const resultat = await executer(banc, banc.intention, 'avant-envoi');
    assert.deepEqual(resultat, { verdict: 'reservee', etape: 'avant-envoi' });
    assert.equal(colonnes(banc)[0].phase, 'reservee');
    await verifierRejeux(banc);
    assert.equal(await banc.lireFin(banc.intention.clientId), null);
    assert.equal(banc.departs.length, 0);
    assert.ok(!(await readFile(banc.fichier)).includes(Buffer.from(texte)));
  });

  test('après RPC et avant attestation du départ, le pont redémarré ne réexpédie pas le départ', async (t) => {
    const banc = await creerBanc(t);
    await executer(banc, banc.intention, 'apres-envoi');
    const [preuve] = banc.departs;
    assert.equal(banc.departs.length, 1);
    assert.equal(colonnes(banc)[0].phase, 'reservee');
    await verifierRejeux(banc);
    assert.equal(banc.departs.length, 1);
    const registre = ouvrirRegistreIntentions(banc.fichier, banc.cle);
    try {
      assert.equal(registre.attesterFin({ ...preuve, statut: 'completed' }), false);
      assert.equal(registre.attesterDepart({ ...preuve, generation: randomUUID() }), false);
      assert.equal(registre.attesterDepart(preuve), true);
      assert.equal(registre.attesterFin({ ...preuve, tour: randomUUID(), statut: 'completed' }), false);
      assert.equal(registre.attesterFin({ ...preuve, statut: 'in_progress' }), false);
      assert.equal((await executer(banc, { ...banc.intention, clientId: randomUUID() })).verdict, 'intention_en_attente');
      assert.equal(await banc.lireFin(preuve.clientId), null);
      banc.terminer(preuve.clientId, 'completed');
      const terminale = await banc.lireFin(preuve.clientId);
      assert.equal(registre.attesterFin(terminale), true);
      assert.equal(registre.attesterFin(terminale), true);
      assert.equal(registre.attesterFin({ ...terminale, statut: 'failed' }), false);
    } finally { registre.fermer(); }
    assert.equal((await executer(banc, banc.intention)).verdict, 'intention_deja_enregistree');
    assert.equal((await executer(banc, { ...banc.intention, clientId: randomUUID() })).verdict, 'reservee');
    assert.equal(banc.departs.length, 2);
    assert.equal(banc.departs.filter(({ clientId }) => clientId === banc.intention.clientId).length, 1);
    assert.deepEqual(colonnes(banc).map(({ phase }) => phase), ['terminee', 'depart_atteste']);
  });

  test('un départ déjà attesté reste acquis après la mort du pont et bloque jusqu’à la fin', async (t) => {
    const banc = await creerBanc(t);
    await executer(banc, banc.intention, 'apres-depart');
    const [preuve] = banc.departs;
    await verifierRejeux(banc);
    assert.equal(banc.departs.length, 1);
    assert.equal(colonnes(banc)[0].phase, 'depart_atteste');
    const registre = ouvrirRegistreIntentions(banc.fichier, banc.cle);
    banc.terminer(preuve.clientId, 'interrupted');
    try { assert.equal(registre.attesterFin(await banc.lireFin(preuve.clientId)), true); }
    finally { registre.fermer(); }
    assert.equal(colonnes(banc)[0].statut_terminal, 'interrupted');
    assert.ok(!(await readFile(banc.fichier)).includes(Buffer.from(texte)));
  });

  test('des intentions concurrentes n’ouvrent qu’un seul départ interprocessus', async (t) => {
    const banc = await creerBanc(t);
    const trois = [banc.intention, banc.intention, { ...banc.intention, clientId: randomUUID() }];
    const resultats = await Promise.all(trois.map((intention) => executer(banc, intention)));
    assert.equal(resultats.filter(({ verdict }) => verdict === 'reservee').length, 1);
    assert.equal(banc.departs.length, 1);
    assert.equal(colonnes(banc).length, 1);
  });

  test('une activité en mémoire empêche la réservation sans masquer un doublon déjà inscrit', async (t) => {
    const banc = await creerBanc(t);
    const registre = ouvrirRegistreIntentions(banc.fichier, banc.cle);
    try {
      const suspendu = { admettreNouvelle: false };
      assert.equal(registre.reserver(banc.intention, suspendu).verdict, 'intention_en_attente');
      assert.equal(registre.lireSessionEnAttente(), null);
      assert.equal(colonnes(banc).length, 0);
      assert.equal(registre.reserver(banc.intention).verdict, 'reservee');
      assert.equal(registre.reserver(banc.intention, suspendu).verdict, 'intention_deja_enregistree');
    } finally { registre.fermer(); }
  });

  test('la preuve de finale survit à la réouverture et lie toutes les identités au texte', async (t) => {
    const banc = await creerBancFinale(t);
    const { intention, finale, thread, verification } = banc;
    let registre = banc.ouvrir();
    try {
      assert.equal(registre.reserver(intention).verdict, 'reservee');
      assert.equal(registre.verifierFinale(verification), false);
      assert.deepEqual(registre.reconcilier({ generation: randomUUID(), thread, finale }),
        { verdict: 'preuve_insuffisante' });
      const threadAltere = structuredClone(thread);
      threadAltere.turns[0].items[0].content[0].text = conflit;
      assert.deepEqual(registre.reconcilier({ generation: intention.generation, thread: threadAltere, finale }),
        { verdict: 'preuve_insuffisante' });
      assert.deepEqual(registre.reconcilier({ generation: intention.generation, thread, finale }),
        { verdict: 'reconciliee', statut: 'completed', finalePersistee: true });
    } finally { registre.fermer(); }
    assert.ok(!(await readFile(banc.fichier)).includes(Buffer.from(finale.texte)));

    registre = banc.ouvrir();
    try {
      assert.equal(registre.verifierFinale(verification), true);
      assert.equal(registre.verifierHistorique(thread), true);
      assert.equal(registre.verifierHistorique({ ...thread, turns: [] }), false);
      assert.equal(registre.verifierHistorique({ id: randomUUID(), turns: [] }), true);
      const suivante = { ...intention, clientId: randomUUID(), generation: randomUUID(), texte: conflit };
      const secondTour = { ...structuredClone(thread.turns[0]), id: randomUUID() };
      Object.assign(secondTour.items[0], { clientId: suivante.clientId, content: [{ type: 'text', text: conflit }] });
      assert.equal(registre.reserver(suivante).verdict, 'reservee');
      const depart = { ...suivante, tour: secondTour.id };
      assert.equal(registre.attesterDepart(depart), true);
      assert.equal(registre.attesterFin({ ...depart, statut: secondTour.status }), true);
      assert.equal(registre.verifierHistorique(thread), false);
      assert.equal(registre.verifierHistorique({ ...thread, turns: [...thread.turns, secondTour] }), true);
      assert.equal(registre.verifierHistorique({ ...thread, turns: [thread.turns[0], thread.turns[0]] }), false);
      assert.equal(registre.verifierFinale(null), false);
      for (const [champ, valeur] of Object.entries({
        projet: 'projet-B', session: randomUUID(), tour: randomUUID(), itemId: 'autre-item', texte: finale.texte + ' ',
      })) {
        assert.equal(registre.verifierFinale({ ...verification, [champ]: valeur }), false, champ);
      }
      banc.lireDb((db) => db.prepare('UPDATE intentions SET generation = ?').run(randomUUID()));
      assert.equal(registre.verifierFinale(verification), false);
      banc.lireDb((db) => db.prepare('UPDATE intentions SET generation = ?').run(intention.generation));
      assert.equal(registre.verifierFinale(verification), true);
      banc.lireDb((db) => db.exec('UPDATE preuves_finales SET empreinte = zeroblob(32)'));
      assert.equal(registre.verifierFinale(verification), false);
    } finally { registre.fermer(); }

    const autreDossier = await mkdtemp(join(tmpdir(), 'oxx-autres-finales-'));
    t.after(() => rm(autreDossier, { recursive: true, force: true }));
    const autre = ouvrirRegistreIntentions(join(autreDossier, 'intentions.sqlite'), banc.cle);
    try { assert.equal(autre.verifierFinale(verification), false); }
    finally { autre.fermer(); }
  });

  test('un candidat contredit par le tour natif ne produit aucune preuve et laisse la clôture se faire', async (t) => {
    const cas = [
      ['texte différent', ({ item }) => { item.text += ' Autre.'; }],
      ['item absent', ({ tour }) => { tour.items.pop(); }],
      ['item dupliqué', ({ tour, item }) => { tour.items.push({ ...item }); }],
      ['phase de commentaire', ({ item }) => { item.phase = 'commentary'; }],
      ['autre finale explicite', ({ tour }) => {
        tour.items.splice(1, 0, { id: 'explicite', type: 'agentMessage', phase: 'final_answer', text: 'Autre.' });
      }],
      ['item supplémentaire', ({ tour }) => { tour.items.push({ id: 'outil', type: 'commandExecution' }); }],
      ['erreur native', ({ tour }) => { tour.error = { message: 'Erreur fictive.' }; }],
      ['tour interrompu', ({ tour }) => { tour.status = 'interrupted'; }],
    ];
    for (const [nom, modifier] of cas) {
      await t.test(nom, async (t) => {
        const banc = await creerBancFinale(t);
        const { intention, finale, thread, tour, verification } = banc;
        modifier(banc);
        const registre = banc.ouvrir();
        try {
          assert.equal(registre.reserver(intention).verdict, 'reservee');
          assert.deepEqual(registre.reconcilier({ generation: intention.generation, thread, finale }),
            { verdict: 'reconciliee', statut: tour.status });
          assert.equal(registre.verifierFinale(verification), false);
          assert.equal(banc.lireDb((db) => db.prepare('SELECT count(*) AS total FROM preuves_finales').get().total), 0);
        } finally { registre.fermer(); }
      });
    }
  });

  test('une panne d’insertion de la preuve annule la fin et la libération de l’admission', async (t) => {
    const banc = await creerBancFinale(t, { admissionPartagee: true });
    const { intention, finale, thread, verification } = banc;
    const registre = banc.ouvrir();
    const reconcilier = () => registre.reconcilier({ generation: intention.generation, thread, finale });
    const travauxOuverts = () => banc.lireDb((db) => db.prepare('SELECT id FROM travaux_ouverts').all());
    try {
      assert.equal(registre.reserver(intention).verdict, 'reservee');
      const travaux = travauxOuverts();
      assert.equal(travaux.length, 1);
      banc.lireDb((db) => db.exec(`
        CREATE TRIGGER refuser_preuve BEFORE INSERT ON preuves_finales BEGIN
          SELECT RAISE(ABORT, 'panne de preuve simulée');
        END;
      `));
      assert.throws(reconcilier, /panne de preuve simulée/u);
      assert.equal(colonnes(banc)[0].phase, 'reservee');
      assert.deepEqual(travauxOuverts(), travaux);
      assert.equal(registre.verifierFinale(verification), false);
      banc.lireDb((db) => db.exec('DROP TRIGGER refuser_preuve'));
      assert.deepEqual(reconcilier(), { verdict: 'reconciliee', statut: 'completed', finalePersistee: true });
      assert.equal(colonnes(banc)[0].phase, 'terminee');
      assert.deepEqual(travauxOuverts(), []);
      assert.equal(registre.verifierFinale(verification), true);
    } finally { registre.fermer(); }
  });

  test('le drainage ne libère le travail qu’après la fin native, même après réouverture', async (t) => {
    for (const methode of ['notification', 'relecture']) {
      await t.test(methode, async (t) => {
        const banc = await creerBancFinale(t, { admissionPartagee: true });
        const { intention, tour, thread, finale } = banc;
        const { texte: _, ...identite } = intention;
        const depart = { ...identite, tour: tour.id };
        const ouvrirAvecVerification = () => banc.ouvrir({
          verifierPreuveDrainageLabo: (attendu, preuve) => preuve?.travail === attendu.travail,
        });
        const travaux = () => banc.lireDb((db) => db.prepare('SELECT id FROM travaux_ouverts').all());
        const initial = ouvrirAvecVerification();
        let preuve;
        try {
          assert.equal(initial.reserver(intention, { exigerDrainageLabo: true }).verdict, 'reservee');
          assert.equal(initial.attesterDepart(depart), true);
          preuve = { travail: travaux()[0].id };
          assert.equal(initial.attesterDrainageLabo({ ...depart, preuve }), false);
          if (methode === 'notification') assert.equal(initial.attesterFin({ ...depart, statut: 'completed' }), true);
          else assert.deepEqual(initial.reconcilier({ generation: intention.generation, thread, finale }),
            { verdict: 'reconciliee', statut: 'completed', finalePersistee: true });
        } finally { initial.fermer(); }

        const concurrent = banc.ouvrir();
        const registre = ouvrirAvecVerification();
        const nouvelle = { ...intention, clientId: randomUUID() };
        try {
          assert.deepEqual(travaux(), [{ __proto__: null, id: preuve.travail }]);
          assert.equal(concurrent.lireDisponibilite().motif, 'travail_ouvert');
          assert.notEqual(concurrent.reserver(nouvelle).verdict, 'reservee');
          assert.equal(concurrent.attesterDrainageLabo({ ...depart, preuve }), false);
          for (const faux of [{ preuve: {} }, { tour: randomUUID() }, { generation: randomUUID() }]) {
            assert.equal(registre.attesterDrainageLabo({ ...depart, preuve, ...faux }), false);
          }

          banc.lireDb((db) => db.exec(`
            CREATE TRIGGER refuser_liberation BEFORE DELETE ON travaux_ouverts BEGIN
              SELECT RAISE(ABORT, 'panne de libération simulée');
            END;
          `));
          const clore = () => registre.attesterDrainageLabo({ ...depart, preuve });
          assert.throws(clore, /panne de libération simulée/u);
          assert.equal(concurrent.lireDisponibilite().motif, 'travail_ouvert');
          assert.equal(colonnes(banc)[0].phase, 'terminee');
          banc.lireDb((db) => db.exec('DROP TRIGGER refuser_liberation'));
          assert.equal(clore(), true);
          assert.deepEqual(travaux(), []);
          assert.equal(registre.attesterDrainageLabo({ ...depart, preuve }), false);
          assert.equal(concurrent.reserver(nouvelle).verdict, 'reservee');
        } finally {
          registre.fermer();
          concurrent.fermer();
        }
      });
    }
  });

  test('la recette opt-in vérifie le mandat et le titulaire sans rouvrir l’admission générale', async (t) => {
    const banc = await creerBancRecette(t);
    const { mandat, intention } = banc;
    assert.throws(() => banc.ouvrir({ mandatRecetteLabo: mandat }), /mandat exact/u);
    assert.throws(() => banc.ouvrirRecette({ ...mandat, extra: true }), /mandat exact/u);
    const ordinaire = banc.ouvrir();
    const recette = banc.ouvrirRecette();
    try {
      assert.equal(ordinaire.reserverRecetteLabo, undefined);
      const refus = (motif) => ({ verdict: 'admission_indisponible', motif });
      assert.deepEqual(ordinaire.reserver(banc.intention), refus('admissions_fermees'));
      for (const champ of ['session', 'generation', 'clientId', 'texte']) {
        assert.deepEqual(recette.reserverRecetteLabo({ ...intention, [champ]: randomUUID() }), refus('mandat_invalide'));
      }
      assert.deepEqual(recette.reserverRecetteLabo({ ...intention, jeton: mandat.jeton }), refus('mandat_invalide'));
      const changer = (phase, epoque, jeton) => banc.lireDb((db) =>
        db.prepare('UPDATE admission SET phase = ?, epoque = ?, jeton = ?').run(phase, epoque, jeton));
      changer('effet_enregistre', mandat.epoque, mandat.jeton);
      assert.deepEqual(recette.reserverRecetteLabo(intention), refus('admission_non_reservee'));
      changer('reservee', randomUUID(), mandat.jeton);
      assert.deepEqual(recette.reserverRecetteLabo(intention), refus('titulaire_invalide'));
      changer('reservee', mandat.epoque, randomUUID());
      assert.deepEqual(recette.reserverRecetteLabo(intention), refus('titulaire_invalide'));
      changer('reservee', mandat.epoque, mandat.jeton);
      banc.lireDb((db) => db.prepare('INSERT INTO travaux_ouverts VALUES (?)').run(randomUUID()));
      assert.deepEqual(recette.reserverRecetteLabo(intention), refus('travail_ouvert'));
      assert.equal(colonnes(banc).length, 0);
      assert.equal(banc.lireDb((db) => db.prepare('SELECT count(*) AS total FROM recettes_intentions_oxx_labo').get()).total, 0);
    } finally { recette.fermer(); ordinaire.fermer(); }
  });

  test('la consommation de recette survit à la réouverture et au drainage après fin native', async (t) => {
    const banc = await creerBancRecette(t);
    const { mandat, intention, tour, thread, finale } = banc;
    const initial = banc.ouvrirRecette();
    try { assert.deepEqual(initial.reserverRecetteLabo(intention), { verdict: 'reservee' }); }
    finally { initial.fermer(); }
    const repris = banc.ouvrirRecette();
    const autreIntention = { ...intention, clientId: randomUUID() };
    const autreMandat = { ...mandat, ...autreIntention };
    const concurrent = banc.ouvrirRecette(autreMandat);
    const ordinaire = banc.ouvrir();
    try {
      const dejaConsommee = { verdict: 'admission_indisponible', motif: 'recette_deja_consommee' };
      assert.deepEqual(repris.reserverRecetteLabo(intention), dejaConsommee);
      assert.deepEqual(concurrent.reserverRecetteLabo(autreIntention), dejaConsommee);
      assert.equal(ordinaire.reserver(autreIntention).verdict, 'intention_en_attente');
      const travaux = () => banc.lireDb((db) => db.prepare('SELECT id FROM travaux_ouverts').all());
      const [travail] = travaux();
      const contexte = { ...intention, tour: tour.id };
      const preuve = { travail: travail.id };
      assert.equal(repris.attesterDrainageLabo({ ...contexte, preuve }), false);
      assert.deepEqual(repris.reconcilier({ generation: intention.generation, thread, finale }),
        { verdict: 'reconciliee', statut: 'completed', finalePersistee: true });
      assert.deepEqual(travaux(), [travail]);
      assert.equal(repris.verifierFinale(banc.verification), true);
      assert.equal(repris.attesterDrainageLabo({ ...contexte, preuve: {} }), false);
      assert.equal(repris.attesterDrainageLabo({ ...contexte, preuve }), true);
      assert.deepEqual(travaux(), []);
      assert.deepEqual(concurrent.reserverRecetteLabo(autreIntention), dejaConsommee);
      assert.deepEqual(ordinaire.reserver(autreIntention), { verdict: 'admission_indisponible', motif: 'admissions_fermees' });
      assert.equal(banc.lireDb((db) => db.prepare('SELECT phase FROM admission').get()).phase, 'reservee');
    } finally { ordinaire.fermer(); concurrent.fermer(); repris.fermer(); }
  });

  test('un changement de phase concurrent sous verrou gagne contre une recette déjà préparée', async (t) => {
    const banc = await creerBancRecette(t);
    const enfant = fork(fileURLToPath(import.meta.url), ['--enfant-recette'], {
      execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
    });
    const signal = AbortSignal.timeout(6000);
    const fin = once(enfant, 'exit', { signal });
    fin.catch(() => {});
    const autorite = new DatabaseSync(banc.fichier);
    try {
      const pret = once(enfant, 'message', { signal });
      enfant.send({ fichier: banc.fichier, cle: banc.cle.toString('base64'), mandat: banc.mandat, intention: banc.intention });
      assert.equal((await pret)[0], 'pret');
      autorite.exec("BEGIN IMMEDIATE; UPDATE admission SET phase = 'effet_enregistre';");
      const verdict = (async () => {
        assert.equal((await once(enfant, 'message', { signal }))[0], 'depart');
        const resultat = once(enfant, 'message', { signal });
        autorite.exec('COMMIT');
        return resultat;
      })();
      enfant.send('reserver');
      assert.deepEqual((await verdict)[0], { verdict: 'admission_indisponible', motif: 'admission_non_reservee' });
      assert.deepEqual(await fin, [0, null]);
      assert.equal(colonnes(banc).length, 0);
    } finally {
      if (autorite.isTransaction) autorite.exec('ROLLBACK');
      autorite.close();
      if (enfant.exitCode === null && enfant.signalCode === null) enfant.kill();
    }
  });

  test('la panne SQLite à l’inscription du drainage annule toute la réservation de recette', async (t) => {
    const banc = await creerBancRecette(t);
    const registre = banc.ouvrirRecette();
    try {
      banc.lireDb((db) => db.exec(`
        CREATE TRIGGER refuser_recette BEFORE INSERT ON drainages_intentions_oxx BEGIN
          SELECT RAISE(ABORT, 'panne de recette simulée');
        END;
      `));
      assert.throws(() => registre.reserverRecetteLabo(banc.intention), /panne de recette simulée/u);
      banc.lireDb((db) => {
        for (const table of ['intentions', 'travaux_ouverts', 'travail_exclusif', 'travaux_intentions_oxx',
          'drainages_intentions_oxx', 'recettes_intentions_oxx_labo']) {
          assert.equal(db.prepare(`SELECT count(*) AS nombre FROM ${table}`).get().nombre, 0);
        }
        assert.equal(db.prepare('SELECT generation FROM admission').get().generation, 0);
        db.exec('DROP TRIGGER refuser_recette');
      });
      assert.deepEqual(registre.reserverRecetteLabo(banc.intention), { verdict: 'reservee' });
    } finally { registre.fermer(); }
  });

  test('la clôture orpheline exige une relecture et un repos concordants et persiste sans finale', async (t) => {
    const banc = await creerBancFinale(t, { admissionPartagee: true });
    const { intention, tour, thread, finale, lireDb } = banc;
    const { texte: _, ...identite } = intention;
    const successeur = randomUUID();
    const cible = { ...identite, tour: tour.id, successeur, thread, preuve: 'repos-observe' };
    let ancienneGenerationSortie = false;
    let drainage = false;
    const ouvrir = () => banc.ouvrir({
      verifierPreuveDrainageLabo: (_attendue, preuve) => drainage && preuve === cible.preuve,
      verifierPreuveOrphelineLabo: (attendue, _preuve, lecture) =>
        ancienneGenerationSortie && attendue.successeur === successeur && lecture === thread,
    });
    const registre = ouvrir();
    try {
      assert.equal(registre.reserver(intention, { exigerDrainageLabo: true }).verdict, 'reservee');
      assert.equal(registre.cloreOrphelineLabo(cible), false);
      assert.ok(registre.attesterDepart(cible));
      drainage = true;
      assert.equal(registre.cloreOrphelineLabo(cible), false);
      tour.status = 'interrupted';
      assert.equal(registre.cloreOrphelineLabo(cible), false);
      ancienneGenerationSortie = true;
      drainage = false;
      assert.equal(registre.cloreOrphelineLabo(cible), false);
      drainage = true;
      tour.items.push({ type: 'userMessage', clientId: randomUUID() });
      assert.equal(registre.cloreOrphelineLabo(cible), false);
      tour.items.pop();
      thread.turns.push({ id: randomUUID(), status: 'in_progress', itemsView: 'full', items: [] });
      assert.equal(registre.cloreOrphelineLabo(cible), false);
      thread.turns.pop();
      lireDb((db) => db.exec(`
        CREATE TRIGGER refuser_liberation_orpheline BEFORE DELETE ON travaux_ouverts BEGIN
          SELECT RAISE(ABORT, 'panne de libération orpheline');
        END;
      `));
      assert.throws(() => registre.cloreOrphelineLabo(cible), /panne de libération orpheline/u);
      assert.equal(registre.lireDisponibilite().motif, 'travail_ouvert');
      assert.equal(lireDb((db) => db.prepare('SELECT count(*) AS total FROM clotures_orphelines_labo').get().total), 0);
      lireDb((db) => db.exec('DROP TRIGGER refuser_liberation_orpheline'));
      assert.equal(registre.cloreOrphelineLabo(cible), true);
    } finally { registre.fermer(); }
    const reprise = ouvrir();
    try {
      assert.equal(reprise.lireDisponibilite().motif, undefined);
      assert.equal(reprise.cloreOrphelineLabo(cible), false);
      assert.equal(reprise.attesterFin({ ...cible, statut: 'interrupted' }), false);
      assert.equal(reprise.reserver(intention).verdict, 'intention_deja_enregistree');
      assert.equal(reprise.verifierHistorique(thread), true);
      assert.equal(reprise.verifierFinale({ ...finale, session: thread.id, tour: tour.id }), false);
      assert.equal(lireDb((db) => db.prepare('SELECT successeur FROM clotures_orphelines_labo').get().successeur), successeur);
    } finally { reprise.fermer(); }
  });

  test('un départ non attesté ne retrouve son tour qu’à partir de son message natif exact', async (t) => {
    const banc = await creerBancFinale(t, { admissionPartagee: true });
    const { intention, tour, thread } = banc;
    const { texte: _, ...identite } = intention;
    const successeur = randomUUID();
    const cible = { ...identite, tour: null, successeur, thread, preuve: 'repos-observe' };
    const oracles = [];
    const registre = banc.ouvrir({
      verifierPreuveDrainageLabo(attendue, preuve) {
        oracles.push(attendue.tour);
        return preuve === cible.preuve;
      },
      verifierPreuveOrphelineLabo(attendue) {
        oracles.push(attendue.tour);
        return attendue.successeur === successeur;
      },
    });
    try {
      assert.equal(registre.reserver(intention, { exigerDrainageLabo: true }).verdict, 'reservee');
      tour.status = 'interrupted';
      assert.equal(registre.cloreOrphelineLabo({ ...cible, tour: tour.id }), false);
      assert.equal(registre.cloreOrphelineLabo({ ...cible, thread: { ...thread, turns: [] } }), false);
      const utilisateur = tour.items[0];
      utilisateur.clientId = randomUUID();
      assert.equal(registre.cloreOrphelineLabo(cible), false);
      assert.deepEqual(oracles, []);
      assert.equal(registre.lireDisponibilite().intention.tour, null);
      utilisateur.clientId = identite.clientId;
      assert.equal(registre.cloreOrphelineLabo({ ...cible, preuve: 'incertaine' }), false);
      assert.deepEqual(oracles, [tour.id, tour.id]);
      assert.equal(registre.lireDisponibilite().intention.tour, null);
      assert.equal(registre.cloreOrphelineLabo(cible), true);
      assert.equal(registre.cloreOrphelineLabo(cible), false);
      assert.equal(registre.verifierHistorique(thread), true);
    } finally { registre.fermer(); }
  });
}
