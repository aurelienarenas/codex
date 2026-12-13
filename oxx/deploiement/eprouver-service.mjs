import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as attendre } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const origine = 'http://127.0.0.1:8507';
const debut = performance.now();
const repere = 'SERVICE-OXX-241';
const texte = `Réponds uniquement par ${repere}.`;
const { OXX_IDENTIFIANT, OXX_SECRET } = process.env;
assert.ok(OXX_IDENTIFIANT && OXX_SECRET, 'Identifiants OXX requis sur la machine.');
const res = await fetch(origine + '/configuration', { signal: AbortSignal.timeout(5000), redirect: 'error' });
assert.equal(res.status, 200);
assert.deepEqual(await res.json(), { authentification: true, tours: true, moteur: 'Qwen4' });
assert.equal((await fetch(origine + '/sessions', { signal: AbortSignal.timeout(5000), redirect: 'error' })).status, 401);

const cli = fileURLToPath(new URL('../cli/oxx.mjs', import.meta.url));
const enfant = spawn(process.execPath, [cli, 'session', '--url', origine, '--loopback'],
  { windowsHide: true, env: { ...process.env, OXX_IDENTIFIANT, OXX_SECRET } });
const sortie = once(enfant, 'close');
enfant.stderr.resume();
enfant.stdin.on('error', () => {});
const lignes = createInterface({ input: enfant.stdout })[Symbol.asyncIterator]();
async function commander(...args) {
  enfant.stdin.write(JSON.stringify(args) + '\n');
  const { value } = await Promise.race([
    lignes.next(),
    sortie.then(() => assert.fail('Le client CLI a quitté avant réponse.')),
  ]);
  assert.ok(value && !value.includes(OXX_SECRET), 'Réponse CLI inexploitable.');
  const resultat = JSON.parse(value);
  if (resultat.erreur) throw new Error('La CLI a refusé la commande ' + args[0] + '.');
  return resultat;
}

try {
  assert.equal((await commander('connexion')).verdict, 'connexion');
  const { sessions } = await commander('sessions');
  assert.equal(sessions.length, 1);
  const [session] = sessions;
  assert.equal(session.projet, 'projets');
  const cible = ['--projet', session.projet, '--session', session.session];
  const avant = await commander('journal', ...cible);
  const lance = await commander('demarrer', ...cible, '--epoque', avant.epoque, '--texte', texte);
  assert.equal(lance.verdict, 'demarre');
  const limite = performance.now() + 130_000;
  let final;
  do {
    const journal = await commander('journal', ...cible);
    final = journal.elements.find((ligne) => ligne.tour === lance.tour &&
      ligne.type === 'agentMessage' && ligne.statutTour === 'completed' && ligne.finaleAttestee);
    if (!final) await attendre(500);
  } while (!final && performance.now() < limite);
  assert.equal(final?.texte.trim(), repere, 'La réponse exacte et attestée manque.');
  assert.equal((await commander('renouveler')).verdict, 'renouveler');
  const apres = await commander('journal', ...cible);
  assert.equal(apres.epoque, avant.epoque);
  assert.ok(apres.elements.some((ligne) => ligne.cle === final.cle && ligne.texte.trim() === repere));
  assert.equal((await commander('deconnexion')).verdict, 'deconnexion');
  console.log(JSON.stringify({ authentifie: true, memeFil: true, reponseExacte: true, finaleAttestee: true,
    secondes: (performance.now() - debut) / 1000 }));
} finally {
  enfant.stdin.end();
  const limiteFermeture = setTimeout(() => enfant.kill(), 5000);
  try { await sortie; } finally { clearTimeout(limiteFermeture); }
}
