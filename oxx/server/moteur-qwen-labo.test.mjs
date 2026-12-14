import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { demarrerRelaisQwenLabo, MODELE_QWEN_LABO, verifierMoteurQwenLabo } from './moteur-qwen-labo.mjs';

const cle = 'cle-factice-qwen-labo';
const env = { COREX_LAB_API_KEY: cle };
const cleProd = 'cle-factice-qwen-prod';
const envProd = { ...env, COREX_PROD_API_KEY: cleProd };

test('la sonde interroge uniquement le catalogue labo authentifié et exige l’alias exact', async () => {
  const appels = [];
  const resultat = await verifierMoteurQwenLabo({
    env: { ...env, COREX_LAB_BASE_URL: 'http://127.0.0.1:8081/v1', HTTP_PROXY: 'http://externe.invalid' },
    async fetchImpl(url, options) {
      appels.push({ url, ...options });
      return Response.json({ object: 'list', data: [{ id: 'autre' }, { id: 'qwen4-35b-a3b' }] });
    },
  });
  assert.equal(resultat, 'qwen4-35b-a3b');
  assert.equal(resultat, MODELE_QWEN_LABO);
  assert.equal(appels.length, 1);
  const [{ signal, ...appel }] = appels;
  assert.ok(signal instanceof AbortSignal);
  assert.deepEqual(appel, {
    url: 'http://127.0.0.1:18081/v1/models', method: 'GET', redirect: 'error',
    headers: { Accept: 'application/json', Authorization: 'Bearer ' + cle },
  });
});

test('une clé absente ou invalide bloque la sonde avant toute requête', async () => {
  let appels = 0;
  for (const valeur of [undefined, '', '  ', cle + '\n', cle + ' espace']) {
    await assert.rejects(verifierMoteurQwenLabo({
      env: { COREX_LAB_API_KEY: valeur }, fetchImpl: () => { appels += 1; },
    }), /Renseigner COREX_LAB_API_KEY/u);
  }
  assert.equal(appels, 0);
});

test('la sonde de production utilise son adresse fixe et exige sa propre clé', async () => {
  const appels = [];
  function fetchImpl(url, options) {
    appels.push({ url, options });
    return Response.json({ object: 'list', data: [{ id: MODELE_QWEN_LABO }] });
  }
  for (const valeur of [undefined, '', cleProd + '\n']) {
    await assert.rejects(verifierMoteurQwenLabo({
      production: true, env: { ...env, COREX_PROD_API_KEY: valeur }, fetchImpl,
    }), /Renseigner COREX_PROD_API_KEY/u);
  }
  assert.equal(appels.length, 0);
  assert.equal(await verifierMoteurQwenLabo({
    production: true,
    env: { ...envProd, COREX_PROD_BASE_URL: 'https://externe.invalid', HTTP_PROXY: 'http://externe.invalid' },
    fetchImpl,
  }), MODELE_QWEN_LABO);
  assert.equal(appels.length, 1);
  assert.equal(appels[0].url, 'http://127.0.0.1:8081/v1/models');
  assert.equal(appels[0].options.redirect, 'error');
  assert.equal(appels[0].options.headers.Authorization, 'Bearer ' + cleProd);
});

test('redirection, refus d’authentification et erreur réseau échouent sans repli ni donnée brute', async () => {
  const externe = 'https://externe.invalid/' + cle;
  for (const [resultat, message] of [
    [() => Response.redirect(externe), /Redirection refusée/u],
    [() => new Response(cle, { status: 401 }), /a refusé la clé COREX_LAB_API_KEY/u],
    [() => new Response(cle, { status: 503 }), /Catalogue Qwen4 de laboratoire indisponible/u],
    [() => { throw new Error(externe); }, /Moteur Qwen4 de laboratoire inaccessible/u],
  ]) {
    let appels = 0;
    await assert.rejects(verifierMoteurQwenLabo({
      env,
      fetchImpl: () => { appels += 1; return resultat(); },
    }), (erreur) => {
      assert.match(erreur.message, message);
      assert.doesNotMatch(erreur.stack, /cle-factice|externe\.invalid/u);
      assert.equal(erreur.cause, undefined);
      return true;
    });
    assert.equal(appels, 1);
  }
});

test('la sonde vérifie le JSON, la structure du catalogue et la présence de l’identifiant exact', async () => {
  for (const [reponse, message] of [
    [new Response(cle), /Catalogue Qwen4 de laboratoire illisible/u],
    [Response.json({ object: 'list', data: { id: MODELE_QWEN_LABO } }), /Format du catalogue/u],
    [Response.json({ object: 'list', data: [null, { id: MODELE_QWEN_LABO }] }), /Format du catalogue/u],
    [Response.json({ object: 'list', data: [{ id: MODELE_QWEN_LABO + '-autre' }] }), /ne contient pas le modèle/u],
  ]) {
    await assert.rejects(verifierMoteurQwenLabo({ env, fetchImpl: () => reponse }), message);
  }
});

test('le même délai borne la requête et la lecture du catalogue', async () => {
  function attendreAnnulation(signal) {
    return new Promise((_, echec) => {
      signal.addEventListener('abort', () => echec(signal.reason), { once: true });
    });
  }
  for (const fetchImpl of [
    (_, { signal }) => attendreAnnulation(signal),
    (_, { signal }) => ({ status: 200, json: () => attendreAnnulation(signal) }),
  ]) {
    await assert.rejects(verifierMoteurQwenLabo({ env, delaiMs: 20, fetchImpl }), /Délai de contrôle .* écoulé/u);
  }
});

const cleApp = 'cle-factice-app-server';
const corpsValide = JSON.stringify({ model: MODELE_QWEN_LABO, stream: true, input: 'Test' });

test('la méthode de contrôle du relais conserve la clé capturée et appelle uniquement le catalogue', async (t) => {
  const appels = [];
  const moteur = createServer((req, res) => {
    appels.push({ method: req.method, url: req.url, autorisation: req.headers.authorization });
    res.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ object: 'list', data: [{ id: MODELE_QWEN_LABO }] }));
  });
  const pret = once(moteur, 'listening');
  moteur.listen(0, '127.0.0.1');
  await pret;
  t.after(() => {
    moteur.closeAllConnections();
    return new Promise((ok) => moteur.close(ok));
  });
  const environnement = { ...envProd };
  const relais = await demarrerRelaisQwenLabo({
    production: true, env: environnement, cleApp,
    lireCatalogueMoteur(url, options) {
      assert.equal(url, 'http://127.0.0.1:8081/v1/models');
      return fetch('http://127.0.0.1:' + moteur.address().port + '/v1/models', options);
    },
  });
  t.after(() => relais.fermer());
  delete environnement.COREX_PROD_API_KEY;
  assert.equal(await fetch(relais.url + '/v1/models').then((reponse) => reponse.status), 404);
  assert.equal(await relais.verifierMoteur(1200), MODELE_QWEN_LABO);
  await relais.fermer();
  await assert.rejects(relais.verifierMoteur(1200), { code: 'moteur_indisponible' });
  assert.deepEqual(appels, [{ method: 'GET', url: '/v1/models', autorisation: 'Bearer ' + cleProd }]);
});

async function ouvrirRelais(t, traiter, optionsRelais = {}) {
  const moteur = createServer(traiter);
  const pret = once(moteur, 'listening');
  moteur.listen(0, '127.0.0.1');
  await pret;
  t.after(() => {
    moteur.closeAllConnections();
    return new Promise((ok) => moteur.close(ok));
  });
  const appels = [];
  const relais = await demarrerRelaisQwenLabo({
    cleMoteur: cle, cleApp, ...optionsRelais,
    ouvrirRequete(url, options) {
      appels.push({ url, options });
      return request('http://127.0.0.1:' + moteur.address().port + '/v1/responses', options);
    },
  });
  t.after(() => relais.fermer());
  const publier = (route = '/v1/responses', corps = corpsValide, jeton = cleApp) => fetch(relais.url + route, {
    method: 'POST', headers: { Authorization: 'Bearer ' + jeton }, body: corps, signal: AbortSignal.timeout(3000),
  });
  return { publier, appels };
}

test('le relais borne les routes et le corps, puis transmet le SSE au moteur fixe avec sa clé', async (t) => {
  const recus = [];
  const { publier, appels } = await ouvrirRelais(t, async (req, res) => {
    const morceaux = [];
    for await (const partie of req) morceaux.push(partie);
    recus.push({ autorisation: req.headers.authorization, corps: Buffer.concat(morceaux).toString('utf8') });
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' }).end('data: témoin\n\n');
  });
  assert.equal((await publier('/v1/models')).status, 404);
  assert.equal((await publier(undefined, undefined, cle)).status, 401);
  assert.equal((await publier(undefined, JSON.stringify({ model: 'autre', stream: true }))).status, 400);
  assert.equal((await publier(undefined, 'x'.repeat(513 * 1024))).status, 413);
  assert.equal(appels.length, 0);
  const flux = await publier();
  assert.equal(flux.status, 200);
  assert.equal(await flux.text(), 'data: témoin\n\n');
  assert.equal(appels.length, 1);
  assert.equal(appels[0].url, 'http://127.0.0.1:18081/v1/responses');
  assert.equal(appels[0].options.agent, false);
  assert.deepEqual(recus, [{ autorisation: 'Bearer ' + cle, corps: corpsValide }]);
});

test('le relais refuse les redirections sans en transmettre la cible ou le corps', async (t) => {
  for (const production of [false, true]) {
    const { publier, appels } = await ouvrirRelais(t, (_, res) => {
      res.writeHead(307, { Location: 'https://externe.invalid/' + cle }).end(cle);
    }, { production, env: envProd });
    const reponse = await publier();
    assert.equal(reponse.status, 502);
    assert.equal(reponse.headers.has('location'), false);
    assert.equal(await reponse.text(), '');
    assert.equal(appels.length, 1);
  }
});

test('le relais de production refuse les pièces jointes et conserve le texte et les échanges de fonctions', async (t) => {
  const recus = [];
  const { publier, appels } = await ouvrirRelais(t, async (req, res) => {
    const morceaux = [];
    for await (const partie of req) morceaux.push(partie);
    recus.push(Buffer.concat(morceaux).toString('utf8'));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: témoin\n\n');
  }, { production: true, env: envProd });
  const corps = (input) => JSON.stringify({ model: MODELE_QWEN_LABO, stream: true, input });
  for (const input of [
    [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,test' }] }],
    [{ role: 'user', content: [{ type: 'input_file', file_id: 'file-test' }] }],
    [{ type: 'input_audio', audio_url: 'data:audio/wav;base64,test' }],
    [{ type: 'function_call_output', output: [{ type: 'input_image', image_url: 'test' }] }],
    [{ type: 'custom_tool_call_output', output: [{ type: 'input_video', video_url: 'test' }] }],
    [{ role: 'user', content: 'Texte', attachments: [{ file_id: 'file-test' }] }],
    [{ role: 'user', content: [{ type: 'input_text', text: 'Texte', audio_id: 'audio-test' }] }],
  ]) {
    assert.equal((await publier(undefined, corps(input))).status, 400);
  }
  assert.equal(appels.length, 0);
  const corpsTexte = corps([
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Mention de input_image.' }] },
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Résumé' }] },
    { type: 'function_call', name: 'recherche', call_id: 'call-test', arguments: '{"type":"input_image"}' },
    { type: 'function_call_output', call_id: 'call-test', output: 'Réponse de la fonction' },
    { type: 'custom_tool_call_output', call_id: 'custom-test', output: [{ type: 'input_text', text: 'Texte' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Réponse' }] },
  ]);
  for (const corpsRequete of [corpsValide, corpsTexte]) {
    const reponse = await publier(undefined, corpsRequete);
    assert.equal(reponse.status, 200);
    assert.equal(await reponse.text(), 'data: témoin\n\n');
  }
  assert.equal(appels.length, 2);
  for (const appel of appels) {
    assert.equal(appel.url, 'http://127.0.0.1:8081/v1/responses');
    assert.equal(appel.options.agent, false);
    assert.equal(appel.options.headers.Authorization, 'Bearer ' + cleProd);
  }
  assert.deepEqual(recus, [corpsValide, corpsTexte]);
});

test('le relais de production exige sa clé dans l’environnement', async () => {
  await assert.rejects(demarrerRelaisQwenLabo({
    production: true, env, cleMoteur: cleProd, cleApp,
  }), /Renseigner COREX_PROD_API_KEY/u);
});

test('la fermeture côté client interrompt le flux vers le moteur', { timeout: 5000 }, async (t) => {
  let signalerFermeture;
  const fermetureMoteur = new Promise((ok) => { signalerFermeture = ok; });
  const { publier } = await ouvrirRelais(t, (_, res) => {
    res.once('close', signalerFermeture);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write('data: début\n\n');
  });
  const flux = await publier();
  const lecteur = flux.body.getReader();
  assert.match(new TextDecoder().decode((await lecteur.read()).value), /début/u);
  await lecteur.cancel();
  await fermetureMoteur;
});

test('le relais ferme un flux quand le moteur reste inactif', { timeout: 5000 }, async (t) => {
  const { publier } = await ouvrirRelais(t, (_, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write('data: début\n\n');
  }, { delaiInactiviteMs: 100 });
  const flux = await publier();
  assert.equal(flux.status, 200);
  await assert.rejects(flux.text());
});

test('la faute après un aperçu autorisé coupe le flux sans le présenter comme terminé', async (t) => {
  for (const texteAnticipe of [false, true]) {
    const continuer = Promise.withResolvers();
    const fragment = 'event: response.output_text.delta\ndata: {"delta":"aperçu"}\n\n';
    const { publier } = await ouvrirRelais(t, (_, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: amont\n\n');
    }, { adaptateurPatchLabo: {
      texteAnticipe,
      demande: (demande) => ({ ...demande, max_output_tokens: 32 }),
      async flux(amont, modele, maximum, options) {
        assert.equal(modele, MODELE_QWEN_LABO);
        assert.equal(maximum, 32);
        for await (const _ of amont) { /* Lire l’amont simulé avant le contrôle terminal. */ }
        assert.equal(typeof options?.publierTexte, texteAnticipe ? 'function' : 'undefined');
        await options?.publierTexte(fragment);
        await continuer.promise;
        throw new Error('Résultat terminal de laboratoire incohérent.');
      },
    } });
    if (!texteAnticipe) continuer.resolve();
    const reponse = await publier();
    if (!texteAnticipe) {
      assert.equal(reponse.status, 502);
      assert.equal(await reponse.text(), '');
      continue;
    }
    assert.equal(reponse.status, 200);
    const lecteur = reponse.body.getReader();
    try {
      assert.equal(new TextDecoder().decode((await lecteur.read()).value), fragment);
    } finally { continuer.resolve(); }
    await assert.rejects(lecteur.read());
  }
});

test('le relais de production refuse l’adaptateur apply_patch de laboratoire', async () => {
  await assert.rejects(() => demarrerRelaisQwenLabo({
    production: true,
    env: { COREX_PROD_API_KEY: 'cle-production-factice' },
    cleApp: 'cle-app-factice',
    adaptateurPatchLabo: { texteAnticipe: true, demande: () => assert.fail('Adaptation hors laboratoire.'),
      flux: () => assert.fail('Adaptation hors laboratoire.') },
    ouvrirRequete: () => assert.fail('Aucune connexion de production attendue.'),
  }), /réservé au relais de laboratoire/u);
});
