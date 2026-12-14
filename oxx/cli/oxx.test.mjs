import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createTcp } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  for (const nom of ['OXX_URL', 'OXX_TOKEN', 'OXX_IDENTIFIANT', 'OXX_SECRET', 'OXX_RENOUVELLEMENT', 'OXX_ACCESS_TOKEN', 'NODE_DEBUG',
    'OXX_ACCESS_CLIENT_ID', 'OXX_ACCESS_CLIENT_SECRET', 'OXX_ACCESS_SERVICE_FICHIER']) {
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

// Valeurs fictives au format Cloudflare, jamais réelles : nouveau format cfast_ + 48 alphanumériques
// (54 caractères, checksum non vérifiée localement) et ancien format 64 hexadécimaux.
const serviceId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90.access';
const serviceSecret = 'cfast_' + 'AbCdEf0123456789'.repeat(3);
const serviceSecretHex = '0123456789abcdef'.repeat(4);
assert.equal(serviceSecret.length, 54);
assert.equal(serviceSecretHex.length, 64);
const service = { OXX_ACCESS_CLIENT_ID: serviceId, OXX_ACCESS_CLIENT_SECRET: serviceSecret };
const corpsCfast = serviceSecret.slice('cfast_'.length);
// Formats et longueurs refusés localement, sans aucune requête.
const secretsMalformes = [
  'cfast_' + corpsCfast.slice(0, 47),
  'cfast_' + corpsCfast + 'a',
  'cfast_' + corpsCfast.slice(0, 47) + '_',
  'cfast_' + corpsCfast.slice(0, 47) + '-',
  'cfast__' + corpsCfast.slice(1),
  'CFAST_' + corpsCfast,
  'cfast-' + corpsCfast,
  'cfast' + corpsCfast + 'a',
  corpsCfast,
  'cfast_',
  ' ' + serviceSecret,
  serviceSecret + '\n',
  serviceSecretHex.slice(0, 63),
  serviceSecretHex + '0',
  'g' + serviceSecretHex.slice(1),
  'a'.repeat(32),
  'a'.repeat(128),
];

function sansFuiteService(sortie) {
  for (const valeur of [serviceId, serviceSecret, serviceSecretHex]) {
    assert.ok(!sortie.stdout.includes(valeur) && !sortie.stderr.includes(valeur), 'Fuite du jeton de service.');
  }
}

test('le jeton de service est refusé localement sans requête : secret, format, origine, HTTP, exclusivité', async (t) => {
  let acces = 0;
  const url = await ecouter(t, (_, res) => { acces++; res.writeHead(500).end(); });
  const https = 'https://127.0.0.1:1';
  const autre = 'https://127.0.0.1:2';
  const dossier = await mkdtemp(join(tmpdir(), 'oxx-service-'));
  t.after(() => rm(dossier, { recursive: true, force: true }));
  const fichierValide = join(dossier, 'valide.json');
  const fichierEnorme = join(dossier, 'enorme.json');
  const fichierChamps = join(dossier, 'champs.json');
  await writeFile(fichierValide, JSON.stringify({ clientId: serviceId, clientSecret: serviceSecret }));
  await writeFile(fichierEnorme, JSON.stringify({ clientId: serviceId, clientSecret: 'a'.repeat(5000) }));
  await writeFile(fichierChamps, JSON.stringify({ clientId: serviceId, clientSecret: serviceSecret, extra: 'x' }));
  const casFormat = [];
  for (const [indice, secret] of secretsMalformes.entries()) {
    const fichier = join(dossier, `malforme-${indice}.json`);
    await writeFile(fichier, JSON.stringify({ clientId: serviceId, clientSecret: secret }));
    casFormat.push(
      [https, ['sessions', '--access-service-origine', https], { ...service, OXX_ACCESS_CLIENT_SECRET: secret }, /jeton de service valide/u],
      [https, ['sessions', '--access-service-origine', https], { OXX_ACCESS_SERVICE_FICHIER: fichier }, /jeton de service valide/u]);
  }
  const cas = [
    ...casFormat,
    [https, ['sessions', '--access-service-origine', https], {}, /jeton de service valide/u],
    [https, ['sessions', '--access-service-origine', https], { OXX_ACCESS_CLIENT_ID: serviceId }, /jeton de service valide/u],
    [https, ['sessions', '--access-service-origine', https], { ...service, OXX_ACCESS_CLIENT_ID: 'court.access' }, /jeton de service valide/u],
    [https, ['sessions', '--access-service-origine', https], { ...service, OXX_ACCESS_CLIENT_SECRET: serviceSecret + '!' }, /jeton de service valide/u],
    [https, ['sessions', '--access-service-origine', https], { ...service, OXX_ACCESS_CLIENT_SECRET: 'a'.repeat(257) }, /jeton de service valide/u],
    [https, ['sessions', '--access-service-origine', autre], service, /origine HTTPS exacte/u],
    [url, ['sessions', '--access-service-origine', url], service, /origine HTTPS exacte/u],
    [https, ['sessions', '--access-service-origine', 'http://127.0.0.1:1'], service, /origine HTTPS exacte/u],
    [https, ['sessions', '--access-service-origine', https, '--access-origine', https], service, /exclusif/u],
    [https, ['sessions', '--access-service-origine', https], { ...service, OXX_ACCESS_TOKEN: 'a.b.c' }, /exclusif/u],
    [https, ['sessions', '--access-service-origine', https], { ...service, OXX_TOKEN: jeton }, /exclusif/u],
    [https, ['sessions'], service, /sans --access-service-origine/u],
    [https, ['sessions', '--access-origine', https], { ...service, OXX_ACCESS_TOKEN: 'a.b.c' }, /sans --access-service-origine/u],
    [https, ['sessions', '--access-service-origine', https], { ...service, OXX_ACCESS_SERVICE_FICHIER: fichierValide }, /pas les deux/u],
    [https, ['sessions', '--access-service-origine', https], { OXX_ACCESS_SERVICE_FICHIER: fichierEnorme }, /Fichier de jeton de service invalide/u],
    [https, ['sessions', '--access-service-origine', https], { OXX_ACCESS_SERVICE_FICHIER: fichierChamps }, /Fichier de jeton de service invalide/u],
    [https, ['sessions', '--access-service-origine', https], { OXX_ACCESS_SERVICE_FICHIER: join(dossier, 'absent') }, /Lecture du fichier/u],
    [url, ['sessions', '--demo', '--access-service-origine', url], service, /exclusif|démonstration/u],
  ];
  for (const [cible, args, variables, motif] of cas) {
    const sortie = await lancer(cible, args, variables);
    assert.equal(sortie.code, 2, sortie.stderr);
    assert.match(sortie.stderr, motif);
    sansFuiteService(sortie);
  }
  assert.equal(acces, 0);
});

test('le jeton de service ne part pas si TLS est refusé', async (t) => {
  const recu = [];
  const tcp = createTcp((socket) => { socket.on('data', (donnees) => { recu.push(donnees); socket.destroy(); }); });
  tcp.listen(0, '127.0.0.1');
  await once(tcp, 'listening');
  t.after(() => tcp.close());
  const origineTls = 'https://127.0.0.1:' + tcp.address().port;
  const sortie = await lancer(origineTls, ['sessions', '--access-service-origine', origineTls], service);
  assert.equal(sortie.code, 1);
  sansFuiteService(sortie);
  const brut = Buffer.concat(recu).toString('latin1');
  assert.ok(recu.length >= 1 && !brut.includes(serviceSecret) && !brut.includes(serviceId) && !brut.includes('CF-Access'));
});

test('les deux en-têtes de service partent sur chaque requête, renouvellement compris, puis plus rien après déconnexion', async (t) => {
  const vues = [];
  const url = await ecouter(t, (req, res) => {
    vues.push({ route: req.method + ' ' + req.url, id: req.headers['cf-access-client-id'],
      secret: req.headers['cf-access-client-secret'], humain: req.headers['cf-access-token'],
      cookie: req.headers.cookie, autorisation: req.headers.authorization });
    const corps = req.url === '/configuration' ? { accesCloudflare: true }
      : req.url === '/auth/renouveler' ? { identifiant: 'agent-synthetique-cli' }
        : req.url === '/sessions' ? { sessions: [{ projet, session }] } : undefined;
    if (!corps) { res.writeHead(404, { 'content-type': 'application/json' }).end('{}'); return; }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(corps));
  });
  const port = new URL(url).port;
  const origineTls = 'https://127.0.0.1:' + port;
  // Préchargement de test : la pile https de la CLI est détournée vers la fixture HTTP de boucle locale.
  const prechargement = 'data:text/javascript,' + encodeURIComponent(`
    import http from 'node:http'; import https from 'node:https'; import { syncBuiltinESMExports } from 'node:module';
    https.request = (cible, options, rappel) => {
      const u = new URL(cible); if (u.origin !== ${JSON.stringify(origineTls)}) throw new Error('origine');
      u.protocol = 'http:'; const { rejectUnauthorized, ...reste } = options; return http.request(u, reste, rappel);
    };
    syncBuiltinESMExports();`);
  const dossier = await mkdtemp(join(tmpdir(), 'oxx-service-positif-'));
  t.after(() => rm(dossier, { recursive: true, force: true }));
  const fichierCfast = join(dossier, 'cfast.json');
  const fichierHex = join(dossier, 'hex.json');
  await writeFile(fichierCfast, String.fromCharCode(0xFEFF) + JSON.stringify({ clientId: serviceId, clientSecret: serviceSecret }));
  await writeFile(fichierHex, JSON.stringify({ clientId: serviceId, clientSecret: serviceSecretHex }));
  // Témoins positifs : cfast_ complet et ancien hexadécimal, par variables puis par fichier JSON (BOM toléré).
  const variantes = [
    ['variables cfast_', service, serviceSecret],
    ['variables hexadécimales', { OXX_ACCESS_CLIENT_ID: serviceId, OXX_ACCESS_CLIENT_SECRET: serviceSecretHex }, serviceSecretHex],
    ['fichier cfast_', { OXX_ACCESS_SERVICE_FICHIER: fichierCfast }, serviceSecret],
    ['fichier hexadécimal', { OXX_ACCESS_SERVICE_FICHIER: fichierHex }, serviceSecretHex],
  ];
  const lignes = [['connexion'], ['sessions'], ['renouveler'], ['sessions'], ['deconnexion'], ['sessions'], ['renouveler']];
  for (const [libelle, variables, secretAttendu] of variantes) {
    vues.length = 0;
    const sortie = await lancer(origineTls, ['session', '--access-service-origine', origineTls], variables,
      lignes.map((ligne) => JSON.stringify(ligne)).join('\n') + '\n', prechargement);
    sansFuiteService(sortie);
    const resultats = sortie.stdout.trim().split('\n').map((ligne) => JSON.parse(ligne));
    assert.deepEqual(resultats.slice(0, 5).map((r) => r.verdict ?? r.sessions?.length),
      ['connexion', 1, 'renouveler', 1, 'deconnexion'], libelle);
    assert.ok(resultats.slice(5).every((r) => r.code === 1 || r.code === 2), libelle);
    assert.deepEqual(vues.map(({ route }) => route), ['GET /configuration', 'POST /auth/renouveler', 'GET /sessions',
      'POST /auth/renouveler', 'GET /sessions'], libelle);
    for (const vue of vues) {
      assert.deepEqual([vue.id, vue.secret, vue.humain, vue.cookie, vue.autorisation],
        [serviceId, secretAttendu, undefined, undefined, undefined], libelle);
    }
  }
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

test('un renouvellement sans accusé retire le cookie, ne le réutilise jamais et laisse reprendre explicitement', async (t) => {
  const identifiant = 'compte-reprise';
  const secret = 'secret-reprise';
  const issues = ['sans-accuse', 'indisponible', 'html', 'incomplet', 'debit', 'refus', 'accepte'];
  const appels = [];
  let connexions = 0;
  let renouvellements = 0;
  const url = await ecouter(t, async (req, res) => {
    for await (const _morceau of req) {
      // Consommer le formulaire avant de répondre.
    }
    const { pathname } = new URL(req.url, url);
    appels.push({ pathname, cookie: req.headers.cookie, authorization: req.headers.authorization });
    const json = { 'Content-Type': 'application/json' };
    if (pathname === '/auth/connexion') {
      connexions++;
      res.writeHead(200, { ...json, 'Set-Cookie': `oxx_renouvellement=cookie-reprise-${connexions}; HttpOnly` })
        .end(JSON.stringify({ jeton: `jeton-reprise-${connexions}`, identifiant }));
      return;
    }
    if (pathname === '/journal') {
      res.writeHead(200, json).end('{"verdict":"instantane"}');
      return;
    }
    const issue = issues[renouvellements++];
    if (issue === 'sans-accuse') {
      // Le pont consomme le cookie et répond après le délai du client : l'accusé n'arrive jamais.
      await setTimeout(600);
      res.writeHead(200, { ...json, 'Set-Cookie': 'oxx_renouvellement=cookie-tardif; HttpOnly' })
        .end('{"jeton":"jeton-tardif"}');
    } else if (issue === 'indisponible') {
      res.writeHead(503, json).end('{"verdict":"indisponible"}');
    } else if (issue === 'html') {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('{"jeton":"jeton-tardif"}');
    } else if (issue === 'incomplet') {
      res.writeHead(200, json).end(JSON.stringify({ identifiant }));
    } else if (issue === 'debit') {
      res.writeHead(429, json).end('{"verdict":"trop_de_requetes"}');
    } else if (issue === 'refus') {
      res.writeHead(403, json).end('{"verdict":"refuse"}');
    } else {
      res.writeHead(200, { ...json, 'Set-Cookie': 'oxx_renouvellement=cookie-reprise-suivant; HttpOnly' })
        .end('{"jeton":"jeton-reprise-renouvele"}');
    }
  });
  const sortie = await lancerSession(url, [
    ['connexion'], ['renouveler'], ['journal', ...scope], ['renouveler'],
    ['connexion'], ['journal', ...scope], ['renouveler'], ['renouveler'],
    ['connexion'], ['renouveler'],
    ['connexion'], ['renouveler'],
    ['connexion'], ['renouveler'],
    ['connexion'], ['renouveler'],
    ['connexion'], ['renouveler'], ['journal', ...scope],
  ], { OXX_IDENTIFIANT: identifiant, OXX_SECRET: secret }, ['--loopback', '--delai-ms', '300']);
  const lignes = verifierSession(sortie, 1,
    [identifiant, secret, 'jeton-reprise', 'cookie-reprise', 'jeton-tardif', 'cookie-tardif']);

  const reprise = new RegExp(' Renouvellement indéterminé : cookie retiré, aucune nouvelle tentative automatique\\. ' +
    'Reconnectez explicitement le compte avec \\["connexion"\\], puis consultez le journal avant toute nouvelle action\\.$', 'u');
  const indetermines = {
    1: /^Le pont ne répond pas avec un objet JSON exploitable\. Renouvellement/u,
    6: /^Authentification refusée par le pont OXX · HTTP 503\. Renouvellement/u,
    9: /^Le pont ne répond pas avec un objet JSON exploitable\. Renouvellement/u,
    11: /^Le pont n’a pas fourni une session exploitable\. Utilisez \["connexion"\]\. Renouvellement/u,
  };
  for (const [indice, precis] of Object.entries(indetermines)) {
    assert.equal(lignes[indice].code, 1);
    assert.match(lignes[indice].erreur, precis);
    assert.match(lignes[indice].erreur, reprise);
    assert.doesNotMatch(lignes[indice].erreur, /Access/u);
  }
  // Après l'ambiguïté, ni le jeton ni le cookie ne sont réutilisés : refus local, sans requête.
  assert.deepEqual(lignes[2], { code: 1, erreur: 'Connexion requise. Utilisez ["connexion"] ou ["renouveler"].' });
  for (const indice of [3, 7]) {
    assert.deepEqual(lignes[indice], { code: 1, erreur: 'Connexion requise. Utilisez ["connexion"].' });
  }
  // Débit et refus explicite restent des verdicts distincts, sans diagnostic d'indétermination.
  assert.deepEqual(lignes[13], { code: 1, erreur: 'Authentification refusée par le pont OXX · HTTP 429.' });
  assert.deepEqual(lignes[15], { code: 1, erreur: 'Authentification refusée par le pont OXX · HTTP 403.' });
  for (const indice of [0, 4, 8, 10, 12, 14, 16]) assert.deepEqual(lignes[indice], { verdict: 'connexion' });
  assert.equal(lignes[5].verdict, 'instantane');
  assert.deepEqual(lignes[17], { verdict: 'renouveler' });
  assert.equal(lignes[18].verdict, 'instantane');

  const connexion = { pathname: '/auth/connexion', cookie: undefined, authorization: undefined };
  const renouveler = (n) => ({ pathname: '/auth/renouveler', cookie: `oxx_renouvellement=cookie-reprise-${n}`,
    authorization: undefined });
  const journal = (valeur) => ({ pathname: '/journal', cookie: undefined, authorization: 'Bearer ' + valeur });
  assert.deepEqual(appels, [
    connexion, renouveler(1), connexion, journal('jeton-reprise-2'), renouveler(2),
    connexion, renouveler(3), connexion, renouveler(4), connexion, renouveler(5),
    connexion, renouveler(6), connexion, renouveler(7), journal('jeton-reprise-renouvele'),
  ]);
  const cookies = appels.filter(({ pathname }) => pathname === '/auth/renouveler').map(({ cookie }) => cookie);
  assert.equal(new Set(cookies).size, cookies.length);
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
    'cloud-indetermine': ['GET /configuration', ...Array(5).fill('POST /auth/renouveler'), 'GET /sessions'],
    inactif: ['GET /sessions'],
    refuse: [],
  }[scenario];
  const appels = [];
  let renouvellements = 0;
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
          if (scenario === 'cloud-indetermine') {
            const etape = renouvellements++;
            if (etape === 0) statut = 503;
            else if (etape === 1) headers['content-type'] = 'text/html';
            else if (etape === 2) resultat = {};
            else if (etape === 3) {
              statut = 302;
              headers.location = 'https://access.test.invalid/cdn-cgi/access/login';
              headers['content-type'] = 'text/html';
            }
          }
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

test('Cloudflare sépare un renouvellement indéterminé d’une reconnexion Access réellement requise', async () => {
  const entree = [['connexion'], ['sessions'], ['renouveler'], ['renouveler'], ['renouveler'], ['connexion'],
    ['sessions']].map((commande) => JSON.stringify(commande)).join('\n');
  const sortie = await lancerAccess(['session', ...optionAccess], 'cloud-indetermine', { entree,
    OXX_TOKEN: undefined, OXX_IDENTIFIANT: undefined, OXX_SECRET: undefined, OXX_RENOUVELLEMENT: undefined });
  const lignes = verifierSession(sortie, 1, [jetonAccess]);
  const reprise = new RegExp(' Renouvellement indéterminé : aucune nouvelle tentative automatique\\. ' +
    'Reconnectez explicitement le compte avec \\["connexion"\\], puis consultez le journal avant toute nouvelle action\\.$', 'u');
  // Un simple 5xx n'est pas une expiration Access.
  assert.equal(lignes[0].code, 1);
  assert.match(lignes[0].erreur, /^Authentification refusée par le pont OXX · HTTP 503\. Renouvellement/u);
  assert.match(lignes[0].erreur, reprise);
  assert.doesNotMatch(lignes[0].erreur, /Access|expir/u);
  assert.deepEqual(lignes[1], { code: 1, erreur: 'Connexion requise. Utilisez ["connexion"] ou ["renouveler"].' });
  assert.match(lignes[2].erreur, /^Le pont ne répond pas avec un objet JSON exploitable\. Renouvellement/u);
  assert.match(lignes[3].erreur, /^Le pont n’a pas confirmé le compte Cloudflare Access\. Renouvellement/u);
  for (const ligne of lignes.slice(2, 4)) {
    assert.equal(ligne.code, 1);
    assert.match(ligne.erreur, reprise);
    assert.doesNotMatch(ligne.erreur, /OXX_ACCESS_TOKEN/u);
  }
  // Seule la redirection vers le portail Access demande une reconnexion Access.
  assert.equal(lignes[4].code, 1);
  assert.match(lignes[4].erreur, /^Redirection refusée · HTTP 302\. Si Cloudflare Access demande une reconnexion/u);
  assert.match(lignes[4].erreur, /OXX_ACCESS_TOKEN/u);
  assert.doesNotMatch(lignes[4].erreur, /indéterminé/u);
  assert.deepEqual(lignes[5], { verdict: 'connexion' });
  assert.equal(lignes[6].sessions[0].titre, 'écho [secret masqué]');
  assert.ok(!sortie.stdout.includes('access.test.invalid'));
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
