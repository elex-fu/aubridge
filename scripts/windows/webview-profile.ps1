param(
    [Parameter(Mandatory)][ValidateSet('Set','Clear')][string]$Action,
    [Parameter(Mandatory)][string]$Folder,
    [Parameter(Mandatory)][int]$Port
)
$ErrorActionPreference = 'Stop'
# WebView2 supports app-specific environment options through the current user's registry.
# Each acceptance profile owns only its two values on the disposable Windows runner.
$values = [ordered]@{
    UserDataFolder = $Folder
    AdditionalBrowserArguments = "--remote-debugging-port=$Port --remote-debugging-address=127.0.0.1"
}
$base = 'HKCU:\Software\Policies\Microsoft\Edge\WebView2'
foreach ($pair in $values.GetEnumerator()) {
    $path = Join-Path $base $pair.Key
    $key = Get-Item -LiteralPath $path -ErrorAction SilentlyContinue
    $existing = if ($key) { $key.GetValue('aubridge.exe') }
    if ($Action -eq 'Set') {
        if ($null -ne $existing) { throw "Existing WebView2 app setting: $($pair.Key)" }
        if (-not $key) { New-Item -Path $path -Force | Out-Null }
        New-ItemProperty -LiteralPath $path -Name 'aubridge.exe' -PropertyType String -Value $pair.Value | Out-Null
    } elseif ($existing -eq $pair.Value) {
        Remove-ItemProperty -LiteralPath $path -Name 'aubridge.exe'
    }
}
