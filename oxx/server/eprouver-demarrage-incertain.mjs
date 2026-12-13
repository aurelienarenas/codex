import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as attendre } from 'node:timers/promises';

const [binaire, sortie] = process.argv.slice(2);
assert.ok(process.argv.length === 4 && isAbsolute(binaire ?? '') && isAbsolute(sortie ?? ''),
  'Indiquer Codex et le dossier d’artefacts existant par leurs chemins absolus.');
const depot = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
const parent = await realpath(sortie);
const versParent = relative(depot, parent);
assert.ok(isAbsolute(versParent) || versParent === '..' || versParent.startsWith('..' + sep),
  'Les artefacts doivent rester hors du dépôt.');
const passage = await mkdtemp(join(parent, 'demarrage-incertain-'));
const demo = fileURLToPath(new URL('demo-web-codex.mjs', import.meta.url));
const version = execFileSync(binaire, ['--version'],
  { cwd: passage, encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
assert.equal(version, 'codex-cli 0.174.0');

async function eprouver(mode) {
  const debut = performance.now();
  const dossier = await mkdtemp(join(passage, mode + '-'));
  const enfant = spawn(process.execPath, [demo, binaire, dossier, '--sonde-demarrage=' + mode], { windowsHide: true });
  const fin = once(enfant, 'close');
  const stdout = createInterface({ input: enfant.stdout });
  const diagnostics = [];
  enfant.stderr.on('data', (data) => diagnostics.push(data.toString('utf8')));
  enfant.stdin.on('error', () => {});
  const inconnu = mode === 'inconnu';
  let issue;
  let nouvelle;
  try {
    const [url] = await once(stdout, 'line', { signal: AbortSignal.timeout(6000) });
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/u);
    const configuration = await fetch(url + '/configuration', { signal: AbortSignal.timeout(4000) });
    assert.equal(configuration.status, 200);
    const { sessionJeton, sessions: [session, autre] } = await configuration.json();
    async function requete({ projet, session }, route, corps) {
      const adresse = new URL(route, url);
      adresse.search = new URLSearchParams({ projet, session });
      const headers = { Authorization: 'Bearer ' + sessionJeton, 'Content-Type': 'application/json' };
      const r = await fetch(adresse, { method: corps ? 'POST' : 'GET', headers,
        body: corps ? JSON.stringify(corps) : undefined, signal: AbortSignal.timeout(4000) });
      return { statut: r.status, corps: await r.json() };
    }
    const { corps: { epoque } } = await requete(session, '/journal');
    const premiere = { epoque, texte: 'Tour témoin du démarrage incertain.', clientId: randomUUID() };
    issue = await requete(session, '/tour/demarrer', premiere);
    assert.equal(issue.statut, inconnu ? 502 : 200);
    assert.equal(issue.corps.verdict, inconnu ? 'envoi_incertain' : 'demarre');
    const journal = (await requete(session, '/journal')).corps;
    if (inconnu) {
      assert.deepEqual(journal.elements, []);
      assert.equal(journal.tourActif, null);
    } else {
      assert.equal(journal.tourActif, null);
      const saisi = journal.elements.filter(({ clientId }) => clientId === premiere.clientId);
      assert.equal(saisi.length, 1);
      assert.equal(saisi[0].tour, issue.corps.tour);
      assert.ok(journal.elements.some(({ tour, statutTour }) => tour === issue.corps.tour && statutTour === 'completed'));
    }
    const doublon = await requete(session, '/tour/demarrer', premiere);
    assert.deepEqual(doublon, { statut: 409, corps: { verdict: 'demande_deja_traitee' } });
    nouvelle = await requete(autre, '/tour/demarrer',
      { epoque, texte: 'Nouvelle intention explicite.', clientId: randomUUID() });
    assert.equal(nouvelle.statut, 200);
    assert.equal(nouvelle.corps.verdict, 'demarre');
    const limite = performance.now() + 4000;
    for (;;) {
      const derniereVue = (await requete(autre, '/journal')).corps;
      if (derniereVue.elements.some(({ tour, statutTour }) => tour === nouvelle.corps.tour && statutTour === 'completed')) break;
      assert.ok(performance.now() < limite, 'Fin du nouveau tour absente.');
      await attendre(35);
    }
  } finally {
    enfant.stdin.end('q\n');
    const tuer = setTimeout(() => enfant.kill(), 5000);
    try { await fin; } finally { clearTimeout(tuer); }
  }
  assert.equal(enfant.exitCode, 0, diagnostics.join(''));
  const [artefacts] = await readdir(dossier);
  const bilan = JSON.parse(await readFile(join(dossier, artefacts, 'bilan.json'), 'utf8'));
  assert.deepEqual(bilan.sondeDemarrage, { mode, reponsesInterceptees: 1, finNative: true });
  assert.equal(bilan.requetes, 2);
  assert.equal(bilan.confirmations + bilan.remisesJsonRpc + bilan.proxy, 0);
  return { mode, premiereReponse: issue.statut, secondeDemande: nouvelle.statut, requetes: bilan.requetes,
    secondes: (performance.now() - debut) / 1000 };
}

const debut = performance.now();
const scenarios = [];
for (const mode of ['perte', 'retard', 'inconnu']) scenarios.push(await eprouver(mode));
const bilan = { version, prevus: 3, qualifies: scenarios.length, scenarios, secondes: (performance.now() - debut) / 1000 };
await writeFile(join(passage, 'bilan.json'), JSON.stringify(bilan, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ dossierLocal: passage, ...bilan }, null, 2));
