# OXX Codex

OXX Codex regroupe une CLI, un client Windows et une interface Web pour navigateur PC et mobile. Les clients partagent les mêmes sessions et confirmations par un pont HTTP local vers l’app-server de Codex. L’amont est épinglé à `rust-v0.174.0`, commit `2d42293d1d32079068f1e4ed8aa70fdbf146ec01`.

| Outil | Point d’entrée |
| --- | --- |
| CLI | [Client en ligne de commande](cli/) |
| Web PC et mobile | [Interface responsive](server/web/) |
| Windows | [Application WebView2](windows/) |

## Essayer sur un poste de test

Utiliser Node.js 24 et le binaire Codex CLI 0.174.0. Depuis le dossier `oxx`, lancer le démonstrateur avec un dossier d’artefacts existant hors du dépôt.

```powershell
node server/demo-web-codex.mjs $cheminCodex0174 $dossierArtefacts
```

Le terminal indique l’adresse IPv4 locale. Ouvrir cette adresse dans le navigateur ou dans le client Windows. La CLI l’utilise avec son option de démonstration. La phrase « Demande une confirmation de test » affiche une confirmation. La phrase « Attends une interruption » garde un flux ouvert pour vérifier le bouton **Arrêter**. Saisir `q` dans le terminal du démonstrateur pour le fermer.

Le démonstrateur utilise un vrai app-server Codex et un moteur simulé. Il reste sur loopback avec deux sessions synthétiques et un profil neuf. Les tests de laboratoire exercent la liaison entre clients, l’annulation, les confirmations, la déduplication et la reprise.

```powershell
npm test
node eprouver-cli-app-server.mjs $cheminCodex0174 $dossierArtefacts
node server/eprouver-registre-web.mjs $cheminCodex0174 $dossierArtefacts
node server/eprouver-panne-demo-web-codex.mjs $cheminCodex0174 $dossierArtefacts
```

## Mise en service

Les clients PC, mobile et Windows doivent retrouver le même fil et permettre l’envoi, l’arrêt, la confirmation et la reconnexion avec les droits du compte courant. Un accès mobile réel nécessite une adresse HTTPS authentifiée pour l’application. Le port du démonstrateur reste local.

La [vérification de mise en service](MISE-EN-SERVICE.md) couvre les clients, Qwen4, l’admission, l’authentification et le confinement Windows. Pi Web reste la production en attendant. Le superviseur Codex officiel reste indépendant de ce projet.

Les résultats de laboratoire sont suivis dans la [branche de recherche Core X](https://github.com/aurelienarenas/veille-ia-locale/tree/recherche/corex-agent-qualite/recherches/corex-agent-qualite).
