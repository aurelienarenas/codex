import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { creerJournalConversation } from './journal-conversation.mjs';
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

// Preuve native stricte v2 : fixtures synthétiques, aucune donnée réelle.
const reponseNative = 'Réponse native strictement fictive NAT-01.';
const empreinteHex = (texteMessage) => createHash('sha256').update(texteMessage, 'utf8').digest('hex');
const idOpaque = (prefixe) => prefixe + randomUUID().replaceAll('-', '');

function tourNatif(intention, { texteReponse = reponseNative, status = 'completed', error = null, phase = null } = {}) {
  const id = randomUUID();
  return { id, itemsView: 'full', status, error, items: [
    { type: 'userMessage', id: idOpaque('u_'), clientId: intention.clientId, content: [{ type: 'text', text: intention.texte }] },
    { type: 'agentMessage', id: idOpaque('msg_'), phase, text: texteReponse },
  ] };
}

function preuveNative(intention, tour, surcharge = {}) {
  const message = tour.items.at(-1);
  return { concluante: true, finAttestable: true, threadId: intention.session, tourId: tour.id,
    reponseId: idOpaque('resp_'), itemIdNatif: message.id, empreinteMessage: 'sha256:' + empreinteHex(message.text),
    motifNatif: { type: 'word', truncated: false }, issue: 'complete', ...surcharge };
}

const plafond = { motifNatif: { type: 'limit', truncated: false }, issue: 'partielle', finAttestable: false };

// Tour relu comme l’app-server 0.174 après un appel MCP écho : commentaire, appel, puis finale explicite.
const commentaireNatif = 'Je consulte l’outil écho fictif NAT-MCP.';
function tourAvecOutil(intention, { texteReponse = reponseNative, status = 'completed', error = null } = {}) {
  const id = randomUUID();
  const appel = idOpaque('call_');
  return { id, itemsView: 'full', status, error, items: [
    { type: 'userMessage', id: idOpaque('u_'), clientId: intention.clientId, content: [{ type: 'text', text: intention.texte }] },
    { type: 'agentMessage', id: idOpaque('msg_'), phase: 'commentary', text: commentaireNatif },
    { type: 'mcpToolCall', id: appel, server: 'echo-synthetique', tool: 'echo', status: 'completed',
      arguments: { texte: 'ping fictif' }, result: { content: [{ type: 'text', text: 'ping fictif' }] }, error: null },
    { type: 'agentMessage', id: idOpaque('msg_'), phase: 'final_answer', text: texteReponse },
  ] };
}

async function creerBancNatif(t, { admissionPartagee = false } = {}) {
  const banc = await creerBancFinale(t, { admissionPartagee });
  const session = banc.intention.session;
  const generation = banc.intention.generation;
  const thread = { id: session, turns: [] };
  const nouvelleIntention = (texteIntention = texte) => ({ session, generation, clientId: randomUUID(), texte: texteIntention });
  const recus = () => banc.lireDb((db) => db.prepare('SELECT count(*) AS total FROM recus_natifs_labo').get().total);
  return {
    ...banc, session, generation, thread, nouvelleIntention, recus,
    ouvrirNatif: (options) => banc.ouvrir({ preuveNativeStricteLabo: true, ...options }),
    // Réserve, atteste le départ et ajoute le tour natif lu ; la fin reste à attester par l’appelant.
    demarrer(registre, intention, tour) {
      assert.equal(registre.reserver(intention).verdict, 'reservee');
      assert.equal(registre.attesterDepart({ ...intention, tour: tour.id }), true);
      thread.turns.push(tour);
    },
    finir: (registre, intention, tour) =>
      assert.equal(registre.attesterFin({ ...intention, tour: tour.id, statut: tour.status }), true),
    verifier: (registre, tour, message = tour.items.at(-1)) =>
      registre.verifierPreuveNativeLabo({ session, tour: tour.id, itemId: message.id, texte: message.text }),
  };
}

// Politique d’attestation par intention : outils de simulation d’une base antérieure au correctif.
const finaleDe = (tour) => ({ projet: 'projet-A', itemId: tour.items.at(-1).id, texte: tour.items.at(-1).text });
const verificationDe = (session, tour) => ({ ...finaleDe(tour), session, tour: tour.id });
const colonnesHistoriques = ['client', 'session', 'generation', 'empreinte', 'phase', 'tour', 'statut_terminal'];

// Empreinte v1 forgée hors registre, au format exact de la preuve finale historique.
function injecterV1(banc, intention, tour) {
  const { projet, itemId, texte: texteFinal } = finaleDe(tour);
  const empreinte = createHmac('sha256', banc.cle).update(JSON.stringify([
    'oxx/finale-app-server', 1, projet, intention.session, intention.clientId, intention.generation, tour.id,
    itemId, texteFinal, tour.status,
  ])).digest();
  banc.lireDb((db) => db.prepare('INSERT INTO preuves_finales (client, empreinte) VALUES (?, ?)').run(intention.clientId, empreinte));
}

const finalesV1 = (banc, client) => banc.lireDb((db) =>
  db.prepare('SELECT count(*) AS total FROM preuves_finales WHERE client = ?').get(client).total);

const politiques = (banc) => banc.lireDb((db) => Object.fromEntries(
  db.prepare('SELECT client, politique, origine FROM politiques_recu').all()
    .map(({ client, politique, origine }) => [client, politique + '/' + origine])));

// Ramène la base au schéma antérieur au correctif : ni table de politiques, ni déclencheurs associés.
function retirerPolitiques(banc) {
  banc.lireDb((db) => db.exec(`
    DROP TRIGGER IF EXISTS finale_v1_politique_historique;
    DROP TRIGGER IF EXISTS recu_natif_politique_compatible;
    DROP TABLE IF EXISTS politiques_recu;
  `));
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

  test('la preuve native stricte reste inactive par défaut et ne modifie pas le schéma', async (t) => {
    const banc = await creerBancNatif(t);
    assert.throws(() => banc.ouvrir({ preuveNativeStricteLabo: 'oui' }), /booléen/u);
    const registre = banc.ouvrir();
    try {
      assert.equal(registre.attesterPreuveNativeLabo, undefined);
      assert.equal(registre.verifierPreuveNativeLabo, undefined);
      assert.equal(banc.lireDb((db) =>
        db.prepare("SELECT count(*) AS total FROM sqlite_schema WHERE name = 'recus_natifs_labo'").get().total), 0);
    } finally { registre.fermer(); }
  });

  test('deux tours du même fil, complet puis plafonné, gardent leur reçu après redémarrage', async (t) => {
    const banc = await creerBancNatif(t);
    const premiere = banc.intention;
    const seconde = banc.nouvelleIntention('Seconde question fictive NAT-02.');
    const complet = tourNatif(premiere);
    const plafonne = tourNatif(seconde, { texteReponse: 'Réponse coupée au plaf', status: 'failed',
      error: { message: 'Plafond fictif.' } });
    const preuveComplete = preuveNative(premiere, complet);
    const preuvePlafonnee = preuveNative(seconde, plafonne, plafond);
    let registre = banc.ouvrirNatif();
    try {
      banc.demarrer(registre, premiere, complet);
      const enCours = { ...banc.thread, turns: [{ ...complet, status: 'inProgress' }] };
      assert.deepEqual(registre.attesterPreuveNativeLabo({ ...premiere, thread: enCours, preuve: preuveComplete }),
        { verdict: 'lecture_insuffisante' });
      // Tour natif terminé, fin du registre pas encore attestée : le reçu est joint, rien n’est encore attesté.
      assert.deepEqual(registre.attesterPreuveNativeLabo({ ...premiere, thread: banc.thread, preuve: preuveComplete }),
        { verdict: 'preuve_enregistree', tour: complet.id, itemId: complet.items[1].id, issue: 'complete' });
      assert.equal(banc.verifier(registre, complet), null);
      banc.finir(registre, premiere, complet);
      assert.deepEqual(banc.verifier(registre, complet), { issue: 'complete' });

      // Preuve tardive après clôture, toujours sous la borne : jointe après les mêmes contrôles.
      banc.demarrer(registre, seconde, plafonne);
      banc.finir(registre, seconde, plafonne);
      assert.deepEqual(registre.attesterPreuveNativeLabo({ ...seconde, thread: banc.thread, preuve: preuvePlafonnee }),
        { verdict: 'preuve_enregistree', tour: plafonne.id, itemId: plafonne.items[1].id, issue: 'partielle' });
      assert.deepEqual(banc.verifier(registre, plafonne), { issue: 'partielle' });
    } finally { registre.fermer(); }

    const contenu = await readFile(banc.fichier);
    for (const secret of [reponseNative, 'Réponse coupée au plaf', empreinteHex(reponseNative), 'x-client-request-id']) {
      assert.ok(!contenu.includes(Buffer.from(secret)), secret);
    }

    registre = banc.ouvrirNatif();
    try {
      assert.deepEqual(banc.verifier(registre, complet), { issue: 'complete' });
      assert.deepEqual(banc.verifier(registre, plafonne), { issue: 'partielle' });
      assert.equal(registre.verifierPreuveNativeLabo({ session: banc.session, tour: complet.id,
        itemId: complet.items[1].id, texte: reponseNative + ' ' }), null);
      assert.deepEqual(registre.attesterPreuveNativeLabo({ ...premiere, thread: banc.thread, preuve: preuveComplete }),
        { verdict: 'preuve_deja_enregistree' });
      assert.equal(registre.verifierHistorique(banc.thread), true);
    } finally { registre.fermer(); }

    const autreCle = ouvrirRegistreIntentions(banc.fichier, randomBytes(32), { preuveNativeStricteLabo: true });
    try { assert.equal(banc.verifier(autreCle, complet), null); }
    finally { autreCle.fermer(); }

    const ordinaire = banc.ouvrir();
    try {
      assert.equal(ordinaire.verifierPreuveNativeLabo, undefined);
      assert.equal(ordinaire.verifierHistorique(banc.thread), true);
    } finally { ordinaire.fermer(); }
  });

  test('deux tours au texte identique ne se prêtent ni preuve, ni item, ni réponse', async (t) => {
    const banc = await creerBancNatif(t);
    const premiere = banc.intention;
    const seconde = banc.nouvelleIntention();
    const tour1 = tourNatif(premiere);
    const tour2 = tourNatif(seconde);
    const preuve1 = preuveNative(premiere, tour1);
    const registre = banc.ouvrirNatif();
    try {
      banc.demarrer(registre, premiere, tour1);
      banc.finir(registre, premiere, tour1);
      assert.equal(registre.attesterPreuveNativeLabo({ ...premiere, thread: banc.thread, preuve: preuve1 }).verdict,
        'preuve_enregistree');
      banc.demarrer(registre, seconde, tour2);
      banc.finir(registre, seconde, tour2);
      const essayer = (preuve) => registre.attesterPreuveNativeLabo({ ...seconde, thread: banc.thread, preuve }).verdict;
      assert.equal(essayer(preuve1), 'tour_non_atteste');
      assert.equal(essayer(preuveNative(seconde, tour2, { itemIdNatif: tour1.items[1].id })), 'message_discordant');
      assert.equal(essayer(preuveNative(seconde, tour2, { reponseId: preuve1.reponseId })), 'preuve_conflictuelle');
      assert.equal(banc.recus(), 1);
      assert.equal(banc.verifier(registre, tour2), null);
      assert.equal(essayer(preuveNative(seconde, tour2)), 'preuve_enregistree');
      assert.deepEqual(banc.verifier(registre, tour2), { issue: 'complete' });
      assert.equal(banc.verifier(registre, tour2, tour1.items[1]), null);
      assert.equal(banc.verifier(registre, tour1, tour2.items[1]), null);
      // Une répétition exacte reste idempotente même après le tour suivant.
      assert.equal(registre.attesterPreuveNativeLabo({ ...premiere, thread: banc.thread, preuve: preuve1 }).verdict,
        'preuve_deja_enregistree');
    } finally { registre.fermer(); }
  });

  test('empreinte, item, génération, forme, issue ou ordre divergents ne laissent aucun reçu', async (t) => {
    const banc = await creerBancNatif(t);
    const { intention } = banc;
    const tour = tourNatif(intention);
    const preuve = preuveNative(intention, tour);
    const registre = banc.ouvrirNatif();
    const essayer = (surcharge = {}, contexte = {}) => registre.attesterPreuveNativeLabo({
      ...intention, thread: banc.thread, preuve: { ...preuve, ...surcharge }, ...contexte }).verdict;
    try {
      assert.equal(registre.reserver(intention).verdict, 'reservee');
      banc.thread.turns.push(tour);
      assert.equal(essayer(), 'tour_non_atteste');
      assert.equal(registre.attesterDepart({ ...intention, tour: tour.id }), true);
      const cas = [
        [{}, { generation: randomUUID() }, 'generation_invalide'],
        [{}, { clientId: randomUUID() }, 'intention_inconnue'],
        [{ empreinteMessage: 'sha256:' + empreinteHex(conflit) }, {}, 'message_discordant'],
        [{ itemIdNatif: idOpaque('msg_') }, {}, 'message_discordant'],
        [{ threadId: randomUUID() }, {}, 'tour_non_atteste'],
        [{ tourId: randomUUID() }, {}, 'tour_non_atteste'],
        [{ concluante: false }, {}, 'preuve_non_concluante'],
        [{ finAttestable: false }, {}, 'preuve_non_concluante'],
        [{ empreinteMessage: empreinteHex(reponseNative) }, {}, 'preuve_invalide'],
        [{ empreinteMessage: 'sha256:' + empreinteHex(reponseNative).toUpperCase() }, {}, 'preuve_invalide'],
        [{ motifNatif: { type: 'word', truncated: false, brut: 1 } }, {}, 'preuve_invalide'],
        [{ motifNatif: { type: 'none', truncated: false } }, {}, 'preuve_invalide'],
        [{ issue: 'completed' }, {}, 'preuve_invalide'],
        [{ texte: reponseNative }, {}, 'preuve_invalide'],
        [{ entetes: { 'x-client-request-id': 'fictif' } }, {}, 'preuve_invalide'],
        [{ motifNatif: { type: 'limit', truncated: false } }, {}, 'issue_incoherente'],
        [{ motifNatif: { type: 'eos', truncated: true } }, {}, 'issue_incoherente'],
        [{ issue: 'partielle' }, {}, 'preuve_non_concluante'],
        [{ issue: 'partielle', finAttestable: false }, {}, 'issue_incoherente'],
        [{ ...plafond, finAttestable: true }, {}, 'preuve_non_concluante'],
      ];
      for (const [surcharge, contexte, attendu] of cas) {
        assert.equal(essayer(surcharge, contexte), attendu, JSON.stringify(surcharge) + JSON.stringify(contexte));
      }
      const lectures = [
        ['second message', (lu) => lu.items.splice(1, 0, { type: 'agentMessage', id: idOpaque('msg_'), phase: 'commentary', text: 'Note.' })],
        ['message non dernier', (lu) => lu.items.push({ type: 'commandExecution', id: idOpaque('cmd_') })],
        ['phase de commentaire', (lu) => { lu.items[1].phase = 'commentary'; }],
        ['tour inachevé', (lu) => { lu.status = 'inProgress'; }],
        ['vue résumée', (lu) => { lu.itemsView = 'summary'; }],
        ['texte utilisateur altéré', (lu) => { lu.items[0].content[0].text = conflit; }],
      ];
      for (const [nom, modifier] of lectures) {
        const lu = structuredClone(tour);
        modifier(lu);
        assert.equal(essayer({}, { thread: { id: banc.session, turns: [lu] } }), 'lecture_insuffisante', nom);
      }
      const interrompu = { ...structuredClone(tour), status: 'interrupted' };
      assert.equal(essayer({}, { thread: { id: banc.session, turns: [interrompu] } }), 'issue_incoherente');
      const echoue = { ...structuredClone(tour), status: 'failed' };
      assert.equal(essayer({}, { thread: { id: banc.session, turns: [echoue] } }), 'issue_incoherente');
      assert.equal(banc.recus(), 0);

      banc.finir(registre, intention, tour);
      assert.equal(essayer({}, { thread: { id: banc.session, turns: [echoue] } }), 'lecture_insuffisante');
      assert.equal(essayer(), 'preuve_enregistree');
      assert.deepEqual(banc.verifier(registre, tour), { issue: 'complete' });
      assert.equal(banc.verifier(registre, tour, { ...tour.items[1], text: conflit }), null);
      assert.equal(banc.verifier(registre, tour, { ...tour.items[1], id: idOpaque('msg_') }), null);

      banc.lireDb((db) => db.prepare('UPDATE intentions SET generation = ?').run(randomUUID()));
      assert.equal(banc.verifier(registre, tour), null);
      banc.lireDb((db) => db.prepare('UPDATE intentions SET generation = ?').run(intention.generation));
      assert.deepEqual(banc.verifier(registre, tour), { issue: 'complete' });
      banc.lireDb((db) => db.exec("UPDATE recus_natifs_labo SET issue = 'partielle'"));
      assert.equal(banc.verifier(registre, tour), null);
      banc.lireDb((db) => db.exec("UPDATE recus_natifs_labo SET issue = 'complete', sceau = zeroblob(32)"));
      assert.equal(banc.verifier(registre, tour), null);
    } finally { registre.fermer(); }
  });

  test('une phase final_answer sans reçu natif n’atteste rien, et la preuve historique reste lisible', async (t) => {
    const banc = await creerBancNatif(t);
    const { intention } = banc;
    const tour = tourNatif(intention, { phase: 'final_answer' });
    const registre = banc.ouvrirNatif();
    try {
      banc.demarrer(registre, intention, tour);
      banc.finir(registre, intention, tour);
      assert.equal(banc.verifier(registre, tour), null);
      assert.equal(registre.attesterPreuveNativeLabo({ ...intention, thread: banc.thread,
        preuve: preuveNative(intention, tour) }).verdict, 'preuve_enregistree');
      assert.deepEqual(banc.verifier(registre, tour), { issue: 'complete' });
    } finally { registre.fermer(); }

    // Preuve finale v1 écrite par un registre sans option, relue par un registre strict.
    const historique = await creerBancFinale(t);
    const ancien = historique.ouvrir();
    try {
      assert.equal(ancien.reserver(historique.intention).verdict, 'reservee');
      assert.equal(ancien.reconcilier({ generation: historique.intention.generation, thread: historique.thread,
        finale: historique.finale }).finalePersistee, true);
    } finally { ancien.fermer(); }
    const strict = historique.ouvrir({ preuveNativeStricteLabo: true });
    try {
      assert.equal(strict.verifierFinale(historique.verification), true);
      assert.equal(strict.verifierHistorique(historique.thread), true);
      assert.equal(strict.verifierPreuveNativeLabo({ session: historique.thread.id, tour: historique.tour.id,
        itemId: historique.item.id.replace('-', '_'), texte: historique.item.text }), null);
    } finally { strict.fermer(); }
  });

  test('la répétition est idempotente et toute variante de même tour ou même réponse est conflictuelle', async (t) => {
    const banc = await creerBancNatif(t);
    const { intention } = banc;
    const tour = tourNatif(intention);
    const preuve = preuveNative(intention, tour);
    const registre = banc.ouvrirNatif();
    const essayer = (variante) => registre.attesterPreuveNativeLabo({ ...intention, thread: banc.thread, preuve: variante }).verdict;
    try {
      banc.demarrer(registre, intention, tour);
      banc.finir(registre, intention, tour);
      assert.equal(essayer(preuve), 'preuve_enregistree');
      assert.equal(essayer(structuredClone(preuve)), 'preuve_deja_enregistree');
      assert.equal(essayer({ ...preuve, reponseId: idOpaque('resp_') }), 'preuve_conflictuelle');
      assert.equal(essayer({ ...preuve, motifNatif: { type: 'eos', truncated: false } }), 'preuve_conflictuelle');
      assert.equal(essayer({ ...preuve, ...plafond }), 'preuve_conflictuelle');
      assert.equal(banc.recus(), 1);
      assert.deepEqual(banc.verifier(registre, tour), { issue: 'complete' });
    } finally { registre.fermer(); }
  });

  test('une preuve tardive d’un ancien tour clos se joint après un autre tour sans le modifier', async (t) => {
    const banc = await creerBancNatif(t);
    const premiere = banc.intention;
    const seconde = banc.nouvelleIntention('Seconde question fictive NAT-03.');
    const tour1 = tourNatif(premiere);
    const tour2 = tourNatif(seconde, { texteReponse: 'Réponse coupée au plafond NAT-03.' });
    const registre = banc.ouvrirNatif();
    const joindre = (intention, preuve, contexte = {}) => registre.attesterPreuveNativeLabo({
      ...intention, thread: banc.thread, preuve, ...contexte }).verdict;
    try {
      banc.demarrer(registre, premiere, tour1);
      banc.finir(registre, premiere, tour1);
      banc.demarrer(registre, seconde, tour2);
      banc.finir(registre, seconde, tour2);
      assert.equal(joindre(premiere, preuveNative(premiere, tour1), { generation: randomUUID() }), 'generation_invalide');
      assert.equal(banc.recus(), 0);
      // L’ancien tour reçoit sa preuve alors qu’un tour postérieur est clos : le nouveau reste sans classement.
      assert.equal(joindre(premiere, preuveNative(premiere, tour1)), 'preuve_enregistree');
      assert.deepEqual(banc.verifier(registre, tour1), { issue: 'complete' });
      assert.equal(banc.verifier(registre, tour2), null);
      assert.equal(banc.verifier(registre, tour1, tour2.items[1]), null);
      assert.equal(banc.recus(), 1);
      assert.equal(joindre(seconde, preuveNative(seconde, tour2, plafond)), 'preuve_enregistree');
      assert.deepEqual(banc.verifier(registre, tour1), { issue: 'complete' });
      assert.deepEqual(banc.verifier(registre, tour2), { issue: 'partielle' });
      assert.equal(banc.recus(), 2);
    } finally { registre.fermer(); }
  });

  test('la jonction du reçu ne touche ni l’admission ni le drainage et s’annule entière en panne', async (t) => {
    const banc = await creerBancNatif(t, { admissionPartagee: true });
    const { intention } = banc;
    const tour = tourNatif(intention);
    const verifierPreuveDrainageLabo = (attendu, preuve) => preuve?.travail === attendu.travail;
    const registre = banc.ouvrirNatif({ verifierPreuveDrainageLabo });
    const travaux = () => banc.lireDb((db) => db.prepare('SELECT id FROM travaux_ouverts').all());
    const joindre = () => registre.attesterPreuveNativeLabo({ ...intention, thread: banc.thread,
      preuve: preuveNative(intention, tour) });
    try {
      assert.equal(registre.reserver(intention, { exigerDrainageLabo: true }).verdict, 'reservee');
      assert.equal(registre.attesterDepart({ ...intention, tour: tour.id }), true);
      banc.thread.turns.push(tour);
      banc.finir(registre, intention, tour);
      const ouverts = travaux();
      const admission = banc.lireDb((db) => db.prepare('SELECT * FROM admission').get());
      banc.lireDb((db) => db.exec(`
        CREATE TRIGGER refuser_recu BEFORE INSERT ON recus_natifs_labo BEGIN
          SELECT RAISE(ABORT, 'panne de reçu simulée');
        END;
      `));
      assert.throws(joindre, /panne de reçu simulée/u);
      assert.equal(banc.recus(), 0);
      banc.lireDb((db) => db.exec('DROP TRIGGER refuser_recu'));
      assert.equal(joindre().verdict, 'preuve_enregistree');
      assert.equal(ouverts.length, 1);
      assert.deepEqual(travaux(), ouverts);
      assert.deepEqual(banc.lireDb((db) => db.prepare('SELECT * FROM admission').get()), admission);
      assert.equal(registre.lireDisponibilite().motif, 'travail_ouvert');
      assert.equal(registre.attesterDrainageLabo({ ...intention, tour: tour.id, preuve: { travail: ouverts[0].id } }), true);
      assert.deepEqual(travaux(), []);
      assert.deepEqual(banc.verifier(registre, tour), { issue: 'complete' });
    } finally { registre.fermer(); }
  });

  test('reprise stricte, historique puis stricte : aucune preuve v1, reçu absent puis tardif authentique', async (t) => {
    const banc = await creerBancNatif(t);
    const { intention } = banc;
    const tour = tourNatif(intention);
    const finale = finaleDe(tour);
    const verification = verificationDe(banc.session, tour);
    let registre = banc.ouvrirNatif();
    try {
      assert.equal(registre.reserver(intention).verdict, 'reservee');
      assert.equal(registre.attesterDepart({ ...intention, tour: tour.id }), true);
      banc.thread.turns.push(tour);
    } finally { registre.fermer(); }

    // Arrêt puis reprise par un lanceur historique : la finale concorde, mais la politique fixée gouverne.
    registre = banc.ouvrir();
    try {
      assert.equal(registre.reserver(intention).verdict, 'intention_deja_enregistree');
      assert.deepEqual(registre.reconcilier({ generation: banc.generation, thread: banc.thread, finale }),
        { verdict: 'reconciliee', statut: 'completed' });
      assert.equal(registre.verifierFinale(verification), false);
    } finally { registre.fermer(); }
    assert.equal(finalesV1(banc, intention.clientId), 0);
    assert.deepEqual(politiques(banc), { [intention.clientId]: 'stricte_native/reservation' });
    assert.deepEqual([colonnes(banc)[0].phase, colonnes(banc)[0].statut_terminal], ['terminee', 'completed']);
    assert.ok(!(await readFile(banc.fichier)).includes(Buffer.from(finale.texte)));

    // Reprise stricte : reçu absent, mauvais tour refusé, puis reçu tardif authentique.
    registre = banc.ouvrirNatif();
    const joindre = (preuve) => registre.attesterPreuveNativeLabo({ ...intention, thread: banc.thread, preuve }).verdict;
    try {
      assert.equal(banc.verifier(registre, tour), null);
      assert.equal(joindre(preuveNative(intention, tour, { tourId: randomUUID() })), 'tour_non_atteste');
      assert.equal(banc.recus(), 0);
      assert.equal(joindre(preuveNative(intention, tour)), 'preuve_enregistree');
      assert.deepEqual(banc.verifier(registre, tour), { issue: 'complete' });
      assert.equal(registre.verifierFinale(verification), false);

      // Empreinte v1 injectée : ignorée par le déclencheur, puis refusée par la vérification si elle passe.
      injecterV1(banc, intention, tour);
      assert.equal(finalesV1(banc, intention.clientId), 0);
      banc.lireDb((db) => db.exec('DROP TRIGGER finale_v1_politique_historique'));
      injecterV1(banc, intention, tour);
      assert.equal(finalesV1(banc, intention.clientId), 1);
      assert.equal(registre.verifierFinale(verification), false);
      assert.deepEqual(banc.verifier(registre, tour), { issue: 'complete' });
      assert.equal(colonnes(banc)[0].statut_terminal, 'completed');
    } finally { registre.fermer(); }

    // Même en mode historique, l’empreinte v1 présente ne classe pas l’intention stricte.
    registre = banc.ouvrir();
    try { assert.equal(registre.verifierFinale(verification), false); }
    finally { registre.fermer(); }
  });

  test('une insertion ignorée ne publie pas une preuve historique absente', async (t) => {
    const banc = await creerBancFinale(t);
    const { intention, thread, finale, verification } = banc;
    const registre = banc.ouvrir();
    try {
      assert.equal(registre.reserver(intention).verdict, 'reservee');
      banc.lireDb((db) => db.exec(`
        CREATE TRIGGER ignorer_preuve_v1 BEFORE INSERT ON preuves_finales BEGIN
          SELECT RAISE(IGNORE);
        END;
      `));
      assert.deepEqual(registre.reconcilier({ generation: intention.generation, thread, finale }),
        { verdict: 'reconciliee', statut: 'completed' });
      assert.equal(registre.verifierHistorique(thread), true);
      assert.equal(registre.verifierFinale(verification), false);
    } finally { registre.fermer(); }
  });

  test('un tour partiel strict garde son classement partiel malgré un ancien candidat et une empreinte v1', async (t) => {
    const banc = await creerBancNatif(t);
    const { intention } = banc;
    // Plafond atteint sur un tour natif achevé : l’ancien candidat de finale concorde quand même.
    const tour = tourNatif(intention, { texteReponse: 'Réponse coupée au plafond PAR-01' });
    const verification = verificationDe(banc.session, tour);
    let registre = banc.ouvrirNatif();
    try {
      assert.equal(registre.reserver(intention).verdict, 'reservee');
      banc.thread.turns.push(tour);
    } finally { registre.fermer(); }
    registre = banc.ouvrir();
    try {
      assert.deepEqual(registre.reconcilier({ generation: banc.generation, thread: banc.thread, finale: finaleDe(tour) }),
        { verdict: 'reconciliee', statut: 'completed' });
    } finally { registre.fermer(); }
    banc.lireDb((db) => db.exec('DROP TRIGGER finale_v1_politique_historique'));
    injecterV1(banc, intention, tour);
    registre = banc.ouvrirNatif();
    const joindre = (preuve) => registre.attesterPreuveNativeLabo({ ...intention, thread: banc.thread, preuve }).verdict;
    try {
      assert.equal(registre.verifierFinale(verification), false);
      assert.equal(banc.verifier(registre, tour), null);
      assert.equal(joindre(preuveNative(intention, tour, { ...plafond, tourId: randomUUID() })), 'tour_non_atteste');
      assert.equal(joindre(preuveNative(intention, tour, plafond)), 'preuve_enregistree');
      assert.deepEqual(banc.verifier(registre, tour), { issue: 'partielle' });
      assert.equal(registre.verifierFinale(verification), false);
      assert.deepEqual(politiques(banc), { [intention.clientId]: 'stricte_native/reservation' });
    } finally { registre.fermer(); }
  });

  test('deux politiques mêlées dans une base et un fil restent chacune dans sa voie', async (t) => {
    const banc = await creerBancNatif(t);
    const histo = banc.intention;
    const strict = banc.nouvelleIntention('Question stricte fictive MIX-01.');
    const tourH = tourNatif(histo);
    const tourS = tourNatif(strict, { texteReponse: 'Réponse stricte fictive MIX-01.' });
    const ordinaire = banc.ouvrir();
    const natif = banc.ouvrirNatif();
    try {
      assert.equal(ordinaire.reserver(histo).verdict, 'reservee');
      banc.thread.turns.push(tourH);
      assert.deepEqual(ordinaire.reconcilier({ generation: banc.generation, thread: banc.thread, finale: finaleDe(tourH) }),
        { verdict: 'reconciliee', statut: 'completed', finalePersistee: true });
      assert.equal(natif.reserver(strict).verdict, 'reservee');
      banc.thread.turns.push(tourS);
      assert.deepEqual(natif.reconcilier({ generation: banc.generation, thread: banc.thread, finale: finaleDe(tourS) }),
        { verdict: 'reconciliee', statut: 'completed' });

      for (const registre of [ordinaire, natif]) {
        assert.equal(registre.verifierFinale(verificationDe(banc.session, tourH)), true);
        assert.equal(registre.verifierFinale(verificationDe(banc.session, tourS)), false);
        assert.equal(registre.verifierHistorique(banc.thread), true);
      }
      const joindre = (intention, tour) => natif.attesterPreuveNativeLabo({
        ...intention, thread: banc.thread, preuve: preuveNative(intention, tour) }).verdict;
      assert.equal(joindre(histo, tourH), 'politique_historique');
      assert.equal(joindre(strict, tourS), 'preuve_enregistree');
      assert.equal(banc.verifier(natif, tourH), null);
      assert.deepEqual(banc.verifier(natif, tourS), { issue: 'complete' });
      assert.throws(() => banc.lireDb((db) => db.prepare(`
        INSERT INTO recus_natifs_labo VALUES (?, ?, ?, ?, ?, 'completed', 'complete', 'word', 0, zeroblob(32))
      `).run(histo.clientId, banc.session, tourH.id, idOpaque('resp_'), tourH.items[1].id)), /intention historique/u);
      assert.equal(banc.recus(), 1);
      assert.deepEqual(politiques(banc), {
        [histo.clientId]: 'historique/reservation', [strict.clientId]: 'stricte_native/reservation',
      });
    } finally { natif.fermer(); ordinaire.fermer(); }
  });

  test('répéter un client connu ne promeut ni ne rétrograde sa politique, immuable en base', async (t) => {
    const banc = await creerBancNatif(t);
    const strict = banc.intention;
    const histo = banc.nouvelleIntention('Question historique fictive REP-01.');
    const tourS = tourNatif(strict);
    const natif = banc.ouvrirNatif();
    const ordinaire = banc.ouvrir();
    const attendu = () => ({
      [strict.clientId]: 'stricte_native/reservation', [histo.clientId]: 'historique/reservation',
    });
    try {
      banc.demarrer(natif, strict, tourS);
      for (const registre of [ordinaire, natif]) {
        assert.equal(registre.reserver(strict).verdict, 'intention_deja_enregistree');
        assert.equal(registre.reserver({ ...strict, texte: conflit }).verdict, 'intention_conflictuelle');
      }
      banc.finir(ordinaire, strict, tourS);
      assert.equal(ordinaire.reserver(histo).verdict, 'reservee');
      for (const registre of [natif, ordinaire, natif]) {
        assert.equal(registre.reserver(histo).verdict, 'intention_deja_enregistree');
        assert.equal(registre.reserver(strict).verdict, 'intention_deja_enregistree');
      }
      assert.deepEqual(politiques(banc), attendu());
      assert.throws(() => banc.lireDb((db) => db.exec("UPDATE politiques_recu SET politique = 'stricte_native'")),
        /immuable/u);
      assert.throws(() => banc.lireDb((db) => db.exec('DELETE FROM politiques_recu')), /immuable/u);
      assert.deepEqual(politiques(banc), attendu());
    } finally { ordinaire.fermer(); natif.fermer(); }
  });

  test('une base purement historique migre deux fois sans toucher ses preuves v1 ni l’admission', async (t) => {
    const banc = await creerBancFinale(t, { admissionPartagee: true });
    const { intention, finale, thread, verification } = banc;
    const suivante = { ...intention, clientId: randomUUID(), texte: conflit };
    let registre = banc.ouvrir();
    try {
      assert.equal(registre.reserver(intention).verdict, 'reservee');
      assert.equal(registre.reconcilier({ generation: intention.generation, thread, finale }).finalePersistee, true);
      assert.equal(registre.reserver(suivante).verdict, 'reservee');
    } finally { registre.fermer(); }
    retirerPolitiques(banc);
    const etat = () => banc.lireDb((db) => ({
      admission: { ...db.prepare('SELECT * FROM admission').get() },
      travaux: db.prepare('SELECT id FROM travaux_ouverts').all().map(({ id }) => id),
      intentions: db.prepare('SELECT * FROM intentions ORDER BY client').all().map((ligne) => ({ ...ligne })),
      finales: db.prepare('SELECT count(*) AS total FROM preuves_finales').get().total,
    }));
    const avant = etat();
    assert.equal(avant.travaux.length, 1);

    // Première ouverture historique, puis stricte : la seconde migration ne change rien.
    for (const options of [{}, { preuveNativeStricteLabo: true }]) {
      registre = banc.ouvrir(options);
      try {
        assert.deepEqual(politiques(banc), {
          [intention.clientId]: 'historique/migration', [suivante.clientId]: 'historique/migration',
        });
        assert.equal(registre.verifierFinale(verification), true);
        assert.equal(registre.lireDisponibilite().motif, 'travail_ouvert');
        assert.equal(registre.reserver({ ...intention, clientId: randomUUID() }).verdict, 'intention_en_attente');
        assert.equal(registre.reserver(suivante).verdict, 'intention_deja_enregistree');
        assert.deepEqual(etat(), avant);
        assert.deepEqual(Object.keys(colonnes(banc)[0]), colonnesHistoriques);
      } finally { registre.fermer(); }
    }
  });

  test('une base antérieure ouverte en strict conserve ses reçus et traite prudemment les lignes ambiguës', async (t) => {
    const banc = await creerBancNatif(t);
    const avecRecu = banc.intention;
    const ambigue = banc.nouvelleIntention('Question ambiguë fictive MIG-01.');
    const ouverte = banc.nouvelleIntention('Question ouverte fictive MIG-02.');
    const tour1 = tourNatif(avecRecu);
    const tour2 = tourNatif(ambigue, { texteReponse: 'Réponse ambiguë fictive MIG-01.' });
    const tour3 = tourNatif(ouverte, { texteReponse: 'Réponse tardive fictive MIG-02.' });
    const verifier = (registre, tour) => registre.verifierFinale(verificationDe(banc.session, tour));
    let registre = banc.ouvrirNatif();
    try {
      banc.demarrer(registre, avecRecu, tour1);
      banc.finir(registre, avecRecu, tour1);
      assert.equal(registre.attesterPreuveNativeLabo({ ...avecRecu, thread: banc.thread,
        preuve: preuveNative(avecRecu, tour1) }).verdict, 'preuve_enregistree');
      banc.demarrer(registre, ambigue, tour2);
      banc.finir(registre, ambigue, tour2);
      banc.demarrer(registre, ouverte, tour3);
    } finally { registre.fermer(); }
    // Schéma antérieur, et preuves v1 écrites par le défaut corrigé (reçu présent) ou sans provenance (sans reçu).
    retirerPolitiques(banc);
    injecterV1(banc, avecRecu, tour1);
    injecterV1(banc, ambigue, tour2);
    const migrees = {
      [avecRecu.clientId]: 'stricte_native/migration', [ambigue.clientId]: 'indeterminee/migration',
      [ouverte.clientId]: 'indeterminee/migration',
    };

    for (let passage = 0; passage < 2; passage += 1) {
      registre = banc.ouvrir();
      try {
        assert.deepEqual(politiques(banc), migrees);
        assert.equal(verifier(registre, tour1), false);
        assert.equal(verifier(registre, tour2), true);
        assert.equal(registre.lireDisponibilite().intention.clientId, ouverte.clientId);
      } finally { registre.fermer(); }
    }

    registre = banc.ouvrirNatif();
    const joindre = (intention, tour) => registre.attesterPreuveNativeLabo({
      ...intention, thread: banc.thread, preuve: preuveNative(intention, tour) }).verdict;
    try {
      assert.deepEqual(banc.verifier(registre, tour1), { issue: 'complete' });
      assert.equal(verifier(registre, tour1), false);
      assert.equal(verifier(registre, tour2), true);
      // Ligne ouverte ambiguë : close avec son statut natif, sans nouvelle preuve v1 ; reçu tardif joignable.
      assert.deepEqual(registre.reconcilier({ generation: banc.generation, thread: banc.thread, finale: finaleDe(tour3) }),
        { verdict: 'reconciliee', statut: 'completed' });
      assert.equal(finalesV1(banc, ouverte.clientId), 0);
      assert.equal(verifier(registre, tour3), false);
      assert.equal(joindre(ouverte, tour3), 'preuve_enregistree');
      assert.deepEqual(banc.verifier(registre, tour3), { issue: 'complete' });
      // Un reçu tardif authentique sur la ligne ambiguë prime sur sa preuve v1, sans changer la politique stockée.
      assert.equal(joindre(ambigue, tour2), 'preuve_enregistree');
      assert.deepEqual(banc.verifier(registre, tour2), { issue: 'complete' });
      assert.equal(verifier(registre, tour2), false);
      assert.deepEqual(politiques(banc), migrees);
      assert.equal(registre.lireDisponibilite().intention, undefined);
    } finally { registre.fermer(); }
  });

  test('une finale explicite après commentaire et appel MCP reçoit seule le reçu, y compris après reprise', async (t) => {
    const banc = await creerBancNatif(t);
    const { intention } = banc;
    const tour = tourAvecOutil(intention);
    const [, commentaire, appel, finale] = tour.items;
    const preuve = preuveNative(intention, tour);
    const recuCommentaire = preuveNative(intention, tour, { itemIdNatif: commentaire.id,
      empreinteMessage: 'sha256:' + empreinteHex(commentaire.text) });
    let registre = banc.ouvrirNatif();
    const joindre = (variante) => registre.attesterPreuveNativeLabo({ ...intention, thread: banc.thread, preuve: variante });
    try {
      banc.demarrer(registre, intention, tour);
      banc.finir(registre, intention, tour);
      // Aucune attestation déduite de la phase final_answer ; le reçu du commentaire ne désigne pas la finale.
      assert.equal(banc.verifier(registre, tour), null);
      assert.equal(joindre(recuCommentaire).verdict, 'message_discordant');
      assert.equal(banc.recus(), 0);
      assert.equal(banc.verifier(registre, tour, commentaire), null);
      assert.deepEqual(joindre(preuve),
        { verdict: 'preuve_enregistree', tour: tour.id, itemId: finale.id, issue: 'complete' });
      assert.deepEqual(banc.verifier(registre, tour), { issue: 'complete' });
      assert.equal(banc.verifier(registre, tour, commentaire), null);
      assert.equal(banc.verifier(registre, tour, { id: appel.id, text: finale.text }), null);
      assert.equal(joindre(recuCommentaire).verdict, 'message_discordant');
      assert.equal(banc.recus(), 1);
    } finally { registre.fermer(); }

    // Reprise : le reçu scellé reste lisible, la répétition reste idempotente, l’historique reste vérifiable.
    registre = banc.ouvrirNatif();
    try {
      assert.deepEqual(banc.verifier(registre, tour), { issue: 'complete' });
      assert.equal(banc.verifier(registre, tour, commentaire), null);
      assert.equal(joindre(preuve).verdict, 'preuve_deja_enregistree');
      assert.equal(joindre(recuCommentaire).verdict, 'message_discordant');
      assert.equal(registre.verifierHistorique(banc.thread), true);
      assert.equal(registre.verifierFinale(verificationDe(banc.session, tour)), false);
    } finally { registre.fermer(); }
    const ordinaire = banc.ouvrir();
    try {
      assert.equal(ordinaire.verifierFinale(verificationDe(banc.session, tour)), false);
      assert.equal(ordinaire.verifierHistorique(banc.thread), true);
    } finally { ordinaire.fermer(); }
    assert.ok(!(await readFile(banc.fichier)).includes(Buffer.from(commentaireNatif)));
  });

  test('une finale explicite après commentaire et appel MCP garde l’issue partielle sur un tour échoué', async (t) => {
    const banc = await creerBancNatif(t);
    const { intention } = banc;
    const tour = tourAvecOutil(intention, { texteReponse: 'Réponse coupée au plafond MCP-02', status: 'failed',
      error: { message: 'Plafond fictif.' } });
    const registre = banc.ouvrirNatif();
    const joindre = (preuve) => registre.attesterPreuveNativeLabo({ ...intention, thread: banc.thread, preuve }).verdict;
    try {
      banc.demarrer(registre, intention, tour);
      banc.finir(registre, intention, tour);
      assert.equal(joindre(preuveNative(intention, tour)), 'issue_incoherente');
      assert.equal(banc.recus(), 0);
      assert.equal(joindre(preuveNative(intention, tour, plafond)), 'preuve_enregistree');
      assert.deepEqual(banc.verifier(registre, tour), { issue: 'partielle' });
      assert.equal(banc.verifier(registre, tour, tour.items[1]), null);
    } finally { registre.fermer(); }
  });

  test('plusieurs messages sans phases explicites, deux finales, texte égal ou item après la finale restent sans reçu', async (t) => {
    const banc = await creerBancNatif(t);
    const { intention } = banc;
    const tour = tourAvecOutil(intention);
    const preuve = preuveNative(intention, tour);
    const registre = banc.ouvrirNatif();
    const essayer = (lu) => registre.attesterPreuveNativeLabo({ ...intention,
      thread: { id: banc.session, turns: [lu] }, preuve }).verdict;
    try {
      banc.demarrer(registre, intention, tour);
      // La finale sans phase désignée par le reçu concluant après l’appel MCP est le cas natif réel,
      // couvert positivement plus bas ; ici seules ses variantes ambiguës restent refusées.
      const cas = [
        ['finale sans phase sans appel MCP avant elle', (lu) => { delete lu.items[3].phase; lu.items.splice(2, 1); }],
        ['finale sans phase et commentaire sans phase', (lu) => { lu.items[3].phase = null; lu.items[1].phase = null; }],
        ['finale de phase inconnue', (lu) => { lu.items[3].phase = 'answer'; }],
        ['commentaire sans phase', (lu) => { delete lu.items[1].phase; }],
        ['commentaire de phase nulle', (lu) => { lu.items[1].phase = null; }],
        ['commentaire de phase inconnue', (lu) => { lu.items[1].phase = 'analysis'; }],
        ['deux finales', (lu) => { lu.items[1].phase = 'final_answer'; }],
        ['commentaire au texte égal', (lu) => { lu.items[1].text = lu.items[3].text; }],
        ['commentaire au texte égal aux blancs près', (lu) => { lu.items[1].text = lu.items[3].text + '\n'; }],
        ['commentaire sans texte', (lu) => { delete lu.items[1].text; }],
        ['commentaire au même identifiant', (lu) => { lu.items[1].id = lu.items[3].id; }],
        ['appel au même identifiant', (lu) => { lu.items[2].id = lu.items[3].id; }],
        ['appel MCP après la finale', (lu) => { lu.items.push(...lu.items.splice(2, 1)); }],
        ['commentaire après la finale', (lu) => { lu.items.push(...lu.items.splice(1, 1)); }],
        ['raisonnement après la finale', (lu) => { lu.items.push({ type: 'reasoning', id: idOpaque('rs_') }); }],
        ['finale blanche', (lu) => { lu.items[3].text = ' \n '; }],
      ];
      for (const [nom, modifier] of cas) {
        const lu = structuredClone(tour);
        modifier(lu);
        assert.equal(essayer(lu), 'lecture_insuffisante', nom);
      }
      assert.equal(banc.recus(), 0);
      banc.finir(registre, intention, tour);
      assert.equal(banc.verifier(registre, tour), null);
      assert.equal(essayer(structuredClone(tour)), 'preuve_enregistree');
      assert.deepEqual(banc.verifier(registre, tour), { issue: 'complete' });
    } finally { registre.fermer(); }
  });

  test('le message unique sans propriété de phase reste éligible comme avant', async (t) => {
    const banc = await creerBancNatif(t);
    const { intention } = banc;
    const tour = tourNatif(intention);
    delete tour.items[1].phase;
    const registre = banc.ouvrirNatif();
    try {
      banc.demarrer(registre, intention, tour);
      banc.finir(registre, intention, tour);
      assert.equal(banc.verifier(registre, tour), null);
      assert.equal(registre.attesterPreuveNativeLabo({ ...intention, thread: banc.thread,
        preuve: preuveNative(intention, tour) }).verdict, 'preuve_enregistree');
      assert.deepEqual(banc.verifier(registre, tour), { issue: 'complete' });
    } finally { registre.fermer(); }
  });

  // Forme relue sur l’app-server 0.174 (banc --mcp-echo, evidence/mesure-echec-recu-mcp.json) :
  // commentaire explicite, appel MCP, puis finale sans phase (champ nul, ou absent par prudence).
  function tourMcpSansPhase(intention, { absente = false, ...options } = {}) {
    const tour = tourAvecOutil(intention, options);
    if (absente) delete tour.items[3].phase;
    else tour.items[3].phase = null;
    return tour;
  }

  test('cas natif 0.174 : la finale sans phase désignée par le reçu concluant est seule classée, journal strict compris après redémarrage', async (t) => {
    for (const absente of [false, true]) {
      await t.test(absente ? 'champ phase absent' : 'champ phase nul', async (t) => {
        const banc = await creerBancNatif(t);
        const { intention } = banc;
        const tour = tourMcpSansPhase(intention, { absente });
        const [, commentaire, appel, finale] = tour.items;
        const preuve = preuveNative(intention, tour);
        let registre = banc.ouvrirNatif();
        const joindre = (variante) => registre.attesterPreuveNativeLabo({ ...intention, thread: banc.thread, preuve: variante });
        try {
          banc.demarrer(registre, intention, tour);
          banc.finir(registre, intention, tour);
          // Ni la position ni l’absence de phase n’attestent : sans reçu, rien n’est classé.
          assert.equal(banc.verifier(registre, tour), null);
          assert.deepEqual(joindre(preuve),
            { verdict: 'preuve_enregistree', tour: tour.id, itemId: finale.id, issue: 'complete' });
          assert.deepEqual(banc.verifier(registre, tour), { issue: 'complete' });
          assert.equal(banc.verifier(registre, tour, commentaire), null);
          assert.equal(banc.verifier(registre, tour, { id: appel.id, text: finale.text }), null);
          assert.equal(banc.verifier(registre, tour, { ...finale, text: finale.text + ' ' }), null);
          assert.equal(banc.recus(), 1);
        } finally { registre.fermer(); }

        // Redémarrage : registre rouvert, journal strict vierge restauré depuis la relecture native.
        registre = banc.ouvrirNatif();
        try {
          assert.deepEqual(banc.verifier(registre, tour), { issue: 'complete' });
          assert.equal(joindre(preuve).verdict, 'preuve_deja_enregistree');
          assert.equal(registre.verifierHistorique(banc.thread), true);
          assert.equal(registre.verifierFinale(verificationDe(banc.session, tour)), false);
          const epoqueReprise = 'app-reprise';
          const journal = creerJournalConversation(banc.session, epoqueReprise, 512, { preuveNativeStricte: true,
            verifierPreuveNative: (demande) => registre.verifierPreuveNativeLabo(demande) });
          journal.restaurer({ id: banc.session, tours: structuredClone(banc.thread.turns) });
          const lignes = () => journal.lire({ session: banc.session }).elements;
          assert.deepEqual(lignes().map(({ type }) => type), ['userMessage', 'agentMessage', 'mcpToolCall', 'agentMessage']);
          const etat = ({ texte, phase, classementNatif, finaleAttestee, preuveFinale }) =>
            [texte, phase, classementNatif, finaleAttestee, preuveFinale];
          assert.deepEqual(etat(lignes()[1]), [commentaire.text, 'commentary', undefined, false, undefined]);
          assert.deepEqual(etat(lignes()[3]), [finale.text, null, 'complete', true, 'reponse_native_v2']);
          const classer = (itemId, issue = 'complete') => journal.classerReponseNative({
            session: banc.session, epoque: epoqueReprise, tour: tour.id, itemId, issue }).verdict;
          assert.equal(classer(commentaire.id), 'message_indisponible');
          assert.equal(classer(commentaire.id, 'partielle'), 'message_indisponible');
          assert.equal(classer(appel.id), 'message_indisponible');
          assert.equal(classer(finale.id, 'partielle'), 'preuve_absente');
          assert.equal(classer(finale.id), 'deja_classee');
          assert.deepEqual(etat(lignes()[1]), [commentaire.text, 'commentary', undefined, false, undefined]);
        } finally { registre.fermer(); }

        // Autre clé : le sceau ne vérifie plus, le journal restauré ne classe rien.
        const autreCle = ouvrirRegistreIntentions(banc.fichier, randomBytes(32), { preuveNativeStricteLabo: true });
        try {
          const journal = creerJournalConversation(banc.session, 'app-autre', 512, { preuveNativeStricte: true,
            verifierPreuveNative: (demande) => autreCle.verifierPreuveNativeLabo(demande) });
          journal.restaurer({ id: banc.session, tours: structuredClone(banc.thread.turns) });
          for (const ligne of journal.lire({ session: banc.session }).elements) {
            assert.deepEqual([ligne.classementNatif, ligne.finaleAttestee], [undefined, false]);
          }
        } finally { autreCle.fermer(); }
        assert.ok(!(await readFile(banc.fichier)).includes(Buffer.from(finale.text)));
      });
    }
  });

  test('cas natif 0.174 : reçus ou relectures ambigus autour de la finale sans phase ne laissent aucun reçu', async (t) => {
    const banc = await creerBancNatif(t);
    const { intention } = banc;
    const tour = tourMcpSansPhase(intention);
    const [, commentaire, appel, finale] = tour.items;
    const preuve = preuveNative(intention, tour);
    const empreinte = (texteMessage) => 'sha256:' + empreinteHex(texteMessage);
    const registre = banc.ouvrirNatif();
    const essayer = (variante, lu = tour) => registre.attesterPreuveNativeLabo({ ...intention,
      thread: { id: banc.session, turns: [lu] }, preuve: variante }).verdict;
    try {
      banc.demarrer(registre, intention, tour);
      banc.finir(registre, intention, tour);
      const recus = [
        ['reçu non concluant', { concluante: false }, 'preuve_non_concluante'],
        ['reçu non concluant sans fin attestable', { concluante: false, finAttestable: false }, 'preuve_non_concluante'],
        ['reçu de l’appel tel que relevé, sans réponse', { concluante: false, finAttestable: false, reponseId: null },
          'preuve_invalide'],
        ['reçu du commentaire', { itemIdNatif: commentaire.id, empreinteMessage: empreinte(commentaire.text) },
          'lecture_insuffisante'],
        ['item détourné vers le commentaire', { itemIdNatif: commentaire.id }, 'lecture_insuffisante'],
        ['item détourné vers l’appel MCP', { itemIdNatif: appel.id }, 'lecture_insuffisante'],
        ['item inconnu', { itemIdNatif: idOpaque('msg_') }, 'lecture_insuffisante'],
        ['empreinte détournée vers le commentaire', { empreinteMessage: empreinte(commentaire.text) }, 'message_discordant'],
        ['empreinte d’un texte égal aux blancs près', { empreinteMessage: empreinte(finale.text + '\n') }, 'message_discordant'],
        ['budget plafonné présenté complet', { motifNatif: { type: 'limit', truncated: false } }, 'issue_incoherente'],
        ['réponse tronquée présentée complète', { motifNatif: { type: 'word', truncated: true } }, 'issue_incoherente'],
        ['budget plafonné complet sans fin attestable', { motifNatif: { type: 'limit', truncated: false }, finAttestable: false },
          'preuve_non_concluante'],
      ];
      for (const [nom, surcharge, attendu] of recus) {
        assert.equal(essayer({ ...preuve, ...surcharge }), attendu, nom);
      }
      const autreMessage = (phase, text) => ({ type: 'agentMessage', id: idOpaque('msg_'), phase, text });
      const lectures = [
        ['commentaire sans phase', (lu) => { delete lu.items[1].phase; }],
        ['commentaire de phase nulle', (lu) => { lu.items[1].phase = null; }],
        ['commentaire de phase inconnue', (lu) => { lu.items[1].phase = 'analysis'; }],
        ['deux finales : commentaire final_answer', (lu) => { lu.items[1].phase = 'final_answer'; }],
        ['deux finales : finale explicite plus tôt', (lu) => { lu.items.splice(1, 0, autreMessage('final_answer', 'Autre finale.')); }],
        ['deux finales sans phase', (lu) => { lu.items.splice(2, 0, autreMessage(null, 'Autre réponse.')); }],
        ['commentaire au texte égal', (lu) => { lu.items[1].text = finale.text; }],
        ['finale sans appel MCP juste avant', (lu) => { lu.items.splice(2, 1); }],
        ['appel MCP après la finale', (lu) => { lu.items.push(...lu.items.splice(2, 1)); }],
        ['raisonnement après la finale', (lu) => { lu.items.push({ type: 'reasoning', id: idOpaque('rs_') }); }],
        ['rappel MCP rejoué sous le même identifiant', (lu) => { lu.items.splice(3, 0, structuredClone(lu.items[2])); }],
        ['rappel MCP rejoué après la finale', (lu) => { lu.items.push({ ...structuredClone(lu.items[2]), id: idOpaque('call_') }); }],
        ['finale blanche', (lu) => { lu.items[3].text = ' \n '; }],
      ];
      for (const [nom, modifier] of lectures) {
        const lu = structuredClone(tour);
        modifier(lu);
        // Reçu strict inchangé : il désigne exactement la finale et son empreinte.
        assert.equal(essayer(preuve, lu), 'lecture_insuffisante', nom);
      }
      assert.equal(banc.recus(), 0);
      assert.equal(banc.verifier(registre, tour), null);

      // Le reçu concluant exact est joint une seule fois ; ses rejeux et variantes ne changent rien.
      assert.equal(essayer(preuve), 'preuve_enregistree');
      assert.equal(essayer(structuredClone(preuve)), 'preuve_deja_enregistree');
      assert.equal(essayer({ ...preuve, reponseId: idOpaque('resp_') }), 'preuve_conflictuelle');
      assert.equal(essayer({ ...preuve, concluante: false, finAttestable: false, reponseId: null }), 'preuve_invalide');
      assert.equal(essayer({ ...preuve, itemIdNatif: appel.id }), 'lecture_insuffisante');
      assert.equal(essayer({ ...preuve, motifNatif: { type: 'limit', truncated: false } }), 'issue_incoherente');
      assert.equal(banc.recus(), 1);
      assert.deepEqual(banc.verifier(registre, tour), { issue: 'complete' });
      assert.equal(banc.verifier(registre, tour, commentaire), null);
    } finally { registre.fermer(); }
  });
}
