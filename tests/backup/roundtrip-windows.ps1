<#
.SYNOPSIS
Runs scripts/backup/commons-backup.ps1 for real, on Windows, against a
throwaway local database.

.DESCRIPTION
roundtrip.sh proves the Bash twin. This proves the script Meredith runs:
dump, pack, encrypt, unlock, restore with the drill's commands, compare row
counts, then the failures (wrong password, unusable key, refusals) and the
"keep the newest N" rule, checking after each that nothing unencrypted is
left behind and that no message shows the password.

Needs PostgreSQL's server programs under Program Files\PostgreSQL (it starts
its own private cluster on 127.0.0.1 and never touches one already there).
Uses the real age if it is installed. If not, it builds a small stand-in that
scrambles the file and takes the same arguments, says so in the output, and
everything except age itself is still tested.

    powershell.exe -NoProfile -ExecutionPolicy Bypass -File tests\backup\roundtrip-windows.ps1
#>
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).ProviderPath
$script = Join-Path $repo 'scripts\backup\commons-backup.ps1'
$fixtures = Join-Path $repo 'tests\fixtures\backup'
$pgBin = Get-ChildItem (Join-Path $env:ProgramFiles 'PostgreSQL') -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^\d+$' -and (Test-Path (Join-Path $_.FullName 'bin\initdb.exe')) } |
    Sort-Object { [int]$_.Name } -Descending | Select-Object -First 1 | ForEach-Object { Join-Path $_.FullName 'bin' }
if (-not $pgBin) { Write-Output 'SKIP: needs PostgreSQL server programs under Program Files\PostgreSQL'; exit 0 }

$root = Join-Path ([IO.Path]::GetTempPath()) ('commons-backup-test-' + [guid]::NewGuid().ToString('N'))
foreach ($d in @('', 'bin', 'keys', 'dest', 'temp', 'restore')) { New-Item -ItemType Directory -Path (Join-Path $root $d) | Out-Null }
$cluster = Join-Path $root 'cluster'
$port = Get-Random -Minimum 20000 -Maximum 40000
$realPath = $env:Path; $realTemp = $env:TEMP; $realTmp = $env:TMP
$script:passed = 0

function Pass([string]$what) { $script:passed++; Write-Output "ok $($script:passed) - $what" }
function Fail([string]$what) { throw "not ok - $what" }
# Runs a program and returns its exit code and everything it printed.
function Run([string]$file, [string[]]$arguments) {
    $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { $out = & $file @arguments 2>&1 | ForEach-Object { "$_" } } finally { $ErrorActionPreference = $old }
    return @{ Code = $LASTEXITCODE; Text = ($out -join "`n") }
}
function Must([string]$label, [string]$file, [string[]]$arguments) {
    $r = Run $file $arguments
    if ($r.Code -ne 0) { Fail "$label : $($r.Text)" }
    return $r.Text
}
function Psql([string]$user, [string]$password, [string]$db, [string[]]$more) {
    $env:PGPASSWORD = $password
    try { return (Must "psql on $db" (Join-Path $pgBin 'psql.exe') (@('-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', "$port", '-U', $user, '-d', $db) + $more)) }
    finally { $env:PGPASSWORD = $null }
}
function Backup([string]$url, [string]$key, [int]$keep) {
    $env:COMMONS_BACKUP_DB_URL = $url
    try { return (Run 'powershell.exe' @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $script, '-Destination', (Join-Path $root 'dest'), '-PublicKeyFile', $key, '-Keep', "$keep")) }
    finally { $env:COMMONS_BACKUP_DB_URL = $null }
}
function Assert-Clean([string]$when) {
    if (@(Get-ChildItem (Join-Path $root 'temp') -Filter 'commons-backup-work-*').Count) { Fail "$when : the temporary folder is still there" }
    foreach ($f in Get-ChildItem (Join-Path $root 'dest') -File) {
        if ($f.Name -notmatch '^(commons-backup-\d{8}-\d{6}Z\.tar\.age|backup-log\.txt|unrelated-notes\.txt)$') { Fail "$when : unexpected file $($f.Name)" }
        if ([Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($f.FullName)).Contains('PLAINTEXT-CANARY-4f9c')) { Fail "$when : unencrypted data in $($f.Name)" }
    }
}

$ok = $false
try {
    # --- a private cluster ----------------------------------------------------
    [IO.File]::WriteAllText((Join-Path $root 'adminpw'), 'fake-admin-pw-test')
    Must 'initdb' (Join-Path $pgBin 'initdb.exe') @('-D', $cluster, '-U', 'supabase_admin', '-A', 'scram-sha-256', '-E', 'UTF8', '--locale=C', "--pwfile=$(Join-Path $root 'adminpw')") | Out-Null
    Add-Content -LiteralPath (Join-Path $cluster 'postgresql.conf') -Value "listen_addresses = '127.0.0.1'`nport = $port"
    # pg_ctl's server keeps an inherited output pipe open, so give it none.
    $start = Start-Process (Join-Path $pgBin 'pg_ctl.exe') -ArgumentList @('-D', "`"$cluster`"", '-l', "`"$(Join-Path $root 'server.log')`"", '-w', 'start') -WindowStyle Hidden -PassThru
    if (-not $start.WaitForExit(60000)) { Fail 'the local cluster did not start' }
    $admin = @('supabase_admin', 'fake-admin-pw-test')
    Psql $admin[0] $admin[1] 'postgres' @('-f', (Join-Path $fixtures 'fake-cluster-roles.sql')) | Out-Null
    foreach ($db in @('live', 'scratch')) {
        Psql $admin[0] $admin[1] 'postgres' @('-c', "CREATE DATABASE $db") | Out-Null
        Psql $admin[0] $admin[1] $db @('-f', (Join-Path $fixtures 'fake-fresh-project.sql')) | Out-Null
    }
    Psql $admin[0] $admin[1] 'live' @('-f', (Join-Path $fixtures 'fake-live-data.sql')) | Out-Null
    $url = "postgresql://postgres:fake-only-pw-7Qx2@127.0.0.1:$port/live?sslmode=disable"

    # --- keys -------------------------------------------------------------------
    $public = Join-Path $root 'keys\public.txt'
    $private = Join-Path $root 'keys\private.txt'
    $age = Get-Command age.exe -ErrorAction SilentlyContinue
    if ($age) {
        Must 'age-keygen' 'age-keygen.exe' @('-o', $private) | Out-Null
        Must 'age-keygen -y' 'age-keygen.exe' @('-y', $private) | Set-Content -Encoding ASCII $public
        Write-Output "using the real age: $($age.Source)"
    } else {
        Add-Type -OutputType ConsoleApplication -OutputAssembly (Join-Path $root 'bin\age.exe') -TypeDefinition @'
using System; using System.IO; using System.Linq;
class StandIn { static int Main(string[] a) {
    string to = a.First(x => x.StartsWith("--output=")).Substring(9);
    string key = a.Where(x => x.StartsWith("--recipients-file=")).Select(x => File.ReadAllText(x.Substring(18))).FirstOrDefault();
    if (key != null && key.Contains("notarealkey")) { Console.Error.WriteLine("age: error: malformed recipient"); return 1; }
    File.WriteAllBytes(to, File.ReadAllBytes(a.Last()).Select(b => (byte)(b ^ 0x5A)).ToArray()); return 0; } }
'@
        $env:Path = (Join-Path $root 'bin') + ';' + $env:Path
        [IO.File]::WriteAllText($public, "age1standinkeyxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`r`n")
        [IO.File]::WriteAllText($private, 'AGE-SECRET-KEY-STAND-IN')
        Write-Output 'NOTE: age is not installed, so a stand-in takes its place. Run again after installing age.'
    }
    $env:TEMP = Join-Path $root 'temp'; $env:TMP = $env:TEMP

    # --- 1. a normal run ----------------------------------------------------------
    $r = Backup $url $public 5
    if ($r.Code -ne 0) { Fail "a normal run failed: $($r.Text)" }
    if ($r.Text -notmatch 'Backup written: ') { Fail "no success line: $($r.Text)" }
    $copies = @(Get-ChildItem (Join-Path $root 'dest') -Filter 'commons-backup-*.tar.age')
    if ($copies.Count -ne 1) { Fail "expected one copy, found $($copies.Count)" }
    Assert-Clean 'after success'
    if ((Get-Content (Join-Path $root 'dest\backup-log.txt') -Raw) -notmatch ' OK commons-backup-') { Fail 'no OK line in the log' }
    Pass "one encrypted copy, a log line, and nothing unencrypted left (server $((Psql 'postgres' 'fake-only-pw-7Qx2' 'live' @('-c', 'SHOW server_version')).Trim()))"

    # --- 2. unlock and restore with the drill's commands -----------------------------
    $restore = Join-Path $root 'restore'
    $tarFile = Join-Path $restore 'copy.tar'
    if ($age) { Must 'age --decrypt' $age.Source @('--decrypt', "--identity=$private", "--output=$tarFile", $copies[0].FullName) | Out-Null }
    else { Must 'stand-in unlock' (Join-Path $root 'bin\age.exe') @("--output=$tarFile", $copies[0].FullName) | Out-Null }
    Must 'tar' (Join-Path $env:SystemRoot 'System32\tar.exe') @('-xf', $tarFile, '-C', $restore) | Out-Null
    foreach ($f in @('commons-database.dump', 'commons-roles.sql', 'commons-counts.tsv', 'commons-manifest.txt')) {
        if (-not (Test-Path (Join-Path $restore $f)) -or (Get-Item (Join-Path $restore $f)).Length -eq 0) { Fail "the copy is missing $f" }
    }
    if ((Get-Content (Join-Path $restore 'commons-roles.sql') -Raw) -match 'SCRAM-SHA-256\$|md5[0-9a-f]{32}') { Fail 'the roles file holds password hashes' }
    $dump = Join-Path $restore 'commons-database.dump'
    $pgRestore = Join-Path $pgBin 'pg_restore.exe'
    foreach ($what in @('TABLES', 'SEQUENCES', 'FUNCTIONS')) {
        Psql 'postgres' 'fake-only-pw-7Qx2' 'scratch' @('-c', "ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON $what FROM anon, authenticated, service_role") | Out-Null
    }
    $target = "--dbname=host=127.0.0.1 port=$port user=postgres dbname=scratch"
    $env:PGPASSWORD = 'fake-only-pw-7Qx2'
    Must 'restore auth.users' $pgRestore @('--no-owner', '--data-only', '--schema=auth', '--table=users', '--single-transaction', '--exit-on-error', $target, $dump) | Out-Null
    Must 'restore auth.identities' $pgRestore @('--no-owner', '--data-only', '--schema=auth', '--table=identities', '--single-transaction', '--exit-on-error', $target, $dump) | Out-Null
    Must 'restore public' $pgRestore @('--no-owner', '--schema=public', '--single-transaction', '--exit-on-error', $target, $dump) | Out-Null
    $env:PGPASSWORD = $null
    $countSql = [regex]::Match([IO.File]::ReadAllText($script), '\$countSql = "([^"]+)"').Groups[1].Value
    $now = Psql 'postgres' 'fake-only-pw-7Qx2' 'scratch' @('-F', "`t", '-c', $countSql)
    $then = ([IO.File]::ReadAllText((Join-Path $restore 'commons-counts.tsv'))).Trim() -replace "`r", ''
    if (-not $then -or $now.Trim() -ne $then) { Fail "row counts differ.`nthen:`n$then`nnow:`n$now" }
    if ((Psql 'postgres' 'fake-only-pw-7Qx2' 'scratch' @('-c', "SELECT has_table_privilege('anon', 'public.ip_hashes', 'SELECT')")).Trim() -ne 'f') { Fail 'the private table came back readable' }
    Pass "it restores: every row count matches ($(@($then -split "`n").Count) tables), and the private table stays private"

    # --- 3. failures ------------------------------------------------------------------
    $bad = Join-Path $root 'keys\bad.txt'
    [IO.File]::WriteAllText($bad, "age1notarealkeyxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`r`n")
    $r = Backup $url $bad 5
    if ($r.Code -ne 1 -or $r.Text -notmatch 'age could not encrypt') { Fail "unusable key: $($r.Code) $($r.Text)" }
    Assert-Clean 'after an unusable key'
    $r = Backup ($url -replace 'fake-only-pw-7Qx2', 'Wrong-Secret-9z') $public 5
    if ($r.Code -ne 1 -or $r.Text -notmatch 'password authentication failed') { Fail "wrong password: $($r.Code) $($r.Text)" }
    $said = $r.Text + (Get-Content (Join-Path $root 'dest\backup-log.txt') -Raw)
    if ($said -match 'Wrong-Secret-9z') { Fail 'the password was printed' }
    Assert-Clean 'after a wrong password'
    if (@(Get-Content (Join-Path $root 'dest\backup-log.txt') | Where-Object { $_ -match ' FAILED ' }).Count -ne 2) { Fail 'both failures should be in the log' }
    Pass 'a bad key and a wrong password both fail cleanly, are logged, and never show the password'

    # --- 4. refusals --------------------------------------------------------------------
    $utf16 = Join-Path $root 'keys\utf16.txt'
    [IO.File]::WriteAllText($utf16, "age1abc`r`n", [Text.Encoding]::Unicode)
    foreach ($case in @(@('', $public, 'COMMONS_BACKUP_DB_URL is not set'), @($url, $private, 'PRIVATE key'), @($url, $utf16, 'UTF-16'),
            @($url, (Join-Path $root 'keys\nope.txt'), 'public key file does not exist'), @('host=x password=fake-only-pw-7Qx2', $public, 'is not a postgresql://'))) {
        $r = Backup $case[0] $case[1] 5
        if ($r.Code -ne 1 -or $r.Text -notmatch [regex]::Escape($case[2])) { Fail "expected '$($case[2])', got $($r.Code) $($r.Text)" }
        if ($r.Text -match 'fake-only-pw-7Qx2') { Fail "'$($case[2])' printed the password" }
    }
    Pass 'refuses a missing or malformed connection string, a private key, a UTF-16 key file and a missing key file'

    # --- 5. keep the newest ---------------------------------------------------------------
    foreach ($old in @('20240101-000000Z', '20250101-000000Z', '20250601-000000Z')) { [IO.File]::WriteAllText((Join-Path $root "dest\commons-backup-$old.tar.age"), 'fake') }
    [IO.File]::WriteAllText((Join-Path $root 'dest\unrelated-notes.txt'), 'keep me')
    $r = Backup $url $public 2
    if ($r.Code -ne 0) { Fail "the retention run failed: $($r.Text)" }
    $left = @(Get-ChildItem (Join-Path $root 'dest') -Filter 'commons-backup-*.tar.age' | Sort-Object Name | ForEach-Object { $_.Name })
    if ($left.Count -ne 2 -or $left[0] -match '^commons-backup-202[45]0') { Fail "kept the wrong copies: $($left -join ', ')" }
    if (-not (Test-Path (Join-Path $root 'dest\unrelated-notes.txt'))) { Fail 'removed a file it did not make' }
    Assert-Clean 'after retention'
    Pass 'keeps the newest copies and leaves other files alone'

    Write-Output "all $($script:passed) checks passed on Windows PowerShell $($PSVersionTable.PSVersion)"
    $ok = $true
} catch {
    Write-Output $_.Exception.Message
} finally {
    $env:Path = $realPath; $env:TEMP = $realTemp; $env:TMP = $realTmp; $env:PGPASSWORD = $null
    if (Test-Path (Join-Path $cluster 'postmaster.pid')) {
        $stop = Start-Process (Join-Path $pgBin 'pg_ctl.exe') -ArgumentList @('-D', "`"$cluster`"", '-m', 'immediate', '-w', 'stop') -WindowStyle Hidden -PassThru
        $stop.WaitForExit(60000) | Out-Null
    }
    if ((Split-Path -Leaf $root) -match '^commons-backup-test-[0-9a-f]{32}$') { [IO.Directory]::Delete($root, $true) }
}
if (-not $ok) { exit 1 }
