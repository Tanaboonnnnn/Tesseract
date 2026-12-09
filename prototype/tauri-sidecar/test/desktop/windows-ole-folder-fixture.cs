// Windows hosted installer QA only. It performs a physical OLE drag, never an app IPC or WM_DROPFILES injection.
using System;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Com = System.Runtime.InteropServices.ComTypes;

[ComVisible(true), Guid("00000121-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface ITessFixtureDropSource {
    [PreserveSig] int QueryContinueDrag([MarshalAs(UnmanagedType.Bool)] bool escape, uint keyState);
    [PreserveSig] int GiveFeedback(uint effect);
}

[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
public sealed class TessFixtureDropSource : ITessFixtureDropSource {
    public volatile bool Stop, ReleaseOverOwnedWindow;
    public int FeedbackCalls, LastFeedback;
    public bool AskedToDrop;

    public int QueryContinueDrag(bool escape, uint keyState) {
        if (escape || Stop) return 0x00040101; // DRAGDROP_S_CANCEL
        if ((keyState & 1u) != 0) return 0; // MK_LBUTTON
        AskedToDrop = ReleaseOverOwnedWindow;
        return AskedToDrop ? 0x00040100 : 0x00040101;
    }
    public int GiveFeedback(uint effect) {
        FeedbackCalls++;
        LastFeedback = unchecked((int)effect);
        return 0x00040102; // DRAGDROP_S_USEDEFAULTCURSORS
    }
}

[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
public sealed class TessFixtureFileOffer : Com.IDataObject {
    private readonly Com.IDataObject inner;
    public int FileDropReads;
    public TessFixtureFileOffer(Com.IDataObject inner) { this.inner = inner; }
    public void GetData(ref Com.FORMATETC f, out Com.STGMEDIUM value) {
        inner.GetData(ref f, out value);
        if (f.cfFormat == 15 && value.tymed == Com.TYMED.TYMED_HGLOBAL && value.unionmember != IntPtr.Zero)
            Interlocked.Increment(ref FileDropReads); // successful target CF_HDROP read
    }
    public void GetDataHere(ref Com.FORMATETC f, ref Com.STGMEDIUM value) { inner.GetDataHere(ref f, ref value); }
    public int QueryGetData(ref Com.FORMATETC f) { return inner.QueryGetData(ref f); }
    public int GetCanonicalFormatEtc(ref Com.FORMATETC f, out Com.FORMATETC result) { return inner.GetCanonicalFormatEtc(ref f, out result); }
    public void SetData(ref Com.FORMATETC f, ref Com.STGMEDIUM value, bool release) { inner.SetData(ref f, ref value, release); }
    public Com.IEnumFORMATETC EnumFormatEtc(Com.DATADIR dir) { return inner.EnumFormatEtc(dir); }
    public int DAdvise(ref Com.FORMATETC f, Com.ADVF flag, Com.IAdviseSink sink, out int conn) { return inner.DAdvise(ref f, flag, sink, out conn); }
    public void DUnadvise(int conn) { inner.DUnadvise(conn); }
    public int EnumDAdvise(out Com.IEnumSTATDATA values) { return inner.EnumDAdvise(out values); }
}

public sealed class TessFixtureDragProof {
    public string Stage = "initial", HResult = "not-called";
    public uint Effect;
    public bool OfferedExactDirectory, SourceButtonDown, TargetHit, RequestedDrop, Joined;
    public int FileDropReads, FeedbackCalls, LastFeedback;
    public string[] TargetChain = new string[0];
}

public static class WindowsOleFolderFixture {
    [StructLayout(LayoutKind.Sequential)] private struct ScreenPoint {
        public int x, y;
        public ScreenPoint(int x, int y) { this.x =x; this.y=y; }
    }
    [StructLayout(LayoutKind.Sequential)] private struct Bounds { public int left, top, right, bottom; }
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out Bounds result);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, uint attribute, out Bounds result, uint bytes);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool SetPhysicalCursorPos(int x, int y);
    [DllImport("user32.dll")] private static extern bool GetPhysicalCursorPos(out ScreenPoint point);
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPhysicalPoint(ScreenPoint point);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    private static extern int GetClassNameW(IntPtr hwnd, StringBuilder name, int size);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    private static extern IntPtr GetPropW(IntPtr hwnd, string name);
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] private static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
    [DllImport("ole32.dll")] private static extern int OleInitialize(IntPtr reserved);
    [DllImport("ole32.dll")] private static extern void OleUninitialize();
    [DllImport("ole32.dll")] private static extern void ReleaseStgMedium(ref Com.STGMEDIUM medium);
    [DllImport("ole32.dll", ExactSpelling=true)] private static extern int DoDragDrop(
        [MarshalAs(UnmanagedType.Interface)] Com.IDataObject data,
        [MarshalAs(UnmanagedType.Interface)] ITessFixtureDropSource source, uint allowed, out uint effect);
    [DllImport("shell32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    private static extern uint DragQueryFileW(IntPtr files, uint i, [Out] StringBuilder path, uint limit);

    private static bool Owned(IntPtr wizard, int expected, IntPtr child) {
        uint owner;
        return wizard != IntPtr.Zero && GetWindowThreadProcessId(wizard, out owner) != 0 && owner == (uint)expected &&
               child != IntPtr.Zero && (child == wizard || GetAncestor(child, 2u) == wizard); // GA_ROOT
    }
    private static bool PhysicalBounds(IntPtr hwnd, out Bounds rect) {
        return DwmGetWindowAttribute(hwnd,9u,out rect,16u)==0 || GetWindowRect(hwnd,out rect);
    }
    private static bool LeftDown() { return (GetAsyncKeyState(1) & 0x8000) != 0; }
    private static string[] DescribeHit(IntPtr wizard, int expected, IntPtr hit) {
        if (!Owned(wizard, expected, hit)) return new[] { "not-owned" };
        var result = new List<string>();
        for (IntPtr h = hit; h != IntPtr.Zero && result.Count < 8; h = GetAncestor(h, 1u)) {
            var buffer = new StringBuilder(80);
            GetClassNameW(h, buffer, buffer.Capacity);
            string c = buffer.ToString();
            if (c != "Chrome_WidgetWin_0" && c != "Chrome_WidgetWin_1" &&
                c != "Chrome_RenderWidgetHostHWND" && c != "WebView2" && c != "WebView2_Window")
                c = h == wizard ? "wizard-root" : "other-child-class";
            uint pid; GetWindowThreadProcessId(h, out pid);
            // Hint only: never dereference an OLE property or use it as the pass criterion.
            result.Add(c + ":" + (pid == (uint)expected ? "shell" : "child-process") +
                ":ole-mark=" + (GetPropW(h, "OleDropTargetInterface") != IntPtr.Zero ? "yes" : "no"));
            if (h == wizard) break;
        }
        return result.ToArray();
    }
    private static bool ExactFileDrop(Com.IDataObject data, string folder) {
        var format = new Com.FORMATETC { cfFormat=15, ptd=IntPtr.Zero, dwAspect=Com.DVASPECT.DVASPECT_CONTENT,
            lindex=-1, tymed=Com.TYMED.TYMED_HGLOBAL };
        if (data.QueryGetData(ref format) != 0) return false;
        Com.STGMEDIUM medium;
        data.GetData(ref format, out medium);
        try {
            if (medium.tymed != Com.TYMED.TYMED_HGLOBAL || medium.unionmember == IntPtr.Zero ||
                DragQueryFileW(medium.unionmember, UInt32.MaxValue, null, 0u) != 1u) return false;
            uint size = DragQueryFileW(medium.unionmember, 0u, null, 0u);
            if (size == 0 || size > 4096u) return false;
            var path = new StringBuilder((int)size + 1);
            return DragQueryFileW(medium.unionmember, 0u, path, (uint)path.Capacity) == size &&
                   String.Equals(path.ToString(), folder, StringComparison.Ordinal);
        } finally { ReleaseStgMedium(ref medium); }
    }
    public static TessFixtureDragProof Run(string folder, IntPtr wizard, int expectedPid, int x, int y) {
        var result = new TessFixtureDragProof();
        if (!Directory.Exists(folder)) { result.Stage="folder fixture absent"; return result; }
        var target = new ScreenPoint(x,y);
        if (GetForegroundWindow() != wizard || !Owned(wizard,expectedPid,WindowFromPhysicalPoint(target))) {
            result.Stage="wizard target is not foreground and hit-test owned"; return result;
        }
        int init = OleInitialize(IntPtr.Zero);
        if (init < 0) { result.Stage="OLE STA initialization failed"; result.HResult=init.ToString("X8"); return result; }
        try {
            var data = new DataObject();
            var paths = new StringCollection();
            paths.Add(folder);
            data.SetFileDropList(paths);
            var native = (Com.IDataObject)data;
            result.OfferedExactDirectory = ExactFileDrop(native,folder);
            if (!result.OfferedExactDirectory) { result.Stage="CF_HDROP is not a single exact fixture"; return result; }
            var offer = new TessFixtureFileOffer(native);
            var source = new TessFixtureDropSource();
            using (var form = new Form()) {
                Bounds wizardBounds;
                if (!PhysicalBounds(wizard,out wizardBounds)) { result.Stage="wizard bounds unavailable"; return result; }
                form.Text = "Synthetic QA folder drag source";
                form.StartPosition = FormStartPosition.Manual;
                form.Size = new Size(125,85);
                // Keep the complete source-to-target drag within the wizard rectangle.
                form.Location = new Point(x < (wizardBounds.left+wizardBounds.right)/2 ? wizardBounds.right-155 : wizardBounds.left+18,
                    y < (wizardBounds.top+wizardBounds.bottom)/2 ? wizardBounds.bottom-120 : wizardBounds.top+22);
                form.TopMost = true;
                form.Show();
                form.Activate();
                Application.DoEvents();
                IntPtr origin=form.Handle;
                Bounds rect;
                if (!PhysicalBounds(origin,out rect) ||
                    GetForegroundWindow()!=origin || !Owned(wizard,expectedPid,WindowFromPhysicalPoint(target))) {
                    result.Stage="source activation failed or overlaps wizard target"; return result;
                }
                int a=(rect.left+rect.right)/2, b=(rect.top+rect.bottom)/2;
                if (WindowFromPhysicalPoint(new ScreenPoint(a,b))!=origin || !SetPhysicalCursorPos(a,b) || LeftDown()) {
                    result.Stage="source window missed or button already down"; return result;
                }
                var mover = new Thread(delegate() {
                    try {
                        Thread.Sleep(180);
                        for(int step=1;step<=16;step++) {
                            if(source.Stop)return;
                            var next = new ScreenPoint(a+(x-a)*step/16,b+(y-b)*step/16);
                            IntPtr crossing = WindowFromPhysicalPoint(next);
                            if (crossing!=origin && GetAncestor(crossing,2u)!=origin &&
                                !Owned(wizard,expectedPid,crossing)) { result.Stage="pointer path crossed an unrelated HWND"; return; }
                            if(!SetPhysicalCursorPos(next.x,next.y)){ result.Stage="pointer move rejected"; return; }
                            Thread.Sleep(45);
                        }
                        Thread.Sleep(360);
                        ScreenPoint actual;
                        IntPtr front = GetForegroundWindow();
                        if (source.Stop || !GetPhysicalCursorPos(out actual) || actual.x!=x || actual.y!=y ||
                            (front!=origin && front!=wizard)) { result.Stage="cursor or foreground changed before release"; return; }
                        IntPtr hit = WindowFromPhysicalPoint(actual);
                        result.TargetChain = DescribeHit(wizard,expectedPid,hit);
                        result.TargetHit = Owned(wizard,expectedPid,hit);
                        source.ReleaseOverOwnedWindow = result.TargetHit;
                    } catch (Exception error) { result.Stage="input mover failed: "+error.GetType().Name; }
                    finally { mouse_event(4u,0u,0u,0u,UIntPtr.Zero); }
                });
                mover.IsBackground=true;
                bool moverStarted=false;
                mouse_event(2u,0u,0u,0u,UIntPtr.Zero);
                try {
                    for(int i=0;i<50&&!LeftDown();i++) Thread.Sleep(20);
                    result.SourceButtonDown=LeftDown();
                    if(!result.SourceButtonDown) {result.Stage="real left down not observed"; return result;}
                    result.Stage="OLE source called";
                    mover.Start();
                    moverStarted=true;
                    uint effect;
                    int hr=DoDragDrop(offer,source,1u,out effect); // DROPEFFECT_COPY only
                    result.HResult=hr.ToString("X8");
                    result.Effect=effect;
                } finally {
                    source.Stop=true;
                    if (moverStarted) result.Joined=mover.Join(2500);
                    mouse_event(4u,0u,0u,0u,UIntPtr.Zero);
                }
                result.RequestedDrop=source.AskedToDrop;
                result.FeedbackCalls=source.FeedbackCalls;
                result.LastFeedback=source.LastFeedback;
                result.FileDropReads=offer.FileDropReads;
            }
            return result;
        } finally { OleUninitialize(); }
    }
}
