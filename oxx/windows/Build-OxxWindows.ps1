[CmdletBinding()]
param(
    [string] $Sortie = (Join-Path $PSScriptRoot '.build'),
    [string] $ArchiveSdk
)

$ErrorActionPreference = 'Stop'
$versionSdk = '1.0.3650.58'
$empreinteSdk = '911A472128C82AC8BAA0C486C23342CC9DD6E7DC50D754E676726642CA065C60'
$compilateur = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
if (-not [Environment]::Is64BitOperatingSystem -or -not (Test-Path -LiteralPath $compilateur -PathType Leaf)) {
    throw 'Windows x64 et le compilateur .NET Framework v4 sont requis.'
}

$dossier = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Sortie)
[void][System.IO.Directory]::CreateDirectory($dossier)
if (-not $ArchiveSdk) {
    $ArchiveSdk = Join-Path $dossier "Microsoft.Web.WebView2.$versionSdk.nupkg"
    if (-not (Test-Path -LiteralPath $ArchiveSdk -PathType Leaf)) {
        $url = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$versionSdk/microsoft.web.webview2.$versionSdk.nupkg"
        $transfert = $ArchiveSdk + '.part'
        try {
            Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $transfert -TimeoutSec 60
            if ((Get-FileHash -LiteralPath $transfert -Algorithm SHA256).Hash -ne $empreinteSdk) {
                throw 'Empreinte SHA-256 du SDK WebView2 inattendue.'
            }
            Move-Item -LiteralPath $transfert -Destination $ArchiveSdk
        } finally {
            if (Test-Path -LiteralPath $transfert -PathType Leaf) { Remove-Item -LiteralPath $transfert }
        }
    }
}
if ((Get-FileHash -LiteralPath $ArchiveSdk -Algorithm SHA256).Hash -ne $empreinteSdk) {
    throw 'Empreinte SHA-256 du SDK WebView2 inattendue.'
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [System.IO.Compression.ZipFile]::OpenRead((Resolve-Path -LiteralPath $ArchiveSdk).ProviderPath)
try {
    foreach ($chemin in @(
        'lib/net462/Microsoft.Web.WebView2.Core.dll',
        'lib/net462/Microsoft.Web.WebView2.WinForms.dll',
        'runtimes/win-x64/native/WebView2Loader.dll'
    )) {
        $entree = $archive.GetEntry($chemin)
        if ($null -eq $entree) { throw "SDK incomplet ($chemin)." }
        $cible = Join-Path $dossier $entree.Name
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entree, $cible, $true)
    }
} finally {
    $archive.Dispose()
}

$exe = Join-Path $dossier 'OXX.exe'
$options = @(
    '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001',
    '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll',
    ('/reference:' + (Join-Path $dossier 'Microsoft.Web.WebView2.Core.dll')),
    ('/reference:' + (Join-Path $dossier 'Microsoft.Web.WebView2.WinForms.dll')),
    ('/out:' + $exe), (Join-Path $PSScriptRoot 'OxxWindows.cs')
)
& $compilateur @options
if ($LASTEXITCODE -ne 0) { throw "Compilation OXX en échec ($LASTEXITCODE)." }
Write-Output $exe
