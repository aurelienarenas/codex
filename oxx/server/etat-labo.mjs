import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

const identifiantProjet = /^(?!(?:aux|con|nul|prn|com[0-9]|lpt[0-9])$)[a-z0-9][a-z0-9_-]*$/u;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;

async function lstatSiPresent(chemin) {
  try { return await lstat(chemin, { bigint: true }); }
  catch (erreur) {
    if (erreur.code !== 'ENOENT') throw erreur;
    return null;
  }
}

async function preparerDossier(chemin) {
  try { await mkdir(chemin, { mode: 0o700 }); }
  catch (erreur) { if (erreur.code !== 'EEXIST') throw erreur; }
  if (!(await lstat(chemin)).isDirectory()) throw new Error('Dossier d’état de laboratoire invalide.');
}

async function verifierContenu(dossier) {
  for (const nom of await readdir(dossier)) {
    const chemin = join(dossier, nom);
    const info = await lstat(chemin);
    if (info.isDirectory()) await verifierContenu(chemin);
    else if (!info.isFile() || info.nlink !== 1) throw new Error('Entrée liée ou spéciale dans l’état du laboratoire.');
  }
}

function validerSessions(sessions, projets) {
  if (!Array.isArray(sessions) || sessions.length !== projets.size) throw new Error('Manifeste des sessions invalide.');
  const parProjet = new Map();
  const fils = new Set();
  for (const entree of sessions) {
    if (!entree || Object.keys(entree).length !== 2 || !Object.hasOwn(entree, 'projet') || !Object.hasOwn(entree, 'session') ||
        !projets.has(entree.projet) || parProjet.has(entree.projet) || typeof entree.session !== 'string' || !uuid.test(entree.session)) {
      throw new Error('Manifeste des sessions invalide.');
    }
    const session = entree.session.toLowerCase();
    if (fils.has(session)) throw new Error('Manifeste des sessions invalide.');
    fils.add(session);
    parProjet.set(entree.projet, session);
  }
  return Object.freeze([...projets.keys()].map((projet) => Object.freeze({ projet, session: parProjet.get(projet) })));
}

async function publierManifeste(dossier, manifeste, sessions) {
  const temporaire = join(dossier, `.sessions-${randomUUID()}.tmp`);
  const fichier = await open(temporaire, 'wx', 0o600);
  try {
    try {
      await fichier.writeFile(`${JSON.stringify(sessions, null, 2)}\n`, 'utf8');
      await fichier.sync();
    } finally { await fichier.close(); }
    await rename(temporaire, manifeste);
  } catch (erreur) {
    await unlink(temporaire).catch(() => {});
    throw erreur;
  }
}

export async function ouvrirEtatLabo(cheminAbsolu, { parent, projets }) {
  if (typeof cheminAbsolu !== 'string' || !isAbsolute(cheminAbsolu) || typeof parent !== 'string' || !isAbsolute(parent) ||
      !Array.isArray(projets) || projets.length === 0 || [...projets].some((projet) => typeof projet !== 'string' || !identifiantProjet.test(projet)) ||
      new Set(projets).size !== projets.length) {
    throw new Error('Chemins absolus et projets de laboratoire uniques requis.');
  }
  const parentCanonique = await realpath(parent);
  const dossier = await realpath(cheminAbsolu);
  const distance = relative(parentCanonique, dossier);
  if (!distance || isAbsolute(distance) || distance === '..' || distance.startsWith(`..${sep}`) || !(await lstat(dossier)).isDirectory()) {
    throw new Error('Le dossier d’état du laboratoire doit être strictement sous le dossier d’artefacts.');
  }

  const cheminVerrou = join(dossier, '.verrou');
  let verrou;
  try { verrou = await open(cheminVerrou, 'wx', 0o600); }
  catch (erreur) {
    if (erreur.code === 'EEXIST') throw new Error('Dossier d’état du laboratoire déjà verrouillé.', { cause: erreur });
    throw erreur;
  }
  let identiteVerrou;
  let sessions = null;
  let ecriture;
  let fermeture;
  function fermer() {
    return fermeture ??= (async () => {
      await ecriture?.catch(() => {});
      try {
        const info = await lstatSiPresent(cheminVerrou);
        if (info && identiteVerrou && info.dev === identiteVerrou.dev && info.ino === identiteVerrou.ino) await unlink(cheminVerrou);
      } finally { await verrou.close(); }
    })();
  }

  try {
    identiteVerrou = await verrou.stat({ bigint: true });
    const maison = join(dossier, 'codex');
    const racineProjets = join(dossier, 'projets');
    const dossiersProjet = new Map(projets.map((projet) => [projet, join(racineProjets, projet)]));
    const manifeste = join(dossier, 'sessions.json');
    await preparerDossier(maison);
    await preparerDossier(racineProjets);
    await verifierContenu(maison);
    await verifierContenu(racineProjets);
    for (const chemin of dossiersProjet.values()) await preparerDossier(chemin);
    const infoManifeste = await lstatSiPresent(manifeste);
    if (infoManifeste) {
      if (!infoManifeste.isFile() || infoManifeste.nlink !== 1n) throw new Error('Manifeste des sessions invalide.');
      sessions = validerSessions(JSON.parse(await readFile(manifeste, 'utf8')), dossiersProjet);
    } else if ((await readdir(maison)).some((nom) => nom !== 'config.toml')) {
      throw new Error('Manifeste des sessions absent pour un profil de laboratoire déjà utilisé.');
    }

    return {
      maison,
      dossierProjet(projet) {
        if (!dossiersProjet.has(projet)) throw new Error('Projet de laboratoire inconnu.');
        return dossiersProjet.get(projet);
      },
      get sessions() { return sessions; },
      async enregistrerSessions(nouvellesSessions) {
        if (fermeture || ecriture) throw new Error('État du laboratoire indisponible pour l’enregistrement des sessions.');
        const validees = validerSessions(nouvellesSessions, dossiersProjet);
        if (sessions) {
          if (validees.every((entree, index) => entree.session === sessions[index].session)) return;
          throw new Error('Le manifeste des sessions du laboratoire existe déjà.');
        }
        ecriture = publierManifeste(dossier, manifeste, validees);
        try {
          await ecriture;
          sessions = validees;
        } finally { ecriture = undefined; }
      },
      fermer,
    };
  } catch (erreur) {
    await fermer();
    throw erreur;
  }
}
