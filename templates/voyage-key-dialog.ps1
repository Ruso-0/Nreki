# voyage-key-dialog.ps1 - the box `nreki init` shows on Windows to ask for the
# Voyage API key. NREKI passes the texts as JSON in $env:NREKI_DIALOG (so this
# file stays ASCII) and reads one JSON line from stdout:
#   {"action":"key","key":"..."} | {"action":"use-saved"} | {"action":"local"} | {"action":"skip"}
# The key is never written anywhere by this script.
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
# Windows PowerShell uses .NET Framework. Set the process DPI mode before
# either form creates a window; a host that already set it keeps its mode.
Add-Type -Namespace Nreki -Name DialogDpi -MemberDefinition @'
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    public static extern bool SetProcessDPIAware();
'@
[void][Nreki.DialogDpi]::SetProcessDPIAware()
[System.Windows.Forms.Application]::EnableVisualStyles()

$cfg = $env:NREKI_DIALOG | ConvertFrom-Json
$script:result = @{ action = "skip" }

# A launcher can ask Windows to hide this process's first window (SW_HIDE in
# STARTUPINFO); Windows applies it to the first ShowWindow call. Spend that
# call on an invisible throwaway window so the real box always shows.
$spent = New-Object System.Windows.Forms.Form
$spent.ShowInTaskbar = $false
$spent.Opacity = 0
$spent.FormBorderStyle = "None"
$spent.Size = New-Object System.Drawing.Size(1, 1)
$spent.Show()
$spent.Hide()
$spent.Dispose()

$form = New-Object System.Windows.Forms.Form
$form.Text = $cfg.title
$form.StartPosition = "CenterScreen"
$form.TopMost = $true
$form.FormBorderStyle = "FixedDialog"
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.Font = New-Object System.Drawing.Font("Segoe UI", 10)
$form.AutoSize = $true
$form.AutoSizeMode = "GrowAndShrink"
$form.AutoScaleMode = "Dpi"
$form.AutoScaleDimensions = New-Object System.Drawing.SizeF(96, 96)
$form.BackColor = [Drawing.ColorTranslator]::FromHtml("#111214")
$form.ForeColor = [Drawing.ColorTranslator]::FromHtml("#ECF5EF")
$muted = [Drawing.ColorTranslator]::FromHtml("#BDC2C7")
$accent = [Drawing.ColorTranslator]::FromHtml("#57E3A6")
$surface = [Drawing.ColorTranslator]::FromHtml("#242629")

$layout = New-Object System.Windows.Forms.TableLayoutPanel
$layout.AutoSize = $true
$layout.AutoSizeMode = "GrowAndShrink"
$layout.ColumnCount = 1
$layout.Padding = New-Object System.Windows.Forms.Padding(26, 22, 26, 20)
$form.Controls.Add($layout)

# Draw the two shapes of the official symbol in its original coordinates.
# GDI+ keeps the mark sharp at the user's DPI without an SVG runtime.
$brand = New-Object System.Windows.Forms.Label
$brand.Text = "NREKI"
$brand.Font = New-Object Drawing.Font("Segoe UI", 15, [Drawing.FontStyle]::Bold)
$brand.Padding = New-Object System.Windows.Forms.Padding(35, 0, 0, 0)
$brand.TextAlign = "MiddleLeft"
$brand.Size = New-Object Drawing.Size(160, 34)
$brand.Margin = New-Object System.Windows.Forms.Padding(0, 0, 0, 15)
$brand.Add_Paint({
    param($sender, $eventArgs)
    $g = $eventArgs.Graphics
    $state = $g.Save()
    $fold = New-Object Drawing.Drawing2D.GraphicsPath
    $check = New-Object Drawing.Drawing2D.GraphicsPath
    $ink = New-Object Drawing.SolidBrush($sender.ForeColor)
    $jade = New-Object Drawing.SolidBrush($accent)
    try {
        $g.SmoothingMode = "AntiAlias"
        $scale = $sender.Height / 138.0
        $g.TranslateTransform(0, ($sender.Height - 92 * $scale) / 2)
        $g.ScaleTransform($scale, $scale)
        $fold.AddLine(0, 92, 14, 10)
        $fold.AddLine(14, 10, 38.2, 10)
        $fold.AddBezier(38.2, 10, 42, 10, 44.6, 11.7, 46.6, 15)
        $fold.AddLine(46.6, 15, 68.4, 53.7)
        $fold.AddLine(68.4, 53.7, 59.2, 71.8)
        $fold.AddLine(59.2, 71.8, 33.2, 37)
        $fold.AddLine(33.2, 37, 28.7, 92)
        $fold.CloseFigure()
        $check.AddLine(35.8, 46.6, 60.1, 78.6)
        $check.AddLine(60.1, 78.6, 71.8, 53.4)
        $check.AddLine(71.8, 53.4, 85.5, 0)
        $check.AddLine(85.5, 0, 112, 0)
        $check.AddLine(112, 0, 92.3, 92)
        $check.AddLine(92.3, 92, 53.1, 92)
        $check.AddLine(53.1, 92, 34.4, 65.3)
        $check.CloseFigure()
        $g.FillPath($ink, $fold)
        $g.FillPath($jade, $check)
    } finally {
        $g.Restore($state)
        $fold.Dispose()
        $check.Dispose()
        $ink.Dispose()
        $jade.Dispose()
    }
})
$layout.Controls.Add($brand)

function New-WrappedLabel([string]$value) {
    $label = New-Object System.Windows.Forms.Label
    $label.Text = $value
    $label.UseMnemonic = $false
    $label.AutoSize = $true
    $label.MaximumSize = New-Object Drawing.Size(480, 0)
    $label.Margin = New-Object System.Windows.Forms.Padding(0)
    return $label
}

$copy = $cfg.message -split '(?:\r?\n){2}', 2
$message = New-WrappedLabel $copy[0]
$layout.Controls.Add($message)

$fieldLabel = New-WrappedLabel "Voyage API Key"
$fieldLabel.Font = New-Object Drawing.Font($form.Font, [Drawing.FontStyle]::Bold)
$fieldLabel.Margin = New-Object System.Windows.Forms.Padding(0, 16, 0, 5)
$layout.Controls.Add($fieldLabel)

$field = New-Object System.Windows.Forms.TextBox
$field.AccessibleName = $fieldLabel.Text
$field.UseSystemPasswordChar = $true
$field.Width = 480
$field.BackColor = $surface
$field.ForeColor = $form.ForeColor
$field.BorderStyle = "FixedSingle"
$field.Font = New-Object Drawing.Font("Consolas", 11)
$field.Margin = New-Object System.Windows.Forms.Padding(0)
$field.TabIndex = 0
$layout.Controls.Add($field)

$status = New-WrappedLabel $cfg.error
$status.ForeColor = [Drawing.ColorTranslator]::FromHtml("#FFACA2")
$status.Margin = New-Object System.Windows.Forms.Padding(0, 6, 0, 0)
$status.Visible = [bool]$cfg.error
$layout.Controls.Add($status)

if ($copy.Count -gt 1) {
    $privacy = New-WrappedLabel $copy[1]
    $privacy.ForeColor = $muted
    $privacy.Margin = New-Object System.Windows.Forms.Padding(0, 12, 0, 0)
    $layout.Controls.Add($privacy)
}

$actions = New-Object System.Windows.Forms.FlowLayoutPanel
$actions.AutoSize = $true
$actions.WrapContents = $false
$actions.Anchor = "Right"
$actions.Margin = New-Object System.Windows.Forms.Padding(0, 20, 0, 0)
$layout.Controls.Add($actions)

$primary = New-Object System.Windows.Forms.Button
$primary.Text = $cfg.primary
$primary.AutoSize = $true
$primary.Padding = New-Object System.Windows.Forms.Padding(10, 4, 10, 4)
$primary.Margin = New-Object System.Windows.Forms.Padding(0)
$primary.FlatStyle = "Flat"
$primary.FlatAppearance.BorderSize = 0
$primary.BackColor = [Drawing.ColorTranslator]::FromHtml("#E6EDE9")
$primary.ForeColor = $form.BackColor
$primary.TabIndex = 0

$secondary = New-Object System.Windows.Forms.Button
$secondary.Text = $cfg.secondary
$secondary.AutoSize = $true
$secondary.Padding = $primary.Padding
$secondary.Margin = New-Object System.Windows.Forms.Padding(0, 0, 8, 0)
$secondary.FlatStyle = "Flat"
$secondary.FlatAppearance.BorderColor = [Drawing.ColorTranslator]::FromHtml("#686D74")
$secondary.BackColor = $surface
$secondary.TabIndex = 1
$actions.Controls.AddRange(@($secondary, $primary))

$primary.Add_Click({
    $key = $field.Text.Trim()
    if ($key) {
        $script:result = @{ action = "key"; key = $key }
    } elseif ($cfg.hasSavedKey) {
        $script:result = @{ action = "use-saved" }
    } else {
        $status.Text = $cfg.emptyField
        $status.Visible = $true
        [void]$field.Focus()
        return
    }
    $form.Close()
})
$secondary.Add_Click({
    $script:result = @{ action = "local" }
    $form.Close()
})

$form.AcceptButton = $primary
$form.KeyPreview = $true
$form.Add_KeyDown({
    if ($_.KeyCode -eq [System.Windows.Forms.Keys]::Escape) {
        $_.SuppressKeyPress = $true
        $form.Close()
    }
})
$form.Add_Shown({ $form.Activate(); [void]$field.Focus() })
[void]$form.ShowDialog()
$form.Dispose()

[Console]::Out.WriteLine(($script:result | ConvertTo-Json -Compress))
