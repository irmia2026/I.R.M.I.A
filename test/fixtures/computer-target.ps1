param([string]$TargetTitle = 'IRMIA computer focus fixture', [string]$StatePath = '', [switch]$CaptureCalibration)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type 'using System; using System.Runtime.InteropServices; public class FixtureShow { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int mode); }'
$form = New-Object System.Windows.Forms.Form
$form.Text = $TargetTitle
$form.Size = New-Object System.Drawing.Size(640, 360)
$form.StartPosition = 'CenterScreen'
$form.KeyPreview = $true
$editor = New-Object System.Windows.Forms.TextBox
$editor.Name = 'irmia-fixture-editor'
$editor.AccessibleName = 'Fixture editor'
$editor.Text = 'original'
$editor.Location = New-Object System.Drawing.Point(24, 28)
$editor.Size = New-Object System.Drawing.Size(560, 30)
$canvas = New-Object System.Windows.Forms.Button
$canvas.Name = 'irmia-fixture-canvas'
$canvas.AccessibleName = 'Canvas target'
$canvas.Text = 'Canvas target'
if ($CaptureCalibration) {
  $canvas.UseVisualStyleBackColor=$false
  $canvas.BackColor=[System.Drawing.Color]::FromArgb(45,90,180)
}
$canvas.Location = New-Object System.Drawing.Point(24, 100)
$canvas.Size = New-Object System.Drawing.Size(250, 90)
$label = New-Object System.Windows.Forms.Label
$label.Name = 'irmia-fixture-status'
$label.Text = 'shortcut=0; clicks=0'
$label.Location = New-Object System.Drawing.Point(24, 230)
$label.Size = New-Object System.Drawing.Size(560, 40)
$script:shortcutCount = 0
$script:clickCount = 0
function Save-FixtureState {
  if ($StatePath) {
    [System.IO.File]::WriteAllText($StatePath, (@{shortcut=$script:shortcutCount; clicks=$script:clickCount; value=$editor.Text} | ConvertTo-Json -Compress))
  }
}
$editor.add_TextChanged({ Save-FixtureState })
$canvas.add_Click({ $script:clickCount++; $label.Text = "shortcut=$script:shortcutCount; clicks=$script:clickCount"; Save-FixtureState })
$form.add_KeyDown({
  if (-not $editor.Focused -and $_.KeyCode -eq [System.Windows.Forms.Keys]::V) {
    $script:shortcutCount++
    $label.Text = "shortcut=$script:shortcutCount; clicks=$script:clickCount"
    $_.Handled = $true
    $_.SuppressKeyPress = $true
    Save-FixtureState
  }
})
$form.Controls.AddRange(@($editor, $canvas, $label))
$form.add_Load({ [FixtureShow]::ShowWindow($form.Handle, 5); [FixtureShow]::ShowWindow($form.Handle, 5) })
$form.add_Shown({ $form.Activate(); $editor.Focus(); $editor.Select($editor.Text.Length, 0); Save-FixtureState })
[System.Windows.Forms.Application]::Run($form)
