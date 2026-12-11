param(
    [Parameter(Mandatory)][string]$PackageDirectory,
    [Parameter(Mandatory)][string]$EvidenceDirectory,
    [string]$PackageCommit
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$package = Get-Content -Raw (Join-Path $PackageDirectory 'package.json') | ConvertFrom-Json
$installer = Get-Item -LiteralPath (Join-Path $PackageDirectory $package.installer)
$testCommit = (git -C $repo rev-parse HEAD)
$commit = if ($PackageCommit) { $PackageCommit } else { $testCommit }
if ($package.commit -ne $commit -or (Get-FileHash $installer).Hash -ne $package.installer_sha256) {
    throw 'Installer digest or source commit mismatch'
}
$area = Join-Path ([IO.Path]::GetTempPath()) ('aubridge-windows-' + [guid]::NewGuid().ToString('N'))
$transfer = Join-Path $area 'backup transfer'
New-Item -ItemType Directory -Force -Path $transfer,$EvidenceDirectory | Out-Null
$receipt = [ordered]@{ commit=$commit; test_commit=$testCommit; arch=$package.architecture; installer_sha256=$package.installer_sha256;
    installer_signature=$package.signature; os=[Environment]::OSVersion.VersionString }
$reportFile = Join-Path $EvidenceDirectory 'install.json'
function Save-Receipt { $receipt | ConvertTo-Json | Set-Content -LiteralPath $reportFile -Encoding utf8 }
function Invoke-Setup([string]$Executable, [string]$Arguments) {
    $process = Start-Process -FilePath $Executable -ArgumentList $Arguments -PassThru
    # An installer can launch an application that should outlive the installer.
    if (-not $process.WaitForExit(120000)) { throw "Installer timed out: $([IO.Path]::GetFileName($Executable))" }
    return $process.ExitCode
}
function Find-Installation([string]$Name = 'aubridge') {
    $roots = @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKCU:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*')
    @(Get-ItemProperty $roots -ErrorAction SilentlyContinue | Where-Object DisplayName -eq $Name)
}
$appPath = $null
$uninstaller = $null
$share = $null
try {
    if (@(Find-Installation).Count -ne 0) { throw 'An existing Aubridge installation is present' }
    if (@(Find-Installation 'Cherry Studio').Count -ne 0) { throw 'An existing Cherry Studio installation is present' }
    $setup = Start-Process -FilePath $installer.FullName -ArgumentList '/S' -Wait -PassThru
    if ($setup.ExitCode -ne 0) { throw "Installer exited with $($setup.ExitCode)" }
    $entries = @(Find-Installation)
    if ($entries.Count -ne 1) { throw "Expected one per-user uninstall registration, found $($entries.Count)" }
    $entry = $entries[0]
    if ($entry.UninstallString -match '^"([^"]+)"') { $uninstallPath = $Matches[1] }
    else { $uninstallPath = $entry.UninstallString }
    $uninstaller = Get-Item -LiteralPath $uninstallPath
    $appPath = Join-Path $uninstaller.Directory.FullName $package.executable
    $app = Get-Item -LiteralPath $appPath
    $receipt.install = 'HKCU'
    $receipt.installed_executable_sha256 = (Get-FileHash $app).Hash
    Save-Receipt
    if ($receipt.installed_executable_sha256 -ne $package.executable_sha256) { throw 'Installed executable digest mismatch' }

    $client = Join-Path $area 'Cherry-Studio-2.2.7-win-x64-setup.exe'
    $url = 'https://github.com/CherryHQ/cherry-studio/releases/download/v2.2.7/Cherry-Studio-2.2.7-win-x64-setup.exe'
    curl.exe -fsSL --retry 3 --output $client $url
    if ($LASTEXITCODE -ne 0) { throw 'Could not download the pinned Windows chat client' }
    if ((Get-FileHash $client).Hash -ne 'e960301531c978eaf324c157f8389e2c15cf4702bc2cfd1387ecf19b251ca355') {
        throw 'Cherry Studio digest mismatch'
    }
    $receipt.cherry_version = '2.2.7'
    $receipt.cherry_sha256 = (Get-FileHash $client).Hash
    Save-Receipt
    $clientDir = Join-Path $area 'Cherry'
    $clientExit = Invoke-Setup $client "/S /currentuser /D=$clientDir"
    if ($clientExit -ne 0) { throw "Cherry Studio installation exited with $clientExit" }
    $clientExe = Get-Item -LiteralPath (Join-Path $clientDir 'Cherry Studio.exe')
    $receipt.cherry_executable_sha256 = (Get-FileHash $clientExe).Hash
    Save-Receipt

    $fixture = Join-Path $area 'offline-cli.exe'
    $env:AUBRIDGE_TEST_PYTHON = (Get-Command python.exe -ErrorAction Stop).Source
    $env:AUBRIDGE_TEST_TRANSCRIPT = Join-Path $repo 'crates/smoke/web/tests/budget-upstream.py'
    rustc +stable --edition=2021 (Join-Path $PSScriptRoot 'fixture-launcher.rs') -o $fixture
    if ($LASTEXITCODE -ne 0) { throw 'Could not build the offline provider fixture' }

    # First use the runner's existing local administrative share. If it is off,
    # share just the disposable transfer folder with the current Windows identity.
    $unc = '\\localhost\' + $transfer.Substring(0,1) + '$' + $transfer.Substring(2)
    if (-not (Test-Path -LiteralPath $unc)) {
        $name = 'AubridgeTest' + [guid]::NewGuid().ToString('N').Substring(0,12)
        $account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
        $share = New-SmbShare -Name $name -Path $transfer -ReadAccess $account -CachingMode None
        $unc = '\\localhost\' + $name
    }
    $env:AUBRIDGE_DESKTOP_BIN = $app.FullName
    $env:AUBRIDGE_WINDOWS_TEST_DIR = $area
    $env:AUBRIDGE_WINDOWS_TEST_COMMIT = $commit
    $env:AUBRIDGE_WINDOWS_TEST_TREE = $package.tree
    $env:AUBRIDGE_WINDOWS_TRANSFER = $transfer
    $env:AUBRIDGE_WINDOWS_UNC = $unc
    $env:AUBRIDGE_UI_EVIDENCE_DIR = (Resolve-Path $EvidenceDirectory).Path
    $env:AUBRIDGE_CLAUDE_BIN = $fixture
    $env:AUBRIDGE_CHERRY_EXE = $clientExe.FullName
    node (Join-Path $repo 'crates/smoke/web/tests/installed-windows.mjs')
    if ($LASTEXITCODE -ne 0) { throw 'The installed application acceptance failed' }
} finally {
    if ($clientDir) {
        $clientRemove = Get-Item -LiteralPath (Join-Path $clientDir 'Uninstall Cherry Studio.exe') -ErrorAction SilentlyContinue
        if ($clientRemove) { $receipt.cherry_uninstaller_exit = Invoke-Setup $clientRemove.FullName '/S /currentuser' }
    }
    if ($share) { Remove-SmbShare -Name $share.Name -Force }
    if ($uninstaller) {
        $remove = Start-Process $uninstaller.FullName -ArgumentList '/S' -Wait -PassThru
        $deadline = [DateTime]::UtcNow.AddSeconds(20)
        while ((Test-Path -LiteralPath $appPath) -and [DateTime]::UtcNow -lt $deadline) {
            Start-Sleep -Milliseconds 200
        }
        $receipt.uninstalled = ($remove.ExitCode -eq 0 -and -not (Test-Path -LiteralPath $appPath) -and @(Find-Installation).Count -eq 0)
    }
    Save-Receipt
    Remove-Item -LiteralPath $area -Recurse -Force -ErrorAction SilentlyContinue
}
if (-not $receipt.uninstalled) { throw 'The Windows uninstaller did not remove the application and registration' }
