import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SQLITE_BUSY = 5;

/** Essaie de réserver le profil via une base SQLite dédiée. Renvoie null si elle est occupée. */
export function acquerirVerrouProfilLabo(cheminBase) {
  if (typeof cheminBase !== 'string' || !isAbsolute(cheminBase) || /^[\\/]{2}/u.test(cheminBase)) {
    throw new TypeError('Fichier SQLite local absolu requis.');
  }
  const base = new DatabaseSync(cheminBase, { timeout: 0 });
  try {
    base.exec('BEGIN IMMEDIATE');
  } catch (erreur) {
    base.close();
    // L’octet bas du code étendu SQLite contient le code primaire.
    if (erreur.code === 'ERR_SQLITE_ERROR' && (erreur.errcode & 0xff) === SQLITE_BUSY) {
      return null;
    }
    throw erreur;
  }

  let ferme = false;
  return {
    fermer() {
      if (ferme) return;
      base.close();
      ferme = true;
    },
  };
}
