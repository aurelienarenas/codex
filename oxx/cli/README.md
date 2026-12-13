# CLI OXX

Lancer depuis la racine du dépôt avec Node.js 24 et sans installation de dépendances.

```powershell
node oxx/cli/oxx.mjs --aide
```

## Accès authentifié

Renseigner `OXX_URL` avec l’origine du pont ou fournir `--url`. La session authentifiée exige HTTPS avec un certificat valide. Pour un pont de laboratoire, `session --loopback` autorise HTTP vers l’adresse littérale `127.0.0.1`. La CLI bloque les redirections.

Charger l’identifiant et le secret dans les variables d’environnement de la session. En PowerShell interactif, `Read-Host -MaskInput` permet de saisir le secret sans le placer dans l’historique.

```powershell
$env:OXX_IDENTIFIANT = Read-Host 'Identifiant OXX'
$env:OXX_SECRET = Read-Host -MaskInput 'Secret OXX'
node oxx/cli/oxx.mjs session
```

Saisir une commande par ligne. Reprendre le projet et la session renvoyés par `sessions` pour ouvrir le journal. Garder les mêmes identifiants après le renouvellement.

```jsonl
["connexion"]
["sessions"]
["journal","--projet","atelier","--session","fil-1"]
["renouveler"]
["journal","--projet","atelier","--session","fil-1"]
["deconnexion"]
```

Chaque réponse tient sur une ligne JSON. Une erreur contient `code` et `erreur`. La session traite les lignes suivantes et quitte avec le code de sa dernière erreur à la fin de l’entrée. Pour renouveler à partir d’un cookie préalablement fourni par un canal de secrets, charger sa valeur seule dans `OXX_RENOUVELLEMENT` et commencer par `["renouveler"]`. La CLI conserve ses jetons en mémoire, les remplace au besoin à chaque renouvellement et masque leurs valeurs dans les résultats. Après un refus d’authentification, demander explicitement un renouvellement ou une nouvelle connexion. Consulter le journal avant de renvoyer une action incertaine.

Les commandes directes continuent d’accepter un jeton fourni par le mécanisme de secrets de la session dans `OXX_TOKEN`.

```powershell
$env:OXX_TOKEN = Read-Host -MaskInput 'Jeton du pont OXX'
node oxx/cli/oxx.mjs sessions
```

Le jeton d’accès passe dans l’en-tête `Authorization`. Le cookie reste réservé aux appels d’authentification. Les commandes directes acceptent HTTP vers l’adresse littérale `127.0.0.1`.

## Démonstration locale

Lancer `node oxx/server/demo-web-codex.mjs <chemin-absolu-codex-0.174.0> <dossier-artefacts-existant>` dans un terminal et relever l’origine affichée. Dans un autre terminal, renseigner `OXX_URL` avec cette origine, puis utiliser explicitement `--demo` pour chaque commande.

```powershell
node oxx/cli/oxx.mjs sessions --demo
node oxx/cli/oxx.mjs journal --demo --projet $projet --session $session
```

Utiliser les identifiants de projet et de session indiqués par `sessions`. En mode `--demo`, la CLI lit le jeton synthétique via `/configuration` sur `http://127.0.0.1`.

## Journal et commandes

`sessions` fournit les identifiants de projet et de session autorisés. `journal` fournit un instantané JSON contenant notamment l’`epoque`, le `curseur`, le `tourActif` et les `elements`. Pour reprendre à partir d’une lecture précédente, transmettre son époque et son curseur avec `--epoque` et `--apres`. Un résultat `instantane` remplace la vue précédente. Un résultat `reprise` contient les révisions suivantes.

```powershell
node oxx/cli/oxx.mjs journal --projet $projet --session $session
node oxx/cli/oxx.mjs demarrer --projet $projet --session $session --epoque $epoque --texte 'Vérifie le relevé.'
node oxx/cli/oxx.mjs interrompre --projet $projet --session $session --epoque $epoque --tour $tour
```

Pour une confirmation, reprendre l’ID JSON exact, le tour, l’époque et les libellés de l’élément `confirmation` en état `attente`. Un ID numérique comme `0` diffère de la chaîne JSON `"0"`. En PowerShell récent, on peut préparer l’argument d’ID depuis sa valeur en mémoire avec `$idJson = ConvertTo-Json -Compress -InputObject $id`. Écrire les choix dans un fichier JSON UTF-8 ou fournir l’objet directement avec `--choix-json`. Par exemple, `choix.json` peut contenir `{"decision":"Annuler"}` si la question `decision` propose ce libellé.

```powershell
node oxx/cli/oxx.mjs confirmer --projet $projet --session $session --epoque $epoque --tour $tour --id-json $idJson --choix-fichier choix.json
```

Le code `0` indique un résultat JSON sur la sortie standard. Le code `1` indique un refus du pont ou un échec technique. Le code `2` indique des arguments ou des réglages invalides. Le code `3` indique un état incertain après tentative d’action. Après un code `3`, consulter le journal avant toute nouvelle action. Chaque commande d’action émet une seule requête POST.

`demarrer` génère un UUID de départ ou utilise celui fourni avec `--client-id`. En cas de réponse incertaine, le diagnostic fournit cet identifiant pour retrouver le message utilisateur dans le journal. Le délai par requête vaut 15 secondes et peut être réglé avec `--delai-ms`.

## Tests

```powershell
node --test oxx/cli/oxx.test.mjs
```
