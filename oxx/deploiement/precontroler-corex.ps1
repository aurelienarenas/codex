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

function Lire-ProprietaireOxx([string]$Composant, [int]$Port, [string]$Entree) {
    try {
        $ecoutes = @(Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq $Port)
        if ($ecoutes.Count -ne 1 -or $ecoutes[0].LocalAddress -ne '127.0.0.1') { return }
        $serveur = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $ecoutes[0].OwningProcess)
        if ($serveur.Name -ne 'node.exe' -or !$serveur.CreationDate) { return }
        $parent = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $serveur.ParentProcessId)
        $controleur = $parent.Name -eq 'pwsh.exe' -and $parent.CreationDate -and $parent.CreationDate -lt $serveur.CreationDate
        $fichier = Get-Item -LiteralPath (Join-Path $Etat ($Composant.ToLowerInvariant() + '-processus.json')) `
            -ErrorAction SilentlyContinue
        $etatConcordant = $false
        if ($fichier -and !$fichier.PSIsContainer -and !$fichier.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint) -and
            $fichier.Length -le 4096 -and
            $fichier.LastWriteTimeUtc -ge $serveur.CreationDate.ToUniversalTime()) {
            $marqueur = Get-Content -LiteralPath $fichier.FullName -Raw | ConvertFrom-Json
            $etatConcordant = $marqueur.pid -eq $serveur.ProcessId -and $marqueur.composant -ceq $Composant -and
                $marqueur.port -eq $Port -and $marqueur.nonce -is [string] -and $marqueur.nonce -match '^[0-9a-f-]{36}$'
        }
        $cible = [regex]::Escape([IO.Path]::GetFullPath((Join-Path $PSScriptRoot $Entree)))
        return [pscustomobject]@{
            Pid = $serveur.ProcessId; Creation = $serveur.CreationDate
            Controleur = $controleur; Marqueur = $etatConcordant
            Entree = if ($serveur.CommandLine) { $serveur.CommandLine -match ('\s(?:"{0}"|{0})(?:\s|$)' -f $cible) }
        }
    } catch { return }
}

function Comparer-ProprietaireOxx($Avant, $Apres) {
    $stable = $Avant -and $Apres -and $Avant.Pid -eq $Apres.Pid -and $Avant.Creation -eq $Apres.Creation
    return [ordered]@{
        proprietaireStable = [bool]$stable
        controleurPowerShell = if ($stable) { $Avant.Controleur -and $Apres.Controleur }
        marqueurConcordant = if ($stable) { $Avant.Marqueur -and $Apres.Marqueur }
        pointEntreeConcordant = if ($stable -and $null -ne $Avant.Entree -and $Avant.Entree -eq $Apres.Entree) { $Apres.Entree }
    }
}

function Lire-ProprietaireMoteur {
    $ecoutes = @(Get-NetTCPConnection -State Listen -LocalPort 8081 -ErrorAction SilentlyContinue)
    if ($ecoutes.Count -ne 1) { return }
    $ecoute = $ecoutes[0]
    $moteur = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $ecoute.OwningProcess)
    if ($moteur.Name -ne 'llama-server.exe' -or !$moteur.CommandLine) { return }
    return [pscustomobject]@{
        ProcessId = $moteur.ProcessId; Creation = $moteur.CreationDate; Adresse = $ecoute.LocalAddress
        Ligne = $moteur.CommandLine; Executable = $moteur.ExecutablePath
    }
}

function Lire-ParefeuMoteur($Moteur) {
    $resultat = [ordered]@{
        lecture = $false; profilsActifs = $null; reglesLues = $null; autorisationsProgrammeSansRestriction = $null
    }
    if (!$Moteur -or !$Moteur.Executable) { return $resultat }
    try {
        $politique = New-Object -ComObject HNetCfg.FwPolicy2
        $profils = [int]$politique.CurrentProfileTypes
        $regles = @($politique.Rules)
        $autorisations = 0
        foreach ($regle in $regles) {
            if (!$regle.Enabled -or $regle.Direction -ne 1 -or $regle.Action -ne 1 -or
                $regle.Protocol -notin 6,256 -or !($regle.Profiles -band $profils)) { continue }
            $application = [Environment]::ExpandEnvironmentVariables([string]$regle.ApplicationName).Trim('"')
            if ($application -ine $Moteur.Executable -or $regle.ServiceName -or
                $regle.LocalPorts -ne '*' -or $regle.RemotePorts -ne '*' -or
                $regle.LocalAddresses -ne '*' -or $regle.RemoteAddresses -ne '*' -or
                $regle.InterfaceTypes -ne 'All' -or $regle.Interfaces) { continue }
            $autorisations++
        }
        $resultat.lecture = $true
        $resultat.profilsActifs = @(1,2,4 | Where-Object { $_ -band $profils }).Count
        $resultat.reglesLues = $regles.Count
        $resultat.autorisationsProgrammeSansRestriction = $autorisations
    } catch { }
    return $resultat
}

function Lire-CleMoteur($Moteur) {
    if (!$Moteur) { return }
    $options = [regex]::Matches($Moteur.Ligne, '(?:^|\s)--api-key-file(?:\s+|=)(?:"([^"]+)"|(\S+))')
    if ($options.Count -ne 1) { return }
    $fichier = if ($options[0].Groups[1].Success) { $options[0].Groups[1].Value } else { $options[0].Groups[2].Value }
    if (![IO.Path]::IsPathFullyQualified($fichier) -or $fichier -match '^[\\/]{2}') { return }
    try {
        $cle = Get-Content -LiteralPath $fichier | Where-Object { $_ -and -not $_.TrimStart().StartsWith('#') } |
            Select-Object -First 1
        if ($cle) { return $cle.Trim() }
    } catch { }
}

function Lire-RouteMoteur([ValidateSet('slots','metrics')][string]$Route, [string]$Cle) {
    if (!$Cle) { return }
    return Invoke-WebRequest "http://127.0.0.1:8081/$Route" -Headers @{ Authorization = ('Bearer ' + $Cle) } `
        -TimeoutSec 5 -MaximumRedirection 0 -NoProxy -DisableKeepAlive -SkipHttpErrorCheck
}

function Lire-SlotsMoteur([string]$Cle) {
    $etatSlots = [ordered]@{ http = $null; total = $null; actifs = $null }
    if (!$Cle) { return $etatSlots }
    try {
        $route = Lire-RouteMoteur 'slots' $Cle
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

function Lire-CompteursMoteur([string]$Cle) {
    $etatCompteurs = [ordered]@{ http = $null; actives = $null; differees = $null }
    if (!$Cle) { return $etatCompteurs }
    try {
        $route = Lire-RouteMoteur 'metrics' $Cle
        $etatCompteurs.http = [int]$route.StatusCode
        if ($etatCompteurs.http -ne 200) { return $etatCompteurs }
        $compteurs = @{ actives = 'requests_processing'; differees = 'requests_deferred' }
        foreach ($nom in $compteurs.Keys) {
            $motif = '(?m)^llamacpp:{0}[ \t]+([0-9]+)[ \t]*\r?$' -f $compteurs[$nom]
            $releves = [regex]::Matches($route.Content, $motif)
            $nombre = 0
            if ($releves.Count -eq 1 -and [int]::TryParse($releves[0].Groups[1].Value, [ref]$nombre)) {
                $etatCompteurs[$nom] = $nombre
            }
        }
    } catch { }
    return $etatCompteurs
}

$avantPasserelle = Lire-ProprietaireOxx 'Passerelle' 18504 'passerelle.mjs'
$passerelle = Lire-RouteOxx 'http://127.0.0.1:18504/health'
$identitePasserelle = Comparer-ProprietaireOxx $avantPasserelle (Lire-ProprietaireOxx 'Passerelle' 18504 'passerelle.mjs')
$avantBackend = Lire-ProprietaireOxx 'Backend' 8507 '../server/demo-web-codex.mjs'
$backend = Lire-RouteOxx 'http://127.0.0.1:8507/disponibilite'
$identiteBackend = Comparer-ProprietaireOxx $avantBackend (Lire-ProprietaireOxx 'Backend' 8507 '../server/demo-web-codex.mjs')
$registre = & node (Join-Path $PSScriptRoot 'verifier-etat-reprise.mjs') $Etat | ConvertFrom-Json -AsHashtable
$avant = Lire-ProprietaireMoteur
$cleMoteur = Lire-CleMoteur $avant
$slots = Lire-SlotsMoteur $cleMoteur
$compteurs = Lire-CompteursMoteur $cleMoteur
$cleMoteur = $null
$parefeu = Lire-ParefeuMoteur $avant
$tcp = @(Get-NetTCPConnection -State Established -LocalPort 8081 -ErrorAction SilentlyContinue).Count
$apres = Lire-ProprietaireMoteur
$stable = $avant -and $apres -and $avant.ProcessId -eq $apres.ProcessId -and
    $avant.Creation -eq $apres.Creation -and $avant.Adresse -ceq $apres.Adresse -and $avant.Ligne -ceq $apres.Ligne -and
    $avant.Executable -ieq $apres.Executable
if (!$stable) { $slots = [ordered]@{ http = $null; total = $null; actifs = $null } }

[ordered]@{
    dateUtc = [DateTime]::UtcNow.ToString('o')
    passerelle = @{ http = $passerelle.Statut; verdict = $passerelle.Corps?.verdict; identite = $identitePasserelle }
    backend = @{
        http = $backend.Statut
        identite = $identiteBackend
        contrat = $backend.Corps?.service -eq 'oxx' -and $backend.Corps?.version -eq 1 -and
            $backend.Corps?.lecture -is [bool] -and $backend.Corps?.tours -in @('pret', 'occupe', 'inconnu', 'indisponible')
    }
    reprise = $registre
    moteur = @{
        proprietaireStable = [bool]$stable
        ecouteHorsBoucleLocale = if ($stable) { $apres.Adresse -notin @('127.0.0.1','::1') }
        connexionsEtablies = if ($stable) { $tcp }
        slots = $slots
        compteurs = if ($stable) { $compteurs }
        parefeu = if ($stable) { $parefeu }
    }
    reservation = 'observation_uniquement'
} | ConvertTo-Json -Compress -Depth 6
