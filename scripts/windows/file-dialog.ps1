param(
    [Parameter(Mandatory)][int]$OwnerPid,
    [Parameter(Mandatory)][ValidateSet('Select', 'Cancel')][string]$Action,
    [string]$Filename
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class CommonDialog {
  private delegate bool WindowCallback(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] private static extern bool EnumWindows(WindowCallback callback, IntPtr data);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder name, int length);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
  public static IntPtr Find(int owner) {
    IntPtr found = IntPtr.Zero;
    EnumWindows(delegate(IntPtr window, IntPtr unused) {
      uint pid;
      GetWindowThreadProcessId(window, out pid);
      if (pid != owner || !IsWindowVisible(window)) return true;
      var name = new StringBuilder(64);
      GetClassName(window, name, name.Capacity);
      if (name.ToString() != "#32770") return true;
      found = window;
      return false;
    }, IntPtr.Zero);
    return found;
  }
}
'@
$deadline = [DateTime]::UtcNow.AddSeconds(25)
do {
    $window = [CommonDialog]::Find($OwnerPid)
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
$buttonId = '2'
if ($Action -eq 'Select') {
    $edit = Find-DialogControl '1001' ([System.Windows.Automation.ControlType]::Edit)
    if (-not $edit) { throw 'The Windows file name field was unavailable' }
    $edit.SetFocus()
    $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($Filename)
    $buttonId = '1'
}
$button = Find-DialogControl $buttonId ([System.Windows.Automation.ControlType]::Button)
if (-not $button) { throw 'The Windows file dialog action was unavailable' }
$button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
