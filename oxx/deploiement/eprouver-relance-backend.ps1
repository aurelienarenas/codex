#Requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Demarrer', 'RedemarrerCandidat', 'Observer', 'ImmobiliserAppServer', 'InterrompreSuperviseur', 'Nettoyer')][string]$Operation,
    [Parameter(Mandatory)][string]$Dossier,
    [Parameter(Mandatory)][guid]$Identifiant,
    [string]$Node,
    [switch]$Superviser,
    [switch]$Candidat,
    [switch]$CampagneAutomatique,
    [int]$Backend,
    [int]$Controleur,
    [int]$Port,
    [int]$AppServer
)

$ErrorActionPreference = 'Stop'
$racine = Get-Item -LiteralPath ([IO.Path]::GetTempPath())
$labo = Get-Item -LiteralPath $Dossier
if ($labo.Name -cnotmatch '^oxx-compatibilite-[a-zA-Z0-9]+$' -or
    $labo.Parent.FullName -ne $racine.FullName.TrimEnd('\') -or
    $labo.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
    throw 'Le Planificateur exige un dossier de laboratoire temporaire.'
}
$nom = 'OXX Labo Backend ' + $Identifiant.ToString('N')
$script = Join-Path $PSScriptRoot 'eprouver-relance-backend.mjs'
$configuration = Join-Path $labo.FullName 'planificateur.json'
$appServeurImmobilise = Join-Path $labo.FullName 'app-server-immobilise.json'
$appServeurLance = Join-Path $labo.FullName 'app-server-lance.json'
$controleurCandidat = Join-Path $labo.FullName 'copie/oxx/deploiement/service-windows.ps1'
$configurationCandidat = Join-Path $labo.FullName 'service-labo.json'
$argumentsCandidat = '-NoProfile -NonInteractive -File "{0}" -Configuration "{1}" -Composant Backend -Labo -Superviser' -f
    $controleurCandidat, $configurationCandidat

function Lire-EmpreinteTache {
    $xml = Export-ScheduledTask -TaskName $nom -TaskPath '\'
    return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::Unicode.GetBytes($xml)))
}

switch ($Operation) {
    Demarrer {
        $identite = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-ScheduledTaskPrincipal -UserId $identite.Name -LogonType Interactive -RunLevel Limited
        $arguments = '"{0}" "{1}"' -f $script, $configuration
        $action = New-ScheduledTaskAction -Execute $Node -Argument $arguments -WorkingDirectory $labo.FullName
        if ($Candidat) {
            $arguments = $argumentsCandidat
            if (!$CampagneAutomatique) { $arguments += ' -CampagneSupervision ' + $Identifiant }
            $action = New-ScheduledTaskAction -Execute (Get-Command pwsh).Source -Argument $arguments -WorkingDirectory $labo.FullName
        }
        $options = @{ Hidden = $true; MultipleInstances = 'IgnoreNew'; ExecutionTimeLimit = (New-TimeSpan -Minutes 3) }
        if (!$Superviser -and !$Candidat) {
            $options.RestartCount = 1
            $options.RestartInterval = New-TimeSpan -Minutes 1
        }
        $reglages = New-ScheduledTaskSettingsSet @options
        Register-ScheduledTask -TaskName $nom -TaskPath '\' -InputObject `
            (New-ScheduledTask -Action $action -Principal $principal -Settings $reglages) | Out-Null
        Start-ScheduledTask -TaskName $nom -TaskPath '\'
        if ($CampagneAutomatique) { @{empreinte=(Lire-EmpreinteTache)} | ConvertTo-Json -Compress }
    }
    RedemarrerCandidat {
        $tache = Get-ScheduledTask -TaskName $nom -TaskPath '\'
        if ($tache.State -ne 'Ready' -or @($tache.Actions).Count -ne 1 -or
            $tache.Actions.WorkingDirectory -ne $labo.FullName -or $tache.Actions.Arguments -cne $argumentsCandidat) {
            throw 'La tâche de copie ne correspond pas au candidat au repos.'
        }
        $avant = Get-ScheduledTaskInfo -TaskName $nom -TaskPath '\'
        Start-ScheduledTask -TaskName $nom -TaskPath '\'
        @{empreinte=(Lire-EmpreinteTache); derniereExecution=$avant.LastRunTime} | ConvertTo-Json -Compress
    }
    Observer {
        $tache = Get-ScheduledTask -TaskName $nom -TaskPath '\'
        $infotache = Get-ScheduledTaskInfo -TaskName $nom -TaskPath '\'
        $descendant = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $Backend" |
            Where-Object { $_.Name -ieq 'codex.exe' -and $_.CommandLine -match '\bapp-server\s+--listen\s+stdio://' })
        $ecouteVerifiee = $false
        $portLibre = $false
        $backendPresent = $false
        $creationBackend = $null
        $controleurPresent = $false
        $appServeurObserve = if ($AppServer -gt 0) { Get-CimInstance Win32_Process -Filter "ProcessId = $AppServer" }
        $appServerAbsent = $AppServer -gt 0 -and $null -eq $appServeurObserve
        if ($Port -ge 49152 -and $Controleur -gt 0) {
            $ecoute = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -eq $Port)
            $processus = Get-CimInstance Win32_Process -Filter "ProcessId = $Backend"
            $portLibre = $ecoute.Count -eq 0
            $backendPresent = $null -ne $processus
            $creationBackend = $processus.CreationDate
            $controleurPresent = $null -ne (Get-CimInstance Win32_Process -Filter "ProcessId = $Controleur")
            $ecouteVerifiee = $processus.Name -ieq 'node.exe' -and $processus.ParentProcessId -eq $Controleur -and
                $ecoute.Count -eq 1 -and $ecoute[0].LocalAddress -eq '127.0.0.1' -and $ecoute[0].OwningProcess -eq $Backend
        }
        [pscustomobject]@{
            etat = [string]$tache.State
            dernierCode = $infotache.LastTaskResult
            derniereExecution = $infotache.LastRunTime
            descendants = @($descendant | ForEach-Object { $_.ProcessId })
            ecouteVerifiee = $ecouteVerifiee
            portLibre = $portLibre
            backendPresent = $backendPresent
            creationBackend = $creationBackend
            controleurPresent = $controleurPresent
            appServerAbsent = $appServerAbsent
            appServerFilsVivant = $null -ne $appServeurObserve -and $appServeurObserve.ParentProcessId -eq $Backend -and
                $appServeurObserve.Name -ieq 'codex.exe'
        } | ConvertTo-Json -Compress
    }
    ImmobiliserAppServer {
        $null = Get-ScheduledTask -TaskName $nom -TaskPath '\'
        $serveur = Get-CimInstance Win32_Process -Filter "ProcessId = $AppServer"
        $moteur = Get-CimInstance Win32_Process -Filter "ProcessId = $Backend"
        $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $Controleur"
        if ($AppServer -le 0 -or $serveur.ParentProcessId -ne $Backend -or
            $serveur.Name -ine 'codex.exe' -or $serveur.CommandLine -notmatch '\bapp-server\s+--listen\s+stdio://' -or
            $moteur.ParentProcessId -ne $Controleur -or $moteur.CommandLine -notmatch '--labo-authentifie\b' -or
            $moteur.CommandLine -notmatch [regex]::Escape($labo.FullName) -or
            $parent.CommandLine -notmatch [regex]::Escape($configuration)) {
            throw 'Filiation de laboratoire non attestée.'
        }
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class OxxSuspensionLabo {
    [DllImport("ntdll.dll")]
    public static extern int NtSuspendProcess(IntPtr process);
}
'@
        $processus = [Diagnostics.Process]::GetProcessById($AppServer)
        try {
            $creation = $processus.StartTime.ToUniversalTime().ToFileTimeUtc().ToString()
            @{ pid = $AppServer; creation = $creation; backend = $Backend } | ConvertTo-Json -Compress |
                Set-Content -LiteralPath $appServeurImmobilise -Encoding utf8NoBOM
            if ([OxxSuspensionLabo]::NtSuspendProcess($processus.Handle) -ne 0) {
                throw 'Suspension du descendant de laboratoire impossible.'
            }
        } finally { $processus.Dispose() }
    }
    InterrompreSuperviseur {
        $tache = Get-ScheduledTask -TaskName $nom -TaskPath '\'
        $ancetre = Get-CimInstance Win32_Process -Filter "ProcessId = $Controleur"
        if ($Controleur -le 0 -or $tache.State -ne 'Running' -or $tache.Actions.WorkingDirectory -ne $labo.FullName -or
            $ancetre.Name -ine 'node.exe' -or $ancetre.CommandLine -notmatch [regex]::Escape($script) -or
            $ancetre.CommandLine -notmatch [regex]::Escape($configuration)) {
            throw 'Identité du superviseur de laboratoire non attestée.'
        }
        $processus = Get-Process -Id $Controleur
        try {
            if ([Math]::Abs(($processus.StartTime - $ancetre.CreationDate).TotalMilliseconds) -gt 1) {
                throw 'Création du superviseur de laboratoire incohérente.'
            }
            Stop-Process -InputObject $processus -ErrorAction Stop
            if (!$processus.WaitForExit(5000)) { throw 'Le superviseur de laboratoire reste actif.' }
        } finally { $processus.Dispose() }
    }
    Nettoyer {
        $constat = if (Test-Path -LiteralPath $appServeurImmobilise) { $appServeurImmobilise }
            elseif (Test-Path -LiteralPath $appServeurLance) { $appServeurLance }
        if ($constat) {
            $preuve = Get-Content -LiteralPath $constat -Raw | ConvertFrom-Json
            $processus = Get-Process -Id ([int]$preuve.pid) -ErrorAction SilentlyContinue
            if ($processus) {
                try {
                    $debutReel = [DateTimeOffset]$processus.StartTime
                    $creationConfirmee = if ($preuve.creation) {
                        $debutReel.UtcDateTime.ToFileTimeUtc().ToString() -ceq $preuve.creation
                    } else {
                        $millisecondes = $debutReel.ToUnixTimeMilliseconds()
                        $millisecondes -ge $preuve.debut -and $millisecondes -le $preuve.fin
                    }
                    if ($processus.ProcessName -ieq 'codex' -and !$processus.HasExited -and
                        $creationConfirmee) {
                        $serveur = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + [int]$preuve.pid)
                        if ($serveur.ParentProcessId -ne $preuve.backend -or
                            $serveur.CommandLine -notmatch '\bapp-server\s+--listen\s+stdio://') {
                            throw 'La filiation du processus à nettoyer ne correspond pas au témoin.'
                        }
                        $processus.Kill()
                        if (!$processus.WaitForExit(5000)) { throw 'Le descendant immobilisé reste vivant.' }
                    }
                } finally { $processus.Dispose() }
            }
        }
        if ($Superviser) {
            $delai = [Diagnostics.Stopwatch]::StartNew()
            while ($delai.Elapsed.TotalSeconds -lt 10 -and
                (Get-ScheduledTask -TaskName $nom -TaskPath '\' -ErrorAction SilentlyContinue).State -eq 'Running') {
                Start-Sleep -Milliseconds 200
            }
        }
        if (Get-ScheduledTask -TaskName $nom -TaskPath '\' -ErrorAction SilentlyContinue) {
            Stop-ScheduledTask -TaskName $nom -TaskPath '\' -ErrorAction SilentlyContinue
            Unregister-ScheduledTask -TaskName $nom -TaskPath '\' -Confirm:$false
        }
        if (Get-ScheduledTask -TaskName $nom -TaskPath '\' -ErrorAction SilentlyContinue) {
            throw 'La tâche de laboratoire est encore enregistrée.'
        }
    }
}
