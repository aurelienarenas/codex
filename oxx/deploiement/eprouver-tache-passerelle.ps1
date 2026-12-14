#Requires -Version 7.4
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$chronometre = [Diagnostics.Stopwatch]::StartNew()
$identite = [Security.Principal.WindowsIdentity]::GetCurrent()
$identifiant = [guid]::NewGuid().ToString('N')
$nomTache = "OXX Labo Passerelle $identifiant"
$racineTemp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$dossier = Join-Path $racineTemp "oxx-tache-$identifiant"
$configuration = Join-Path $dossier 'service.json'
$etat = Join-Path $dossier 'passerelle-processus.json'
$lanceur = Join-Path $PSScriptRoot 'service-windows.ps1'
$aliasPowerShell = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\pwsh.exe'
$executable = if (Test-Path -LiteralPath $aliasPowerShell -PathType Leaf) {
    $aliasPowerShell
} else {
    (Get-Command pwsh.exe -ErrorAction Stop).Source
}
$hoteFictif = 'oxx-deploiement.example.invalid'
$enregistree = $false
$proprietaire = $null
$client = $null

function Attendre($Etape, [scriptblock]$Verifier) {
    $attente = [Diagnostics.Stopwatch]::StartNew()
    do {
        $resultat = & $Verifier
        if ($resultat) { return $resultat }
        Start-Sleep -Milliseconds 100
    } while ($attente.Elapsed.TotalSeconds -lt 12)
    throw "Le contrôle suivant a expiré : $Etape."
}

function Lire-Passerelle {
    $lancement = try { Get-Content -LiteralPath $etat -Raw | ConvertFrom-Json } catch { return }
    if ($lancement.composant -ne 'Passerelle' -or $lancement.port -ne $port -or !$lancement.nonce) { return }
    $ecoutes = @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)
    if ($ecoutes.Count -ne 1 -or $ecoutes[0].LocalAddress -ne '127.0.0.1' -or
        $ecoutes[0].OwningProcess -ne $lancement.pid) { return }
    $processus = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + [int]$lancement.pid)
    if (!$processus -or $processus.Name -ne 'node.exe' -or
        $processus.CommandLine -notmatch [regex]::Escape((Join-Path $PSScriptRoot 'passerelle.mjs'))) { return }
    $parent = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + [int]$processus.ParentProcessId)
    if (!$parent -or $parent.Name -ne 'pwsh.exe' -or
        $parent.CommandLine -notmatch [regex]::Escape($configuration)) { return }
    $compte = Invoke-CimMethod -InputObject $processus -MethodName GetOwnerSid
    if ($compte.ReturnValue -ne 0 -or $compte.Sid -ne $identite.User.Value) { return }
    return [pscustomobject]@{ pid = $processus.ProcessId; creation = $processus.CreationDate; nonce = $lancement.nonce }
}

function Verifier-Refus([string]$Hote, [string]$Verdict) {
    $requete = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Get, "http://127.0.0.1:$port/sessions")
    $requete.Headers.Host = $Hote
    try {
        $reponse = $client.Send($requete)
        try {
            $corps = $reponse.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
            if ([int]$reponse.StatusCode -ne 403 -or $corps.verdict -ne $Verdict) {
                throw 'La passerelle a produit une réponse différente du refus attendu.'
            }
        } finally { $reponse.Dispose() }
    } finally { $requete.Dispose() }
}

function Attendre-Arret {
    Attendre 'fermeture du port et sortie du contrôleur' {
        $processus = if ($proprietaire) {
            Get-CimInstance Win32_Process -Filter ('ProcessId = ' + [int]$proprietaire.pid)
        }
        (!$processus -or $processus.CreationDate -ne $proprietaire.creation) -and
        !(Test-Path -LiteralPath $etat) -and
        @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue).Count -eq 0 -and
        (Get-ScheduledTask -TaskPath '\' -TaskName $nomTache).State -ne 'Running'
    } | Out-Null
    if ((Get-ScheduledTaskInfo -TaskPath '\' -TaskName $nomTache).LastTaskResult -ne 0) {
        throw 'Le Planificateur a signalé un arrêt en échec.'
    }
}

try {
    New-Item -ItemType Directory -Path $dossier | Out-Null
    @{
        origine = "https://$hoteFictif"
        accessIssuer = 'https://oxx-deploiement-labo.cloudflareaccess.com'
        accessAudience = '0' * 64
    } | ConvertTo-Json -Compress | Set-Content -LiteralPath $configuration -Encoding utf8NoBOM
    $allocation = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $allocation.Start()
    try { $port = $allocation.LocalEndpoint.Port }
    finally { $allocation.Stop() }
    if ($port -lt 49152) { throw 'Le port choisi doit être éphémère.' }
    $argsTache = '-WindowStyle Hidden -NonInteractive -File "{0}" -Configuration "{1}" -Composant Passerelle -Port {2}' -f
        $lanceur, $configuration, $port
    $principal = New-ScheduledTaskPrincipal -UserId $identite.Name -LogonType Interactive -RunLevel Limited
    $action = New-ScheduledTaskAction -Execute $executable -Argument $argsTache -WorkingDirectory $dossier
    $reglages = New-ScheduledTaskSettingsSet -Hidden -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
    $tache = New-ScheduledTask -Action $action -Principal $principal -Settings $reglages
    Register-ScheduledTask -TaskName $nomTache -TaskPath '\' -InputObject $tache | Out-Null
    $enregistree = $true
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.UseProxy = $false
    $client = [Net.Http.HttpClient]::new($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(3)

    Start-ScheduledTask -TaskName $nomTache -TaskPath '\'
    $proprietaire = Attendre 'première écoute loopback' { Lire-Passerelle }
    Verifier-Refus -Hote $hoteFictif -Verdict 'acces_interdit'
    Verifier-Refus -Hote 'autre.example.invalid' -Verdict 'origine_interdite'
    $premierePreuve = $chronometre.Elapsed.TotalSeconds
    $premier = $proprietaire
    Start-ScheduledTask -TaskName $nomTache -TaskPath '\'
    $encore = Lire-Passerelle
    if (!$encore -or $encore.nonce -ne $premier.nonce -or $encore.creation -ne $premier.creation) {
        throw 'Un démarrage redondant a modifié le propriétaire du port.'
    }
    & $lanceur -Configuration $configuration -Composant Passerelle -Arreter
    Attendre-Arret
    $proprietaire = $null
    Start-ScheduledTask -TaskName $nomTache -TaskPath '\'
    $proprietaire = Attendre 'seconde écoute loopback' { Lire-Passerelle }
    if ($proprietaire.nonce -eq $premier.nonce -or $proprietaire.creation -le $premier.creation) {
        throw 'La seconde écoute doit appartenir à un nouveau processus.'
    }
    Verifier-Refus -Hote $hoteFictif -Verdict 'acces_interdit'
    & $lanceur -Configuration $configuration -Composant Passerelle -Arreter
    Attendre-Arret
    $proprietaire = $null
    [pscustomobject]@{
        demarrages = 2
        arrets = 2
        refusHttp = 3
        doublonIgnore = $true
        premierePreuveSecondes = [Math]::Round($premierePreuve, 2)
        dureeSecondes = [Math]::Round($chronometre.Elapsed.TotalSeconds, 2)
    } | ConvertTo-Json -Compress
} finally {
    if ($client) { $client.Dispose() }
    if ($enregistree) {
        if ($proprietaire -or (Test-Path -LiteralPath $etat)) {
            & $lanceur -Configuration $configuration -Composant Passerelle -Arreter
        }
        try {
            if ((Get-ScheduledTask -TaskName $nomTache -TaskPath '\').State -eq 'Running') {
                Attendre-Arret
            }
        } finally {
            if ((Get-ScheduledTask -TaskName $nomTache -TaskPath '\').State -ne 'Running') {
                Unregister-ScheduledTask -TaskName $nomTache -TaskPath '\' -Confirm:$false
            } else {
                throw "Le Planificateur n’a pas libéré la tâche de laboratoire $nomTache."
            }
        }
    }
    if (Test-Path -LiteralPath $dossier) {
        $temporaire = Get-Item -LiteralPath $dossier
        $dossierReel = $temporaire.FullName
        if ($dossierReel -ne $dossier -or (Split-Path -Parent $dossierReel) -ne $racineTemp.TrimEnd('\') -or
            $temporaire.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
            throw 'Répertoire de nettoyage inattendu.'
        }
        Remove-Item -LiteralPath $dossierReel -Recurse -Force
    }
}
