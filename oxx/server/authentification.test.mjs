import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { creerAuthentification } from './authentification.mjs';
import { demarrerPontLoopback } from './pont-loopback.mjs';

async function ouvrir(t, { tours } = {}) {
  let instant = 100;
  const maintenant = () => instant;
  const identifiant = 'compte-laboratoire';
  const secret = randomBytes(32).toString('base64url');
  const authentification = await creerAuthentification({
    comptes: [{ identifiant, secret, projets: ['projet-a', 'projet-b'] }],
    dureeAccesMs: 20, dureeConnexionMs: 45, maintenant,
  });
  const pont = await demarrerPontLoopback({
    envoyer: assert.fail, maintenant, authentification, tours,
    ressourcesDemo: new Map([['/configuration', { type: 'application/json', corps: '{"sessionJeton":"demo"}' }]]),
  });
  t.after(() => pont.fermer());
  const a = { projet: 'projet-a', session: 'session-a', epoque: 'moteur-a' };
  pont.ouvrirSession(a);
  pont.ouvrirSession({ projet: 'projet-b', session: 'session-b', epoque: 'moteur-a' });
  const cible = new URLSearchParams({ projet: a.projet, session: a.session });

  async function appeler(route, { corps, jeton, cookie, ...entetes } = {}) {
    const headers = { origin: pont.url, ...entetes };
    if (jeton) headers.authorization = 'Bearer ' + jeton;
    if (cookie) headers.cookie = cookie;
    if (corps) headers['content-type'] = 'application/json';
    const res = await fetch(new URL(route, pont.url), {
      method: corps ? 'POST' : 'GET', body: corps && JSON.stringify(corps), headers, signal: AbortSignal.timeout(5000),
    });
    return { statut: res.status, corps: await res.json(), entetes: res.headers };
  }
  async function connecter(cookie) {
    const res = await appeler('/auth/connexion', { corps: { identifiant, secret }, cookie });
    assert.equal(res.statut, 200);
    assert.equal(res.corps.identifiant, identifiant);
    const recu = res.entetes.get('set-cookie');
    assert.match(recu, /^oxx_renouvellement=[\w-]{43}; Path=\/auth; HttpOnly; Secure; SameSite=Strict; Max-Age=/u);
    return { ...res.corps, cookie: recu.split(';')[0] };
  }
  return {
    connecter, appeler, authentification, identifiant, a, cible, avancer: (duree) => { instant += duree; },
  };
}

test('seul le compte vérifié obtient les sessions et le mode authentifié masque la configuration de démo', async (t) => {
  const { appeler, connecter, identifiant } = await ouvrir(t);
  const configuration = await appeler('/configuration');
  assert.deepEqual(configuration.corps, { authentification: true, tours: false });
  assert.equal((await appeler('/sessions')).statut, 401);
  const corps = { identifiant, secret: 'clef-incorrecte-synthetique' };
  assert.equal((await appeler('/auth/connexion', { corps, origin: 'https://autre.invalid' })).statut, 403);
  assert.equal((await appeler('/auth/connexion', { corps, 'sec-fetch-site': 'cross-site' })).statut, 403);
  assert.equal((await appeler('/auth/connexion', { corps })).statut, 401);
  const { jeton, cookie } = await connecter();
  assert.equal((await appeler('/sessions', { cookie })).statut, 401);
  const liste = await appeler('/sessions', { jeton });
  assert.equal(liste.statut, 200);
  assert.deepEqual(liste.corps.sessions.map(({ session }) => session), ['session-a', 'session-b']);
});

test('les renouvellements convergent sur le même jeton et préservent le fil jusqu’au terme de la connexion', async (t) => {
  const { connecter, appeler, cible, avancer } = await ouvrir(t);
  const { jeton, cookie } = await connecter();
  const chemin = '/journal?' + cible;
  const avant = (await appeler(chemin, { jeton })).corps;
  avancer(20);
  assert.equal((await appeler(chemin, { jeton })).statut, 401);
  const renouveler = () => appeler('/auth/renouveler', { corps: {}, cookie });
  const [un, deux] = await Promise.all([renouveler(), renouveler()]);
  assert.equal(un.statut, 200);
  assert.equal(deux.statut, 200);
  assert.equal(deux.entetes.has('set-cookie'), false);
  assert.notEqual(un.corps.jeton, jeton);
  assert.deepEqual(un.corps, deux.corps);
  assert.deepEqual((await appeler(chemin, un.corps)).corps, avant);
  avancer(24);
  const dernier = await renouveler();
  assert.equal(dernier.statut, 200);
  avancer(1);
  assert.equal((await appeler(chemin, dernier.corps)).statut, 401);
  assert.equal((await renouveler()).statut, 401);
});

test('le retrait des droits atteint toutes les connexions et bloque une mutation suspendue avant envoi', async (t) => {
  const suspendu = Promise.withResolvers();
  const reprendre = Promise.withResolvers();
  let mutations = 0;
  const tours = {
    async demarrer({ autorise }) {
      suspendu.resolve();
      await reprendre.promise;
      if (!autorise()) return { statut: 403, corps: { verdict: 'projet_interdit' } };
      mutations++;
      return { statut: 200, corps: { verdict: 'demarre' } };
    },
  };
  const { connecter, appeler, identifiant, authentification, a, cible } = await ouvrir(t, { tours });
  const un = await connecter();
  const deux = await connecter();
  const corps = { epoque: a.epoque, texte: 'Tour synthétique', clientId: '00000000-0000-4000-8000-000000000001' };
  const requete = appeler('/tour/demarrer?' + cible, { corps, jeton: un.jeton });
  try {
    await Promise.race([suspendu.promise, requete]);
    authentification.modifierProjets(identifiant, ['projet-b']);
    for (const { jeton } of [un, deux]) assert.equal((await appeler('/sessions', { jeton })).statut, 401);
  } finally { reprendre.resolve(); }
  assert.equal((await requete).statut, 403);
  assert.equal(mutations, 0);
  const nouveau = await appeler('/auth/renouveler', { corps: {}, cookie: un.cookie });
  assert.equal(nouveau.statut, 200);
  const liste = await appeler('/sessions', nouveau.corps);
  assert.deepEqual(liste.corps.sessions.map(({ projet }) => projet), ['projet-b']);
  assert.equal((await appeler('/journal?' + cible, nouveau.corps)).statut, 403);
});

test('la déconnexion efface la preuve de renouvellement et retire aussi le jeton du même client', async (t) => {
  const { connecter, appeler } = await ouvrir(t);
  const un = await connecter();
  const deux = await connecter();
  const sortie = await appeler('/auth/deconnexion', { corps: {}, cookie: un.cookie });
  assert.equal(sortie.statut, 200);
  assert.match(sortie.entetes.get('set-cookie'), /Max-Age=0$/u);
  assert.equal((await appeler('/auth/renouveler', { corps: {}, cookie: un.cookie })).statut, 401);
  assert.equal((await appeler('/sessions', { jeton: un.jeton })).statut, 401);
  assert.equal((await appeler('/sessions', { jeton: deux.jeton })).statut, 200);
});
