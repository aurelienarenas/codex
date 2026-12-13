import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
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

if (process.argv[2] === '--enfant') {
  await traiterEnfant();
} else {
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
}
