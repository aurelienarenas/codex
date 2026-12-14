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

Sur la passerelle interactive réelle, une connexion de test locale lit le catalogue et le journal. L’expiration du jeton est constatée à 300,21 s. Le renouvellement donne un nouveau jeton et retrouve le même fil et la même époque. L’ancien jeton reste refusé. Après déconnexion de cette session de test, son nouveau jeton et son cookie sont également refusés. Les onze contrôles HTTP du parcours ont les statuts attendus et aucun tour n’est envoyé au moteur. Côté public, une requête anonyme sur la route des fils reçoit une redirection 302 vers Cloudflare Access. La lecture authentifiée par cette route HTTPS reste à vérifier sur PC et téléphone.

Le 14 décembre à 07 h 54 (heure de Paris), l’onglet PC déjà ouvert affiche « Connexion interrompue » avec le catalogue en mémoire. Un onglet de contrôle sur la même adresse ouvre la connexion Cloudflare Access. La lecture du journal par HTTPS attend une nouvelle session Cloudflare. La passerelle locale répond indépendamment à sa sonde. Aucun code de connexion n’a été demandé pendant ce relevé.

Au nouveau relevé du matin, l’onglet du portail affiche encore « Connexion interrompue ». Un onglet vierge de contrôle ouvre le formulaire Cloudflare Access. La passerelle locale répond `pret` et le backend actif renvoie 404 sur le contrat de disponibilité. La vérification du même fil sur HTTPS reste à faire après reconnexion dans la fenêtre de validation.

## Connexion Web par Cloudflare Access

Le compte local reste disponible pour la CLI et le client Windows. La configuration privée du service associe l’adresse `accessEmail` à l’identifiant OXX et aux projets de ce compte. La passerelle et le backend vérifient chacun l’assertion signée, l’émetteur, l’audience et l’expiration. Le backend contrôle les droits à chaque requête publique. L’activation exige la version correspondante des deux composants et une adresse explicitement autorisée. [Validation des assertions Cloudflare](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)

En copie locale avec signature synthétique, le navigateur retrouve le fil après la connexion Cloudflare sans second secret. Les 99 tests passent. L’association à une adresse réelle et la reprise HTTPS du compte restent à valider avant activation. La déconnexion Web utilise la déconnexion Access, qui s’applique à la session Cloudflare de l’organisation. [Gestion des sessions Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/)

Le service accepte aussi `accessComptes`, exclusif de `accessEmail`. Chaque entrée associe l’adresse e-mail signée à un identifiant distinct et à une liste de projets explicite. Le service actuel expose le projet `projets`. Attribuer ce nom à deux comptes leur donne accès aux mêmes fils de ce projet. Une liste vide refuse cet accès. Les valeurs d’adresse restent dans la configuration privée du backend. Le compte local sert au canal de secours en boucle locale. En mode public Cloudflare, la connexion au catalogue utilise seulement l’assertion signée.

Le contrôle local vérifie deux assertions signées avec des périmètres séparés, un projet explicitement commun, une assertion tierce refusée et dix configurations de démarrage. Les 25 tests du pont passent en 5,47 s et les 218 tests du fork en 6,58 s. Pour activer, reprendre les adresses exactes de la politique Cloudflare et les droits de chacun. Suivre la fenêtre de transfert du backend puis de la passerelle, et vérifier le code e-mail, la lecture du même fil et le refus d’un accès hors périmètre. Garder la configuration et la révision précédentes pour le retour.

Le banc `oxx/deploiement/eprouver-acces-cli.mjs` accepte `--web-cli` suivi du chemin absolu du script JavaScript Playwright CLI, après les chemins des artefacts et d’OpenSSL. En trois passages TLS en boucle locale, le vrai pont et la vraie passerelle servent deux comptes autorisés avec des fils distincts. Chaque compte relit le sien après rechargement à 320 pixels. Les deux lectures hors périmètre et le compte tiers sont refusés. Les 35 requêtes Web par passage traversent la passerelle. Aucun mot de passe local, jeton Codoxx ou tour n’est envoyé. Le volet Chromium prend de 9,71 à 9,97 s. Le bord Cloudflare et les assertions sont synthétiques. Le code envoyé par e-mail et l’accès HTTPS sur les appareils réels restent à valider.

Le même banc accepte `--windows-exe` suivi du chemin absolu du client compilé. Sur trois passages, le vrai client Windows lit le même fil que la CLI et Chromium à travers la passerelle. Chaque lecture Windows reçoit un HTTP 200 sur le fil exact, avec sept requêtes TLS en 1,88 à 1,94 s et aucun envoi de tour. UI Automation confirme le texte du fil et l’absence du formulaire de connexion locale. La confiance TLS du WebView2 de copie est limitée à la clé de la fixture. La recette avec le compte réel et le portail public reste ouverte.

### Identités de service Cloudflare Access (opt-in)

Les agents CLI, Windows et navigateur peuvent avoir chacun une identité de service Access (Service Token). Elle est distincte des comptes humains, qui restent configurés par `accessComptes` ou `accessEmail`. Le mode est désactivé par défaut. Il s’active par la clé `accessServices` de `service.json`, qui donne le chemin absolu d’un fichier JSON privé. Le contrôleur Windows transmet seulement ce chemin au backend, par la variable `OXX_ACCESS_SERVICES`. Il retire cette variable pour la passerelle et pour tout lancement qui n’a pas choisi ce mode. Le backend lit et valide le fichier avant de lancer l’app-server, puis passe les services au pont. Il n’écrit pas le fichier. Les erreurs ne citent ni le chemin, ni les Client IDs, ni les adresses.

Gabarit du fichier privé. Les valeurs sont fictives et doivent être remplacées hors du dépôt :

```json
{
  "version": 1,
  "services": [
    { "canal": "cli", "clientId": "<client-id-cli>.access", "identifiant": "agent-cli", "projets": ["projets"], "revoque": false },
    { "canal": "windows", "clientId": "<client-id-windows>.access", "identifiant": "agent-windows", "projets": ["projets"], "revoque": false },
    { "canal": "navigateur", "clientId": "<client-id-navigateur>.access", "identifiant": "agent-navigateur", "projets": ["projets"], "revoque": false }
  ]
}
```

Extrait de `service.json`, en plus des clés humaines `accessComptes` ou `accessEmail`, `accessIssuer` et `accessAudience` :

```json
"accessServices": "C:\\chemin\\prive\\services-access.json"
```

Le démarrage échoue dans chacun des cas suivants :

- le fichier est absent, relatif, sans extension `.json`, dépasse 16 Kio, n’est pas en UTF-8 ou n’est pas un JSON valide ;
- l’enveloppe n’est pas exactement `{version: 1, services}` ;
- la liste est vide ou contient plus de trois entrées ;
- une entrée n’a pas exactement les champs `canal`, `clientId`, `identifiant`, `projets` et `revoque` ;
- un canal n’est pas `cli`, `windows` ou `navigateur`, ou figure deux fois ;
- un Client ID est mal formé ou figure deux fois, casse ignorée ;
- un identifiant reprend celui d’un humain ou du compte local, casse ignorée, ou figure deux fois ;
- `projets` est vide ou contient autre chose que `projets` ;
- `revoque` n’est pas un booléen ;
- les services sont fournis sans configuration humaine Access.

Le fichier ne contient jamais de Client Secret. Le secret reste dans le magasin de chaque client, et ce lot ne modifie pas les clients. `revoque: true` laisse démarrer le backend, puis refuse ce service avec 403 `acces_revoque`. Sans fichier de services, une assertion de service signée n’obtient aucun projet (403 `aucun_projet`).

**Sauvegarde et retour.**

1. Copier `service.json` et noter la révision active du backend.
2. Déposer le fichier privé hors du dépôt, avec une ACL limitée au compte du service.
3. Ajouter `accessServices` à `service.json`.
4. Redémarrer le backend dans la fenêtre de transfert. Un refus de démarrage laisse le service arrêté, sans app-server lancé.
5. Vérifier qu’un humain lit toujours son fil, puis vérifier chaque canal.

Pour couper un seul agent, passer son `revoque` à `true` et redémarrer le backend. Pour revenir en arrière, restaurer la copie de `service.json` sans `accessServices` et redémarrer le backend. Les humains gardent alors leur accès. Supprimer ensuite le fichier privé si besoin.

Tests à lancer : `node --test oxx/server/pont-loopback.test.mjs`. Ils démarrent le vrai backend en mode `--service` jusqu’au refus du registre, ce qui prouve que le fichier est chargé. Ils couvrent aussi 22 refus sans fuite, ainsi que la révocation et l’absence de services sur le pont. L’épreuve `eprouver-panne-demo-web-codex.mjs` vérifie en plus que la variable est ignorée hors mode service.

**Avant mise en production, ces étapes restent nécessaires :**

- créer les trois Service Tokens dans Cloudflare Zero Trust ;
- ajouter une politique `Service Auth` sur l’application Access pour ces trois jetons ;
- capturer une assertion JWT réelle émise pour un Service Token, afin de vérifier la forme `common_name`/`sub` attendue par `acces-cloudflare.mjs`. Cette forme est documentée, mais pas encore mesurée sur le compte ;
- exécuter la recette des trois clients avec leurs vrais jetons.

Aucune de ces étapes n’est faite dans ce lot, et le mode ne doit pas être activé en production avant.

## Démarrage Windows

Le script `deploiement/preparer-taches-windows.ps1` enregistre les tâches `Core X OXX - Backend` et `Core X OXX - Passerelle` sous le compte courant. Les tâches sont créées désactivées. Le Planificateur les exécutera à l’ouverture d’une session de ce compte après activation. Le mode interactif permet de réutiliser les secrets DPAPI existants, sans retenir le mot de passe Windows. La sonde isolée a exécuté PowerShell 7.7.1 et déchiffré un secret factice sous le même compte. [Types de session du Planificateur](https://learn.microsoft.com/windows/win32/taskschd/taskschedulerschema-logontype-principaltype-element)

```powershell
$configurationOxx = Join-Path $env:USERPROFILE '.agent-local/oxx/service.json'
& .\oxx\deploiement\preparer-taches-windows.ps1 -Configuration $configurationOxx -WhatIf
```

Le contrôle des définitions vérifie un déclencheur à la connexion, des droits limités et une exécution sans limite de durée. Chaque composant doit être transféré et contrôlé séparément.

Le 14 décembre, le Planificateur réel a lancé la passerelle de laboratoire avec le compte courant et des droits limités. Le premier essai désignait correctement le propriétaire du port mais laissait le processus attendre la fin de son entrée standard pendant l’arrêt. Fermer cette entrée après le signal `q` a permis au processus de sortir proprement.

Trois répétitions de la sonde ci-dessous passent, soit six démarrages, six arrêts et neuf refus HTTP en 6,20 à 8,12 s par passage. Le premier refus vérifié arrive en 1,66 à 2,77 s. Chaque passage contrôle le SID du processus Node, son parent PowerShell, l’écoute unique, le résultat final du Planificateur et le nouveau propriétaire après relance. Une demande de démarrage supplémentaire conserve le propriétaire. Une origine fictive et un port loopback éphémère permettent de vérifier les refus avant toute requête au backend.

```powershell
& .\oxx\deploiement\eprouver-tache-passerelle.ps1
```

Le transfert de la passerelle publique reste à exécuter dans une fenêtre où l’ancien propriétaire peut sortir proprement. Vérifier la compatibilité avec `/disponibilite` du backend 8507, puis retrouver le même fil dans le navigateur HTTPS authentifié après avoir démarré la tâche sur 18504. Si la vérification échoue, désactiver la tâche et rétablir la passerelle précédente sur le même port. La route du tunnel reste identique.

Le relevé du 14 décembre confirme que les deux tâches de service sont déjà enregistrées et désactivées sous le compte courant. Chacune utilise PowerShell 7, des droits limités et un déclencheur à la connexion. Le Planificateur porte un réglage de trois reprises sur échec de lancement. La commande `-WhatIf` vérifie 2/2 actions, leur configuration et le SID attendu en 1,39 s, sans réenregistrement. La passerelle de production répond toujours depuis son lancement interactif sur 18504.

La répétition `-Transfert` utilise le même port de laboratoire pour un lancement direct, la tâche du Planificateur, puis un retour au lancement direct. Une tentative de lancer la tâche avant la sortie du premier propriétaire échoue et laisse la passerelle initiale joignable. Deux parcours passent avec un premier refus HTTP conforme après 3,33 à 3,62 s depuis l’ordre de transfert et 2,27 à 2,74 s depuis l’ordre de retour. Chacun observe aussi une connexion indisponible avant le transfert et avant le retour, puis vérifie la même configuration et un nouveau propriétaire à chaque fois. Le passage complet prend 10,57 à 12,30 s.

```powershell
& .\oxx\deploiement\eprouver-tache-passerelle.ps1 -Transfert
```

Cette durée locale inclut les contrôles du banc. Elle donne un repère pour choisir la fenêtre de transfert. La passerelle actuelle ferme son écoute avant que la suivante puisse la reprendre. Le terminal encore ouvert peut exécuter une révision du contrôleur antérieure au correctif d’arrêt. Avant activation sur 18504, vérifier le propriétaire, le même fil via HTTPS avec les droits du compte, puis la sortie de l’ancien processus et la libération de l’écoute. Une fois la tâche démarrée, répéter la lecture authentifiée et le renouvellement des droits. En retour arrière, empêcher d’abord les relances de la tâche et vérifier la sortie de son propre processus avant de relancer la version précédente.

Le banc combiné garde le même backend candidat et remplace successivement la passerelle directe par une tâche temporaire du Planificateur, puis par une nouvelle passerelle directe. À chaque étape, la santé est `pret` et le même jeton retrouve le même fil, la même époque et les deux entrées ordonnées. Les trois lectures authentifiées aboutissent. Les accès anonymes et hors projet sont refusés à chaque étape et l’empreinte SQLite de la finale est identique après le cycle. Chaque parcours compte une génération simulée initiale et zéro rejeu. Les deux parcours aboutissent en 17,61 et 20,13 s, avec reprise complète du journal en 4,20 à 4,31 s au transfert et en 2,97 à 2,98 s au retour. Chaque parcours observe deux intervalles sans écoute.

```powershell
node oxx/deploiement/eprouver-compatibilite-backend.mjs $codex0174 --transfert-passerelle
```

Le contrôleur de copie est lancé par le vrai Planificateur. Le transport de laboratoire pointe exclusivement vers le backend candidat sur un port éphémère. Le contrôle de l’ouverture de session Windows, des relances automatiques et de la lecture par HTTPS reste à effectuer en situation réelle.

Le relevé direct du backend actif sur 8507 le 14 décembre rend HTTP 404 `route_inconnue` pour `/disponibilite`. La passerelle candidate conclut donc `inconnu`, alors que la passerelle interactive sur 18504 répond encore `pret`. Les tâches désactivées correspondent au même fichier de configuration et aucun service n’a été arrêté. Le transfert requiert d’abord un backend compatible, avec reprise du journal, des intentions et des droits validée dans la fenêtre de service. La commande de contrôle locale, sans génération, est `node oxx/deploiement/passerelle.mjs health`.

En laboratoire, le passage du backend OXX `54a85d5` au candidat et le retour à `54a85d5` conservent le même fil, ses deux entrées et l’empreinte persistée de la réponse attestée. Avec la même passerelle, l’ancienne route renvoie 404, le candidat annonce `pret`, puis la route renvoie 404 au retour. Après chaque relance, le compte se reconnecte et retrouve le journal. Le banc refuse l’accès anonyme, le projet hors droits, les anciens jeton et cookie, l’ancienne époque et la répétition de la demande. Une seule requête atteint le simulateur pendant le cycle, avant le premier arrêt. La production tourne sur une version active dont le 404 ne suffit pas à identifier la révision.

Deux répétitions du cycle durent de 2,61 à 2,79 s. Le candidat est prêt de 464 à 510 ms après l’arrêt et les contrôles du compte et du journal aboutissent de 652 à 710 ms après l’arrêt. À partir du début du retour, le backend historique répond de nouveau après 458 à 488 ms et son journal authentifié assure la continuité de 627 à 669 ms. Le redémarrage du candidat seul retrouve aussi le journal. Les essais utilisent Codex 0.174.0, des données synthétiques, des ports loopback éphémères et le simulateur local. Les mesures laissent à vérifier la reprise de service sous le Planificateur, avec Qwen4 et par HTTPS.

```powershell
node oxx/deploiement/eprouver-compatibilite-backend.mjs $codex0174 --migration
```

À la reprise, OXX vérifie chaque tour du journal natif complet contre les intentions terminées du fil. Le nombre doit correspondre et chaque identifiant de tour doit être unique. Un journal tronqué ou qui répète un tour est refusé. Un fil neuf sans intention peut ouvrir un journal vide. La [suite OXX](server/registre-intentions.test.mjs) couvre ces quatre cas et vérifie aussi la conservation de la réponse attestée après réouverture.

Avant la permutation réelle, fermer les nouveaux départs et confirmer la fin des intentions actives. Conserver ensemble la sauvegarde du registre, le profil et son manifeste, puis vérifier que le journal natif choisi reste associé au profil et au même fil. Après arrêt de l’ancien backend, attendre la sortie de l’app-server et la libération du profil et du port. Reprendre le backend avec l’admission fermée. Vérifier `lecture=true`, le même journal depuis le compte authentifié, le refus des nouveaux tours et l’état du moteur sur sa propre route. Après validation du chemin de retour et sous une fermeture indépendante des entrées, la réouverture du registre doit rendre `tours=pret`. Vérifier ensuite ce contrat avant le transfert de la passerelle.

Le parcours `--reprise-fermee` garde le registre réservé pendant un arrêt et une reprise du backend candidat. La passerelle renvoie 503 avec `lecture=true` pendant la fermeture. Le journal authentifié et son empreinte restent disponibles avant et après le remplacement. Deux tentatives de départ sont refusées avant inscription et le fournisseur simulé compte une seule requête, celle du tour initial. La santé redevient 200 après réouverture du registre de copie. Deux passages complets aboutissent en 1,91 et 2,41 s. La suite OXX passe 151/151. La bascule du registre et le fournisseur sont de laboratoire. L’ouverture de session Windows, les relances automatiques du backend, la connexion HTTPS et la fin native du calcul restent à éprouver.

```powershell
node oxx/deploiement/eprouver-compatibilite-backend.mjs $codex0174 --reprise-fermee
```

Le parcours `--relance-planifiee` crée une tâche temporaire sous le compte courant, avec droits limités et un intervalle de relance configuré à une minute. Son unique démarrage manuel lance le vrai backend de copie et l’app-server. Le propriétaire du port éphémère, sa filiation et le premier journal authentifié sont vérifiés. Une sortie de code 42 est ensuite injectée après arrêt de l’app-server et libération du profil. Sur deux passages, le Planificateur conserve le résultat 42 et aucune relance native n’est observée dans les 78 secondes. Le parcours retourne un échec de qualification et retire sa tâche temporaire. La procédure de production ne peut donc pas compter sur cette relance pour le moment. Le prochain essai doit qualifier une reprise bornée du backend après une sortie en erreur, avec journal continu et arrêt volontaire respecté. [Réglage Windows de relance](https://learn.microsoft.com/windows/win32/taskschd/taskschedulerschema-restartonfailure-settingstype-element)

```powershell
node oxx/deploiement/eprouver-compatibilite-backend.mjs $codex0174 --relance-planifiee
```

Le témoin sans backend échoue à lancer son action car son répertoire de travail manque. Après création du répertoire, le Planificateur lance l’action de lui-même à 61,61 s sur le même réglage, soit 1/1 reprise de lancement. Ce témoin et les deux parcours backend distinguent le défaut de lancement initial de la sortie en erreur après démarrage sur ce poste. Les deux tâches de production restent désactivées. [Spécification des reprises de lancement](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-tsch/2ff4aa5a-7bc4-449f-bbb1-27475645867f)

Le parcours supervisé de copie démarre une seule tâche. Le même contrôleur attend la sortie de l’ancien backend, vérifie la disparition de l’app-server observé avant la panne, la libération du port et l’état cohérent du profil déverrouillé. Il relance un seul backend après le code 42 injecté. Le compte se reconnecte, retrouve le fil et son empreinte finale, et le fournisseur simulé compte une seule génération sur l’ensemble du cycle. L’arrêt volontaire rend le code 0 et ne déclenche aucune relance. Le passage complet dure 28,48 s sous les sondes Windows. Une seconde sortie 42 épuise le budget dans un passage de 32,54 s, après une seule relance et sans troisième enfant.

Le troisième passage ouvre un vrai tour de copie et conserve une intention non terminale jusque dans la reprise. La sortie de l’app-server et le profil libre sont observés. Le registre conserve une intention, un travail et une exclusivité. Le superviseur rend `etat_incoherent` et garde le nombre de relances à zéro, en 14,15 s. Le test de classification refuse également une sortie d’app-server non prouvée alors que le registre paraît cohérent. Les tâches et les processus de copie sont retirés. Les pannes sont injectées après l’ordre d’arrêt ou après mise en place d’un tour volontairement inachevé.

Le reçu de remplacement associe un nouvel identifiant d’action à l’heure de création du backend relevée par Windows, à sa filiation et à son écoute. La preuve reste valable si Windows réattribue le même numéro de port après libération. Le budget d’une relance appartient à l’exécution du superviseur en copie. Sa conservation après perte du contrôleur reste à éprouver avant l’intégration au service. [Revue indépendante de la reprise](https://github.com/aurelienarenas/veille-ia-locale/blob/ff1a1ff42c1f0ae386f0d1ee786fb3cb339954d0/recherches/corex-agent-qualite/avis-chatgpt/2026-12-14-65cbdc3-revue-relance-admission-memoire.md#p0--disponibilité-et-reprise-après-défaillance)

```powershell
node oxx/deploiement/eprouver-compatibilite-backend.mjs $codex0174 --relance-supervisee
node oxx/deploiement/eprouver-compatibilite-backend.mjs $codex0174 --relance-supervisee-budget
node oxx/deploiement/eprouver-compatibilite-backend.mjs $codex0174 --relance-supervisee-fermee
```

Le parcours `--relance-supervisee-crash` force la sortie du backend de copie en laissant son app-server réel vivant. Le banc détache et immobilise explicitement ce seul descendant pour rendre l’observation reproductible. Il vérifie la libération de l’ancien port, la survie du descendant à deux relevés, le verrou du profil et les preuves du journal. Un seul backend a démarré et la relance reste bloquée. Le premier passage complet aboutit en 15,92 s et la relecture indépendante en 17,47 s. Les processus et la tâche de laboratoire sont ensuite nettoyés.

Le budget du superviseur est inscrit dans SQLite avant le lancement de l’enfant de remplacement. Une seconde instance de la même campagne relit le budget consommé et sort avec le code 44. Aucun troisième backend ni nouvelle génération ne part et le journal reste identique. Ce contrôle passe en 24,79 s. Il porte sur une nouvelle instance rouverte après le passage. La coupure du contrôleur pendant la consommation et l’intégration au lanceur de production restent à qualifier.

```powershell
node oxx/deploiement/eprouver-compatibilite-backend.mjs $codex0174 --relance-supervisee-crash
node oxx/deploiement/eprouver-compatibilite-backend.mjs $codex0174 --relance-supervisee-budget
```

Le parcours `--migration-fermee` garde la même phase réservée du backend historique `54a85d5` au candidat puis au retour. Pour les trois étapes, il vérifie le journal authentifié et son empreinte en parallèle d’un nouveau tour refusé 409 avant inscription. Le simulateur ne reçoit que la génération initiale. La relecture aboutit en 2,36 s et vérifie que le profil est cohérent avec le registre resté réservé. Le contrôle utilise une fermeture de laboratoire via SQLite. La révision active réelle et son raccordement au registre restent à confirmer par l’opérateur avant d’appliquer la fermeture.

```powershell
node oxx/deploiement/eprouver-compatibilite-backend.mjs $codex0174 --migration-fermee
```

Le parcours `--relance-service-labo` passe par le vrai contrôleur `service-windows.ps1` dans une copie à port éphémère. Une tâche temporaire lance le superviseur. Deux contrôleurs successifs publient leurs marqueurs et acceptent l’arrêt par la commande `-Arreter` liée à leur PID et à leur nonce. Le second backend retrouve le journal authentifié et son empreinte, avec une seule requête simulée et zéro rejeu. Le parcours aboutit en 20,80 s, dont 6,20 s pour la reprise attestée.

Le parcours `--relance-service-labo-perte` force la sortie du superviseur après consommation de la relance et démarrage du second backend. Deux seules écoutes sont observées, le port est libéré et les descendants sortent. Une seconde instance de la même campagne reçoit le code 44 et le budget durable reste consommé. Le journal conserve la preuve du tour initial. Le passage aboutit en 23,17 s et la relecture indépendante en 23,54 s. Le transfert de la passerelle en copie réussit encore en 15,98 s. Le mode opt-in utilise uniquement des configurations et origines de laboratoire. L’intégration du superviseur au démarrage réel et la validation HTTPS sur l’instance active se qualifient séparément.

```powershell
node oxx/deploiement/eprouver-compatibilite-backend.mjs $codex0174 --relance-service-labo
node oxx/deploiement/eprouver-compatibilite-backend.mjs $codex0174 --relance-service-labo-perte
```

Le contrôleur expose le démarrage candidat du Backend avec `-Superviser`. Chaque lancement génère son identifiant de campagne. Un banc peut toujours fournir `-CampagneSupervision <GUID>` pour rejouer exactement le même départ. Le contrôleur conserve le verrou pendant une éventuelle reprise, réserve le budget de relance dans SQLite et publie les états et demandes d’arrêt par remplacement atomique de fichier. La fermeture volontaire exige la sortie attestée de l’app-server, la libération du port et un profil et un registre cohérents.

Le banc candidat valide deux fois le parcours de relance et deux fois le blocage avec intention non terminale. Le dernier passage positif réussit en 17,71 s, avec une relance, le même journal, une génération simulée initiale et zéro rejeu. Le dernier refus aboutit en 13,51 s puis en 9,59 s à la relecture. Le budget reste intact après observation d’une intention ouverte, même si l’app-server a disparu. Le transfert de la passerelle repasse en 19,52 s et l’ancien banc de relance en 25,59 s.

En mode réel `--service`, une sortie non qualifiée produit le code 43 et laisse la campagne ouverte. Le lanceur candidat refuse alors aussi bien un nouveau départ supervisé que le lancement direct du Backend. Le contrôle direct lit le registre sous le verrou du backend et rend le code 44 quand la campagne reste ouverte. Un registre illisible ou incohérent bloque également le départ. Une campagne ouverte exige une réconciliation sous admissions fermées avant toute reprise.

La tâche candidate `Core X OXX - Backend supervise` utilise le déclencheur à la connexion avec droits limités, sans relance native du Planificateur. `-BackendSupervise -Plan` construit cette définition en mémoire. `-BackendSupervise -WhatIf` contrôle également le nom cible avant l’enregistrement prévu. Les trois définitions passent le contrôle en 1,83 s, dont la tâche candidate et les deux tâches historiques. Les deux tâches historiques restent désactivées. Toute activation relève de la procédure de transfert.

```powershell
& .\oxx\deploiement\preparer-taches-windows.ps1 -Configuration $configurationOxx -BackendSupervise -Plan |
    Select-Object Nom
```

Le parcours positif lance deux fois la même tâche de copie et vérifie que sa définition reste identique. Les deux démarrages ouvrent des campagnes distinctes et les deux arrêts volontaires les clôturent. Le retour par le lanceur direct retrouve deux entrées de journal, la même empreinte finale, une seule requête simulée et zéro rejeu. Le parcours aboutit en 30,98 s. Le parcours négatif laisse une intention ouverte après l’arrêt volontaire. En 18,36 s, il vérifie le refus du redémarrage planifié et du lancement direct, avec une seule campagne et aucun nouveau backend, puis le blocage face à un registre illisible. Ces parcours utilisent le Planificateur Windows, le vrai app-server et le simulateur CPU. Ils couvrent des démarrages déclenchés explicitement. La connexion Windows réelle, le transfert des ports de service et la validation HTTPS suivent la recette sur Core X.

```powershell
node oxx/deploiement/eprouver-compatibilite-backend.mjs $codex0174 --relance-service-candidat
node oxx/deploiement/eprouver-compatibilite-backend.mjs $codex0174 --relance-service-candidat-fermee
node oxx/deploiement/eprouver-compatibilite-backend.mjs $codex0174 --cycles-service-candidat
node oxx/deploiement/eprouver-compatibilite-backend.mjs $codex0174 --cycles-service-candidat-fermee
```

Le contrôle local ci-dessous ouvre les deux bases SQLite en lecture seule. Il vérifie que les traces désignées par le manifeste résident dans le profil canonique et rapporte les intentions, travaux, exclusivités et associations encore ouverts. Il indique aussi la présence du verrou de profil. Les chemins des traces, les identifiants, les textes et les clés ne figurent pas dans sa sortie. Le verdict `coherent` décrit cet instantané. Le contrôle de sortie des processus, la fermeture effective des départs et la lecture du même journal sous le compte authentifié se vérifient séparément.

```powershell
node oxx/deploiement/verifier-etat-reprise.mjs (Join-Path $env:USERPROFILE '.agent-local/oxx')
```

Le test synthétique contrôle les octets du profil avant et après lecture et rejette une trace hors profil et une intention ouverte. Dans le cycle de migration, après fermeture du premier backend, le contrôle retrouve la trace et son attestation, aucune intention ouverte et le profil libéré, avant la reprise authentifiée.

## Disponibilité du service

La passerelle consulte la route locale versionnée `/disponibilite`. L’app-server doit répondre en RPC et confirmer que les fils attendus sont chargés. Le moteur doit répondre au catalogue authentifié et annoncer Qwen4. Le registre d’admission est consulté sans prendre de réservation ni réconcilier un tour. La sonde n’envoie aucune génération au moteur.

Sur `/health`, les verdicts `pret` et `occupe` renvoient HTTP 200 quand les journaux sont consultables. `indisponible` et `inconnu` renvoient HTTP 503. Le champ `lecture` signale séparément l’accès aux journaux. Une ancienne version du backend dépourvue du contrat renvoie `inconnu` à travers la nouvelle passerelle. Vérifier les deux composants sur la même révision avant de juger la disponibilité. Une réponse de santé ne réserve pas de GPU.

### Précontrôle du moteur depuis OXX

```powershell
pwsh -NoProfile -File oxx/deploiement/precontroler-corex.ps1
```

Le relevé consulte la passerelle, le backend, le registre local OXX et les slots de Qwen4, sans appeler Pi Web ni Bonsai. Il lit le catalogue du profil et les compteurs d’intentions en lecture seule. La clé du moteur sert uniquement à l’appel local `/slots`. La sonde encadre cet appel par deux observations du même processus propriétaire.

Le 14 décembre à 08 h 43, le relevé indique `pret` sur la passerelle, HTTP 404 sur `/disponibilite`, zéro travail dans le registre OXX, zéro connexion moteur établie et un slot inactif. Qwen4 écoute aussi hors boucle locale sur 8081. Le résultat décrit un instant d’observation. Avant une permutation, la fermeture des départs doit inclure OXX, les secours et les accès qui peuvent joindre directement le moteur. Le repli Pi Web/Bonsai reste séparé du portail OXX public.

Le relevé compare maintenant le propriétaire unique en boucle locale avant et après chaque GET OXX. Il vérifie l’heure de création du processus, le parent PowerShell, le marqueur de lancement et, si Windows expose les arguments, le point d’entrée prévu. À 09 h 54, les deux propriétaires et leurs marqueurs concordent. Le backend annonce encore 404 et son point d’entrée est visible. La passerelle annonce `pret` et ses arguments restent inaccessibles au compte non élevé. La version effectivement chargée et l’arrêt piloté doivent être confirmés depuis le terminal propriétaire avant transfert. Les contrôles de comparaison passent 4/4 en 105 ms, dont la réutilisation d’un PID et une commande inaccessible. Le relevé réel aboutit en moins de quatre secondes sans lancer de tour. Il n’affiche ni arguments bruts ni métadonnées privées du marqueur.

Le relevé distinct du registre demande à Windows quels processus utilisent le fichier et recoupe le propriétaire de 8507 par PID et heure de création. Le backend actif tient le registre attendu ouvert à 10 h 12. La sonde écarte aussi une copie de fichier indépendante. Les deux contrôles passent en 1,08 s et 0,48 s, respectivement, après compilation du module natif. Cette observation sans génération confirme le fichier ouvert. La version exécutée et l’application effective de la fermeture des admissions se contrôlent lors de la fenêtre OXX. [Observation des fichiers ouverts par le gestionnaire de redémarrage Windows](https://learn.microsoft.com/en-us/windows/win32/api/restartmanager/nf-restartmanager-rmgetlist)

```powershell
pwsh -NoProfile -File oxx/deploiement/verifier-registre-actif.ps1
```

## Vérification des clients

Les quatre accès utilisent le même backend, le même moteur et les mêmes droits par projet. Le contrôle final se fait dans un projet de test avec un fil commun. La procédure de retour arrière désigne Pi Web et Bonsai comme secours locaux.

La CLI a renouvelé une session de contrôle sur le backend actif en boucle locale le 14 décembre à 10 h 09. Les six commandes de connexion, catalogue, journal, renouvellement, journal et déconnexion passent en 0,37 s. Le même fil conserve son époque, son curseur et l’empreinte des deux entrées. Aucun tour n’est envoyé et seule la session CLI créée pour ce contrôle est déconnectée. Les traces, jetons et identifiants ne figurent pas dans le résultat publié. La lecture Windows distante et la reconnexion HTTPS du navigateur se contrôlent à part. [Parcours CLI reproductible](cli/README.md#accès-authentifié)

| Accès | Parcours à vérifier |
| --- | --- |
| CLI | Lister les sessions autorisées et retrouver le fil, envoyer un message, arrêter un flux et répondre à une confirmation explicite. |
| Navigateur PC | Retrouver le fil et son ordre, voir la réponse arriver, confirmer une fois et retrouver le brouillon après coupure. |
| Navigateur mobile | Rejouer le parcours sur un téléphone connecté à l’adresse HTTPS de service. Vérifier le clavier, la déconnexion et la reconnexion. |
| Application Windows | Lancer l’application depuis Windows, se connecter, reprendre le fil et exercer une confirmation. Vérifier la réouverture de la fenêtre. |

Ouvrir au moins deux accès simultanément sur le même fil. Une confirmation acceptée doit être résolue sur les autres accès. Un retour tardif ou une coupure ne doit pas créer un deuxième envoi. Un compte sans droit ne doit pouvoir ni lire le fil ni transmettre une action.

### Preuves restantes avant le déploiement des trois clients

Les essais de copie couvrent les 14 cas CLI, la déconnexion en HTTPS de test dans WebView2 et le raccourci de confirmation dans Chromium à 320 × 410 et 1 200 × 800. La recette terrain doit encore vérifier les droits et la connexion Cloudflare, la continuité du même fil sur tous les accès et la finale Qwen4 après usage des outils.

1. **Préparation CPU.** Rejouer les cas de copie avec des verdicts reproductibles et vérifier l’absence de rejeu.
2. **Contrôle opérateur.** Fermer les accès directs concurrents à Qwen4, dont les accès hors boucle locale sur 8081, et prouver le drainage des demandes déjà admises. Le b13083 chargé renvoie 501 sur `/metrics`, et un slot inactif ne renseigne pas sur la file différée.
3. **Recette terrain.** Retrouver le même fil via la CLI, Windows, le navigateur PC et le téléphone réel avec le compte autorisé. Vérifier la résolution commune d’une confirmation, le refus d’un accès hors périmètre et la finale Qwen4 attestée après un appel d’outil.
4. **Transfert ou retour.** Transférer après validation opérateur et terrain. Si une vérification échoue pendant le transfert, suivre le retour documenté.

En copie CPU, le banc MCP récupère l’écho de l’outil stdio sous le bon identifiant, puis transmet à l’app-server le texte du b13083 à l’identique. Trois essais autorisés et trois refus passent. Le moteur déclare `completed` au plafond de 24 jetons dans les trois essais autorisés. Le banc consigne le plafond et n’atteste aucune de ces finales. Le prochain essai compare un tour qui se termine avant le plafond et un tour plafonné dans le journal Codoxx. [Banc et limites](https://github.com/aurelienarenas/veille-ia-locale/blob/62469c8963e1037121b218cc9a3ee4c73a25cae8/recherches/corex-agent-qualite/codex-oxx/README.md#cycle-de-vie-mcp-stdio-sur-windows)

La sonde du journal reproduit le défaut sur quatre voies. Les quatre témoins complets passent. Les quatre cas dont le moteur déclare à tort la fin au plafond sont attestés dans le journal, dont le cas reconstruit avec une preuve durable simulée. La sonde s’exécute séparément et retourne volontairement un code d’échec tant que le défaut est présent. La CLI native Codex 0.174 n’annonce aucun budget de sortie dans les quatre POST relevés sur le fournisseur de copie. Le correctif devra établir une limite vérifiable au relais et la corréler au tour avant d’attester la finale.

```powershell
node --test oxx/deploiement/eprouver-plafond-journal.mjs
```

La copie CPU confirme que `--n-predict 48` fournit ici le défaut de génération. Une demande explicite à 64 produit 64 jetons. Les terminaux JSON et SSE déclarent tous une réponse achevée, y compris au plafond et après un arrêt demandé au point à 13 jetons sur 48. Les 42 cas de la matrice et les six témoins concordent. La preuve attendue du relais doit garder le budget de la requête et le nombre de jetons de la réponse liés au même tour. [Mesures b13083](https://github.com/aurelienarenas/veille-ia-locale/blob/925882d3a5a2d721711712b3da0859f2966b32bd/recherches/corex-agent-qualite/codex-oxx/README.md#limite-de-g%C3%A9n%C3%A9ration-sur-b13083-en-copie-cpu)

L’option `preuveBudgetLabo` du relais injecte le plafond configuré si la demande n’en déclare aucun. Elle garde les budgets valides plus bas et refuse les autres avant envoi. Elle observe le terminal sans modifier le flux livré, puis rapproche le budget, l’usage, l’identifiant de la réponse et, pour un unique message textuel, son empreinte. Les deux identifiants de transport viennent de la même requête app-server authentifiée. Les réponses concurrentes restent séparées. La copie native confirme trois couples de réponses à 13/48 et 48/48, en 15 à 50 ms par requête. Les 170 tests du fork passent en 6,16 s. L’option est réservée au laboratoire. La publication dans le journal et l’écriture d’une preuve durable restent à raccorder au tour.

Sous la limite, l’état `completed` ne prouve toujours pas la fin complète. Trois répétitions sur un contexte plein donnent une réponse Responses de 28 jetons sur un budget de 64. Avec la même invite et les mêmes réglages, Chat Completions indique `length` et la route native retourne `stop_type: limit` et `truncated: true`, avec le même texte généré. La preuve du journal devra donc recevoir le motif d’arrêt de la réponse exacte, en plus du budget. [Contre-épreuve et passation](https://github.com/aurelienarenas/veille-ia-locale/blob/dabd1f8ccec4652438ea9c6227a344eae900746c/recherches/corex-agent-qualite/codex-oxx/PILOTAGE-CODOXX.md)

La copie CPU recompilée de b13083 expose ce motif dans Responses, avec le texte inchangé sur 24 mesures. La limite de génération et le contexte plein donnent `response.incomplete`. Avec ces deux formes envoyées par un fournisseur de copie, le vrai app-server 0.174 marque le tour en erreur, conserve le texte exact à la relecture du même fil et réussit son tour de suivi. Un seul outil MCP est appelé dans chaque parcours et aucun essai ne le rejoue. Il reste à raccorder le motif natif au relais et à vérifier le journal après redémarrage du pont. La copie compilée reste au laboratoire. [Patch et recette](https://github.com/aurelienarenas/veille-ia-locale/blob/f635c485872eb33d2ca8158888be87d0c5d365f3/recherches/corex-agent-qualite/codex-oxx/README.md#motif-darr%C3%AAt-dans-la-r%C3%A9ponse-native-de-copie)

Le relais de copie peut maintenant exiger ce motif avec `preuveBudgetLabo.exigerMotifNatif: true`. La preuve stricte distingue une issue observée avec certitude d’une fin complète attestable. Les trois séries sur le moteur recompilé donnent douze preuves strictes, avec le texte et les identifiants de réponse concordants. Les arrêts EOS et au mot sont attestables après recoupement de la réponse. Les limites de génération et de contexte restent partielles. Les séries passent en 0,24 à 0,32 s, et la suite du fork en 6,21 s pour 175 tests réussis. L’activation de cette option reste réservée au relais de laboratoire.

Le moteur CPU recompilé, le relais strict et le vrai app-server 0.174 réussissent ensemble huit tours en quatre passages. Chaque passage retrouve dans le même fil le texte complet à 13/48 et le texte partiel à 48/48, avec un tour marqué `failed` dans le second cas. Le même identifiant client est utilisé pour les deux tours. Les identifiants de tour et de réponse native restent distincts. La relecture ne relance aucun calcul. Le prochain contrôle doit porter ce classement dans le journal Codoxx et le retrouver après redémarrage du pont. [Recette intégrée et passation](https://github.com/aurelienarenas/veille-ia-locale/blob/6fb46c0e7eb31d9819adcd71957f32cf910136e0/recherches/corex-agent-qualite/codex-oxx/README.md#moteur-natif-relais-et-app-server-dans-le-m%C3%AAme-passage)

Le reçu strict peut désormais porter l’identifiant du tour racine validé et celui du message natif unique. Les en-têtes HTTP restent côté relais. Trois passages vérifient six concordances entre le reçu, le message du moteur et le tour du vrai app-server. Les deux textes et leurs états restent identiques après redémarrage de l’app-server, sans nouveau POST. Les passages durent de 1,21 à 1,24 s et les 33 tests du relais passent en 0,91 s. Le pont doit encore inscrire son propre verdict dans le journal.

En copie, le registre scelle un reçu natif strict pour le message et le tour exacts, sans stocker le texte. Le journal classe une réponse complète ou partielle sur ce reçu, y compris si le reçu arrive après la clôture du tour. Trois passages complets retrouvent les deux classes et leurs textes après redémarrage de l’app-server, réouverture de SQLite et reconstruction d’un journal neuf. Aucun POST n’est rejoué. Les 72 tests ciblés passent en 3,75 s et les 191 tests du fork en 5,86 s.

Le lanceur du pont expose cette voie en copie via `--qwen4-labo-preuve-native`, avec un budget explicite et le moteur de laboratoire sur `127.0.0.1:18081`. Trois passages avec le vrai pont et un moteur CPU recompilé retrouvent le texte complet attesté et le texte partiel après arrêt et relance du pont. Chaque passage traite deux demandes de génération, refuse les deux rejeux et dure de 2,17 à 2,34 s. Un passage avec le moteur sans motif natif conserve les deux textes sans attestation. Les 191 tests passent en 6,47 s. La recette terrain avec Qwen4 et les trois clients reste à faire.

Le registre du candidat fixe la politique de reçu à la réservation. Une intention native sans reçu garde son texte et le statut du tour, même après réouverture en mode historique. Le mode strict peut joindre ensuite le reçu natif vérifié. Les preuves historiques valides restent lisibles. Un binaire antérieur ignore cette politique à la lecture. Sa reprise doit partir d’une sauvegarde vérifiée d’avant migration et tenir compte des tours créés depuis le point de retour. La qualification de cette reprise se fait en copie.

Si un tour de copie contient un commentaire, un appel MCP puis une finale explicitement typée, le registre et le journal vérifient la preuve native sur le dernier message. Les phases ambiguës, les deux finales et un texte répété ne sont pas classés. En direct et à la reprise, seul le reçu concordant classe la finale. Le passage par le relais et le vrai pont avec un tour outil demeure une épreuve distincte.

## Vérifications faites en laboratoire

- **CLI et pont.** Les 74 tests automatisés du dépôt passent ensemble. Avec le vrai app-server Codex 0.174.0 et un moteur simulé, la CLI passe les deux parcours de confirmation et d’arrêt. Une seconde remise de la même confirmation est refusée.
- **Web PC et mobile émulé.** Chromium passe 11 contrôles. Les deux vues affichent le même fil et ses neuf entrées dans le même ordre. La confirmation est transmise une seule fois. L’arrêt demandé depuis le mobile interrompt le tour lancé sur PC. À 390 px, les deux fenêtres présentent une seule colonne sans débordement horizontal.
- **Windows.** Le client WinForms x64 compile sous .NET Framework et ouvre une fenêtre WebView2 visible. La sonde locale confirme le chargement du Web et bloque les navigations vers une seconde origine. Avec le vrai app-server de labo, la fenêtre observe deux sessions. Elle affiche ensuite le message envoyé depuis la CLI et la réponse dans le même fil. Ce parcours se termine en 3,96 s avec un seul appel au moteur simulé.
- **Compte et renouvellement.** Le laboratoire vérifie un secret de compte et renouvelle les jetons d’accès associés aux droits actuels. Sur une seule instance et un seul fil, la CLI, Windows et les vues Chromium PC et mobile émulé ont retrouvé l’historique après expiration. Le brouillon PC a été conservé. Une demande lancée dans la vue mobile a reçu une seule confirmation depuis le PC. Un retrait de projet invalide les anciens jetons sur toutes les connexions concernées. Les essais utilisent un compte isolé, un port IPv4 local et un moteur simulé.
- **Admission du tour.** En laboratoire, le pont OXX enregistre l’intention et l’exclusivité dans la même transaction SQLite. Un refus ou un échec d’écriture laisse le même identifiant réutilisable. Le pont consulte l’app-server dès la fin du tour, puis libère l’exclusivité avec la preuve terminale. Le redémarrage avec une génération différente conserve le blocage quand la preuve manque. Une copie des méthodes de soumission de Pi Web a exercé la même base avec un SDK simulé.
- **Admission avec preuve de drainage.** La réservation de laboratoire peut exiger une preuve supplémentaire provenant du fournisseur. Le registre conserve alors le travail après la fin native. Il vérifie le repos actuel après cette fin pour le client, le fil, la génération, le tour et le travail réservés. La vérification synchrone et la libération partagent une transaction. Une preuve prématurée est refusée. La notification native, la relecture native et le retour après une panne d’écriture ont été vérifiés sur une base temporaire. Le signal de fin effective est simulé.
- **Clôture après perte du relais et de Codex.** Le banc exige la disparition de l’ancienne génération, un tour reconstruit comme interrompu par la relecture native du successeur, puis la fin du calcul dans un registre fournisseur distinct. Si l’accusé de départ a été perdu, le registre retrouve le tour à partir de l’identifiant du client et du contenu de la demande. Un historique sans preuve de ce tour conserve la réservation. Le registre libère une fois le travail et garde la provenance de la clôture. Le fournisseur est simulé.
- **Finale Qwen4.** Si le message arrive sans phase, OXX vérifie le résumé terminal de l’app-server et le dernier message achevé du même tour. Leur identifiant et leur texte doivent être identiques. Une activité postérieure, un travail encore ouvert, une interruption ou une contradiction bloque cette attestation. Le journal conserve la phase d’origine et indique que la preuve vient du résumé natif. La règle s’applique aux événements reçus en direct dans le mode Qwen4 de laboratoire.
- **Reprise du fil.** Le laboratoire persistant a retrouvé le même fil et ses identifiants après remplacement du pont et de l’app-server. Un ancien jeton, une ancienne confirmation, un envoi déjà enregistré et un registre incohérent ont été refusés. La reprise utilise une copie synthétique en lecture seule après un arrêt normal. [Démarrage et état persistant](README.md#laboratoire-avec-un-moteur-local)
- **Reprise d’une finale attestée.** Le registre enregistre l’empreinte authentifiée dans la transaction qui clôt l’intention. Le journal de service publie l’attestation après validation de cette transaction. À la reprise, l’identifiant natif du message, le tour, le fil, le projet et le texte doivent correspondre à la preuve. La projection paginée de l’app-server conserve l’identifiant. Le banc natif a restauré une finale sans phase et refusé l’attestation après corruption de l’empreinte, tout en préservant l’accès autorisé au fil et le refus des doublons. L’épreuve utilise un moteur factice. La suite actuelle passe 93/93.
- **Écriture Windows.** Le vrai pont HTTP et le vrai app-server ont exercé une permission MXC limitée au fichier témoin et au tour. L’accord a modifié les octets attendus. Le refus a laissé le témoin intact. Les essais utilisent un modèle factice et un fichier désigné par l’opérateur du banc. Le mode général Qwen4 de laboratoire reste en lecture seule.
- **Refus d’une modification supplémentaire.** Lorsqu’une demande native de modification de fichiers arrive pour le tour actif, le pont la décline si l’opération réclame une autorisation supplémentaire. Le protocole de cette demande ne fournit pas la liste précise des fichiers. Les accords exacts déjà enregistrés conservent leur portée. Le journal rapproche la décision de la résolution native et le rejeu ne déclenche pas un second envoi. Sur deux copies A04 avec fournisseur simulé, deux écritures exactes aboutissent et six demandes supplémentaires sont refusées. Aucune modification du service en cours durant cette qualification.
- **Reprise après retrait d’un projet.** Une copie du pont et du vrai app-server reprend quatre fils après redémarrage normal. Deux anciens jetons rendent 401. Les deux journaux révoqués et leurs tentatives de départ rendent 403. Les deux fils autorisés continuent avec le contexte commun. Le banc couvre 12 requêtes au fournisseur simulé en 1,87 s. Les contrôles portent sur les droits de projet et le pont HTTP local. [Épreuve de reprise](https://github.com/aurelienarenas/veille-ia-locale/blob/9b93e0023f4c3833d66a44291be9f00114f2e769/recherches/corex-agent-qualite/comparaison-agents/MEMOIRE.md#redémarrage-du-pont-et-de-lapp-server)
- **Traduction Responses en laboratoire.** Le relais accepte un adaptateur injecté par le banc avant de transmettre le flux au client. La configuration de service ne l’expose pas et le mode production refuse son activation. Avec le vrai app-server, le vrai pont et un fournisseur simulé, deux écritures exactes aboutissent et six demandes supplémentaires sont refusées. Deux coupures après l’annonce de l’appel laissent les copies intactes. [Épreuve du contrat Responses](https://github.com/aurelienarenas/veille-ia-locale/blob/recherche/corex-agent-qualite/recherches/corex-agent-qualite/comparaison-agents/MATRICE-CONFIRMATION.md#contrat-responses-et-traduction-en-laboratoire)
- **Budget de génération en laboratoire.** Le relais transmet la limite déclarée de la demande à l’adaptateur injecté. Le banc a reproduit avec deux versions CPU de llama.cpp un arrêt à la limite signalé comme `response.completed`. L’adaptateur écarte le flux adapté si un budget déclaré est épuisé ou invérifiable, avant de rendre un appel d’outil au client. Sur les deux copies A04, un patch annoncé complet à la limite reste sans effet même après accord d’écriture. [Épreuve de la limite](https://github.com/aurelienarenas/veille-ia-locale/blob/recherche/corex-agent-qualite/recherches/corex-agent-qualite/comparaison-agents/MATRICE-CONFIRMATION.md#fin-de-flux-au-plafond-de-génération)
- **Aperçu de texte en laboratoire.** Le relais peut rendre le préfixe de texte que l’adaptateur a validé. Il attend la disponibilité de l’écriture HTTP et conserve le suffixe jusqu’au verdict terminal de l’adaptateur. En cas d’erreur après l’aperçu, il ferme le flux sans envoyer de finale. Deux copies A04 voient l’aperçu natif et laissent les fichiers intacts après coupure. Sur les mêmes copies avec flux complet, l’écriture commence après validation de la fin. L’aperçu avancé est activé uniquement par le banc.
- **Remplacement d’un fil après retrait d’une source.** Le banc suspend l’association projet–fil dans une base SQLite et vérifie que l’ancien journal chargé disparaît des routes client. Le voisin reste accessible. Après redémarrage, la publication accepte un seul nouveau fil pour la révision suspendue. Deux départs préparés avant retrait sont refusés avant tout appel au fournisseur. La preuve utilise le vrai app-server avec un fournisseur simulé et un pont local éphémère. Le marqueur de reconstruction est fourni par le banc. [Épreuve de la liaison durable](https://github.com/aurelienarenas/veille-ia-locale/blob/recherche/corex-agent-qualite/recherches/corex-agent-qualite/comparaison-agents/MEMOIRE.md#liaison-durable-entre-projet-et-fil)
- **Remise d’une confirmation pendant la suspension.** Le banc sérialise la dernière lecture du fil, la mise en file IPC et la suspension avec le même verrou SQLite. Une suspension prioritaire produit zéro trame. Une remise prioritaire peut déjà avoir envoyé sa trame au moment du retrait. L’accusé est attendu après libération du verrou. En cas de perte d’accusé, le test HTTP renvoie `502 envoi_incertain`. L’exécution par le destinataire reste indéterminée.
- **Remise incertaine après panne.** Le registre de laboratoire inscrit l’incertitude avant de donner une capacité de remise à usage unique. Après une panne avant ou après l’enfilement, il conserve la trace et refuse une seconde remise. L’attestation exige une preuve du destinataire liée à l’identité de la demande et à la référence de remise. Les accusés de transport et `serverRequest/resolved` ne suffisent pas à établir l’effet. Le destinataire est simulé.
- **Trace de la confirmation native.** Sur trois passages avec Codex 0.174.0 et le pont OXX local, les neuf scénarios distinguent une réponse exacte, une réponse différente et une réponse absente après coupure. La trace native rattache le résultat au même appel et au même tour. Les 18 tentatives de rejeu sont refusées sans renvoi. `serverRequest/resolved` ne contient pas la réponse et `thread/read` ne la restitue pas. Le journal OXX conserve l’incertitude jusqu’au raccordement de cette preuve durable. Le fournisseur de génération est simulé. [Épreuve de la confirmation native](https://github.com/aurelienarenas/veille-ia-locale/blob/3c2d157389637ac64fde389d2dd17a1aba7d7598/recherches/corex-agent-qualite/comparaison-agents/MEMOIRE.md#traitement-natif-dune-confirmation-après-coupure)
- **Projection de la confirmation après coupure.** La première sonde ajoute à l’instantané une ligne résolue sur preuve exacte de la même remise. Elle relit d’abord le vrai pont sous les droits courants et vérifie l’association durable entre projet et fil. La relecture conserve une seule ligne et le retrait du droit masque cette ligne dans la sonde et bloque l’accès au vrai journal. Neuf scénarios réussissent, avec 39 contre-épreuves, 18 refus d’époque et 18 refus après révocation. Le pont reste actif pendant la reprise de Codex. [Preuves de projection en laboratoire](https://github.com/aurelienarenas/veille-ia-locale/blob/32336789a63527d4d161adda5a043f6f708f459a/recherches/corex-agent-qualite/comparaison-agents/MEMOIRE.md#traitement-natif-dune-confirmation-après-coupure)
- **Projection par le journal HTTP du pont successeur.** Sur une copie locale, le pont répond maintenant lui-même avec une ligne résolue lorsque la trace native et les empreintes exactes correspondent au tour interrompu, à l’époque d’origine et à la liaison du fil. Après la lecture de la copie, le pont revérifie le droit et la révision. La preuve reste sans capacité d’envoi. Avec Codex 0.174.0 et un fournisseur simulé, les neuf scénarios passent, dont trois lectures identiques de la confirmation dans le seul scénario où elle était attendue. Aucune lecture de preuve après retrait et aucun rejeu. Les 139 tests OXX passent en 4,28 s sur la relecture. Le montage utilise un fournisseur de preuve local et couvre un seul tour restauré. Dès qu’un autre tour commence, l’instantané revient au journal natif pour préserver l’ordre des lignes. Le raccordement durable sur des fils à plusieurs tours reste ouvert.
- **Confirmation retrouvée dans un fil à plusieurs tours.** La copie place la confirmation après les lignes du tour interrompu et avant les tours suivants. L’instantané conserve le curseur natif, et le retrait de la preuve efface la confirmation à la relecture. L’essai réel sur Codex 0.174.0 passe 9/9 en 18,28 s. Il recharge deux tours et reçoit la finale attestée d’un troisième dans le même fil. Le Web sur Edge PC et mobile émulé conserve cet ordre après actualisation et retire le journal après révocation. Les deux parcours parcourent six états en 8,33 s chacun, sans remise de confirmation. Les 140 tests OXX passent en 4,53 s à la relecture. Le lecteur de preuve reste réservé au laboratoire. Un fil avec plusieurs tours interrompus demande l’identification explicite du tour à vérifier.
- **Autorisation au moment de la lecture de la preuve.** Le pont fournit au lecteur de copie un contrôle lié au droit initial, au fil et à sa révision. Si ce droit est retiré puis réattribué pendant l’attente, la demande en vol rend 409 avant toute lecture de la preuve. Une nouvelle demande sous le droit réattribué retrouve la confirmation autorisée. Quand des octets ont déjà été lus, le pont vérifie le périmètre avant leur rapprochement. Les 141 tests OXX passent en 4,63 s. Le banc natif rejoue 9/9 scénarios en 16,57 s, sans nouvelle remise.
- **Intention persistée et trace native lue sur copie.** Avant l’IPC, le registre de laboratoire enregistre ensemble la réservation, l’époque d’origine, les identifiants typés et les empreintes certifiées par le fournisseur synthétique. Un arrêt forcé laisse cette intention consultable et la remise incertaine. L’index natif, le projet du manifeste et le fil renvoyé par Codex doivent désigner le même fichier et le même projet. Le lecteur limite la trace locale à 256 Kio et recontrôle l’identité du fichier ouvert et le droit de lecture. Le banc intégré passe 9/9 en 15,29 s avec Codex 0.174.0. Une confirmation exacte est retrouvée, aucun rejeu ne part et le registre conserve l’état incertain quant à l’effet aval. Les 151 tests OXX passent en 4,45 s.

Le banc utilise une copie de confiance et un certificat issu d’un fournisseur simulé. Le lecteur refuse les divergences et les liens observés par les sondes de chemin et de descripteur. Un contrôle atomique de tous les composants du chemin exige une primitive Windows dédiée. L’attestation d’une intention produite par Qwen4 et le raccordement au backend public restent à qualifier.

Sur la copie suivante, le relais Responses calcule l’empreinte à partir des arguments effectivement transmis à Codex, après recoupement des événements du flux. Le registre l’associe à l’appel natif avant remise. La relecture multitour réussit 9/9 scénarios en 15,88 s, refuse sept flux invalides et treize substitutions et ne redéclenche aucune commande. Le fournisseur est toujours simulé. [Épreuve du relais et du registre](https://github.com/aurelienarenas/veille-ia-locale/blob/ce3219f01b34a1931b93fae31fe85fab07e41581/recherches/corex-agent-qualite/comparaison-agents/MEMOIRE.md#intention-durable-et-index-natif)

Le parcours natif avec deux demandes concurrentes valide la normalisation des questions à choix prédéfinis et conserve une seule preuve après annulation. Le pont refuse 27/27 soumissions invalides avant réservation ou IPC. Sur deux fils compactés puis repris, les deux marqueurs révoqués restent dans le corps transmis au fournisseur simulé. Deux nouveaux fils reconstruits à partir du contexte autorisé omettent les deux marqueurs et conservent le fait commun. Ces mesures qualifient les copies. Le contrôle du droit juste avant la transmission d’un contexte reconstruit reste à relier au service. [Confirmation et mémoire en copie](https://github.com/aurelienarenas/veille-ia-locale/blob/5122ce484dbeaa8df03f1d45ef8c9cc72e11e0b2/recherches/corex-agent-qualite/comparaison-agents/MEMOIRE.md#intention-durable-et-index-natif)

- **Reprise de l’onglet Web après remplacement du fil.** Le retour `404 session_inconnue` retire le fil et ses saisies locales, puis le client consulte le catalogue avec les droits courants. Le nouveau fil du même projet s’ouvre quand il paraît, sauf si l’utilisateur a entre-temps sélectionné un autre projet. Les essais Chromium couvrent le bureau, un viewport mobile, les pannes HTTP transitoires et un renouvellement du jeton pendant l’attente. Le brouillon voisin est conservé et l’envoi sur le fil retiré reste sans rejeu. [Qualification Web](https://github.com/aurelienarenas/veille-ia-locale/blob/recherche/corex-agent-qualite/recherches/corex-agent-qualite/comparaison-agents/MEMOIRE.md#reprise-de-longlet-web-après-remplacement-du-fil)
- **Confirmation après préparation en laboratoire.** Le pont local peut différer une remise tout en la gardant à usage unique. Au dernier point de contrôle, il vérifie le droit courant et la révision du fil. Une suspension validée avant ce contrôle expire la demande et rend 409. Une erreur après début de remise reste incertaine et rend 502. La preuve utilise deux fenêtres HTTP et un transport instrumenté. La sérialisation de la suspension avec l’écriture IPC reste à éprouver avant intégration au service. [Épreuve de la remise](https://github.com/aurelienarenas/veille-ia-locale/blob/recherche/corex-agent-qualite/recherches/corex-agent-qualite/comparaison-agents/MEMOIRE.md#confirmation-préparée-pendant-le-retrait-du-fil)
- **Verrou du profil de laboratoire.** Sur Windows, une base SQLite dédiée accepte un seul propriétaire à la fois et permet une nouvelle acquisition après sa perte. Un enfant Node détaché répond encore après réacquisition du verrou. La reprise du profil exige donc une vérification séparée du processus app-server résiduel. Le test utilise uniquement des bases temporaires et un témoin local.

Le relais de mémoire du banc reçoit sept POST natifs de Codex 0.174.0. Il bloque trois demandes de fil périmées avant envoi et transmet les quatre autres à l’identique au fournisseur simulé. Le cycle MCP stdio passe 2/2 fois sur chacun des binaires Windows 0.174.0 et 0.177.4 dans une session de laboratoire. [Mémoire et validation native OXX](https://github.com/aurelienarenas/veille-ia-locale/commit/7557ce11f1d7742a014cfb884100e4e1bb0eb25e)

Le parcours suivant garde le même fil actif pour contrôler uniquement l’effet d’un retrait du droit du compte. Le vrai pont OXX fournit sa décision au relais de copie. Sur quatre POST natifs, deux décisions de compte retirées sont bloquées avant envoi, y compris si un nouveau jeton a déjà été émis pour le compte réattribué. Le fournisseur reçoit les deux corps autorisés, qui contiennent uniquement le contexte commun. [Contrôle du droit de compte à l’envoi](https://github.com/aurelienarenas/veille-ia-locale/commit/c348005f6c4e84da218293d1868def2dad211c80)

Quand l’exception intervient après l’enfilement, le fournisseur simulé peut recevoir tout le corps alors que le relais répond `envoi_incertain`. La même référence demeure incertaine après réouverture de SQLite et refuse le rejeu. Une preuve aval exacte doit être rapprochée pour attester la remise. [Épreuve de l’accusé perdu](https://github.com/aurelienarenas/veille-ia-locale/commit/0dc7fbdf7e758cb2ed953f9a39a98c67f0c9a10c)

Le retrait pendant une transmission segmentée laisse au fournisseur les octets déjà reçus et retient la suite avant écriture. Si le banc envoie volontairement cette suite après retrait et réattribution, une finale attestée reste sans publication pour l’ancienne décision. Les trois parcours incluent un témoin autorisé et deux retraits, avec trois rejeux refusés. [Épreuve du retrait pendant la transmission](https://github.com/aurelienarenas/veille-ia-locale/commit/f2ed3c9af5d14f457a33b50b5a3cf467f616c331)

Le banc de routage MCP vérifie sur Codex 0.174.0 un vrai appel stdio et son résultat associé au même identifiant dans le POST suivant. Avec l’outil désactivé, le même appel scripté reçoit un refus natif et ne part pas vers le processus MCP. [Routage et contrôle du refus](https://github.com/aurelienarenas/veille-ia-locale/blob/392c9c5e97c7ce826c3b1cbe22e84dd9b4bf2695/recherches/corex-agent-qualite/codex-oxx/README.md#cycle-de-vie-mcp-stdio-sur-windows)

## Codoxx Web sur petit écran

Sur mobile, le volet Fils réutilise la navigation et rend le focus à son bouton après fermeture. La saisie et l’action Arrêter restent hors du défilement du journal. Les nouvelles entrées suivent la fin du fil quand la lecture est déjà près du bas. Une lecture plus haut conserve son ancre. Les sorties longues défilent dans leur bloc.

Le raccourci « Voir la confirmation » amène le premier contrôle dans la zone visible du journal. Chromium vérifie deux parcours complets, à 320 × 410 et 1 200 × 800. Le clic garde le brouillon et ne déclenche aucun POST. Chaque parcours envoie une seule décision explicite et affiche sa finale. Dans un troisième parcours, le raccourci disparaît dès le POST d’arrêt, sous réponse volontairement retenue.

La copie Chromium vérifie 3/3 largeurs, 320, 360 et 412 px, avec une hauteur réduite à 410 px. Pendant l’attente d’une confirmation, la zone de saisie se termine à 404 px et les quatre boutons mesurés font au moins 44 px. La page conserve sa largeur. À 320 px avant correction, la zone de saisie se terminait à 979 px et le bouton de confirmation mesurait 33 px. Les trois contrôles prennent 9,99 s. Échap ferme le volet, rend le focus et garde le brouillon. Une remise confirmée conserve l’ordre utilisateur, confirmation, finale. L’arrêt du tour suivant s’affiche sans nouvelle finale et la lecture reste en haut du journal pendant les deux nouvelles entrées et l’arrêt. À 1 200 px, le panneau des fils reste accessible. La suite du fork passe 156/156 en 4,69 s. Cette preuve Chromium utilise une session de démonstration. La rotation et le clavier Android réels, la reconnexion HTTPS et la continuité avec les autres clients suivent dans la recette terrain.

Le parcours Windows lance deux tours de copie par la CLI et inspecte cinq états de l’arbre d’accessibilité de la même fenêtre Codoxx avec Windows UI Automation. La fenêtre affiche la demande avant la finale, puis la confirmation résolue avant la finale. Le second tour affiche son texte partiel puis l’état interrompu. Le journal du même fil conserve une seule entrée pour l’interruption. Le banc compte trois requêtes Responses, une remise de confirmation, un flux interrompu et zéro requête au proxy. La relecture aboutit en 8,99 s. Le client et l’app-server sont réels, le fournisseur est simulé en boucle locale.

```powershell
node oxx/windows/eprouver-client-windows.mjs $codex0174 $dossierArtefacts --actions-natives $programmeOxx
```

## Moteur et permissions

L’accès HTTPS à froid redirige vers Cloudflare Access. La CLI et Windows peuvent désormais recevoir un jeton d’application pour l’origine HTTPS explicitement choisie. La CLI sélectionne le parcours adapté aux droits annoncés par le serveur. Elle vérifie le compte reconnu par Access ou utilise le compte Codoxx selon le mode du service. Le client Windows garde le jeton sur la même origine et l’oublie lors de la déconnexion Access. [Authentification interactive Cloudflare](https://developers.cloudflare.com/cloudflare-one/access-controls/authenticate-agents/) · [CLI](cli/#portail-cloudflare-access) · [Windows](windows/)

En copie, les 12 tests CLI couvrent la lecture, le renouvellement, le refus après déconnexion, le filtrage par origine et l’absence de rejeu sur redirection. La fenêtre Windows compilée a transmis le jeton à cinq requêtes HTTPS prévues, puis a servi la déconnexion et le retour sans jeton. L’origine témoin a reçu zéro requête. Le certificat inconnu n’a donné lieu à aucune requête HTTP. La relecture Windows a pris 4,20 s et la suite du fork passe 156/156 en 4,42 s. La preuve CLI utilise un transport simulé et la preuve Windows deux serveurs HTTPS de copie. La connexion réelle au portail, le téléphone et l’écriture avec Qwen4 restent dans la recette terrain.

Après un renouvellement CLI indéterminé, le diagnostic explique comment se reconnecter puis consulter le journal. Le cookie à usage unique reste retiré et les refus explicites gardent leur diagnostic distinct. Une redirection en mode Access donne les étapes de reconnexion si Access les demande. Les 14 tests CLI passent en 6,39 s. Les deux nouveaux cas échouent sur la CLI précédente. Ils couvrent délai, 503, réponse inexploitable, refus et reprise explicite sans rejeu.

La fenêtre Windows oublie le jeton sur le chemin de déconnexion de l’origine Access déclarée, y compris avec une casse différente et un slash terminal unique. Le WebView2 précédent transmet le jeton au chemin alternatif dans le banc de copie. Le correctif passe les deux chemins de déconnexion et leurs retours, sans jeton sur ces quatre requêtes, et zéro requête sur l’origine témoin. Les dix autres requêtes prévues gardent le jeton strictement dans l’origine déclarée. La preuve HTTPS passe en 6,94 s et la garde Windows historique en 2,62 s. Le banc exerce un serveur HTTPS local et le vrai client, sous certificat de test épinglé. La suite intégrée passe 162/162 en 6,33 s.

```powershell
node oxx/deploiement/eprouver-acces-cli.mjs $env:TEMP (Get-Command openssl.exe).Source
```

Le banc intégré utilise la vraie CLI, une origine HTTPS de copie, la vraie passerelle et le vrai pont. Sur neuf requêtes HTTPS, les sept requêtes autorisées atteignent le pont et les deux assertions signées invalides sont refusées avant le pont, l’une pour expiration et l’autre pour audience. La même session lit deux fois son journal à l’identique autour du renouvellement Codoxx. Les serveurs observent zéro Bearer, cookie ou appel de tour. Le certificat TLS est fourni au seul enfant CLI. Sans cette confiance, le serveur reçoit zéro requête HTTP. La relecture aboutit en 1,14 s, avec une translation de l’en-tête simulant le bord Cloudflare et deux lectures de clé publique de copie. La suite du fork passe 156/156 en 4,51 s.

Le précontrôle de 8081 relève aussi les règles entrantes visibles via la politique Windows en lecture seule. Sur Core X, il observe une règle TCP accordée au programme propriétaire, sans restriction d’adresse, de port ou de type d’interface, parmi 711 règles lues et sur deux profils actifs. La sonde complète prend 4,06 s. Elle compte cette classe de règle et rapporte `observation_uniquement`. Les autres règles, la politique réseau en amont et le refus depuis les clients réels demandent un contrôle séparé. [Commandes de lecture du pare-feu](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/netsh-advfirewall)

```powershell
& .\oxx\deploiement\preparer-fermeture-qwen.ps1 |
    Select-Object Verdict, SlotsActifs, ConnexionsEtablies, CompteursNatifs
```

Le plan de fermeture sort les paramètres d’une règle entrante TCP 8081 pour l’exécutable exact, en excluant toutes les adresses de boucle locale IPv4. Il rattache les paramètres de retrait au même nom unique et au même magasin local. La vérification en lecture seule sur OXX aboutit en 4,00 s et retrouve les mêmes 711 règles avant et après. L’application et le retrait relèvent de la console administrateur. Confirmer l’absence de travail en transit, vérifier la politique résultante, tester le refus depuis l’extérieur et vérifier en parallèle le canal Codoxx local. Les départs locaux directs demandent leur propre fermeture. [Fiche opérateur](https://github.com/aurelienarenas/veille-ia-locale/blob/recherche/corex-agent-qualite/recherches/corex-agent-qualite/codex-oxx/FENETRE-OXX.md#réserver-le-qwen4-chargé)

Le relevé des compteurs affiche le statut HTTP et lit uniquement les deux mesures natives des requêtes actives et différées. Sur OXX, `/slots` répond 200 avec un slot inactif et `/metrics` répond 501 pour la même instance. Les valeurs des compteurs restent inconnues. Le relevé dure 6,06 s et conserve le verdict `observation_uniquement`. Les six contrôles du parseur couvrent les valeurs valides, une valeur négative, un dépassement, un doublon et une route désactivée. Quand le registre historique ne couvre pas toutes les demandes antérieures, prévoir le démarrage coordonné du même moteur avec `--metrics` sous fermeture maîtrisée. Une lecture de métriques décrit un instant. La fin de la tâche suivie et l’absence de requête ordinaire en transit demandent également leur preuve. [Métriques llama.cpp b13083](https://github.com/ggml-org/llama.cpp/blob/b13083/tools/server/README.md#-get-metrics-prometheus-compatible-metrics-exporter)

Le registre de copie peut admettre une seule intention de recette pendant la phase réservée. Cette voie interne exige à l’ouverture le mandat du titulaire, lié au fil, à la génération, au client et à la consigne vérifiée par l’adaptateur local. Le registre consomme l’époque dans la même transaction que l’enregistrement de l’intention, du travail exclusif et du drainage requis. Les requêtes ordinaires continuent d’être refusées. Une fin native corrélée et une preuve de repos libèrent le travail. La réservation reste fermée et l’époque consommée.

Les tests du registre passent 26/26, dont un changement de phase concurrent sous un verrou SQLite détenu par un autre processus, un échec transactionnel et le refus de réutiliser l’époque après drainage. La suite passe 160/160 en 9,41 s. Dans les deux copies A04, un seul tour natif part par époque, sept réponses simulées s’achèvent, les trois demandes ordinaires de contrôle sont refusées et le travail reste ouvert jusqu’au drainage. L’accord et le refus aboutissent en 4,10 s et 3,93 s. Ces preuves exercent le profil de copie et le fournisseur scripté. Le branchement au vrai Qwen4 et la validation de la fermeture des entrées restent dans la recette terrain.

1. Partir du précontrôle OXX et des slots du moteur. Couvrir les accès OXX, directs et de secours avec la même autorité ou fermer les accès de secours pendant la maintenance. Corréler chaque fin native au calcul admis et attester la réservation avant le premier essai Qwen4. Le banc de copie maintient l’exclusivité du calcul courant après une fin tardive issue du calcul précédent. [Épreuve de fin corrélée](https://github.com/aurelienarenas/veille-ia-locale/blob/5122ce484dbeaa8df03f1d45ef8c9cc72e11e0b2/recherches/corex-agent-qualite/outils/ADMISSION-LABO.md#précontrôle-et-accès-moteur-sans-dépendance-au-statut-pi-web)
2. Exercer le streaming, l’arrêt et les confirmations avec de vraies réponses Qwen4 sur une mission synthétique. Vérifier qu’une action refusée ne produit aucun effet et que le retour d’une action autorisée est associé au bon tour.
3. Vérifier le confinement Windows dans une copie synthétique. L’action autorisée doit modifier uniquement son fichier cible. Le refus et l’accord expiré doivent laisser les témoins intacts.
4. Qualifier le même parcours sur un téléphone via le frontal HTTPS privé, y compris renouvellement et reconnexion. Relier la gestion des comptes au périmètre de service et vérifier la reprise persistante des intentions lors du remplacement de l’app-server. Tester le retrait d’un droit avec une réponse en cours. Les interfaces internes au moteur restent locales.
5. Rejouer les workflows réellement utilisés sur des copies comparables. Conserver la version du moteur OXX de référence, les verdicts de non-régression et la procédure de retour arrière. OXX est le portail public. Pi Web et Bonsai servent au repli local.

Le démonstrateur du dépôt permet de vérifier les interfaces avant cette qualification. Son moteur et ses comptes sont synthétiques. Les preuves obtenues avec ce démonstrateur restent distinctes des essais sur Qwen4 et sur un téléphone réel.
