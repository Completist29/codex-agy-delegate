[CmdletBinding()]
param(
    [switch]$SelfTest,
    [string]$PreviewPath
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

function Read-PanelInput {
    $inputReader = [IO.StreamReader]::new(
        [Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false, $true), $true, 4096, $true
    )
    try {
        $line = $inputReader.ReadLine()
        if ([string]::IsNullOrWhiteSpace($line)) {
            throw '没有收到设置面板所需的模型目录。'
        }
        $line | ConvertFrom-Json
    }
    finally {
        $inputReader.Dispose()
    }
}

function Find-Model {
    param($Value)
    $config.models | Where-Object { $_.value -ceq $Value } | Select-Object -First 1
}

function Test-Choice {
    param($Choice)
    if ($Choice.model -isnot [string] -or $Choice.effort -isnot [string]) {
        return $false
    }
    $model = Find-Model $Choice.model
    $null -ne $model -and $Choice.effort -cin @($model.efforts | ForEach-Object { $_.value })
}

# Locale keys are fixed. Switching resources leaves selected values and confirmations intact.
function Set-PanelLanguage {
    param([string]$Code)
    if ($Code -cnotin @('zh-CN','en')) { throw 'INVALID_LANGUAGE' }
    $script:language = $Code
    $index = [int]($Code -ceq 'en')
    foreach ($entry in $strings.PSObject.Properties) {
        $window.Resources['Loc.' + $entry.Name] = [string]$entry.Value[$index]
    }
    $window.Language = [Windows.Markup.XmlLanguage]::GetLanguage(@('zh-CN','en-US')[$index])
    foreach ($role in $config.roleRows) {
        $entry = $roleControls[$role.id]
        if ($entry.Model) {
            $label = $window.Resources['Loc.' + $role.id]
            [Windows.Automation.AutomationProperties]::SetName($entry.Model, "$label " + $window.Resources['Loc.model'])
            [Windows.Automation.AutomationProperties]::SetName($entry.Effort, "$label " + $window.Resources['Loc.effort'])
        }
    }
    if ($script:readyForLanguage) {
        Update-SelectionPreview
        if ($script:errorKey) { Set-SelectionError $script:errorKey }
    }
}
function Get-EffortLabel {
    param($Effort)
    return $window.Resources['Loc.' + $Effort.value]
}

function Add-ChoiceItem {
    param($Combo, $Choice)
    $item = [Windows.Controls.ComboBoxItem]::new()
    if ($Choice.value -cin @('inherit','low','medium','high','xhigh')) {
        $item.SetResourceReference([Windows.Controls.ContentControl]::ContentProperty, ('Loc.' + $Choice.value))
    } else { $item.Content = [string]$Choice.name }
    $item.Tag = $Choice.value
    [void]$Combo.Items.Add($item)
}

function Set-SelectionError {
    param([string]$Message)
    $script:errorKey = $Message
    $ui.ErrorText.Text = if ($Message) { $window.Resources['Loc.' + $Message] } else { '' }
    $ui.ErrorPanel.Visibility = if ($Message) { 'Visible' } else { 'Collapsed' }
}

function Get-RowChoice {
    param($Row)
    @{ model = $Row.Model.SelectedItem.Tag; effort = $Row.Effort.SelectedItem.Tag }
}

function Update-SelectionPreview {
    $available = $true
    $anyClaude = $false
    foreach ($row in $rows) {
        $choice = Get-RowChoice $row
        $model = Find-Model $choice.model
        $valid = $null -ne $model -and $null -ne $choice.effort
        $available = $available -and $valid
        if ($row -eq $consultRow) {
            $ui.ChoiceText.Text = if ($valid) { '{0} · {1}' -f $model.name, $window.Resources['Loc.' + $row.Effort.SelectedItem.Tag] } else { $window.Resources['Loc.MissingChoice'] }
        }
        $claude = $null -ne $model -and $model.value -cmatch '^claude-'
        $anyClaude = $anyClaude -or $claude
        $autoUsesClaude = $row -eq $executeRow -and $ui.AutoExecute.IsChecked -and -not $config.autoExecute
        $needsConfirmation = $claude -and ($model.value -cne $row.Current.model -or $autoUsesClaude)
        $row.Confirm.Visibility = if ($needsConfirmation) { 'Visible' } else { 'Collapsed' }
    }
    $ui.ThirdPartyPanel.Visibility = if ($anyClaude) { 'Visible' } else { 'Collapsed' }
    if (-not $legacyInput) {
        $exec = Get-RowChoice $executeRow
        $canDevelop = $exec.model -ceq 'gemini-helium' -and $exec.effort -ceq 'medium'
        $ui.developer.IsEnabled = $false # Read-only release, even with the preview model selected.
        if (-not $canDevelop) { $ui.developer.IsChecked = $false }
    }
    Update-RoleRestrictions
    $ui.SaveButton.IsEnabled = $available
}

function Format-ModelChoice {
    param($Choice)
    $model = Find-Model $Choice.model
    $effort = $model.efforts | Where-Object { $_.value -ceq $Choice.effort } | Select-Object -First 1
    if ($null -ne $effort) { '{0} · {1}' -f $model.name, (Get-EffortLabel $effort) }
}

function Update-RoleRestrictions {
    if (-not $roleInput) { return }

    $exec = Get-RowChoice $executeRow
    $consult = Get-RowChoice $consultRow
    $roleControls.fixer.Status.Text = $window.Resources['Loc.FixerNote'] + (Format-ModelChoice $exec)
    $roleControls.developer.Status.Text = $window.Resources['Loc.DeveloperNote']
    $roleControls.editor.Status.Text = if ($consult.model -ceq 'gemini-4-neon') {
        $window.Resources['Loc.EditorNote'] + (Format-ModelChoice $consult)
    } else { $window.Resources['Loc.EditorOff'] }
}

function Set-RoleModelEfforts {
    param($Row, $Effort)
    $Row.Effort.Items.Clear()
    $modelId = $Row.Model.SelectedItem.Tag
    $Row.Effort.IsEnabled = $modelId -cne 'inherit'
    if (-not $Row.Effort.IsEnabled) {
        Add-ChoiceItem $Row.Effort @{ value = 'inherit' }
        $Row.Effort.SelectedIndex = 0
        return
    }

    $model = Find-Model $modelId
    foreach ($level in $model.efforts) { Add-ChoiceItem $Row.Effort $level }
    $Row.Effort.SelectedValue = $Effort
    if ($Row.Effort.SelectedIndex -lt 0) { $Row.Effort.SelectedIndex = 0 }
}

function Set-RoleSelection {
    param($Row, $Choice)
    $Row.Model.SelectedValue = if ($null -ne $Choice) { $Choice.model } else { 'inherit' }
    Set-RoleModelEfforts $Row $Choice.effort
}

function Get-PanelRoleChoices {
    $choices = @{}
    foreach ($role in $config.roleRows) {
        if (-not $role.editable) { continue }
        $choice = Get-RowChoice $roleControls[$role.id]
        if ($choice.model -cne 'inherit') { $choices[$role.id] = $choice }
    }
    $choices
}

function Initialize-RoleControls {
    $tabIndex = 4
    foreach ($role in $config.roleRows) {
        $line = [Windows.Controls.Grid]::new()
        $line.Margin = [Windows.Thickness]::new(0, 0, 0, 6)
        foreach ($width in @(1.2, 2, 1.3)) {
            $column = [Windows.Controls.ColumnDefinition]::new()
            $column.Width = [Windows.GridLength]::new($width, 'Star')
            $line.ColumnDefinitions.Add($column)
        }
        $label = [Windows.Controls.TextBlock]::new()
        $label.SetResourceReference([Windows.Controls.TextBlock]::TextProperty, ('Loc.' + $role.id))
        $label.VerticalAlignment = 'Center'
        [void]$line.Children.Add($label)
        [void]$ui.RoleList.Children.Add($line)

        if (-not $role.editable) {
            $status = [Windows.Controls.TextBlock]::new()
            $status.VerticalAlignment = 'Center'
            $status.Margin = [Windows.Thickness]::new(0, 3, 0, 3)
            $status.Foreground = $window.FindResource('Muted')
            [Windows.Controls.Grid]::SetColumn($status, 1)
            [Windows.Controls.Grid]::SetColumnSpan($status, 2)
            [void]$line.Children.Add($status)
            $roleControls[$role.id] = @{ Status = $status }
            continue
        }

        $modelBox = [Windows.Controls.ComboBox]::new()
        $effortBox = [Windows.Controls.ComboBox]::new()
        $modelBox.Margin = [Windows.Thickness]::new(0, 0, 10, 0)
        for ($index = 1; $index -le 2; $index++) {
            $box = @($modelBox, $effortBox)[$index - 1]
            $box.SelectedValuePath = 'Tag'
            $box.TabIndex = $tabIndex++

            [Windows.Controls.Grid]::SetColumn($box, $index)
            [void]$line.Children.Add($box)
        }
        Add-ChoiceItem $modelBox @{ value = 'inherit' }
        foreach ($model in $config.roleModels) { Add-ChoiceItem $modelBox $model }
        $row = @{ Model = $modelBox; Effort = $effortBox; Id = $role.id }
        $roleControls[$role.id] = $row
        $modelBox.Tag = $row
        $modelBox.Add_SelectionChanged({
            param($sender, $eventArgs)
            $row = $sender.Tag
            $preferred = $row.Effort.SelectedValue
            if ($null -eq $preferred -or $preferred -ceq 'inherit') {
                $baseline = if ($row.Id -ceq 'advisor') { $consultRow } else { $executeRow }
                $preferred = $baseline.Effort.SelectedValue
            }
            Set-RoleModelEfforts $row $preferred
        })
        Set-RoleSelection $row $config.roleChoices.($role.id)
    }
}

function Set-ModelEfforts {
    param($Row, $PreferredEffort)
    $script:updating = $true
    try {
        $Row.Confirm.IsChecked = $false
        $Row.Effort.Items.Clear()
        $model = Find-Model $Row.Model.SelectedItem.Tag
        if ($null -ne $model) {
            foreach ($effort in $model.efforts) {
                Add-ChoiceItem $Row.Effort $effort
            }
        }
        $Row.Effort.IsEnabled = $Row.Effort.Items.Count -gt 0

        foreach ($candidate in @($PreferredEffort, $Row.Default.effort)) {
            if ($null -ne $candidate) {
                $Row.Effort.SelectedValue = $candidate
                if ($Row.Effort.SelectedIndex -ge 0) { break }
            }
        }
        if ($Row.Effort.SelectedIndex -lt 0 -and $Row.Effort.Items.Count -gt 0) {
            $Row.Effort.SelectedIndex = 0
        }
    }
    finally {
        $script:updating = $false
    }
    Update-SelectionPreview
    if ($Row.Effort.IsEnabled) {
        Set-SelectionError ''
    } else {
        Set-SelectionError '此模型没有可用的推理强度。请选择其他模型。'
    }
}

function Set-PanelChoice {
    param($Row, $Choice)
    $script:updating = $true
    try {
        $Row.Model.SelectedValue = $Choice.model
    }
    finally {
        $script:updating = $false
    }
    Set-ModelEfforts $Row $Choice.effort
}

function Update-AutomationControls {
    $ui.ReserveSlider.IsEnabled = $ui.QuotaRouting.IsChecked
    $ui.ReserveValue.Text = '{0}%' -f [int]$ui.ReserveSlider.Value
}

function Set-AutomationControls {
    param($Profile)
    $ui.AutoExecute.IsChecked = $Profile.autoExecute
    $ui.QuotaRouting.IsChecked = $Profile.quotaRouting
    $ui.ReserveSlider.Value = $Profile.reservePercent
    $ui.Rollout.SelectedIndex = switch ($Profile.rollout) { 'shadow' { 1 } 'dynamic' { 2 } default { 0 } }
    foreach ($roleId in @('explorer','tester','librarian','fixer','developer')) {
        $ui[$roleId].IsChecked = [bool]($Profile.enabledRoles -contains $roleId)
    }
    Update-AutomationControls
}

function Test-AutomationOptions {
    param($Profile)
    $Profile.autoExecute -is [bool] -and $Profile.quotaRouting -is [bool] -and
        ($Profile.reservePercent -is [int] -or $Profile.reservePercent -is [long]) -and
        $Profile.reservePercent -ge 10 -and $Profile.reservePercent -le 40
}

function Complete-Panel {
    param($Result)
    $script:panelResult = $Result
    if ($window.IsVisible) {
        $window.Close()
    }
}

function Write-PanelResult {
    param($Result)
    [Console]::WriteLine(($Result | ConvertTo-Json -Compress -Depth 6))
}

function Assert-Panel {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw "面板自检失败：$Message" }
}

function Invoke-Button {
    param($Button)
    $click = [Windows.RoutedEventArgs]::new([Windows.Controls.Primitives.ButtonBase]::ClickEvent, $Button)
    $Button.RaiseEvent($click)
}

function Save-PanelPreview {
    param([string]$Path)
    $width = 624
    $dpi = 144
    # Render the same WPF content tree without showing or focusing the window.
    $expected = if ($legacyInput) { $config.defaults } else { $config.current }
    $layout = $ui.PanelRoot
    $layout.Measure([Windows.Size]::new($width, [double]::PositiveInfinity))
    $height = [Math]::Ceiling($layout.DesiredSize.Height)
    $layout.Arrange([Windows.Rect]::new(0, 0, $width, $height))
    $layout.UpdateLayout()
    Assert-Panel ($ui.ModelBox.SelectedValue -ceq $expected.model -and $ui.EffortBox.SelectedValue -ceq $expected.effort) '离屏布局保留选择'
    $bitmap = [Windows.Media.Imaging.RenderTargetBitmap]::new(
        [int]($width * $dpi / 96), [int]($height * $dpi / 96), $dpi, $dpi,
        [Windows.Media.PixelFormats]::Pbgra32
    )
    $bitmap.Render($layout)
    $encoder = [Windows.Media.Imaging.PngBitmapEncoder]::new()
    $encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bitmap))
    $output = [IO.File]::Open($Path, [IO.FileMode]::CreateNew)
    try { $encoder.Save($output) }
    finally { $output.Dispose() }
}

function Invoke-PanelSelfTest {
    Assert-Panel ($window.Title -ceq $window.Resources['Loc.ConsultTitle']) '简体中文标题'
    Assert-Panel (-not $window.IsVisible) '自检不得显示窗口'
    Assert-Panel ($ui.ModelBox.Items.Count -eq @($config.models).Count) '模型目录'
    Assert-Panel ($ui.ModelBox.SelectedValue -ceq $config.current.model) '当前模型'
    Assert-Panel ($ui.EffortBox.SelectedValue -ceq $config.current.effort) '当前推理强度'
    Assert-Panel ($ui.SaveButton.IsDefault -and $ui.CancelButton.IsCancel) 'Enter 和 Esc 操作'
    Assert-Panel ($script:panelResult.action -ceq 'cancel') '关闭窗口的默认操作'
    $checkedModels = @()

    foreach ($model in $config.models) {
        $ui.ModelBox.SelectedValue = $model.value
        $actualEfforts = @($ui.EffortBox.Items | ForEach-Object { $_.Tag })
        $expectedEfforts = @($model.efforts | ForEach-Object { $_.value })
        Assert-Panel (($actualEfforts -join ',') -ceq ($expectedEfforts -join ',')) "模型 $($model.value) 的推理强度选项应为 [$($expectedEfforts -join ',')]，实际为 [$($actualEfforts -join ',')]"
        Assert-Panel ($ui.ChoiceText.Text.StartsWith([string]$model.name)) "预览 $($model.value)"
        foreach ($effort in $model.efforts) {
            $ui.EffortBox.SelectedValue = $effort.value
            Assert-Panel ($ui.ChoiceText.Text -ceq ('{0} · {1}' -f $model.name, (Get-EffortLabel $effort))) "推理强度预览 $($effort.value)"
        }
        $checkedModels += $model.value
    }

    $claude = $config.models | Where-Object { $_.value -match '^claude-' -and $_.value -cne $config.current.model } | Select-Object -First 1
    Assert-Panel ($null -ne $claude) 'Claude 自检数据'
    $ui.ModelBox.SelectedValue = $claude.value
    $ui.EffortBox.SelectedValue = $claude.efforts[0].value
    Assert-Panel ($ui.ThirdPartyPanel.Visibility -eq 'Visible' -and $ui.ConfirmThirdParty.Visibility -eq 'Visible') '第三方提示和确认'
    Invoke-Button $ui.SaveButton
    Assert-Panel ($script:panelResult.action -ceq 'cancel' -and $ui.ErrorPanel.Visibility -eq 'Visible') '第三方未确认拦截和错误呈现'
    $ui.ConfirmThirdParty.IsChecked = $true
    Assert-Panel ($ui.ErrorPanel.Visibility -eq 'Collapsed') '确认后清除错误'
    Invoke-Button $ui.SaveButton
    $claudeSave = $script:panelResult
    Assert-Panel ($claudeSave.action -ceq 'save' -and $claudeSave.model -ceq $claude.value -and $claudeSave.effort -ceq $claude.efforts[0].value) '第三方确认后保存'

    Invoke-Button $ui.ResetButton
    Assert-Panel ($ui.ModelBox.SelectedValue -ceq $config.defaults.model -and $ui.EffortBox.SelectedValue -ceq $config.defaults.effort) '恢复默认选择'
    Assert-Panel ($ui.ThirdPartyPanel.Visibility -eq 'Collapsed' -and -not $ui.ConfirmThirdParty.IsChecked) '恢复默认清除第三方确认'
    Assert-Panel ($script:panelResult -eq $claudeSave) '恢复默认不自动保存'
    Invoke-Button $ui.SaveButton
    $defaultSave = $script:panelResult
    Assert-Panel ($defaultSave.action -ceq 'save' -and $defaultSave.model -ceq $config.defaults.model -and $defaultSave.effort -ceq $config.defaults.effort) '默认选择保存'
    Invoke-Button $ui.CancelButton
    Assert-Panel ($script:panelResult.action -ceq 'cancel') '取消'
    Assert-Panel (-not $window.IsVisible) '自检全程无窗口'

    if ($PreviewPath) { Save-PanelPreview $PreviewPath }
    Write-PanelResult ([ordered]@{
        selfTest = 'pass'
        title = $window.Title
        models = $checkedModels
        thirdPartySave = $claudeSave
        defaultSave = $defaultSave
        cancel = $script:panelResult
    })
}

function Invoke-RoleSelfTest {
    Assert-Panel ($ui.RoleCard.Visibility -eq 'Visible' -and $ui.RoleList.Children.Count -eq 7) '七个角色状态行'
    Assert-Panel (($config.roleModels.value | Where-Object { $_ -cnotmatch '^gemini-' }).Count -eq 0) '角色目录限 Gemini'
    foreach ($role in $config.roleRows) {
        $row = $roleControls[$role.id]
        if (-not $role.editable) {
            Assert-Panel ($null -eq $row.Model -and $row.Status.Text.StartsWith($window.Resources['Loc.Restricted'])) "受限角色 $($role.id)"
            continue
        }
        $choice = $config.roleChoices.($role.id)
        if ($null -eq $choice) {
            Assert-Panel ($row.Model.SelectedValue -ceq 'inherit' -and -not $row.Effort.IsEnabled) "继承角色 $($role.id)"
        } else {
            Assert-Panel ($row.Model.SelectedValue -ceq $choice.model -and $row.Effort.SelectedValue -ceq $choice.effort) "回显角色 $($role.id)"
        }
        $expectedModels = @('inherit') + @($config.roleModels | ForEach-Object { $_.value })
        $actualModels = @($row.Model.Items | ForEach-Object { $_.Tag })
        Assert-Panel (($actualModels -join ',') -ceq ($expectedModels -join ',')) "角色 $($role.id) 的模型目录"
        foreach ($model in $config.roleModels) {
            $row.Model.SelectedValue = $model.value
            $actualEfforts = @($row.Effort.Items | ForEach-Object { $_.Tag })
            $expectedEfforts = @($model.efforts | ForEach-Object { $_.value })
            Assert-Panel ($row.Effort.IsEnabled -and ($actualEfforts -join ',') -ceq ($expectedEfforts -join ',')) "角色 $($role.id) 选 $($model.value) 后应有 [$($expectedEfforts -join ',')]，实际为 [$($actualEfforts -join ',')]"
        }
        Set-RoleSelection $row $choice
    }

    $sample = $roleControls.advisor
    $sampleModel = $config.roleModels[0]
    $sampleEffort = $sampleModel.efforts[-1].value
    Set-RoleSelection $sample @{ model = $sampleModel.value; effort = $sampleEffort }
    Invoke-Button $ui.SaveButton
    $saved = $script:panelResult
    Assert-Panel ($saved.action -ceq 'save' -and $saved.model -ceq $config.current.model -and
        $saved.executeChoice.model -ceq $config.executeChoice.model -and
        $saved.roleChoices.advisor.model -ceq $sampleModel.value -and $saved.roleChoices.advisor.effort -ceq $sampleEffort) '角色设置独立保存'
    foreach ($id in @('explorer','librarian','tester')) {
        $expected = $config.roleChoices.$id
        $actual = $saved.roleChoices[$id]
        Assert-Panel ($actual.model -ceq $expected.model -and $actual.effort -ceq $expected.effort) "保留角色 $id 的选择"
    }
    Set-RoleSelection $sample $config.roleChoices.advisor
    $script:panelResult = @{ action = 'cancel' }
}

function Invoke-ProfileSelfTest {
    if ($PreviewPath) { Save-PanelPreview $PreviewPath }
    Assert-Panel ($window.Title -ceq $window.Resources['Loc.Title'] -and -not $window.IsVisible) '双模型面板离屏启动'
    Assert-Panel ($ui.ExecuteCard.Visibility -eq 'Visible' -and $ui.AutomationCard.Visibility -eq 'Visible') '执行与自动化设置可见'
    Assert-Panel ($ui.AutoExecute.IsChecked -eq $config.autoExecute -and
        $ui.QuotaRouting.IsChecked -eq $config.quotaRouting -and
        $ui.ReserveSlider.Value -eq $config.reservePercent) '自动化设置回显'
    Assert-Panel ($ui.SaveButton.IsDefault -and $ui.CancelButton.IsCancel) 'Enter 和 Esc 操作'
    $other = if ($initialLanguage -ceq 'en') { 'zh-CN' } else { 'en' }
    Assert-Panel ($ui.LanguageBox.SelectedValue -ceq $initialLanguage -and -not $ui.developer.IsEnabled) '初始语言和只读限制'
    $ui.LanguageBox.SelectedValue = $other
    Assert-Panel ($script:language -ceq $other -and $ui.SaveButton.Content -ceq $window.Resources['Loc.Save']) '切换语言并更新按钮'
    Assert-Panel ($ui.EffortBox.SelectedItem.Content -ceq $window.Resources['Loc.'+$config.current.effort]) '推理强度显示'
    Invoke-Button $ui.SaveButton
    $languageSave = $script:panelResult
    Assert-Panel ($languageSave.language -ceq $other) '保存界面语言'
    Invoke-Button $ui.CancelButton
    $ui.LanguageBox.SelectedValue = $initialLanguage
    Assert-Panel ($window.Title -ceq $window.Resources['Loc.Title']) '恢复界面语言'
    if ($roleInput) { Invoke-RoleSelfTest }

    if ($null -ne $config.rollout) {
        $expected = @('legacy','shadow','dynamic')[$ui.Rollout.SelectedIndex]
        Assert-Panel ($expected -ceq $config.rollout) '分流策略回显'
        foreach ($id in @('explorer','librarian','tester','fixer','developer')) {
            Assert-Panel ($ui[$id].IsChecked -eq [bool]($config.enabledRoles -contains $id)) '角色分流回显'
        }
    }
    foreach ($row in $rows) {
        Assert-Panel ($row.Model.SelectedValue -ceq $row.Current.model -and
            $row.Effort.SelectedValue -ceq $row.Current.effort) '模型和强度回显'
    }
    foreach ($row in $rows) {
        foreach ($model in $config.models) {
            $row.Model.SelectedValue = $model.value
            $actualEfforts = @($row.Effort.Items | ForEach-Object { $_.Tag })
            $expectedEfforts = @($model.efforts | ForEach-Object { $_.value })
            Assert-Panel (($actualEfforts -join ',') -ceq ($expectedEfforts -join ',')) "模型 $($model.value) 的推理强度"
            foreach ($effort in $model.efforts) {
                $row.Effort.SelectedValue = $effort.value
                Assert-Panel ($row.Effort.SelectedValue -ceq $effort.value) "选择推理强度 $($effort.value)"
            }
        }
    }
    $consultClaude = $config.models | Where-Object { $_.value -cmatch '^claude-' -and $_.value -cne $config.current.model } | Select-Object -First 1
    $executeClaude = $config.models | Where-Object { $_.value -cmatch '^claude-' -and $_.value -cne $config.executeChoice.model } | Select-Object -Last 1
    Assert-Panel ($null -ne $consultClaude -and $null -ne $executeClaude) 'Claude 自检数据'
    $consultRow.Model.SelectedValue = $consultClaude.value
    $consultRow.Effort.SelectedValue = $consultClaude.efforts[0].value
    $executeRow.Model.SelectedValue = $executeClaude.value
    $executeRow.Effort.SelectedValue = $executeClaude.efforts[0].value

    $ui.AutoExecute.IsChecked = $true
    $ui.QuotaRouting.IsChecked = $false
    Assert-Panel (-not $ui.ReserveSlider.IsEnabled) '关闭调度时停用预留比例控件'
    $ui.QuotaRouting.IsChecked = $true
    Assert-Panel ($ui.ReserveSlider.IsEnabled) '重新开启调度时恢复控件'
    $ui.ReserveSlider.Value = 40
    Assert-Panel ($ui.ReserveValue.Text -ceq '40%') '预留比例即时显示'
    Assert-Panel ($ui.ThirdPartyPanel.Visibility -eq 'Visible' -and $consultRow.Confirm.Visibility -eq 'Visible' -and
        $executeRow.Confirm.Visibility -eq 'Visible') '分别提示咨询和执行的 Claude 选择'
    Invoke-Button $ui.SaveButton
    Assert-Panel ($script:panelResult.action -ceq 'cancel' -and $ui.ErrorPanel.Visibility -eq 'Visible') '拦截未确认的咨询模型'
    $ui.LanguageBox.SelectedValue = $other
    Assert-Panel ($ui.ErrorText.Text -ceq $window.Resources['Loc.ConfirmFirst'] -and -not $consultRow.Confirm.IsChecked) '切换语言保留确认边界'
    $consultRow.Confirm.IsChecked = $true
    $ui.LanguageBox.SelectedValue = $initialLanguage
    Assert-Panel ($consultRow.Confirm.IsChecked -and -not $executeRow.Confirm.IsChecked) '仅保留用户已有的勾选'
    Invoke-Button $ui.SaveButton
    Assert-Panel ($script:panelResult.action -ceq 'cancel' -and $ui.ErrorPanel.Visibility -eq 'Visible') '拦截未确认的执行模型'
    $executeRow.Confirm.IsChecked = $true
    Invoke-Button $ui.SaveButton
    $claudeSave = $script:panelResult
    Assert-Panel ($claudeSave.action -ceq 'save' -and $claudeSave.model -ceq $consultClaude.value -and
        $claudeSave.executeChoice.model -ceq $executeClaude.value -and $claudeSave.reservePercent -eq 40) '保存两份选择和预留比例'

    Invoke-Button $ui.ResetButton
    Assert-Panel ($ui.ThirdPartyPanel.Visibility -eq 'Collapsed' -and -not $consultRow.Confirm.IsChecked -and
        -not $executeRow.Confirm.IsChecked -and $script:panelResult -eq $claudeSave) '恢复默认清除确认并等待保存'
    Invoke-Button $ui.SaveButton
    $defaultSave = $script:panelResult
    Assert-Panel ($defaultSave.action -ceq 'save' -and $defaultSave.model -ceq $config.defaults.model -and
        $defaultSave.executeChoice.model -ceq $config.executeDefaults.model) '保存双模型默认选择'
    if ($roleInput) {
        Assert-Panel ($defaultSave.roleChoices.Count -eq 0) '恢复默认会清除角色覆盖'
        Assert-Panel ($roleControls.editor.Status.Text -like '*公开短稿*' -and
            $roleControls.developer.Status.Text -like '*未启用*') '受限角色状态跟随基线'
    }
    Invoke-Button $ui.CancelButton
    Assert-Panel ($script:panelResult.action -ceq 'cancel' -and -not $window.IsVisible) '离屏取消'


    $selfTestResult = [ordered]@{
        selfTest = 'pass'
        title = $window.Title
        models = @($config.models | ForEach-Object { $_.value })
        thirdPartySave = $claudeSave
        defaultSave = $defaultSave
        cancel = $script:panelResult
    }
    Assert-Panel ($defaultSave.language -ceq 'zh-CN') '默认简体中文'
    $selfTestResult.languageSave = $languageSave
    if ($roleInput) { $selfTestResult.roleTest = 'pass' }
    Write-PanelResult $selfTestResult
}

try {
    if ($PreviewPath -and -not $SelfTest) { throw '预览图仅可在自检模式生成。' }
    if ([Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA') { throw '设置面板需要 STA 模式。' }
    $config = Read-PanelInput
    $strings = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'PanelStrings.json'), [Text.UTF8Encoding]::new($false,$true)) | ConvertFrom-Json
    $initialLanguage = if ($config.language -ceq 'en') { 'en' } else { 'zh-CN' }
    if (-not (Test-Choice $config.defaults)) { throw '默认模型或推理强度不在可用目录中。' }
    $currentAvailable = Test-Choice $config.current
    $legacyInput = $null -eq $config.PSObject.Properties['executeChoice']
    $roleInput = -not $legacyInput -and $null -ne $config.PSObject.Properties['roleRows']
    if (-not $legacyInput) {
        if (-not (Test-Choice $config.executeDefaults)) { throw '默认执行模型或推理强度不在可用目录中。' }
        if (-not (Test-AutomationOptions $config) -or -not (Test-AutomationOptions $config.automationDefaults)) {
            throw '自动执行、配额调度或预留比例设置无效。'
        }
    }

    Add-Type -AssemblyName PresentationFramework
    $xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="{DynamicResource Loc.ConsultTitle}" Language="zh-CN" Width="640" MinWidth="464"
        SizeToContent="Height" ResizeMode="CanMinimize" WindowStartupLocation="CenterScreen"
        UseLayoutRounding="True" SnapsToDevicePixels="True"
        Background="#F2F5F9" FontFamily="Segoe UI, Microsoft YaHei UI" FontSize="14">
  <Window.Resources>
    <SolidColorBrush x:Key="Text" Color="#162538"/>
    <SolidColorBrush x:Key="Muted" Color="#4B5E74"/>
    <SolidColorBrush x:Key="Line" Color="#D4DDE9"/>
    <SolidColorBrush x:Key="Primary" Color="#1F50AA"/>
    <Style TargetType="{x:Type TextBlock}">
      <Setter Property="Foreground" Value="{StaticResource Text}"/>
      <Setter Property="TextWrapping" Value="Wrap"/>
    </Style>
    <Style TargetType="{x:Type Label}">
      <Setter Property="Foreground" Value="{StaticResource Text}"/>
      <Setter Property="Padding" Value="0,0,0,7"/>
      <Setter Property="FontWeight" Value="SemiBold"/>
    </Style>
    <Style TargetType="{x:Type ComboBox}">
      <Setter Property="MinHeight" Value="38"/>
      <Setter Property="Padding" Value="10,5"/>
      <Setter Property="Foreground" Value="{StaticResource Text}"/>
      <Setter Property="Background" Value="White"/>
      <Setter Property="BorderBrush" Value="#8295AE"/>
      <Setter Property="VerticalContentAlignment" Value="Center"/>
      <Setter Property="SelectedValuePath" Value="Tag"/>
    </Style>
    <Style TargetType="{x:Type ComboBoxItem}">
      <Setter Property="MinHeight" Value="30"/>
      <Setter Property="Padding" Value="10,5"/>
    </Style>
    <Style x:Key="ActionButton" TargetType="{x:Type Button}">
      <Setter Property="Foreground" Value="{StaticResource Text}"/>
      <Setter Property="Background" Value="White"/>
      <Setter Property="BorderBrush" Value="#8295AE"/>
      <Setter Property="BorderThickness" Value="1"/>
      <Setter Property="Padding" Value="15,8"/>
      <Setter Property="MinHeight" Value="38"/>
      <Setter Property="MinWidth" Value="84"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="{x:Type Button}">
            <Border x:Name="Surface" Background="{TemplateBinding Background}" CornerRadius="5"
                    Padding="{TemplateBinding Padding}" BorderBrush="{TemplateBinding BorderBrush}"
                    BorderThickness="{TemplateBinding BorderThickness}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center" RecognizesAccessKey="True"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="Surface" Property="Opacity" Value="0.83"/>
              </Trigger>
              <Trigger Property="IsPressed" Value="True">
                <Setter TargetName="Surface" Property="Opacity" Value="0.72"/>
              </Trigger>
              <Trigger Property="IsKeyboardFocused" Value="True">
                <Setter TargetName="Surface" Property="BorderThickness" Value="2"/>
              </Trigger>
              <Trigger Property="IsEnabled" Value="False">
                <Setter TargetName="Surface" Property="Opacity" Value="0.5"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="PrimaryAction" TargetType="{x:Type Button}" BasedOn="{StaticResource ActionButton}">
      <Setter Property="Background" Value="{StaticResource Primary}"/>
      <Setter Property="Foreground" Value="White"/>
      <Setter Property="BorderBrush" Value="#112D66"/>
      <Setter Property="FontWeight" Value="SemiBold"/>
    </Style>
  </Window.Resources>
  <DockPanel x:Name="PanelRoot" LastChildFill="True" Background="#F2F5F9" KeyboardNavigation.TabNavigation="Cycle">
    <Border DockPanel.Dock="Bottom" BorderBrush="{StaticResource Line}" BorderThickness="0,1,0,0"
            Padding="28,16" Background="White">
      <Grid>
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width="*"/>
          <ColumnDefinition Width="Auto"/>
        </Grid.ColumnDefinitions>
        <Button x:Name="ResetButton" HorizontalAlignment="Left" Content="{DynamicResource Loc.Reset}" TabIndex="20"
                AutomationProperties.Name="{DynamicResource Loc.ResetName}" Style="{StaticResource ActionButton}"/>
        <StackPanel Grid.Column="1" Orientation="Horizontal">
          <Button x:Name="CancelButton" Content="{DynamicResource Loc.Cancel}" TabIndex="21" IsCancel="True" Margin="0,0,8,0"
                  Style="{StaticResource ActionButton}"/>
          <Button x:Name="SaveButton" Content="{DynamicResource Loc.Save}" TabIndex="22" IsDefault="True"
                  AutomationProperties.Name="{DynamicResource Loc.SaveName}" Style="{StaticResource PrimaryAction}"/>
        </StackPanel>
      </Grid>
    </Border>
    <ScrollViewer VerticalScrollBarVisibility="Auto" Focusable="False">
      <StackPanel Margin="28,23,28,23">
        <Border Background="#173052" Padding="19,16,19,17" CornerRadius="8" Margin="0,0,0,16">
          <StackPanel>
            <DockPanel LastChildFill="True">
                      <ComboBox x:Name="LanguageBox" Width="122" MinHeight="32" DockPanel.Dock="Right"
                                AutomationProperties.Name="{DynamicResource Loc.Language}" TabIndex="17"
                                Margin="10,0,0,0" VerticalAlignment="Center">
                        <ComboBoxItem Content="简体中文" Tag="zh-CN"/>
                        <ComboBoxItem Content="English" Tag="en"/>
                      </ComboBox>
                      <TextBlock x:Name="PanelTitle" Text="{DynamicResource Loc.ConsultTitle}" Foreground="White" FontSize="24" FontWeight="SemiBold" VerticalAlignment="Center"/>
                    </DockPanel>
            <TextBlock x:Name="PanelDescription" Text="{DynamicResource Loc.ConsultNote}" Foreground="#E1EBFA" FontSize="13" Margin="0,5,0,0"/>
          </StackPanel>
        </Border>
        <Border Padding="18,15,18,16" Background="White" BorderBrush="{StaticResource Line}"
                BorderThickness="1" CornerRadius="8" Margin="0,0,0,12">
          <StackPanel>
          <TextBlock x:Name="ConsultHeading" Text="{DynamicResource Loc.Consult}" FontSize="16" FontWeight="SemiBold" Margin="0,0,0,9" Visibility="Collapsed"/>
          <Grid>
            <Grid.ColumnDefinitions>
              <ColumnDefinition Width="3*"/>
              <ColumnDefinition Width="16"/>
              <ColumnDefinition Width="2*"/>
            </Grid.ColumnDefinitions>
            <StackPanel>
              <Label Content="{DynamicResource Loc.ModelLabel}" Target="{Binding ElementName=ModelBox}"/>
              <ComboBox x:Name="ModelBox" TabIndex="0" AutomationProperties.Name="{DynamicResource Loc.ConsultModel}"/>
            </StackPanel>
            <StackPanel Grid.Column="2">
              <Label Content="{DynamicResource Loc.EffortLabel}" Target="{Binding ElementName=EffortBox}"/>
              <ComboBox x:Name="EffortBox" TabIndex="1" AutomationProperties.Name="{DynamicResource Loc.ConsultEffort}"/>
            </StackPanel>
          </Grid>
          <Grid x:Name="ExecuteCard" Margin="0,14,0,0" Visibility="Collapsed">
            <Grid.RowDefinitions>
              <RowDefinition Height="Auto"/>
              <RowDefinition Height="Auto"/>
            </Grid.RowDefinitions>
            <Grid.ColumnDefinitions>
              <ColumnDefinition Width="3*"/>
              <ColumnDefinition Width="16"/>
              <ColumnDefinition Width="2*"/>
            </Grid.ColumnDefinitions>
            <TextBlock Grid.ColumnSpan="3" Text="{DynamicResource Loc.Execute}" FontSize="16" FontWeight="SemiBold" Margin="0,0,0,9"/>
            <StackPanel Grid.Row="1">
              <Label Content="{DynamicResource Loc.TaskModelLabel}" Target="{Binding ElementName=ExecuteModelBox}"/>
              <ComboBox x:Name="ExecuteModelBox" TabIndex="2" AutomationProperties.Name="{DynamicResource Loc.TaskModel}"/>
            </StackPanel>
            <StackPanel Grid.Row="1" Grid.Column="2">
              <Label Content="{DynamicResource Loc.TaskEffortLabel}" Target="{Binding ElementName=ExecuteEffortBox}"/>
              <ComboBox x:Name="ExecuteEffortBox" TabIndex="3" AutomationProperties.Name="{DynamicResource Loc.TaskEffort}"/>
            </StackPanel>
          </Grid>
          </StackPanel>
        </Border>
        <Border x:Name="LegacyPreview" Padding="17,13,17,14" Background="#E9F0FF" BorderBrush="#B8CBF2" BorderThickness="1"
                CornerRadius="8">
          <StackPanel>
            <TextBlock Text="{DynamicResource Loc.Preview}" FontSize="12" FontWeight="SemiBold" Foreground="#2D4D85"/>
            <TextBlock x:Name="ChoiceText" FontSize="18" FontWeight="SemiBold" Margin="0,3,0,0"/>
          </StackPanel>
        </Border>
        <Border x:Name="RoleCard" Padding="18,15,18,12" Background="White" BorderBrush="{StaticResource Line}"
                BorderThickness="1" CornerRadius="8" Margin="0,0,0,12" Visibility="Collapsed">
          <StackPanel>
            <TextBlock Text="{DynamicResource Loc.Roles}" FontSize="16" FontWeight="SemiBold"/>
            <TextBlock Text="{DynamicResource Loc.RoleHint}"
                       Foreground="{StaticResource Muted}" FontSize="13" Margin="0,4,0,11"/>
            <StackPanel x:Name="RoleList"/>
          </StackPanel>
        </Border>
        <Border x:Name="AutomationCard" Padding="18,15,18,16" Background="White" BorderBrush="{StaticResource Line}"
                BorderThickness="1" CornerRadius="8" Visibility="Collapsed">
          <StackPanel>
            <CheckBox x:Name="AutoExecute" TabIndex="12" FontWeight="SemiBold" Content="{DynamicResource Loc.Auto}"/>
            <TextBlock Text="{DynamicResource Loc.AutoHint}"
                       Foreground="{StaticResource Muted}" FontSize="13" Margin="0,4,0,12"/>
            <CheckBox x:Name="QuotaRouting" TabIndex="13" FontWeight="SemiBold" Content="{DynamicResource Loc.Quota}"/>
            <TextBlock Text="{DynamicResource Loc.QuotaHint}"
                       Foreground="{StaticResource Muted}" FontSize="13" Margin="0,4,0,10"/>
            <Grid>
              <Grid.ColumnDefinitions>
                <ColumnDefinition Width="Auto"/>
                <ColumnDefinition Width="*"/>
                <ColumnDefinition Width="40"/>
              </Grid.ColumnDefinitions>
              <Label Content="{DynamicResource Loc.Reserve}" Target="{Binding ElementName=ReserveSlider}"
                     VerticalAlignment="Center" Padding="0"/>
              <Slider x:Name="ReserveSlider" Grid.Column="1" Margin="12,0" VerticalAlignment="Center" TabIndex="14"
                      Minimum="10" Maximum="40" IsSnapToTickEnabled="True" TickFrequency="1"
                      SmallChange="1" LargeChange="5" AutomationProperties.Name="{DynamicResource Loc.ReserveName}"/>
              <TextBlock x:Name="ReserveValue" Grid.Column="2" VerticalAlignment="Center"
                         TextAlignment="Right" FontWeight="SemiBold"/>
            </Grid>
            <Expander Header="{DynamicResource Loc.Policy}" Margin="0,10,0,0">
              <StackPanel Margin="0,6,0,0">
                <ComboBox x:Name="Rollout" SelectedIndex="0" AutomationProperties.Name="{DynamicResource Loc.PolicyName}">
                  <ComboBoxItem Content="{DynamicResource Loc.Legacy}"/>
                  <ComboBoxItem Content="{DynamicResource Loc.Shadow}"/>
                  <ComboBoxItem Content="{DynamicResource Loc.Dynamic}"/>
                </ComboBox>
                <WrapPanel Margin="0,6,0,0">
                  <CheckBox x:Name="explorer" Content="{DynamicResource Loc.explorer}" Margin="0,2,14,2"/>
                  <CheckBox x:Name="librarian" Content="{DynamicResource Loc.librarian}" Margin="0,2,14,2"/>
                  <CheckBox x:Name="tester" Content="{DynamicResource Loc.tester}" Margin="0,2,14,2"/>
                  <CheckBox x:Name="fixer" Content="{DynamicResource Loc.fixer}" Margin="0,2,14,2"/>
                  <CheckBox x:Name="developer" Content="{DynamicResource Loc.developer}" Margin="0,2,0,2"/>
                </WrapPanel>
                <TextBlock TextWrapping="Wrap" Foreground="{StaticResource Muted}" FontSize="13"
                           Text="{DynamicResource Loc.PolicyNote}"/>
              </StackPanel>
            </Expander>
          </StackPanel>
        </Border>
        <Border x:Name="ThirdPartyPanel" Margin="0,10,0,0" Padding="16,12" CornerRadius="8"
                Background="#FFF4DF" BorderBrush="#D7B571" BorderThickness="1" Visibility="Collapsed">
          <StackPanel>
            <TextBlock Text="{DynamicResource Loc.Provider}" Foreground="#634013" FontWeight="SemiBold" Margin="0,0,0,4"/>
            <TextBlock Text="{DynamicResource Loc.ProviderNote}"
                       Foreground="#634013" FontSize="13"/>
            <CheckBox x:Name="ConfirmThirdParty" Content="{DynamicResource Loc.ConfirmConsult}"
                      Foreground="#634013" Margin="0,8,0,0" TabIndex="15" Visibility="Collapsed"/>
            <CheckBox x:Name="ConfirmExecuteThirdParty" Content="{DynamicResource Loc.ConfirmTask}"
                      Foreground="#634013" Margin="0,8,0,0" TabIndex="16" Visibility="Collapsed"/>
          </StackPanel>
        </Border>
        <Border x:Name="ErrorPanel" Margin="0,10,0,0" Padding="16,10" CornerRadius="6"
                Background="#FFF0EE" BorderBrush="#E5ABAA" BorderThickness="1" Visibility="Collapsed">
          <TextBlock x:Name="ErrorText" Foreground="#8F292C" AutomationProperties.LiveSetting="Assertive"/>
        </Border>
      </StackPanel>
    </ScrollViewer>
  </DockPanel>
</Window>
"@
    $window = [Windows.Markup.XamlReader]::Parse($xaml)
    $ui = @{}
    foreach ($name in @('LanguageBox', 'PanelRoot', 'PanelTitle', 'PanelDescription', 'ConsultHeading', 'ModelBox', 'EffortBox',
        'ExecuteCard', 'ExecuteModelBox', 'ExecuteEffortBox', 'LegacyPreview', 'ChoiceText', 'RoleCard', 'RoleList', 'AutomationCard',
        'Rollout', 'explorer', 'librarian', 'tester', 'fixer', 'developer', 'AutoExecute', 'QuotaRouting', 'ReserveSlider', 'ReserveValue', 'ThirdPartyPanel', 'ConfirmThirdParty',
        'ConfirmExecuteThirdParty', 'ErrorPanel', 'ErrorText', 'ResetButton', 'CancelButton', 'SaveButton')) {
        $ui[$name] = $window.FindName($name)
    }

    $consultRow = [pscustomobject]@{
        Model = $ui.ModelBox; Effort = $ui.EffortBox; Confirm = $ui.ConfirmThirdParty
        Current = $config.current; Default = $config.defaults
    }
    $executeRow = $null
    $rows = @($consultRow)
    if (-not $legacyInput) {
        $window.SetResourceReference([Windows.Window]::TitleProperty, 'Loc.Title')
        $ui.PanelTitle.SetResourceReference([Windows.Controls.TextBlock]::TextProperty, 'Loc.Title')
        $ui.PanelDescription.SetResourceReference([Windows.Controls.TextBlock]::TextProperty, 'Loc.Scope')
        $ui.ConsultHeading.Visibility = 'Visible'
        $ui.ExecuteCard.Visibility = 'Visible'
        $ui.LegacyPreview.Visibility = 'Collapsed'
        $ui.AutomationCard.Visibility = 'Visible'
        $executeRow = [pscustomobject]@{
            Model = $ui.ExecuteModelBox; Effort = $ui.ExecuteEffortBox; Confirm = $ui.ConfirmExecuteThirdParty
            Current = $config.executeChoice; Default = $config.executeDefaults
        }
        $rows += $executeRow
    }

    $roleControls = @{}
    $ui.LanguageBox.SelectedValue = $initialLanguage
    Set-PanelLanguage $initialLanguage
    if ($roleInput) {
        $ui.RoleCard.Visibility = 'Visible'
        Initialize-RoleControls
        $ui.developer.Add_Checked({ Update-RoleRestrictions })
        $ui.developer.Add_Unchecked({ Update-RoleRestrictions })
    }

    $script:panelResult = @{ action = 'cancel' }
    foreach ($row in $rows) {
        foreach ($model in $config.models) {
            Add-ChoiceItem $row.Model $model
        }
        $row.Model.Tag = $row
        $row.Model.Add_SelectionChanged({
            param($sender, $eventArgs)
            if (-not $script:updating) {
                $changedRow = $sender.Tag
                $preferred = if ($sender.SelectedItem.Tag -ceq $changedRow.Current.model) { $changedRow.Current.effort }
                Set-ModelEfforts $changedRow $preferred
            }
        })
        $row.Effort.Add_SelectionChanged({
            if (-not $script:updating) {
                Update-SelectionPreview
                Set-SelectionError ''
            }
        })
        $row.Confirm.Add_Checked({ Set-SelectionError '' })
    }
    if (-not $legacyInput) {
        $autoExecuteChanged = {
            $executeRow.Confirm.IsChecked = $false
            Update-SelectionPreview
            Set-SelectionError ''
        }
        $ui.AutoExecute.Add_Checked($autoExecuteChanged)
        $ui.AutoExecute.Add_Unchecked($autoExecuteChanged)
        $ui.QuotaRouting.Add_Checked({ Update-AutomationControls })
        $ui.QuotaRouting.Add_Unchecked({ Update-AutomationControls })
        $ui.ReserveSlider.Add_ValueChanged({ Update-AutomationControls })
        Set-AutomationControls $config
    }
    $ui.ResetButton.Add_Click({
        $ui.LanguageBox.SelectedValue = 'zh-CN'
        foreach ($row in $rows) { Set-PanelChoice $row $row.Default }
        if (-not $legacyInput) { Set-AutomationControls $config.automationDefaults }
        if ($roleInput) {
            foreach ($role in $config.roleRows) {
                if ($role.editable) { Set-RoleSelection $roleControls[$role.id] $null }
            }
        }
    })
    $ui.CancelButton.Add_Click({ Complete-Panel @{ action = 'cancel' } })
    $ui.SaveButton.Add_Click({
        if (-not $ui.SaveButton.IsEnabled) { return }
        foreach ($row in $rows) {
            if ($row.Confirm.Visibility -eq 'Visible' -and -not $row.Confirm.IsChecked) {
                Set-SelectionError 'ConfirmFirst'
                if ($window.IsVisible) { [void]$row.Confirm.Focus() }
                return
            }
        }
        $result = Get-RowChoice $consultRow
        $result.action = 'save'
        if (-not $legacyInput) { $result.language = $script:language }
        if (-not $legacyInput) {
            $result.executeChoice = Get-RowChoice $executeRow
            $result.autoExecute = [bool]$ui.AutoExecute.IsChecked
            $result.quotaRouting = [bool]$ui.QuotaRouting.IsChecked
            $result.reservePercent = [int]$ui.ReserveSlider.Value
            if ($null -ne $config.rollout) {
                $result.rollout = @('legacy','shadow','dynamic')[$ui.Rollout.SelectedIndex]
                $result.enabledRoles = @('explorer','librarian','tester','fixer','developer' | Where-Object { $ui[$_].IsChecked })
            }
            if ($roleInput) { $result.roleChoices = Get-PanelRoleChoices }
            $result.confirmConsultClaude = [bool]$consultRow.Confirm.IsChecked
            $result.confirmExecuteClaude = [bool]$executeRow.Confirm.IsChecked
        }
        Complete-Panel $result
    })
    $window.Add_ContentRendered({ [void]$ui.ModelBox.Focus() })

    $initialChoice = if ($currentAvailable) { $config.current } else { $config.defaults }
    Set-PanelChoice $consultRow $initialChoice
    $executeAvailable = $true
    if (-not $legacyInput) {
        $executeAvailable = Test-Choice $config.executeChoice
        $initialExecute = if ($executeAvailable) { $config.executeChoice } else { $config.executeDefaults }
        Set-PanelChoice $executeRow $initialExecute
        Set-AutomationControls $config
        Update-SelectionPreview
    }
    if (-not $currentAvailable -or -not $executeAvailable) {
        Set-SelectionError 'Fallback'
    }

    $script:readyForLanguage = $true
    Set-PanelLanguage $initialLanguage
    $ui.LanguageBox.Add_SelectionChanged({
        param($sender,$eventArgs)
        # SelectionChanged can fire before SelectedValue reflects the new item.
        if ($eventArgs.AddedItems.Count) { Set-PanelLanguage $eventArgs.AddedItems[0].Tag }
    })
    if ($SelfTest) {
        if ($legacyInput) { Invoke-PanelSelfTest } else { Invoke-ProfileSelfTest }
    } else {
        $workArea = [Windows.SystemParameters]::WorkArea
        $window.MaxHeight = [Math]::Max(180, $workArea.Height - 16)
        $availableWidth = [Math]::Max(320, $workArea.Width - 16)
        $window.MinWidth = [Math]::Min($window.MinWidth, $availableWidth)
        $window.Width = [Math]::Min($window.Width, $availableWidth)
        [void]$window.ShowDialog()
        Write-PanelResult $script:panelResult
    }
}
catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
