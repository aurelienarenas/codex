import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const limite = 256 * 1024;
const identite = ['dev', 'ino', 'size', 'birthtimeNs', 'mtimeNs', 'ctimeNs', 'nlink'];

function cheminLocal(chemin) {
  if (typeof chemin !== 'string' || chemin.includes('\0')) return;
  const normalise = chemin.replace(/^\\\\\?\\(?=[a-z]:\\)/iu, '');
  if (!isAbsolute(normalise) || /^[\\/]{2}/u.test(normalise)) return;
  if (process.platform === 'win32' && normalise.slice(2).includes(':')) return;
  return resolve(normalise);
}

function enfantDe(parent, chemin) {
  const difference = relative(parent, chemin);
  return difference && difference !== '..' && !difference.startsWith('..' + sep) && !isAbsolute(difference);
}

function fichierBorne(info) {
  return info.isFile() && info.ino > 0n && info.nlink === 1n && info.size > 0n && info.size <= BigInt(limite);
}

function memeFichier(a, b) {
  return fichierBorne(a) && fichierBorne(b) && identite.every((champ) => a[champ] === b[champ]);
}

async function relever(maison, chemin) {
  const morceaux = relative(maison, chemin).split(sep);
  let dossier = maison;
  if (!(await lstat(dossier)).isDirectory()) return;
  for (const partie of morceaux.slice(0, -1)) {
    dossier = join(dossier, partie);
    if (!(await lstat(dossier)).isDirectory()) return;
  }
  const info = await lstat(chemin, { bigint: true });
  if (fichierBorne(info) && relative(chemin, await realpath(chemin)) === '') return info;
}

// Le manifeste et l’index proviennent de l’app-server isolé et de son état validé.
// Les chemins d’une requête HTTP ne sont jamais des entrées de ce lecteur.
export async function lireTraceConfirmationCanoniqueLabo({ etat, filNatif, lireFilIndexe, portee }, peutLire) {
  const { projet, session } = portee ?? {};
  const maison = cheminLocal(etat?.maison);
  const chemin = cheminLocal(filNatif?.path);
  const cwdNatif = cheminLocal(filNatif?.cwd);
  if (typeof peutLire !== 'function' || !peutLire() || !uuid.test(session ?? '') ||
      !Array.isArray(etat?.sessions) || typeof projet !== 'string' || !projet ||
      etat.sessions.filter((fil) => fil?.projet === projet || fil?.session === session).length !== 1 ||
      !etat.sessions.some((fil) => fil?.projet === projet && fil?.session === session) ||
      filNatif?.id !== session || typeof lireFilIndexe !== 'function' || typeof etat.dossierProjet !== 'function' ||
      !maison || !chemin || !cwdNatif || !enfantDe(join(maison, 'sessions'), chemin) ||
      !basename(chemin).startsWith('rollout-') || !basename(chemin).endsWith('-' + session + '.jsonl')) return;
  let fichier;
  try {
    const cwd = cheminLocal(etat.dossierProjet(projet));
    if (!cwd || relative(cwd, cwdNatif) !== '' || relative(cwd, await realpath(cwd)) !== '') return;
    async function indexConcordant() {
      if (!peutLire()) return false;
      const ligne = await lireFilIndexe(session);
      if (!peutLire() || ligne?.id !== session) return false;
      const indexe = cheminLocal(ligne.rolloutPath);
      const cwdIndexe = cheminLocal(ligne.cwd);
      return indexe && cwdIndexe && relative(chemin, indexe) === '' && relative(cwd, cwdIndexe) === '';
    }
    if (!(await indexConcordant())) return;
    const avant = await relever(maison, chemin);
    if (!avant || !peutLire()) return;
    fichier = await open(chemin, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const ouvert = await fichier.stat({ bigint: true });
    const visible = await relever(maison, chemin);
    if (!visible || !memeFichier(avant, ouvert) || !memeFichier(ouvert, visible) || !peutLire()) return;
    const octets = Buffer.alloc(Number(ouvert.size) + 1);
    let lus = 0;
    while (lus < octets.length && peutLire()) {
      const { bytesRead } = await fichier.read(octets, lus, octets.length - lus, lus);
      if (!bytesRead) break;
      lus += bytesRead;
    }
    if (!peutLire() || lus !== Number(ouvert.size)) return;
    if (!(await indexConcordant())) return;
    const apres = await fichier.stat({ bigint: true });
    const publie = await relever(maison, chemin);
    if (!publie || !memeFichier(ouvert, apres) || !memeFichier(apres, publie) || !peutLire()) return;
    const texte = new TextDecoder('utf-8', { fatal: true }).decode(octets.subarray(0, lus));
    const finLigne = texte.indexOf('\n');
    if (finLigne < 0) return;
    const meta = JSON.parse(texte.slice(0, finLigne));
    const cwdMeta = cheminLocal(meta?.payload?.cwd);
    if (meta?.type === 'session_meta' && meta.payload?.id === session && cwdMeta && relative(cwd, cwdMeta) === '') return texte;
  } catch {
    // Une preuve indisponible laisse le journal natif consultable.
  } finally { await fichier?.close().catch(() => {}); }
}
