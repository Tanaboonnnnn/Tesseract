# Drive real, installed WebView2/OS controls on a disposable hosted desktop.
param([Parameter(Mandatory=$true)][int]$OwnedPid,
      [Parameter(Mandatory=$true)][ValidateSet('fresh','later','precheck','prepare','commit','conflict','active','stale')][string]$Mode,
      [string]$Source,[string]$Wal)
$ErrorActionPreference='Stop'
if($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:TESSERACT_INSTALLER_SMOKE -ne '1'){throw 'Requires disposable hosted runner'}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms,System.Drawing
Add-Type -ReferencedAssemblies System,System.Windows.Forms,System.Drawing -TypeDefinition @'
using System; using System.Runtime.InteropServices;
using System.Collections.Generic; using System.Text;
public static class TessFixtureInput {
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 private delegate bool WindowCallback(IntPtr hwnd, IntPtr unused);
 [DllImport("user32.dll")] private static extern bool EnumWindows(WindowCallback callback, IntPtr unused);
 [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, WindowCallback callback, IntPtr unused);
 [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr h, uint cmd);
 [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint process);
 [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
 [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr hwnd);
 [DllImport("user32.dll")] private static extern int GetDlgCtrlID(IntPtr hwnd);
 [DllImport("user32.dll", ExactSpelling=true)] private static extern int GetWindowLongW(IntPtr hwnd, int index);
 [DllImport("user32.dll", ExactSpelling=true, CharSet=CharSet.Unicode)]
 private static extern int GetClassNameW(IntPtr hwnd, StringBuilder text, int size);
 [DllImport("user32.dll", ExactSpelling=true, CharSet=CharSet.Unicode)]
 private static extern IntPtr SendMessageTimeoutW(IntPtr hwnd, uint msg, UIntPtr wparam,
   StringBuilder text, uint flags, uint timeout, out UIntPtr result);
 [DllImport("user32.dll", EntryPoint="SendMessageTimeoutW", ExactSpelling=true, CharSet=CharSet.Unicode)]
 private static extern IntPtr SendPickerTextW(IntPtr hwnd, uint msg, UIntPtr wparam,
   [MarshalAs(UnmanagedType.LPWStr)] string text, uint flags, uint timeout, out UIntPtr result);
 [DllImport("user32.dll", ExactSpelling=true)]
 private static extern bool PostMessageW(IntPtr hwnd, uint msg, IntPtr wparam, IntPtr lparam);
 public static string WindowClass(IntPtr hwnd){
   var value=new StringBuilder(80);GetClassNameW(hwnd,value,value.Capacity);return value.ToString();
 }
 public static bool IsProcessWindow(IntPtr candidate, int expectedPid){
   uint pid;
   return GetWindowThreadProcessId(candidate,out pid)!=0 && pid==(uint)expectedPid;
 }
 public static IntPtr[] VisibleOwnedPopups(IntPtr owner, int expectedPid){
   if(!IsProcessWindow(owner,expectedPid))
      throw new InvalidOperationException("The verified setup HWND no longer belongs to the owned shell.");
   var found=new List<IntPtr>();
   EnumWindows(delegate(IntPtr candidate, IntPtr _){
     if(candidate==owner || !IsWindowVisible(candidate))return true;
     // GW_OWNER, not a process-name search and never an unrelated foreground dialog.
     IntPtr h=candidate;
     for(int i=0;i<8 && h!=IntPtr.Zero;i++){
       h=GetWindow(h,4u);
       if(h==owner){found.Add(candidate);return found.Count<16;}
     }
     return true;
   },IntPtr.Zero);
   return found.ToArray();
 }
 public static IntPtr[] VisibleControls(IntPtr parent, string cls, int id){
   var hits=new List<IntPtr>();
   EnumChildWindows(parent,delegate(IntPtr child,IntPtr _){
     if(IsWindowVisible(child) && (id<0 || GetDlgCtrlID(child)==id) &&
          String.Equals(WindowClass(child),cls,StringComparison.OrdinalIgnoreCase)){
       hits.Add(child);return hits.Count<4;
     }
     return true;
   },IntPtr.Zero);
   return hits.ToArray();
 }
 public static bool IsWritablePickerEdit(IntPtr edit){
   if(!IsWindowVisible(edit) || !IsWindowEnabled(edit) ||
      !String.Equals(WindowClass(edit),"Edit",StringComparison.OrdinalIgnoreCase))return false;
   int style=GetWindowLongW(edit,-16); // GWL_STYLE
   return (style&0x40000000)!=0 && (style&0x0800)==0; // WS_CHILD, not ES_READONLY
 }
 public static void WritePickerEdit(IntPtr edit, string value){
   UIntPtr written;
   // WM_SETTEXT on the same-process modal's verified writable Edit; no focus or key simulation.
   if(!IsWritablePickerEdit(edit))
     throw new InvalidOperationException("The verified native folder path Edit is not writable.");
   if(String.IsNullOrEmpty(value) || value.Length>4096 || value.IndexOf((char)0)>=0 ||
      SendPickerTextW(edit,0x000cu,UIntPtr.Zero,value,0x0023u,1500u,out written)==IntPtr.Zero ||
      written==UIntPtr.Zero)
     throw new InvalidOperationException("The native folder path Edit rejected the Unicode fixture.");
 }
 public static string ReadPickerEdit(IntPtr edit){
   var text=new StringBuilder(4097);UIntPtr written;
   // Only called on a bounded Edit descendant of the verified visible dialog.
   if(SendMessageTimeoutW(edit,0x000du,(UIntPtr)text.Capacity,text,0x0002u,750u,out written)==IntPtr.Zero)
     throw new InvalidOperationException("The native folder path Edit did not respond.");
   return text.ToString();
 }
 public static bool ClickDialogButton(IntPtr button){
   return PostMessageW(button,0x00f5u,IntPtr.Zero,IntPtr.Zero); // BM_CLICK on the owned dialog's real IDOK
 }

}
'@
function Wait-For([string]$label,[scriptblock]$read,[int]$seconds=18) {
  $clock=[Diagnostics.Stopwatch]::StartNew()
  while($clock.Elapsed.TotalSeconds -lt $seconds){try{$value=& $read;if($value){return $value}}
    catch [System.Windows.Automation.ElementNotAvailableException] {}
    Start-Sleep -Milliseconds 140}
  throw ('Missing native control or outcome: '+$label)
}
$process=Get-Process -Id $OwnedPid
$exe=[IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'),'Tesseract Desktop Candidate','tesseract-desktop-candidate.exe')
if($process.Path -ne $exe){throw 'Wrong wizard executable'}
$window=Wait-For 'owned setup' {$process.Refresh();if($process.MainWindowHandle -ne 0 -and $process.MainWindowTitle -eq 'Set up Tesseract Desktop Candidate'){
    [Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)}}
$h=[IntPtr]$window.Current.NativeWindowHandle
function Child($root,[string]$name,$type=$null) {
 $cond=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$name)
 if($type){$ct=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,$type)
   $cond=[Windows.Automation.AndCondition]::new($cond,$ct)}
 return $root.FindFirst([Windows.Automation.TreeScope]::Descendants,$cond)
}
function Find-Ctrl([string]$name,$type=$null){return Wait-For $name {Child $window $name $type}}
function Click-Ctrl([string]$name){
 $e=Find-Ctrl $name ([Windows.Automation.ControlType]::Button);if(!$e.Current.IsEnabled){throw ('Disabled: '+$name)}
 $e.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
}
function Activate-Window($handle){
 [TessFixtureInput]::SetForegroundWindow($handle)|Out-Null
 Wait-For 'owned focus' {([TessFixtureInput]::GetForegroundWindow() -eq $handle)} 4|Out-Null
}
function Owned-PathEditor {
  if(!([TessFixtureInput]::IsProcessWindow($h,$OwnedPid))){throw 'Owned setup window identity changed before paste'}
  $named=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,'Or enter its full local path')
  $edit=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Edit)
  $test=[Windows.Automation.AndCondition]::new($named,$edit)
  $fields=$window.FindAll([Windows.Automation.TreeScope]::Descendants,$test)
  if($fields.Count -gt 1){throw 'More than one owned native folder edit'}
  if($fields.Count -ne 1){return $null}
  $field=$fields[0]
  if(!$field.Current.IsEnabled -or $field.Current.IsOffscreen -or !$field.Current.IsKeyboardFocusable){return $null}
  $value=$null
  if(!$field.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$value) -or $value.Current.IsReadOnly){return $null}
  return $field
}
function Focused-PathEditor {
  $field=Owned-PathEditor
  if(!$field -or [TessFixtureInput]::GetForegroundWindow() -ne $h){return $null}
  $focus=[Windows.Automation.AutomationElement]::FocusedElement
  if(!$focus -or !([Windows.Automation.Automation]::Compare($field,$focus))){return $null}
  if(!([TessFixtureInput]::IsProcessWindow($h,$OwnedPid))){throw 'Owned setup window identity changed before paste'}
  if([TessFixtureInput]::GetForegroundWindow() -ne $h){return $null}
  return $field
}
function Exact-PathText([string]$expected) {
  $field=Owned-PathEditor
  if(!$field -or [TessFixtureInput]::GetForegroundWindow() -ne $h){return $false}
  $value=$null
  if(!$field.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$value)){return $false}
  return [string]::Equals($value.Current.Value,$expected,[StringComparison]::Ordinal)
}
function Observe-Paste([Diagnostics.Stopwatch]$total,[int]$milliseconds,[scriptblock]$probe) {
  $clock=[Diagnostics.Stopwatch]::StartNew()
  while($clock.ElapsedMilliseconds -lt $milliseconds -and $total.ElapsedMilliseconds -lt 14000){
    try{$value=& $probe;if($value){return $value}}
    catch [System.Windows.Automation.ElementNotAvailableException] {}
    Start-Sleep -Milliseconds 100
  }
  return $null
}
function Type-Preview([string]$s){
  if([string]::IsNullOrEmpty($s)){throw 'Missing synthetic paste fixture'}
  $clock=[Diagnostics.Stopwatch]::StartNew()
  $unicode=[Windows.Forms.TextDataFormat]::UnicodeText
  # One bounded retry may reacquire the same owned edit. Never set its value
  # through UIA; the test must see empty, then the real Unicode keyboard paste.
  # Both attempts share a 14-second observation budget per input.
  for($attempt=1;$attempt -le 2 -and $clock.ElapsedMilliseconds -lt 14000;$attempt++){
    $trace=[ordered]@{attempt=$attempt;phase='foreground';focused=$false;empty=$false;clipboard=$false;pasteSent=$false;exact=$false}
    $confirmed=$false
    try{
      if(!([TessFixtureInput]::IsProcessWindow($h,$OwnedPid))){throw 'Owned setup window identity changed before paste'}
      [TessFixtureInput]::SetForegroundWindow($h)|Out-Null
      if(!(Observe-Paste $clock 1800 {([TessFixtureInput]::GetForegroundWindow() -eq $h)})){continue}
      $trace.phase='find-edit'
      $field=Observe-Paste $clock 1800 {Owned-PathEditor}
      if(!$field){continue}
      $trace.phase='edit-focus'
      $field.SetFocus()
      $trace.focused=[bool](Observe-Paste $clock 1800 {Focused-PathEditor})
      if(!$trace.focused -or !(Focused-PathEditor)){continue}
      $trace.phase='select'
      [Windows.Forms.SendKeys]::SendWait('^a')
      if(!(Focused-PathEditor)){continue}
      $trace.phase='clear'
      [Windows.Forms.SendKeys]::SendWait('{DELETE}')
      $trace.empty=[bool](Observe-Paste $clock 2200 {Exact-PathText ''})
      if(!$trace.empty){continue}
      $trace.phase='clipboard'
      try{
        [Windows.Forms.Clipboard]::SetText($s,$unicode)
        $trace.clipboard=[bool](Observe-Paste $clock 900 {
          try{return [string]::Equals([Windows.Forms.Clipboard]::GetText($unicode),$s,[StringComparison]::Ordinal)}
          catch [System.Runtime.InteropServices.ExternalException]{return $false}
        })
      }catch [System.Runtime.InteropServices.ExternalException]{continue}
      if(!$trace.clipboard){continue}
      $trace.phase='paste-focus'
      if(!(Exact-PathText '') -or !(Focused-PathEditor)){continue}
      $trace.phase='real-paste'
      [Windows.Forms.SendKeys]::SendWait('^v')
      $trace.pasteSent=$true
      $trace.phase='observe-exact'
      $trace.exact=[bool](Observe-Paste $clock 3200 {Exact-PathText $s})
      $confirmed=$trace.exact -and (Exact-PathText $s)
    }catch [System.Windows.Automation.ElementNotAvailableException]{
      $trace.phase='edit-replaced'
      continue
    }
    if($confirmed){
      if(!([TessFixtureInput]::IsProcessWindow($h,$OwnedPid))){throw 'Owned setup window identity changed after paste'}
      Click-Ctrl 'Preview folder'
      return
    }
  }
  $trace.elapsedMs=[int]$clock.ElapsedMilliseconds
  [Console]::Error.WriteLine(($trace|ConvertTo-Json -Compress))
  throw 'Real Unicode paste did not reach the owned native folder edit'
}
function Terminal-Refusal([string]$prefix){
 # Assert the specific reason, not any failure. Only stable ASCII prefixes cross WinPS 5.1 source encoding.
 Wait-For ('refusal: '+$prefix) {
   $rows=$window.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition)
   foreach($row in $rows){$n=$row.Current.Name;if($n -and $n.StartsWith($prefix,[StringComparison]::Ordinal)){return $true}}
 }|Out-Null
 if(Child $window 'Ready to import.'){throw 'Rejected source returned an eligible preview'}
}
function Ready { Find-Ctrl 'Ready to import.'|Out-Null }
function Enabled { return (Find-Ctrl 'Import workspace').Current.IsEnabled }
$kinds=@('No provenance selected','Original workspace','Complete backup made while all writers were stopped','Partial or unknown copy (preview only)')
function Observed-Kind {
 $selected=@()
 foreach($label in $kinds[1..3]){
   $radio=Child $window $label ([Windows.Automation.ControlType]::RadioButton)
   if(!$radio -or !$radio.Current.IsEnabled){return 'native provenance radios not ready'}
   $p=$null;$state=$null
   if($radio.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern,[ref]$p)){
     $state=[bool]$p.Current.IsSelected
   }
   $p=$null
   if($radio.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$p)){
     $checked=$p.Current.ToggleState
     if($checked -notin @([Windows.Automation.ToggleState]::On,[Windows.Automation.ToggleState]::Off)){
       return 'native radio state not settled'
     }
     $toggleIsOn=$checked -eq [Windows.Automation.ToggleState]::On
     if($null -ne $state -and $state -ne $toggleIsOn){return 'native radio patterns disagree'}
     $state=$toggleIsOn
   }
   if($null -eq $state){return 'native radio selection not observable'}
   if($state){$selected+=$label}
 }
 if($selected.Count -gt 1){return 'multiple native provenance choices'}
 if($selected.Count -eq 1){return $selected[0]}
 return $kinds[0]
}
function Approval-Observation([string]$folder) {
 $t=Child $window 'I stopped all writers' ([Windows.Automation.ControlType]::CheckBox)
 $b=Child $window 'Import workspace' ([Windows.Automation.ControlType]::Button)
 $f=Child $window 'Or enter its full local path' ([Windows.Automation.ControlType]::Edit)
 if(!$t -or !$b -or !$f){return $null}
 [pscustomobject]@{kind=Observed-Kind;
   check=[string]$t.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Current.ToggleState;
   enabled=$b.Current.IsEnabled; ready=[bool](Child $window 'Ready to import.');
   samePreviewPath=($f.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value -ceq $folder)}
}
function Wait-Approval([string]$phase,[string]$kind,[string]$check,[bool]$enabled,[string]$folder) {
 $trace=@{last=$null;stable=0}
 try{
   # Observe the renderer's accessibility state after its async UIA updates settle.
   Wait-For ('approval '+$phase) {
     $o=Approval-Observation $folder
     $trace.last=$o
     if($o -and $o.kind -ceq $kind -and $o.check -eq $check -and $o.enabled -eq $enabled -and $o.ready -and $o.samePreviewPath){
       $trace.stable++
       return $trace.stable -ge 2
     }
     $trace.stable=0
     return $false
   } 7|Out-Null
 }catch{
   # Exact allowed labels and booleans only; never log source paths or edit text.
   [Console]::Error.WriteLine(([pscustomobject]@{phase=$phase;expectedKind=$kind;expectedCheck=$check;
     expectedEnabled=$enabled;observed=$trace.last}|ConvertTo-Json -Depth 4 -Compress))
   throw
 }
}
function Ready-PreviewDocument([string]$folder) {
 # Scope selection to the installed wizard's actual HTML document, not a desktop
 # search, splash page, another WebView, or a previously selected source.
 $filter=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,
   [Windows.Automation.ControlType]::Document)
 $matches=@(foreach($doc in $window.FindAll([Windows.Automation.TreeScope]::Descendants,$filter)){
   $field=Child $doc 'Or enter its full local path' ([Windows.Automation.ControlType]::Edit)
   if($field -and (Child $doc 'Ready to import.') -and
      $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value -ceq $folder){
     $doc
   }
 })
 if($matches.Count -gt 1){throw 'Refusing multiple ready native preview documents'}
 if($matches.Count -eq 1){return $matches[0]}
}
function Select-Kind([ValidateSet('unknown','original')][string]$target,[string]$folder) {
 $label=if($target -eq 'unknown'){$kinds[3]}else{$kinds[1]}
 $trace=[ordered]@{choice=$target;readyPreviewDocument=$false;radioCount=0;radioEnabled=$false;
   offscreen=$null;ownedForeground=$false;selectionPattern=$false;alreadySelected=$false}
 try{
   Activate-Window $h
   $name=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$label)
   $role=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,
     [Windows.Automation.ControlType]::RadioButton)
   $filter=[Windows.Automation.AndCondition]::new($name,$role)
   $radio=Wait-For ('unique named native provenance radio: '+$target) {
     $doc=Ready-PreviewDocument $folder
     $trace.readyPreviewDocument=[bool]$doc
     if(!$doc){return $null}
     $items=$doc.FindAll([Windows.Automation.TreeScope]::Descendants,$filter)
     $trace.radioCount=$items.Count
     if($items.Count -gt 1){throw 'Refusing ambiguous native provenance choice'}
     if($items.Count -eq 1){
       $item=$items[0]
       $trace.radioEnabled=$item.Current.IsEnabled
       $trace.offscreen=$item.Current.IsOffscreen
       if($trace.radioEnabled){return $item}
     }
   } 6
   $trace.ownedForeground=[TessFixtureInput]::IsProcessWindow($h,$OwnedPid) -and [TessFixtureInput]::GetForegroundWindow() -eq $h
   if(!$trace.ownedForeground){throw 'Provenance action lost the verified wizard'}
   $selection=$null
   $trace.selectionPattern=$radio.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern,[ref]$selection)
   if(!$trace.selectionPattern){throw 'Named native provenance radio has no SelectionItem action'}
   $trace.alreadySelected=$selection.Current.IsSelected
   if($trace.alreadySelected){throw 'Provenance radio already selected before the expected user action'}
   # WebView2's UIA radio Select invokes Chromium's normal accessibility default
   # action (a click), without relying on keyboard focus or changing checked via DOM.
   # Arm reads every radio again and requires the app to clear the prior checkbox.
   $selection.Select()
 }catch{
   [Console]::Error.WriteLine(([pscustomobject]$trace|ConvertTo-Json -Compress))
   throw
 }
}
function Attest-OfflineOnce([string]$phase) {
 $c=Find-Ctrl 'I stopped all writers' ([Windows.Automation.ControlType]::CheckBox)
 $p=$c.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
 if($p.Current.ToggleState -ne [Windows.Automation.ToggleState]::Off){
   throw ('Refusing to toggle an already-checked attestation: '+$phase)
 }
 $p.Toggle()
}
function Arm([string]$source) {
 Wait-Approval 'preview not authorized' $kinds[0] 'Off' $false $source
 Select-Kind 'unknown' $source
 Wait-Approval 'unknown selected before attestation' $kinds[3] 'Off' $false $source
 Attest-OfflineOnce 'unknown copy'
 Wait-Approval 'unknown attested but not authorized' $kinds[3] 'On' $false $source
 Select-Kind 'original' $source
 Wait-Approval 'original must clear prior attestation' $kinds[1] 'Off' $false $source
 Attest-OfflineOnce 'verified original'
 Wait-Approval 'original newly authorized' $kinds[1] 'On' $true $source
 Write-Output 'Windows native provenance verified: unknown stays blocked, switching to Original clears consent, and a new attestation enables import.'
}
function Observe-PickerPopups {
 # Do not discover this modal in UIA Control View or require BROWSEINFO's optional
 # static instruction to be exposed as a UIA Name. Start with Win32 owned HWNDs.
 foreach($hwnd in [TessFixtureInput]::VisibleOwnedPopups($h,$OwnedPid)){
   $sameProcess=[TessFixtureInput]::IsProcessWindow($hwnd,$OwnedPid)
   $edits=@();$trees=@();$ok=@();$cancel=@()
   if($sameProcess){
     $edits=@([TessFixtureInput]::VisibleControls($hwnd,'Edit',-1))
     $trees=@([TessFixtureInput]::VisibleControls($hwnd,'SysTreeView32',-1))
     $ok=@([TessFixtureInput]::VisibleControls($hwnd,'Button',1)) # IDOK
     $cancel=@([TessFixtureInput]::VisibleControls($hwnd,'Button',2)) # IDCANCEL
   }
   [pscustomobject]@{Dialog=$hwnd;SameProcess=$sameProcess;Edits=$edits;Trees=$trees;Ok=$ok;Cancel=$cancel}
 }
}
function Find-Picker {
 $matches=@(Observe-PickerPopups|Where-Object {
   $_.SameProcess -and $_.Edits.Count -eq 1 -and $_.Trees.Count -ge 1 -and $_.Ok.Count -eq 1 -and $_.Cancel.Count -eq 1 -and
      [TessFixtureInput]::IsProcessWindow($_.Edits[0],$OwnedPid) -and [TessFixtureInput]::IsProcessWindow($_.Ok[0],$OwnedPid)
 })
 if($matches.Count -gt 1){throw 'More than one real folder dialog is owned by setup'}
 if($matches.Count -eq 1){return $matches[0]}
}
function Assert-SamePicker($before) {
 $now=Find-Picker
 if(!$now -or $now.Dialog -ne $before.Dialog -or $now.Edits[0] -ne $before.Edits[0] -or $now.Ok[0] -ne $before.Ok[0]){
   throw 'The owned native folder dialog changed before input'
 }
}
function Picker-Diagnostics([string]$phase) {
 # Keep diagnostics bounded: no screenshots, arbitrary captions, Edit contents or source paths.
 $summary=@(Observe-PickerPopups|ForEach-Object {
   $cls=[TessFixtureInput]::WindowClass($_.Dialog)
   [pscustomobject]@{windowKind=$(if($cls -eq '#32770'){'Win32 dialog'}else{'other owned popup'});
     sameShellProcess=$_.SameProcess; foreground=([TessFixtureInput]::GetForegroundWindow() -eq $_.Dialog);
     edit=$_.Edits.Count;editEnabled=($_.Edits.Count -eq 1 -and [TessFixtureInput]::IsWindowEnabled($_.Edits[0]));
     editWritable=($_.Edits.Count -eq 1 -and [TessFixtureInput]::IsWritablePickerEdit($_.Edits[0]));
     tree=$_.Trees.Count;idOk=$_.Ok.Count;idCancel=$_.Cancel.Count}
 })
 $status='no terminal picker status observed'
 if(Child $window 'No folder selected.'){$status='picker returned no selection'}
 if(Child $window 'The folder picker could not open. Enter the full local folder path instead.'){$status='picker reported open failure'}
 if(Child $window 'Ready to import.'){$status='verified preview visible'}
 [Console]::Error.WriteLine(([pscustomobject]@{phase=$phase;ownedVisiblePopups=$summary;
    wizardEnabled=[TessFixtureInput]::IsWindowEnabled($h);status=$status}|ConvertTo-Json -Depth 5 -Compress))
}
function Choose-RealFolder([string]$folder) {
 $phase='open'
 try{
   Activate-Window $h
   if(Find-Picker){throw 'Refusing a preexisting native folder dialog'}
   Click-Ctrl 'Choose folder'
   $picker=Wait-For 'visible owned Win32 folder dialog with shell tree, Edit, IDOK and IDCANCEL' {Find-Picker}
   $phase='accept'
   Activate-Window $picker.Dialog
   Assert-SamePicker $picker
   if([TessFixtureInput]::GetForegroundWindow() -ne $picker.Dialog){throw 'Native folder picker lost foreground focus'}
   [TessFixtureInput]::WritePickerEdit($picker.Edits[0],$folder)
   Assert-SamePicker $picker
   if([TessFixtureInput]::ReadPickerEdit($picker.Edits[0]) -cne $folder){throw 'Native folder picker did not receive the Unicode fixture'}
   Wait-For 'enabled native IDOK' {([TessFixtureInput]::IsWindowEnabled($picker.Ok[0]))} 7|Out-Null
   Assert-SamePicker $picker
   if([TessFixtureInput]::GetForegroundWindow() -ne $picker.Dialog){throw 'Native folder picker lost foreground focus'}
   if(![TessFixtureInput]::ClickDialogButton($picker.Ok[0])){throw 'The owned native dialog did not accept its OK button click'}
   $phase='preview'
   Wait-For 'folder modal dismissed by its OK button' {
     $visible=@([TessFixtureInput]::VisibleOwnedPopups($h,$OwnedPid))
     return $visible -notcontains $picker.Dialog
   }|Out-Null
   Ready
   $pathField=Find-Ctrl 'Or enter its full local path' ([Windows.Automation.ControlType]::Edit)
   $selected=$pathField.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
   if(![string]::Equals($selected.TrimEnd([char]92),$folder.TrimEnd([char]92),[StringComparison]::OrdinalIgnoreCase)){
     throw 'Real native picker returned the wrong synthetic folder'
   }
   if(Enabled){throw 'Picker committed without consent'}
   Write-Output 'Owned Win32 folder picker accepted the Unicode fixture; the setup preview matches and has not authorized import.'
 }catch{
   try{Picker-Diagnostics $phase}catch{[Console]::Error.WriteLine('Native picker diagnostic could not read the owned wizard.')}
   throw
 }
}
function Observe-Drop([string]$source,[string]$wal) {
 $field=Child $window 'Or enter its full local path' ([Windows.Automation.ControlType]::Edit)
 $value=if($field){$field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value}
 $path=if($value -eq $source){'expected-drop'}elseif($value -eq $wal){'prior-wal'}elseif(!$value){'empty'}else{'other'}
 $consent=Child $window 'I stopped all writers' ([Windows.Automation.ControlType]::CheckBox)
 $button=Child $window 'Import workspace' ([Windows.Automation.ControlType]::Button)
 $status='no recognized status'
 if(Child $window 'A writer or database companion was detected. Stop the old app, separate MCP servers and sync; then preview again.'){$status='writer-refused'}
 if(Child $window 'Preview this folder before importing.'){$status='requires-preview'}
 if(Child $window 'The folder changed. Stop all writers and preview the entire data folder again.'){$status='source-changed'}
 if(Child $window 'Ready to import.'){$status='ready'}
 [pscustomobject]@{path=$path;status=$status;
   consent=$(if($consent){[string]$consent.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Current.ToggleState});
   importEnabled=$(if($button){$button.Current.IsEnabled})}
}
function Drop-RealFolder([string]$source,[string]$wal) {
 if([string]::IsNullOrEmpty($source) -or [string]::IsNullOrEmpty($wal) -or $source -eq $wal){
   throw 'OLE proof requires a different eligible fixture from the refused WAL fixture'
 }
 $phase='prior WAL refusal settled'
 try {
   Wait-For $phase {
     $old=Observe-Drop $source $wal
     $preview=Child $window 'Preview folder' ([Windows.Automation.ControlType]::Button)
     $choose=Child $window 'Choose folder' ([Windows.Automation.ControlType]::Button)
     return $old.path -eq 'prior-wal' -and $old.status -eq 'writer-refused' -and
       $preview -and $preview.Current.IsEnabled -and $choose -and $choose.Current.IsEnabled
   } 7|Out-Null
   $phase='owned OLE source and target'
   Activate-Window $h
   $label=Find-Ctrl 'Drop one folder here'
   $r=$label.Current.BoundingRectangle
   if($label.Current.IsOffscreen -or $r.IsEmpty){throw 'No visible owned native drop target'}
   Add-Type -ReferencedAssemblies System,System.Windows.Forms,System.Drawing -Path (Join-Path $PSScriptRoot 'windows-ole-folder-fixture.cs')
   $proof=[WindowsOleFolderFixture]::Run($source,$h,$OwnedPid,[int]($r.Left+$r.Width/2),[int]($r.Top+$r.Height/2))
   [Console]::WriteLine(($proof|ConvertTo-Json -Depth 4 -Compress))
   if(!$proof.OfferedExactDirectory -or !$proof.SourceButtonDown -or !$proof.SourceMouseDown -or
      !$proof.SourceMouseMove -or !$proof.TargetHit -or !$proof.RequestedDrop -or
      !$proof.Joined -or $proof.HResult -cne '00040100' -or $proof.Effect -ne 1 -or $proof.FileDropReads -lt 1){
     throw 'Native drag did not deliver CF_HDROP as an OLE Copy into the verified wizard'
   }
   $phase='fresh preview immediately after real OLE drop'
   Wait-For $phase {
     $o=Observe-Drop $source $wal
     return $o.path -eq 'expected-drop' -and $o.status -eq 'ready' -and $o.consent -eq 'Off' -and $o.importEnabled -eq $false
   }|Out-Null
 }catch{
   try{
     [Console]::Error.WriteLine(([pscustomobject]@{phase=$phase;wizard=(Observe-Drop $source $wal)}|ConvertTo-Json -Depth 4 -Compress))
   }catch{[Console]::Error.WriteLine('No recognized owned wizard drop status could be read.')}
   throw
 }
 Write-Output 'Windows owned wizard received a real OLE CF_HDROP Copy, verified its exact synthetic folder, and left import unapproved.'
}
if($Mode -eq 'fresh'){Click-Ctrl 'Start fresh';return}
if($Mode -eq 'later'){Click-Ctrl 'Decide later';return}
if($Mode -in @('commit','conflict','stale')){
 Click-Ctrl 'Import workspace'
 if($Mode -eq 'stale'){Find-Ctrl 'The folder changed. Stop all writers and preview the entire data folder again.'|Out-Null}
 if($Mode -eq 'conflict'){Find-Ctrl 'A Candidate workspace already exists. Nothing was overwritten. Close setup and reopen the Candidate.'|Out-Null}
 return
}
if($Mode -eq 'active'){
 Type-Preview $Source
 Find-Ctrl 'A writer or database companion was detected. Stop the old app, separate MCP servers and sync; then preview again.'|Out-Null
 return
}
if($Mode -eq 'precheck'){
 Type-Preview (Join-Path (Split-Path $Source) 'no such source here');Terminal-Refusal 'Choose one absolute local data folder.'
 Type-Preview $Wal;Terminal-Refusal 'A writer or database companion was detected.'
 Type-Preview (Join-Path (Split-Path $Wal) 'stale main only');Terminal-Refusal 'Setup cannot verify this Classroom database journal mode.'
 Choose-RealFolder $Source
 Type-Preview $Wal;Terminal-Refusal 'A writer or database companion was detected.'
 Drop-RealFolder $Source $Wal
}
Type-Preview $Source;Ready;Arm $Source
