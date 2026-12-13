# CLI OXX

Lancer depuis la racine du dépôt avec Node.js 24 et sans installation de dépendances.

```powershell
node oxx/cli/oxx.mjs --aide
```

## Accès authentifié

Renseigner `OXX_URL` avec l’origine du pont. La CLI ajoute les chemins d’API. Charger le jeton depuis le mécanisme de secrets de la session dans `OXX_TOKEN`. En PowerShell interactif, `Read-Host -MaskInput` permet de le saisir sans le placer dans l’historique.

```powershell
$env:OXX_TOKEN = Read-Host -MaskInput 'Jeton du pont OXX'
node oxx/cli/oxx.mjs sessions
```

Le jeton passe dans l’en-tête `Authorization`. Un pont distant exige HTTPS avec un certificat valide. Le client accepte aussi HTTP vers l’adresse IPv4 `127.0.0.1` et bloque les redirections. On peut fournir l’origine avec `--url` à la place de `OXX_URL`.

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

Le code de sortie `0` indique un résultat JSON sur la sortie standard. Le code `1` indique un refus du pont ou un échec technique. Le code `2` indique des arguments ou des réglages invalides. Le code `3` indique un état incertain après tentative d’action. Après un code `3`, consulter le journal avant toute nouvelle action. La CLI émet une seule requête POST par invocation.

`demarrer` génère un UUID de départ ou utilise celui fourni avec `--client-id`. En cas de réponse incertaine, le diagnostic fournit cet identifiant pour retrouver le message utilisateur dans le journal. Le délai par requête vaut 15 secondes et peut être réglé avec `--delai-ms`.

## Tests

```powershell
node --test oxx/cli/oxx.test.mjs
```
