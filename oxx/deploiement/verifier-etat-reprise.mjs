import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const phasesAdmission = new Set(['ouverte', 'reservee', 'effet_enregistre']);

function contenuDans(racine, chemin) {
  const difference = relative(racine, chemin);
  return Boolean(difference && !isAbsolute(difference) && difference !== '..' && !difference.startsWith('..' + sep));
}

function avecBase(chemin, lire) {
  const db = new DatabaseSync(chemin, { readOnly: true, timeout: 500 });
  try { return lire(db); }
  finally { db.close(); }
}

function lireFils(dossier) {
  const etat = join(dossier, 'etat');
  const maison = realpathSync.native(join(etat, 'codex'));
  if (!contenuDans(dossier, maison)) return { motif: 'profil_hors_etat' };
  const manifeste = join(etat, 'sessions.json');
  const fichierManifeste = lstatSync(manifeste);
  if (!fichierManifeste.isFile() || fichierManifeste.nlink !== 1 || fichierManifeste.size > 256 * 1024) {
    return { motif: 'manifeste_invalide' };
  }
  const fils = JSON.parse(readFileSync(manifeste, 'utf8'));
  if (!Array.isArray(fils) || fils.length === 0 || fils.some((fil) => !uuid.test(fil?.session ?? '')) ||
      new Set(fils.map(({ session }) => session)).size !== fils.length) return { motif: 'manifeste_invalide' };
  const bases = readdirSync(maison).filter((nom) => /^state_\d+\.sqlite$/u.test(nom));
  if (bases.length !== 1) return { motif: 'base_native_indeterminee' };
  const fichier = realpathSync.native(join(maison, bases[0]));
  if (!contenuDans(maison, fichier)) return { motif: 'base_native_hors_profil' };

  return avecBase(fichier, (db) => {
    const lireFil = db.prepare('SELECT rollout_path, history_mode FROM threads WHERE id = ?');
    let tracesLocales = 0;
    let filsPagines = 0;
    for (const { session } of fils) {
      const ligne = lireFil.get(session);
      if (!ligne || !isAbsolute(ligne.rollout_path)) continue;
      if (ligne.history_mode === 'paginated') filsPagines++;
      const local = ligne.rollout_path.replace(/^\\\\\?\\(?=[a-z]:\\)/iu, '');
      if (/^[\\/]{2}/u.test(local)) continue;
      const enClair = local.replace(/\.jsonl\.zst$/u, '.jsonl');
      const journal = [enClair, enClair + '.zst'].find(existsSync);
      if (!journal) continue;
      const reel = realpathSync.native(journal);
      const info = lstatSync(reel);
      if (contenuDans(maison, reel) && info.isFile() && info.nlink === 1 &&
          basename(reel).replace(/\.zst$/u, '').endsWith('-' + session + '.jsonl')) tracesLocales++;
    }
    return { fils: fils.length, filsPagines, tracesLocales };
  });
}

function lireRegistre(dossier) {
  const fichier = realpathSync.native(join(dossier, 'admission.sqlite'));
  if (!contenuDans(dossier, fichier)) return { motif: 'registre_hors_etat' };
  return avecBase(fichier, (db) => db.prepare(`
    SELECT phase,
      (SELECT count(*) FROM intentions WHERE phase <> 'terminee') AS intentionsOuvertes,
      (SELECT count(*) FROM travaux_ouverts) AS travauxOuverts,
      (SELECT count(*) FROM travail_exclusif) AS exclusivites,
      (SELECT count(*) FROM travaux_intentions_oxx) AS associations,
      (SELECT count(*) FROM preuves_finales) AS preuvesFinales
    FROM admission WHERE singleton = 1
  `).get() ?? { motif: 'registre_incomplet' });
}

export function examinerEtatReprise(chemin) {
  if (typeof chemin !== 'string' || !isAbsolute(chemin) || /^[\\/]{2}/u.test(chemin)) {
    return { verdict: 'inconnu', motif: 'dossier_local_requis' };
  }
  try {
    const dossier = realpathSync.native(chemin);
    const fils = lireFils(dossier);
    const registre = lireRegistre(dossier);
    if (fils.motif || registre.motif) return { verdict: 'inconnu', motif: fils.motif ?? registre.motif };
    const repos = !registre.intentionsOuvertes && !registre.travauxOuverts && !registre.exclusivites && !registre.associations;
    const phaseConnue = phasesAdmission.has(registre.phase);
    const coherent = fils.fils === fils.tracesLocales && repos && phaseConnue;
    return { verdict: coherent ? 'coherent' : 'a_verifier', ...fils,
      registre: { ...registre, phase: phaseConnue ? registre.phase : 'indeterminee' },
      profilVerrouille: existsSync(join(dossier, 'etat', '.verrou')) };
  } catch {
    return { verdict: 'inconnu', motif: 'lecture_etat_impossible' };
  }
}

export function qualifierRepriseAutomatique(etat, preuveSortieAppServer) {
  if (etat?.verdict !== 'coherent') return { autorisee: false, motif: 'etat_incoherent' };
  if (etat.profilVerrouille !== false) return { autorisee: false, motif: 'profil_verrouille' };
  if (preuveSortieAppServer !== true) return { autorisee: false, motif: 'sortie_app_server_non_prouvee' };
  return { autorisee: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const resultat = examinerEtatReprise(process.argv[2]);
  console.log(JSON.stringify(resultat));
  process.exitCode = resultat.verdict === 'coherent' ? 0 : 1;
}
