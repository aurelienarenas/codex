#Requires -Version 7.4
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)][string]$Configuration,
    [ValidateRange(1,65535)][int]$PortPasserelle = 18504
)

$ErrorActionPreference = 'Stop'
if (!(Test-Path -LiteralPath $Configuration -PathType Leaf) -or $PortPasserelle -eq 8507) {
    throw 'Indiquer un fichier de configuration local et un port distinct du backend OXX.'
}
$configurationLocale = (Get-Item -LiteralPath $Configuration).FullName
$dossierEtat = Split-Path -Parent $configurationLocale
$lanceur = Join-Path $PSScriptRoot 'service-windows.ps1'
$aliasPowerShell = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\pwsh.exe'
$executable = if (Test-Path -LiteralPath $aliasPowerShell -PathType Leaf) {
    $aliasPowerShell
} else {
    (Get-Command pwsh.exe -ErrorAction Stop).Source
}

$utilisateur = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-ScheduledTaskPrincipal -UserId $utilisateur.Name -LogonType Interactive -RunLevel Limited
$declencheur = New-ScheduledTaskTrigger -AtLogOn -User $utilisateur.Name
$reglages = New-ScheduledTaskSettingsSet -Disable -Hidden -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$definitions = @(
    @{Composant='Backend'; Port=8507}
    @{Composant='Passerelle'; Port=$PortPasserelle}
)

foreach ($definition in $definitions) {
    $composant = $definition.Composant
    $nom = "Core X OXX - $composant"
    $description = "Core X OXX, composant $composant"
    $arguments = '-WindowStyle Hidden -NonInteractive -File "{0}" -Configuration "{1}" -Composant {2}' -f `
        $lanceur, $configurationLocale, $composant
    if ($composant -eq 'Passerelle') { $arguments += ' -Port ' + $definition.Port }
    $existante = Get-ScheduledTask -TaskName $nom -TaskPath '\' -ErrorAction SilentlyContinue
    if ($existante) {
        $compteTache = $existante.Principal.UserId
        $sidTache = try {
            [Security.Principal.NTAccount]::new($compteTache).Translate([Security.Principal.SecurityIdentifier]).Value
        } catch { $compteTache }
        if ($existante.Description -ne $description -or @($existante.Actions).Count -ne 1 -or
            $existante.Actions.Execute -ne $executable -or $existante.Actions.Arguments -ne $arguments -or
            $existante.Actions.WorkingDirectory -ne $dossierEtat -or $sidTache -ne $utilisateur.User.Value) {
            throw "Une autre definition occupe le nom de tache $nom."
        }
        Write-Output $existante
        continue
    }

    $action = New-ScheduledTaskAction -Execute $executable -Argument $arguments -WorkingDirectory $dossierEtat
    $tache = New-ScheduledTask -Action $action -Principal $principal -Trigger $declencheur `
        -Settings $reglages -Description $description
    if ($PSCmdlet.ShouldProcess($nom, 'Enregistrer la tache desactivee')) {
        Register-ScheduledTask -TaskName $nom -TaskPath '\' -InputObject $tache
    }
}
