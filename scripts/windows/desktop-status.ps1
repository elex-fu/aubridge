param([Parameter(Mandatory)][int]$OwnerPid)
$ErrorActionPreference = 'Stop'
$all = @(Get-CimInstance Win32_Process)
$ids = @($OwnerPid)
do {
    $next = @($all | Where-Object { $_.ParentProcessId -in $ids -and $_.ProcessId -notin $ids })
    $ids += @($next | ForEach-Object { $_.ProcessId })
} while ($next.Count)
$app = Get-Process -Id $OwnerPid -ErrorAction SilentlyContinue
$owned = @($all | Where-Object { $_.ProcessId -in $ids })
$views = @($all | Where-Object { $_.ProcessId -in $ids -and $_.Name -eq 'msedgewebview2.exe' })
$ports = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.OwningProcess -in $ids })
$buttons = @()
if ($app -and $app.MainWindowHandle -ne [IntPtr]::Zero) {
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    $window = [Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
    $condition = New-Object Windows.Automation.PropertyCondition(
        [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Button)
    $buttons = @($window.FindAll([Windows.Automation.TreeScope]::Descendants,$condition) |
        ForEach-Object { $_.Current.Name } | Select-Object -First 20)
}
[ordered]@{
    owner = $OwnerPid
    session = $app.SessionId
    responding = $app.Responding
    has_window = $null -ne $app -and $app.MainWindowHandle -ne [IntPtr]::Zero
    webview_processes = $views.Count
    native_buttons = $buttons
    processes = @($owned.Name | Sort-Object -Unique)
    debug_switches = @($owned | ForEach-Object {
        if ($_.CommandLine -match '--remote-debugging-port=(\d+)') { $Matches[1] }
    })
    loopback_listeners = @($ports | Where-Object LocalAddress -in @('127.0.0.1','::1') | ForEach-Object { $_.LocalPort })
} | ConvertTo-Json -Compress
