[CmdletBinding()]
param(
    [string] $Programme = (Join-Path $PSScriptRoot '.build/OXX.exe'),
    [switch] $JournalCopie,
    [string] $Codex,
    [string] $Sortie
)

$ErrorActionPreference = 'Stop'
$montre = [Diagnostics.Stopwatch]::StartNew()
$exe = (Resolve-Path -LiteralPath $Programme).ProviderPath
$pe = [IO.File]::ReadAllBytes($exe)
$entete = [BitConverter]::ToInt32($pe, 0x3c)
if ([BitConverter]::ToUInt16($pe, $entete + 24 + 68) -ne 2) {
    throw "L’exécutable OXX doit utiliser le sous-système Windows GUI."
}

if ($JournalCopie) {
    # Lecture seule d'un journal strict déjà généré sur le pont de copie (laboratoire synthétique, boucle locale).
    # Variables d'environnement fournies par le superviseur : OXX_URL, OXX_IDENTIFIANT, OXX_SECRET,
    # OXX_DUREE_ACCES_MS, OXX_TEXTE_COMPLETE, OXX_TEXTE_PARTIELLE. Aucune valeur n'est affichée.
    foreach ($nom in 'OXX_URL', 'OXX_IDENTIFIANT', 'OXX_SECRET', 'OXX_DUREE_ACCES_MS', 'OXX_TEXTE_COMPLETE', 'OXX_TEXTE_PARTIELLE') {
        if (-not [Environment]::GetEnvironmentVariable($nom)) { throw "Variable $nom absente." }
    }
    if ($env:OXX_URL -notmatch '^http://127\.0\.0\.1:\d+$') { throw 'OXX_URL doit être une adresse en boucle locale.' }
    if (-not $Codex -or -not $Sortie -or -not [IO.Path]::IsPathRooted($Codex) -or -not [IO.Path]::IsPathRooted($Sortie)) {
        throw 'Indiquer -Codex et -Sortie par des chemins absolus.'
    }
    $node = (Get-Command node.exe).Source
    & $node (Join-Path $PSScriptRoot 'eprouver-client-windows.mjs') $Codex $Sortie '--labo-authentifie' '--journal-copie' $exe
    exit $LASTEXITCODE
}

$classe = [Reflection.Assembly]::LoadFrom($exe).GetType('Oxx.Windows.Destination', $true)
$lire = $classe.GetMethod('Lire')
$memeOrigine = $classe.GetMethod('MemeOrigine')
$lireOrigineAccess = $classe.GetMethod('LireOrigineAccess')
$jetonAccessValide = $classe.GetMethod('JetonAccessValide')
$locale = $lire.Invoke($null, @('http://127.0.0.1:7010/'))
if ($null -eq $locale -or $null -eq $lire.Invoke($null, @('https://oxx.invalid/interface/'))) {
    throw 'Adresses autorisées refusées.'
}
foreach ($interdite in @(
    'http://oxx.invalid/', 'http://127.0.0.2:7010/', 'file:///C:/Windows/',
    'https://nom@oxx.invalid/', 'https://oxx.invalid/?valeur=factice', 'https://oxx.invalid/#factice'
)) {
    if ($null -ne $lire.Invoke($null, @($interdite))) { throw "Adresse inattendue acceptée ($interdite)." }
}
if ($memeOrigine.Invoke($null, @($locale, 'http://127.0.0.1:7011/')) -or
    -not $memeOrigine.Invoke($null, @($locale, 'http://127.0.0.1:7010/journal'))) {
    throw "Filtre d’origine incohérent."
}

$testAccess = $lireOrigineAccess.Invoke($null, @('https://OXX.invalid:443/'))
if (!$testAccess -or !$memeOrigine.Invoke($null, @($testAccess, 'https://oxx.invalid/journal')) -or
    $memeOrigine.Invoke($null, @($testAccess, 'https://oxx.invalid:444/journal')) -or
    $memeOrigine.Invoke($null, @($testAccess, 'https://oxx.invalid.autre.invalid/journal'))) {
    throw "L’origine Access doit distinguer le port et le nom canonique."
}
foreach ($interdite in @(
    'http://127.0.0.1:7010/', 'https://oxx.invalid/journal', 'https://oxx.invalid/./',
    'https://nom@oxx.invalid/', 'https://oxx.invalid./', 'https://oxx.invalid/?x', 'https://oxx.invalid/#x'
)) {
    if ($lireOrigineAccess.Invoke($null, @($interdite))) { throw 'Une origine Access non conforme a été acceptée.' }
}
if (!$jetonAccessValide.Invoke($null, @('abc.def.ghi')) -or
    $jetonAccessValide.Invoke($null, @("abc.def.ghi`r`nCF-Access-Token: autre")) -or
    $jetonAccessValide.Invoke($null, @('abc.def.' + ('g' * 8192)))) {
    throw 'Validation du format de jeton Access incohérente.'
}

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class OxxSondeFenetre {
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, StringBuilder nom, int longueur);
    [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr hwnd, out int pid);
}
'@

$dossier = Join-Path ([IO.Path]::GetTempPath()) ('oxx-windows-test-' + [Guid]::NewGuid().ToString('N'))
[void][System.IO.Directory]::CreateDirectory($dossier)
$journal = Join-Path $dossier 'sonde.log'
$erreurs = Join-Path $dossier 'sonde-erreurs.log'
$node = (Get-Command node.exe).Source
$scriptSonde = Join-Path $PSScriptRoot 'sonde-loopback.mjs'
$sonde = Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList ('"' + $scriptSonde + '"') -RedirectStandardOutput $journal -RedirectStandardError $erreurs -PassThru
$client = $null

function Attendre-Jusqua([scriptblock] $Condition, [string] $Message) {
    $limite = [Diagnostics.Stopwatch]::StartNew()
    do {
        if (& $Condition) { return }
        Start-Sleep -Milliseconds 100
    } while ($limite.Elapsed.TotalSeconds -lt 12)
    throw "$Message (voir $journal)."
}

try {
    Attendre-Jusqua { (Get-Item -LiteralPath $journal).Length -gt 0 } 'Sonde locale indisponible'
    $url = Get-Content -LiteralPath $journal -TotalCount 1
    if ($url -notmatch '^http://127\.0\.0\.1:\d+/preuve-webview2$') { throw 'Adresse de sonde inattendue.' }
    $client = Start-Process -FilePath $exe -ArgumentList $url -PassThru
    Attendre-Jusqua { $client.Refresh(); $client.MainWindowHandle -ne [IntPtr]::Zero } 'Fenêtre native absente'
    $hwnd = $client.MainWindowHandle
    $nomClasse = [Text.StringBuilder]::new(256)
    [void][OxxSondeFenetre]::GetClassName($hwnd, $nomClasse, $nomClasse.Capacity)
    $proprietaire = 0
    [void][OxxSondeFenetre]::GetWindowThreadProcessId($hwnd, [ref] $proprietaire)
    if ($client.MainWindowTitle -ne 'OXX' -or $nomClasse.ToString() -notlike 'WindowsForms*' -or
        $proprietaire -ne $client.Id -or -not [OxxSondeFenetre]::IsWindowVisible($hwnd)) {
        throw 'La fenêtre visible doit appartenir au processus natif OXX.'
    }

    Attendre-Jusqua { (Get-Content -LiteralPath $journal) -contains 'SCRIPT_EXECUTE' } "WebView2 n’a pas exécuté la page"
    Start-Sleep -Milliseconds 800
    $lignes = @(Get-Content -LiteralPath $journal)
    if (@($lignes | Where-Object { $_ -eq 'PAGE_CHARGEE' }).Count -ne 1 -or
        @($lignes | Where-Object { $_ -like 'AUTRE_ORIGINE*' }).Count -ne 0) {
        throw "La page locale ou le blocage de l’autre origine a échoué."
    }
    if (-not $client.CloseMainWindow() -or -not $client.WaitForExit(6000) -or $client.ExitCode -ne 0) {
        throw "La fenêtre OXX n’a pas fermé normalement."
    }
    [ordered]@{
        fenetre = $nomClasse.ToString()
        sousSysteme = 'Windows GUI'
        pageLoopback = 1
        scriptExecute = 1
        requetesAutreOrigine = 0
        fermeture = $client.ExitCode
        secondes = [Math]::Round($montre.Elapsed.TotalSeconds, 3)
        dossier = $dossier
    } | ConvertTo-Json | Tee-Object -FilePath (Join-Path $dossier 'bilan.json')
} finally {
    if ($null -ne $client -and -not $client.HasExited) { $client.Kill(); $client.WaitForExit() }
    if (-not $sonde.HasExited) { $sonde.Kill(); $sonde.WaitForExit() }
}
