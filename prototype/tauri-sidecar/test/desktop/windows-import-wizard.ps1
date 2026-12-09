# Drive real, installed WebView2/OS controls on a disposable hosted desktop.
param([Parameter(Mandatory=$true)][int]$OwnedPid,
      [Parameter(Mandatory=$true)][ValidateSet('fresh','later','precheck','prepare','commit','conflict','active','stale')][string]$Mode,
      [string]$Source,[string]$Wal)
$ErrorActionPreference='Stop'
if($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:TESSERACT_INSTALLER_SMOKE -ne '1'){throw 'Requires disposable hosted runner'}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms,System.Drawing
Add-Type -ReferencedAssemblies System,System.Windows.Forms,System.Drawing -TypeDefinition @'
using System; using System.Threading; using System.Windows.Forms; using System.Drawing;
using System.Runtime.InteropServices; using System.Collections.Specialized;
public static class TessFixtureInput {
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h,uint cmd);
 [DllImport("user32.dll")] static extern bool SetCursorPos(int x,int y);
 [DllImport("user32.dll")] static extern void mouse_event(uint flags,uint x,uint y,uint data,UIntPtr extra);
 public static void FolderDrop(string folder,int x,int y){
   using(Form f=new Form()){
     var rect=SystemInformation.VirtualScreen;
     f.Text="Synthetic QA file drag source";f.StartPosition=FormStartPosition.Manual;f.Size=new Size(100,75);
     f.Location=new Point(rect.Left+3,rect.Top+3);f.TopMost=true;f.Show();Application.DoEvents();
     int a=f.Left+35,b=f.Top+45; var data=new DataObject();var paths=new StringCollection();paths.Add(folder);data.SetFileDropList(paths);
     SetCursorPos(a,b);mouse_event(2,0,0,0,UIntPtr.Zero);
     var mover=new Thread(()=>{try{Thread.Sleep(250);for(int i=1;i<=18;i++){SetCursorPos(a+(x-a)*i/18,b+(y-b)*i/18);Thread.Sleep(38);}Thread.Sleep(250);}
       finally{mouse_event(4,0,0,0,UIntPtr.Zero);}});
     mover.IsBackground=true;mover.Start();
     try{f.DoDragDrop(data,DragDropEffects.Copy);}finally{mover.Join(3000);mouse_event(4,0,0,0,UIntPtr.Zero);}
   }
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
function Keys([string]$s){[Windows.Forms.SendKeys]::SendWait($s);Start-Sleep -Milliseconds 160}
function Paste-Path([string]$s){
 [Windows.Forms.Clipboard]::SetText($s);Keys '^v'
}
function Type-Preview([string]$s){
 Activate-Window $h
 $field=Find-Ctrl 'Or enter its full local path' ([Windows.Automation.ControlType]::Edit);$field.SetFocus();Keys '^a';Paste-Path $s
 $value=$field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
 if($value -cne $s){throw 'Pasted folder did not reach the native textbox'}
 Click-Ctrl 'Preview folder'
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
function Select-Kind([int]$index){
 $c=Find-Ctrl 'What is this folder?' ([Windows.Automation.ControlType]::ComboBox);$c.SetFocus();Keys '{HOME}'
 for($i=0;$i -lt $index;$i++){Keys '{DOWN}'}
 Keys '{TAB}'
}
function Consent {
 $c=Find-Ctrl 'I stopped all writers' ([Windows.Automation.ControlType]::CheckBox)
 $p=$c.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
 if($p.Current.ToggleState -ne [Windows.Automation.ToggleState]::Off){throw 'Consent was not cleared'}
 $p.Toggle()
}
function Arm {
 if(Enabled){throw 'Preview alone authorized import'}
 Select-Kind 3;Consent;if(Enabled){throw 'Unknown copy accepted'}
 Select-Kind 1;if(Enabled){throw 'Source choice retained checkbox consent'}
 Consent;if(!(Enabled)){throw 'Consent did not enable verified original import'}
}
function Find-Picker(){
 $windows=[Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children,[Windows.Automation.Condition]::TrueCondition)
 foreach($w in $windows){
   $wh=[IntPtr]$w.Current.NativeWindowHandle
   if($wh -eq $h -or !$wh -or $w.Current.ClassName -ne '#32770'){continue}
   if(!(Child $w 'Choose a Tesseract data folder')){continue}
   if($w.Current.ProcessId -eq $OwnedPid -or [TessFixtureInput]::GetWindow($wh,4) -eq $h){return $w}
   $p=Get-CimInstance Win32_Process -Filter ("ProcessId="+[int]$w.Current.ProcessId)
   if($p -and $p.ParentProcessId -eq $OwnedPid){return $w}
 }
 return $null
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
 Click-Ctrl 'Choose folder';$picker=Wait-For 'owned folder chooser' {Find-Picker}
 Activate-Window ([IntPtr]$picker.Current.NativeWindowHandle)
 $editCond=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Edit)
 $edit=$picker.FindFirst([Windows.Automation.TreeScope]::Descendants,$editCond)
 if(!$edit){throw 'Native picker BIF_EDITBOX not available'}
 $edit.SetFocus();Keys '^a';Paste-Path $Source
 $ok=Child $picker 'OK'
 if(!$ok){throw 'Native chooser OK button missing'}
 $ok.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
 Ready;if(Enabled){throw 'Picker committed without consent'}
 Type-Preview $Wal;Terminal-Refusal 'A writer or database companion was detected.'
 $r=(Find-Ctrl 'Drop one folder here').Current.BoundingRectangle
 if($r.IsEmpty){throw 'No visible native drop target'}
 [TessFixtureInput]::FolderDrop($Source,[int]($r.Left+$r.Width/2),[int]($r.Top+$r.Height/2))
 Ready
 $fv=(Find-Ctrl 'Or enter its full local path' ([Windows.Automation.ControlType]::Edit)).GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
 if($fv -ne $Source){throw 'OS drop did not load the offered folder'}
 Write-Output 'Windows native folder chooser and OLE FileDrop reached a verified preview.'
}
Type-Preview $Source;Ready;Arm
