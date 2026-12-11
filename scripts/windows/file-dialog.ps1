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
  [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] private static extern void mouse_event(uint flags, int x, int y, uint data, UIntPtr extra);
  [StructLayout(LayoutKind.Sequential)] private struct Point { public int X, Y; }
  [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr window, uint flag);
  [DllImport("user32.dll", EntryPoint="SendMessageW", CharSet=CharSet.Unicode)] private static extern IntPtr ReadText(IntPtr window, uint message, IntPtr length, StringBuilder text);
  public static bool HasText(IntPtr edit, string filename) {
    if (edit == IntPtr.Zero) return false;
    var value = new StringBuilder(filename.Length + 2);
    ReadText(edit, 0x000D, new IntPtr(value.Capacity), value);
    return value.ToString() == filename;
  }
  public static bool Click(IntPtr window, int x, int y) {
    SetForegroundWindow(window);
    if (GetAncestor(WindowFromPoint(new Point { X=x, Y=y }), 2) != window) return false;
    SetCursorPos(x, y);
    mouse_event(2, 0, 0, 0, UIntPtr.Zero);
    mouse_event(4, 0, 0, 0, UIntPtr.Zero);
    return true;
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
function Click-DialogControl($control, [IntPtr]$dialogWindow = $window) {
    $box = $control.Current.BoundingRectangle
    if (-not [CommonDialog]::Click($dialogWindow,[int]($box.X + $box.Width / 2),[int]($box.Y + $box.Height / 2))) {
        throw 'The file dialog is blocked by another window'
    }
}
function Confirm-MissingDesktopNotice {
    $ui = [Windows.Automation.AutomationElement]
    $scope = [Windows.Automation.TreeScope]::Descendants
    $notice = $dialog.FindFirst($scope,[Windows.Automation.PropertyCondition]::new($ui::NameProperty,'Location is not available'))
    if (-not $notice -or $notice.Current.ClassName -ne '#32770') { return }
    $body = $notice.FindFirst($scope,[Windows.Automation.PropertyCondition]::new($ui::AutomationIdProperty,'ContentText'))
    $desktop = Join-Path $env:AUBRIDGE_WINDOWS_TEST_DIR 'target\Desktop'
    if (-not $body -or -not $body.Current.Name.StartsWith("$desktop is unavailable.")) { throw 'Windows reported an unexpected unavailable location' }
    $ok = $notice.FindFirst($scope,[Windows.Automation.PropertyCondition]::new($ui::NameProperty,'OK'))
    if ($ok -and $ok.Current.IsEnabled -and (Test-WindowBounds $ok.Current.BoundingRectangle)) {
        Save-WindowEvidence $notice 'missing-desktop-notice'
        Click-DialogControl $ok ([IntPtr]$notice.Current.NativeWindowHandle)
        Start-Sleep -Milliseconds 180
    }
}
function Wait-DialogControl([string[]]$automationIds, [string]$className) {
    $ui = [Windows.Automation.AutomationElement]
    $class = [Windows.Automation.PropertyCondition]::new($ui::ClassNameProperty,$className)
    do {
        Confirm-MissingDesktopNotice
        foreach ($automationId in $automationIds) {
            $id = [Windows.Automation.PropertyCondition]::new($ui::AutomationIdProperty,$automationId)
            $condition = [Windows.Automation.AndCondition]::new($id,$class)
            $control = $dialog.FindFirst([Windows.Automation.TreeScope]::Descendants,$condition)
            if ($control -and $control.Current.IsEnabled -and (Test-WindowBounds $control.Current.BoundingRectangle)) {
                return $control
            }
        }
        Start-Sleep -Milliseconds 120
    } while ([DateTime]::UtcNow -lt $deadline)
    Save-WindowEvidence $dialog 'picker-unavailable'
    throw "The file dialog did not expose an enabled $className ($automationIds)"
}
$buttonId = '2'
if ($Action -eq 'Select') {
    $evidenceName = if ($Title -eq $env:AUBRIDGE_PICKER_SAVE_TITLE) { 'native-save' } else { 'native-open' }
    $edit = Wait-DialogControl @('1001','1148') 'Edit'
    Save-WindowEvidence $dialog $evidenceName
    Click-DialogControl $edit
    Start-Sleep -Milliseconds 120
    # Shell tracks user edits to the filename, separately from the text displayed by the Win32 control.
    [Windows.Forms.Clipboard]::SetText($Filename)
    [Windows.Forms.SendKeys]::SendWait('^a')
    [Windows.Forms.SendKeys]::SendWait('^v')
    do {
        if ([CommonDialog]::HasText([IntPtr]$edit.Current.NativeWindowHandle,$Filename)) { break }
        Start-Sleep -Milliseconds 120
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not [CommonDialog]::HasText([IntPtr]$edit.Current.NativeWindowHandle,$Filename)) { throw 'The filename editor did not receive the path' }
    Save-WindowEvidence $dialog ($evidenceName + '-filled')
    $buttonId = '1'
}
Click-DialogControl (Wait-DialogControl $buttonId 'Button')
do {
    if ([CommonDialog]::Find($OwnerPid,$Title) -ne $window) { return }
    Start-Sleep -Milliseconds 120
} while ([DateTime]::UtcNow -lt $deadline)
throw 'The Windows file dialog did not accept the selected action'
