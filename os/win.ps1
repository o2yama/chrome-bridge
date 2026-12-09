# ASCII only: PowerShell 5.1 misreads UTF-8 without a BOM. Japanese messages are written as \uXXXX.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Web.Extensions
Add-Type -Namespace ChromeBridge -Name User32 -MemberDefinition @'
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
[DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageTimeoutW")] public static extern IntPtr SetText(IntPtr window, uint message, IntPtr wParam, string lParam, uint flags, uint timeout, out IntPtr result);
[DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageTimeoutW")] public static extern IntPtr GetText(IntPtr window, uint message, IntPtr wParam, System.Text.StringBuilder lParam, uint flags, uint timeout, out IntPtr result);
'@

$User32 = [ChromeBridge.User32]
$AE = [System.Windows.Automation.AutomationElement]
$CT = [System.Windows.Automation.ControlType]
$VP = [System.Windows.Automation.ValuePattern]
$TP = [System.Windows.Automation.TogglePattern]
$Walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$Serializer = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$Serializer.MaxJsonLength = [int]::MaxValue
$Sha = [System.Security.Cryptography.SHA1]::Create()
$MaxDepth = 40
$TextLimit = 120
$WM_SETTEXT = 0x000C
$WM_GETTEXT = 0x000D
$BM_CLICK = 0x00F5

$Text = @{
  # pid is invalid
  BadPid = 'pid\u304c\u4e0d\u6b63\u3067\u3059'
  # op is invalid
  BadOp = 'op\u304c\u4e0d\u6b63\u3067\u3059'
  # window index is out of range
  BadWindow = 'window\u306e\u756a\u53f7\u304c\u7bc4\u56f2\u5916\u3067\u3059'
  # ref is malformed
  BadRef = 'ref\u304c\u4e0d\u6b63\u3067\u3059'
  # ref element not found; take the tree again
  Stale = 'ref\u306e\u8981\u7d20\u304c\u898b\u3064\u304b\u308a\u307e\u305b\u3093\u3002tree\u3092\u53d6\u308a\u76f4\u3057\u3066\u304f\u3060\u3055\u3044'
  # this element cannot be pressed
  NoPress = '\u3053\u306e\u8981\u7d20\u306f\u62bc\u305b\u307e\u305b\u3093'
  # failed to press the element
  PressFailed = '\u8981\u7d20\u3092\u62bc\u305b\u307e\u305b\u3093'
  # this element cannot be selected
  NoSelect = '\u3053\u306e\u8981\u7d20\u306f\u9078\u629e\u3067\u304d\u307e\u305b\u3093'
  # failed to select the element
  SelectFailed = '\u8981\u7d20\u3092\u9078\u629e\u3067\u304d\u307e\u305b\u3093'
  # text is invalid
  BadText = 'text\u304c\u4e0d\u6b63\u3067\u3059'
  # this element does not accept a value
  NoValue = '\u3053\u306e\u8981\u7d20\u306b\u306f\u5024\u3092\u8a2d\u5b9a\u3067\u304d\u307e\u305b\u3093'
  # failed to set the value
  ValueFailed = '\u5024\u3092\u8a2d\u5b9a\u3067\u304d\u307e\u305b\u3093'
  # action or token is invalid
  BadToken = 'action\u304btoken\u304c\u4e0d\u6b63\u3067\u3059'
  # cannot read the desktop elements
  NoDesktop = '\u30c7\u30b9\u30af\u30c8\u30c3\u30d7\u306e\u8981\u7d20\u3092\u8aad\u3081\u307e\u305b\u3093'
  # run on the logged-on desktop (session 0 such as SSH sees an empty UI Automation tree)
  NoDesktopHint = '\u30ed\u30b0\u30aa\u30f3\u4e2d\u306e\u30c7\u30b9\u30af\u30c8\u30c3\u30d7\u3067\u5b9f\u884c\u3057\u3066\u304f\u3060\u3055\u3044\uff08SSH\u306a\u3069\u30bb\u30c3\u30b7\u30e7\u30f30\u304b\u3089\u306f\u3001UI Automation\u306e\u6728\u304c\u7a7a\u306b\u306a\u308a\u307e\u3059\uff09'
  # the OS driver failed
  Failed = 'OS\u30c9\u30e9\u30a4\u30d0\u304c\u5931\u6557\u3057\u307e\u3057\u305f'
}

function Get-Text([string]$key) { [regex]::Unescape($Text[$key]) }

function Fail([string]$code, [string]$key, $detail) {
  if ($null -eq $detail) { $detail = @{} }
  $message = Get-Text $key
  $failure = New-Object System.Exception $message
  $failure.Data['bridge'] = [ordered]@{ code = $code; message = $message; detail = $detail }
  throw $failure
}

# Values that passed through a PowerShell pipeline are wrapped in PSObject, which JavaScriptSerializer cannot
# serialize. The structure is written here and only the string quoting is left to the serializer.
function Write-Json($builder, $value) {
  if ($null -eq $value) { [void]$builder.Append('null') }
  elseif ($value -is [string]) { [void]$builder.Append($Serializer.Serialize([string]$value)) }
  elseif ($value -is [bool]) { [void]$builder.Append($(if ($value) { 'true' } else { 'false' })) }
  elseif ($value -is [int] -or $value -is [long]) { [void]$builder.Append([string]$value) }
  elseif ($value -is [System.Collections.IDictionary]) {
    [void]$builder.Append('{')
    $first = $true
    foreach ($key in $value.Keys) {
      if (-not $first) { [void]$builder.Append(',') }
      $first = $false
      [void]$builder.Append($Serializer.Serialize([string]$key)).Append(':')
      Write-Json $builder $value[$key]
    }
    [void]$builder.Append('}')
  } else {
    [void]$builder.Append('[')
    $first = $true
    foreach ($item in $value) {
      if (-not $first) { [void]$builder.Append(',') }
      $first = $false
      Write-Json $builder $item
    }
    [void]$builder.Append(']')
  }
}

function Send($response) {
  $builder = New-Object System.Text.StringBuilder
  Write-Json $builder $response
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($builder.ToString())
  $stream = [Console]::OpenStandardOutput()
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
}

function Read-Input {
  $buffer = New-Object System.IO.MemoryStream
  [Console]::OpenStandardInput().CopyTo($buffer)
  $json = [System.Text.Encoding]::UTF8.GetString($buffer.ToArray()).TrimStart([char]0xFEFF)
  $Serializer.DeserializeObject($json)
}

$Cache = New-Object System.Windows.Automation.CacheRequest
foreach ($property in @(
    $AE::NameProperty, $AE::ControlTypeProperty, $AE::ClassNameProperty, $AE::AutomationIdProperty,
    $AE::ProcessIdProperty, $AE::NativeWindowHandleProperty, $AE::IsEnabledProperty,
    $AE::HasKeyboardFocusProperty, $AE::IsPasswordProperty,
    $AE::IsInvokePatternAvailableProperty, $AE::IsTogglePatternAvailableProperty,
    $AE::IsExpandCollapsePatternAvailableProperty, $AE::IsSelectionItemPatternAvailableProperty,
    $AE::IsValuePatternAvailableProperty, $VP::ValueProperty, $VP::IsReadOnlyProperty, $TP::ToggleStateProperty)) {
  $Cache.Add($property)
}
$PidOnly = New-Object System.Windows.Automation.CacheRequest
$PidOnly.Add($AE::ProcessIdProperty)
$PidOnly.Add($AE::ControlTypeProperty)

function First-Child($element, $request) {
  try { $Walker.GetFirstChild($element, $request) } catch [System.Windows.Automation.ElementNotAvailableException] { $null }
}

function Next-Sibling($element, $request) {
  try { $Walker.GetNextSibling($element, $request) } catch [System.Windows.Automation.ElementNotAvailableException] { $null }
}

function Test-Dialog($element) {
  $element.Cached.ControlType -eq $CT::Window -and $element.Cached.ClassName -eq '#32770'
}

function Get-Role($element) {
  $element.Cached.ControlType.ProgrammaticName -replace '^ControlType\.', ''
}

function Get-Name($element) {
  $name = [string]$element.Cached.Name
  if ($name.Length -gt $TextLimit) { $name = $name.Substring(0, $TextLimit) }
  $name
}

# Guards against pressing an element that replaced another one at the same path with the same role.
# Ancestors are mixed in so that buttons sharing one name and id (one per list item) get different values.
function Get-Checksum([string]$name, [string]$id, [string[]]$ancestors) {
  $source = $name + [char]0 + $id
  foreach ($item in $ancestors) { $source = $source + [char]0 + $item }
  $hash = $Sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($source))
  '{0:x2}{1:x2}' -f $hash[0], $hash[1]
}

# Nearest first, at most three, and only ancestors that have a name or an id.
function Add-Ancestor([string[]]$ancestors, [string]$name, [string]$id) {
  $next = New-Object System.Collections.Generic.List[string]
  if ($name -or $id) { $next.Add($name + [char]0 + $id) }
  foreach ($item in $ancestors) { if ($next.Count -lt 3) { $next.Add($item) } }
  , $next.ToArray()
}

function Get-Actions($element) {
  $actions = New-Object System.Collections.Generic.List[string]
  $cached = $element.Cached
  if ($element.GetCachedPropertyValue($AE::IsInvokePatternAvailableProperty)) { $actions.Add('Invoke') }
  if ($element.GetCachedPropertyValue($AE::IsTogglePatternAvailableProperty)) { $actions.Add('Toggle') }
  if ($element.GetCachedPropertyValue($AE::IsExpandCollapsePatternAvailableProperty)) { $actions.Add('ExpandCollapse') }
  if ($element.GetCachedPropertyValue($AE::IsSelectionItemPatternAvailableProperty)) { $actions.Add('SelectionItem') }
  $hasValue = [bool]$element.GetCachedPropertyValue($AE::IsValuePatternAvailableProperty)
  if ($hasValue) { $actions.Add('Value') }
  # Controls of the Win32 common dialogs expose no pattern at all, so they are driven by window messages.
  if ($cached.NativeWindowHandle -ne 0) {
    if ($actions.Count -eq 0 -and $cached.ClassName -eq 'Button') { $actions.Add('Click') }
    if (-not $hasValue -and $cached.ClassName -eq 'Edit') { $actions.Add('SetText') }
  }
  , $actions
}

function Get-Value($element, $actions) {
  if ($element.Cached.IsPassword) { return $null }
  if ($actions.Contains('Value')) {
    $value = [string]$element.GetCachedPropertyValue($VP::ValueProperty)
    if (-not $value -and $actions.Contains('Toggle')) { $value = [string]$element.GetCachedPropertyValue($TP::ToggleStateProperty) }
  } elseif ($actions.Contains('Toggle')) {
    $value = [string]$element.GetCachedPropertyValue($TP::ToggleStateProperty)
  } elseif ($actions.Contains('SetText')) {
    $builder = New-Object System.Text.StringBuilder 1024
    $ignored = [IntPtr]::Zero
    [void]$User32::GetText([IntPtr]$element.Cached.NativeWindowHandle, $WM_GETTEXT, [IntPtr]1024, $builder, 2, 2000, [ref]$ignored)
    $value = $builder.ToString()
  } else { return $null }
  if ($value.Length -gt $TextLimit) { $value = $value.Substring(0, $TextLimit) }
  $value
}

# The browser and its direct children only. The folder picker is a window of a child process.
function Get-AllowedPids([int]$browserPid) {
  $allowed = New-Object System.Collections.Generic.HashSet[int]
  [void]$allowed.Add($browserPid)
  foreach ($process in ([wmisearcher]"SELECT ProcessId FROM Win32_Process WHERE ParentProcessId = $browserPid").Get()) {
    [void]$allowed.Add([int]$process['ProcessId'])
  }
  , $allowed
}

# One snapshot of the desktop. Walking sibling by sibling stops without an error when any window of any
# application closes mid-walk, and the list comes back short.
function Get-TopWindows {
  $condition = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::Window)
  for ($attempt = 0; ; $attempt++) {
    $scope = $PidOnly.Activate()
    try { return , $AE::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $condition) }
    catch [System.Windows.Automation.ElementNotAvailableException] { if ($attempt -ge 2) { throw } }
    finally { $scope.Dispose() }
    Start-Sleep -Milliseconds 100
  }
}

function Get-Entries([int]$browserPid) {
  if ($null -eq (First-Child $AE::RootElement $PidOnly)) { Fail 'OS_PERMISSION' 'NoDesktop' @{ hint = (Get-Text 'NoDesktopHint') } }
  $script:Allowed = Get-AllowedPids $browserPid
  $foreground = $User32::GetForegroundWindow()
  $entries = New-Object System.Collections.Generic.List[object]
  $add = {
    param($element, [bool]$dialog, [IntPtr]$handle)
    $entries.Add(@{
        element = $element
        dialog = $dialog
        handle = $handle
        summary = [ordered]@{
          index = $entries.Count
          title = [string]$element.Cached.Name
          role = Get-Role $element
          subrole = [string]$element.Cached.ClassName
          minimized = ($handle -ne [IntPtr]::Zero -and $User32::IsIconic($handle))
          focused = ($handle -ne [IntPtr]::Zero -and $handle -eq $foreground)
        }
      })
  }
  # Windows only: helper panes of the input method come and go, and would shuffle the indexes.
  foreach ($top in (Get-TopWindows)) {
    if (-not $script:Allowed.Contains([int]$top.Cached.ProcessId)) { continue }
    $window = $top.GetUpdatedCache($Cache)
    & $add $window $false ([IntPtr]$window.Cached.NativeWindowHandle)
    $bubbles = New-Object System.Collections.Generic.List[object]
    $child = First-Child $window $Cache
    while ($null -ne $child) {
      if (Test-Dialog $child) {
        if ($script:Allowed.Contains([int]$child.Cached.ProcessId)) { & $add $child $true ([IntPtr]$child.Cached.NativeWindowHandle) }
      } else {
        # Dialogs the browser draws itself (confirm removal, add extension) are widgets under the root view.
        $widget = First-Child $child $Cache
        while ($null -ne $widget) {
          if ($widget.Cached.ClassName -eq 'Chrome_WidgetWin_1' -and $widget.Cached.NativeWindowHandle -ne 0 -and $script:Allowed.Contains([int]$widget.Cached.ProcessId)) {
            $inner = First-Child $widget $Cache
            while ($null -ne $inner -and $inner.Cached.ControlType -ne $CT::Window) { $inner = Next-Sibling $inner $Cache }
            if ($null -ne $inner) { $bubbles.Add(@($inner, [IntPtr]$widget.Cached.NativeWindowHandle)) }
          }
          $widget = Next-Sibling $widget $Cache
        }
      }
      $child = Next-Sibling $child $Cache
    }
    foreach ($bubble in $bubbles) { & $add $bubble[0] $true $bubble[1] }
  }
  , $entries
}

function Select-Window($request) {
  $entries = Get-Entries $request.pid
  $index = $request.window
  if ($index -isnot [int] -or $index -lt 0 -or $index -ge $entries.Count) {
    Fail 'BAD_ARGS' 'BadWindow' @{ window = $index; total = $entries.Count }
  }
  $script:Entries = $entries
  $entries[$index]
}

function Visit-Children($parent, [string]$prefix, [int]$depth, [bool]$inWeb, [bool]$skipDialogs, [string[]]$ancestors) {
  $child = First-Child $parent $Cache
  $index = 0
  while ($null -ne $child -and -not $script:Stop) {
    # Dialogs are listed as windows of their own. Counting them here would shift every ref when one opens or closes.
    if ($skipDialogs -and (Test-Dialog $child)) {
      $child = Next-Sibling $child $Cache
      continue
    }
    $cached = $child.Cached
    $id = [string]$cached.AutomationId
    # ControlType alone is not enough: the icon in the address bar is a Document too.
    $web = $inWeb -or ($cached.ControlType -eq $CT::Document -and $id -eq 'RootWebArea')
    if ($inWeb) { $script:WebSeen = $true }
    $elementArea = if ($web) { 'web' } else { 'native' }
    $path = if ($prefix) { "$prefix.$index" } else { "$index" }
    $role = Get-Role $child
    $name = Get-Name $child
    if (($script:Area -eq 'all' -or $script:Area -eq $elementArea) -and (-not $script:Role -or $script:Role -eq $role) -and (-not $script:Id -or $script:Id -eq $id)) {
      if (-not $script:Name -or $name.ToLowerInvariant().Contains($script:Name)) {
        $script:Total++
        if ($script:Elements.Count -lt $script:Max) {
          $actions = Get-Actions $child
          $script:Elements.Add([ordered]@{
              ref = "${path}:${role}:$(Get-Checksum $name $id $ancestors)"
              role = $role
              subrole = [string]$cached.ClassName
              id = $id
              name = $name
              value = Get-Value $child $actions
              enabled = [bool]$cached.IsEnabled
              focused = [bool]$cached.HasKeyboardFocus
              actions = $actions
              area = $elementArea
              depth = $depth
            })
        } else { $script:Stop = $true }
      }
    }
    if ($depth -lt $MaxDepth -and -not $script:Stop) { Visit-Children $child $path ($depth + 1) $web $false (Add-Ancestor $ancestors $name $id) }
    $index++
    $child = Next-Sibling $child $Cache
  }
}

function Get-Tree($request) {
  $entry = Select-Window $request
  $script:Area = if ($request.area) { [string]$request.area } else { 'all' }
  $script:Role = [string]$request.role
  $script:Name = ([string]$request.name).ToLowerInvariant()
  $script:Id = [string]$request.id
  $script:Max = if ($request.max -is [int] -and $request.max -gt 0) { $request.max } else { 300 }
  $root = Add-Ancestor @() (Get-Name $entry.element) ([string]$entry.element.Cached.AutomationId)
  $walk = {
    $script:Elements = New-Object System.Collections.Generic.List[object]
    $script:Total = 0
    $script:Stop = $false
    $script:WebSeen = $false
    Visit-Children $entry.element '' 1 $false (-not $entry.dialog) $root
  }
  & $walk
  # The first walk is what makes Chrome build the accessibility tree of the page.
  if ($script:Area -ne 'native' -and -not $entry.dialog -and -not $script:WebSeen -and -not $script:Stop) {
    Start-Sleep -Milliseconds 400
    & $walk
    if (-not $script:WebSeen -and -not $script:Stop) {
      # A page loaded while its window was fully covered stays empty until its tab is selected again.
      # With several tabs a selection could switch the page, so it is done only when there is one.
      $tabs = $entry.element.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::TabItem)))
      $pattern = $null
      if ($tabs.Count -eq 1 -and $tabs[0].TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
        $before = $User32::GetForegroundWindow()
        try { $pattern.Select() } catch {}
        [void](Restore-Foreground $before $request.pid $false)
        & $walk
      }
    }
  }
  [ordered]@{
    window = [ordered]@{ index = $entry.summary.index; title = $entry.summary.title }
    elements = $script:Elements
    total = $script:Total
    truncated = ($script:Total -gt $script:Elements.Count)
  }
}

function Resolve-Ref($request) {
  $match = [regex]::Match([string]$request.ref, '^(\d+(?:\.\d+)*):([^:]+):([0-9a-f]{4})$')
  if (-not $match.Success) { Fail 'BAD_ARGS' 'BadRef' @{ ref = $request.ref } }
  $entry = Select-Window $request
  $element = $entry.element
  $depth = 0
  $ancestors = @()
  foreach ($part in $match.Groups[1].Value.Split('.')) {
    $depth++
    $ancestors = Add-Ancestor $ancestors (Get-Name $element) ([string]$element.Cached.AutomationId)
    $wanted = 0
    $found = $null
    if ([int]::TryParse($part, [ref]$wanted)) {
      $index = 0
      $child = First-Child $element $Cache
      while ($null -ne $child) {
        if (-not ($depth -eq 1 -and -not $entry.dialog -and (Test-Dialog $child))) {
          if ($index -eq $wanted) { $found = $child; break }
          $index++
        }
        $child = Next-Sibling $child $Cache
      }
    }
    if ($null -eq $found) { Fail 'STALE_REF' 'Stale' @{ ref = $request.ref } }
    $element = $found
  }
  $role = Get-Role $element
  $name = Get-Name $element
  $same = $role -eq $match.Groups[2].Value -and (Get-Checksum $name ([string]$element.Cached.AutomationId) $ancestors) -eq $match.Groups[3].Value
  if (-not $same -or -not $script:Allowed.Contains([int]$element.Cached.ProcessId)) { Fail 'STALE_REF' 'Stale' @{ ref = $request.ref } }
  @{ element = $element; actions = (Get-Actions $element); summary = [ordered]@{ ref = $request.ref; role = $role; name = $name } }
}

# Windows lets a process take the foreground only while it holds the right to, and this process hands that right
# to the browser when it presses. A process started afterwards holds it again, so the switch is done there.
function Switch-FromNewProcess([IntPtr]$window, [int]$browserPid) {
  $start = New-Object System.Diagnostics.ProcessStartInfo 'powershell.exe', "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardInput = $true
  $start.RedirectStandardOutput = $true
  $child = [System.Diagnostics.Process]::Start($start)
  $child.StandardInput.Write("{`"op`":`"foreground`",`"action`":`"switch`",`"pid`":$browserPid,`"token`":`"$($window.ToInt64())`"}")
  $child.StandardInput.Close()
  [void]$child.StandardOutput.ReadToEnd()
  [void]$child.WaitForExit(10000)
}

function Test-BrowserWindow([IntPtr]$window) {
  $owner = [uint32]0
  [void]$User32::GetWindowThreadProcessId($window, [ref]$owner)
  $script:Allowed.Contains([int]$owner)
}

# Returns $true when a window of the browser is left in front of the window from before the action.
# A window of another application in front is the person's own switch, and is left alone.
function Restore-Foreground([IntPtr]$before, [int]$browserPid, [bool]$keepFront) {
  # The browser comes to the front a little after the action, and a dialog the action opened a little after that.
  # A dialog goes back behind as well: its default button holds the focus, and a key the person types would approve it.
  $limit = [DateTime]::UtcNow.AddMilliseconds(4000)
  $quiet = [DateTime]::UtcNow.AddMilliseconds(1000)
  $unknown = [IntPtr]::Zero
  while ([DateTime]::UtcNow -lt $quiet -and [DateTime]::UtcNow -lt $limit) {
    $now = $User32::GetForegroundWindow()
    if ($now -ne $before -and $now -ne $unknown -and -not (Test-BrowserWindow $now)) {
      # The folder picker belongs to a child process that the press has only just started.
      $script:Allowed = Get-AllowedPids $browserPid
      if (-not (Test-BrowserWindow $now)) { $unknown = $now }
    }
    if ($now -ne $before -and (Test-BrowserWindow $now)) {
      if ($keepFront -or $before -eq [IntPtr]::Zero) { return $true }
      if (-not $User32::SetForegroundWindow($before)) { Switch-FromNewProcess $before $browserPid }
      Start-Sleep -Milliseconds 50
      # The window from before is gone (a dialog that the press closed), so there is nothing to go back to.
      if ($User32::GetForegroundWindow() -eq $now) { return $true }
      $quiet = [DateTime]::UtcNow.AddMilliseconds(700)
    }
    Start-Sleep -Milliseconds 30
  }
  $now = $User32::GetForegroundWindow()
  $now -ne $before -and (Test-BrowserWindow $now)
}

function Invoke-Guarded([string]$key, $request, [scriptblock]$action) {
  try { & $action } catch {
    if ($_.Exception.Data['bridge']) { throw }
    Fail 'OS_FAILED' $key @{ cause = [string]$_.Exception.Message; ref = $request.ref }
  }
}

function Invoke-Press($request) {
  $target = Resolve-Ref $request
  $element = $target.element
  $actions = $target.actions
  $before = $User32::GetForegroundWindow()
  # A menu closes as soon as the browser loses the foreground, so an expansion is left in front.
  $keepFront = -not $actions.Contains('Invoke') -and -not $actions.Contains('Toggle') -and $actions.Contains('ExpandCollapse')
  try {
    Invoke-Guarded 'PressFailed' $request {
      if ($actions.Contains('Invoke')) { $element.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() }
      elseif ($actions.Contains('Toggle')) { $element.GetCurrentPattern($TP::Pattern).Toggle() }
      elseif ($actions.Contains('ExpandCollapse')) { $element.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern).Expand() }
      elseif ($actions.Contains('SelectionItem')) { $element.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select() }
      # Posted, not sent: a button that opens a modal dialog would not return until the dialog closes.
      elseif ($actions.Contains('Click')) { [void]$User32::PostMessage([IntPtr]$element.Cached.NativeWindowHandle, $BM_CLICK, [IntPtr]::Zero, [IntPtr]::Zero) }
      else { Fail 'BAD_ARGS' 'NoPress' @{ ref = $request.ref } }
    }
  } catch {
    # A press that failed can still have brought the browser to the front.
    [void](Restore-Foreground $before $request.pid $false)
    throw
  }
  [ordered]@{ pressed = $target.summary; foregroundChanged = [bool](Restore-Foreground $before $request.pid $keepFront) }
}

function Invoke-Select($request) {
  $target = Resolve-Ref $request
  $element = $target.element
  $actions = $target.actions
  $before = $User32::GetForegroundWindow()
  try {
    Invoke-Guarded 'SelectFailed' $request {
      if ($actions.Contains('SelectionItem')) { $element.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select() }
      else { Fail 'BAD_ARGS' 'NoSelect' @{ ref = $request.ref; role = $target.summary.role } }
    }
  } catch {
    [void](Restore-Foreground $before $request.pid $false)
    throw
  }
  [ordered]@{ selected = $target.summary; foregroundChanged = [bool](Restore-Foreground $before $request.pid $false) }
}

function Set-ElementValue($request) {
  if ($request.text -isnot [string]) { Fail 'BAD_ARGS' 'BadText' }
  $target = Resolve-Ref $request
  $element = $target.element
  $actions = $target.actions
  $before = $User32::GetForegroundWindow()
  try {
    Invoke-Guarded 'ValueFailed' $request {
      if ($actions.Contains('Value') -and -not $element.GetCachedPropertyValue($VP::IsReadOnlyProperty)) {
        $element.GetCurrentPattern($VP::Pattern).SetValue($request.text)
      } elseif ($actions.Contains('SetText')) {
        $ignored = [IntPtr]::Zero
        [void]$User32::SetText([IntPtr]$element.Cached.NativeWindowHandle, $WM_SETTEXT, [IntPtr]::Zero, $request.text, 2, 2000, [ref]$ignored)
      } else { Fail 'BAD_ARGS' 'NoValue' @{ ref = $request.ref; role = $target.summary.role } }
    }
  } finally {
    # SetValue focuses the field and brings the browser to the front, where it would swallow what the person types.
    [void](Restore-Foreground $before $request.pid $false)
  }
  [ordered]@{ set = $target.summary }
}

function Invoke-Foreground($request) {
  $action = [string]$request.action
  if ($action -eq 'get') {
    if ($null -eq (First-Child $AE::RootElement $PidOnly)) { Fail 'OS_PERMISSION' 'NoDesktop' @{ hint = (Get-Text 'NoDesktopHint') } }
    return [ordered]@{ token = [string]$User32::GetForegroundWindow().ToInt64() }
  }
  $handle = [long]0
  if (($action -ne 'restore' -and $action -ne 'switch') -or -not [long]::TryParse([string]$request.token, [ref]$handle)) { Fail 'BAD_ARGS' 'BadToken' }
  # Internal: only Switch-FromNewProcess sends this.
  if ($action -eq 'switch') { return [ordered]@{ switched = [bool]$User32::SetForegroundWindow([IntPtr]$handle) } }
  $script:Allowed = Get-AllowedPids $request.pid
  [ordered]@{ foregroundChanged = [bool](Restore-Foreground ([IntPtr]$handle) $request.pid $false) }
}

function Invoke-Request($request) {
  if ($request.pid -isnot [int] -or $request.pid -le 0) { Fail 'BAD_ARGS' 'BadPid' }
  switch ([string]$request.op) {
    'windows' {
      $windows = New-Object System.Collections.Generic.List[object]
      foreach ($entry in (Get-Entries $request.pid)) { $windows.Add($entry.summary) }
      return [ordered]@{ windows = $windows; total = $windows.Count }
    }
    'tree' { return Get-Tree $request }
    'press' { return Invoke-Press $request }
    'select' { return Invoke-Select $request }
    'setValue' { return Set-ElementValue $request }
    'foreground' { return Invoke-Foreground $request }
  }
  Fail 'BAD_ARGS' 'BadOp'
}

try {
  $response = [ordered]@{ ok = $true; result = (Invoke-Request (Read-Input)) }
} catch {
  $failure = $_.Exception.Data['bridge']
  if ($null -eq $failure) {
    $failure = [ordered]@{ code = 'OS_FAILED'; message = (Get-Text 'Failed'); detail = @{ cause = [string]$_.Exception.Message } }
  }
  $response = [ordered]@{ ok = $false; error = $failure }
}
Send $response
