# OXX pour Windows

OXX ouvre l’interface Web du pont OXX dans une fenêtre Windows autonome. Le client partage les sessions avec la CLI et le navigateur. Le démonstrateur et le serveur se lancent séparément.

## Construire et ouvrir

Sur Windows x64, utiliser PowerShell 7, le compilateur .NET Framework livré avec Windows et le runtime Microsoft Edge WebView2 Evergreen. Le script télécharge le SDK officiel NuGet épinglé à la version 1.0.3650.58, vérifie son SHA-256 et extrait les trois bibliothèques nécessaires. Il ne lance aucun installateur. Le runtime doit déjà être disponible sur le poste. [Documentation Microsoft sur WebView2 WinForms](https://learn.microsoft.com/microsoft-edge/webview2/get-started/winforms)

```powershell
./oxx/windows/Build-OxxWindows.ps1
```

Ouvrir `oxx/windows/.build/OXX.exe` depuis l’Explorateur et coller l’adresse du pont. Pour présélectionner une adresse de démonstration, utiliser le port réellement affiché par le serveur.

```powershell
Start-Process ./oxx/windows/.build/OXX.exe -ArgumentList 'http://127.0.0.1:8080/'
```

Pour déplacer le client, garder `OXX.exe`, `Microsoft.Web.WebView2.Core.dll`, `Microsoft.Web.WebView2.WinForms.dll` et `WebView2Loader.dll` dans le même dossier. Un build hors ligne peut prendre une archive officielle déjà obtenue via `-ArchiveSdk`.

## Connexions

Le client accepte HTTP vers `127.0.0.1` pour le démonstrateur et HTTPS vers l’instance désignée. L’adresse initiale se limite à l’origine et à un chemin éventuel. Le client ne sauvegarde ni adresse ni jeton dans un fichier de configuration. WebView2 utilise une session InPrivate et un dossier temporaire propre à chaque ouverture, nettoyé après une fermeture normale lorsque le système libère les fichiers.

La fenêtre bloque les navigations et ressources WebView2 vers une autre origine, les fenêtres surgissantes, les téléchargements, les autorisations du navigateur et les protocoles externes. L’application Web doit donc fonctionner sur une seule origine. Les certificats HTTPS suivent la validation WebView2. Les épreuves ci-dessous couvrent le démonstrateur synthétique sur la boucle IPv4, avec et sans authentification, et la remise du jeton Access en HTTPS local. La connexion au portail Access déployé reste à qualifier.

## Portail Cloudflare Access

`--access-origine` attend le schéma HTTPS, l’hôte et le port éventuel de l’instance. Le processus OXX lit `OXX_ACCESS_TOKEN`, efface sa variable avant le démarrage de WebView2 et conserve le jeton en mémoire. Seules les requêtes vers l’origine déclarée reçoivent `CF-Access-Token`. Les droits OXX continuent de s’appliquer dans le service. [Authentification CLI Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/authenticate-agents/)

## Agent IA (jeton de service Access)

`--access-service-origine https://hôte/` active un mode exclusif. Le processus lit `OXX_ACCESS_CLIENT_ID` (`…​.access`) et `OXX_ACCESS_CLIENT_SECRET`, puis efface ces deux variables et `OXX_ACCESS_TOKEN` avant de démarrer WebView2. Si un jeton humain est aussi présent, si une valeur manque ou est mal formée, ou si l’origine n’est pas HTTPS, aucune page n’est ouverte. Chaque requête vers l’origine exacte reçoit `CF-Access-Client-Id` et `CF-Access-Client-Secret`. Les valeurs injectées par la page sont retirées, et rien n’est envoyé vers une autre origine ni sous HTTP. `/cdn-cgi/access/logout` et la fermeture effacent les deux valeurs. Ce client ne lit pas de fichier de secret : utiliser des variables du processus. Le mode humain refuse les variables de service. Le secret doit suivre l’un des deux formats documentés par Cloudflare : `cfast_` suivi de 48 caractères alphanumériques (54 au total), ou l’ancien format de 64 caractères hexadécimaux. Cloudflare vérifie la checksum du nouveau format. [Service tokens Cloudflare](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)

Épreuve : `node oxx/windows/eprouver-access-windows.mjs <OXX.exe> <artefacts hors dépôt> <openssl.exe>`. Elle couvre le parcours service avec un secret synthétique `cfast_` puis hexadécimal, les refus locaux (mélange, valeur manquante, origine HTTP et douze formats ou longueurs invalides) et le refus TLS.

Utiliser le chemin approuvé de `cloudflared.exe` et réaliser l’authentification hors de la fenêtre OXX si Cloudflare ouvre le navigateur. La commande PowerShell capture le jeton sans l’afficher. [Commande `cloudflared access token`](https://developers.cloudflare.com/cloudflare-one/tutorials/cli/#token)

```powershell
$origineAccess = 'https://oxx.example.com'
$cloudflaredOxx = 'C:\chemin\approuve\cloudflared.exe'
$programmeOxx = (Resolve-Path .\oxx\windows\.build\OXX.exe).Path
try {
    $jetonAccess = @(& $cloudflaredOxx access token "--app=$origineAccess")
    if ($LASTEXITCODE -ne 0 -or $jetonAccess.Count -ne 1 -or !$jetonAccess[0].Trim()) {
        throw 'Impossible de récupérer le jeton Cloudflare Access.'
    }
    $env:OXX_ACCESS_TOKEN = $jetonAccess[0].Trim()
    Start-Process -FilePath $programmeOxx -ArgumentList @('--access-origine', $origineAccess)
} finally {
    Remove-Variable jetonAccess -ErrorAction SilentlyContinue
    Remove-Item Env:OXX_ACCESS_TOKEN -ErrorAction SilentlyContinue
}
```

Un jeton fourni par un canal local peut aussi être saisi avec `Read-Host -MaskInput`. La fenêtre oublie le jeton avant la requête de déconnexion Access, lors du passage à une autre origine ou à la fermeture. Pour renouer l’accès après déconnexion ou expiration, ouvrir une nouvelle fenêtre avec un jeton neuf.

## Tests

Avec Node.js 24 et une session Windows interactive, lancer depuis la racine du dépôt.

```powershell
./oxx/windows/Test-OxxWindows.ps1
node oxx/windows/eprouver-client-windows.mjs (Get-Command codex).Source $env:TEMP
node oxx/windows/eprouver-client-windows.mjs (Get-Command codex).Source $env:TEMP --labo-authentifie
```

Le premier test vérifie l’exécutable GUI, sa fenêtre native et le rendu JavaScript sur une origine locale. Il tente une navigation, une iframe, une ouverture surgissante et une requête vers une seconde origine locale, qui ne doit recevoir aucune requête.

Le banc Access lance deux serveurs HTTPS de boucle locale. Il épingle le certificat synthétique pour le test positif et vérifie aussi le refus du même certificat sans épinglage. Il couvre la correction d’un en-tête fourni par la page, les redirections, l’ouverture sans option et l’oubli du jeton à la déconnexion et au retour sur la même origine.

```powershell
node oxx/windows/eprouver-access-windows.mjs $programmeOxx $env:TEMP (Get-Command openssl.exe).Source
```

L’épreuve JavaScript utilise Codex 0.174.0 et un moteur simulé. En mode démonstration, elle observe les deux sessions avec Windows UI Automation et vérifie l’affichage d’un tour envoyé depuis la CLI. Avec `--labo-authentifie`, elle remplit le formulaire de connexion dans la fenêtre native et vérifie que le compte voit uniquement le projet catalogue. Elle attend l’expiration de l’accès, puis vérifie que la même fenêtre affiche encore le tour initial et affiche également le tour suivant envoyé depuis la CLI. Chaque épreuve écrit un bilan JSON dans un dossier temporaire.

La variante authentifiée peut rejoindre un laboratoire synthétique existant sur `127.0.0.1`. Fournir `OXX_URL`, `OXX_IDENTIFIANT`, `OXX_SECRET`, `OXX_DUREE_ACCES_MS` et `OXX_TEXTE_ATTENDU` dans l’environnement de l’épreuve. Le texte attendu doit correspondre à un tour déjà terminé dans la session catalogue, avec la réponse standard du simulateur.
