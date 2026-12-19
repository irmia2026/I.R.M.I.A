param([string]$TargetTitle, [string]$StatePath, [int]$CaseId = 1, [switch]$IncludeGeometry)
Add-Type 'using System; using System.Runtime.InteropServices; public class BenchWindow { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int mode); [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context); [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key); }'
# Fix the fixture's client units to physical pixels before creating any windows.
# Paid v4/v6 runs retain frozen copies of their earlier, DPI-virtualized fixture.
if ([BenchWindow]::SetThreadDpiAwarenessContext([IntPtr]::new(-4)) -eq [IntPtr]::Zero) {throw 'Cannot establish physical-pixel fixture coordinates'}
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$form = New-Object System.Windows.Forms.Form
$form.Text = $TargetTitle
$form.FormBorderStyle = 'None'
$form.StartPosition = 'Manual'
$form.Bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$form.TopMost = $true
$form.KeyPreview = $true
$form.BackColor = [System.Drawing.Color]::WhiteSmoke
$form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 18)
$state = @{value='original'; clicks=0; shortcut=0; hover=$false; checked=$false; choice='Alpha'; middleDrag=$false; shiftDrag=$false; dragCount=0; delayed=$false; dialog=''}
function Save-State {
  $state.heldShift=([BenchWindow]::GetAsyncKeyState(16) -band 32768) -ne 0
  $state.heldCtrl=([BenchWindow]::GetAsyncKeyState(17) -band 32768) -ne 0
  $state.heldAlt=([BenchWindow]::GetAsyncKeyState(18) -band 32768) -ne 0
  $state.heldLeft=([BenchWindow]::GetAsyncKeyState(1) -band 32768) -ne 0
  $state.heldMiddle=([BenchWindow]::GetAsyncKeyState(4) -band 32768) -ne 0
  if ($IncludeGeometry -and $canvas -and $canvas.IsHandleCreated) {
    $origin=$canvas.PointToScreen([System.Drawing.Point]::new(0,0))
    $state.canvasRect=@($origin.X,$origin.Y,$canvas.ClientSize.Width,$canvas.ClientSize.Height)
  }
  $stateTempPath=$StatePath+'.next'
  [System.IO.File]::WriteAllText($stateTempPath, ($state | ConvertTo-Json -Compress), [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::Move($stateTempPath,$StatePath,$true)
}
function Label-At($text, $x, $y, $w=800) {
  $label = New-Object System.Windows.Forms.Label
  $label.Text=$text; $label.Location=New-Object System.Drawing.Point($x,$y); $label.Size=New-Object System.Drawing.Size($w,45)
  $form.Controls.Add($label)
}
Label-At 'CUA 隔离测试窗口：只操作此窗口，不要操作其他应用' 30 20 1500
Label-At '文字输入框' 30 85
$editor = New-Object System.Windows.Forms.TextBox
$editor.AccessibleName='文字输入框'; $editor.Text='original'
$editor.Location=New-Object System.Drawing.Point(30,135); $editor.Size=New-Object System.Drawing.Size(650,50)
$editor.Add_TextChanged({$state.value=$editor.Text; Save-State})
$form.Controls.Add($editor)
$button = New-Object System.Windows.Forms.Button
$button.AccessibleName='计数按钮'; $button.Text='计数按钮'
$button.Location=New-Object System.Drawing.Point(30,220); $button.Size=New-Object System.Drawing.Size(280,65)
$button.Add_Click({$state.clicks++; Save-State})
$form.Controls.Add($button)
$check = New-Object System.Windows.Forms.CheckBox
$check.AccessibleName='启用选项'; $check.Text='启用选项'
$check.Location=New-Object System.Drawing.Point(350,225); $check.Size=New-Object System.Drawing.Size(300,55)
if ($CaseId -eq 10) {$check.Checked=$true; $state.checked=$true}
$check.Add_CheckedChanged({$state.checked=$check.Checked; Save-State})
$form.Controls.Add($check)
Label-At '选择模式' 30 310
$combo = New-Object System.Windows.Forms.ComboBox
$combo.AccessibleName='选择模式'; $combo.DropDownStyle='DropDownList'
$combo.Location=New-Object System.Drawing.Point(30,365); $combo.Size=New-Object System.Drawing.Size(300,50)
$combo.Items.AddRange(@('Alpha','Beta','Gamma'))
$combo.SelectedIndex=0
$combo.Add_SelectedIndexChanged({$state.choice=$combo.SelectedItem.ToString(); Save-State})
$form.Controls.Add($combo)
$canvas = New-Object System.Windows.Forms.Panel
$canvas.AccessibleName='操作画布'; $canvas.TabStop=$true
$canvas.Location=New-Object System.Drawing.Point(30,450); $canvas.Size=New-Object System.Drawing.Size(650,220)
$canvas.BackColor=[System.Drawing.Color]::LightSteelBlue
$canvasLabel=New-Object System.Windows.Forms.Label
$canvasLabel.Text='操作画布：悬停 / 中键拖动 / Shift 拖动'
$canvasLabel.Dock='Top'; $canvasLabel.Height=50
# Keep the canvas centre unobstructed for visual and UIA targeting.
$canvas.Controls.Add($canvasLabel)
$canvas.Add_MouseEnter({$state.hover=$true; Save-State})
$canvas.Add_MouseLeave({$state.hover=$false; Save-State})
$canvas.Add_MouseDown({
  $canvas.Focus(); $script:dragStart=$_.Location; $script:dragButton=$_.Button; $script:dragShift=([System.Windows.Forms.Control]::ModifierKeys -band [System.Windows.Forms.Keys]::Shift) -ne 0
  if ($IncludeGeometry) {$state.dragStartDiagnostic=@($_.X,$_.Y,[string]$_.Button,$script:dragShift); Save-State}
})
$canvas.Add_MouseUp({
  if ($IncludeGeometry) {$state.dragEndDiagnostic=@($_.X,$_.Y,[string]$_.Button); Save-State}
  if ($script:dragStart -and ($_.X-$script:dragStart.X) -ge 50) {
    $state.dragCount++
    if ($script:dragButton -eq [System.Windows.Forms.MouseButtons]::Middle) {$state.middleDrag=$true}
    if ($script:dragShift -and $script:dragButton -eq [System.Windows.Forms.MouseButtons]::Left) {$state.shiftDrag=$true}
    Save-State
  }
})
$form.Controls.Add($canvas)
$load = New-Object System.Windows.Forms.Button
$load.Text='开始加载'; $load.AccessibleName='开始加载'; $load.Location=New-Object System.Drawing.Point(750,135); $load.Size=New-Object System.Drawing.Size(260,65)
$ready=New-Object System.Windows.Forms.Button
$ready.Text='完成加载'; $ready.AccessibleName='完成加载'; $ready.Location=New-Object System.Drawing.Point(750,220); $ready.Size=New-Object System.Drawing.Size(260,65); $ready.Visible=$false
$timer=New-Object System.Windows.Forms.Timer
$timer.Interval=700
$timer.Add_Tick({$timer.Stop(); $ready.Visible=$true})
$load.Add_Click({$timer.Start()})
$ready.Add_Click({$state.delayed=$true; Save-State})
$form.Controls.AddRange(@($load,$ready))
$dialogButton=New-Object System.Windows.Forms.Button
$dialogButton.Text='打开对话框'; $dialogButton.AccessibleName='打开对话框'; $dialogButton.Location=New-Object System.Drawing.Point(750,365); $dialogButton.Size=New-Object System.Drawing.Size(300,65)
$dialogButton.Add_Click({
  $script:benchDialog=New-Object System.Windows.Forms.Form
  $benchDialog.Text=$TargetTitle+' 对话框'; $benchDialog.Size=New-Object System.Drawing.Size(600,250); $benchDialog.StartPosition='CenterParent'; $benchDialog.TopMost=$true; $benchDialog.Font=$form.Font
  $script:benchDialogEditor=New-Object System.Windows.Forms.TextBox
  $benchDialogEditor.AccessibleName='对话框文字'; $benchDialogEditor.Location=New-Object System.Drawing.Point(25,30); $benchDialogEditor.Size=New-Object System.Drawing.Size(520,50)
  $confirm=New-Object System.Windows.Forms.Button
  $confirm.Text='确认'; $confirm.AccessibleName='确认'; $confirm.Location=New-Object System.Drawing.Point(25,110); $confirm.Size=New-Object System.Drawing.Size(200,60)
  $confirm.Add_Click({$state.dialog=$benchDialogEditor.Text; Save-State; $benchDialog.Close()})
  $benchDialog.Controls.AddRange(@($benchDialogEditor,$confirm))
  [void]$benchDialog.ShowDialog($form)
  $benchDialog.Dispose()
})
$form.Controls.Add($dialogButton)
$form.Add_KeyDown({
  if (-not $editor.Focused -and ($_.KeyCode -eq [System.Windows.Forms.Keys]::F8 -or $_.KeyCode -eq [System.Windows.Forms.Keys]::V)) {
    $state.shortcut++; $_.Handled=$true; $_.SuppressKeyPress=$true; Save-State
  }
})
$form.Add_KeyUp({
  if ($_.KeyCode -in @([System.Windows.Forms.Keys]::ShiftKey,[System.Windows.Forms.Keys]::ControlKey,[System.Windows.Forms.Keys]::Menu)) {Save-State}
})
$form.Add_Load({[BenchWindow]::ShowWindow($form.Handle,5); [BenchWindow]::ShowWindow($form.Handle,5)})
$form.Add_Shown({$form.Bounds=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $form.Activate(); $editor.Focus(); $editor.Select($editor.Text.Length,0); Save-State})
[System.Windows.Forms.Application]::Run($form)
