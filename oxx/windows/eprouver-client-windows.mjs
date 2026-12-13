import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as attendre } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const [binaire, sortie, programme] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
assert.ok(process.argv.length === 4 || process.argv.length === 5);
assert.ok(isAbsolute(binaire ?? '') && isAbsolute(sortie ?? ''),
  'Indiquer Codex et le dossier d’artefacts existant par leurs chemins absolus.');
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
  { cwd: passage, encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
assert.equal(version, 'codex-cli 0.174.0');
const debut = performance.now();
const serveur = spawn(process.execPath, [demo, binaire, passage], { windowsHide: true });
const sortieServeur = once(serveur, 'close');
const lignes = createInterface({ input: serveur.stdout });
let diagnostic = '';
serveur.stderr.on('data', (data) => { diagnostic += data.toString('utf8'); });
serveur.stdin.on('error', () => {});

function powershellLocal(texte, timeout) {
  const encodage = Buffer.from(texte, 'utf16le').toString('base64');
  return executer(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodage],
    { windowsHide: true, timeout });
}

async function observerFenetre(processus, libelles) {
  const attendus = libelles.map((libelle) => "'" + libelle.replaceAll("'", "''") + "'").join(',');
  const { stdout } = await powershellLocal(
    "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8;" +
    'Add-Type -AssemblyName UIAutomationClient; Add-Type -AssemblyName UIAutomationTypes; ' +
    '$client = Get-Process -Id ' + processus.pid + '; $attendus = @(' + attendus + '); ' +
    '$limite = (Get-Date).AddSeconds(12); do { $client.Refresh(); ' +
    'if ($client.MainWindowHandle -ne [IntPtr]::Zero) { ' +
    '$racine = [Windows.Automation.AutomationElement]::FromHandle($client.MainWindowHandle); ' +
    '$noms = @($racine.FindAll([Windows.Automation.TreeScope]::Descendants, ' +
    '[Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name }); ' +
    '$manquants = @($attendus | Where-Object { $noms -notcontains $_ }); ' +
    'if ($racine.Current.Name -eq "OXX" -and !$manquants.Count) { ' +
    '@{fenetre=$racine.Current.Name; elements=$attendus} | ConvertTo-Json -Compress; exit 0 } }; ' +
    'Start-Sleep -Milliseconds 120 } while ((Get-Date) -lt $limite); ' +
    'throw ("Éléments absents : " + ($manquants -join ", "))', 16_000);
  return JSON.parse(stdout);
}

let client;
let sortieClient;
let resultat;
try {
  const [url] = await Promise.race([
    once(lignes, 'line', { signal: AbortSignal.timeout(6000) }),
    sortieServeur.then(() => { throw new Error('Démonstrateur arrêté avant démarrage. ' + diagnostic); }),
  ]);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/u);
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([nom]) => !/^OXX_(URL|TOKEN)$/iu.test(nom)));
  async function cli(commande, ...options) {
    const { stdout } = await executer(process.execPath, [scriptCli, commande, '--url', url, '--demo', ...options],
      { windowsHide: true, env, timeout: 5000 });
    return JSON.parse(stdout);
  }
  const configuration = await cli('sessions');
  assert.equal(configuration.sessions.length, 2);
  const [catalogue] = configuration.sessions;
  const cible = ['--projet', catalogue.projet, '--session', catalogue.session];
  client = spawn(exe, [url], { windowsHide: false, stdio: 'ignore' });
  sortieClient = once(client, 'close');
  const sessions = configuration.sessions.map(({ titre, projet }) => titre + ' ' + projet);
  const vueAvant = await observerFenetre(client, sessions);
  const journal = await cli('journal', ...cible);
  const texte = 'Message synthétique de la CLI pour le client Windows.';
  const lance = await cli('demarrer', ...cible, '--epoque', journal.epoque, '--texte', texte);
  assert.equal(lance.verdict, 'demarre');
  const limite = performance.now() + 4000;
  for (;;) {
    const vue = await cli('journal', ...cible);
    if (vue.elements.some((e) => e.tour === lance.tour && e.statutTour === 'completed')) break;
    assert.ok(performance.now() < limite, 'Fin du tour absente dans la CLI.');
    await attendre(100);
  }
  const vueApres = await observerFenetre(client, [...sessions, texte, 'Le message est arrivé dans le simulateur OXX.']);
  resultat = { version, fenetre: vueAvant.fenetre, sessions: sessions.length, entreesObservees: vueApres.elements.length - sessions.length };
} finally {
  if (client && client.exitCode === null && client.signalCode === null) {
    try { await powershellLocal('[void](Get-Process -Id ' + client.pid + ').CloseMainWindow()', 5000); }
    finally {
      const limite = setTimeout(() => client.kill(), 6000);
      try { await sortieClient; } finally { clearTimeout(limite); }
    }
  }
  serveur.stdin.end('q\n');
  const limite = setTimeout(() => serveur.kill(), 5000);
  try { await sortieServeur; } finally { clearTimeout(limite); }
}
assert.equal(client.exitCode, 0);
assert.equal(serveur.exitCode, 0, diagnostic);
const [artefacts] = await readdir(passage);
const mesures = JSON.parse(await readFile(join(passage, artefacts, 'bilan.json'), 'utf8'));
assert.equal(mesures.requetes, 1);
assert.equal(mesures.proxy, 0);
const bilan = { ...resultat, appelsResponses: mesures.requetes, proxy: mesures.proxy,
  secondes: (performance.now() - debut) / 1000, dossier: passage };
await writeFile(join(passage, 'bilan.json'), JSON.stringify(bilan, null, 2) + '\n');
console.log(JSON.stringify(bilan, null, 2));
