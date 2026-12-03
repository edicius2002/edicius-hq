[CmdletBinding()]
param(
    [ValidatePattern('^airfare_pagination_test_[a-f0-9]{32}$')]
    [string] $Database = ('airfare_pagination_test_' + [guid]::NewGuid().ToString('N')),
    [switch] $Create,
    [string[]] $Tests
)
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path $PSScriptRoot -Parent
$container = 'edicius-test-postgres'

function Invoke-LocalDocker([string[]] $DockerArguments, [string] $InputText = '') {
    $start = [System.Diagnostics.ProcessStartInfo]::new('docker')
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $encoding = [System.Text.UTF8Encoding]::new($false)
    $start.StandardOutputEncoding = $encoding
    $start.StandardErrorEncoding = $encoding
    # Windows PowerShell 5 uses .NET Framework, which lacks ArgumentList.
    # Every Docker/psql option and the generated database name is a single token.
    foreach ($argument in $DockerArguments) {
        if ($argument -notmatch '^[a-zA-Z0-9_=-]+$') { throw 'Unexpected local database argument' }
    }
    $start.Arguments = $DockerArguments -join ' '
    $process = [System.Diagnostics.Process]::Start($start)
    try {
        $output = $process.StandardOutput.ReadToEndAsync()
        $errors = $process.StandardError.ReadToEndAsync()
        $bytes = $encoding.GetBytes($InputText)
        $write = $process.StandardInput.BaseStream.WriteAsync($bytes, 0, $bytes.Length)
        if (-not $write.Wait(60000)) { throw 'Local database stdin timed out' }
        $process.StandardInput.Close()
        if (-not $process.WaitForExit(120000)) { throw 'Local database command timed out' }
        $text = $output.GetAwaiter().GetResult()
        $stderr = $errors.GetAwaiter().GetResult()
        if ($process.ExitCode -ne 0) { throw "Local database command failed: $stderr`n$text" }
        return $text
    } finally {
        if (-not $process.HasExited) { $process.Kill() }
        $process.Dispose()
    }
}

function Invoke-LocalSql([string] $Target, [string] $Sql) {
    Invoke-LocalDocker @('exec', '-i', $container, 'psql', '-U', 'postgres', '-d', $Target,
        '-X', '-At', '-v', 'ON_ERROR_STOP=1') $Sql
}

Write-Host "Test database: $Database (retained; no cleanup/reset performed)"
if ($Create) {
    $exists = Invoke-LocalSql 'postgres' "select 1 from pg_database where datname = '$Database';"
    if ($exists.Trim() -eq '1') { throw 'Refusing to reuse an existing database with -Create' }
    $null = Invoke-LocalSql 'postgres' "create database $Database template template0;"
    $setup = Join-Path $repoRoot 'database/tests-bootstrap.sql'
    $null = Invoke-LocalSql $Database ([IO.File]::ReadAllText($setup))
    foreach ($migration in Get-ChildItem -LiteralPath (Join-Path $repoRoot 'database/migrations') -Filter '*.sql' | Sort-Object Name) {
        Write-Host "Applying $($migration.Name)"
        $null = Invoke-LocalSql $Database ("set search_path = public, extensions;`nbegin;`n" + [IO.File]::ReadAllText($migration.FullName) + "`ncommit;")
    }
}
$exists = Invoke-LocalSql 'postgres' "select 1 from pg_database where datname = '$Database';"
if ($exists.Trim() -ne '1') { throw 'Test database does not exist; use -Create first' }
if (-not $Tests) {
    $Tests = @(Get-ChildItem -LiteralPath (Join-Path $repoRoot 'database/tests') -Filter '*.sql' | Sort-Object Name | ForEach-Object FullName)
}
if (-not $Tests.Count) { throw 'No SQL contract tests found' }
$total = 0
foreach ($test in $Tests) {
    $testPath = if ([IO.Path]::IsPathRooted($test)) { $test } else { Join-Path $repoRoot $test }
    $result = Invoke-LocalSql $Database ("set search_path = public, extensions;`n" + [IO.File]::ReadAllText($testPath))
    $plans = [regex]::Matches($result, '(?m)^1\.\.(\d+)\r?$')
    $assertions = [regex]::Matches($result, '(?m)^(?:not )?ok \d+\b')
    if ($plans.Count -eq 0 -or $result -match '(?m)^not ok\b|^Bail out!|^# (?:Looks like|No tests run)') {
        throw "pgTAP failed: $test`n$result"
    }
    # A file may run multiple transactions, each with its own plan and finish().
    $expected = 0
    foreach ($plan in $plans) { $expected += [int] $plan.Groups[1].Value }
    if ($assertions.Count -ne $expected) { throw "pgTAP count mismatch: $test`n$result" }
    $total += $expected
    Write-Host "PASS $([IO.Path]::GetFileName($testPath)): $expected assertions"
}
Write-Host "SQL suite: $($Tests.Count) files, $total assertions passed"
