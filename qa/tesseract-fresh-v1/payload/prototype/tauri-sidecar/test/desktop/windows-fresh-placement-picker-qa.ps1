# Independent disposable installed test; native menu and actual OS chooser.
param([Parameter(Mandatory=$true)][int]$OwnedPid,
      [Parameter(Mandatory=$true)][ValidateSet('cancel','choose','unsafe')][string]$Mode,
      [string]$Source)
$ErrorActionPreference='Stop'
if($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:TESSERACT_FRESH_ONLY_QA -ne '1'){throw 'Requires disposable hosted fixture'}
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
 [DllImport("user32.dll")] private static extern IntPtr GetMenu(IntPtr hwnd);
 [DllImport("user32.dll")] private static extern int GetMenuItemCount(IntPtr menu);
 [DllImport("user32.dll")] private static extern IntPtr GetSubMenu(IntPtr menu,int pos);
 [DllImport("user32.dll")] private static extern uint GetMenuItemID(IntPtr menu,int pos);
 [DllImport("user32.dll",CharSet=CharSet.Unicode,ExactSpelling=true)] private static extern int GetMenuStringW(IntPtr menu,uint pos,StringBuilder text,int size,uint flags);
 private static string Caption(IntPtr menu,int i){
   var name=new StringBuilder(120);
   GetMenuStringW(menu,(uint)i,name,name.Capacity,0x400);
   return name.ToString();
 }
 public static bool OpenFreshMenu(IntPtr owner,int pid){
   if(!IsProcessWindow(owner,pid))return false;
   IntPtr top=GetMenu(owner);
   int count=GetMenuItemCount(top);if(count<1||count>16)return false;
   uint found=0;
   for(int k=0;k<count;k++){
     if(Caption(top,k)!="Workspace")continue;
     IntPtr menu=GetSubMenu(top,k);int n=GetMenuItemCount(menu);
     if(n<1||n>12)return false;
     for(int m=0;m<n;m++){
       if(Caption(menu,m)!="Choose where to store a new workspace"+(char)0x2026)continue;
       uint id=GetMenuItemID(menu,m);
       if(found!=0||id==0||id>0xffff)return false;
       found=id;
     }
   }
   return found!=0&&PostMessageW(owner,0x0111u,(IntPtr)found,IntPtr.Zero);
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

if(Find-Picker){throw 'Unexpected preexisting owned native folder picker'}
if(![TessFixtureInput]::OpenFreshMenu($h,$OwnedPid)){throw 'Missing exact native Workspace menu command'}
$picker=Wait-For 'owned OS fresh folder dialog' {Find-Picker}
Assert-SamePicker $picker
if($Mode -eq 'cancel'){
  $button=$picker.Cancel[0]
}else{
  if(!$Source -or ![IO.Path]::IsPathRooted($Source)){throw 'Missing trusted synthetic folder'}
  [TessFixtureInput]::SetForegroundWindow($picker.Dialog)|Out-Null
  Wait-For 'owned folder dialog foreground' {([TessFixtureInput]::GetForegroundWindow() -eq $picker.Dialog)} 4|Out-Null
  [TessFixtureInput]::WritePickerEdit($picker.Edits[0],$Source)
  Assert-SamePicker $picker
  if([TessFixtureInput]::ReadPickerEdit($picker.Edits[0]) -cne $Source){throw 'Wrong synthetic folder in native Edit'}
  Wait-For 'enabled IDOK' {([TessFixtureInput]::IsWindowEnabled($picker.Ok[0]))} 7|Out-Null
  $button=$picker.Ok[0]
}
Assert-SamePicker $picker
if(![TessFixtureInput]::IsProcessWindow($button,$OwnedPid) -or ![TessFixtureInput]::ClickDialogButton($button)){
  throw 'Owned native folder chooser did not accept the selected button'
}
Wait-For 'owned native picker closed' {
  [TessFixtureInput]::IsProcessWindow($h,$OwnedPid) -eq $false -or
  @([TessFixtureInput]::VisibleOwnedPopups($h,$OwnedPid)) -notcontains $picker.Dialog
}|Out-Null
if($Mode -eq 'unsafe'){
  Wait-For 'exact protected placement refusal' {
    $condition=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,
      'Workspace setup was not completed. Keep the original and restart the app to check before doing anything else.')
    $window.FindFirst([Windows.Automation.TreeScope]::Descendants,$condition)
  }|Out-Null
}
Write-Output ('NATIVE_PICKER_'+$Mode.ToUpperInvariant())
