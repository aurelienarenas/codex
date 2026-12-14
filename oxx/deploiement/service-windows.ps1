#Requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Configuration,
    [Parameter(Mandatory)][ValidateSet('Backend','Passerelle')][string]$Composant,
    [switch]$Arreter,
    [switch]$Labo,
    [guid]$ActionLabo,
    [ValidateRange(1,65535)][int]$Port = 8504
)

$ErrorActionPreference = 'Stop'
if (!$Labo -and $PSBoundParameters.ContainsKey('ActionLabo')) { throw 'ActionLabo exige le mode Labo.' }
$configurationLocale = (Get-Item -LiteralPath $Configuration).FullName
$parametres = Get-Content -LiteralPath $configurationLocale -Raw | ConvertFrom-Json
$dossier = Split-Path -Parent $configurationLocale
if ($Labo) {
    $itemLabo = Get-Item -LiteralPath $dossier
    $racineTemp = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName.TrimEnd('\')
    if ($Composant -ne 'Backend' -or $PSBoundParameters.ContainsKey('Port') -or (!$Arreter -and $ActionLabo -eq [guid]::Empty) -or
        $configurationLocale -ne (Join-Path $dossier 'service-labo.json') -or
        $itemLabo.Name -cnotmatch '^oxx-compatibilite-[a-zA-Z0-9]+$' -or $itemLabo.Parent.FullName -ne $racineTemp -or
        $PSScriptRoot -ne (Join-Path $dossier 'copie/oxx/deploiement') -or
        $parametres.identifiant -cne 'compatibilite' -or $parametres.secret -cnotmatch '^[a-f0-9]{64}$' -or
        $parametres.cleIntentions -cnotmatch '^[a-f0-9]{64}$' -or
        $parametres.codex -ne (Get-Command codex.exe).Source) {
        throw 'Configuration de copie du backend OXX invalide.'
    }
    foreach ($cheminLabo in @($dossier, (Join-Path $dossier 'copie'), (Join-Path $dossier 'copie/oxx'),
            $PSScriptRoot, (Join-Path $dossier 'copie/oxx/server'), $configurationLocale,
            (Join-Path $dossier 'copie/oxx/server/demo-web-codex.mjs'), (Join-Path $dossier 'etat'),
            (Join-Path $dossier 'admission.sqlite'))) {
        if ((Get-Item -LiteralPath $cheminLabo).Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
            throw 'La copie du backend contient un lien vers un emplacement extérieur.'
        }
    }
}
$nom = $Composant.ToLowerInvariant()
$lireEtat = Join-Path $dossier "$nom-processus.json"
$arreterDemande = Join-Path $dossier "$nom-arreter.json"
$verrou = Join-Path $dossier "$nom.lock"
if ($Arreter) {
    if (!(Test-Path -LiteralPath $lireEtat -PathType Leaf)) { return }
    $actuel = Get-Content -LiteralPath $lireEtat -Raw | ConvertFrom-Json
    if ($actuel.composant -ne $Composant -or $actuel.pid -lt 1 -or !$actuel.nonce) {
        throw 'Etat du service OXX incoherent.'
    }
    @{nonce=$actuel.nonce; pid=$actuel.pid} | ConvertTo-Json -Compress |
        Set-Content -LiteralPath $arreterDemande -Encoding utf8NoBOM
    return
}

$garde = [IO.File]::Open($verrou, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
$processus = $null
$sortie = $erreur = $null
try {
    $depot = Split-Path -Parent $PSScriptRoot
    $node = (Get-Command node.exe).Source
    $lancement = [Diagnostics.ProcessStartInfo]::new($node)
    $lancement.UseShellExecute = $false
    $lancement.CreateNoWindow = $true
    $lancement.RedirectStandardInput = $true
    $lancement.RedirectStandardOutput = $true
    $lancement.RedirectStandardError = $true
    $lancement.WorkingDirectory = $dossier
    if ($Labo) {
        foreach ($cleEnv in @($lancement.Environment.Keys)) {
            if ($cleEnv -notmatch '^(path|systemroot|windir|comspec|pathext|systemdrive|processor_architecture)$') {
                $lancement.Environment.Remove($cleEnv) | Out-Null
            }
        }
        $lancement.Environment['OXX_IDENTIFIANT'] = $parametres.identifiant
        $lancement.Environment['OXX_SECRET'] = $parametres.secret
        $lancement.Environment['OXX_CLE_INTENTIONS_LABO'] = $parametres.cleIntentions
        $lancement.Environment['OXX_REGISTRE_ADMISSION_LABO'] = Join-Path $dossier 'admission.sqlite'
        $lancement.Environment['OXX_ETAT_LABO'] = Join-Path $dossier 'etat'
        foreach ($cleEnv in @('TMP','TEMP','TMPDIR','CODEX_HOME')) { $lancement.Environment[$cleEnv] = $dossier }
        $injectionLabo = @'
import { readFileSync } from 'node:fs';
process.once('beforeExit', () => {
    try {
        if (readFileSync(process.env.OXX_ORDRE_SORTIE_LABO, 'utf8') === 'panne') process.exitCode = 42;
    } catch (erreur) { if (erreur.code !== 'ENOENT') throw erreur; }
});
'@
        $arguments = @('--import',('data:text/javascript,' + [uri]::EscapeDataString($injectionLabo)),
            (Join-Path $depot 'server/demo-web-codex.mjs'),$parametres.codex,$dossier,'--labo-authentifie')
        $lancement.Environment['OXX_ORDRE_SORTIE_LABO'] = Join-Path $dossier "ordre-$ActionLabo"
    } elseif ($Composant -eq 'Backend') {
        $lancement.Environment['OXX_ORIGINE_HTTPS'] = [string]$parametres.origine
        $arguments = @((Join-Path $depot 'server/demo-web-codex.mjs'),$parametres.codex,$dossier,'--service')
        $secret = (Get-Content -LiteralPath (Join-Path $dossier 'compte.dpapi') -Raw).Trim() | ConvertTo-SecureString
        $cleIntentions = (Get-Content -LiteralPath (Join-Path $dossier 'intentions.dpapi') -Raw).Trim() | ConvertTo-SecureString
        $cleMoteur = Get-Content -LiteralPath $parametres.cleMoteur |
            Where-Object { $_ -and -not $_.StartsWith('#') } | Select-Object -First 1
        if (!$cleMoteur) { throw 'Cle du moteur manque.' }
        $lancement.Environment['OXX_IDENTIFIANT'] = [string]$parametres.identifiant
        $lancement.Environment['OXX_SECRET'] = [Net.NetworkCredential]::new('', $secret).Password
        $lancement.Environment['OXX_CLE_INTENTIONS_LABO'] = [Net.NetworkCredential]::new('', $cleIntentions).Password
        $lancement.Environment['OXX_REGISTRE_ADMISSION_LABO'] = Join-Path $dossier 'admission.sqlite'
        $lancement.Environment['OXX_ETAT_LABO'] = Join-Path $dossier 'etat'
        $lancement.Environment['OXX_PROJET_SERVICE'] = [string]$parametres.projet
        $lancement.Environment['COREX_PROD_API_KEY'] = [string]$cleMoteur
        $lancement.Environment.Remove('OXX_ACCESS_EMAIL') | Out-Null
        if ($parametres.accessEmail) {
            $lancement.Environment['OXX_ACCESS_EMAIL'] = [string]$parametres.accessEmail
            $lancement.Environment['OXX_ACCESS_ISSUER'] = [string]$parametres.accessIssuer
            $lancement.Environment['OXX_ACCESS_AUDIENCE'] = [string]$parametres.accessAudience
        }
    } else {
        $lancement.Environment['OXX_ORIGINE_HTTPS'] = [string]$parametres.origine
        $arguments = @((Join-Path $depot 'deploiement/passerelle.mjs'),'--port',"$Port")
        $lancement.Environment['OXX_ACCESS_ISSUER'] = [string]$parametres.accessIssuer
        $lancement.Environment['OXX_ACCESS_AUDIENCE'] = [string]$parametres.accessAudience
    }
    foreach ($argument in $arguments) { $lancement.ArgumentList.Add($argument) }
    # Les journaux du processus sont locaux. Aucun environnement secret dans les arguments.
    $sortie = [IO.File]::Open((Join-Path $dossier "$nom.out"), [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::Read)
    $erreur = [IO.File]::Open((Join-Path $dossier "$nom.err"), [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::Read)
    $processus = [Diagnostics.Process]::Start($lancement)
    $lectureErreur = $processus.StandardError.BaseStream.CopyToAsync($erreur)
    $portPublie = if ($Composant -eq 'Backend') { 8507 } else { $Port }
    if ($Labo) {
        $urlLabo = $processus.StandardOutput.ReadLineAsync().WaitAsync([TimeSpan]::FromSeconds(10)).GetAwaiter().GetResult()
        if ($urlLabo -notmatch '^http://127\.0\.0\.1:(\d{1,5})$' -or [int]$Matches[1] -lt 49152 -or [int]$Matches[1] -gt 65535) {
            throw 'Écoute IPv4 locale éphémère du backend de copie absente.'
        }
        $portPublie = [int]$Matches[1]
        $ligneLabo = [Text.Encoding]::UTF8.GetBytes("$urlLabo`n")
        $sortie.Write($ligneLabo, 0, $ligneLabo.Length)
    }
    $lecture = $processus.StandardOutput.BaseStream.CopyToAsync($sortie)
    $nonce = [guid]::NewGuid().ToString()
    @{pid=$processus.Id; nonce=$nonce; composant=$Composant; port=$portPublie} |
        ConvertTo-Json -Compress | Set-Content -LiteralPath $lireEtat -Encoding utf8NoBOM
    if ($Labo) { Write-Output $urlLabo }
    while (!$processus.WaitForExit(300)) {
        if (!(Test-Path -LiteralPath $arreterDemande -PathType Leaf)) { continue }
        try { $demande = Get-Content -LiteralPath $arreterDemande -Raw | ConvertFrom-Json } catch { continue }
        if ($demande.nonce -ne $nonce -or $demande.pid -ne $processus.Id) { continue }
        $processus.StandardInput.WriteLine('q')
        # Le lecteur Node peut attendre la fin du tuyau sous le Planificateur.
        $processus.StandardInput.Close()
        if (!$processus.WaitForExit(12000)) { throw 'Service encore actif pendant la fermeture.' }
        break
    }
    $lecture.GetAwaiter().GetResult()
    $lectureErreur.GetAwaiter().GetResult()
    if ($processus.ExitCode -ne 0) { exit $processus.ExitCode }
} finally {
    if ($Labo -and $processus -and !$processus.HasExited) {
        $processus.StandardInput.WriteLine('q')
        $processus.StandardInput.Close()
        if (!$processus.WaitForExit(5000)) { $processus.Kill(); $processus.WaitForExit() }
    }
    if ($processus -and $processus.HasExited) {
        if (Test-Path -LiteralPath $lireEtat -PathType Leaf) { Remove-Item -LiteralPath $lireEtat -ErrorAction SilentlyContinue }
    }
    if ($sortie) { $sortie.Dispose() }
    if ($erreur) { $erreur.Dispose() }
    $garde.Dispose()
}
