#Requires -Version 7.4
[CmdletBinding()]
param([string]$Etat = (Join-Path $env:USERPROFILE '.agent-local/oxx'))

$ErrorActionPreference = 'Stop'
if (!('OxxRegistreObservateur' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using FILETIME = System.Runtime.InteropServices.ComTypes.FILETIME;
public static class OxxRegistreObservateur {
    [StructLayout(LayoutKind.Sequential)] public struct Processus {
        public int Pid; public FILETIME Creation;
        public long Naissance => ((long)(uint)Creation.dwHighDateTime << 32) | (uint)Creation.dwLowDateTime;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct Info {
        public Processus Process;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string Nom;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string Service;
        public uint Type; public uint Statut; public uint Session; public int Redemarrable;
    }
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int RmStartSession(out uint session, int flags, StringBuilder cle);
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int RmRegisterResources(uint session, uint nbFichiers,
        [MarshalAs(UnmanagedType.LPArray, ArraySubType=UnmanagedType.LPWStr)] string[] fichiers,
        uint nbProcessus, IntPtr processus, uint nbServices, IntPtr services);
    [DllImport("rstrtmgr.dll", ExactSpelling = true)]
    private static extern int RmGetList(uint session, out uint requis, ref uint total, [In, Out] Info[] entrees, ref uint raison);
    [DllImport("rstrtmgr.dll", ExactSpelling = true)]
    private static extern int RmEndSession(uint session);
    public static bool? Utilise(string fichier, int id, long naissance) {
        uint session;
        if (RmStartSession(out session, 0, new StringBuilder(33)) != 0) return null;
        try {
            if (RmRegisterResources(session, 1, new[]{ fichier }, 0, IntPtr.Zero, 0, IntPtr.Zero) != 0) return null;
            uint requis, total = 0, raison = 0;
            int code = RmGetList(session, out requis, ref total, null, ref raison);
            if (code == 0) return false;
            if (code != 234 || requis == 0 || requis > 256) return null;
            total = requis;
            var entrees = new Info[total];
            if (RmGetList(session, out requis, ref total, entrees, ref raison) != 0) return null;
            for (int i = 0; i < total; i++) {
                if (entrees[i].Process.Pid == id && entrees[i].Process.Naissance == naissance) return true;
            }
            return false;
        } finally { RmEndSession(session); }
    }
}
'@
}

function Lire-EcouteBackend {
    $ecoutes = @(Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq 8507)
    if ($ecoutes.Count -eq 1 -and $ecoutes[0].LocalAddress -eq '127.0.0.1') { return $ecoutes[0] }
}

$debut = [Diagnostics.Stopwatch]::StartNew()
$processus = $null
$lien = $null
$stable = $false
try {
    if (![IO.Path]::IsPathFullyQualified($Etat) -or $Etat -match '^[\\/]{2}') {
        throw 'Dossier local attendu.'
    }
    $fichier = Get-Item -LiteralPath (Join-Path $Etat 'admission.sqlite')
    if ($fichier.PSIsContainer -or $fichier.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
        throw 'Registre local attendu.'
    }
    $ecoute = Lire-EcouteBackend
    if (!$ecoute) { throw 'Écoute backend indéterminée.' }
    $processus = Get-Process -Id $ecoute.OwningProcess
    if ($processus.ProcessName -ine 'node') { throw 'Propriétaire backend inattendu.' }
    $naissance = $processus.StartTime.ToUniversalTime().ToFileTimeUtc()
    $lien = [OxxRegistreObservateur]::Utilise($fichier.FullName, $processus.Id, $naissance)
    $apres = Lire-EcouteBackend
    $stable = $apres -and $apres.OwningProcess -eq $processus.Id -and !$processus.HasExited
} catch {
    $lien = $null
} finally {
    if ($processus) { $processus.Dispose() }
}

[ordered]@{
    verdict = if (!$stable -or $null -eq $lien) { 'indetermine' }
        elseif ($lien) { 'registre_ouvert_par_backend' }
        else { 'lien_non_observe' }
    proprietaireStable = [bool]$stable
    secondes = $debut.Elapsed.TotalSeconds
} | ConvertTo-Json -Compress
