import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, sign, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:https';
import { isAbsolute, join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { creerPasserelle } from './passerelle.mjs';
import { creerVerificationAccess } from '../server/acces-cloudflare.mjs';
import { creerAuthentification } from '../server/authentification.mjs';
import { demarrerPontLoopback } from '../server/pont-loopback.mjs';
import { chargerRessourcesWeb } from '../server/ressources-web.mjs';

const [artefacts, openssl, ...extra] = process.argv.slice(2);
const optionsExtra = new Map();
for (let i = 0; i < extra.length; i += 2) {
  assert.ok(['--web-cli', '--windows-exe'].includes(extra[i]) && !optionsExtra.has(extra[i]) && isAbsolute(extra[i + 1] ?? ''),
    'Option inconnue, répétée ou sans chemin absolu : ' + extra[i]);
  optionsExtra.set(extra[i], extra[i + 1]);
}
assert.ok(extra.length % 2 === 0 && [artefacts, openssl].every((chemin) => isAbsolute(chemin ?? '')) &&
  (!optionsExtra.has('--web-cli') || /\.[cm]?js$/u.test(optionsExtra.get('--web-cli'))) &&
  (!optionsExtra.has('--windows-exe') || (process.platform === 'win32' && /\.exe$/iu.test(optionsExtra.get('--windows-exe')))),
  'Indiquer les chemins absolus du dossier d’artefacts existant et d’OpenSSL, puis éventuellement --web-cli CHEMIN_ABSOLU et --windows-exe CHEMIN_ABSOLU.');
const webCli = optionsExtra.get('--web-cli');
const windowsExe = optionsExtra.has('--windows-exe') ? await realpath(optionsExtra.get('--windows-exe')) : undefined;
const depot = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
const parent = await realpath(artefacts);
const versParent = relative(depot, parent);
assert.ok(isAbsolute(versParent) || versParent === '..' || versParent.startsWith('..' + sep));
const debut = performance.now();
const dossier = await mkdtemp(join(parent, 'oxx-access-cli-'));
const cleTls = join(dossier, 'boucle.key');
const certificat = join(dossier, 'boucle.crt');
const configTls = join(dossier, 'boucle.cnf');
await writeFile(configTls, '[req]\nprompt=no\ndistinguished_name=nom\nx509_extensions=extensions\n' +
  '[nom]\nCN=OXX CLI loopback fixture\n[extensions]\nbasicConstraints=critical,CA:TRUE\n' +
  'keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign\nsubjectAltName=IP:127.0.0.1\n');
execFileSync(openssl, ['req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
  '-config', configTls, '-keyout', cleTls, '-out', certificat],
  { stdio: 'ignore', windowsHide: true, timeout: 5000 });
const tls = { key: await readFile(cleTls), cert: await readFile(certificat) };
await unlink(cleTls);

const emetteur = 'https://exemple.cloudflareaccess.com';
const audience = 'a'.repeat(64);
const email = 'compte@example.invalid';
const identifiant = 'compte-synthetique';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'cle-labo', use: 'sig', alg: 'RS256' };
const encoder = (valeur) => Buffer.from(JSON.stringify(valeur)).toString('base64url');
function emettreJwt(modifications = {}) {
  const charge = { iss: emetteur, aud: [audience], exp: Math.floor(Date.now() / 1000) + 60,
    type: 'app', email, sub: 'sujet-labo', ...modifications };
  const corps = encoder({ alg: 'RS256', kid: jwk.kid }) + '.' + encoder(charge);
  return corps + '.' + sign('RSA-SHA256', Buffer.from(corps), privateKey).toString('base64url');
}
const valide = emettreJwt();
const expire = emettreJwt({ exp: 1 });
const autreAudience = emettreJwt({ aud: ['b'.repeat(64)] });
const fil = { projet: 'projet-labo', session: 'fil-labo', epoque: 'epoque-labo' };
const texte = 'Finale synthétique conservée.';
let erreurRelais;
let tours = 0;
let portPasserelle;
let origineHttps;
let pont;
let passerelle;
let appelsCles = 0;
let jetonEnCours;
const versEdge = [];
const versPont = [];
const erreursTls = [];

// Banc Web (facultatif) : deux comptes synthétiques et un troisième JWT valide mais absent de la liste.
const emailB = 'autre-compte@example.invalid';
const emailC = 'troisieme-compte@example.invalid';
const identifiantB = 'compte-synthetique-b';
const filB = { projet: 'projet-labo-b', session: 'fil-labo-b', epoque: 'epoque-labo-b' };
const texteB = 'Finale synthétique du second compte.';
const jetonsWeb = new Set();
let modeWeb = false;
const ressourcesWeb = webCli || windowsExe ? await chargerRessourcesWeb() : undefined;

function aucunIdentifiantOxx(entetes) {
  for (const nom of ['authorization', 'cookie', 'set-cookie', 'proxy-authorization']) {
    assert.ok(!Object.hasOwn(entetes, nom), 'En-tête inattendu : ' + nom);
  }
}

const edge = createServer(tls, async (entree, sortie) => {
  try {
    assert.ok(entree.headers.host === new URL(origineHttps).host);
    let jwt;
    let headers;
    if (modeWeb) {
      // Cookie signé CF_Authorization simulé : accepté ici, supprimé avant relais, jamais renvoyé.
      const { cookie, ...reste } = entree.headers;
      for (const nom of ['authorization', 'proxy-authorization', 'cf-access-token', 'cf-access-jwt-assertion']) {
        assert.ok(!Object.hasOwn(reste, nom), 'En-tête inattendu : ' + nom);
      }
      const paires = String(cookie ?? '').split(/;\s*/u).filter(Boolean);
      assert.ok(paires.length === 1 && paires[0].startsWith('CF_Authorization='), 'Seul CF_Authorization est attendu.');
      jwt = paires[0].slice('CF_Authorization='.length);
      assert.ok(jetonsWeb.has(jwt), 'Le cookie du bord doit porter un JWT synthétique prévu.');
      headers = reste;
    } else {
      aucunIdentifiantOxx(entree.headers);
      ({ 'cf-access-token': jwt, ...headers } = entree.headers);
      assert.ok(jwt === jetonEnCours, 'Le bord TLS doit recevoir uniquement le JWT Access prévu.');
      assert.ok(!Object.hasOwn(headers, 'cf-access-jwt-assertion'));
    }
    const releve = { route: entree.method + ' ' + entree.url };
    versEdge.push(releve);
    // Fixture de bord TLS : la passerelle et le pont restent seuls à vérifier le JWT.
    const appel = request({ hostname: '127.0.0.1', port: portPasserelle, method: entree.method, path: entree.url,
      headers: { ...headers, 'cf-access-jwt-assertion': jwt }, agent: false, signal: AbortSignal.timeout(3000) });
    const amont = once(appel, 'response');
    entree.pipe(appel);
    const [reponse] = await amont;
    aucunIdentifiantOxx(reponse.headers);
    assert.ok(!Object.hasOwn(reponse.headers, 'cf-access-jwt-assertion') && !Object.hasOwn(reponse.headers, 'cf-access-token'));
    releve.statut = reponse.statusCode;
    sortie.writeHead(reponse.statusCode, reponse.headers);
    await pipeline(reponse, sortie);
  } catch (erreur) {
    erreurRelais = erreur;
    if (!sortie.headersSent) sortie.writeHead(502);
    sortie.end();
  }
});
edge.on('tlsClientError', (erreur) => erreursTls.push(erreur.code));

async function ecouter(serveur) {
  const pret = once(serveur, 'listening');
  serveur.listen(0, '127.0.0.1');
  await pret;
  return serveur.address().port;
}

async function lancerCli(args, jeton, entree = '', ajouterCertificat = true) {
  jetonEnCours = jeton;
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([nom]) => /^(path|systemroot|windir|comspec|pathext|temp|tmp)$/iu.test(nom)));
  Object.assign(env, { OXX_ACCESS_TOKEN: jeton, ...(ajouterCertificat && { NODE_EXTRA_CA_CERTS: certificat }) });
  const script = fileURLToPath(new URL('../cli/oxx.mjs', import.meta.url));
  const enfant = spawn(process.execPath, [script, ...args, '--url', origineHttps, '--access-origine', origineHttps,
    '--delai-ms', '3000'], { cwd: dossier, env, windowsHide: true });
  const fin = once(enfant, 'close');
  const alarme = setTimeout(() => enfant.kill(), 8000);
  let stdout = '';
  let stderr = '';
  enfant.stdout.setEncoding('utf8').on('data', (data) => { stdout += data; });
  enfant.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
  enfant.stdin.on('error', () => {});
  enfant.stdin.end(entree);
  try {
    const [code, signal] = await fin;
    assert.equal(signal, null);
    assert.ok(!stdout.includes(jeton) && !stderr.includes(jeton), 'Un secret figure dans une sortie de la CLI.');
    assert.ifError(erreurRelais);
    return { code, stderr, lignes: stdout.trim().split('\n').filter(Boolean).map((ligne) => JSON.parse(ligne)) };
  } finally { clearTimeout(alarme); }
}

try {
  origineHttps = 'https://127.0.0.1:' + await ecouter(edge);
  const chargerCles = async (url) => {
    assert.equal(url.href, emetteur + '/cdn-cgi/access/certs');
    appelsCles++;
    return { keys: [jwk] };
  };
  const authentification = await creerAuthentification({ comptes: [
    { identifiant, secret: 'secret-synthetique-inutilise', projets: [fil.projet] },
    ...(webCli ? [{ identifiant: identifiantB, secret: 'secret-synthetique-inutilise-b', projets: [filB.projet] }] : []),
  ] });
  function tourInterdit() { tours++; assert.fail('Tour interdit dans cette épreuve de lecture.'); }
  pont = await demarrerPontLoopback({ origineHttps, authentification, envoyer: tourInterdit,
    ...(ressourcesWeb && { ressourcesDemo: ressourcesWeb }),
    tours: { demarrer: tourInterdit, interrompre: tourInterdit }, accesCloudflare: {
      verifier: creerVerificationAccess({ emetteur, audience, chargerCles }),
      comptes: [{ email, identifiant, projets: [fil.projet] },
        ...(webCli ? [{ email: emailB, identifiant: identifiantB, projets: [filB.projet] }] : [])],
    } });
  pont.ouvrirSession(fil).recevoir({ method: 'item/completed', params: { threadId: fil.session, turnId: 'tour-historique',
    item: { id: 'message-historique', type: 'agentMessage', text: texte } } }, fil.epoque);
  if (webCli) {
    pont.ouvrirSession(filB).recevoir({ method: 'item/completed', params: { threadId: filB.session, turnId: 'tour-historique-b',
      item: { id: 'message-historique-b', type: 'agentMessage', text: texteB } } }, filB.epoque);
  }
  const urlPont = new URL(pont.url);
  assert.equal(urlPont.hostname, '127.0.0.1');
  passerelle = creerPasserelle({ origineHttps, emetteur, audience, chargerCles, delaiMs: 3000,
    appelerAmont(options, recevoir) {
      assert.deepEqual([options.hostname, options.port, options.agent], ['127.0.0.1', 8507, false]);
      aucunIdentifiantOxx(options.headers);
      assert.ok(modeWeb ? jetonsWeb.has(options.headers['cf-access-jwt-assertion'])
        : options.headers['cf-access-jwt-assertion'] === valide);
      assert.ok(!Object.hasOwn(options.headers, 'cookie'), 'Le cookie doit être supprimé avant le relais.');
      assert.ok(!Object.hasOwn(options.headers, 'cf-access-token'));
      versPont.push({ route: options.method + ' ' + options.path });
      return request({ ...options, port: Number(urlPont.port) }, (reponse) => {
        try { aucunIdentifiantOxx(reponse.headers); }
        catch (erreur) { erreurRelais = erreur; reponse.destroy(erreur); }
        recevoir(reponse);
      });
    } });
  portPasserelle = await ecouter(passerelle);

  const cible = ['journal', '--projet', fil.projet, '--session', fil.session];
  const commandes = [['connexion'], ['sessions'], cible, ['renouveler'], ['sessions'], cible, ['deconnexion']];
  const session = await lancerCli(['session'], valide, commandes.map((commande) => JSON.stringify(commande)).join('\n'));
  assert.equal(session.code, 0, JSON.stringify({ diagnosticCli: session.stderr, versEdge, versPont, erreursTls }));
  assert.equal(session.stderr, '');
  assert.equal(session.lignes.length, commandes.length);
  const [connexion, catalogueAvant, avant, renouvellement, catalogueApres, apres, deconnexion] = session.lignes;
  assert.deepEqual([connexion, renouvellement, deconnexion], [
    { verdict: 'connexion' }, { verdict: 'renouveler' }, { verdict: 'deconnexion', portee: 'locale' },
  ]);
  assert.deepEqual(catalogueAvant.sessions.map(({ projet, session }) => ({ projet, session })),
    [{ projet: fil.projet, session: fil.session }]);
  assert.deepEqual(catalogueApres, catalogueAvant);
  assert.equal(avant.epoque, fil.epoque);
  assert.deepEqual(avant.elements.map((element) => element.texte), [texte]);
  assert.deepEqual(apres, avant);

  for (const jeton of [expire, autreAudience]) {
    const resultat = await lancerCli(cible, jeton);
    assert.equal(resultat.code, 1);
    assert.deepEqual(resultat.lignes, []);
    assert.match(resultat.stderr, /HTTP 403 \(acces_interdit\)/u);
  }
  const avantTLSInconnu = versEdge.length;
  assert.equal((await lancerCli(cible, valide, '', false)).code, 1);
  assert.equal(versEdge.length, avantTLSInconnu);

  const journal = 'GET /journal?' + new URLSearchParams({ projet: fil.projet, session: fil.session });
  const routes = ['GET /configuration', 'POST /auth/renouveler', 'GET /sessions', journal,
    'POST /auth/renouveler', 'GET /sessions', journal];
  assert.deepEqual(versPont.map(({ route }) => route), routes);
  assert.deepEqual(versEdge.map(({ route, statut }) => [route, statut]),
    [...routes.map((route) => [route, 200]), ['GET /configuration', 403], ['GET /configuration', 403]]);
  assert.equal(appelsCles, 2);
  assert.equal(tours, 0);
  const bilan = { commandesCliSession: commandes.length, requetesTls: versEdge.length, requetesPont: versPont.length,
    lecturesMemeFil: 2, refusJwt: 2, tlsNonApprouveSansRequeteHttp: true, bearerOuCookie: 0, tours,
    lecturesLocalesJwk: appelsCles, secondes: (performance.now() - debut) / 1000 };

  if (windowsExe) {
    const chronoWindows = performance.now();
    const debutEdgeWin = versEdge.length;
    const debutPontWin = versPont.length;
    const debutTlsWin = erreursTls.length;
    jetonEnCours = valide;
    const spki = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' });
    const empreinte = createHash('sha256').update(spki).digest('base64');
    const envPs = Object.fromEntries(Object.entries(process.env).filter(([nom]) =>
      /^(path|systemroot|windir|comspec|pathext|temp|tmp|localappdata|appdata|userprofile|homedrive|homepath|programdata|programfiles(\(x86\))?)$/iu.test(nom)));
    // Confiance TLS limitée à la clé de la fixture ; toute résolution hors boucle locale est refusée.
    const envClient = { ...envPs, OXX_ACCESS_TOKEN: valide, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
      '--ignore-certificate-errors-spki-list=' + empreinte + ' --host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"' };
    const pwsh = join(process.env.WINDIR, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const litteral = (valeur) => "'" + valeur.replaceAll("'", "''") + "'";
    const client = spawn(windowsExe, ['--access-origine', origineHttps],
      { windowsHide: false, stdio: 'ignore', env: envClient });
    const ferme = once(client, 'close');
    let vueUia;
    try {
      const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$client = Get-Process -Id ${client.pid}
$attendu = ${litteral(texte)}
$interdits = @('Connexion à OXX', 'Se connecter', 'Identifiant', 'Secret')
$limite = (Get-Date).AddSeconds(20)
$noms = @()
do {
  $client.Refresh()
  $handle = $client.MainWindowHandle
  if ($handle -ne [IntPtr]::Zero) {
    $racine = [Windows.Automation.AutomationElement]::FromHandle($handle)
    $noms = @($racine.FindAll([Windows.Automation.TreeScope]::Descendants,
      [Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name })
    if ($noms -ccontains $attendu) {
      $presents = @($interdits | Where-Object { $noms -contains $_ })
      @{texteExactVisible=$true; formulaireConnexion=($presents.Count -gt 0); handle=$handle.ToInt64()} | ConvertTo-Json -Compress
      exit 0
    }
  }
  Start-Sleep -Milliseconds 150
} while ((Get-Date) -lt $limite)
throw 'Texte exact du fil absent de la fenêtre.'
`;
      const observation = new Promise((resolve, reject) => {
        const ps = spawn(pwsh, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
          Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, env: envPs, stdio: ['ignore', 'pipe', 'pipe'] });
        let sortiePs = '';
        let erreurPs = '';
        const alarme = setTimeout(() => ps.kill(), 25000);
        ps.stdout.setEncoding('utf8').on('data', (data) => { sortiePs += data; });
        ps.stderr.setEncoding('utf8').on('data', (data) => { erreurPs += data; });
        ps.on('error', reject);
        ps.on('close', (code) => {
          clearTimeout(alarme);
          if (code === 0) resolve(sortiePs); else reject(new Error('Observation UI Automation impossible. ' + erreurPs));
        });
      });
      const sortieClient = await Promise.race([observation,
        ferme.then(() => { throw new Error('Le client Windows s’est arrêté avant la preuve.'); })]);
      vueUia = JSON.parse(sortieClient);
      await new Promise((resolve) => setTimeout(resolve, 500));
    } finally {
      if (client.exitCode === null && client.signalCode === null && client.pid) {
        const limite = setTimeout(() => client.kill(), 6000);
        try {
          execFileSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command',
            '[void](Get-Process -Id ' + client.pid + ').CloseMainWindow()'],
          { windowsHide: true, timeout: 4000, env: envPs });
          await ferme;
        } finally { clearTimeout(limite); if (client.exitCode === null && client.signalCode === null) client.kill(); }
      }
    }
    assert.equal(client.exitCode, 0, 'Fermeture propre du client Windows attendue.');
    assert.ifError(erreurRelais);
    assert.equal(vueUia.texteExactVisible, true);
    assert.equal(vueUia.formulaireConnexion, false, 'Formulaire « Connexion à OXX » visible.');
    const routesWin = versEdge.slice(debutEdgeWin);
    const lectureJournal = routesWin.filter(({ route, statut }) => route === journal && statut === 200);
    assert.ok(lectureJournal.length >= 1, 'Requête /journal du fil exact en HTTP 200 absente.');
    assert.ok(routesWin.every(({ route, statut }) => statut === 200 && !/\/auth\/connexion|\/tour(\/|\?|$)/u.test(route)),
      'Requête inattendue du client Windows : ' + JSON.stringify(routesWin));
    assert.ok(!routesWin.some(({ route }) => route.startsWith('GET /journal?') && route !== journal),
      'Lecture d’un autre fil.');
    assert.equal(versPont.length - debutPontWin, routesWin.length);
    assert.equal(erreursTls.length, debutTlsWin);
    assert.equal(tours, 0);
    Object.assign(bilan, { windows: { texteMemeFilVisible: true, formulaireConnexion: false,
      journalExact200: lectureJournal.length, requetesTls: routesWin.length, authConnexionEtTour: 0, tours,
      secondes: (performance.now() - chronoWindows) / 1000 } });
  }

  if (webCli) {
    const chronoWeb = performance.now();
    modeWeb = true;
    const jwtA = emettreJwt();
    const jwtB = emettreJwt({ email: emailB, sub: 'sujet-labo-b' });
    const jwtC = emettreJwt({ email: emailC, sub: 'sujet-labo-c' });
    for (const jeton of [jwtA, jwtB, jwtC]) jetonsWeb.add(jeton);
    const origine = origineHttps;
    const debutWeb = versEdge.length;
    const debutPont = versPont.length;
    const envCli = {};
    for (const [nom, valeur] of Object.entries(process.env)) {
      if (/^(path|systemroot|windir|comspec|pathext|temp|tmp|localappdata|appdata|userprofile|home|homedrive|homepath|programdata|programfiles(\(x86\))?|playwright_browsers_path)$/iu.test(nom)) envCli[nom] = valeur;
    }

    const lancerPlaywright = async (nomSession, args) => {
      const enfant = spawn(process.execPath, [webCli, '-s=' + nomSession, ...args],
        { cwd: dossier, env: envCli, windowsHide: true });
      const fin = once(enfant, 'close');
      const alarme = setTimeout(() => enfant.kill(), 60000);
      let sortieStd = '';
      let sortieErr = '';
      enfant.stdout.setEncoding('utf8').on('data', (data) => { sortieStd += data; });
      enfant.stderr.setEncoding('utf8').on('data', (data) => { sortieErr += data; });
      enfant.stdin.end();
      try {
        const [code, signal] = await fin;
        for (const jeton of jetonsWeb) {
          assert.ok(!sortieStd.includes(jeton) && !sortieErr.includes(jeton), 'Un secret figure dans une sortie Playwright.');
        }
        return { code, signal, stdout: sortieStd, stderr: sortieErr };
      } finally { clearTimeout(alarme); }
    };

    // Script exécuté dans le CLI Playwright : filtre loopback avant toute navigation, aucune réponse remplacée.
    const scriptCommun = `
      const origine = ${JSON.stringify(origine)};
      await page.context().route('**/*', (route) => {
        let url;
        try { url = new URL(route.request().url()); } catch { return route.abort(); }
        return url.origin === origine || ['about:', 'data:', 'blob:'].includes(url.protocol) ? route.continue() : route.abort();
      });
      const demandes = [];
      const lectures = [];
      page.on('request', (requete) => {
        const url = new URL(requete.url());
        demandes.push(requete.method() + ' ' + url.pathname);
      });
      page.on('response', (reponse) => {
        const url = new URL(reponse.url());
        if (url.origin === origine && url.pathname === '/journal') lectures.push({
          projet: url.searchParams.get('projet'), session: url.searchParams.get('session'), statut: reponse.status(),
        });
      });
      const etat = () => page.evaluate(() => {
        const visible = (selecteur) => { const e = document.querySelector(selecteur); return Boolean(e && !e.hidden && e.getClientRects().length); };
        return {
          textes: [...document.querySelectorAll('#entries .entry-text')].map((e) => e.textContent),
          projet: document.querySelector('#session-project').textContent,
          sessions: document.querySelectorAll('[data-testid=session]').length,
          panneauConnexion: visible('#auth'), espace: visible('#workspace'),
          connexion: document.querySelector('#connexion').dataset.state,
          message: document.querySelector('#connexion').textContent,
          corps: document.body.innerText,
          largeur: document.documentElement.scrollWidth, fenetre: window.innerWidth,
          stockage: localStorage.length + sessionStorage.length,
        };
      });`;
    const scriptAutorise = (c) => `async (page) => {${scriptCommun}
      const attendre = async () => {
        await page.waitForFunction(() => document.querySelector('#connexion')?.dataset.state === 'online' &&
          document.querySelectorAll('#entries .entry-text').length > 0, null, { timeout: 20000 });
        return etat();
      };
      await page.goto(origine + '/', { waitUntil: 'domcontentloaded' });
      const large = await attendre();
      await page.setViewportSize({ width: 320, height: 640 });
      await page.reload({ waitUntil: 'domcontentloaded' });
      const etroit = await attendre();
      const autre = await page.evaluate(async ([url, extrait]) => {
        const reponse = await fetch(url, { cache: 'no-store', redirect: 'error' });
        const corps = await reponse.text();
        return { statut: reponse.status, fuite: corps.includes(extrait) };
      }, [origine + '/journal?' + new URLSearchParams(${JSON.stringify(c.autre)}), ${JSON.stringify(c.texteAutre)}]);
      const cookies = (await page.context().cookies()).map((cookie) => cookie.name);
      return { large, etroit, autre, cookies, demandes, lectures };
    }`;
    const scriptRefuse = `async (page) => {${scriptCommun}
      await page.goto(origine + '/', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => ['online', 'offline'].includes(document.querySelector('#connexion')?.dataset.state),
        null, { timeout: 20000 });
      await page.waitForTimeout(1500);
      const final = await etat();
      const cookies = (await page.context().cookies()).map((cookie) => cookie.name);
      return { final, cookies, demandes };
    }`;

    const executerContexte = async (nom, jeton, script) => {
      const nomSession = 'oxx-' + nom + '-' + process.pid;
      const cheminEtat = join(dossier, 'etat-' + nom + '.json');
      const cheminConfig = join(dossier, 'playwright-' + nom + '.json');
      const cheminScript = join(dossier, 'preuve-' + nom + '.js');
      await writeFile(cheminEtat, JSON.stringify({ cookies: [{ name: 'CF_Authorization', value: jeton,
        domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }], origins: [] }),
      { flag: 'wx' });
      // ignoreHTTPSErrors ne vaut que pour ce contexte neuf ; le filtre loopback est posé avant toute navigation.
      try {
        await writeFile(cheminConfig, JSON.stringify({ browser: { isolated: true, contextOptions: {
          ignoreHTTPSErrors: true, serviceWorkers: 'block', storageState: cheminEtat, viewport: { width: 1280, height: 800 },
        } } }), { flag: 'wx' });
        await writeFile(cheminScript, script, { flag: 'wx' });
        const ouverture = await lancerPlaywright(nomSession, ['open', '--config=' + cheminConfig]);
        assert.equal(ouverture.code, 0, 'Ouverture Playwright impossible : ' + ouverture.stderr + ouverture.stdout);
        await unlink(cheminEtat);
        const execution = await lancerPlaywright(nomSession, ['run-code', '--filename', cheminScript]);
        assert.equal(execution.code, 0, 'Exécution Playwright impossible : ' + execution.stderr + execution.stdout);
        assert.ok(!/###\s*Error/iu.test(execution.stdout), 'Erreur Playwright : ' + execution.stdout);
        const bloc = /###\s*Result\s*([\s\S]*?)(?:\n###|$)/u.exec(execution.stdout)?.[1].trim();
        assert.ok(bloc, 'Résultat Playwright absent : ' + execution.stdout);
        let resultat = JSON.parse(bloc);
        if (typeof resultat === 'string') resultat = JSON.parse(resultat);
        return resultat;
      } finally {
        await lancerPlaywright(nomSession, ['close']).catch(() => {});
        await unlink(cheminEtat).catch(() => {});
        await unlink(cheminConfig).catch(() => {});
        await unlink(cheminScript).catch(() => {});
      }
    };

    const verifierAutorise = (resultat, filPropre, textePropre, texteAutre) => {
      for (const [libelle, vue] of [['large', resultat.large], ['320', resultat.etroit]]) {
        assert.deepEqual(vue.textes, [textePropre], 'Journal inattendu (' + libelle + ')');
        assert.equal(vue.projet, filPropre.projet);
        assert.equal(vue.sessions, 1);
        assert.equal(vue.panneauConnexion, false, 'Panneau de connexion locale visible.');
        assert.ok(!vue.corps.includes(texteAutre));
        assert.equal(vue.stockage, 0);
      }
      assert.equal(resultat.etroit.fenetre, 320);
      assert.ok(resultat.etroit.largeur <= 320, 'Débordement horizontal à 320 pixels.');
      assert.equal(resultat.autre.statut, 403);
      assert.equal(resultat.autre.fuite, false);
      const lectures = resultat.lectures.filter(({ statut }) => statut === 200);
      assert.ok(lectures.length >= 2);
      assert.ok(lectures.every(({ projet, session }) => projet === filPropre.projet && session === filPropre.session));
      assert.deepEqual(resultat.cookies, ['CF_Authorization']);
    };

    const compteA = await executerContexte('a', jwtA, scriptAutorise({ autre: { projet: filB.projet, session: filB.session }, texteAutre: texteB }));
    verifierAutorise(compteA, fil, texte, texteB);
    const compteB = await executerContexte('b', jwtB, scriptAutorise({ autre: { projet: fil.projet, session: fil.session }, texteAutre: texte }));
    verifierAutorise(compteB, filB, texteB, texte);
    const compteC = await executerContexte('c', jwtC, scriptRefuse);
    const { final } = compteC;
    assert.deepEqual(final.textes, []);
    assert.equal(final.sessions, 0);
    assert.equal(final.espace, false);
    assert.equal(final.panneauConnexion, false);
    assert.equal(final.connexion, 'offline');
    assert.equal(final.message, 'Aucun projet autorisé');
    assert.ok(!final.corps.includes(texte) && !final.corps.includes(texteB) &&
      !final.corps.includes(fil.projet) && !final.corps.includes(filB.projet));
    assert.deepEqual(compteC.cookies, ['CF_Authorization']);

    assert.ifError(erreurRelais);
    const routesWeb = versEdge.slice(debutWeb);
    const interdites = (routes) => routes.filter((route) => /\/auth\/connexion|\/tour(\/|\?|$)/u.test(route)).length;
    const interditesNavigateur = [compteA, compteB, compteC].reduce((total, resultat) => total + interdites(resultat.demandes ?? []), 0);
    assert.equal(interdites(routesWeb.map(({ route }) => route)), 0);
    assert.equal(interditesNavigateur, 0);
    assert.equal(tours, 0);
    assert.ok(versPont.length > debutPont);
    assert.ok(routesWeb.every(({ route, statut }) => statut !== undefined && (statut === 200 || statut === 403)),
      'Statut inattendu : ' + JSON.stringify(routesWeb));
    Object.assign(bilan, { web: { contextes: 3, requetesTlsWeb: routesWeb.length, requetesPontWeb: versPont.length - debutPont,
      comptesLus: 2, relectures320: 2, refusAutreCompte: 2, troisiemeCompteSansFil: true, authConnexionEtTour: 0,
      cookieApplicatifOuBearer: 0, secondes: (performance.now() - chronoWeb) / 1000 },
      secondes: (performance.now() - debut) / 1000 });
  }
  await writeFile(join(dossier, 'bilan-acces-cli.json'), JSON.stringify(bilan) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(bilan));
} finally {
  for (const serveur of [edge, passerelle].filter(Boolean)) { serveur.closeAllConnections(); serveur.close(); }
  await pont?.fermer();
}
