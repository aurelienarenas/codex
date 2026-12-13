import { readFile } from 'node:fs/promises';

const fichiers = [
  ['/', 'index.html', 'text/html; charset=utf-8'],
  ['/app.mjs', 'app.mjs', 'text/javascript; charset=utf-8'],
  ['/style.css', 'style.css', 'text/css; charset=utf-8'],
];

export async function chargerRessourcesWeb(configuration) {
  const ressources = new Map(await Promise.all(fichiers.map(async ([route, fichier, type]) =>
    [route, { type, corps: await readFile(new URL('web/' + fichier, import.meta.url)) }])));
  if (configuration !== undefined) {
    ressources.set('/configuration', {
      type: 'application/json; charset=utf-8', corps: JSON.stringify(configuration),
    });
  }
  return ressources;
}
