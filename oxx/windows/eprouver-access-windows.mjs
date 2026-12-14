import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as attendre } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const [programme, artefacts, openssl, ...extra] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
assert.ok(!extra.length && [programme, artefacts, openssl].every((chemin) => isAbsolute(chemin ?? '')),
  'Indiquer les chemins absolus du client recompilé, des artefacts et d’OpenSSL.');
const depot = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
const parent = await realpath(artefacts);
const versParent = relative(depot, parent);
assert.ok(isAbsolute(versParent) || versParent === '..' || versParent.startsWith('..' + sep));
const debut = performance.now();
const dossier = await mkdtemp(join(parent, 'oxx-access-https-'));
const cle = join(dossier, 'boucle.key');
const certificat = join(dossier, 'boucle.crt');
execFileSync(openssl, ['req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
  '-subj', '/CN=OXX HTTPS loopback fixture', '-addext', 'subjectAltName=IP:127.0.0.1',
  '-keyout', cle, '-out', certificat], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
const tls = { key: await readFile(cle), cert: await readFile(certificat) };
await unlink(cle);
const spki = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' });
const empreinte = createHash('sha256').update(spki).digest('base64');
const jeton = ['cpu', 'access', randomBytes(24).toString('base64url')].join('.');
// Jeton de service synthétique, régénéré à chaque épreuve, jamais écrit sur disque.
// Deux formats Cloudflare documentés : cfast_ + 48 alphanumériques (témoin principal) et ancien 64 hexadécimaux.
function alphanumerique(n) {
  let texte = '';
  while (texte.length < n) texte += randomBytes(n).toString('base64').replace(/[^A-Za-z0-9]/gu, '');
  return texte.slice(0, n);
}
const serviceId = randomBytes(16).toString('hex') + '.access';
const serviceSecretCfast = 'cfast_' + alphanumerique(48);
const serviceSecretHex = randomBytes(32).toString('hex');
assert.ok(/^cfast_[A-Za-z0-9]{48}$/u.test(serviceSecretCfast) && serviceSecretCfast.length === 54);
let serviceSecret = serviceSecretCfast;
let modeService = false;
const entetesService = ['cf-access-client-id', 'cf-access-client-secret'];
const attendues = new Set(['/', '/accueil', '/substitution', '/relais', '/fin']);
const positives = new Map();
let preuve = Promise.withResolvers();
const sansAccess = Promise.withResolvers();
const logoutCanonique = '/cdn-cgi/access/logout';
const logoutAlternatif = '/CDN-CGI/Access/Logout/';
let cheminLogout = logoutCanonique;
let retourPrevu = '/apres-logout';
let logoutAlternatifSansJeton = 0;
let retourAlternatifSansJeton = 0;
let erreurHttp;
let autreOrigine;
let requetesHorsOrigine = 0;
let requetesOxx = 0;
let logoutSansJeton = 0;
let retourSansJeton = 0;
const autre = createServer(tls, (_entree, sortie) => { requetesHorsOrigine++; sortie.writeHead(204).end(); });
const oxx = createServer(tls, (entree, sortie) => {
  try {
    requetesOxx++;
    const chemin = entree.url;
    if (chemin === '/sans-access') {
      assert.equal(Object.hasOwn(entree.headers, 'cf-access-token'), false);
      assert.ok(entetesService.every((nom) => !Object.hasOwn(entree.headers, nom)));
      sortie.writeHead(204).end();
      sansAccess.resolve();
      return;
    }
    if (chemin === logoutCanonique || chemin === logoutAlternatif || chemin === '/apres-logout' || chemin === '/apres-logout-alt') {
      assert.equal(Object.hasOwn(entree.headers, 'cf-access-token'), false, 'Jeton Access transmis à la déconnexion ou à son retour.');
      assert.ok(entetesService.every((nom) => !Object.hasOwn(entree.headers, nom)), 'Jeton de service transmis à la déconnexion.');
      assert.equal(Object.hasOwn(entree.headers, 'cookie'), false);
      if (chemin === logoutCanonique || chemin === logoutAlternatif) {
        assert.equal(chemin, cheminLogout);
        if (chemin === logoutCanonique) logoutSansJeton++; else logoutAlternatifSansJeton++;
        sortie.writeHead(302, { location: retourPrevu }).end();
      } else {
        assert.equal(chemin, retourPrevu);
        if (chemin === '/apres-logout') retourSansJeton++; else retourAlternatifSansJeton++;
        sortie.writeHead(204).end();
        preuve.resolve();
      }
      return;
    }
    if (!attendues.has(chemin)) { sortie.writeHead(404).end(); return; }
    if (modeService) {
      assert.equal(Object.hasOwn(entree.headers, 'cf-access-token'), false, 'Jeton humain mêlé au jeton de service.');
      assert.ok(entree.headers['cf-access-client-id'] === serviceId && entree.headers['cf-access-client-secret'] === serviceSecret,
        'Jeton de service absent ou substitué.');
    } else {
      assert.ok(entree.headers['cf-access-token'] === jeton, 'Jeton Access absent ou différent du témoin.');
      assert.ok(entetesService.every((nom) => !Object.hasOwn(entree.headers, nom)), 'En-tête de service inattendu.');
    }
    assert.equal(Object.hasOwn(entree.headers, 'cookie'), false);
    positives.set(chemin, (positives.get(chemin) ?? 0) + 1);
    if (chemin === '/') { sortie.writeHead(302, { location: '/accueil' }).end(); return; }
    if (chemin === '/accueil') {
      sortie.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><meta charset="utf-8">
        <title>OXX Access local</title><script>
        (async () => {
          await fetch('/substitution', { headers: { 'CF-Access-Token': 'valeur.contenu.non-fiable',
            'CF-Access-Client-Id': 'contenu-non-fiable.access', 'CF-Access-Client-Secret': 'contenu-non-fiable' } });
          await fetch('/relais').catch(() => {});
          await fetch('/fin');
          location.href = ${JSON.stringify(autreOrigine + '/navigation')};
          setTimeout(() => location.assign(${JSON.stringify(cheminLogout)}), 100);
        })();
        </script>`);
      return;
    }
    if (chemin === '/relais') { sortie.writeHead(302, { location: autreOrigine + '/redirection' }).end(); return; }
    sortie.writeHead(204).end();
  } catch (erreur) {
    erreurHttp = erreur;
    sortie.writeHead(403).end();
    preuve.resolve();
    sansAccess.resolve();
  }
});

async function ecouter(serveur) {
  const ouvert = once(serveur, 'listening');
  serveur.listen(0, '127.0.0.1');
  await ouvert;
  return 'https://127.0.0.1:' + serveur.address().port;
}

async function eprouver(args, condition, epingler = true, secrets = { OXX_ACCESS_TOKEN: jeton }) {
  const environnement = Object.fromEntries(Object.entries(process.env)
    .filter(([nom]) => !/^WEBVIEW2_|^OXX_ACCESS_(TOKEN|CLIENT_ID|CLIENT_SECRET)$/iu.test(nom)));
  // La confiance TLS de cette fixture est limitée à sa clé épinglée, dans ce WebView2 seulement.
  const client = spawn(programme, args, { stdio: 'ignore', env: { ...environnement, ...secrets,
    ...(epingler && { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--ignore-certificate-errors-spki-list=' + empreinte }) } });
  const ferme = once(client, 'close');
  const pwsh = join(process.env.WINDIR, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const atteint = await Promise.race([condition.then(() => true), ferme.then(() => false), attendre(8000, false, { ref: false })]);
    assert.ok(atteint, 'La preuve HTTPS n’a pas abouti.');
    assert.ifError(erreurHttp);
    await attendre(400);
  } finally {
    if (client.exitCode === null && client.signalCode === null && client.pid) {
      const limite = setTimeout(() => client.kill(), 6000);
      try {
        execFileSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command', '[void](Get-Process -Id ' + client.pid + ').CloseMainWindow()'],
          { windowsHide: true, timeout: 4000, env: environnement });
        assert.deepEqual(await ferme, [0, null]);
      } finally { clearTimeout(limite); if (client.exitCode === null && client.signalCode === null) client.kill(); }
    }
  }
}

try {
  autreOrigine = await ecouter(autre);
  const origine = await ecouter(oxx);
  await eprouver(['--access-origine', origine], preuve.promise);
  assert.deepEqual([...positives.keys()], [...attendues]);
  assert.ok([...positives.values()].every((nombre) => nombre === 1));
  assert.deepEqual([logoutSansJeton, retourSansJeton], [1, 1]);
  // Cas indépendant : chemin équivalent (casse différente + slash terminal unique), même origine exacte.
  positives.clear();
  preuve = Promise.withResolvers();
  cheminLogout = logoutAlternatif;
  retourPrevu = '/apres-logout-alt';
  await eprouver(['--access-origine', origine], preuve.promise);
  assert.deepEqual([...positives.keys()], [...attendues]);
  assert.ok([...positives.values()].every((nombre) => nombre === 1));
  assert.deepEqual([logoutAlternatifSansJeton, retourAlternatifSansJeton], [1, 1]);
  assert.deepEqual([logoutSansJeton, retourSansJeton], [1, 1]);
  await eprouver([origine + '/sans-access'], sansAccess.promise);
  const avantTLSInconnu = requetesOxx;
  await eprouver(['--access-origine', origine], once(oxx, 'tlsClientError'), false);
  assert.equal(requetesOxx, avantTLSInconnu, 'Aucune requête HTTP ne doit atteindre le serveur TLS non approuvé.');
  assert.equal(requetesHorsOrigine, 0);

  // Mode agent : jeton de service exclusif, mêmes garanties d’origine, de substitution et de déconnexion.
  const service = { OXX_ACCESS_CLIENT_ID: serviceId, OXX_ACCESS_CLIENT_SECRET: serviceSecret };
  modeService = true;
  positives.clear();
  preuve = Promise.withResolvers();
  cheminLogout = logoutCanonique;
  retourPrevu = '/apres-logout';
  await eprouver(['--access-service-origine', origine], preuve.promise, true, service);
  assert.deepEqual([...positives.keys()], [...attendues]);
  assert.ok([...positives.values()].every((nombre) => nombre === 1));
  assert.deepEqual([logoutSansJeton, retourSansJeton], [2, 2]);
  // Même parcours avec l’ancien format hexadécimal de 64 caractères.
  serviceSecret = serviceSecretHex;
  positives.clear();
  preuve = Promise.withResolvers();
  await eprouver(['--access-service-origine', origine], preuve.promise, true,
    { ...service, OXX_ACCESS_CLIENT_SECRET: serviceSecretHex });
  assert.deepEqual([...positives.keys()], [...attendues]);
  assert.ok([...positives.values()].every((nombre) => nombre === 1));
  assert.deepEqual([logoutSansJeton, retourSansJeton], [3, 3]);
  serviceSecret = serviceSecretCfast;
  // Formats et longueurs refusés localement : aucune requête.
  const corpsCfast = serviceSecretCfast.slice('cfast_'.length);
  const secretsMalformes = [
    'cfast_' + corpsCfast.slice(0, 47), 'cfast_' + corpsCfast + 'a', 'cfast_' + corpsCfast.slice(0, 47) + '_',
    'cfast_' + corpsCfast.slice(0, 47) + '-', 'CFAST_' + corpsCfast, 'cfast-' + corpsCfast, 'cfast' + corpsCfast + 'a',
    corpsCfast, serviceSecretHex.slice(0, 63), serviceSecretHex + '0', 'g' + serviceSecretHex.slice(1), 'a'.repeat(32),
  ];
  // Refus locaux sans aucune requête : mélange humain/service, secret manquant, format invalide, origine HTTP.
  const refus = [
    [['--access-service-origine', origine], { ...service, OXX_ACCESS_TOKEN: jeton }],
    [['--access-service-origine', origine], { OXX_ACCESS_CLIENT_ID: serviceId }],
    [['--access-service-origine', origine], { ...service, OXX_ACCESS_CLIENT_SECRET: serviceSecret + '!' }],
    ...secretsMalformes.map((secret) => [['--access-service-origine', origine], { ...service, OXX_ACCESS_CLIENT_SECRET: secret }]),
    [['--access-service-origine', origine.replace('https:', 'http:')], service],
    [['--access-origine', origine], { ...service, OXX_ACCESS_TOKEN: jeton }],
  ];
  for (const [args, secrets] of refus) {
    const avant = requetesOxx;
    await eprouver(args, attendre(2500), true, secrets);
    assert.equal(requetesOxx, avant, 'Requête émise malgré un refus local : ' + args[0]);
  }
  const avantTLSService = requetesOxx;
  await eprouver(['--access-service-origine', origine], once(oxx, 'tlsClientError'), false, service);
  assert.equal(requetesOxx, avantTLSService, 'Jeton de service émis sous TLS non approuvé.');
  assert.equal(requetesHorsOrigine, 0);
  modeService = false;

  const bilan = { service: { requetes: positives.size, formatsAcceptes: ['cfast_ + 48 alphanumériques', '64 hexadécimaux'],
    refusFormat: secretsMalformes.length, refusLocaux: refus.length, tlsNonApprouveSansRequeteHttp: true }, tlsLoopbackEpingle: true, tlsNonApprouveSansRequeteHttp: true, requetesAccess: 2 * positives.size, sansOptionSansJeton: 1,
    substitutionsDuContenuBloquees: 2, requetesHorsOrigine, logoutSansJeton, retourSansJeton,
    logoutAlternatifSansJeton, retourAlternatifSansJeton, cookies: 0,
    secondes: (performance.now() - debut) / 1000 };
  await writeFile(join(dossier, 'bilan-access-windows.json'), JSON.stringify(bilan) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(bilan));
} finally {
  for (const serveur of [oxx, autre]) { serveur.closeAllConnections(); serveur.close(); }
}
