import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { creerAuthentification } from '../server/authentification.mjs';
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

async function lancer(url, args, variables = {}, entree) {
  const env = { ...process.env };
  for (const nom of ['OXX_URL', 'OXX_TOKEN', 'OXX_IDENTIFIANT', 'OXX_SECRET', 'OXX_RENOUVELLEMENT', 'NODE_DEBUG']) {
    delete env[nom];
  }
  try {
    const execution = executer(process.execPath, [cli, ...args], {
      env: { ...env, OXX_URL: url, ...variables }, timeout: 5000,
    });
    if (entree !== undefined) execution.child.stdin.end(entree);
    const sortie = await execution;
    return { ...sortie, code: 0 };
  } catch (erreur) {
    if (typeof erreur.code !== 'number') throw erreur;
    return erreur;
  }
}

function lancerSession(url, lignes, variables, options = ['--loopback']) {
  const entree = lignes.map((args) => JSON.stringify(args)).join('\n') + '\n';
  return lancer(url, ['session', ...options], variables, entree);
}

function verifierSession(sortie, code, secrets) {
  assert.equal(sortie.code, code, sortie.stderr);
  assert.equal(sortie.stderr, '');
  for (const secret of secrets) {
    assert.ok(!sortie.stdout.includes(secret));
    assert.ok(!sortie.stdout.includes(JSON.stringify(secret).slice(1, -1)));
  }
  return sortie.stdout.trim().split('\n').map((ligne) => JSON.parse(ligne));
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

test('la session garde le fil et le type de l’ID après un renouvellement explicite', async (t) => {
  const identifiant = 'compte de test';
  const secret = 'secret avec "guillemets" et \\';
  const renouvellement = 'cookie-initial';
  const jetonSuivant = 'jeton-renouvele';
  const appels = [];
  const url = await ecouter(t, async (req, res) => {
    const morceaux = [];
    for await (const morceau of req) morceaux.push(morceau);
    const corps = morceaux.length ? JSON.parse(Buffer.concat(morceaux)) : undefined;
    const { pathname, searchParams } = new URL(req.url, url);
    const { authorization, cookie, origin } = req.headers;
    appels.push({ pathname, params: [...searchParams], corps, authorization, cookie, origin });
    let resultat;
    const headers = { 'Content-Type': 'application/json' };
    if (pathname === '/auth/connexion') {
      resultat = { jeton, identifiant };
      headers['Set-Cookie'] = 'oxx_renouvellement=' + renouvellement + '; Path=/auth; HttpOnly; SameSite=Strict';
    } else if (pathname === '/auth/renouveler') {
      resultat = { jeton: jetonSuivant, identifiant };
    } else if (pathname === '/auth/deconnexion') {
      resultat = { verdict: 'deconnecte' };
    } else if (pathname === '/journal') {
      resultat = { verdict: 'instantane', titre: 'Inventaire', secret, jeton };
    } else {
      resultat = { verdict: 'envoyee', titre: renouvellement, jeton: jetonSuivant };
    }
    res.writeHead(200, headers).end(JSON.stringify(resultat));
  });
  const variables = { OXX_IDENTIFIANT: identifiant, OXX_SECRET: secret };
  const confirmer = ['confirmer', ...contexte, '--tour', tour, '--choix-json', '{"decision":"Non"}'];
  assert.equal((await lancerSession(url, [['connexion']], variables, [])).code, 2);
  assert.equal(appels.length, 0);
  const sortie = await lancerSession(url, [
    ['connexion'], ['journal', ...scope], ['renouveler'],
    [...confirmer, '--id-json', '0'], [...confirmer, '--id-json', '"0"'], ['connexion'], ['deconnexion'],
    ['journal', ...scope],
  ], variables);
  const lignes = verifierSession(sortie, 1, [identifiant, secret, renouvellement, jeton, jetonSuivant]);
  assert.deepEqual(lignes.slice(0, -1).map(({ verdict }) => verdict),
    ['connexion', 'instantane', 'renouveler', 'envoyee', 'envoyee', 'connexion', 'deconnexion']);
  assert.equal(lignes.at(-1).code, 1);
  const params = [['projet', projet], ['session', session]];
  assert.deepEqual(appels, [
    { pathname: '/auth/connexion', params: [], corps: { identifiant, secret }, authorization: undefined,
      cookie: undefined, origin: url },
    { pathname: '/journal', params, corps: undefined, authorization: 'Bearer ' + jeton,
      cookie: undefined, origin: undefined },
    { pathname: '/auth/renouveler', params: [], corps: {}, authorization: undefined,
      cookie: 'oxx_renouvellement=' + renouvellement, origin: url },
    ...[0, '0'].map((id) => ({
      pathname: '/confirmation', params, corps: { epoque, tour, id, choix: { decision: 'Non' } },
      authorization: 'Bearer ' + jetonSuivant, cookie: undefined, origin: undefined,
    })),
    { pathname: '/auth/connexion', params: [], corps: { identifiant, secret }, authorization: undefined,
      cookie: 'oxx_renouvellement=' + renouvellement, origin: url },
    { pathname: '/auth/deconnexion', params: [], corps: {}, authorization: undefined,
      cookie: 'oxx_renouvellement=' + renouvellement, origin: url },
  ]);
});

test('le vrai pont renouvelle un accès expiré sans déplacer le fil ou changer l’ID JSON', async (t) => {
  const identifiant = 'a';
  const secret = 'secret-synthetique-coherent';
  let instant = 0;
  const maintenant = () => instant;
  const auth = await creerAuthentification({
    comptes: [{ identifiant, secret, projets: [projet] }],
    maintenant, dureeAccesMs: 20, dureeConnexionMs: 60,
  });
  const jetons = [];
  const appels = [];
  const pont = await demarrerPontLoopback({
    maintenant,
    envoyer(context, trame) { appels.push({ context, trame }); },
    authentification: {
      ...auth,
      async traiter(route, ...args) {
        if (route === '/auth/renouveler') instant = 25;
        const resultat = await auth.traiter(route, ...args);
        if (resultat.corps.jeton) jetons.push(resultat.corps.jeton);
        return resultat;
      },
    },
  });
  t.after(() => pont.fermer());
  const journal = pont.ouvrirSession({ projet, session, epoque, titre: 'Inventaire' });
  pont.ouvrirSession({ projet: 'autre projet', session: 'autre session', epoque });
  journal.recevoir({
    id: '0',
    method: 'item/tool/requestUserInput',
    params: { threadId: session, turnId: tour, questions: [
      { id: 'decision', question: 'Valider ?', options: [{ label: 'Oui' }, { label: 'Non' }] },
    ] },
  }, epoque);
  const sortie = await lancerSession(pont.url, [
    ['connexion'], ['sessions'], ['journal', ...scope], ['renouveler'], ['journal', ...scope],
    ['confirmer', ...contexte, '--tour', tour, '--id-json', '"0"', '--choix-json', '{"decision":"Non"}'],
    ['deconnexion'],
  ], { OXX_IDENTIFIANT: identifiant, OXX_SECRET: secret });
  assert.equal(jetons.length, 2);
  assert.notEqual(jetons[0], jetons[1]);
  const [, catalogue, avant, , apres, confirmation] = verifierSession(sortie, 0, [secret, ...jetons]);
  assert.deepEqual(catalogue, { sessions: [{ projet, session, titre: 'Inventaire' }] });
  assert.equal(avant.epoque, epoque);
  assert.deepEqual(apres, avant);
  assert.equal(apres.elements[0].id, '0');
  assert.equal(confirmation.verdict, 'envoyee');
  assert.deepEqual(appels, [{
    context: { projet, session, epoque, tour },
    trame: { id: '0', result: { answers: { decision: { answers: ['Non'] } } } },
  }]);
});

test('un échec HTTP métier ou de renouvellement ne rejoue aucune requête', async (t) => {
  const renouvellement = 'cookie-a-renouveler';
  const appels = [];
  let tentatives = 0;
  const url = await ecouter(t, async (req, res) => {
    appels.push(req.url.split('?')[0]);
    for await (const _morceau of req) {
      // Consommer le formulaire pour contrôler les requêtes effectivement émises.
    }
    if (req.url.startsWith('/tour/demarrer')) {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"verdict":"authentification_requise"}');
    } else if (tentatives++ === 0) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jeton }));
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('{}');
    }
  });
  const sortie = await lancerSession(url, [
    ['renouveler'], demarrage, ['renouveler'], demarrage, ['renouveler'],
  ], { OXX_RENOUVELLEMENT: renouvellement });
  const lignes = verifierSession(sortie, 1, [renouvellement, jeton]);
  assert.equal(lignes[0].verdict, 'renouveler');
  assert.match(lignes[1].erreur, /HTTP 401/u);
  assert.match(lignes[2].erreur, /objet JSON/u);
  assert.equal(lignes[3].code, 1);
  assert.equal(lignes[4].code, 1);
  assert.deepEqual(appels, ['/auth/renouveler', '/tour/demarrer', '/auth/renouveler']);
});

test('la connexion refuse le mauvais MIME, le cookie ambigu et les redirections', async (t) => {
  const secret = 'secret-de-connexion';
  const renouvellement = 'cookie-de-connexion';
  const cookie = 'oxx_renouvellement=' + renouvellement;
  const corps = JSON.stringify({ jeton });
  const appels = [];
  const url = await ecouter(t, async (req, res) => {
    appels.push(req.url);
    for await (const _morceau of req) {
      // Consommer le formulaire avant de répondre.
    }
    if (appels.length === 1) {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': cookie }).end(corps);
    } else if (appels.length === 2) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': [cookie, cookie] }).end(corps);
    } else {
      res.writeHead(307, { 'Content-Type': 'application/json', Location: '/destination-du-renvoi' }).end(corps);
    }
  });
  const sortie = await lancerSession(url, [
    ['connexion'], ['sessions'], ['connexion'], ['sessions'], ['connexion'], ['sessions'],
  ], { OXX_IDENTIFIANT: 'compte-test', OXX_SECRET: secret });
  const lignes = verifierSession(sortie, 1, [jeton, secret, renouvellement]);
  assert.deepEqual(lignes.map(({ code }) => code), [1, 1, 1, 1, 1, 1]);
  assert.match(lignes[0].erreur, /objet JSON/u);
  assert.match(lignes[2].erreur, /session exploitable/u);
  assert.match(lignes[4].erreur, /HTTP 307/u);
  assert.deepEqual(appels, Array(3).fill('/auth/connexion'));
});
