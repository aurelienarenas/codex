#Requires -Version 7.4
[CmdletBinding()]
param([switch]$Transfert, [string]$TemoinJournal)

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
$console = $null
$temoin = $null
$lecturesJournal = 0

if ($TemoinJournal) {
    if (!$Transfert) { throw 'Le témoin de journal exige le mode transfert.' }
    $copie = Get-Item -LiteralPath (Split-Path -Parent $PSScriptRoot)
    if ($copie.Name -cnotmatch '^oxx-compatibilite-[A-Za-z0-9]+$' -or
        $copie.Parent.FullName -ne $racineTemp.TrimEnd('\') -or
        (Get-Item -LiteralPath $TemoinJournal).FullName -ne (Join-Path $PSScriptRoot 'journal.json')) {
        throw 'Le témoin exige la copie temporaire du banc de compatibilité.'
    }
    $temoin = Get-Content -LiteralPath $TemoinJournal -Raw | ConvertFrom-Json
    if ($temoin.jeton -cnotmatch '^[A-Za-z0-9_-]{43}$' -or
        $temoin.session -cnotmatch '^[a-f0-9-]{36}$' -or $temoin.epoque -cnotmatch '^[a-f0-9-]{36}$' -or
        $temoin.projet -ne 'catalogue' -or @($temoin.entrees).Count -ne 2) {
        throw 'Témoin de journal de laboratoire invalide.'
    }
}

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
    return [pscustomobject]@{
        pid = $processus.ProcessId; creation = $processus.CreationDate; nonce = $lancement.nonce; parent = $parent.ProcessId
    }
}

function Verifier-Refus([string]$Hote, [string]$Verdict) {
    $requete = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Get, "http://127.0.0.1:$port/sessions")
    $requete.Headers.Host = $Hote
    $requete.Headers.ConnectionClose = $true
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

function Lire-TestLocal([string]$Route, [string]$Jeton) {
    $requete = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Get, "http://127.0.0.1:$port$Route")
    $requete.Headers.ConnectionClose = $true
    if ($Jeton) {
        $requete.Headers.Authorization = [Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', $Jeton)
    }
    try {
        $reponse = $client.Send($requete)
        try {
            return [pscustomobject]@{
                statut = [int]$reponse.StatusCode
                corps = $reponse.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json -AsHashtable
            }
        } finally { $reponse.Dispose() }
    } finally { $requete.Dispose() }
}

function Verifier-Journal {
    if (!$temoin) { return }
    $sante = Lire-TestLocal '/health'
    $cible = "/journal?projet=catalogue&session=$($temoin.session)"
    $journal = Lire-TestLocal $cible $temoin.jeton
    $anonyme = Lire-TestLocal $cible
    $interdit = Lire-TestLocal "/journal?projet=stock&session=$($temoin.session)" $temoin.jeton
    if ($sante.statut -ne 200 -or $sante.corps.verdict -ne 'pret' -or $sante.corps.lecture -ne $true -or
        $journal.statut -ne 200 -or $journal.corps.epoque -ne $temoin.epoque -or
        @($journal.corps.elements).Count -ne 2 -or $anonyme.statut -ne 401 -or $interdit.statut -ne 403) {
        throw "La santé, les droits ou l’époque du journal ont changé pendant le transfert."
    }
    for ($index = 0; $index -lt 2; $index++) {
        $lu = $journal.corps.elements[$index]
        $attendu = $temoin.entrees[$index]
        if ($lu.type -cne $attendu.type -or $lu.texte -cne $attendu.texte -or $lu.tour -cne $attendu.tour -or
            $lu.cle -cne $attendu.cle -or [bool]$lu.finaleAttestee -ne [bool]$attendu.finaleAttestee) {
            throw 'Le journal relu ne correspond pas au témoin de laboratoire.'
        }
    }
    $script:lecturesJournal++
}

function Verifier-IntervalleSansEcoute {
    $sonde = [Net.Sockets.Socket]::new(
        [Net.Sockets.AddressFamily]::InterNetwork, [Net.Sockets.SocketType]::Stream, [Net.Sockets.ProtocolType]::Tcp)
    $limite = [Threading.CancellationTokenSource]::new(200)
    $adresse = [Net.IPEndPoint]::new([Net.IPAddress]::Loopback, $port)
    try {
        $sonde.ConnectAsync($adresse, $limite.Token).AsTask().GetAwaiter().GetResult()
        throw 'Une écoute inattendue répond entre les deux contrôleurs.'
    } catch {
        $cause = $_.Exception.GetBaseException()
        if ($cause -is [OperationCanceledException]) { return }
        if ($cause -is [Net.Sockets.SocketException] -and
            $cause.SocketErrorCode -eq [Net.Sockets.SocketError]::ConnectionRefused) { return }
        throw
    } finally { $limite.Dispose(); $sonde.Dispose() }
}

function Attendre-Arret([switch]$ConsoleSeule) {
    Attendre 'fermeture du port et sortie du contrôleur' {
        $processus = if ($proprietaire) {
            Get-CimInstance Win32_Process -Filter ('ProcessId = ' + [int]$proprietaire.pid)
        }
        (!$processus -or $processus.CreationDate -ne $proprietaire.creation) -and
        !(Test-Path -LiteralPath $etat) -and
        @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue).Count -eq 0 -and
        (Get-ScheduledTask -TaskPath '\' -TaskName $nomTache).State -ne 'Running'
    } | Out-Null
    if (!$ConsoleSeule -and (Get-ScheduledTaskInfo -TaskPath '\' -TaskName $nomTache).LastTaskResult -ne 0) {
        throw 'Le Planificateur a signalé un arrêt en échec.'
    }
}

function Demarrer-ConsoleDirecte {
    Start-Process -FilePath $executable -ArgumentList $argsTache -WorkingDirectory $dossier -WindowStyle Hidden -PassThru
}

function Verifier-Console([Diagnostics.Process]$Controleur, $Ecoute) {
    if ($Controleur.HasExited -or $Ecoute.parent -ne $Controleur.Id) {
        throw 'Le contrôleur direct doit être le parent de la passerelle.'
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

    if ($Transfert) {
        $empreinteConfiguration = (Get-FileHash -LiteralPath $configuration).Hash
        $console = Demarrer-ConsoleDirecte
        $proprietaire = Attendre 'écoute du lanceur direct' { Lire-Passerelle }
        Verifier-Console $console $proprietaire
        Verifier-Refus -Hote $hoteFictif -Verdict 'acces_interdit'
        Verifier-Journal
        $premier = $proprietaire
        $avant = Get-ScheduledTaskInfo -TaskName $nomTache -TaskPath '\'
        Start-ScheduledTask -TaskName $nomTache -TaskPath '\'
        $collision = Attendre 'refus du double démarrage' {
            $info = Get-ScheduledTaskInfo -TaskName $nomTache -TaskPath '\'
            if ($info.LastRunTime -gt $avant.LastRunTime -and $info.LastTaskResult -ne 0 -and
                (Get-ScheduledTask -TaskName $nomTache -TaskPath '\').State -ne 'Running') { $info }
        }
        $encore = Lire-Passerelle
        if ($encore.nonce -ne $premier.nonce -or $encore.creation -ne $premier.creation -or
            $collision.LastTaskResult -eq 0) {
            throw 'La tentative planifiée doit préserver le lanceur direct.'
        }
        Verifier-Refus -Hote $hoteFictif -Verdict 'acces_interdit'

        $chronoTransfert = [Diagnostics.Stopwatch]::StartNew()
        & $lanceur -Configuration $configuration -Composant Passerelle -Arreter
        Attendre-Arret -ConsoleSeule
        if (!$console.WaitForExit(3000) -or $console.ExitCode -ne 0) { throw 'Sortie du lanceur direct non attestée.' }
        $ancienControleur = $console.Id
        $console.Dispose()
        $console = $null
        $proprietaire = $null
        Verifier-IntervalleSansEcoute
        Start-ScheduledTask -TaskName $nomTache -TaskPath '\'
        $proprietaire = Attendre 'écoute planifiée après transfert' { Lire-Passerelle }
        if ($proprietaire.parent -eq $ancienControleur -or $proprietaire.creation -le $premier.creation -or
            (Get-ScheduledTask -TaskName $nomTache -TaskPath '\').State -ne 'Running') {
            throw 'La tâche doit servir avec un nouveau contrôleur.'
        }
        Verifier-Refus -Hote $hoteFictif -Verdict 'acces_interdit'
        Verifier-Journal
        $chronoTransfert.Stop()
        $planifie = $proprietaire

        $retour = [Diagnostics.Stopwatch]::StartNew()
        & $lanceur -Configuration $configuration -Composant Passerelle -Arreter
        Attendre-Arret
        $proprietaire = $null
        Disable-ScheduledTask -TaskName $nomTache -TaskPath '\' | Out-Null
        Verifier-IntervalleSansEcoute
        $console = Demarrer-ConsoleDirecte
        $proprietaire = Attendre 'restauration du lanceur direct' { Lire-Passerelle }
        Verifier-Console $console $proprietaire
        if ($proprietaire.creation -le $planifie.creation -or
            (Get-FileHash -LiteralPath $configuration).Hash -ne $empreinteConfiguration) {
            throw 'La restauration doit conserver la configuration et ouvrir un nouveau processus.'
        }
        Verifier-Refus -Hote $hoteFictif -Verdict 'acces_interdit'
        Verifier-Journal
        $retour.Stop()
        & $lanceur -Configuration $configuration -Composant Passerelle -Arreter
        Attendre-Arret -ConsoleSeule
        if (!$console.WaitForExit(3000) -or $console.ExitCode -ne 0) { throw 'Sortie après restauration non attestée.' }
        $console.Dispose()
        $console = $null
        $proprietaire = $null
        [pscustomobject]@{
            refusDoubleLancement = $true
            refusHttp = 4
            connexionsIndisponibles = 2
            configurationIdentique = $true
            lecturesJournal = $lecturesJournal
            transfertSecondes = [Math]::Round($chronoTransfert.Elapsed.TotalSeconds, 2)
            retourSecondes = [Math]::Round($retour.Elapsed.TotalSeconds, 2)
            dureeSecondes = [Math]::Round($chronometre.Elapsed.TotalSeconds, 2)
        } | ConvertTo-Json -Compress
        return
    }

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
    if ($console) {
        if (!$console.HasExited) {
            & $lanceur -Configuration $configuration -Composant Passerelle -Arreter
            if (!$console.WaitForExit(14000)) { throw 'Le contrôleur direct de laboratoire est encore actif.' }
        }
        $console.Dispose()
        $proprietaire = $null
    }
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
        if ($port -and @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue).Count) {
            throw 'Le port de laboratoire est encore occupé.'
        }
        $temporaire = Get-Item -LiteralPath $dossier
        $dossierReel = $temporaire.FullName
        if ($dossierReel -ne $dossier -or (Split-Path -Parent $dossierReel) -ne $racineTemp.TrimEnd('\') -or
            $temporaire.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
            throw 'Répertoire de nettoyage inattendu.'
        }
        Remove-Item -LiteralPath $dossierReel -Recurse -Force
    }
}
