import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as attendre } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const [binaire, artefacts] = process.argv.slice(2);
assert.ok(process.argv.length === 4 && isAbsolute(binaire ?? '') && isAbsolute(artefacts ?? ''),
  'Indiquer Codex 0.174.0 et un dossier d’artefacts existant par leurs chemins absolus.');
const lancer = promisify(execFile);
const debut = performance.now();
const serveur = spawn(process.execPath, [
  fileURLToPath(new URL('server/demo-web-codex.mjs', import.meta.url)), binaire, artefacts,
], { windowsHide: true });
const sortie = once(serveur, 'close');
const consoleServeur = createInterface({ input: serveur.stdout });
serveur.stderr.resume();
serveur.stdin.on('error', () => {});

try {
  const [url] = await once(consoleServeur, 'line', { signal: AbortSignal.timeout(6000) });
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/u);
  const programme = fileURLToPath(new URL('cli/oxx.mjs', import.meta.url));
  async function cli(commande, ...args) {
    const { stdout } = await lancer(process.execPath, [programme, commande, '--url', url, '--demo', ...args],
      { encoding: 'utf8', windowsHide: true, timeout: 8000, maxBuffer: 128 * 1024 });
    return JSON.parse(stdout);
  }
  const { sessions } = await cli('sessions');
  assert.equal(sessions.length, 2);
  const [cible] = sessions;
  const identite = ['--projet', cible.projet, '--session', cible.session];
  const initial = await cli('journal', ...identite);
  assert.deepEqual(initial.elements, []);
  async function attendreJournal(condition) {
    const limite = performance.now() + 5000;
    for (;;) {
      const journal = await cli('journal', ...identite);
      if (condition(journal)) return journal;
      assert.ok(performance.now() < limite, 'État du journal non observé.');
      await attendre(100);
    }
  }

  const epoque = ['--epoque', initial.epoque];
  const demarrer = (texte) => cli('demarrer', ...identite, ...epoque, '--texte', texte);
  const demande = await demarrer('Demande une confirmation de test.');
  assert.equal(demande.verdict, 'demarre');
  const journal = await attendreJournal(({ elements }) =>
    elements.some(({ type, etat }) => type === 'confirmation' && etat === 'attente'));
  const ligne = journal.elements.find(({ type }) => type === 'confirmation');
  assert.equal(ligne.tour, demande.tour);
  const choix = [...identite, ...epoque, '--tour', demande.tour, '--id-json', JSON.stringify(ligne.id),
    '--choix-json', JSON.stringify({ remise: 'Annuler' })];
  assert.equal((await cli('confirmer', ...choix)).verdict, 'envoyee');
  await attendreJournal(({ elements, tourActif }) => tourActif === null &&
    elements.some(({ texte }) => texte === 'Remise fictive annulée.'));
  await assert.rejects(() => cli('confirmer', ...choix), (erreur) => erreur.code === 1);

  const flux = await demarrer('Attends une interruption.');
  assert.equal(flux.verdict, 'demarre');
  await attendreJournal(({ elements }) => elements.some(({ tour, texte }) =>
    tour === flux.tour && texte?.includes('Le flux reste ouvert')));
  const arret = await cli('interrompre', ...identite, ...epoque, '--tour', flux.tour);
  assert.equal(arret.verdict, 'interruption_demandee');
  await attendreJournal(({ elements, tourActif }) => tourActif === null &&
    elements.some(({ tour, statutTour }) => tour === flux.tour && statutTour === 'interrupted'));

  console.log(JSON.stringify({ essais: 2, reussis: 2, sessions: sessions.length,
    refusDoublonConfirmation: true, secondes: (performance.now() - debut) / 1000 }));
} finally {
  serveur.stdin.end('q\n');
  const secours = setTimeout(() => serveur.kill(), 5000);
  try { await sortie; } finally { clearTimeout(secours); }
}
