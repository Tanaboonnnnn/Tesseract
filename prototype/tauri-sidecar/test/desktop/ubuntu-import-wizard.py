"""Drive the installed Candidate's own window; no inspector, DOM injection, or debug switch."""
import os
from pathlib import Path
import subprocess as sp
import sys
import time
import gi

TITLE = "Set up Tesseract Desktop Candidate"
CHOOSE = "Choose a Tesseract data folder"
def run(*args):
    return sp.run(args, text=True, capture_output=True, check=True, timeout=7).stdout.strip()
def poll(label, fn, seconds=18):
    deadline=time.monotonic()+seconds
    while time.monotonic()<deadline:
        try:
            if val:=fn(): return val
        except sp.CalledProcessError:
            pass  # Focus/clipboard host can be transitioning inside our private display.
        time.sleep(.12)
    raise AssertionError("Missing native control or outcome: "+label)
def own(pid, ancestor):
    while pid>1:
        if pid==ancestor: return True
        try: pid=int(next(x.split()[1] for x in Path(f'/proc/{pid}/status').read_text().splitlines() if x.startswith("PPid:")))
        except (FileNotFoundError,StopIteration): return False
    return False
def window(title, pid):
    for line in run("wmctrl","-lp").splitlines():
        row=line.split(maxsplit=4)
        if len(row)==5 and row[4]==title and own(int(row[2]),pid): return row[0]
    return None
def focus(w):
    run('wmctrl','-ia',w)
    poll('owned active window',lambda: int(run('xdotool','getactivewindow'))==int(w,16),3)
def paste(s):
    # Clipboard contains only generated, synthetic test paths in the private Xvfb session.
    with sp.Popen(['xclip','-quiet','-selection','clipboard','-i'],stdin=sp.PIPE,stdout=sp.DEVNULL,stderr=sp.DEVNULL) as owner:
        try:
            owner.stdin.write(s.encode());owner.stdin.close()
            poll('fixture clipboard',lambda: run('xclip','-o','-selection','clipboard')==s,3)
            run('xdotool','key','--clearmodifiers','ctrl+v')
            time.sleep(.24)
        finally: owner.terminate()

def drag_offer(folder):
    gi.require_version("Gtk","3.0")
    from gi.repository import Gtk,Gdk
    win=Gtk.Window(title="Synthetic QA folder drag source")
    win.set_default_size(110,80); win.move(4,40)
    box=Gtk.EventBox();box.add(Gtk.Label(label='QA folder'))
    box.drag_source_set(Gdk.ModifierType.BUTTON1_MASK,[Gtk.TargetEntry.new('text/uri-list',0,0)],Gdk.DragAction.COPY)
    box.connect('drag-data-get',lambda widget,context,selection,info,stamp: selection.set_uris([Path(folder).as_uri()]))
    win.add(box);win.show_all();Gtk.main()
def drag(dest, folder):
    # A real GTK file URI drag and X11 pointer movement through WebKit/Tauri.
    with sp.Popen(['/usr/bin/python3',__file__,'--offer',folder]) as src:
        try:
            srcid=poll('synthetic GTK drag source',lambda:window('Synthetic QA folder drag source',src.pid))
            run('wmctrl','-ir',srcid,'-e','0,4,40,110,80')
            def mid(w):
                geom=dict(x.split('=',1) for x in run('xdotool','getwindowgeometry','--shell',str(int(w,16))).splitlines())
                return int(geom['X'])+int(geom['WIDTH'])//2,int(geom['Y'])+int(geom['HEIGHT'])//2
            a,b=mid(srcid);x,y=mid(dest)
            run('xdotool','mousemove',str(a),str(b),'mousedown','1')
            try:
                for i in range(1,13):
                    run('xdotool','mousemove',str(a+(x-a)*i//12),str(b+(y-b)*i//12))
                    time.sleep(.06)
                time.sleep(.3)
            finally: run('xdotool','mouseup','1')
        finally: src.terminate()
def drive(pid, mode, source=None, wal=None):
    gi.require_version('Atspi','2.0')
    from gi.repository import Atspi, GLib
    Atspi.init()
    w=poll('isolated setup window',lambda:window(TITLE,pid))
    def nodes(name=None,prefix=None,role=None):
        desktop=Atspi.get_desktop(0)
        for i in range(desktop.get_child_count()):
            try:
                app=desktop.get_child_at_index(i)
                if not app or app.get_process_id()!=pid: continue
                todo=[app];budget=2500
                while todo and budget:
                    budget-=1;obj=todo.pop()
                    label=obj.get_name() or ''
                    labels=[label]
                    if 'Text' in obj.get_interfaces() and obj.get_role_name() in ('static','paragraph','label','text','section','status bar'):
                        try: labels.append(Atspi.Text.get_text(obj,0,-1) or '')
                        except GLib.Error: pass
                    if (not role or obj.get_role()==role) and any(n==name or prefix and n.startswith(prefix) for n in labels):
                        return obj
                    for j in range(obj.get_child_count()):
                        child=obj.get_child_at_index(j)
                        if child:todo.append(child)
            except GLib.Error: pass
        return None
    def find(name,role=None):return poll(name,lambda:nodes(name,role=role))
    def click(name):
        obj=find(name)
        assert obj.get_state_set().contains(Atspi.StateType.ENABLED),name+' was disabled'
        assert Atspi.Action.do_action(obj,0),name
    def ready():return poll('Ready to import.',lambda:nodes('Ready to import.'))
    def field():return poll('editable path',lambda:nodes('Or enter its full local path',role=Atspi.Role.ENTRY) or nodes('Or enter its full local path',role=Atspi.Role.TEXT))
    def enabled():return find('Import workspace').get_state_set().contains(Atspi.StateType.ENABLED)
    def typed(s):
        focus(w)
        assert Atspi.Component.grab_focus(field())
        run('xdotool','key','ctrl+a');paste(s);click('Preview folder')
    def choose_kind(key):
        focus(w);assert Atspi.Component.grab_focus(find('What is this folder?',Atspi.Role.COMBO_BOX))
        run('xdotool','key','space','Home',*(('Down',)*key),'Return')
        time.sleep(.2)
    def arm():
        assert not enabled()
        choose_kind(3);click('I stopped all writers');assert not enabled(),'Unknown provenance was accepted'
        choose_kind(1);assert not enabled(),'Changing provenance retained offline consent'
        click('I stopped all writers');assert enabled()
    if mode in ('fresh','later'):
        click('Start fresh' if mode=='fresh' else 'Decide later');return
    if mode=='commit':
        click('Import workspace');return
    if mode=='stale':
        click('Import workspace');poll('stale source refusal',lambda:nodes(prefix='The folder changed.'));return
    if mode=='conflict':
        click('Import workspace')
        poll('existing target refusal',lambda:nodes(prefix='A Candidate workspace already exists.'));return
    if mode=='active':
        typed(source)
        poll('match against independent RC3 desktop',lambda:nodes(prefix='A writer or database companion was detected.'))
        return
    if mode=='precheck':
        typed(str(Path(source).parent/'there is no such workspace'))
        poll('invalid source refusal',lambda:nodes(prefix='Choose one absolute local data folder.'))
        typed(wal)
        poll('SQLite companion refusal',lambda:nodes(prefix='A writer or database companion was detected.'))
        typed(str(Path(wal).parent/'stale main only'))
        poll('incomplete WAL-mode main refusal',lambda:nodes(prefix='Setup cannot verify this Classroom database journal mode.'))
        # OS chooser resolves a real path. Use Ctrl+L on the native GTK dialog.
        click('Choose folder')
        chooser=poll('native folder chooser',lambda:window(CHOOSE,pid));focus(chooser)
        run('xdotool','key','ctrl+l');paste(source);run('xdotool','key','Return')
        time.sleep(.5)
        if window(CHOOSE,pid):
            focus(chooser)
            # GTK accepts the folder using the real native dialog's affirmative button.
            dlg=find(CHOOSE)
            def accept():
                todo=[dlg]
                while todo:
                    obj=todo.pop()
                    if obj.get_role()==Atspi.Role.PUSH_BUTTON and (obj.get_name() or '').lower()=='choose folder':
                        return obj
                    todo.extend(obj.get_child_at_index(j) for j in range(obj.get_child_count()))
            button=poll('GTK chooser accept',accept)
            assert Atspi.Action.do_action(button,0)
        ready();assert not enabled()
        # Change the field first, so a no-op synthetic drop cannot pass.
        typed(wal);poll('WAL reset before drop',lambda:nodes(prefix='A writer or database companion was detected.'))
        drag(w,source);ready()
        assert Atspi.Text.get_text(field(),0,-1)==source,'Native drop did not load the offered folder'
        print('Ubuntu native picker and X11 GTK URI-list drop reached a verified preview.',flush=True)
    assert mode in ('precheck','prepare')
    typed(source);ready();arm()

if __name__=='__main__':
    assert os.environ.get('GITHUB_ACTIONS')=='true' and os.environ.get('TESSERACT_INSTALLER_SMOKE')=='1'
    if sys.argv[1]=='--offer':drag_offer(sys.argv[2])
    else:drive(int(sys.argv[1]),*sys.argv[2:])
