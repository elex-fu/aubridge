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
  [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, WindowCallback callback, IntPtr data);
  [DllImport("user32.dll")] private static extern int GetDlgCtrlID(IntPtr child);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr param, string text);
  [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr window, uint message, IntPtr param, IntPtr data);
  public static bool SetFilename(IntPtr dialog, string text) {
    IntPtr edit = IntPtr.Zero;
    EnumChildWindows(dialog, delegate(IntPtr child, IntPtr unused) {
      var name = new StringBuilder(64);
      GetClassName(child, name, name.Capacity);
      if (name.ToString() != "Edit" || GetDlgCtrlID(child) != 1001) return true;
      edit = child; return false;
    }, IntPtr.Zero);
    return edit != IntPtr.Zero && SendMessage(edit, 0x000C, IntPtr.Zero, text) != IntPtr.Zero;
  }
  public static bool Command(IntPtr dialog, int command) {
    return PostMessage(dialog, 0x0111, new IntPtr(command), IntPtr.Zero);
  }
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
$buttonId = 2
if ($Action -eq 'Select') {
    $filled = $false
    do {
        $edit = Find-DialogControl '1001' ([System.Windows.Automation.ControlType]::Edit)
        if ($edit) {
            $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($Filename)
            $filled = $true
        } else { $filled = [CommonDialog]::SetFilename($window,$Filename) }
        if (-not $filled) { Start-Sleep -Milliseconds 150 }
    } while (-not $filled -and [DateTime]::UtcNow -lt $deadline)
    if (-not $filled) { throw 'The Windows file name field was unavailable' }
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
    if ([CommonDialog]::Find($OwnerPid) -ne $window) { return }
} while ([DateTime]::UtcNow -lt $deadline)
throw 'The Windows file dialog did not accept the selected action'
