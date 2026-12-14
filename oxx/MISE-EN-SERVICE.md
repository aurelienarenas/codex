# Mise en service d’OXX Codex

## Service candidat sur Core X

Le 13 décembre 2026, le backend OXX a démarré sur le port local 8507 avec le Qwen4 déjà chargé. Le lancement vérifie l’état prêt de Windows MXC, le profil nommé, le répertoire du projet et le mode lecture seule. Le compte est lié à un seul projet. Le contrôleur Windows charge la configuration privée et les secrets protégés par DPAPI. Le backend et la passerelle ont des commandes de démarrage et d’arrêt distinctes.

| Accès | Résultat sur le Qwen4 de Core X |
| --- | --- |
| CLI | Un tour. Réponse exacte attestée par OXX et même fil après renouvellement des droits. 50,66 s jusqu’au verdict. |
| Application Windows | La fenêtre WinForms s’authentifie et retrouve le message CLI suivi de la réponse exacte. |
| Navigateur PC et mobile émulé | Chromium retrouve le même fil dans le bon ordre, restaure l’accès après actualisation et revient à la connexion après déconnexion. Les deux vues tiennent dans leur largeur. |

La qualification actuelle de la CLI et du client Windows utilise la connexion locale à Core X. La CLI refuse les redirections, et le client Windows limite la navigation à l’origine du service. Leur parcours distant à travers la connexion Cloudflare Access reste à éprouver. Le parcours du navigateur HTTPS fait l’objet de sa propre validation.

La qualification initiale a passé 82 tests, dont 5 sur la passerelle et le contrôle de ses entrées. La suite actuelle passe 94/94. Un essai supplémentaire relie la passerelle au vrai pont OXX et à son authentification. Sur 10 requêtes, le même fil est retrouvé après renouvellement, un jeton Access expiré est refusé et la déconnexion invalide le jeton et le cookie OXX. Les deux services utilisent des ports éphémères locaux et une signature Access synthétique.

Le 14 décembre 2026, Aurélien a démarré la passerelle sur le port 18504 avec PowerShell 7.7.1. Une route de santé a validé le vrai contrôle de signature Cloudflare Access. La route principale d’`agent.aarenas.fr` sert maintenant OXX. Le navigateur authentifié dans Access affiche la connexion OXX. La route des fils exige un compte OXX. Pi Web et Bonsai restent disponibles en secours sur le port 8504, qui est la destination de retour dans le tunnel. Les validations de la connexion OXX via HTTPS, du téléphone, de l’écriture Qwen4 et du redémarrage durable restent ouvertes.

## Connexion Web par Cloudflare Access

Le compte local reste disponible pour la CLI et le client Windows. La configuration privée du service associe l’adresse `accessEmail` à l’identifiant OXX et aux projets de ce compte. La passerelle et le backend vérifient chacun l’assertion signée, l’émetteur, l’audience et l’expiration. Le backend contrôle les droits à chaque requête publique. L’activation exige la version correspondante des deux composants et une adresse explicitement autorisée. [Validation des assertions Cloudflare](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)

En copie locale avec signature synthétique, le navigateur retrouve le fil après la connexion Cloudflare sans second secret. Les 99 tests passent. L’association à une adresse réelle et la reprise HTTPS du compte restent à valider avant activation. La déconnexion Web utilise la déconnexion Access, qui s’applique à la session Cloudflare de l’organisation. [Gestion des sessions Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/)

## Démarrage Windows

Le script `deploiement/preparer-taches-windows.ps1` enregistre les tâches `Core X OXX - Backend` et `Core X OXX - Passerelle` sous le compte courant. Les tâches sont créées désactivées. Le Planificateur les exécutera à l’ouverture d’une session de ce compte après activation. Le mode interactif permet de réutiliser les secrets DPAPI existants, sans retenir le mot de passe Windows. La sonde isolée a exécuté PowerShell 7.7.1 et déchiffré un secret factice sous le même compte. [Types de session du Planificateur](https://learn.microsoft.com/windows/win32/taskschd/taskschedulerschema-logontype-principaltype-element)

```powershell
$configurationOxx = Join-Path $env:USERPROFILE '.agent-local/oxx/service.json'
& .\oxx\deploiement\preparer-taches-windows.ps1 -Configuration $configurationOxx -WhatIf
```

Le contrôle des définitions vérifie un déclencheur à la connexion, des droits limités et une exécution sans limite de durée. Chaque composant doit être transféré et contrôlé séparément. Le test du Planificateur porte sur une action CPU autonome. L’activation de la passerelle publique reste à éprouver avant de fermer son terminal.

## Disponibilité du service

La passerelle consulte la route locale versionnée `/disponibilite`. L’app-server doit répondre en RPC et confirmer que les fils attendus sont chargés. Le moteur doit répondre au catalogue authentifié et annoncer Qwen4. Le registre d’admission est consulté sans prendre de réservation ni réconcilier un tour. La sonde n’envoie aucune génération au moteur.

Sur `/health`, les verdicts `pret` et `occupe` renvoient HTTP 200 quand les journaux sont consultables. `indisponible` et `inconnu` renvoient HTTP 503. Le champ `lecture` signale séparément l’accès aux journaux. Une ancienne version du backend dépourvue du contrat renvoie `inconnu` à travers la nouvelle passerelle. Vérifier les deux composants sur la même révision avant de juger la disponibilité. Une réponse de santé ne réserve pas de GPU.

## Vérification des clients

Les quatre accès utilisent le même backend, le même moteur et les mêmes droits par projet. Le contrôle final se fait dans un projet de test avec un fil commun. Laisser Pi Web disponible jusqu’à la validation du retour arrière.

| Accès | Parcours à vérifier |
| --- | --- |
| CLI | Lister les sessions autorisées et retrouver le fil, envoyer un message, arrêter un flux et répondre à une confirmation explicite. |
| Navigateur PC | Retrouver le fil et son ordre, voir la réponse arriver, confirmer une fois et retrouver le brouillon après coupure. |
| Navigateur mobile | Rejouer le parcours sur un téléphone connecté à l’adresse HTTPS de service. Vérifier le clavier, la déconnexion et la reconnexion. |
| Application Windows | Lancer l’application depuis Windows, se connecter, reprendre le fil et exercer une confirmation. Vérifier la réouverture de la fenêtre. |

Ouvrir au moins deux accès simultanément sur le même fil. Une confirmation acceptée doit être résolue sur les autres accès. Un retour tardif ou une coupure ne doit pas créer un deuxième envoi. Un compte sans droit ne doit pouvoir ni lire le fil ni transmettre une action.

## Vérifications faites en laboratoire

- **CLI et pont.** Les 74 tests automatisés du dépôt passent ensemble. Avec le vrai app-server Codex 0.174.0 et un moteur simulé, la CLI passe les deux parcours de confirmation et d’arrêt. Une seconde remise de la même confirmation est refusée.
- **Web PC et mobile émulé.** Chromium passe 11 contrôles. Les deux vues affichent le même fil et ses neuf entrées dans le même ordre. La confirmation est transmise une seule fois. L’arrêt demandé depuis le mobile interrompt le tour lancé sur PC. À 390 px, les deux fenêtres présentent une seule colonne sans débordement horizontal.
- **Windows.** Le client WinForms x64 compile sous .NET Framework et ouvre une fenêtre WebView2 visible. La sonde locale confirme le chargement du Web et bloque les navigations vers une seconde origine. Avec le vrai app-server de labo, la fenêtre observe deux sessions. Elle affiche ensuite le message envoyé depuis la CLI et la réponse dans le même fil. Ce parcours se termine en 3,96 s avec un seul appel au moteur simulé.
- **Compte et renouvellement.** Le laboratoire vérifie un secret de compte et renouvelle les jetons d’accès associés aux droits actuels. Sur une seule instance et un seul fil, la CLI, Windows et les vues Chromium PC et mobile émulé ont retrouvé l’historique après expiration. Le brouillon PC a été conservé. Une demande lancée dans la vue mobile a reçu une seule confirmation depuis le PC. Un retrait de projet invalide les anciens jetons sur toutes les connexions concernées. Les essais utilisent un compte isolé, un port IPv4 local et un moteur simulé.
- **Admission du tour.** En laboratoire, le pont OXX enregistre l’intention et l’exclusivité dans la même transaction SQLite. Un refus ou un échec d’écriture laisse le même identifiant réutilisable. Le pont consulte l’app-server dès la fin du tour, puis libère l’exclusivité avec la preuve terminale. Le redémarrage avec une génération différente conserve le blocage quand la preuve manque. Une copie des méthodes de soumission de Pi Web a exercé la même base avec un SDK simulé.
- **Finale Qwen4.** Si le message arrive sans phase, OXX vérifie le résumé terminal de l’app-server et le dernier message achevé du même tour. Leur identifiant et leur texte doivent être identiques. Une activité postérieure, un travail encore ouvert, une interruption ou une contradiction bloque cette attestation. Le journal conserve la phase d’origine et indique que la preuve vient du résumé natif. La règle s’applique aux événements reçus en direct dans le mode Qwen4 de laboratoire.
- **Reprise du fil.** Le laboratoire persistant a retrouvé le même fil et ses identifiants après remplacement du pont et de l’app-server. Un ancien jeton, une ancienne confirmation, un envoi déjà enregistré et un registre incohérent ont été refusés. La reprise utilise une copie synthétique en lecture seule après un arrêt normal. [Démarrage et état persistant](README.md#laboratoire-avec-un-moteur-local)
- **Reprise d’une finale attestée.** Le registre enregistre l’empreinte authentifiée dans la transaction qui clôt l’intention. Le journal de service publie l’attestation après validation de cette transaction. À la reprise, l’identifiant natif du message, le tour, le fil, le projet et le texte doivent correspondre à la preuve. La projection paginée de l’app-server conserve l’identifiant. Le banc natif a restauré une finale sans phase et refusé l’attestation après corruption de l’empreinte, tout en préservant l’accès autorisé au fil et le refus des doublons. L’épreuve utilise un moteur factice. La suite actuelle passe 93/93.
- **Écriture Windows.** Le vrai pont HTTP et le vrai app-server ont exercé une permission MXC limitée au fichier témoin et au tour. L’accord a modifié les octets attendus. Le refus a laissé le témoin intact. Les essais utilisent un modèle factice et un fichier désigné par l’opérateur du banc. Le mode général Qwen4 de laboratoire reste en lecture seule.
- **Refus d’une modification supplémentaire.** Lorsqu’une demande native de modification de fichiers arrive pour le tour actif, le pont la décline si l’opération réclame une autorisation supplémentaire. Le protocole de cette demande ne fournit pas la liste précise des fichiers. Les accords exacts déjà enregistrés conservent leur portée. Le journal rapproche la décision de la résolution native et le rejeu ne déclenche pas un second envoi. Sur deux copies A04 avec fournisseur simulé, deux écritures exactes aboutissent et six demandes supplémentaires sont refusées. Aucune modification du service en cours durant cette qualification.
- **Reprise après retrait d’un projet.** Une copie du pont et du vrai app-server reprend quatre fils après redémarrage normal. Deux anciens jetons rendent 401. Les deux journaux révoqués et leurs tentatives de départ rendent 403. Les deux fils autorisés continuent avec le contexte commun. Le banc couvre 12 requêtes au fournisseur simulé en 1,87 s. Les contrôles portent sur les droits de projet et le pont HTTP local. [Épreuve de reprise](https://github.com/aurelienarenas/veille-ia-locale/blob/9b93e0023f4c3833d66a44291be9f00114f2e769/recherches/corex-agent-qualite/comparaison-agents/MEMOIRE.md#redémarrage-du-pont-et-de-lapp-server)
- **Traduction Responses en laboratoire.** Le relais accepte un adaptateur injecté par le banc avant de transmettre le flux au client. La configuration de service ne l’expose pas et le mode production refuse son activation. Avec le vrai app-server, le vrai pont et un fournisseur simulé, deux écritures exactes aboutissent et six demandes supplémentaires sont refusées. Deux coupures après l’annonce de l’appel laissent les copies intactes. [Épreuve du contrat Responses](https://github.com/aurelienarenas/veille-ia-locale/blob/recherche/corex-agent-qualite/recherches/corex-agent-qualite/comparaison-agents/MATRICE-CONFIRMATION.md#contrat-responses-et-traduction-en-laboratoire)
- **Budget de génération en laboratoire.** Le relais transmet la limite déclarée de la demande à l’adaptateur injecté. Le banc a reproduit avec deux versions CPU de llama.cpp un arrêt à la limite signalé comme `response.completed`. L’adaptateur écarte le flux adapté si un budget déclaré est épuisé ou invérifiable, avant de rendre un appel d’outil au client. Sur les deux copies A04, un patch annoncé complet à la limite reste sans effet même après accord d’écriture. [Épreuve de la limite](https://github.com/aurelienarenas/veille-ia-locale/blob/recherche/corex-agent-qualite/recherches/corex-agent-qualite/comparaison-agents/MATRICE-CONFIRMATION.md#fin-de-flux-au-plafond-de-génération)
- **Remplacement d’un fil après retrait d’une source.** Le banc suspend l’association projet–fil dans une base SQLite et vérifie que l’ancien journal chargé disparaît des routes client. Le voisin reste accessible. Après redémarrage, la publication accepte un seul nouveau fil pour la révision suspendue. Deux départs préparés avant retrait sont refusés avant tout appel au fournisseur. La preuve utilise le vrai app-server avec un fournisseur simulé et un pont local éphémère. Le marqueur de reconstruction est fourni par le banc. [Épreuve de la liaison durable](https://github.com/aurelienarenas/veille-ia-locale/blob/recherche/corex-agent-qualite/recherches/corex-agent-qualite/comparaison-agents/MEMOIRE.md#liaison-durable-entre-projet-et-fil)
- **Verrou du profil de laboratoire.** Sur Windows, une base SQLite dédiée accepte un seul propriétaire à la fois et permet une nouvelle acquisition après sa perte. Un enfant Node détaché répond encore après réacquisition du verrou. La reprise du profil exige donc une vérification séparée du processus app-server résiduel. Le test utilise uniquement des bases temporaires et un témoin local.

## Moteur et permissions

1. Raccorder tous les chemins de service qui utilisent le moteur à la même autorité. Vérifier la libération avec les événements du SDK Pi Web et réconcilier la reprise d’un app-server réellement remplacé. Attester la réservation et choisir le moteur du laboratoire pour le premier essai Qwen4.
2. Exercer le streaming, l’arrêt et les confirmations avec de vraies réponses Qwen4 sur une mission synthétique. Vérifier qu’une action refusée ne produit aucun effet et que le retour d’une action autorisée est associé au bon tour.
3. Vérifier le confinement Windows dans une copie synthétique. L’action autorisée doit modifier uniquement son fichier cible. Le refus et l’accord expiré doivent laisser les témoins intacts.
4. Qualifier le même parcours sur un téléphone via le frontal HTTPS privé, y compris renouvellement et reconnexion. Relier la gestion des comptes au périmètre de service et vérifier la reprise persistante des intentions lors du remplacement de l’app-server. Tester le retrait d’un droit avec une réponse en cours. Les interfaces internes au moteur restent locales.
5. Rejouer les workflows réellement utilisés sur des copies comparables. Conserver la version du moteur, les verdicts de non-régression et la procédure de retour à Pi Web. En cas d’échec des contrôles, Pi Web reste la voie de production.

Le démonstrateur du dépôt permet de vérifier les interfaces avant cette qualification. Son moteur et ses comptes sont synthétiques. Les preuves obtenues avec ce démonstrateur restent distinctes des essais sur Qwen4 et sur un téléphone réel.
