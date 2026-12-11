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
    $focused = $false
    do {
        $edit = Find-DialogControl '1001' ([System.Windows.Automation.ControlType]::Edit)
        if (-not $edit) {
            $edits = [Windows.Automation.PropertyCondition]::new(
                [Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Edit)
            $edit = $dialog.FindAll([Windows.Automation.TreeScope]::Descendants,$edits) |
                Where-Object { $_.Current.Name -like 'File name*' -and -not $_.Current.IsOffscreen } |
                Select-Object -First 1
        }
        [void][CommonDialog]::Activate($window)
        if ($edit) { $edit.SetFocus() }
        elseif ([CommonDialog]::Activate($window)) { [Windows.Forms.SendKeys]::SendWait('%n') }
        $focused = [CommonDialog]::Activate($window) -and
            [Windows.Automation.AutomationElement]::FocusedElement.Current.ControlType -eq [Windows.Automation.ControlType]::Edit
        if (-not $focused) { Start-Sleep -Milliseconds 180 }
    } while (-not $focused -and [DateTime]::UtcNow -lt $deadline)
    if (-not $focused) { throw 'The file name editor did not receive focus' }
    [Windows.Forms.SendKeys]::SendWait('^a')
    [Windows.Forms.Clipboard]::SetText($Filename)
    [Windows.Forms.SendKeys]::SendWait('^v')
    Start-Sleep -Milliseconds 150
    $edit = [Windows.Automation.AutomationElement]::FocusedElement
    $value = $null
    if ($edit.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$value) -and $value.Current.Value -cne $Filename) {
        throw 'The native file name editor did not receive the complete path'
    }
    [Windows.Forms.SendKeys]::SendWait('{ENTER}')
    Start-Sleep -Milliseconds 250
    if ([CommonDialog]::Find($OwnerPid,$Title) -ne $window) { return }
    $buttonId = 1
}
do {
    $button = Find-DialogControl ([string]$buttonId) ([System.Windows.Automation.ControlType]::Button)
    if ($button -and $button.Current.IsEnabled) {
        $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    } else {
        [void][CommonDialog]::Command($window,$buttonId)
    }
    Start-Sleep -Milliseconds 200
    if ([CommonDialog]::Find($OwnerPid,$Title) -ne $window) { return }
} while ([DateTime]::UtcNow -lt $deadline)
throw 'The Windows file dialog did not accept the selected action'
