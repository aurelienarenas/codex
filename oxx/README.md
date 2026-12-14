# Codoxx

Codoxx regroupe une CLI, un client Windows et une interface Web pour navigateur PC et mobile. Les clients partagent les mêmes sessions et confirmations par un pont HTTP local vers l’app-server de Codex. L’amont est épinglé à `rust-v0.174.0`, commit `2d42293d1d32079068f1e4ed8aa70fdbf146ec01`.

| Outil | Point d’entrée |
| --- | --- |
| Codoxx CLI | [Client en ligne de commande](cli/) |
| Codoxx Web sur PC et mobile | [Interface responsive](server/web/) |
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

### Laboratoire avec connexion

Lancer la variante `--labo-authentifie` avec `OXX_IDENTIFIANT` et un `OXX_SECRET` de laboratoire fourni dans l’environnement du processus. Utiliser un secret aléatoire réservé à ce laboratoire. Le compte donne accès au projet synthétique Catalogue. Le moteur Responses est simulé comme dans le démonstrateur.

```powershell
node server/demo-web-codex.mjs $cheminCodex0174 $dossierArtefacts --labo-authentifie
```

Ouvrir l’adresse affichée dans le navigateur ou dans OXX Windows, puis saisir les identifiants. La session CLI accepte les mêmes identifiants et permet de demander explicitement un renouvellement. Le Web renouvelle en relisant le catalogue et le journal. Le brouillon reste en mémoire tant que le compte et le projet correspondent et que la page reste ouverte. Une confirmation ou un tour incertain exige une nouvelle décision de l’utilisateur. [Session CLI](cli/#accès-authentifié)

Le compte est vérifié côté serveur et les connexions de laboratoire sont conservées en mémoire. Le jeton d’accès dure cinq minutes et le cookie de renouvellement a un terme absolu de quatre heures. Le serveur réduit la durée du jeton à ce terme. Le cookie porte les attributs `HttpOnly`, `Secure` et `SameSite=Strict`. Le retrait d’un projet invalide les jetons concernés avant renouvellement. L’instance écoute sur IPv4 local. `OXX_ORIGINE_HTTPS` permet de déclarer l’origine exacte d’un frontal HTTPS privé, à configurer et à vérifier séparément. [OWASP sur la gestion des sessions](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)

### Laboratoire avec un moteur local

Préparer la fenêtre du laboratoire et un registre d’admission Core X initialisé. Utiliser un chemin absolu sous le dossier d’artefacts pour `OXX_REGISTRE_ADMISSION_LABO`. Fournir une clé stable de 32 octets représentée par 64 caractères hexadécimaux dans `OXX_CLE_INTENTIONS_LABO`. Conserver cette clé hors du dépôt. Le mode authentifié du simulateur accepte aussi le registre partagé pour les essais CPU.

```powershell
node server/demo-web-codex.mjs $cheminCodex0174 $dossierArtefacts --qwen4-labo
```

Cette option conserve la connexion authentifiée. Elle vérifie le catalogue du moteur déjà lancé sur `127.0.0.1:18081` avec `COREX_LAB_API_KEY`, puis transmet les réponses SSE en lecture seule depuis cette adresse via un relais local. Le catalogue doit annoncer `qwen4-35b-a3b`. La vérification des poids relève du lanceur. Aucun shell n’est disponible dans ce profil. L’intention et la réservation du tour partagent une transaction. Une fin attestée par l’app-server libère les deux. Une perte de l’app-server qui empêche de corroborer la fin conserve la réservation. Cette étape utilise des projets synthétiques et un profil Codex neuf.

Pour conserver le fil de Catalogue entre deux lancements du laboratoire, précréer un dossier d’état vide sous le dossier des artefacts et transmettre son chemin absolu dans `OXX_ETAT_LABO`. Les modes `--labo-authentifie` et `--qwen4-labo` exigent alors le même registre partagé et la même clé à chaque lancement. En fin de session, saisir `q` pour fermer le service et libérer le verrou après la sortie de l’app-server. Au redémarrage, le pont exige que chaque tour restauré corresponde à une intention terminée et au même message dans le registre. Il reconstruit le fil sans remettre les confirmations antérieures. Un verrou après une coupure ou une preuve incomplète bloque la reprise automatique.

La [vérification de mise en service](MISE-EN-SERVICE.md) couvre les clients, Qwen4, l’admission, l’authentification et le confinement Windows. Le portail public sert Codoxx. La recette de bout en bout avec Qwen4 se poursuit. Pi Web et Bonsai restent disponibles en secours local.

Les résultats de laboratoire sont suivis dans la [branche de recherche Core X](https://github.com/aurelienarenas/veille-ia-locale/tree/recherche/corex-agent-qualite/recherches/corex-agent-qualite).
