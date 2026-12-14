#Requires -Version 7.4
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$portMoteur = 8081

function Lire-Proprietaire {
    $ecoutes = @(Get-NetTCPConnection -State Listen -LocalPort $portMoteur -ErrorAction Stop)
    if ($ecoutes.Count -ne 1 -or $ecoutes[0].LocalAddress -ne '0.0.0.0') {
        throw 'Ce plan exige une seule écoute IPv4 du moteur hors boucle locale sur 8081.'
    }
    $processus = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $ecoutes[0].OwningProcess)
    if ($processus.Name -ine 'llama-server.exe' -or !$processus.CreationDate -or
        $processus.ExecutablePath -notmatch '^[A-Za-z]:[\\/]' -or !(Test-Path -LiteralPath $processus.ExecutablePath -PathType Leaf)) {
        throw 'Le binaire propriétaire de 8081 reste indéterminé.'
    }
    return $processus
}

$avant = Lire-Proprietaire
$observation = & (Join-Path $PSScriptRoot 'precontroler-corex.ps1') | ConvertFrom-Json
$apres = Lire-Proprietaire
if ($avant.ProcessId -ne $apres.ProcessId -or $avant.CreationDate -ne $apres.CreationDate -or
    $avant.ExecutablePath -ine $apres.ExecutablePath -or !$observation.moteur.proprietaireStable -or
    !$observation.moteur.ecouteHorsBoucleLocale) {
    throw 'Le propriétaire de 8081 change pendant le relevé.'
}
if ($observation.moteur.slots.http -ne 200 -or $observation.moteur.slots.total -lt 1 -or
    $null -eq $observation.moteur.slots.actifs -or $null -eq $observation.moteur.connexionsEtablies) {
    throw 'Les slots et connexions de 8081 restent indéterminés.'
}

$nom = 'Codoxx-Recette-Qwen4-' + [guid]::NewGuid().ToString('N')
[pscustomobject]@{
    Verdict = 'plan_en_lecture_seule'
    Proprietaire = [pscustomobject]@{
        ProcessId = $apres.ProcessId
        CreationUtc = $apres.CreationDate.ToUniversalTime()
        Programme = $apres.ExecutablePath
    }
    SlotsActifs = $observation.moteur.slots.actifs
    ConnexionsEtablies = $observation.moteur.connexionsEtablies
    CompteursNatifs = $observation.moteur.compteurs
    Ajout = @{
        Name = $nom
        DisplayName = 'Codoxx, fermeture temporaire du moteur de recette'
        PolicyStore = 'PersistentStore'
        Direction = 'Inbound'
        Action = 'Block'
        Enabled = 'True'
        Profile = 'Any'
        Protocol = 'TCP'
        Program = $apres.ExecutablePath
        LocalPort = $portMoteur
        RemoteAddress = @('0.0.0.0-126.255.255.255', '128.0.0.0-255.255.255.255')
    }
    Retrait = @{ Name = $nom; PolicyStore = 'PersistentStore' }
}
