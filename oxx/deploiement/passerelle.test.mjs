import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { createConnection } from 'node:net';
import { test } from 'node:test';
import { creerVerificationAccess } from '../server/acces-cloudflare.mjs';
import { creerAuthentification } from '../server/authentification.mjs';
import { demarrerPontLoopback } from '../server/pont-loopback.mjs';
import { creerPasserelle } from './passerelle.mjs';

const origineHttps = 'https://oxx.exemple.invalid';
const emetteur = 'https://exemple.cloudflareaccess.com';
const audience = 'a'.repeat(64);
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'valide', alg: 'RS256', use: 'sig' };

function jeton(modifications = {}, entete = {}, cle = privateKey) {
  function encoder(objet) { return Buffer.from(JSON.stringify(objet)).toString('base64url'); }
  const enteteJwt = encoder({ alg: 'RS256', kid: jwk.kid, ...entete });
  const charge = encoder({ iss: emetteur, aud: [audience], exp: Date.now() / 1000 + 300, ...modifications });
  const donnees = enteteJwt + '.' + charge;
  return donnees + '.' + sign('RSA-SHA256', Buffer.from(donnees), cle).toString('base64url');
}

async function ecouter(contexte, serveur) {
  serveur.listen(0, '127.0.0.1');
  contexte.after(() => new Promise((resolve) => {
    serveur.close(resolve);
    serveur.closeAllConnections();
  }));
  await once(serveur, 'listening');
  return serveur.address().port;
}

async function monter(contexte, traiter, options) {
  const portAmont = await ecouter(contexte, createServer(traiter));
  return monterSurPort(contexte, portAmont, options);
}

async function monterSurPort(contexte, portAmont, options) {
  const passerelle = creerPasserelle({
    origineHttps, emetteur, audience,
    appelerAmont(options, recevoir) {
      assert.equal(options.hostname, '127.0.0.1');
      assert.equal(options.port, 8507);
      assert.equal(options.agent, false);
      return request({ ...options, port: portAmont }, recevoir);
    },
    async chargerCles(url) {
      assert.equal(url.href, emetteur + '/cdn-cgi/access/certs');
      return { keys: [jwk] };
    },
    ...options,
  });
  const port = await ecouter(contexte, passerelle);
  return {
    port,
    appeler(path, method = 'GET', headers = {}, corps) {
      return new Promise((resolve, reject) => {
        const appel = request({ hostname: '127.0.0.1', port, path, method, headers }, resolve);
        appel.on('error', reject);
        appel.end(corps);
      });
    },
  };
}

async function lire(reponse) {
  const morceaux = [];
  for await (const morceau of reponse) morceaux.push(morceau);
  return Buffer.concat(morceaux).toString('utf8');
}

test('la connexion Cloudflare ouvre le fil du compte associé sans secret OXX', async (t) => {
  const fil = { projet: 'projet-prive', session: 'fil-prive', epoque: 'epoque-privee' };
  const authentification = await creerAuthentification({
    comptes: [{ identifiant: 'proprietaire', secret: 'secret-synthetique-local', projets: [fil.projet] }],
  });
  const accesCloudflare = {
    verifier: creerVerificationAccess({ emetteur, audience, chargerCles: async () => ({ keys: [jwk] }) }),
    comptes: [{ email: 'proprietaire@example.invalid', identifiant: 'proprietaire', projets: [fil.projet] }],
  };
  const pont = await demarrerPontLoopback({
    origineHttps, authentification, accesCloudflare, envoyer: assert.fail,
  });
  t.after(() => pont.fermer());
  pont.ouvrirSession(fil);
  const journal = '/journal?' + new URLSearchParams({ projet: fil.projet, session: fil.session });
  const { appeler } = await monterSurPort(t, Number(new URL(pont.url).port));
  const headers = { host: new URL(origineHttps).host, origin: origineHttps, 'content-type': 'application/json' };
  const jetonCloudflare = jeton({ type: 'app', email: 'proprietaire@example.invalid', sub: 'proprietaire' });
  const avecAccess = { ...headers, cookie: 'CF_Authorization=' + jetonCloudflare };
  const autre = { ...headers, cookie: 'CF_Authorization=' +
    jeton({ type: 'app', email: 'externe@example.invalid', sub: 'externe' }) };

  const connexion = await appeler('/auth/renouveler', 'POST', avecAccess, '{}');
  assert.equal(connexion.statusCode, 200);
  assert.equal(connexion.headers['set-cookie'], undefined);
  assert.deepEqual(JSON.parse(await lire(connexion)), { identifiant: 'proprietaire' });
  const filAutorise = await appeler(journal, 'GET', avecAccess);
  assert.equal(filAutorise.statusCode, 200);
  assert.equal(JSON.parse(await lire(filAutorise)).epoque, fil.epoque);
  const filInterdit = await appeler(journal, 'GET', autre);
  assert.equal(filInterdit.statusCode, 403);
  assert.deepEqual(JSON.parse(await lire(filInterdit)), { verdict: 'aucun_projet' });
  const sansAccess = await appeler(journal, 'GET', headers);
  assert.equal(sansAccess.statusCode, 403);
  await lire(sansAccess);
  const enLocal = await fetch(pont.url + journal, { headers: { 'cf-access-jwt-assertion': jetonCloudflare } });
  assert.equal(enLocal.status, 401);
});

test('Access et OXX authentifient le même fil à travers la passerelle, jusqu’à la déconnexion',
  { timeout: 10_000 }, async (t) => {
    let instant = 100;
    const maintenant = () => instant;
    const dureeAccesMs = 20;
    const compte = { identifiant: 'compte-synthetique', secret: 'secret-de-test-synthetique' };
    const fil = { projet: 'projet-synthetique', session: 'fil-synthetique', epoque: 'epoque-synthetique' };
    const authentification = await creerAuthentification({
      comptes: [{ ...compte, projets: [fil.projet] }], dureeAccesMs, maintenant,
    });
    const pont = await demarrerPontLoopback({ authentification, origineHttps, maintenant, envoyer: assert.fail, port: 0 });
    t.after(() => pont.fermer());
    const texte = 'Message du fil synthétique';
    pont.ouvrirSession(fil).recevoir({
      method: 'item/completed',
      params: { threadId: fil.session, turnId: 'tour-synthetique', item: { id: 'message', type: 'agentMessage', text: texte } },
    }, fil.epoque);

    const adressePont = new URL(pont.url);
    assert.equal(adressePont.hostname, '127.0.0.1');
    const { appeler: appelerPasserelle } = await monterSurPort(t, Number(adressePont.port), { delaiMs: 5_000 });
    const cible = '/journal?' + new URLSearchParams({ projet: fil.projet, session: fil.session });
    const acces = jeton();
    const accesExpire = jeton({ exp: 1 });

    async function appeler(route, statut, { corps, bearer, cookie, access = acces } = {}) {
      const headers = {
        host: new URL(origineHttps).host,
        origin: origineHttps,
        'sec-fetch-site': 'same-origin',
        cookie: ['CF_Authorization=' + access, cookie].filter(Boolean).join('; '),
      };
      if (bearer) headers.authorization = 'Bearer ' + bearer;
      if (corps) headers['content-type'] = 'application/json';
      const reponse = await appelerPasserelle(route, corps ? 'POST' : 'GET', headers, corps && JSON.stringify(corps));
      const resultat = JSON.parse(await lire(reponse));
      assert.equal(reponse.statusCode, statut, `${route} (HTTP ${statut} attendu)`);
      return { resultat, cookies: reponse.headers['set-cookie'] };
    }

    assert.deepEqual((await appeler(cible, 401)).resultat, { verdict: 'authentification_requise' });
    const connexion = await appeler('/auth/connexion', 200, { corps: compte });
    const { jeton: premierJeton, identifiant } = connexion.resultat;
    assert.equal(identifiant, compte.identifiant);
    assert.match(premierJeton, /^[\w-]{43}$/u);
    assert.equal(connexion.cookies?.length, 1);
    const [setCookie] = connexion.cookies;
    assert.match(setCookie, /^oxx_renouvellement=[\w-]{43}; Path=\/auth; HttpOnly; Secure; SameSite=Strict; Max-Age=\d+$/u);
    const cookie = setCookie.split(';')[0];

    const avant = (await appeler(cible, 200, { bearer: premierJeton })).resultat;
    assert.equal(avant.verdict, 'instantane');
    assert.equal(avant.epoque, fil.epoque);
    assert.deepEqual(avant.elements.map(({ texte }) => texte), [texte]);
    instant += dureeAccesMs;
    assert.deepEqual((await appeler(cible, 401, { bearer: premierJeton })).resultat,
      { verdict: 'authentification_requise' });
    const renouvellement = await appeler('/auth/renouveler', 200, { corps: {}, cookie });
    const { jeton: secondJeton } = renouvellement.resultat;
    assert.equal(renouvellement.resultat.identifiant, compte.identifiant);
    assert.match(secondJeton, /^[\w-]{43}$/u);
    assert.notEqual(secondJeton, premierJeton);
    assert.deepEqual((await appeler(cible, 200, { bearer: secondJeton })).resultat, avant);
    assert.deepEqual((await appeler(cible, 403, { bearer: secondJeton, access: accesExpire })).resultat,
      { verdict: 'acces_interdit' });

    const deconnexion = await appeler('/auth/deconnexion', 200, { corps: {}, cookie });
    assert.deepEqual(deconnexion.resultat, { verdict: 'deconnecte' });
    assert.deepEqual(deconnexion.cookies, ['oxx_renouvellement=; Path=/auth; HttpOnly; Secure; SameSite=Strict; Max-Age=0']);
    assert.deepEqual((await appeler(cible, 401, { bearer: secondJeton })).resultat,
      { verdict: 'authentification_requise' });
    assert.deepEqual((await appeler('/auth/renouveler', 401, { corps: {}, cookie })).resultat,
      { verdict: 'connexion_requise' });
  });

test('le relais public transmet le JWT vérifié que le serveur OXX peut revérifier', async (t) => {
  const requetes = [];
  const verifierAmont = creerVerificationAccess({ emetteur, audience, chargerCles: async () => ({ keys: [jwk] }) });
  const { appeler, port } = await monter(t, async (requete, reponse) => {
    requetes.push({
      path: requete.url, headers: requete.headers, corps: await lire(requete), identite: await verifierAmont(requete),
    });
    reponse.writeHead(201, {
      'set-cookie': ['oxx=jeton; HttpOnly; Secure', 'autre=2; Secure'],
      'access-control-allow-origin': '*',
      'connection': 'x-amont',
      'x-amont': 'masqué',
    });
    reponse.end('OXX');
  });
  const autorisationOxx = { cookie: 'oxx=actif', authorization: 'Bearer oxx-app' };
  const host = new URL(origineHttps).host;
  const expiration = Date.now() + 300_000;
  const email = 'aurelien@example.invalid';
  const sujet = 'id-test-access';
  const assertion = jeton({ exp: expiration / 1000, type: 'app', email, sub: sujet });
  for (const [origine, headers] of [
    ['http://127.0.0.1:' + port, {}],
    [origineHttps, {
      host, 'cf-access-jwt-assertion': assertion, 'x-forwarded-host': 'usurpe.exemple.invalid',
      'cf-access-authenticated-user-email': 'usurpe@example.invalid',
      connection: 'x-secret', 'x-secret': 'masqué',
    }],
  ]) {
    const reponse = await appeler('/tour/demarrer?projet=a%2Bb', 'POST', {
      ...headers, ...autorisationOxx, origin: origine, 'content-type': 'application/json',
    }, '{"texte":"bonjour"}');
    assert.equal(reponse.statusCode, 201);
    assert.deepEqual(reponse.headers['set-cookie'], ['oxx=jeton; HttpOnly; Secure', 'autre=2; Secure']);
    assert.equal(reponse.headers['access-control-allow-origin'], undefined);
    assert.equal(reponse.headers['x-amont'], undefined);
    assert.equal(await lire(reponse), 'OXX');
  }
  assert.equal(requetes[0].headers.host, '127.0.0.1:8507');
  assert.equal(requetes[0].headers.origin, 'http://127.0.0.1:8507');
  assert.equal(requetes[0].headers['cf-access-jwt-assertion'], undefined);
  assert.equal(requetes[0].identite, undefined);
  assert.equal(requetes[1].headers.host, host);
  assert.equal(requetes[1].headers.origin, origineHttps);
  assert.equal(requetes[1].headers['cf-access-jwt-assertion'], assertion);
  assert.deepEqual(requetes[1].identite, { assertion, email, sujet, expiration });
  for (const { path, headers, corps } of requetes) {
    assert.equal(path, '/tour/demarrer?projet=a%2Bb');
    assert.equal(corps, '{"texte":"bonjour"}');
    assert.equal(headers.cookie, autorisationOxx.cookie);
    assert.equal(headers.authorization, autorisationOxx.authorization);
    assert.equal(headers['cf-access-authenticated-user-email'], undefined);
    assert.equal(headers['x-forwarded-host'], undefined);
    assert.equal(headers['x-secret'], undefined);
  }
  const viaCookie = await appeler('/', 'GET', { host, cookie: 'CF_Authorization=' + assertion + '; oxx=actif' });
  assert.equal(viaCookie.statusCode, 201);
  await lire(viaCookie);
  assert.equal(requetes[2].headers.cookie, 'oxx=actif');
  assert.equal(requetes[2].headers['cf-access-jwt-assertion'], assertion);
  assert.deepEqual(requetes[2].identite, requetes[1].identite);
});

test('seule une assertion applicative avec une identité complète identifie un utilisateur', async () => {
  const verifier = creerVerificationAccess({ emetteur, audience, chargerCles: async () => ({ keys: [jwk] }) });
  for (const modifications of [
    { type: 'org' }, { email: 'invalide' }, { sub: ' ' }, { sub: undefined },
  ]) {
    const assertion = jeton({ type: 'app', email: 'aurelien@example.invalid', sub: 'id-test-access', ...modifications });
    const preuve = await verifier({ headersDistinct: { 'cf-access-jwt-assertion': [assertion] }, headers: {} });
    assert.equal(preuve.assertion, assertion);
    assert.equal(preuve.email, undefined);
    assert.equal(preuve.sujet, undefined);
  }
});

// Service Tokens synthétiques : forme documentée (common_name = Client ID, sub vide). Forme réelle du compte à mesurer.
const clientsService = { cli: '0'.repeat(31) + '1.access', windows: '0'.repeat(31) + '2.access',
  navigateur: '0'.repeat(31) + '3.access' };

test('une assertion de service signée est identifiée par son seul common_name, une forme ambiguë par personne', async () => {
  const verifier = creerVerificationAccess({ emetteur, audience, chargerCles: async () => ({ keys: [jwk] }) });
  const lireAvec = (assertion) => verifier({ headersDistinct: { 'cf-access-jwt-assertion': [assertion] }, headers: {} });
  const autreCle = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const service = jeton({ type: 'app', sub: '', common_name: clientsService.cli });
  const preuve = await lireAvec(service);
  assert.deepEqual(preuve, { assertion: service, email: undefined, sujet: undefined, service: clientsService.cli,
    expiration: preuve.expiration });
  assert.ok(preuve.expiration > Date.now());
  assert.equal((await lireAvec(jeton({ type: 'app', common_name: clientsService.windows }))).service, clientsService.windows);
  for (const modifications of [
    { email: 'aurelien@example.invalid', sub: 'id-test-access' }, { email: 'aurelien@example.invalid' },
    { sub: 'non-vide' }, { type: 'org' }, { type: undefined }, { common_name: 'a'.repeat(129) },
    { common_name: 'x@example.invalid' }, { common_name: '' }, { common_name: 42 }, { common_name: ['a'] },
  ]) {
    const resultat = await lireAvec(jeton({ type: 'app', sub: '', common_name: clientsService.cli, ...modifications }));
    assert.deepEqual([resultat.service, resultat.email, resultat.sujet], [undefined, undefined, undefined]);
  }
  assert.equal(await lireAvec(jeton({ type: 'app', sub: '', common_name: clientsService.cli }, {}, autreCle)), undefined);
  assert.equal(await lireAvec(jeton({ type: 'app', sub: '', common_name: clientsService.cli, exp: 1 })), undefined);
  assert.equal(await lireAvec(jeton({ type: 'app', sub: '', common_name: clientsService.cli, aud: ['b'.repeat(64)] })), undefined);
});

test('à travers la passerelle, trois Service Tokens lisent chacun leur fil et le projet partagé, sans en-tête non signé',
  async (t) => {
    const fils = Object.fromEntries(Object.keys(clientsService).map((canal) =>
      [canal, { projet: 'projet-' + canal, session: 'fil-' + canal, epoque: 'epoque-' + canal }]));
    const commun = { projet: 'projet-commun', session: 'fil-commun', epoque: 'epoque-commun' };
    const authentification = await creerAuthentification({
      comptes: [{ identifiant: 'proprietaire', secret: 'secret-synthetique-local', projets: [commun.projet] }],
    });
    const journal = [];
    const pont = await demarrerPontLoopback({ origineHttps, authentification, envoyer: assert.fail, accesCloudflare: {
      verifier: creerVerificationAccess({ emetteur, audience, chargerCles: async () => ({ keys: [jwk] }) }),
      comptes: [{ email: 'proprietaire@example.invalid', identifiant: 'proprietaire', projets: [commun.projet] }],
      services: Object.entries(clientsService).map(([canal, clientId]) =>
        ({ canal, clientId, identifiant: 'agent-' + canal, projets: [fils[canal].projet, commun.projet] })),
      journaliser: (evenement) => journal.push(evenement),
    } });
    t.after(() => pont.fermer());
    for (const fil of [...Object.values(fils), commun]) pont.ouvrirSession(fil);
    const portPont = Number(new URL(pont.url).port);
    const relayes = [];
    const { appeler } = await monterSurPort(t, portPont, {
      appelerAmont(options, recevoir) {
        relayes.push(options.headers);
        return request({ ...options, port: portPont }, recevoir);
      },
    });
    const host = new URL(origineHttps).host;
    const secretClient = 'secret-synthetique-de-service';
    const nonSignes = { 'cf-access-client-id': clientsService.cli, 'cf-access-client-secret': secretClient,
      'cf-access-authenticated-user-email': 'proprietaire@example.invalid', 'x-oxx-identite': 'agent-cli' };
    const journalDe = (fil) => '/journal?' + new URLSearchParams({ projet: fil.projet, session: fil.session });
    async function statut(route, headers, attendu, verdict) {
      const reponse = await appeler(route, 'GET', headers);
      const corps = JSON.parse(await lire(reponse));
      assert.equal(reponse.statusCode, attendu, route);
      if (verdict) assert.deepEqual(corps, { verdict });
      return corps;
    }

    // Client ID/Secret seuls : la passerelle refuse avant le pont.
    await statut('/sessions', { host, ...nonSignes }, 403, 'acces_interdit');
    await statut(journalDe(fils.cli), { host, ...nonSignes }, 403, 'acces_interdit');
    assert.equal(relayes.length, 0);

    for (const canal of Object.keys(clientsService)) {
      // Assertion signée du canal courant, en-têtes non signés du canal CLI : seul le signé compte.
      const { 'x-oxx-identite': _, ...clientNonSigne } = nonSignes;
      const headers = { host, 'cf-access-jwt-assertion': jeton({ type: 'app', sub: '', common_name: clientsService[canal] }),
        ...clientNonSigne };
      const { sessions } = await statut('/sessions', headers, 200);
      assert.deepEqual(sessions.map(({ projet }) => projet).sort(), [commun.projet, fils[canal].projet].sort());
      assert.equal((await statut(journalDe(fils[canal]), headers, 200)).epoque, fils[canal].epoque);
      assert.equal((await statut(journalDe(commun), headers, 200)).epoque, commun.epoque);
      for (const autre of Object.keys(clientsService).filter((nom) => nom !== canal)) {
        await statut(journalDe(fils[autre]), headers, 403, 'projet_interdit');
      }
      await statut(journalDe(fils[canal]), { ...headers, 'x-oxx-identite': canal === 'cli' ? 'agent-windows' : 'agent-cli' },
        409, 'identite_modifiee');
    }
    await statut('/sessions', { host, 'cf-access-jwt-assertion':
      jeton({ type: 'app', sub: '', common_name: clientsService.cli }, {}, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey) },
    403, 'acces_interdit');

    assert.ok(relayes.length > 0);
    for (const headers of relayes) {
      for (const nom of ['cf-access-client-id', 'cf-access-client-secret', 'cf-access-authenticated-user-email']) {
        assert.equal(headers[nom], undefined, 'En-tête client relayé : ' + nom);
      }
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([...new Set(journal.map(({ identifiant }) => identifiant))].sort(),
      ['agent-cli', 'agent-navigateur', 'agent-windows']);
    const texteJournal = JSON.stringify(journal);
    for (const interdit of [...Object.values(clientsService), secretClient, '@', 'cf-access']) {
      assert.equal(texteJournal.includes(interdit), false, 'Le journal contient une valeur interdite.');
    }
  });

test('refuse avant le relais les hôtes, origines, cibles et jetons invalides', async (t) => {
  let passages = 0;
  let demandesCles = 0;
  const { appeler } = await monter(t, (_requete, reponse) => { passages++; reponse.end(); }, {
    async chargerCles() { demandesCles++; return { keys: [jwk] }; },
  });
  const host = new URL(origineHttps).host;
  const autreCle = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  for (const [cible, method, headers, attendu] of [
    ['/', 'GET', { host: host + ':443' }, 403],
    ['/', 'GET', { host: 'exemple.invalide', 'cf-access-jwt-assertion': jeton() }, 403],
    ['/', 'GET', { host, origin: 'https://autre.exemple.invalid', 'cf-access-jwt-assertion': jeton() }, 403],
    ['/', 'GET', { 'cf-ray': 'exemple' }, 403],
    ['/', 'GET', { 'x-forwarded-host': host }, 403],
    ['/', 'GET', { host }, 403],
    ['/', 'GET', { host, 'cf-access-jwt-assertion': [jeton(), jeton()] }, 403],
    ['/', 'GET', { host, cookie: 'CF_Authorization=' + jeton() + '; CF_Authorization=' + jeton() }, 403],
    ['/', 'GET', { host, cookie: 'CF_Authorization=' + jeton() + '%0A' }, 403],
    ['/', 'GET', { host, 'cf-access-jwt-assertion': jeton({ taille: 'a'.repeat(6500) }) }, 403],
    ['/', 'GET', { host, 'cf-access-jwt-assertion': jeton({}, { alg: 'none' }) }, 403],
    ['/', 'GET', { host, 'cf-access-jwt-assertion': jeton({ exp: 1 }) }, 403],
    ['/', 'GET', { host, 'cf-access-jwt-assertion': jeton({ nbf: Date.now() / 1000 + 300 }) }, 403],
    ['/', 'GET', { host, 'cf-access-jwt-assertion': jeton({ iss: 'https://autre.cloudflareaccess.com' }) }, 403],
    ['/', 'GET', { host, 'cf-access-jwt-assertion': jeton({ aud: 'autre' }) }, 403],
    ['/', 'GET', { host, 'cf-access-jwt-assertion': jeton({}, { kid: 'inconnu' }) }, 403],
    ['/', 'GET', { host, 'cf-access-jwt-assertion': jeton({}, {}, autreCle) }, 403],
    ['http://127.0.0.1:8081/', 'GET', {}, 400],
    ['//127.0.0.1:8081/', 'GET', {}, 400],
    ['/', 'OPTIONS', {}, 405],
  ]) {
    const reponse = await appeler(cible, method, headers);
    assert.equal(reponse.statusCode, attendu);
    assert.equal(reponse.headers['access-control-allow-origin'], undefined);
    await lire(reponse);
  }
  assert.equal(passages, 0);
  assert.equal(demandesCles, 1);
});

test('health dépend de la disponibilité du pont même quand la configuration est authentifiée', async (t) => {
  const contrat = { service: 'oxx', version: 1 };
  const reponses = [
    [200, { ...contrat, lecture: true, tours: 'indisponible' }, 503, 'indisponible', true],
    [200, { ...contrat, lecture: true, tours: 'pret' }, 200, 'pret', true],
    [200, { ...contrat, lecture: true, tours: 'occupe' }, 200, 'occupe', true],
    [200, { ...contrat, lecture: true, tours: 'inconnu' }, 503, 'inconnu', true],
    [200, { ...contrat, lecture: false, tours: 'pret' }, 503, 'pret', false],
    [200, { ...contrat, lecture: false, tours: 'occupe' }, 503, 'occupe', false],
    [200, { ...contrat, lecture: 'true', tours: 'pret' }, 503, 'inconnu', false],
    [200, { ...contrat, lecture: true, tours: 'autre' }, 503, 'inconnu', false],
    [200, { lecture: true, tours: 'pret' }, 503, 'inconnu', false],
    [200, { ...contrat, service: 'autre', lecture: true, tours: 'pret' }, 503, 'inconnu', false],
    [200, { ...contrat, version: 2, lecture: true, tours: 'pret' }, 503, 'inconnu', false],
    [200, { ...contrat, lecture: true, tours: 'pret', identifiant: 'prive' }, 503, 'inconnu', false],
    [200, '{"lecture":', 503, 'inconnu', false],
    [404, { verdict: 'route_inconnue' }, 503, 'inconnu', false],
  ];
  let reponseAmont;
  const requetes = [];
  const { appeler } = await monter(t, (requete, reponse) => {
    requetes.push(requete);
    const [statut, corps] = requete.url === '/configuration'
      ? [200, { authentification: true }]
      : reponseAmont;
    reponse.writeHead(statut, { 'content-type': 'application/json; charset=utf-8' });
    reponse.end(typeof corps === 'string' ? corps : JSON.stringify(corps));
  });
  const configuration = await appeler('/configuration');
  assert.equal(configuration.statusCode, 200);
  assert.deepEqual(JSON.parse(await lire(configuration)), { authentification: true });

  const host = new URL(origineHttps).host;
  const access = jeton({ type: 'app', email: 'exemple@example.invalid', sub: 'sujet' });
  const headers = {
    host, origin: origineHttps, 'cf-access-jwt-assertion': access,
    cookie: 'oxx=actif', authorization: 'Bearer oxx-app',
    'cf-access-client-id': 'client-synthetique', 'cf-access-client-secret': 'secret-synthetique',
  };
  for (const [headersRefuses, verdict] of [
    [{ host, origin: origineHttps }, 'acces_interdit'],
    [{ ...headers, origin: 'https://autre.exemple.invalid' }, 'origine_interdite'],
  ]) {
    const reponse = await appeler('/health', 'GET', headersRefuses);
    assert.equal(reponse.statusCode, 403);
    assert.deepEqual(JSON.parse(await lire(reponse)), { verdict });
  }
  assert.equal(requetes.length, 1);
  for (const [statutAmont, corps, statut, verdict, lecture] of reponses) {
    reponseAmont = [statutAmont, corps];
    const reponse = await appeler('/health', 'GET', headers);
    assert.equal(reponse.statusCode, statut);
    assert.equal(reponse.headers['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(await lire(reponse)), { verdict, lecture });
  }
  reponseAmont = [200, { ...contrat, lecture: true, tours: 'pret' }];
  const sansCorps = await appeler('/health', 'HEAD', headers);
  assert.equal(sansCorps.statusCode, 200);
  assert.equal(await lire(sansCorps), '');

  assert.equal(requetes.length, reponses.length + 2);
  for (const requete of requetes.slice(1)) {
    assert.equal(requete.url, '/disponibilite');
    assert.equal(requete.method, 'GET');
    assert.deepEqual(Object.keys(requete.headers).sort(), ['connection', 'host']);
  }
});

test('health renvoie un état inconnu après une erreur de transport ou un délai dépassé', async (t) => {
  let interrompre = true;
  const { appeler } = await monter(t, (requete) => {
    if (interrompre) requete.destroy();
  });
  for (const couper of [true, false]) {
    interrompre = couper;
    const reponse = await appeler('/health');
    assert.equal(reponse.statusCode, 503);
    assert.deepEqual(JSON.parse(await lire(reponse)), { verdict: 'inconnu', lecture: false });
  }
});

test('flux transmis avant la fin et POST interrompu jamais rejoué', async (t) => {
  let terminerFlux;
  let post = 0;
  const { appeler } = await monter(t, (requete, reponse) => {
    if (requete.method === 'POST') {
      post++;
      requete.resume();
      return;
    }
    reponse.write('premier');
    terminerFlux = () => reponse.end('second');
  }, { delaiMs: 200 });
  const flux = await appeler('/');
  const morceaux = flux[Symbol.asyncIterator]();
  assert.equal((await morceaux.next()).value.toString(), 'premier');
  terminerFlux();
  assert.equal((await morceaux.next()).value.toString(), 'second');
  assert.equal((await morceaux.next()).done, true);

  const interrompu = await appeler('/confirmation', 'POST', {}, '{}');
  assert.equal(interrompu.statusCode, 503);
  assert.equal(await lire(interrompu), '{"verdict":"oxx_indisponible"}');
  assert.equal(post, 1);
});

test('refuse CONNECT et Upgrade sans atteindre OXX', async (t) => {
  let passages = 0;
  const { port } = await monter(t, (_requete, reponse) => { passages++; reponse.end(); });
  for (const requete of [
    'CONNECT 127.0.0.1:8081 HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\n\r\n',
    'GET / HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
  ]) {
    const socket = createConnection({ port, host: '127.0.0.1' });
    socket.setTimeout(1_000, () => socket.destroy(new Error('Délai du test écoulé.')));
    socket.write(requete);
    assert.match(await lire(socket), /^HTTP\/1\.1 405 /u);
  }
  assert.equal(passages, 0);
});
