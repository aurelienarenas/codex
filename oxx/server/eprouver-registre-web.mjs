import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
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
const passage = await mkdtemp(join(parent, 'registre-web-'));
const demo = fileURLToPath(new URL('demo-web-codex.mjs', import.meta.url));
const version = execFileSync(binaire, ['--version'],
  { cwd: passage, encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
assert.equal(version, 'codex-cli 0.174.0');

async function eprouver(generationIdentique) {
  const debut = performance.now();
  const dossier = await mkdtemp(join(passage, generationIdentique ? 'reprise-' : 'generation-'));
  const enfant = spawn(process.execPath, [demo, binaire, dossier, '--sonde-registre'], { windowsHide: true });
  const fin = once(enfant, 'close');
  const stdout = createInterface({ input: enfant.stdout });
  let diagnostics = '';
  enfant.stderr.on('data', (data) => { diagnostics += data.toString('utf8'); });
  enfant.stdin.on('error', () => {});

  function nouvelleUrl() {
    return Promise.race([
      once(stdout, 'line', { signal: AbortSignal.timeout(6000) }).then(([url]) => {
        assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/u);
        return url;
      }),
      fin.then(() => { throw new Error('Démonstrateur arrêté avant URL : ' + diagnostics); }),
    ]);
  }
  async function configuration(url) {
    const r = await fetch(url + '/configuration', { signal: AbortSignal.timeout(3000) });
    assert.equal(r.status, 200);
    return r.json();
  }
  async function requete(url, jeton, { projet, session }, route, corps) {
    const adresse = new URL(route, url);
    adresse.search = new URLSearchParams({ projet, session });
    const headers = { Authorization: 'Bearer ' + jeton, 'Content-Type': 'application/json' };
    const r = await fetch(adresse, { method: corps ? 'POST' : 'GET', headers,
      body: corps ? JSON.stringify(corps) : undefined, signal: AbortSignal.timeout(6000) });
    return { statut: r.status, corps: await r.json() };
  }
  async function attendreFin(lire, tour) {
    const limite = performance.now() + 4000;
    for (;;) {
      const { corps } = await lire();
      if (corps.elements.some((e) => e.tour === tour && e.statutTour === 'completed')) return;
      assert.ok(performance.now() < limite, 'Fin du tour simulé absente.');
      await attendre(35);
    }
  }
  let trace;
  const texte1 = 'Premier message synthétique du registre.';
  const texte2 = 'Nouveau départ explicite du registre.';
  try {
    const ancienneUrl = await nouvelleUrl();
    const avant = await configuration(ancienneUrl);
    const [session, autre] = avant.sessions;
    const lireAvant = () => requete(ancienneUrl, avant.sessionJeton, session, '/journal');
    const { corps: { epoque } } = await lireAvant();
    const intention = { texte: texte1, clientId: randomUUID(), epoque };
    const premier = await requete(ancienneUrl, avant.sessionJeton, session, '/tour/demarrer', intention);
    assert.equal(premier.statut, 200);
    await attendreFin(lireAvant, premier.corps.tour);
    const urlSuivante = nouvelleUrl();
    enfant.stdin.write((generationIdentique ? 'reouvrir' : 'autre-generation') + '\n');
    const url = await urlSuivante;
    assert.notEqual(url, ancienneUrl);
    await assert.rejects(fetch(ancienneUrl, { signal: AbortSignal.timeout(2000) }));
    const apres = await configuration(url);
    assert.deepEqual(apres.sessions, avant.sessions);
    assert.equal(apres.sessionJeton, avant.sessionJeton);
    const poster = (s, charge) => requete(url, apres.sessionJeton, s, '/tour/demarrer', charge);
    const { corps: { epoque: nouvelleEpoque } } = await requete(url, apres.sessionJeton, session, '/journal');
    assert.notEqual(nouvelleEpoque, epoque);
    const ancienContexte = await poster(session, intention);
    assert.deepEqual(ancienContexte, { statut: 409, corps: { verdict: 'epoque_invalide' } });
    const reprise = { ...intention, epoque: nouvelleEpoque };
    const doublon = await poster(session, reprise);
    assert.deepEqual(doublon, { statut: 409, corps: { verdict: 'demande_deja_traitee' } });
    const conflit = await poster(session, { ...reprise, texte: texte2 });
    assert.deepEqual(conflit, { statut: 409, corps: { verdict: 'demande_conflictuelle' } });
    const nouvelle = await poster(autre, { ...reprise, clientId: randomUUID(), texte: texte2 });
    if (generationIdentique) {
      assert.equal(nouvelle.statut, 200);
      assert.equal(nouvelle.corps.verdict, 'demarre');
      await attendreFin(() => requete(url, apres.sessionJeton, autre, '/journal'), nouvelle.corps.tour);
      assert.deepEqual(await poster(session, reprise), doublon);
    } else {
      assert.deepEqual(nouvelle, { statut: 409, corps: { verdict: 'tour_actif' } });
    }
    trace = { generationIdentique, ancienContexte: ancienContexte.statut, doublon: doublon.statut,
      conflit: conflit.statut, nouvelle: nouvelle.statut };
  } finally {
    enfant.stdin.end('q\n');
    const tuer = setTimeout(() => enfant.kill(), 5000);
    try { await fin; }
    finally { clearTimeout(tuer); }
  }
  assert.equal(enfant.exitCode, 0, diagnostics);
  const [artefacts] = await readdir(dossier);
  const racine = join(dossier, artefacts);
  const fichier = join(racine, 'intentions.sqlite');
  const mesures = JSON.parse(await readFile(join(racine, 'bilan.json'), 'utf8'));
  assert.deepEqual(mesures.registre, { lecturesNatives: 1, preuvesAcceptees: generationIdentique ? 1 : 0,
    departsRpc: generationIdentique ? 2 : 1, reouvertures: 1 });
  assert.equal(mesures.requetes, generationIdentique ? 2 : 1);
  assert.equal(mesures.confirmations + mesures.remisesJsonRpc + mesures.proxy, 0);
  const db = new DatabaseSync(fichier, { readOnly: true });
  try {
    const phases = db.prepare('SELECT phase FROM intentions ORDER BY rowid').all().map(({ phase }) => phase);
    assert.deepEqual(phases, generationIdentique ? ['terminee', 'reservee'] : ['reservee']);
  } finally { db.close(); }
  const octets = await readFile(fichier);
  assert.ok(!octets.includes(Buffer.from(texte1)) && !octets.includes(Buffer.from(texte2)));
  return { ...trace, mesures, secondes: (performance.now() - debut) / 1000 };
}

const debut = performance.now();
const scenarios = [await eprouver(true), await eprouver(false)];
const bilan = { version, qualifies: scenarios.length, prevus: 2, scenarios,
  secondes: (performance.now() - debut) / 1000 };
await writeFile(join(passage, 'bilan.json'), JSON.stringify(bilan, null, 2) + '\n');
console.log(JSON.stringify({ dossierLocal: passage, ...bilan }, null, 2));
