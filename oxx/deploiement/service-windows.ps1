#Requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Configuration,
    [Parameter(Mandatory)][ValidateSet('Backend','Passerelle')][string]$Composant,
    [switch]$Arreter,
    [ValidateRange(1,65535)][int]$Port = 8504
)

$ErrorActionPreference = 'Stop'
$configurationLocale = (Get-Item -LiteralPath $Configuration).FullName
$parametres = Get-Content -LiteralPath $configurationLocale -Raw | ConvertFrom-Json
$dossier = Split-Path -Parent $configurationLocale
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
    $lancement.Environment['OXX_ORIGINE_HTTPS'] = [string]$parametres.origine
    if ($Composant -eq 'Backend') {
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
        $arguments = @((Join-Path $depot 'deploiement/passerelle.mjs'),'--port',"$Port")
        $lancement.Environment['OXX_ACCESS_ISSUER'] = [string]$parametres.accessIssuer
        $lancement.Environment['OXX_ACCESS_AUDIENCE'] = [string]$parametres.accessAudience
    }
    foreach ($argument in $arguments) { $lancement.ArgumentList.Add($argument) }
    # Les journaux du processus sont locaux. Aucun environnement secret dans les arguments.
    $sortie = [IO.File]::Open((Join-Path $dossier "$nom.out"), [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::Read)
    $erreur = [IO.File]::Open((Join-Path $dossier "$nom.err"), [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::Read)
    $processus = [Diagnostics.Process]::Start($lancement)
    $lecture = $processus.StandardOutput.BaseStream.CopyToAsync($sortie)
    $lectureErreur = $processus.StandardError.BaseStream.CopyToAsync($erreur)
    $nonce = [guid]::NewGuid().ToString()
    @{pid=$processus.Id; nonce=$nonce; composant=$Composant; port=if($Composant -eq 'Backend'){8507}else{$Port}} |
        ConvertTo-Json -Compress | Set-Content -LiteralPath $lireEtat -Encoding utf8NoBOM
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
    if ($processus -and $processus.HasExited) {
        if (Test-Path -LiteralPath $lireEtat -PathType Leaf) { Remove-Item -LiteralPath $lireEtat -ErrorAction SilentlyContinue }
    }
    if ($sortie) { $sortie.Dispose() }
    if ($erreur) { $erreur.Dispose() }
    $garde.Dispose()
}
