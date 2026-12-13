# Mise en service d’OXX Codex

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

- **CLI et pont.** Les 27 tests du dépôt passent ensemble. Avec le vrai app-server Codex 0.174.0 et un moteur simulé, la CLI passe les deux parcours de confirmation et d’arrêt. Une seconde remise de la même confirmation est refusée.
- **Web PC et mobile émulé.** Chromium passe 11 contrôles. Les deux vues affichent le même fil et ses neuf entrées dans le même ordre. La confirmation est transmise une seule fois. L’arrêt demandé depuis le mobile interrompt le tour lancé sur PC. À 390 px, les deux fenêtres présentent une seule colonne sans débordement horizontal.
- **Windows.** Le client WinForms x64 compile sous .NET Framework et ouvre une fenêtre WebView2 visible. La sonde locale confirme le chargement du Web et bloque les navigations vers une seconde origine. Avec le vrai app-server de labo, la fenêtre observe deux sessions. Elle affiche ensuite le message envoyé depuis la CLI et la réponse dans le même fil. Ce parcours se termine en 3,96 s avec un seul appel au moteur simulé.
- **Durée des droits.** Le pont peut limiter chaque droit de projet à une durée mesurée par horloge monotone. Au terme du droit, le projet disparaît de la liste des sessions, et la lecture, la confirmation et les commandes différées sont refusées. La rotation observée utilise un nouveau jeton. L’émetteur des jetons et la connexion de l’utilisateur restent à raccorder.

## Moteur et permissions

1. Réserver le tour complet auprès de l’autorité partagée avec Pi Web. Le moteur Qwen4 de référence doit rester identifiable et la disponibilité doit être attestée avant tout accès concurrent. Le premier essai utilise le moteur du laboratoire lorsque sa capacité le permet.
2. Exercer le streaming, l’arrêt et les confirmations avec de vraies réponses Qwen4 sur une mission synthétique. Vérifier qu’une action refusée ne produit aucun effet et que le retour d’une action autorisée est associé au bon tour.
3. Vérifier le confinement Windows dans une copie synthétique. L’action autorisée doit modifier uniquement son fichier cible. Le refus et l’accord expiré doivent laisser les témoins intacts.
4. Valider l’authentification à l’amorçage, le renouvellement des droits et la reprise persistante des intentions avant accès distant. Tester le retrait d’un droit avec une réponse en cours. Les interfaces internes au moteur restent locales.
5. Rejouer les workflows réellement utilisés sur des copies comparables. Conserver la version du moteur, les verdicts de non-régression et la procédure de retour à Pi Web. En cas d’échec des contrôles, Pi Web reste la voie de production.

Le démonstrateur du dépôt permet de vérifier les interfaces avant cette qualification. Son moteur et ses comptes sont synthétiques. Les preuves obtenues avec ce démonstrateur restent distinctes des essais sur Qwen4 et sur un téléphone réel.
