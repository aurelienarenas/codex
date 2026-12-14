#Requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Configuration,
    [Parameter(Mandatory)][ValidateSet('Backend','Passerelle')][string]$Composant,
    [switch]$Arreter,
    [switch]$Superviser,
    [guid]$CampagneSupervision,
    [switch]$Labo,
    [guid]$ActionLabo,
    [ValidateRange(1,65535)][int]$Port = 8504
)

$ErrorActionPreference = 'Stop'
if (!$Labo -and $PSBoundParameters.ContainsKey('ActionLabo')) { throw 'ActionLabo exige le mode Labo.' }
if (($Superviser -and ($Composant -ne 'Backend' -or $Arreter -or
        ($PSBoundParameters.ContainsKey('CampagneSupervision') -and
            ($null -eq $CampagneSupervision -or $CampagneSupervision -eq [guid]::Empty)))) -or
    (!$Superviser -and $PSBoundParameters.ContainsKey('CampagneSupervision'))) {
    throw 'La supervision exige un démarrage Backend. Un identifiant fourni doit être non nul.'
}
if ($Superviser -and !$PSBoundParameters.ContainsKey('CampagneSupervision')) { $CampagneSupervision = [guid]::NewGuid() }
$configurationLocale = (Get-Item -LiteralPath $Configuration).FullName
$parametres = Get-Content -LiteralPath $configurationLocale -Raw | ConvertFrom-Json
$dossier = Split-Path -Parent $configurationLocale
if ($Labo) {
    $itemLabo = Get-Item -LiteralPath $dossier
    $racineTemp = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName.TrimEnd('\')
    if ($Composant -ne 'Backend' -or $PSBoundParameters.ContainsKey('Port') -or (!$Arreter -and !$Superviser -and $ActionLabo -eq [guid]::Empty) -or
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
function Publier-Json([string]$Chemin, $Contenu) {
    $temporaire = "$Chemin.$([guid]::NewGuid().ToString('N')).tmp"
    try {
        $Contenu | ConvertTo-Json -Compress -Depth 6 | Set-Content -LiteralPath $temporaire -Encoding utf8NoBOM
        [IO.File]::Move($temporaire, $Chemin, $true)
    } finally {
        if (Test-Path -LiteralPath $temporaire -PathType Leaf) { Remove-Item -LiteralPath $temporaire }
    }
}
if ($Arreter) {
    if (!(Test-Path -LiteralPath $lireEtat -PathType Leaf)) { return }
    $actuel = Get-Content -LiteralPath $lireEtat -Raw | ConvertFrom-Json
    if ($actuel.composant -ne $Composant -or $actuel.pid -lt 1 -or !$actuel.nonce) {
        throw 'Etat du service OXX incoherent.'
    }
    $ordre = @{nonce=$actuel.nonce; pid=$actuel.pid}
    if ($actuel.supervision) {
        $ordre.supervision = $actuel.supervision
        Publier-Json $arreterDemande $ordre
    } else {
        $ordre | ConvertTo-Json -Compress | Set-Content -LiteralPath $arreterDemande -Encoding utf8NoBOM
    }
    return
}

$garde = [IO.File]::Open($verrou, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
$processus = $null
$sortie = $erreur = $null
$appServeur = $null
$volontaire = $false
$signaleArret = $false
$etatPublie = $false
$budget = Join-Path $PSScriptRoot 'budget-supervision-backend.mjs'
$decisionSupervision = Join-Path $dossier 'backend-supervision.json'
$node = (Get-Command node.exe).Source
function Invoquer-Budget([string]$Operation, [string]$Preuve = 'inconnue') {
    $decision = & $node $budget $Operation $dossier $CampagneSupervision.ToString() $Preuve
    if ($LASTEXITCODE -ne 0) { throw 'Le registre durable de supervision ne répond pas.' }
    return $decision | ConvertFrom-Json
}
function Lire-ArretSupervise {
    if (!$Superviser -or !(Test-Path -LiteralPath $arreterDemande -PathType Leaf)) { return $false }
    try { $demande = Get-Content -LiteralPath $arreterDemande -Raw | ConvertFrom-Json } catch { return $false }
    return $demande.supervision -ceq $CampagneSupervision.ToString()
}
function Lire-SortieNative {
    $portLibre = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -eq $portPublie).Count -eq 0
    $descendants = @(Get-CimInstance Win32_Process -Filter ('ParentProcessId = ' + $processus.Id))
    if ($appServeur -and $appServeur.WaitForExit(0) -and $portLibre -and !$descendants.Count) { return 'attestee' }
    return 'inconnue'
}
function Terminer-CampagneSupervisee {
    $decision = Invoquer-Budget 'terminer' (Lire-SortieNative)
    $decision | Add-Member -NotePropertyName nonce -NotePropertyValue $nonce
    Publier-Json $decisionSupervision $decision
    return $decision.autorisee
}
try {
    if ($Superviser) {
        if (Test-Path -LiteralPath $lireEtat) { throw 'État précédent du backend encore présent.' }
        if (Test-Path -LiteralPath (Join-Path $dossier 'etat/.verrou')) { throw 'Le profil du backend reste verrouillé.' }
        if (!(Invoquer-Budget 'prendre').autorisee) { exit 44 }
    } elseif ($Composant -eq 'Backend') {
        $registreSupervision = Join-Path $dossier 'backend-supervision.sqlite'
        $registrePresent = try { Get-Item -LiteralPath $registreSupervision -ErrorAction Stop }
            catch [System.Management.Automation.ItemNotFoundException] { $null }
        if ($registrePresent) {
            $decisionDirecte = & $node $budget 'verifier-direct' $dossier
            if ($LASTEXITCODE -ne 0) { throw 'Le registre de supervision ne permet pas de vérifier le démarrage direct.' }
            $autorisee = ($decisionDirecte | ConvertFrom-Json).autorisee
            if ($autorisee -isnot [bool]) { throw 'Verdict de démarrage direct invalide.' }
            if (!$autorisee) { exit 44 }
        }
    }
    $depot = Split-Path -Parent $PSScriptRoot
    do {
        $nonce = [guid]::NewGuid().ToString()
        $signaleArret = $false
        $ordrePanne = Join-Path $dossier "ordre-$nonce"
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
            $lancement.Environment['OXX_ORDRE_SORTIE_LABO'] = if ($Superviser) { $ordrePanne } else { Join-Path $dossier "ordre-$ActionLabo" }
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
            foreach ($cleAcces in @('OXX_ACCESS_EMAIL','OXX_ACCESS_COMPTES','OXX_ACCESS_ISSUER','OXX_ACCESS_AUDIENCE',
                    'OXX_ACCESS_SERVICES')) {
                $lancement.Environment.Remove($cleAcces) | Out-Null
            }
            # accessComptes : association explicite adresse/identifiant/projets, exclusive de l'ancien accessEmail.
            # Aucun message ne cite d'adresse. La validation de fond reste celle du backend, avant l'app-server.
            $proprietesAcces = @($parametres.PSObject.Properties.Name)
            if ($proprietesAcces -contains 'accessComptes') {
                if ($proprietesAcces -contains 'accessEmail') {
                    throw 'Configuration Cloudflare Access ambiguë : accessComptes et accessEmail sont exclusifs.'
                }
                $comptesAcces = $parametres.accessComptes
                if ($comptesAcces -isnot [array] -or $comptesAcces.Count -lt 1 -or
                    !$parametres.accessIssuer -or !$parametres.accessAudience) {
                    throw 'accessComptes exige un tableau non vide, accessIssuer et accessAudience.'
                }
                $comptesTransmis = foreach ($compteAcces in $comptesAcces) {
                    $clesCompte = if ($compteAcces -is [pscustomobject]) {
                        @($compteAcces.PSObject.Properties.Name | Sort-Object) -join ','
                    } else { '' }
                    if ($clesCompte -cne 'email,identifiant,projets' -or $compteAcces.email -isnot [string] -or
                        $compteAcces.identifiant -isnot [string] -or $compteAcces.projets -isnot [array]) {
                        throw 'Chaque entrée accessComptes exige exactement email, identifiant et projets (tableau).'
                    }
                    [ordered]@{email=$compteAcces.email; identifiant=$compteAcces.identifiant
                        projets=[object[]]@($compteAcces.projets)}
                }
                $lancement.Environment['OXX_ACCESS_COMPTES'] =
                    ConvertTo-Json -InputObject @($comptesTransmis) -Compress -Depth 4
                $lancement.Environment['OXX_ACCESS_ISSUER'] = [string]$parametres.accessIssuer
                $lancement.Environment['OXX_ACCESS_AUDIENCE'] = [string]$parametres.accessAudience
            } elseif ($parametres.accessEmail) {
                $lancement.Environment['OXX_ACCESS_EMAIL'] = [string]$parametres.accessEmail
                $lancement.Environment['OXX_ACCESS_ISSUER'] = [string]$parametres.accessIssuer
                $lancement.Environment['OXX_ACCESS_AUDIENCE'] = [string]$parametres.accessAudience
            }
            # accessServices (opt-in) : chemin absolu d'un fichier privé {version:1,services:[...]} portant Client IDs
            # publics, identifiants, projets et révocation, jamais de Client Secret. Seul le chemin est transmis ; le
            # fichier est lu et validé par le backend avant l'app-server. Aucun message ne cite le chemin.
            if ($proprietesAcces -contains 'accessServices') {
                $cheminServices = $parametres.accessServices
                if (!$lancement.Environment.ContainsKey('OXX_ACCESS_ISSUER') -or $cheminServices -isnot [string] -or
                    ![IO.Path]::IsPathFullyQualified($cheminServices) -or
                    !$cheminServices.EndsWith('.json', [StringComparison]::OrdinalIgnoreCase) -or
                    !(Test-Path -LiteralPath $cheminServices -PathType Leaf)) {
                    throw "accessServices exige accessComptes ou accessEmail et le chemin absolu d'un fichier .json existant."
                }
                $lancement.Environment['OXX_ACCESS_SERVICES'] = $cheminServices
            }
        } else {
            $lancement.Environment['OXX_ORIGINE_HTTPS'] = [string]$parametres.origine
            $arguments = @((Join-Path $depot 'deploiement/passerelle.mjs'),'--port',"$Port")
            # La passerelle vérifie l'assertion sans connaître les comptes : aucune adresse ne lui est transmise.
            foreach ($cleAcces in @('OXX_ACCESS_EMAIL','OXX_ACCESS_COMPTES','OXX_ACCESS_SERVICES')) {
                $lancement.Environment.Remove($cleAcces) | Out-Null
            }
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
        $etatProcessus = @{pid=$processus.Id; nonce=$nonce; composant=$Composant; port=$portPublie}
        if ($Superviser) {
            $etatProcessus.supervision = $CampagneSupervision.ToString()
            $etatProcessus.controleur = $PID
        }
        if ($Superviser) {
            $delaiFils = [Diagnostics.Stopwatch]::StartNew()
            do {
                $fils = @(Get-CimInstance Win32_Process -Filter ('ParentProcessId = ' + $processus.Id) |
                    Where-Object { $_.ExecutablePath -ieq $parametres.codex -and $_.CommandLine -match '\bapp-server\s+--listen\s+stdio://' })
                if ($fils.Count -gt 0 -or $processus.HasExited -or $Labo) { break }
                Start-Sleep -Milliseconds 100
            } while ($delaiFils.Elapsed.TotalSeconds -lt 8)
            if ($fils.Count -eq 1) {
                $appServeur = Get-Process -Id $fils[0].ProcessId
                if ([Math]::Abs(($appServeur.StartTime - $fils[0].CreationDate).TotalMilliseconds) -gt 1) {
                    throw 'Création du processus app-server de copie incohérente.'
                }
                [void]$appServeur.Handle
                $etatProcessus.appServer = $appServeur.Id
            }
        }
        if ($Superviser) { Publier-Json $lireEtat $etatProcessus }
        else { $etatProcessus | ConvertTo-Json -Compress | Set-Content -LiteralPath $lireEtat -Encoding utf8NoBOM }
        $etatPublie = $true
        if ($Labo) { Write-Output $urlLabo }
        while (!$processus.WaitForExit(300)) {
            if ($Superviser) {
                $volontaire = Lire-ArretSupervise
                if (!$volontaire -and !($Labo -and (Test-Path -LiteralPath $ordrePanne -PathType Leaf))) { continue }
            } else {
                if (!(Test-Path -LiteralPath $arreterDemande -PathType Leaf)) { continue }
                try { $demande = Get-Content -LiteralPath $arreterDemande -Raw | ConvertFrom-Json } catch { continue }
                if ($demande.nonce -ne $nonce -or $demande.pid -ne $processus.Id) { continue }
            }
            $processus.StandardInput.WriteLine('q')
            # Le lecteur Node peut attendre la fin du tuyau sous le Planificateur.
            $processus.StandardInput.Close()
            $signaleArret = $true
            if (!$processus.WaitForExit(12000)) { throw 'Service encore actif pendant la fermeture.' }
            break
        }
        $lecture.GetAwaiter().GetResult()
        $lectureErreur.GetAwaiter().GetResult()
        $code = $processus.ExitCode
        if (!$Superviser) { if ($code -ne 0) { exit $code }; break }
        if ($volontaire -or (Lire-ArretSupervise)) {
            if ($code -eq 0 -and !(Terminer-CampagneSupervisee)) { exit 43 }
            exit $code
        }
        if (!$Labo -or $code -ne 42 -or !$signaleArret) {
            Publier-Json $decisionSupervision @{autorisee=$false; motif='sortie_native_non_qualifiee'; code=$code;
                nonce=$nonce; campagne=$CampagneSupervision.ToString()}
            exit 43
        }
        $decision = Invoquer-Budget 'consommer' (Lire-SortieNative)
        $decision | Add-Member -NotePropertyName nonce -NotePropertyValue $nonce
        Publier-Json $decisionSupervision $decision
        if (!$decision.autorisee) { exit $code }
        if (Lire-ArretSupervise) { if (Terminer-CampagneSupervisee) { exit 0 }; exit 43 }
        $appServeur.Dispose(); $appServeur = $null
        $processus.Dispose(); $processus = $null
        $sortie.Dispose(); $sortie = $null
        $erreur.Dispose(); $erreur = $null
    } while ($true)
} finally {
    if ($Labo -and $processus -and !$processus.HasExited) {
        if (!$signaleArret) {
            $processus.StandardInput.WriteLine('q')
            $processus.StandardInput.Close()
        }
        if (!$processus.WaitForExit(5000)) { $processus.Kill(); $processus.WaitForExit() }
    }
    if ($etatPublie -and (!$processus -or $processus.HasExited)) {
        if (Test-Path -LiteralPath $lireEtat -PathType Leaf) { Remove-Item -LiteralPath $lireEtat -ErrorAction SilentlyContinue }
    }
    if ($sortie) { $sortie.Dispose() }
    if ($erreur) { $erreur.Dispose() }
    if ($appServeur) { $appServeur.Dispose() }
    $garde.Dispose()
}
