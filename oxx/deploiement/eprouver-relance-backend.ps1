#Requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Demarrer', 'Observer', 'Nettoyer')][string]$Operation,
    [Parameter(Mandatory)][string]$Dossier,
    [Parameter(Mandatory)][guid]$Identifiant,
    [string]$Node,
    [int]$Backend,
    [int]$Controleur,
    [int]$Port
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

switch ($Operation) {
    Demarrer {
        $identite = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-ScheduledTaskPrincipal -UserId $identite.Name -LogonType Interactive -RunLevel Limited
        $arguments = '"{0}" "{1}"' -f $script, $configuration
        $action = New-ScheduledTaskAction -Execute $Node -Argument $arguments -WorkingDirectory $labo.FullName
        $reglages = New-ScheduledTaskSettingsSet -Hidden -MultipleInstances IgnoreNew `
            -RestartCount 1 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Minutes 3)
        Register-ScheduledTask -TaskName $nom -TaskPath '\' -InputObject `
            (New-ScheduledTask -Action $action -Principal $principal -Settings $reglages) | Out-Null
        Start-ScheduledTask -TaskName $nom -TaskPath '\'
    }
    Observer {
        $tache = Get-ScheduledTask -TaskName $nom -TaskPath '\'
        $infotache = Get-ScheduledTaskInfo -TaskName $nom -TaskPath '\'
        $descendant = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $Backend" |
            Where-Object { $_.Name -ieq 'codex.exe' -and $_.CommandLine -match '\bapp-server\s+--listen\s+stdio://' })
        $ecouteVerifiee = $false
        if ($Port -ge 49152 -and $Controleur -gt 0) {
            $ecoute = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
            $processus = Get-CimInstance Win32_Process -Filter "ProcessId = $Backend"
            $ecouteVerifiee = $processus.Name -ieq 'node.exe' -and $processus.ParentProcessId -eq $Controleur -and
                $ecoute.Count -eq 1 -and $ecoute[0].LocalAddress -eq '127.0.0.1' -and $ecoute[0].OwningProcess -eq $Backend
        }
        [pscustomobject]@{
            etat = [string]$tache.State
            dernierCode = $infotache.LastTaskResult
            descendants = @($descendant | ForEach-Object { $_.ProcessId })
            ecouteVerifiee = $ecouteVerifiee
        } | ConvertTo-Json -Compress
    }
    Nettoyer {
        if (Get-ScheduledTask -TaskName $nom -TaskPath '\' -ErrorAction SilentlyContinue) {
            Stop-ScheduledTask -TaskName $nom -TaskPath '\' -ErrorAction SilentlyContinue
            Unregister-ScheduledTask -TaskName $nom -TaskPath '\' -Confirm:$false
        }
        if (Get-ScheduledTask -TaskName $nom -TaskPath '\' -ErrorAction SilentlyContinue) {
            throw 'La tâche de laboratoire est encore enregistrée.'
        }
    }
}
