param(
    [Parameter(Mandatory)][int]$OwnerPid,
    [Parameter(Mandatory)][ValidateSet('Select', 'Cancel')][string]$Action,
    [Parameter(Mandatory)][string]$Title,
    [string]$Filename
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
. (Join-Path $PSScriptRoot 'window-evidence.ps1')
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class CommonDialog {
  private delegate bool WindowCallback(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] private static extern bool EnumWindows(WindowCallback callback, IntPtr data);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder name, int length);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetWindowText(IntPtr window, StringBuilder name, int length);
  [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint flag);
  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr window, uint message, IntPtr param, IntPtr data);
  [DllImport("user32.dll", EntryPoint="SendMessageW", CharSet=CharSet.Unicode)] private static extern IntPtr WriteText(IntPtr window, uint message, IntPtr length, string text);
  [DllImport("user32.dll", EntryPoint="SendMessageW", CharSet=CharSet.Unicode)] private static extern IntPtr ReadText(IntPtr window, uint message, IntPtr length, StringBuilder text);
  public static bool FillEdit(IntPtr edit, string filename) {
    if (edit == IntPtr.Zero) return false;
    WriteText(edit, 0x000C, IntPtr.Zero, filename);
    var value = new StringBuilder(filename.Length + 2);
    ReadText(edit, 0x000D, new IntPtr(value.Capacity), value);
    return value.ToString() == filename;
  }
  public static bool ClickButton(IntPtr button) {
    return button != IntPtr.Zero && PostMessage(button, 0x00f5, IntPtr.Zero, IntPtr.Zero);
  }
  public static bool Command(IntPtr dialog, int command) {
    return PostMessage(dialog, 0x0111, new IntPtr(command), IntPtr.Zero);
  }
  public static bool Activate(IntPtr window) {
    SetForegroundWindow(window);
    return GetForegroundWindow() == window;
  }
  public static IntPtr Find(int owner, string title) {
    IntPtr found = IntPtr.Zero;
    EnumWindows(delegate(IntPtr window, IntPtr unused) {
      if (!IsWindowVisible(window)) return true;
      bool owned = false;
      for (var h = window; h != IntPtr.Zero; h = GetWindow(h, 4)) {
        uint pid; GetWindowThreadProcessId(h, out pid);
        if (pid == owner) { owned = true; break; }
      }
      if (!owned) return true;
      var name = new StringBuilder(64);
      GetClassName(window, name, name.Capacity);
      if (name.ToString() != "#32770") return true;
      var text = new StringBuilder(256);
      GetWindowText(window, text, text.Capacity);
      if (text.ToString() != title) return true;
      found = window;
      return false;
    }, IntPtr.Zero);
    return found;
  }
}
'@
$deadline = [DateTime]::UtcNow.AddSeconds(25)
do {
    $window = [CommonDialog]::Find($OwnerPid,$Title)
    if ($window -ne [IntPtr]::Zero) { break }
    Start-Sleep -Milliseconds 120
} while ([DateTime]::UtcNow -lt $deadline)
if ($window -eq [IntPtr]::Zero) { throw 'The application did not open a native file dialog' }
$dialog = [System.Windows.Automation.AutomationElement]::FromHandle($window)
function Find-DialogControl($automationId, $controlType) {
    $id = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::AutomationIdProperty, $automationId)
    $type = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty, $controlType)
    $condition = [System.Windows.Automation.AndCondition]::new($id, $type)
    return $dialog.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition)
}
$buttonId = 2
if ($Action -eq 'Select') {
    $evidenceName = if ($Title -eq $env:AUBRIDGE_PICKER_SAVE_TITLE) { 'native-save' } else { 'native-open' }
    Start-Sleep -Milliseconds 400
    Save-WindowEvidence $dialog $evidenceName
    $filled = $false
    $observed = @()
    $start = [DateTime]::UtcNow
    do {
        $elements = @($dialog.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition))
        $candidates = @($elements | Where-Object {
            ($_.Current.AutomationId -eq '1001' -and $_.Current.ClassName -eq 'Edit') -or
            $_.Current.AutomationId -in @('1148','FileNameControlHost')
        })
        foreach ($candidate in $candidates) {
            $pattern = $null
            if ($candidate.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$pattern) -and -not $pattern.Current.IsReadOnly) {
                $pattern.SetValue($Filename)
                if ($pattern.Current.Value -ceq $Filename) { $filled = $true; break }
            }
            if ($candidate.Current.ClassName -eq 'Edit' -and
                [CommonDialog]::FillEdit([IntPtr]$candidate.Current.NativeWindowHandle, $Filename)) { $filled = $true; break }
        }
        if ($filled) { break }
        if (([DateTime]::UtcNow - $start).TotalSeconds -gt 1 -and [CommonDialog]::Activate($window)) {
            [Windows.Forms.SendKeys]::SendWait('%n')
            Start-Sleep -Milliseconds 150
            [Windows.Forms.SendKeys]::SendWait('^a')
            [Windows.Forms.Clipboard]::SetText($Filename)
            [Windows.Forms.SendKeys]::SendWait('^v')
            Start-Sleep -Milliseconds 200
            $focused = [Windows.Automation.AutomationElement]::FocusedElement
            $pattern = $null
            if ($focused.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$pattern)) {
                $filled = $pattern.Current.Value -ceq $Filename
            }
        }
        if (-not $filled) { Start-Sleep -Milliseconds 150 }
    } while (-not $filled -and [DateTime]::UtcNow -lt $deadline)
    if (-not $filled) {
        $observed = @($elements | ForEach-Object { $_.Current.ControlType.ProgrammaticName + '/' + $_.Current.AutomationId } | Select-Object -First 45)
        throw ("File name entry failed; controls " + ($observed -join ','))
    }
    Save-WindowEvidence $dialog ($evidenceName + '-filled')
    $buttonId = 1
}
do {
    $button = Find-DialogControl ([string]$buttonId) ([System.Windows.Automation.ControlType]::Button)
    if (-not $button) {
        $caption = if ($buttonId -eq 2) { 'Cancel' } elseif ($Title -eq $env:AUBRIDGE_PICKER_SAVE_TITLE) { 'Save' } else { 'Open' }
        $nameTest = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$caption)
        $button = $dialog.FindFirst([Windows.Automation.TreeScope]::Descendants,$nameTest)
    }
    $invoke = $null
    if ($button -and $button.Current.IsEnabled -and $button.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$invoke)) {
        $invoke.Invoke()
    } elseif (-not ($button -and $button.Current.ClassName -eq 'Button' -and [CommonDialog]::ClickButton([IntPtr]$button.Current.NativeWindowHandle))) {
        [void][CommonDialog]::Command($window,$buttonId)
    }
    Start-Sleep -Milliseconds 200
    if ([CommonDialog]::Find($OwnerPid,$Title) -ne $window) { return }
} while ([DateTime]::UtcNow -lt $deadline)
throw 'The Windows file dialog did not accept the selected action'
