param([Parameter(Mandatory)][int]$OwnerPid)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms,System.Drawing
. (Join-Path $PSScriptRoot 'window-evidence.ps1')
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class CherryWindow {
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int x, int y, uint data, UIntPtr extra);
}
'@
$form = [Console]::In.ReadToEnd() | ConvertFrom-Json
$ui = [Windows.Automation.AutomationElement]
$scope = [Windows.Automation.TreeScope]::Descendants
$types = [Windows.Automation.ControlType]
$deadline = [DateTime]::UtcNow.AddSeconds(35)
do {
    $process = Get-Process -Id $OwnerPid
    if ($process.MainWindowHandle -ne [IntPtr]::Zero) { break }
    Start-Sleep -Milliseconds 150
} while ([DateTime]::UtcNow -lt $deadline)
if ($process.MainWindowHandle -eq [IntPtr]::Zero) { throw 'Cherry Studio did not open its main window' }
$window = $ui::FromHandle($process.MainWindowHandle)
[void][CherryWindow]::SetForegroundWindow($process.MainWindowHandle)
function Find-Control($name, $type, [switch]$Last, [switch]$Immediate, [switch]$WithBounds) {
    $deadline = [DateTime]::UtcNow.AddSeconds(18)
    $conditions = @()
    if ($name) { $conditions += [Windows.Automation.PropertyCondition]::new($ui::NameProperty, $name) }
    if ($type) { $conditions += [Windows.Automation.PropertyCondition]::new($ui::ControlTypeProperty, $type) }
    $condition = $conditions[0]
    if ($conditions.Count -eq 2) { $condition = [Windows.Automation.AndCondition]::new($conditions[0],$conditions[1]) }
    do {
        $controls = @($window.FindAll($scope,$condition) | Where-Object {
            -not $_.Current.IsOffscreen -and (-not $WithBounds -or (Test-WindowBounds $_.Current.BoundingRectangle))
        })
        if ($controls.Count) {
            if ($Last) { return $controls[-1] }
            return $controls[0]
        }
        if ($Immediate) { return }
        Start-Sleep -Milliseconds 150
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "Cherry Studio control was unavailable: $name $($type.ProgrammaticName)"
}
function Click-Control($control) {
    $script:lastControl = $control.Current.Name
    if (-not $control.Current.IsEnabled) { throw "Control is disabled: $script:lastControl" }
    try { $point = $control.GetClickablePoint() }
    catch {
        $rect = $control.Current.BoundingRectangle
        if ($rect.IsEmpty) { throw }
        $point = [Drawing.Point]::new([int]($rect.X + $rect.Width / 2), [int]($rect.Y + $rect.Height / 2))
    }
    [void][CherryWindow]::SetCursorPos([int]$point.X, [int]$point.Y)
    [CherryWindow]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
    [CherryWindow]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
    Start-Sleep -Milliseconds 180
}
function Click-Button($name, [switch]$Last) { Click-Control (Find-Control $name $types::Button -Last:$Last) }
function Choose-AubridgeModel {
    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    do {
        $matches = @($window.FindAll($scope,[Windows.Automation.Condition]::TrueCondition) | Where-Object {
            -not $_.Current.IsOffscreen -and ($_.Current.Name -replace '\s','') -match '^(A)?Aubridge$'
        })
        if ($matches.Count) { Click-Control $matches[0]; return }
        Start-Sleep -Milliseconds 150
    } while ([DateTime]::UtcNow -lt $deadline)
    # The picker also supports searching and selecting the first filtered model by keyboard.
    [Windows.Forms.SendKeys]::SendWait('aubridge')
    Start-Sleep -Milliseconds 300
    [Windows.Forms.SendKeys]::SendWait('{DOWN}{ENTER}')
}
function Fill-Edit($control, [string]$value) {
    $control.SetFocus()
    $pattern = $null
    if ($control.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$pattern) -and -not $pattern.Current.IsReadOnly) {
        $pattern.SetValue($value)
    } else {
        [System.Windows.Forms.SendKeys]::SendWait('^a')
        [System.Windows.Forms.SendKeys]::SendWait($value)
    }
}
function Send-ChatMessage {
    $prompt = 'Reply with the single English greeting in uppercase.'
    Save-WindowEvidence $window 'chat-composer'
    # Chromium may expose the rich-text editor as a document. Its text row sits
    # immediately above the send toolbar in both the empty and populated chat.
    foreach ($offset in @(1.3,0.85,1.8)) {
        $send = Find-Control 'Send' $types::Button -WithBounds
        $r = $send.Current.BoundingRectangle
        [void][CherryWindow]::SetCursorPos([int]($r.Left - 2 * $r.Width), [int]($r.Top - $offset * $r.Height))
        [CherryWindow]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
        [CherryWindow]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
        [Windows.Forms.Clipboard]::SetText($prompt)
        [Windows.Forms.SendKeys]::SendWait('^v')
        Start-Sleep -Milliseconds 200
        $send = Find-Control 'Send' $types::Button -WithBounds
        if ($send.Current.IsEnabled) { break }
    }
    Click-Control $send
    $messages = Find-Control 'Messages' $null
    $reply = [Windows.Automation.PropertyCondition]::new($ui::NameProperty, 'HELLO')
    $end = [DateTime]::UtcNow.AddSeconds(18)
    do {
        if ($messages.FindFirst($scope,$reply)) { return }
        Start-Sleep -Milliseconds 150
    } while ([DateTime]::UtcNow -lt $end)
    throw 'The Messages region did not display the expected reply'
}

$step = 'provider setup'
try {
    Click-Button 'Set up another provider'
    Click-Button 'Add Provider'
    Fill-Edit (Find-Control 'Provider Name' $types::Edit) 'Aubridge Local'
    Fill-Edit (Find-Control 'API Key' $types::Edit) $form.key
    Fill-Edit (Find-Control 'OpenAI' $types::Edit) ($form.endpoint + '/v1')
    $confirm = $null
    foreach ($name in @('Add','Save','Confirm','Create')) {
        $confirm = Find-Control $name $types::Button -Immediate -Last
        if ($confirm) { break }
    }
    if (-not $confirm) { throw 'Provider confirmation was unavailable' }
    Click-Control $confirm
    $step = 'model selection'
    Click-Control (Find-Control 'Select Aubridge' $null)
    Click-Button 'Add selected models'
    Click-Button 'Done'
    Click-Button 'Next'
    for ($slot = 0; $slot -lt 3; $slot++) {
        $start = Find-Control 'Get Started' $types::Button
        if ($start.Current.IsEnabled) { break }
        Click-Button 'Select a model'
        Choose-AubridgeModel
    }
    Click-Button 'Get Started'
    Click-Button 'Chat' -Last
    [void](Find-Control 'Selected models' $types::Button)
    $step = 'chat reply'
    Send-ChatMessage
    $rect = $window.Current.BoundingRectangle
    $screen = [Windows.Forms.SystemInformation]::VirtualScreen
    $clip = [Drawing.Rectangle]::Intersect($screen, [Drawing.Rectangle]::new([int]$rect.X,[int]$rect.Y,[int]$rect.Width,[int]$rect.Height))
    if ($clip.Width -gt 0 -and $clip.Height -gt 0) {
        $bitmap = [Drawing.Bitmap]::new($clip.Width,$clip.Height)
        $graphics = [Drawing.Graphics]::FromImage($bitmap)
        try {
            $graphics.CopyFromScreen($clip.Location,[Drawing.Point]::Empty,$clip.Size)
            $bitmap.Save($form.screenshot,[Drawing.Imaging.ImageFormat]::Png)
        } finally { $graphics.Dispose(); $bitmap.Dispose() }
    }
    Write-Output 'HELLO'
} catch {
    # Never serialize any input field or the secret passed on stdin.
    [Console]::Error.WriteLine("$step ($script:lastControl) - " + $_.Exception.Message)
    exit 1
}
