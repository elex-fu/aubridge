function Test-WindowBounds($rect) {
    if ($rect.IsEmpty -or $rect.Width -le 0 -or $rect.Height -le 0) { return $false }
    foreach ($value in @($rect.X, $rect.Y, $rect.Width, $rect.Height)) {
        if ([double]::IsInfinity($value) -or [double]::IsNaN($value)) { return $false }
    }
    return $true
}

# Loaded only while a disposable file picker or the prepared chat is visible.
function Save-WindowEvidence($window,[string]$prefix) {
    if (-not $env:AUBRIDGE_UI_EVIDENCE_DIR) { return }
    Add-Type -AssemblyName System.Drawing,System.Windows.Forms
    $rect = $window.Current.BoundingRectangle
    if (Test-WindowBounds $rect) {
        $clip = [Drawing.Rectangle]::Intersect([Windows.Forms.SystemInformation]::VirtualScreen,
            [Drawing.Rectangle]::new([int]$rect.X,[int]$rect.Y,[int]$rect.Width,[int]$rect.Height))
    }
    if ($clip -and $clip.Width -gt 0 -and $clip.Height -gt 0) {
        $image = [Drawing.Bitmap]::new($clip.Width,$clip.Height)
        $graphics = [Drawing.Graphics]::FromImage($image)
        try {
            $graphics.CopyFromScreen($clip.Location,[Drawing.Point]::Empty,$clip.Size)
            $image.Save((Join-Path $env:AUBRIDGE_UI_EVIDENCE_DIR "$prefix.png"),[Drawing.Imaging.ImageFormat]::Png)
        } finally { $graphics.Dispose(); $image.Dispose() }
    }
    $tree = @($window.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition) |
        Where-Object { -not $_.Current.IsOffscreen } | ForEach-Object {
            $entry = $_.Current
            [ordered]@{ role=$entry.ControlType.ProgrammaticName; id=$entry.AutomationId; class=$entry.ClassName;
                name=($entry.Name -replace 'abk1_[0-9a-zA-Z_-]+','[redacted]'); keyboard=$entry.IsKeyboardFocusable;
                box="$($entry.BoundingRectangle.X),$($entry.BoundingRectangle.Y),$($entry.BoundingRectangle.Width),$($entry.BoundingRectangle.Height)" }
        } | Select-Object -First 230)
    ConvertTo-Json -InputObject $tree -Depth 3 | Set-Content -LiteralPath (Join-Path $env:AUBRIDGE_UI_EVIDENCE_DIR "$prefix.json") -Encoding UTF8
}
