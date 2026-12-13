import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { demarrerPontLoopback } from '../server/pont-loopback.mjs';

const cli = fileURLToPath(new URL('./oxx.mjs', import.meta.url));
const executer = promisify(execFile);
const jeton = 'jeton-synthetique-test-oxx';
const projet = 'atelier & café';
const session = 'inventaire/1';
const epoque = 'version 1';
const tour = 'tour-1';
const clientId = '12345678-1234-1234-1234-123456789abc';
const scope = ['--projet', projet, '--session', session];
const contexte = [...scope, '--epoque', epoque];
const demarrage = ['demarrer', ...contexte, '--texte', '  Texte du tour  ', '--client-id', clientId];

async function lancer(url, args, variables = {}) {
  const env = { ...process.env };
  for (const nom of ['OXX_URL', 'OXX_TOKEN', 'NODE_DEBUG']) delete env[nom];
  try {
    const sortie = await executer(process.execPath, [cli, ...args], {
      env: { ...env, OXX_URL: url, ...variables }, timeout: 5000,
    });
    return { ...sortie, code: 0 };
  } catch (erreur) {
    if (typeof erreur.code !== 'number') throw erreur;
    return erreur;
  }
}

function verifier(sortie, code) {
  assert.equal(sortie.code, code, sortie.stderr);
  assert.ok(!sortie.stdout.includes(jeton));
  assert.ok(!sortie.stderr.includes(jeton));
  return sortie.stdout ? JSON.parse(sortie.stdout) : undefined;
}

test('interopère avec le pont pour sessions, reprise du journal et formulaires d’action', async (t) => {
  const sessions = [{ projet, session, titre: 'Inventaire' }];
  const appels = [];
  const pont = await demarrerPontLoopback({
    ressourcesDemo: new Map([['/configuration', {
      type: 'application/json', corps: JSON.stringify({ sessions, sessionJeton: jeton, tours: true }),
    }]]),
    envoyer(context, trame) { appels.push(['confirmer', context, trame]); },
    tours: {
      demarrer({ autorise, ...context }, corps) {
        assert.equal(autorise(), true);
        appels.push(['demarrer', context, corps]);
        return { statut: 200, corps: { verdict: 'demarre', tour } };
      },
      interrompre({ autorise, ...context }, actif) {
        assert.equal(autorise(), true);
        appels.push(['interrompre', context, actif]);
        return { statut: 200, corps: { verdict: 'interruption_demandee' } };
      },
    },
  });
  t.after(() => pont.fermer());
  pont.autoriser({ jeton, projet });
  const journal = pont.ouvrirSession({ ...sessions[0], epoque });
  pont.ouvrirSession({ projet: 'autre projet', session: 'autre session', epoque });
  for (const id of [0, '0']) {
    journal.recevoir({
      method: 'item/tool/requestUserInput', id,
      params: { threadId: session, turnId: tour, questions: [
        { id: 'decision', question: 'Valider ?', options: [{ label: 'Oui' }, { label: 'Non' }] },
      ] },
    }, epoque);
  }

  const demo = (...args) => lancer(pont.url, [...args, '--demo'], { OXX_TOKEN: 'autre-jeton' });
  const auth = (...args) => lancer(pont.url, args, { OXX_TOKEN: jeton });
  assert.deepEqual(verifier(await demo('sessions'), 0), { sessions });
  const accessibles = verifier(await auth('sessions'), 0);
  assert.deepEqual(accessibles.sessions.map(({ projet, session }) => ({ projet, session })), [{ projet, session }]);
  const initial = verifier(await demo('journal', ...scope), 0);
  assert.equal(initial.verdict, 'instantane');
  assert.equal(initial.epoque, epoque);
  assert.deepEqual(initial.elements.map(({ id }) => id), [0, '0']);
  const reprise = verifier(await auth('journal', ...contexte, '--apres', String(initial.curseur)), 0);
  assert.equal(reprise.verdict, 'reprise');
  assert.deepEqual(reprise.elements, []);
  assert.equal(verifier(await auth(...demarrage), 0).tour, tour);
  assert.equal(verifier(await auth('interrompre', ...contexte, '--tour', tour), 0).verdict, 'interruption_demandee');
  const confirmer = ['confirmer', ...contexte, '--tour', tour, '--choix-json', '{"decision":"Non"}'];
  assert.equal(verifier(await auth(...confirmer, '--id-json', '0'), 0).verdict, 'envoyee');
  assert.equal(verifier(await auth(...confirmer, '--id-json', '"0"'), 0).verdict, 'envoyee');
  assert.match((await auth(...confirmer, '--id-json', '0')).stderr, /demande_indisponible/u);
  assert.deepEqual(appels, [
    ['demarrer', { projet, session, epoque }, { texte: 'Texte du tour', clientId }],
    ['interrompre', { projet, session, epoque }, tour],
    ['confirmer', { projet, session, epoque, tour }, { id: 0, result: { answers: { decision: { answers: ['Non'] } } } }],
    ['confirmer', { projet, session, epoque, tour }, { id: '0', result: { answers: { decision: { answers: ['Non'] } } } }],
  ]);
});

async function ecouter(t, traiter) {
  const serveur = createServer(traiter);
  serveur.listen(0, '127.0.0.1');
  await once(serveur, 'listening');
  t.after(() => new Promise((resolve) => {
    serveur.close(resolve);
    serveur.closeAllConnections();
  }));
  return `http://127.0.0.1:${serveur.address().port}`;
}

test('les validations locales et l’absence de jeton bloquent tout accès', async (t) => {
  let acces = 0;
  const url = await ecouter(t, (_, res) => {
    acces++;
    res.writeHead(500).end();
  });
  verifier(await lancer(url, ['sessions']), 2);
  const auth = (args, cible = url) => lancer(cible, args, { OXX_TOKEN: jeton });
  verifier(await auth(['journal', ...scope, '--apres', '1']), 2);
  verifier(await auth(['journal', ...contexte, '--apres', '9007199254740992']), 2);
  verifier(await auth(['journal', ...scope, '--projet', 'bis']), 2);
  verifier(await auth(['sessions', '--epoque', epoque]), 2);
  verifier(await auth(['demarrer', ...contexte, '--texte', 'x'.repeat(2001)]), 2);
  verifier(await auth(['confirmer', ...contexte, '--tour', tour, '--id-json', 'true', '--choix-json', '{}']), 2);
  verifier(await auth(['sessions'], url.replace('127.0.0.1', 'localhost')), 2);
  verifier(await auth(['sessions', '--demo'], url.replace('127.0.0.1', '127.1')), 2);
  verifier(await auth(['sessions'], url + '/?jeton=' + jeton), 2);
  assert.equal(acces, 0);
});

test('un POST expiré ou redirigé reste unique, avec le jeton réservé à l’en-tête', async (t) => {
  const appels = [];
  const url = await ecouter(t, async (req, res) => {
    appels.push({ method: req.method, url: req.url, autorisation: req.headers.authorization });
    for await (const _morceau of req) {
      // Consommer le formulaire pour simuler sa réception avant expiration.
    }
    if (appels.length === 1) {
      await setTimeout(700);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"verdict":"demarre"}');
      return;
    }
    res.writeHead(307, { 'Content-Type': 'application/json', Location: '/destination-du-renvoi' }).end('{}');
  });
  const sortie = await lancer(url, [...demarrage, '--delai-ms', '400'], { OXX_TOKEN: jeton });
  verifier(sortie, 3);
  assert.ok(sortie.stderr.includes(clientId));
  verifier(await lancer(url, demarrage, { OXX_TOKEN: jeton }), 3);
  assert.equal(appels.length, 2);
  for (const appel of appels) {
    assert.equal(appel.method, 'POST');
    assert.equal(appel.autorisation, 'Bearer ' + jeton);
    const cible = new URL(appel.url, url);
    assert.equal(cible.pathname, '/tour/demarrer');
    assert.deepEqual([...cible.searchParams], [['projet', projet], ['session', session]]);
  }
});
