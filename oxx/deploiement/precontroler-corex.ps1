#Requires -Version 7.4
[CmdletBinding()]
param([string]$Etat = (Join-Path $env:USERPROFILE '.agent-local/oxx'))

$ErrorActionPreference = 'Stop'

function Lire-RouteOxx([string]$Adresse) {
    try {
        $reponse = Invoke-WebRequest $Adresse -TimeoutSec 5 -MaximumRedirection 0 -NoProxy -SkipHttpErrorCheck
        $code = [int]$reponse.StatusCode
        $corps = $null
        if ($code -eq 200) { $corps = $reponse.Content | ConvertFrom-Json -AsHashtable }
        return [pscustomobject]@{ Statut = $code; Corps = $corps }
    } catch { return [pscustomobject]@{ Statut = $null; Corps = $null } }
}

function Lire-ProprietaireMoteur {
    $ecoutes = @(Get-NetTCPConnection -State Listen -LocalPort 8081 -ErrorAction SilentlyContinue)
    if ($ecoutes.Count -ne 1) { return }
    $ecoute = $ecoutes[0]
    $moteur = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $ecoute.OwningProcess)
    if ($moteur.Name -ne 'llama-server.exe' -or !$moteur.CommandLine) { return }
    return [pscustomobject]@{
        ProcessId = $moteur.ProcessId; Creation = $moteur.CreationDate; Adresse = $ecoute.LocalAddress
        Ligne = $moteur.CommandLine
    }
}

function Lire-SlotsMoteur($Moteur) {
    $etatSlots = [ordered]@{ http = $null; total = $null; actifs = $null }
    if (!$Moteur) { return $etatSlots }
    $options = [regex]::Matches($Moteur.Ligne, '(?:^|\s)--api-key-file(?:\s+|=)(?:"([^"]+)"|(\S+))')
    if ($options.Count -ne 1) { return $etatSlots }
    $fichier = if ($options[0].Groups[1].Success) { $options[0].Groups[1].Value } else { $options[0].Groups[2].Value }
    if (![IO.Path]::IsPathFullyQualified($fichier) -or $fichier -match '^[\\/]{2}') { return $etatSlots }
    try {
        $cle = Get-Content -LiteralPath $fichier | Where-Object { $_ -and -not $_.TrimStart().StartsWith('#') } |
            Select-Object -First 1
        if (!$cle) { return $etatSlots }
        $route = Invoke-WebRequest 'http://127.0.0.1:8081/slots' -Headers @{ Authorization = ('Bearer ' + $cle.Trim()) } `
            -TimeoutSec 5 -MaximumRedirection 0 -NoProxy -DisableKeepAlive -SkipHttpErrorCheck
        $etatSlots.http = [int]$route.StatusCode
        if ($etatSlots.http -ne 200) { return $etatSlots }
        $slots = ConvertFrom-Json -InputObject $route.Content -NoEnumerate
        if ($slots -is [array] -and $slots.Count -gt 0 -and
            @($slots | Where-Object { $_.is_processing -isnot [bool] }).Count -eq 0) {
            $etatSlots.total = $slots.Count
            $etatSlots.actifs = @($slots | Where-Object is_processing).Count
        }
    } catch { return $etatSlots }
    return $etatSlots
}

$passerelle = Lire-RouteOxx 'http://127.0.0.1:18504/health'
$backend = Lire-RouteOxx 'http://127.0.0.1:8507/disponibilite'
$registre = & node (Join-Path $PSScriptRoot 'verifier-etat-reprise.mjs') $Etat | ConvertFrom-Json -AsHashtable
$avant = Lire-ProprietaireMoteur
$slots = Lire-SlotsMoteur $avant
$tcp = @(Get-NetTCPConnection -State Established -LocalPort 8081 -ErrorAction SilentlyContinue).Count
$apres = Lire-ProprietaireMoteur
$stable = $avant -and $apres -and $avant.ProcessId -eq $apres.ProcessId -and
    $avant.Creation -eq $apres.Creation -and $avant.Adresse -ceq $apres.Adresse -and $avant.Ligne -ceq $apres.Ligne
if (!$stable) { $slots = [ordered]@{ http = $null; total = $null; actifs = $null } }

[ordered]@{
    dateUtc = [DateTime]::UtcNow.ToString('o')
    passerelle = @{ http = $passerelle.Statut; verdict = $passerelle.Corps?.verdict }
    backend = @{
        http = $backend.Statut
        contrat = $backend.Corps?.service -eq 'oxx' -and $backend.Corps?.version -eq 1 -and
            $backend.Corps?.lecture -is [bool] -and $backend.Corps?.tours -in @('pret', 'occupe', 'inconnu', 'indisponible')
    }
    reprise = $registre
    moteur = @{
        proprietaireStable = [bool]$stable
        ecouteHorsBoucleLocale = if ($stable) { $apres.Adresse -notin @('127.0.0.1','::1') }
        connexionsEtablies = if ($stable) { $tcp }
        slots = $slots
    }
    reservation = 'observation_uniquement'
} | ConvertTo-Json -Compress -Depth 6
