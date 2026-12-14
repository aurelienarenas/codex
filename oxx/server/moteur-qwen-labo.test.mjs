import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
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
  const publier = (route = '/v1/responses', corps = corpsValide, jeton = cleApp, entetes = []) => fetch(relais.url + route, {
    method: 'POST', headers: new Headers([['Authorization', 'Bearer ' + jeton], ...entetes]), body: corps,
    signal: AbortSignal.timeout(3000),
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

// --- Preuve de budget de laboratoire (option inactive par défaut) ---

const texteFactice = 'Réponse témoin é€ 😀';
const empreinteAttendue = 'sha256:' + createHash('sha256').update(texteFactice, 'utf8').digest('hex');
const correlation = (fil, req) => [['thread-id', fil], ['x-client-request-id', req]];

function trame(type, donnees, fin) {
  return `event: ${type}${fin}data: ${JSON.stringify({ type, ...donnees })}${fin}${fin}`;
}

function sseFactice(mode, id, budget) {
  const fin = mode === 'crlf' ? '\r\n' : mode === 'cr' ? '\r' : '\n';
  const sortie = mode === 'arret' ? 13 : mode === 'excede' ? budget + 1 : budget;
  const reponse = {
    id: mode === 'autreid' ? id + '_autre' : id, object: 'response',
    model: mode === 'modele' ? 'autre-modele' : MODELE_QWEN_LABO,
    status: mode === 'coupe' ? 'incomplete' : 'completed',
    ...(['coupe', 'details'].includes(mode) ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: texteFactice }] }],
    usage: { input_tokens: 9, output_tokens: sortie, total_tokens: 9 + sortie },
  };
  const debut = trame('response.created', { response: { id, model: MODELE_QWEN_LABO, status: 'in_progress' } }, fin)
    + (mode === 'brut' ? `data: ${texteFactice}${fin}${fin}` : '')
    + trame('response.output_text.delta', { delta: texteFactice }, fin);
  let terminal = trame(mode === 'coupe' ? 'response.incomplete' : 'response.completed', { response: reponse }, fin);
  if (mode === 'double') terminal += terminal;
  if (mode === 'incomplet') terminal = terminal.slice(0, -fin.length);
  if (mode === 'suffixe') terminal += 'data: {"type":"response.';
  return { debut, terminal };
}

function moteurPreuve(recus, portes) {
  return async (req, res) => {
    const morceaux = [];
    for await (const partie of req) morceaux.push(partie);
    const brut = Buffer.concat(morceaux).toString('utf8');
    const demande = JSON.parse(brut);
    const [modeComplet, id] = demande.input.split(':');
    const attente = modeComplet.startsWith('attente-');
    const mode = attente ? modeComplet.slice('attente-'.length) : modeComplet;
    const { debut, terminal } = mode.startsWith('n-')
      ? sseNatif(mode.slice(2), id, demande.max_output_tokens) : sseFactice(mode, id, demande.max_output_tokens);
    recus.push({ brut, entetes: { ...req.headers }, envoye: debut + terminal });
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    if (mode === 'interrompu') {
      res.write(debut);
      await pause(20);
      res.destroy();
      return;
    }
    if (mode === 'crlf') {
      // Fragments de 3 octets : coupe les lignes, les CRLF et les caractères UTF-8 multi-octets.
      const octets = Buffer.from(debut + terminal);
      for (let i = 0; i < octets.length; i += 3) {
        res.write(octets.subarray(i, i + 3));
        await new Promise(setImmediate);
      }
      res.end();
      return;
    }
    res.write(debut);
    if (attente) {
      const porte = Promise.withResolvers();
      portes.set(id, porte);
      await porte.promise;
    }
    res.end(terminal);
  };
}

async function ouvrirPreuve(t, preuveBudgetLabo = {}) {
  const recus = [];
  const portes = new Map();
  const preuves = [];
  const options = preuveBudgetLabo === null ? {} : {
    preuveBudgetLabo: { maximum: 48, observer: (preuve) => { preuves.push(preuve); }, ...preuveBudgetLabo },
  };
  const { publier, appels } = await ouvrirRelais(t, moteurPreuve(recus, portes), options);
  const envoyer = (input, entetes = [], budget) => publier(undefined, JSON.stringify({
    model: MODELE_QWEN_LABO, stream: true, input, ...(budget === undefined ? {} : { max_output_tokens: budget }),
  }), cleApp, entetes);
  const attendre = async (nombre) => { while (preuves.length < nombre) await pause(5); };
  return { publier, envoyer, attendre, appels, preuves, recus, portes };
}

function sansDuree(preuve) {
  const { dureeMs, ...reste } = preuve;
  assert.ok(Number.isSafeInteger(dureeMs) && dureeMs >= 0);
  return reste;
}

function sansDonneeBrute(preuves) {
  assert.doesNotMatch(JSON.stringify(preuves), /témoin|😀|cle-factice|Bearer|autre-modele/u);
}

function preuvePositive(fil, req, reponseId, sortie, issue, { statut = 'completed', origine = 'injecte', transmis = 48 } = {}) {
  return {
    version: 1, concluante: true, motif: 'ok', threadId: fil, requeteClientId: req,
    budget: { origine, transmis, maximum: 48 }, issue, statut, reponseId, modele: MODELE_QWEN_LABO,
    usage: { entree: 9, sortie, total: 9 + sortie }, empreinteMessage: empreinteAttendue,
  };
}

test('la preuve de budget reste réservée au laboratoire, sans adaptateur ni configuration invalide', async () => {
  const observer = () => assert.fail('Aucune preuve attendue.');
  const ouvrirRequete = () => assert.fail('Aucune connexion attendue.');
  const adaptateurPatchLabo = { demande: (demande) => demande, flux: async () => '' };
  for (const options of [
    { production: true, env: envProd, preuveBudgetLabo: { maximum: 48, observer } },
    { cleMoteur: cle, adaptateurPatchLabo, preuveBudgetLabo: { maximum: 48, observer } },
    ...[0, -1, 1.5, '48', undefined, 131_073].map((maximum) => ({ cleMoteur: cle, preuveBudgetLabo: { maximum, observer } })),
    { cleMoteur: cle, preuveBudgetLabo: { maximum: 48 } },
    { cleMoteur: cle, preuveBudgetLabo: null },
  ]) {
    await assert.rejects(demarrerRelaisQwenLabo({ cleApp, ouvrirRequete, ...options }),
      /preuve de budget est réservée au relais de laboratoire/u);
  }
});

test('sans option, le relais ne touche ni au budget ni aux identifiants et ne publie rien', async (t) => {
  const { envoyer, recus } = await ouvrirPreuve(t, null);
  const reponse = await envoyer('arret:resp_defaut', correlation('fil-defaut', 'req-defaut'));
  assert.equal(reponse.status, 200);
  assert.equal(await reponse.text(), recus[0].envoye);
  assert.deepEqual(JSON.parse(recus[0].brut), { model: MODELE_QWEN_LABO, stream: true, input: 'arret:resp_defaut' });
  assert.equal(Object.hasOwn(recus[0].entetes, 'thread-id'), false);
  assert.equal(Object.hasOwn(recus[0].entetes, 'x-client-request-id'), false);
});

test('la preuve injecte le maximum absent, garde le budget déclaré exact et refuse les budgets invalides', async (t) => {
  const { publier, envoyer, attendre, appels, preuves, recus } = await ouvrirPreuve(t);
  for (const budget of [0, -3, 49, 1.5, '23', null, true]) {
    assert.equal((await envoyer('arret:resp_refus', correlation('fil-r', 'req-r'), budget)).status, 400);
  }
  assert.equal(appels.length, 0);
  const sans = await envoyer('plein:resp_sans', correlation('fil-sans', 'req-sans'));
  assert.equal(await sans.text(), recus[0].envoye);
  const corpsDeclare = '{"model":"qwen4-35b-a3b",  "stream":true,"input":"arret:resp_dec","max_output_tokens":23}';
  const declare = await publier(undefined, corpsDeclare, cleApp, correlation('fil-dec', 'req-dec'));
  assert.equal(await declare.text(), recus[1].envoye);
  assert.deepEqual(JSON.parse(recus[0].brut),
    { model: MODELE_QWEN_LABO, stream: true, input: 'plein:resp_sans', max_output_tokens: 48 });
  assert.equal(recus[1].brut, corpsDeclare);
  await attendre(2);
  const parFil = (fil) => sansDuree(preuves.find((preuve) => preuve.threadId === fil));
  assert.deepEqual(parFil('fil-sans'), preuvePositive('fil-sans', 'req-sans', 'resp_sans', 48, 'plafond_atteint'));
  assert.deepEqual(parFil('fil-dec'), preuvePositive('fil-dec', 'req-dec', 'resp_dec', 13, 'sous_plafond',
    { origine: 'declare', transmis: 23 }));
  sansDonneeBrute(preuves);
});

test('paire 13/48 et 48/48 completed, troncature native, flux identique et identifiants non transmis', async (t) => {
  const { envoyer, attendre, preuves, recus, appels } = await ouvrirPreuve(t);
  const cas = [
    ['arret', 'fil-13', 'req-13', 13, 'sous_plafond', 'completed'],
    ['plein', 'fil-48', 'req-48', 48, 'plafond_atteint', 'completed'],
    ['coupe', 'fil-coupe', 'req-coupe', 48, 'troncature_native', 'incomplete'],
    ['crlf', 'fil-crlf', 'req-crlf', 48, 'plafond_atteint', 'completed'],
    ['cr', 'fil-cr', 'req-cr', 48, 'plafond_atteint', 'completed'],
  ];
  for (const [index, [mode, fil, req]] of cas.entries()) {
    const reponse = await envoyer(`${mode}:resp_${mode}`, correlation(fil, req));
    assert.equal(reponse.status, 200);
    assert.deepEqual(Buffer.from(await reponse.arrayBuffer()), Buffer.from(recus[index].envoye));
  }
  await attendre(cas.length);
  for (const [mode, fil, req, sortie, issue, statut] of cas) {
    assert.deepEqual(sansDuree(preuves.find((preuve) => preuve.threadId === fil)),
      preuvePositive(fil, req, `resp_${mode}`, sortie, issue, { statut }));
  }
  for (const [index, recu] of recus.entries()) {
    assert.equal(Object.hasOwn(recu.entetes, 'thread-id'), false);
    assert.equal(Object.hasOwn(recu.entetes, 'x-client-request-id'), false);
    assert.equal(recu.entetes.authorization, 'Bearer ' + cle);
    assert.equal(appels[index].options.headers['thread-id'], undefined);
  }
  assert.equal(preuves.length, cas.length);
  sansDonneeBrute(preuves);
});

test('deux requêtes concurrentes alternées produisent chacune sa preuve sans mélange', { timeout: 5000 }, async (t) => {
  const { envoyer, attendre, preuves, recus, portes } = await ouvrirPreuve(t);
  const [reponseA, reponseB] = await Promise.all([
    envoyer('attente-arret:resp_a', correlation('fil-a', 'req-a')),
    envoyer('attente-plein:resp_b', correlation('fil-b', 'req-b')),
  ]);
  while (portes.size < 2) await pause(5);
  portes.get('resp_b').resolve();
  const texteB = await reponseB.text();
  await attendre(1);
  assert.equal(preuves[0].threadId, 'fil-b');
  portes.get('resp_a').resolve();
  const texteA = await reponseA.text();
  await attendre(2);
  const envoye = (id) => recus.find((recu) => recu.brut.includes(id)).envoye;
  assert.equal(texteA, envoye('resp_a'));
  assert.equal(texteB, envoye('resp_b'));
  assert.deepEqual(sansDuree(preuves[0]), preuvePositive('fil-b', 'req-b', 'resp_b', 48, 'plafond_atteint'));
  assert.deepEqual(sansDuree(preuves[1]), preuvePositive('fil-a', 'req-a', 'resp_a', 13, 'sous_plafond'));
  sansDonneeBrute(preuves);
});

test('identifiants absents, invalides ou ambigus laissent la preuve non concluante', async (t) => {
  const { envoyer, attendre, preuves } = await ouvrirPreuve(t);
  const cas = [
    [[], null, null],
    [[['thread-id', 'fil-seul']], 'fil-seul', null],
    [[['x-client-request-id', 'req-seule']], null, 'req-seule'],
    [correlation('fil ok', 'req-1'), null, 'req-1'],
    [correlation('a,b', 'req-2'), null, 'req-2'],
    [correlation('x'.repeat(129), 'req-3'), null, 'req-3'],
    [[['thread-id', 'fil-1'], ['thread-id', 'fil-2'], ['x-client-request-id', 'req-4']], null, 'req-4'],
  ];
  for (const [index, [entetes, fil, req]] of cas.entries()) {
    const reponse = await envoyer('arret:resp_c' + index, entetes);
    assert.equal(reponse.status, 200);
    await reponse.text();
    await attendre(index + 1);
    assert.deepEqual(sansDuree(preuves[index]), {
      ...preuvePositive(fil, req, 'resp_c' + index, 13, 'sous_plafond'), concluante: false, motif: 'correlation_absente',
    });
  }
  sansDonneeBrute(preuves);
});

test('terminal incomplet, dupliqué, incohérent ou trame illisible : aucune preuve positive', async (t) => {
  const { envoyer, attendre, preuves, recus } = await ouvrirPreuve(t);
  const cas = [
    ['incomplet', 'flux_illisible'], ['double', 'terminal_duplique'], ['modele', 'terminal_incoherent'],
    ['details', 'terminal_incoherent'], ['suffixe', 'flux_illisible'],
    ['excede', 'terminal_incoherent'], ['autreid', 'terminal_incoherent'], ['brut', 'flux_illisible'],
  ];
  for (const [index, [mode, motif]] of cas.entries()) {
    const reponse = await envoyer(`${mode}:resp_${mode}`, correlation('fil-' + mode, 'req-' + mode));
    assert.equal(reponse.status, 200);
    assert.equal(await reponse.text(), recus[index].envoye);
    await attendre(index + 1);
    assert.deepEqual(sansDuree(preuves[index]), {
      version: 1, concluante: false, motif, threadId: 'fil-' + mode, requeteClientId: 'req-' + mode,
      budget: { origine: 'injecte', transmis: 48, maximum: 48 }, issue: 'indeterminee', statut: null,
      reponseId: null, modele: null, usage: null, empreinteMessage: null,
    });
  }
  sansDonneeBrute(preuves);
});

// --- Motif natif llama_cpp_stop (opt-in exigerMotifNatif: true) ---

const messageTexte = (texte) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: texte }] });

function sseNatif(nom, id, budget) {
  const limite = { statut: 'incomplete', details: { reason: 'max_output_tokens' }, stop: { type: 'limit', truncated: false }, sortie: budget };
  const contexte = { statut: 'incomplete', details: null, stop: { type: 'limit', truncated: true }, sortie: 28 };
  const scenarios = {
    eos: {},
    word: { stop: { type: 'word', truncated: false }, sortie: 13 },
    limite,
    contexte,
    mixte: { items: [{ type: 'function_call', name: 'outil', call_id: 'c1', arguments: '{}' }, messageTexte(texteFactice)] },
    'item-valide': { items: [{ ...messageTexte(texteFactice), id: 'msg_valide-1' }] },
    'item-raison': { items: [{ type: 'reasoning', id: 'rs_1', summary: [] }, { ...messageTexte(texteFactice), id: 'msg_valide-2' }] },
    'item-invalide': { items: [{ ...messageTexte(texteFactice), id: 'id invalide' }] },
    'item-numerique': { items: [{ ...messageTexte(texteFactice), id: 42 }] },
    'item-duplique': { items: [{ type: 'reasoning', id: 'msg_dup', summary: [] }, { ...messageTexte(texteFactice), id: 'msg_dup' }] },
    'item-mixte': { items: [{ type: 'function_call', id: 'fc_1', name: 'outil', call_id: 'c1', arguments: '{}' },
      { ...messageTexte(texteFactice), id: 'msg_mixte' }] },
    vide: { items: [messageTexte('')] },
    blancs: { items: [messageTexte('   ')] },
    absent: { stop: undefined },
    'stop-nul': { stop: null },
    'type-inconnu': { stop: { type: 'stop', truncated: false } },
    'tronque-texte': { stop: { type: 'eos', truncated: 'false' } },
    'cle-en-trop': { stop: { type: 'eos', truncated: false, n: 1 } },
    'complet-limite': { stop: { type: 'limit', truncated: false } },
    'complet-tronque': { stop: { type: 'eos', truncated: true } },
    'limite-eos': { ...limite, stop: { type: 'eos', truncated: false } },
    'limite-courte': { ...limite, sortie: budget - 1 },
    'limite-tronquee': { ...limite, stop: { type: 'limit', truncated: true } },
    'contexte-non-tronque': { ...contexte, stop: { type: 'limit', truncated: false } },
    'contexte-au-plafond': { ...contexte, sortie: budget },
    'contexte-eos': { ...contexte, stop: { type: 'eos', truncated: true } },
    'autre-raison': { ...limite, details: { reason: 'content_filter' }, sortie: 17 },
    'evenement-contradictoire': { ...contexte, evenement: 'response.completed' },
    excede: { sortie: budget + 1 },
    'stop-precoce': { precoce: true },
    'stop-double': { double: true },
    'stop-evenement': { surEvenement: true },
  };
  assert.ok(Object.hasOwn(scenarios, nom), 'scénario inconnu ' + nom);
  const s = { statut: 'completed', stop: { type: 'eos', truncated: false }, sortie: 17, items: [messageTexte(texteFactice)],
    ...scenarios[nom] };
  const reponse = {
    id, object: 'response', model: MODELE_QWEN_LABO, status: s.statut,
    ...(s.details !== undefined ? { incomplete_details: s.details } : {}),
    output: s.items, usage: { input_tokens: 9, output_tokens: s.sortie, total_tokens: 9 + s.sortie },
    ...(s.stop !== undefined && !s.surEvenement ? { llama_cpp_stop: s.stop } : {}),
  };
  const creee = { id, model: MODELE_QWEN_LABO, status: 'in_progress', ...(s.precoce ? { llama_cpp_stop: s.stop } : {}) };
  const debut = trame('response.created', { response: creee }, '\n')
    + trame('response.output_text.delta', { delta: texteFactice }, '\n');
  const evenement = s.evenement ?? (s.statut === 'completed' ? 'response.completed' : 'response.incomplete');
  let terminal = trame(evenement, { response: reponse, ...(s.surEvenement ? { llama_cpp_stop: s.stop } : {}) }, '\n');
  if (s.double) {
    terminal = terminal.replace('"llama_cpp_stop":', '"llama_cpp_stop":{"type":"limit","truncated":true},"llama_cpp_stop":');
  }
  return { debut, terminal };
}

function preuveStricte(fil, req, reponseId, sortie, issue, statut, motifNatif, finAttestable,
  { origine = 'injecte', transmis = 64, empreinte = empreinteAttendue } = {}) {
  return {
    version: 2, concluante: true, motif: 'ok', threadId: fil, requeteClientId: req,
    budget: { origine, transmis, maximum: 64 }, issue, statut, reponseId, modele: MODELE_QWEN_LABO,
    usage: { entree: 9, sortie, total: 9 + sortie }, empreinteMessage: empreinte, motifNatif, finAttestable,
  };
}

test('exigerMotifNatif est un opt-in exact qui hérite des gardes du laboratoire', async () => {
  const observer = () => assert.fail('Aucune preuve attendue.');
  const ouvrirRequete = () => assert.fail('Aucune connexion attendue.');
  const adaptateurPatchLabo = { demande: (demande) => demande, flux: async () => '' };
  for (const options of [
    { production: true, env: envProd, preuveBudgetLabo: { maximum: 48, observer, exigerMotifNatif: true } },
    { cleMoteur: cle, adaptateurPatchLabo, preuveBudgetLabo: { maximum: 48, observer, exigerMotifNatif: true } },
    { cleMoteur: cle, preuveBudgetLabo: { maximum: 0, observer, exigerMotifNatif: true } },
    { cleMoteur: cle, preuveBudgetLabo: { maximum: 48, exigerMotifNatif: true } },
    ...[false, 'true', 1, null, undefined, {}].map((exigerMotifNatif) => ({
      cleMoteur: cle, preuveBudgetLabo: { maximum: 48, observer, exigerMotifNatif } })),
  ]) {
    await assert.rejects(demarrerRelaisQwenLabo({ cleApp, ouvrirRequete, ...options }),
      /preuve de budget est réservée au relais de laboratoire/u);
  }
});

test('motif natif : EOS 17/32 et word 13/48 attestables, limite 48/48 et contexte 28/64 concluants non attestables', async (t) => {
  const { envoyer, attendre, preuves, recus, appels } = await ouvrirPreuve(t, { maximum: 64, exigerMotifNatif: true });
  assert.equal((await envoyer('n-eos:resp_refus', correlation('fil-r', 'req-r'), 65)).status, 400);
  assert.equal(appels.length, 0);
  const cas = [
    ['eos', 32, preuveStricte('fil-eos', 'req-eos', 'resp_eos', 17, 'sous_plafond', 'completed',
      { type: 'eos', truncated: false }, true, { origine: 'declare', transmis: 32 })],
    ['word', 48, preuveStricte('fil-word', 'req-word', 'resp_word', 13, 'sous_plafond', 'completed',
      { type: 'word', truncated: false }, true, { origine: 'declare', transmis: 48 })],
    ['limite', 48, preuveStricte('fil-limite', 'req-limite', 'resp_limite', 48, 'troncature_native', 'incomplete',
      { type: 'limit', truncated: false }, false, { origine: 'declare', transmis: 48 })],
    ['contexte', undefined, preuveStricte('fil-contexte', 'req-contexte', 'resp_contexte', 28, 'troncature_contexte',
      'incomplete', { type: 'limit', truncated: true }, false)],
    ['contexte-non-tronque', undefined, preuveStricte('fil-contexte-non-tronque', 'req-contexte-non-tronque',
      'resp_contexte-non-tronque', 28, 'troncature_native', 'incomplete', { type: 'limit', truncated: false }, false)],
    ['contexte-au-plafond', undefined, preuveStricte('fil-contexte-au-plafond', 'req-contexte-au-plafond',
      'resp_contexte-au-plafond', 64, 'troncature_contexte', 'incomplete', { type: 'limit', truncated: true }, false)],
    ['limite-tronquee', undefined, preuveStricte('fil-limite-tronquee', 'req-limite-tronquee', 'resp_limite-tronquee',
      64, 'troncature_contexte', 'incomplete', { type: 'limit', truncated: true }, false)],
    ['contexte-eos', undefined, preuveStricte('fil-contexte-eos', 'req-contexte-eos', 'resp_contexte-eos',
      28, 'troncature_contexte', 'incomplete', { type: 'eos', truncated: true }, false)],
    ['mixte', undefined, preuveStricte('fil-mixte', 'req-mixte', 'resp_mixte', 17, 'sous_plafond', 'completed',
      { type: 'eos', truncated: false }, false, { empreinte: null })],
    ['vide', undefined, preuveStricte('fil-vide', 'req-vide', 'resp_vide', 17, 'sous_plafond', 'completed',
      { type: 'eos', truncated: false }, false,
      { empreinte: 'sha256:' + createHash('sha256').update('', 'utf8').digest('hex') })],
    ['blancs', undefined, preuveStricte('fil-blancs', 'req-blancs', 'resp_blancs', 17, 'sous_plafond', 'completed',
      { type: 'eos', truncated: false }, false,
      { empreinte: 'sha256:' + createHash('sha256').update('   ', 'utf8').digest('hex') })],
  ];
  for (const [index, [nom, budget, attendu]] of cas.entries()) {
    const reponse = await envoyer(`n-${nom}:resp_${nom}`, correlation('fil-' + nom, 'req-' + nom), budget);
    assert.equal(reponse.status, 200);
    assert.deepEqual(Buffer.from(await reponse.arrayBuffer()), Buffer.from(recus[index].envoye));
    await attendre(index + 1);
    assert.deepEqual(sansDuree(preuves[index]), attendu, nom);
    assert.ok(Object.isFrozen(preuves[index].motifNatif));
  }
  sansDonneeBrute(preuves);
});

test('motif natif absent, invalide, contradictoire ou ambigu : jamais concluant ni attestable', async (t) => {
  const { envoyer, attendre, preuves, recus } = await ouvrirPreuve(t, { maximum: 64, exigerMotifNatif: true });
  const cas = [
    ['absent', 'motif_natif_absent'],
    ...['stop-nul', 'type-inconnu', 'tronque-texte', 'cle-en-trop'].map((nom) => [nom, 'motif_natif_invalide']),
    ...['complet-limite', 'complet-tronque', 'limite-eos', 'limite-courte', 'autre-raison']
      .map((nom) => [nom, 'motif_natif_incoherent']),
    ...['stop-precoce', 'stop-double', 'stop-evenement'].map((nom) => [nom, 'motif_natif_ambigu']),
    ['evenement-contradictoire', 'terminal_incoherent'],
    ['excede', 'terminal_incoherent'],
  ];
  for (const [index, [nom, motif]] of cas.entries()) {
    const reponse = await envoyer(`n-${nom}:resp_${index}`, correlation('fil-' + nom, 'req-' + nom));
    assert.equal(reponse.status, 200);
    assert.equal(await reponse.text(), recus[index].envoye);
    await attendre(index + 1);
    assert.deepEqual(sansDuree(preuves[index]), {
      version: 2, concluante: false, motif, threadId: 'fil-' + nom, requeteClientId: 'req-' + nom,
      budget: { origine: 'injecte', transmis: 64, maximum: 64 }, issue: 'indeterminee', statut: null,
      reponseId: null, modele: null, usage: null, empreinteMessage: null, motifNatif: null, finAttestable: false,
    }, nom);
  }
  sansDonneeBrute(preuves);
});

test('motif natif valide sans corrélation : exposé mais ni concluant ni attestable', async (t) => {
  const { envoyer, attendre, preuves } = await ouvrirPreuve(t, { maximum: 64, exigerMotifNatif: true });
  await (await envoyer('n-eos:resp_sans', [['thread-id', 'fil-seul']])).text();
  await attendre(1);
  assert.deepEqual(sansDuree(preuves[0]), {
    ...preuveStricte('fil-seul', null, 'resp_sans', 17, 'sous_plafond', 'completed', { type: 'eos', truncated: false }, false),
    concluante: false, motif: 'correlation_absente',
  });
});

test('sans exigerMotifNatif, le chemin ancien ignore le motif natif et garde ses issues', async (t) => {
  const { envoyer, attendre, preuves, recus } = await ouvrirPreuve(t, { maximum: 64 });
  const commun = (nom, sortie) => ({
    version: 1, threadId: 'fil-' + nom, requeteClientId: 'req-' + nom, budget: { origine: 'injecte', transmis: 64, maximum: 64 },
    reponseId: 'resp_' + nom, modele: MODELE_QWEN_LABO, usage: { entree: 9, sortie, total: 9 + sortie },
    empreinteMessage: empreinteAttendue,
  });
  const cas = [
    ['eos', { ...commun('eos', 17), concluante: true, motif: 'ok', issue: 'sous_plafond', statut: 'completed' }],
    ['contexte', { ...commun('contexte', 28), concluante: false, motif: 'issue_indeterminee', issue: 'indeterminee',
      statut: 'incomplete' }],
    ['absent', { ...commun('absent', 17), concluante: true, motif: 'ok', issue: 'sous_plafond', statut: 'completed' }],
    ['stop-precoce', { ...commun('stop-precoce', 17), concluante: true, motif: 'ok', issue: 'sous_plafond',
      statut: 'completed' }],
  ];
  for (const [index, [nom, attendu]] of cas.entries()) {
    const reponse = await envoyer(`n-${nom}:resp_${nom}`, correlation('fil-' + nom, 'req-' + nom));
    assert.equal(await reponse.text(), recus[index].envoye);
    await attendre(index + 1);
    assert.deepEqual(sansDuree(preuves[index]), attendu, nom);
  }
});

const uuidTour = '019b1c2e-7a40-7cc3-8d11-2f4a5b6c7d80';
const uuidAutre = '019b1c2e-7a40-7cc3-8d11-2f4a5b6c7d81';
const metaTour = (fil, tour = uuidTour, racine = tour) => JSON.stringify({
  thread_id: fil, turn_id: tour, root_turn_id: racine, extra: 'ignore',
});

test('tourId : exposé seulement pour un en-tête racine valide, deux tours distincts malgré le même requeteClientId', async (t) => {
  const { envoyer, attendre, preuves, recus } = await ouvrirPreuve(t, { maximum: 64, exigerMotifNatif: true });
  const entetes = (meta) => [...correlation('fil-t', 'req-commun'), ['x-codex-turn-metadata', meta]];
  await (await envoyer('n-eos:resp_t1', entetes(metaTour('fil-t', uuidTour)))).text();
  await (await envoyer('n-eos:resp_t2', entetes(metaTour('fil-t', uuidAutre)))).text();
  await attendre(2);
  const [a, b] = preuves;
  assert.equal(a.tourId, uuidTour);
  assert.equal(b.tourId, uuidAutre);
  assert.equal(a.requeteClientId, 'req-commun');
  assert.equal(b.requeteClientId, 'req-commun');
  assert.deepEqual(sansDuree(a), {
    ...preuveStricte('fil-t', 'req-commun', 'resp_t1', 17, 'sous_plafond', 'completed',
      { type: 'eos', truncated: false }, true), tourId: uuidTour,
  });
  for (const recu of recus) assert.equal(Object.hasOwn(recu.entetes, 'x-codex-turn-metadata'), false);
  assert.doesNotMatch(JSON.stringify(preuves), /ignore/u);
});

test('tourId : absent, invalide, mismatch, sous-agent ou multiple laissent la shape ancienne sans tourId', async (t) => {
  const { envoyer, attendre, preuves } = await ouvrirPreuve(t, { maximum: 64, exigerMotifNatif: true });
  const base = correlation('fil-t', 'req-t');
  const cas = [
    [base],
    [[...base, ['x-codex-turn-metadata', '{pas du json']]],
    [[...base, ['x-codex-turn-metadata', '[]']]],
    [[...base, ['x-codex-turn-metadata', 'null']]],
    [[...base, ['x-codex-turn-metadata', metaTour('fil-autre')]]],
    [[...base, ['x-codex-turn-metadata', metaTour('fil-t', 'pas-un-uuid')]]],
    [[...base, ['x-codex-turn-metadata', metaTour('fil-t', uuidTour, uuidAutre)]]],
    [[...base, ['x-codex-turn-metadata', JSON.stringify({ thread_id: 'fil-t', turn_id: uuidTour })]]],
    [[...base, ['x-codex-turn-metadata', metaTour('fil-t', uuidTour), ], ['x-codex-turn-metadata', metaTour('fil-t')]]],
    [[...base, ['x-codex-turn-metadata', JSON.stringify({ thread_id: 'fil-t', turn_id: uuidTour, root_turn_id: uuidTour, pad: 'x'.repeat(5000) })]]],
    [[['thread-id', 'fil ko'], ['x-client-request-id', 'req-t'], ['x-codex-turn-metadata', metaTour('fil ko')]]],
  ];
  for (const [index, [entetes]] of cas.entries()) {
    await (await envoyer('n-eos:resp_' + index, entetes)).text();
    await attendre(index + 1);
    assert.equal(Object.hasOwn(preuves[index], 'tourId'), false, 'cas ' + index);
    assert.equal(preuves[index].version, 2);
    assert.equal(preuves[index].reponseId, 'resp_' + index);
  }
});

test('itemIdNatif : exposé seulement pour un message unique à id permis et unique, sinon shape historique', async (t) => {
  const { envoyer, attendre, preuves } = await ouvrirPreuve(t, { maximum: 64, exigerMotifNatif: true });
  const cas = [
    ['item-valide', 'msg_valide-1', true], ['item-raison', 'msg_valide-2', true],
    ['eos', undefined, true], ['item-invalide', undefined, true], ['item-numerique', undefined, true],
    ['item-duplique', undefined, true], ['item-mixte', undefined, false],
  ];
  for (const [index, [nom, id, attestable]] of cas.entries()) {
    await (await envoyer(`n-${nom}:resp_${index}`, correlation('fil-' + nom, 'req-' + nom))).text();
    await attendre(index + 1);
    const preuve = preuves[index];
    assert.equal(Object.hasOwn(preuve, 'itemIdNatif'), id !== undefined, nom);
    if (id !== undefined) assert.equal(preuve.itemIdNatif, id, nom);
    assert.equal(preuve.finAttestable, attestable, nom);
    assert.equal(preuve.version, 2);
  }
  // Shape historique sans id inchangée.
  assert.deepEqual(sansDuree(preuves[2]),
    preuveStricte('fil-eos', 'req-eos', 'resp_2', 17, 'sous_plafond', 'completed', { type: 'eos', truncated: false }, true));
  assert.equal(preuves[6].empreinteMessage, null);
});

test('itemIdNatif : même x-client-request-id, deux tours à item différent ; absent sans exigerMotifNatif', async (t) => {
  const strict = await ouvrirPreuve(t, { maximum: 64, exigerMotifNatif: true });
  const entetes = (meta) => [...correlation('fil-i', 'req-commun'), ['x-codex-turn-metadata', meta]];
  await (await strict.envoyer('n-item-valide:resp_i1', entetes(metaTour('fil-i', uuidTour)))).text();
  await (await strict.envoyer('n-item-raison:resp_i2', entetes(metaTour('fil-i', uuidAutre)))).text();
  await strict.attendre(2);
  const [a, b] = strict.preuves;
  assert.equal(a.requeteClientId, b.requeteClientId);
  assert.deepEqual([a.tourId, a.itemIdNatif], [uuidTour, 'msg_valide-1']);
  assert.deepEqual([b.tourId, b.itemIdNatif], [uuidAutre, 'msg_valide-2']);
  const ancien = await ouvrirPreuve(t, { maximum: 64 });
  await (await ancien.envoyer('n-item-valide:resp_i3', correlation('fil-i', 'req-i'))).text();
  await ancien.attendre(1);
  assert.equal(Object.hasOwn(ancien.preuves[0], 'itemIdNatif'), false);
  assert.equal(ancien.preuves[0].version, 1);
});

test('tourId : jamais exposé sans exigerMotifNatif', async (t) => {
  const { envoyer, attendre, preuves } = await ouvrirPreuve(t, { maximum: 64 });
  await (await envoyer('n-eos:resp_v1', [...correlation('fil-t', 'req-t'),
    ['x-codex-turn-metadata', metaTour('fil-t')]])).text();
  await attendre(1);
  assert.equal(Object.hasOwn(preuves[0], 'tourId'), false);
  assert.equal(preuves[0].version, 1);
});

test('un flux interrompu ne publie rien et un observateur fautif ne touche pas au flux', { timeout: 5000 }, async (t) => {
  const { envoyer, preuves } = await ouvrirPreuve(t);
  const interrompu = await envoyer('interrompu:resp_i', correlation('fil-i', 'req-i'));
  await assert.rejects(interrompu.text());
  await pause(100);
  assert.equal(preuves.length, 0);
  for (const observer of [() => { throw new Error('Observateur fautif.'); }, () => Promise.reject(new Error('Rejet.'))]) {
    const fautif = await ouvrirPreuve(t, { observer });
    const reponse = await fautif.envoyer('plein:resp_f', correlation('fil-f', 'req-f'));
    assert.equal(reponse.status, 200);
    assert.equal(await reponse.text(), fautif.recus[0].envoye);
  }
});
