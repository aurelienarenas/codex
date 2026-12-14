# CLI OXX

Lancer depuis la racine du dépôt avec Node.js 24 et sans installation de dépendances.

```powershell
node oxx/cli/oxx.mjs --aide
```

## Agent IA : jeton de service Cloudflare Access

Mode explicite et exclusif : `--access-service-origine https://hôte`. Il doit s’agir de l’origine HTTPS exacte de `--url`. La CLI lit `OXX_ACCESS_CLIENT_ID` et `OXX_ACCESS_CLIENT_SECRET`, ou bien `OXX_ACCESS_SERVICE_FICHIER`, qui désigne un fichier JSON local `{"clientId":"…","clientSecret":"…"}` de 4 Kio au plus, gardé hors Git. Ces variables sont effacées dès le démarrage, avant l’analyse des arguments. Aucune valeur n’est acceptée en argument.

- Formats acceptés pour le secret, et seulement ceux-ci : le nouveau format `cfast_` suivi de 48 caractères alphanumériques (54 au total), ou l’ancien format de 64 caractères hexadécimaux. Cloudflare vérifie lui-même la checksum du nouveau format. Le Client ID garde la forme `….access`. [Service tokens Cloudflare](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/) Exemple fictif de fichier : `{"clientId":"0123456789abcdef0123456789abcdef.access","clientSecret":"cfast_Fictif0123456789Fictif0123456789Fictif0123456789"}` (valeur inutilisable).
- `CF-Access-Client-Id` et `CF-Access-Client-Secret` partent sur chaque requête, renouvellement compris, et seulement vers cette origine.
- Le mode est refusé avec `--demo`, `--access-origine`, `OXX_ACCESS_TOKEN`, `OXX_TOKEN`, `OXX_IDENTIFIANT` ou `OXX_SECRET`. Il est aussi refusé si le pont n’annonce pas `accesCloudflare`.
- Les variables de service présentes sans l’option sont refusées.
- `["deconnexion"]` efface les deux valeurs : toute requête suivante est bloquée localement.
- Les secrets sont masqués des sorties et des erreurs.

Le pont doit associer l’identité signée `common_name` aux projets autorisés : c’est le lot serveur.

## Accès authentifié

Renseigner `OXX_URL` avec l’origine du pont ou fournir `--url`. La session authentifiée exige HTTPS avec un certificat valide. Pour un pont de laboratoire, `session --loopback` autorise HTTP vers l’adresse littérale `127.0.0.1`. La CLI bloque les redirections.

Pour un pont qui authentifie les comptes OXX par identifiant et secret, charger ces valeurs dans les variables d’environnement de la session. En PowerShell interactif, `Read-Host -MaskInput` permet de saisir le secret sans le placer dans l’historique. Pour un pont qui s’appuie sur Cloudflare pour authentifier le compte, suivre la section suivante.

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

Le jeton OXX passe dans l’en-tête `Authorization`. Le cookie reste réservé aux appels d’authentification. Les commandes directes acceptent HTTP vers l’adresse littérale `127.0.0.1`.

## Portail Cloudflare Access

Pour un pont protégé par Access, l’option `--access-origine` associe explicitement le jeton d’application `OXX_ACCESS_TOKEN` à l’origine du pont. Les deux origines HTTPS doivent coïncider, port compris. La CLI ajoute le jeton dans le seul en-tête `CF-Access-Token`. [Authentification CLI Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/authenticate-agents/)

La CLI lit `/configuration` avec ce jeton. Si le pont annonce `accesCloudflare: true`, les commandes directes utilisent l’identité Access, sans jeton OXX. Dans `session`, `["connexion"]` et `["renouveler"]` vérifient explicitement le compte. `["deconnexion"]` ferme l’accès local à la CLI, qui exige une nouvelle vérification avant toute lecture ou action. La révocation de la session Access se fait auprès de Cloudflare. Sans l’indicateur `accesCloudflare: true`, le pont garde son authentification OXX en plus du contrôle Access.

Utiliser le chemin absolu approuvé de `cloudflared.exe`. L’exemple capture la valeur sans l’afficher. Si Cloudflare ouvre le navigateur, terminer l’authentification avant de continuer. [Commandes Access de cloudflared](https://developers.cloudflare.com/cloudflare-one/tutorials/cli/#token)

```powershell
$origineAccess = 'https://oxx.example.com'
$cloudflaredOxx = 'C:\chemin\approuve\cloudflared.exe'
try {
    $jetonAccess = @(& $cloudflaredOxx access token "--app=$origineAccess")
    if ($LASTEXITCODE -ne 0 -or $jetonAccess.Count -ne 1 -or !$jetonAccess[0].Trim()) {
        throw 'Impossible de récupérer le jeton Cloudflare Access.'
    }
    $env:OXX_ACCESS_TOKEN = $jetonAccess[0].Trim()
    node oxx/cli/oxx.mjs session --url $origineAccess --access-origine $origineAccess
} finally {
    Remove-Variable jetonAccess -ErrorAction SilentlyContinue
    Remove-Item Env:OXX_ACCESS_TOKEN -ErrorAction SilentlyContinue
}
```

Un jeton fourni par un canal de secrets local peut aussi être saisi avec `Read-Host -MaskInput`. La CLI ne lance ni `cloudflared` ni le navigateur et bloque toute redirection, y compris vers le portail Access. Si le jeton Access expire, ouvrir une nouvelle session CLI avec un jeton neuf. Si le pont exige un cookie OXX et que celui-ci a expiré, utiliser explicitement `["connexion"]`. Aucun POST n’est rejoué automatiquement. Consulter le journal avant de renvoyer une action incertaine.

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
