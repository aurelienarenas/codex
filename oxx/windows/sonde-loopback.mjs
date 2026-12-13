import { once } from 'node:events';
import { createServer } from 'node:http';

async function ecouter(serveur) {
  const pret = once(serveur, 'listening');
  serveur.listen(0, '127.0.0.1');
  await pret;
  return 'http://127.0.0.1:' + serveur.address().port;
}

const autre = await ecouter(createServer((requete, reponse) => {
  console.log('AUTRE_ORIGINE ' + requete.url);
  reponse.writeHead(204).end();
}));

const oxx = await ecouter(createServer((requete, reponse) => {
  if (requete.url === '/preuve-webview2') {
    console.log('PAGE_CHARGEE');
    reponse.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(
      '<!doctype html><html lang="fr"><meta charset="utf-8"><title>Sonde locale OXX</title>' +
      '<h1>Sonde Windows OXX</h1><p>Interface synthétique sur boucle locale.</p>' +
      '<iframe title="Origine refusée" src="' + autre + '/iframe"></iframe><script>' +
      'fetch(' + JSON.stringify(autre + '/ressource') + ', {mode:"no-cors"}).catch(() => {}).then(async () => {' +
      'document.querySelector("iframe").remove();await fetch("/preuve-execution");' +
      'window.open(' + JSON.stringify(autre + '/popup') + ');' +
      'location.href=' + JSON.stringify(autre + '/navigation') + ';});</script>');
    return;
  }
  if (requete.url === '/preuve-execution') console.log('SCRIPT_EXECUTE');
  reponse.writeHead(204).end();
}));

console.log(oxx + '/preuve-webview2');
