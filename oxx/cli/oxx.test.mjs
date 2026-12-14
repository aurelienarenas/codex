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

async function lancer(url, args, variables = {}, entree, prechargement) {
  const env = { ...process.env };
  for (const nom of ['OXX_URL', 'OXX_TOKEN', 'OXX_IDENTIFIANT', 'OXX_SECRET', 'OXX_RENOUVELLEMENT', 'OXX_ACCESS_TOKEN', 'NODE_DEBUG']) {
    delete env[nom];
  }
  try {
    const execution = executer(process.execPath, [...(prechargement ? ['--import', prechargement] : []), cli, ...args], {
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

const origineAccess = 'https://oxx.test.invalid:9443';
const jetonAccess = 'eyJhbGciOiJSUzI1NiJ9.eyJ0ZXN0IjoiY29waWUifQ.signature_synthetique';
const optionAccess = ['--access-origine', origineAccess];
const imitationHttps = 'data:text/javascript,' + encodeURIComponent(`
  import assert from 'node:assert/strict';
  import { EventEmitter } from 'node:events';
  import http from 'node:http';
  import https from 'node:https';
  import { syncBuiltinESMExports } from 'node:module';
  import { Readable } from 'node:stream';

  const { OXX_TEST_ACCESS: scenario, OXX_ACCESS_TOKEN: access, OXX_TOKEN: jeton } = process.env;
  const cloudflare = scenario.startsWith('cloud-');
  const attendu = {
    session: ['GET /configuration', 'POST /auth/connexion', 'GET /sessions', 'POST /auth/renouveler', 'POST /auth/deconnexion'],
    redirection: ['GET /configuration', 'POST /tour/demarrer'],
    direct: ['GET /configuration', 'GET /sessions'],
    'cloud-session': ['GET /configuration', 'POST /auth/renouveler', 'GET /sessions', 'POST /tour/demarrer',
      'POST /auth/renouveler', 'GET /sessions'],
    'cloud-direct': ['GET /configuration', 'POST /tour/demarrer'],
    'cloud-redirect': ['GET /configuration', 'POST /tour/demarrer'],
    'cloud-froid': ['GET /configuration'],
    inactif: ['GET /sessions'],
    refuse: [],
  }[scenario];
  const appels = [];
  let echec = false;
  process.on('exit', () => {
    if (echec || JSON.stringify(appels) !== JSON.stringify(attendu)) process.exitCode = 91;
  });
  http.request = () => { echec = true; throw new Error('HTTP interdit dans cette fixture.'); };
  https.request = (url, options, recevoir) => {
    appels.push(options.method + ' ' + url.pathname);
    const enTetes = new Headers(options.headers);
    const requete = new EventEmitter();
    requete.setHeader = (nom, valeur) => enTetes.set(nom, valeur);
    requete.end = (corps) => {
      let statut = 200;
      const headers = { 'content-type': 'application/json' };
      let resultat;
      try {
        assert.equal(url.origin, ${JSON.stringify(origineAccess)});
        assert.equal(options.rejectUnauthorized, true);
        assert.equal(options.agent, false);
        assert.equal(enTetes.get('cf-access-token'), scenario === 'inactif' ? null : access);
        assert.ok(!url.href.includes(access));
        if (cloudflare) {
          assert.equal(enTetes.get('authorization'), null);
          assert.equal(enTetes.get('cookie'), null);
          assert.equal(enTetes.get('origin'), options.method === 'POST' ? url.origin : null);
          assert.ok(!['/auth/connexion', '/auth/deconnexion'].includes(url.pathname));
        }
        if (url.pathname === '/configuration') {
          assert.equal(enTetes.get('authorization'), null);
          assert.equal(enTetes.get('cookie'), null);
          if (scenario === 'cloud-froid') {
            statut = 302;
            headers.location = 'https://access.test.invalid/cdn-cgi/access/login';
            headers['content-type'] = 'text/html';
          }
          resultat = { authentification: true, ...(cloudflare && { accesCloudflare: true }) };
        } else if (cloudflare && url.pathname === '/auth/renouveler') {
          assert.deepEqual(JSON.parse(corps), {});
          resultat = { identifiant: 'compte-cloudflare' };
        } else if (url.pathname === '/auth/connexion') {
          assert.equal(enTetes.get('authorization'), null);
          assert.equal(enTetes.get('origin'), url.origin);
          assert.deepEqual(JSON.parse(corps), { identifiant: 'compte-test', secret: 'secret-test' });
          resultat = { jeton };
          headers['set-cookie'] = ['oxx_renouvellement=cookie-initial; HttpOnly'];
        } else if (url.pathname === '/auth/renouveler') {
          assert.equal(enTetes.get('cookie'), 'oxx_renouvellement=cookie-initial');
          assert.equal(enTetes.get('authorization'), null);
          resultat = { jeton };
          headers['set-cookie'] = ['oxx_renouvellement=cookie-suivant; HttpOnly'];
        } else if (url.pathname === '/auth/deconnexion') {
          assert.equal(enTetes.get('cookie'), 'oxx_renouvellement=cookie-suivant');
          assert.equal(enTetes.get('authorization'), null);
          resultat = { verdict: 'deconnecte' };
        } else {
          assert.equal(enTetes.get('authorization'), cloudflare ? null : 'Bearer ' + jeton);
          assert.equal(enTetes.get('cookie'), null);
          if (scenario === 'redirection' || scenario === 'cloud-redirect') {
            assert.equal(JSON.parse(corps).clientId, ${JSON.stringify(clientId)});
            statut = 302;
            headers.location = 'https://access.test.invalid/cdn-cgi/access/login?leurre=' + access;
            headers['content-type'] = 'text/html';
            resultat = { leurre: access };
          } else if (url.pathname === '/tour/demarrer') {
            assert.equal(JSON.parse(corps).clientId, ${JSON.stringify(clientId)});
            resultat = { verdict: 'demarre', tour: 'tour-1' };
          } else resultat = { sessions: [{ projet: 'copie', session: 'copie',
            titre: scenario === 'inactif' ? 'Copie' : 'écho ' + access }] };
        }
      } catch {
        echec = true;
        throw new Error('Contrat local HTTPS inattendu.');
      }
      const reponse = Readable.from([Buffer.from(JSON.stringify(resultat))]);
      reponse.statusCode = statut;
      reponse.headers = headers;
      queueMicrotask(() => recevoir(reponse));
    };
    return requete;
  };
  syncBuiltinESMExports();
`);

function lancerAccess(args, scenario, { url = origineAccess, access = jetonAccess, entree, ...variables } = {}) {
  return lancer(url, args, { OXX_TEST_ACCESS: scenario, OXX_ACCESS_TOKEN: access, OXX_TOKEN: jeton,
    OXX_IDENTIFIANT: 'compte-test', OXX_SECRET: 'secret-test', ...variables }, entree, imitationHttps);
}

test('Access HTTPS protège séparément la connexion, la lecture, le renouvellement et la déconnexion OXX', async () => {
  const entree = ['connexion', 'sessions', 'renouveler', 'deconnexion'].map((action) => JSON.stringify([action])).join('\n');
  const sortie = await lancerAccess(['session', ...optionAccess], 'session', { entree });
  const lignes = verifierSession(sortie, 0, [jetonAccess, jeton, 'secret-test', 'cookie-initial', 'cookie-suivant']);
  assert.equal(lignes[1].sessions[0].titre, 'écho [secret masqué]');
  assert.deepEqual(lignes.map(({ verdict }) => verdict), ['connexion', undefined, 'renouveler', 'deconnexion']);
});

test('le jeton Access exige un choix explicite, HTTPS et une origine strictement correspondante', async () => {
  const casesRefusees = [
    { args: ['sessions', ...optionAccess], url: 'https://oxx.test.invalid' },
    { args: ['sessions', '--access-origine', 'http://127.0.0.1:8123'], url: 'http://127.0.0.1:8123' },
    { args: ['sessions', '--demo', ...optionAccess], url: 'http://127.0.0.1:8123' },
    { args: ['sessions', '--access-origine', origineAccess + '/api'] },
    { args: ['sessions', ...optionAccess], access: '' },
    { args: ['sessions', ...optionAccess], access: jetonAccess + '\r\nX-Faux: oui' },
    { args: ['sessions', ...optionAccess], NODE_DEBUG: 'https' },
  ];
  for (const { args, ...configuration } of casesRefusees) {
    const sortie = await lancerAccess(args, 'refuse', configuration);
    verifier(sortie, 2);
    assert.ok(!(sortie.stderr + sortie.stdout).includes(jetonAccess));
  }
  const inactif = await lancerAccess(['sessions'], 'inactif');
  verifier(inactif, 0);
  const direct = await lancerAccess(['sessions', ...optionAccess], 'direct');
  assert.equal(verifier(direct, 0).sessions[0].titre, 'écho [secret masqué]');
});

test('un POST sous Access redirigé vers le portail reste unique et ne révèle aucun jeton', async () => {
  const sortie = await lancerAccess([...demarrage, ...optionAccess], 'redirection');
  verifier(sortie, 3);
  assert.match(sortie.stderr, /État de l’action incertain/u);
  assert.ok(sortie.stderr.includes(clientId));
  assert.ok(!sortie.stderr.includes(jetonAccess) && !sortie.stderr.includes('access.test.invalid'));
});

test('le vrai contrat Cloudflare ouvre et ferme la session CLI sans jeton ni cookie OXX', async () => {
  const entree = [['sessions'], ['connexion'], ['sessions'], demarrage, ['deconnexion'], ['sessions'],
    ['renouveler'], ['sessions']].map((commande) => JSON.stringify(commande)).join('\n');
  const sortie = await lancerAccess(['session', ...optionAccess], 'cloud-session', { entree,
    OXX_TOKEN: undefined, OXX_IDENTIFIANT: undefined, OXX_SECRET: undefined, OXX_RENOUVELLEMENT: undefined });
  const lignes = verifierSession(sortie, 1, [jetonAccess]);
  assert.equal(lignes[0].code, 1);
  assert.deepEqual(lignes[1], { verdict: 'connexion' });
  assert.equal(lignes[2].sessions[0].titre, 'écho [secret masqué]');
  assert.equal(lignes[3].verdict, 'demarre');
  assert.deepEqual(lignes[4], { verdict: 'deconnexion', portee: 'locale' });
  assert.equal(lignes[5].code, 1);
  assert.deepEqual(lignes[6], { verdict: 'renouveler' });
  assert.equal(lignes[7].sessions[0].titre, 'écho [secret masqué]');
});

test('le mode Cloudflare direct envoie un seul POST, et une découverte redirigée ne lance aucune action', async () => {
  const args = [...demarrage, ...optionAccess];
  const direct = await lancerAccess(args, 'cloud-direct', { OXX_TOKEN: undefined });
  assert.equal(verifier(direct, 0).verdict, 'demarre');
  const redirige = await lancerAccess(args, 'cloud-redirect', { OXX_TOKEN: undefined });
  verifier(redirige, 3);
  assert.ok(redirige.stderr.includes(clientId));
  const froid = await lancerAccess(args, 'cloud-froid', { OXX_TOKEN: undefined });
  verifier(froid, 1);
  assert.match(froid.stderr, /HTTP 302/u);
  for (const sortie of [direct, froid, redirige]) {
    assert.ok(!(sortie.stdout + sortie.stderr).includes(jetonAccess));
    assert.ok(!sortie.stderr.includes('access.test.invalid'));
  }
});
