#Requires -Version 7.4
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)][string]$Configuration,
    [ValidateRange(1,65535)][int]$PortPasserelle = 18504,
    [switch]$BackendSupervise,
    [switch]$Plan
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
$optionsTache = @{
    Disable = $true; Hidden = $true; MultipleInstances = 'IgnoreNew'; ExecutionTimeLimit = [TimeSpan]::Zero
    AllowStartIfOnBatteries = $true; DontStopIfGoingOnBatteries = $true
}
if (!$BackendSupervise) {
    $optionsTache.RestartCount = 3
    $optionsTache.RestartInterval = New-TimeSpan -Minutes 1
}
$reglages = New-ScheduledTaskSettingsSet @optionsTache
$definitions = if ($BackendSupervise) { @{Composant='Backend'; Port=8507} } else {
    @(
        @{Composant='Backend'; Port=8507}
        @{Composant='Passerelle'; Port=$PortPasserelle}
    )
}

foreach ($definition in $definitions) {
    $composant = $definition.Composant
    $nom = if ($BackendSupervise) { 'Core X OXX - Backend supervise' } else { "Core X OXX - $composant" }
    $description = if ($BackendSupervise) { 'Core X OXX, backend supervise' } else { "Core X OXX, composant $composant" }
    $arguments = '-WindowStyle Hidden -NonInteractive -File "{0}" -Configuration "{1}" -Composant {2}' -f `
        $lanceur, $configurationLocale, $composant
    if ($composant -eq 'Passerelle') { $arguments += ' -Port ' + $definition.Port }
    if ($BackendSupervise) { $arguments += ' -Superviser' }
    $action = New-ScheduledTaskAction -Execute $executable -Argument $arguments -WorkingDirectory $dossierEtat
    $tache = New-ScheduledTask -Action $action -Principal $principal -Trigger $declencheur `
        -Settings $reglages -Description $description
    if ($Plan) {
        [pscustomobject]@{ Nom = $nom; Definition = $tache }
        continue
    }

    $existante = Get-ScheduledTask -TaskName $nom -TaskPath '\' -ErrorAction SilentlyContinue
    if ($existante) {
        $compteTache = $existante.Principal.UserId
        $sidTache = try {
            [Security.Principal.NTAccount]::new($compteTache).Translate([Security.Principal.SecurityIdentifier]).Value
        } catch { $compteTache }
        if ($existante.Description -ne $description -or @($existante.Actions).Count -ne 1 -or
            $existante.Actions.Execute -ne $executable -or $existante.Actions.Arguments -ne $arguments -or
            $existante.Actions.WorkingDirectory -ne $dossierEtat -or $sidTache -ne $utilisateur.User.Value -or
            ($BackendSupervise -and ($existante.Settings.RestartCount -ne 0 -or
                $existante.Settings.MultipleInstances -ne 'IgnoreNew' -or
                $existante.Principal.LogonType -ne 'Interactive' -or $existante.Principal.RunLevel -ne 'Limited'))) {
            throw "Une autre definition occupe le nom de tache $nom."
        }
        Write-Output $existante
        continue
    }

    if ($PSCmdlet.ShouldProcess($nom, 'Enregistrer la tache desactivee')) {
        Register-ScheduledTask -TaskName $nom -TaskPath '\' -InputObject $tache
    }
}
