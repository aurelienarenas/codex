import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as attendre } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const [binaire, sortie, ...options] = process.argv.slice(2);
const laboAuthentifie = options.includes('--labo-authentifie');
const actionsNatives = options.includes('--actions-natives');
const journalCopie = options.includes('--journal-copie');
const [programme, ...optionsInconnues] = options.filter((option) =>
  !['--labo-authentifie', '--actions-natives', '--journal-copie'].includes(option));
assert.equal(process.platform, 'win32');
assert.ok(!(actionsNatives && laboAuthentifie) && !optionsInconnues.length &&
  options.length <= 1 + Number(laboAuthentifie || actionsNatives) + Number(journalCopie));
assert.ok(!journalCopie || (laboAuthentifie && process.env.OXX_URL),
  '--journal-copie exige --labo-authentifie et le laboratoire externe synthétique (OXX_URL).');
assert.ok(isAbsolute(binaire ?? '') && isAbsolute(sortie ?? ''),
  'Indiquer Codex et le dossier d’artefacts existant par leurs chemins absolus.');
const urlExterne = laboAuthentifie ? process.env.OXX_URL : undefined;
const texteExterne = urlExterne ? process.env.OXX_TEXTE_ATTENDU : undefined;
const texteComplet = journalCopie ? process.env.OXX_TEXTE_COMPLETE : undefined;
const textePartiel = journalCopie ? process.env.OXX_TEXTE_PARTIELLE : undefined;
const identifiant = urlExterne ? process.env.OXX_IDENTIFIANT : 'qualification-windows';
const secret = urlExterne ? process.env.OXX_SECRET : randomBytes(32).toString('base64url');
const dureeAccesMs = urlExterne ? Number(process.env.OXX_DUREE_ACCES_MS) : 2500;
if (urlExterne) {
  assert.ok(identifiant && secret && (journalCopie ? texteComplet && textePartiel && texteComplet !== textePartiel : texteExterne),
    'Renseigner les données du laboratoire existant.');
  assert.ok(Number.isSafeInteger(dureeAccesMs) && dureeAccesMs > 0, 'Indiquer la durée d’accès du laboratoire.');
}
const env = Object.fromEntries(Object.entries(process.env).filter(([nom]) => !/^OXX_/iu.test(nom)));
const envAuth = { ...env, OXX_IDENTIFIANT: identifiant, OXX_SECRET: secret };
const depot = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
const parent = await realpath(sortie);
const versParent = relative(depot, parent);
assert.ok(isAbsolute(versParent) || versParent === '..' || versParent.startsWith('..' + sep),
  'Les artefacts doivent rester hors du dépôt.');
const passage = await mkdtemp(join(parent, 'oxx-windows-demo-'));
const exe = await realpath(programme ?? fileURLToPath(new URL('.build/OXX.exe', import.meta.url)));
const demo = fileURLToPath(new URL('../server/demo-web-codex.mjs', import.meta.url));
const scriptCli = fileURLToPath(new URL('../cli/oxx.mjs', import.meta.url));
const powershell = join(process.env.WINDIR, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const executer = promisify(execFile);
const version = execFileSync(binaire, ['--version'],
  { cwd: passage, encoding: 'utf8', env, windowsHide: true, timeout: 5000 }).trim();
assert.equal(version, 'codex-cli 0.174.0');
const debut = performance.now();
const serveur = urlExterne ? undefined : spawn(process.execPath,
  [demo, binaire, passage, ...(laboAuthentifie ? ['--labo-authentifie'] : [])],
  { windowsHide: true, env: laboAuthentifie ? { ...envAuth, OXX_DUREE_ACCES_MS: String(dureeAccesMs) } : env });
const sortieServeur = serveur && once(serveur, 'close');
const lignes = serveur && createInterface({ input: serveur.stdout });
let diagnostic = '';
serveur?.stderr.on('data', (data) => { diagnostic += data.toString('utf8'); });
serveur?.stdin.on('error', () => {});

function powershellLocal(texte, timeout, environnement = env) {
  const encodage = Buffer.from(texte, 'utf16le').toString('base64');
  return executer(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodage],
    { windowsHide: true, timeout, env: environnement });
}

const listePowerShell = (libelles) => libelles.map((libelle) => "'" + libelle.replaceAll("'", "''") + "'").join(',');

async function observerFenetre(processus, libelles, { interdits = [], chronologie = [], connecter = false } = {}) {
  const attendus = listePowerShell(libelles);
  const exclus = listePowerShell(interdits);
  const sequence = listePowerShell(chronologie);
  const soumettre = connecter ? `
function Trouver($nom, $type) {
  $conditions = [Windows.Automation.AndCondition]::new(
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $nom),
    [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, $type))
  $racine.FindFirst([Windows.Automation.TreeScope]::Descendants, $conditions)
}
$identifiant = Trouver 'Identifiant' ([Windows.Automation.ControlType]::Edit)
$secret = Trouver 'Secret' ([Windows.Automation.ControlType]::Edit)
$bouton = Trouver 'Se connecter' ([Windows.Automation.ControlType]::Button)
if (!$identifiant -or !$secret -or !$bouton -or !$bouton.Current.IsEnabled) {
  Start-Sleep -Milliseconds 120
  continue
}
$identifiant.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue($env:OXX_IDENTIFIANT)
$secret.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue($env:OXX_SECRET)
$bouton.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
` : '';
  const { stdout } = await powershellLocal(`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$client = Get-Process -Id ${processus.pid}
$attendus = @(${attendus})
$chronologie = @(${sequence})
$limite = (Get-Date).AddSeconds(12)
do {
  $client.Refresh()
  $handle = $client.MainWindowHandle
  if ($handle -ne [IntPtr]::Zero) {
    $racine = [Windows.Automation.AutomationElement]::FromHandle($handle)
    $noms = @($racine.FindAll([Windows.Automation.TreeScope]::Descendants,
      [Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name })
    $manquants = @($attendus | Where-Object { $noms -notcontains $_ })
    $rang = 0
    foreach ($nom in $noms) {
      if ($rang -lt $chronologie.Count -and $nom -eq $chronologie[$rang]) { $rang++ }
    }
    if ($racine.Current.Name -eq 'OXX' -and !$manquants.Count -and $rang -eq $chronologie.Count) {
      $interdits = @(@(${exclus}) | Where-Object { $noms -contains $_ })
      if ($interdits.Count) { throw ('Éléments inattendus : ' + ($interdits -join ', ')) }
      ${soumettre}
      @{fenetre=$racine.Current.Name; handle=$handle.ToInt64(); elements=$attendus} | ConvertTo-Json -Compress
      exit 0
    }
  }
  Start-Sleep -Milliseconds 120
} while ((Get-Date) -lt $limite)
throw ('Éléments absents : ' + ($manquants -join ', ') + '. Chronologie : ' + $rang + '/' + $chronologie.Count)
`, 16_000, connecter ? envAuth : env);
  return JSON.parse(stdout);
}

let client;
let sortieClient;
let sessionCli;
let sortieCli;
let resultat;
try {
  const [url] = urlExterne ? [urlExterne] : await Promise.race([
    once(lignes, 'line', { signal: AbortSignal.timeout(6000) }),
    sortieServeur.then(() => { throw new Error('Démonstrateur arrêté avant démarrage. ' + diagnostic); }),
  ]);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/u);
  let cliAuthentifiee;
  if (laboAuthentifie) {
    sessionCli = spawn(process.execPath, [scriptCli, 'session', '--url', url, '--loopback'],
      { windowsHide: true, env: envAuth, stdio: ['pipe', 'pipe', 'ignore'] });
    sortieCli = once(sessionCli, 'close');
    sessionCli.stdin.on('error', () => {});
    const lignesCli = createInterface({ input: sessionCli.stdout });
    cliAuthentifiee = async (...commande) => {
      const recu = once(lignesCli, 'line', { signal: AbortSignal.timeout(5000) });
      sessionCli.stdin.write(JSON.stringify(commande) + '\n');
      const [ligne] = await recu;
      const retour = JSON.parse(ligne);
      assert.equal(retour.erreur, undefined, 'Commande CLI refusée : ' + commande[0]);
      return retour;
    };
    assert.equal((await cliAuthentifiee('connexion')).verdict, 'connexion');
  }
  async function cli(commande, ...options) {
    if (cliAuthentifiee) return cliAuthentifiee(commande, ...options);
    const { stdout } = await executer(process.execPath, [scriptCli, commande, '--url', url, '--demo', ...options],
      { windowsHide: true, env, timeout: 5000 });
    return JSON.parse(stdout);
  }
  const configuration = await cli('sessions');
  assert.equal(configuration.sessions.length, laboAuthentifie ? 1 : 2);
  const [catalogue] = configuration.sessions;
  if (!journalCopie) assert.equal(catalogue.projet, 'catalogue');
  const cible = ['--projet', catalogue.projet, '--session', catalogue.session];
  const sessions = configuration.sessions.map(({ titre, projet }) => titre + ' ' + projet);
  const texte = 'Message synthétique de la CLI pour le client Windows.';
  const reponse = 'Le message est arrivé dans le simulateur OXX.';
  async function envoyerTour(message) {
    const journal = await cli('journal', ...cible);
    const lance = await cli('demarrer', ...cible, '--epoque', journal.epoque, '--texte', message);
    assert.equal(lance.verdict, 'demarre');
    const limite = performance.now() + 4000;
    for (;;) {
      const vue = await cli('journal', ...cible);
      if (vue.elements.some((e) => e.tour === lance.tour && e.statutTour === 'completed')) return lance.tour;
      assert.ok(performance.now() < limite, 'Fin du tour absente dans la CLI.');
      if (cliAuthentifiee) await cliAuthentifiee('renouveler');
      await attendre(100);
    }
  }
  let tourInitial;
  if (!journalCopie && texteExterne) {
    const journal = await cli('journal', ...cible);
    const initial = journal.elements.findLast(({ type, texte: contenu, statutTour }) =>
      type === 'userMessage' && contenu === texteExterne && statutTour === 'completed');
    assert.ok(initial, 'Le tour initial doit être terminé dans le catalogue.');
    tourInitial = initial.tour;
  } else if (laboAuthentifie && !journalCopie) {
    tourInitial = await envoyerTour(texte);
  }
  client = spawn(exe, [url], { windowsHide: false, stdio: 'ignore', env });
  sortieClient = once(client, 'close');
  if (journalCopie) {
    // Lecture d'un journal strict déjà généré. Aucun renouvellement attendu : seul le temps d'accès restant est utilisé.
    const libelleComplet = 'Réponse complète';
    const libellePartiel = 'Réponse partielle';
    const lireFil = async () => {
      const vue = await cli('journal', ...cible);
      assert.equal(vue.verdict, 'instantane');
      const lireReponse = (texte, classement, attestee, statut) => {
        const lignes = vue.elements.filter((item) => item.type === 'agentMessage' && item.texte === texte);
        assert.equal(lignes.length, 1, 'Une seule réponse attendue pour ' + classement);
        const [ligne] = lignes;
        assert.ok(typeof ligne.cle === 'string' && typeof ligne.tour === 'string');
        assert.equal(ligne.classementNatif, classement);
        assert.equal(ligne.finaleAttestee, attestee);
        assert.equal(ligne.statutTour, statut);
        return ligne;
      };
      const c = lireReponse(texteComplet, 'complete', true, 'completed');
      const p = lireReponse(textePartiel, 'partielle', false, 'failed');
      assert.notEqual(c.cle, p.cle);
      assert.notEqual(c.tour, p.tour);
      return { vue, c, p };
    };
    const premier = await lireFil();
    const utilisateur = (tour) => premier.vue.elements.find(({ type, tour: t }) => type === 'userMessage' && t === tour)?.texte;
    const ordre = (e) => premier.vue.elements.indexOf(e);
    const blocs = [[premier.c, libelleComplet, texteComplet], [premier.p, libellePartiel, textePartiel]]
      .sort(([a], [b]) => ordre(a) - ordre(b));
    const chronologie = blocs.flatMap(([e, libelle, contenu]) => {
      const demande = utilisateur(e.tour);
      assert.ok(demande, 'Demande utilisateur absente du tour.');
      return [demande, libelle, contenu];
    });
    const libelles = [libelleComplet, libellePartiel, texteComplet, textePartiel];
    const vueConnexion = await observerFenetre(client, ['Identifiant', 'Secret', 'Se connecter'],
      { connecter: true, interdits: configuration.sessions.map(({ titre, projet }) => titre + ' ' + projet) });
    const vue = await observerFenetre(client, libelles, { chronologie, interdits: ['Se connecter'] });
    assert.equal(vue.handle, vueConnexion.handle);
    assert.deepEqual((await cli('sessions')).sessions, configuration.sessions);
    const second = await lireFil();
    for (const cle of ['c', 'p']) {
      assert.equal(second[cle].cle, premier[cle].cle);
      assert.equal(second[cle].tour, premier[cle].tour);
    }
    resultat = { version, observation: 'Windows UI Automation', fenetre: vue.fenetre, journalCopie: true,
      lectureSeule: true, generation: 0, renouvellementAttendu: false, dureeAccesMs,
      toursDistincts: premier.c.tour !== premier.p.tour, libellesExactsVisibles: true, textesDistinctsVisibles: true,
      ordreSousToursVerifie: true, memeFilRelu: true, identifiantsVerifiesPar: 'CLI',
      limite: 'Identifiants recoupés par la CLI, textes et libellés par UIA.' };
  } else if (actionsNatives) {
    const demande = 'Demande de confirmation synthétique depuis la CLI.';
    const finale = 'Remise fictive confirmée.';
    const aInterrompre = 'Tour synthétique : attends une interruption.';
    const flux = 'Le flux reste ouvert en attendant votre interruption.';
    const journal = () => cli('journal', ...cible);
    const demarrer = async (texte) => {
      const { epoque } = await journal();
      const lancement = await cli('demarrer', ...cible, '--epoque', epoque, '--texte', texte);
      assert.equal(lancement.verdict, 'demarre');
      return lancement.tour;
    };
    const attendreLigne = async (filtre) => {
      const limite = performance.now() + 4000;
      do {
        const vue = await journal();
        const ligne = vue.elements.find(filtre);
        if (ligne) return { ligne, epoque: vue.epoque };
        await attendre(100);
      } while (performance.now() < limite);
      assert.fail('Ligne attendue absente du journal CLI.');
    };
    const vueInitiale = await observerFenetre(client, sessions);
    const tourConfirme = await demarrer(demande);
    const vueAttente = await observerFenetre(client, ['Confirmation', 'Valider cette remise simulée ?', 'Envoyer la réponse'],
      { interdits: [finale] });
    const { ligne, epoque } = await attendreLigne((ligne) => ligne.tour === tourConfirme &&
      ligne.type === 'confirmation' && ligne.etat === 'attente');
    const decision = await cli('confirmer', ...cible, '--epoque', epoque, '--tour', tourConfirme,
      '--id-json', JSON.stringify(ligne.id), '--choix-json', JSON.stringify({ remise: 'Confirmer' }));
    assert.equal(decision.verdict, 'envoyee');
    const vueFinale = await observerFenetre(client, [finale], { chronologie: [demande, 'Confirmation', 'Résolue', finale] });

    const tourInterrompu = await demarrer(aInterrompre);
    assert.notEqual(tourInterrompu, tourConfirme);
    const vueFlux = await observerFenetre(client, [flux]);
    const { epoque: epoqueArret } = await journal();
    assert.equal((await cli('interrompre', ...cible, '--epoque', epoqueArret, '--tour', tourInterrompu)).verdict, 'interruption_demandee');
    await attendreLigne(({ tour, statutTour }) => tour === tourInterrompu && statutTour === 'interrupted');
    const vueArret = await observerFenetre(client, ['Interrompu'], { chronologie: [finale, aInterrompre, 'Interrompu'] });
    assert.ok([vueAttente, vueFinale, vueFlux, vueArret].every(({ handle }) => handle === vueInitiale.handle));
    const apres = await journal();
    assert.equal(apres.elements.filter(({ type, texte }) => type === 'userMessage' && texte === aInterrompre).length, 1);
    resultat = { version, observation: 'Windows UI Automation', memeFenetre: true, confirmationsAvantFinale: 1,
      finalesConfirmees: 1, interruptionsVisibles: 1, toursCli: 2 };
  } else if (laboAuthentifie) {
    const vueConnexion = await observerFenetre(client, ['Identifiant', 'Secret', 'Se connecter'],
      { connecter: true, interdits: sessions });
    const initiaux = [...sessions, texteExterne ?? texte, reponse];
    const interdits = ['Atelier stock stock', 'Se connecter'];
    const vueAvant = await observerFenetre(client, initiaux, { interdits });
    assert.equal(vueAvant.handle, vueConnexion.handle);
    const debutAttente = performance.now();
    await attendre(dureeAccesMs + 350);
    const attenteExpirationMs = Math.floor(performance.now() - debutAttente);
    assert.equal((await cliAuthentifiee('renouveler')).verdict, 'renouveler');
    const apresExpiration = await cli('sessions');
    assert.deepEqual(apresExpiration.sessions, configuration.sessions);
    const texteFinal = 'Message de la CLI après expiration ' + randomUUID();
    const tourFinal = await envoyerTour(texteFinal);
    const vueApres = await observerFenetre(client, sessions,
      { interdits, chronologie: [texteExterne ?? texte, reponse, texteFinal, reponse] });
    assert.equal(vueApres.handle, vueConnexion.handle);
    resultat = { version, authentifie: true, fenetre: vueApres.fenetre, sessions: sessions.length,
      projet: catalogue.projet, session: catalogue.session, tourInitial, dureeAccesMs, attenteExpirationMs,
      memeFenetre: true, tourFinal, texteFinal, historiqueEtNouveauTourAffiches: true };
  } else {
    const vueAvant = await observerFenetre(client, sessions);
    await envoyerTour(texte);
    const vueApres = await observerFenetre(client, [...sessions, texte, reponse]);
    assert.equal(vueApres.handle, vueAvant.handle);
    resultat = { version, fenetre: vueAvant.fenetre, sessions: sessions.length,
      entreesObservees: vueApres.elements.length - sessions.length };
  }
} finally {
  if (client && client.exitCode === null && client.signalCode === null) {
    try { await powershellLocal('[void](Get-Process -Id ' + client.pid + ').CloseMainWindow()', 5000); }
    finally {
      const limite = setTimeout(() => client.kill(), 6000);
      try { await sortieClient; } finally { clearTimeout(limite); }
    }
  }
  if (sessionCli) {
    sessionCli.stdin.end();
    const limite = setTimeout(() => sessionCli.kill(), 5000);
    try { await sortieCli; } finally { clearTimeout(limite); }
  }
  if (serveur) {
    serveur.stdin.end('q\n');
    const limite = setTimeout(() => serveur.kill(), 5000);
    try { await sortieServeur; } finally { clearTimeout(limite); }
  }
}
assert.equal(client.exitCode, 0);
if (sessionCli) assert.equal(sessionCli.exitCode, 0);
if (serveur) {
  assert.equal(serveur.exitCode, 0, diagnostic);
  const [artefacts] = await readdir(passage);
  const mesures = JSON.parse(await readFile(join(passage, artefacts, 'bilan.json'), 'utf8'));
  assert.equal(mesures.requetes, actionsNatives ? 3 : laboAuthentifie ? 2 : 1);
  assert.equal(mesures.proxy, 0);
  if (actionsNatives) {
    assert.deepEqual([mesures.confirmations, mesures.remisesJsonRpc, mesures.fluxInterrompus], [1, 1, 1]);
    resultat = { ...resultat, appelsConfirmation: mesures.remisesJsonRpc, fluxInterrompus: mesures.fluxInterrompus };
  }
  resultat = { ...resultat, appelsResponses: mesures.requetes, proxy: mesures.proxy };
}
const bilan = { ...resultat, secondes: (performance.now() - debut) / 1000, dossier: passage };
await writeFile(join(passage, 'bilan.json'), JSON.stringify(bilan, null, 2) + '\n');
console.log(JSON.stringify(bilan, null, 2));
