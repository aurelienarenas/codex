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

La fenêtre bloque les navigations et ressources WebView2 vers une autre origine, les fenêtres surgissantes, les téléchargements, les autorisations du navigateur et les protocoles externes. L’application Web doit donc fonctionner sur une seule origine. Les certificats HTTPS suivent la validation WebView2. Les preuves locales ci-dessous couvrent le démonstrateur synthétique. Le raccord à une instance HTTPS authentifiée reste à qualifier.

## Tests

Avec Node.js 24 et une session Windows interactive, lancer depuis la racine du dépôt.

```powershell
./oxx/windows/Test-OxxWindows.ps1
node oxx/windows/eprouver-client-windows.mjs (Get-Command codex).Source $env:TEMP
```

Le premier test vérifie l’exécutable GUI, sa fenêtre native et le rendu JavaScript sur une origine locale. Il tente une navigation, une iframe, une ouverture surgissante et une requête vers une seconde origine locale, qui ne doit recevoir aucune requête.

Le second test ouvre le démonstrateur avec Codex 0.174.0 et un moteur simulé. Il observe les deux sessions dans la fenêtre avec Windows UI Automation, envoie un tour depuis la CLI, puis vérifie que le message et la réponse sont affichés dans cette même fenêtre. Chaque test écrit un bilan JSON dans un dossier temporaire.
