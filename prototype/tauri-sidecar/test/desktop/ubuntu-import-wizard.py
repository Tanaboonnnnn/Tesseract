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
def paste(s, verify=None):
    # Clipboard contains only generated, synthetic test paths in the private Xvfb session.
    with sp.Popen(['xclip','-quiet','-selection','clipboard','-i'],stdin=sp.PIPE,stdout=sp.DEVNULL,stderr=sp.DEVNULL) as owner:
        try:
            owner.stdin.write(s.encode());owner.stdin.close()
            poll('fixture clipboard',lambda: run('xclip','-o','-selection','clipboard')==s,3)
            run('xdotool','key','--clearmodifiers','ctrl+v')
            if verify is None: time.sleep(.24)
            else: poll('native clipboard text readback',verify,6)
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
    def path_node():return nodes('Or enter its full local path',role=Atspi.Role.ENTRY) or nodes('Or enter its full local path',role=Atspi.Role.TEXT)
    def field():return poll('editable path',path_node)
    def enabled():return find('Import workspace').get_state_set().contains(Atspi.StateType.ENABLED)
    def typed(s):
        focus(w)
        assert Atspi.Component.grab_focus(field())
        run('xdotool','key','ctrl+a');paste(s);click('Preview folder')
    def native_choose(s, previous):
        R,S=Atspi.Role,Atspi.StateType
        evidence={'modal':'not mapped','navigation':'unseen','selection':'unseen','returned':'unseen'}
        basename=Path(s).name
        bookmark_label='Synthetic QA source parent'
        def states(obj):
            obj.clear_cache_single()
            return obj.get_state_set()
        def usable(state):
            return state.contains(S.VISIBLE) and state.contains(S.ENABLED) and not state.contains(S.DEFUNCT)
        def classify(value):
            if value==s: return 'expected'
            if value==previous: return 'previous'
            return 'other' if value else 'empty'

        def stage(label, fn, seconds=8):
            def check():
                try: return fn()
                except GLib.Error: return None
            return poll(label,check,seconds)

        def controls(root, match):
            todo=[root]; seen=set(); matches=[]
            while todo:
                obj=todo.pop()
                if obj in seen: continue
                seen.add(obj)
                assert len(seen)<=2000,'GTK chooser accessibility tree exceeded its limit'
                obj.clear_cache_single()
                if match(obj): matches.append(obj)
                n=obj.get_child_count()
                assert 0<=n<=2000,'GTK chooser accessibility child count out of bounds'
                for j in range(n):
                    child=obj.get_child_at_index(j)
                    if child is not None: todo.append(child)
            return matches[0] if len(matches)==1 else None

        def modal_snapshot(chooser, dlg, loc):
            # Read-only diagnostics. Never dump accessible text, external windows,
            # XIDs, screenshot pixels, environment values or filesystem paths.
            from collections import deque
            import re
            view={}
            try:
                if chooser is None or window(CHOOSE,pid)!=chooser: return {'owned-modal':False}
                view['owned-modal']=True
                view['foreground']=int(run('xdotool','getactivewindow'))==int(chooser,16)
                view['x-input-focus']=int(run('xdotool','getwindowfocus','-f'))==int(chooser,16)
                props=run('xprop','-id',chooser,'_NET_WM_WINDOW_TYPE','_NET_WM_STATE','WM_TRANSIENT_FOR')
                parent=re.search(r'WM_TRANSIENT_FOR.*# (0x[0-9a-fA-F]+)',props)
                view['x11-dialog'] = '_NET_WM_WINDOW_TYPE_DIALOG' in props
                view['x11-modal'] = '_NET_WM_STATE_MODAL' in props
                view['x11-transient-for-setup'] = bool(parent and int(parent[1],16)==int(w,16))
            except (sp.SubprocessError,ValueError): view['x11-query-unavailable']=True
            if not view.get('owned-modal'): return view
            if loc is not None:
                try:
                    txt=states(loc)
                    count=Atspi.Text.get_n_selections(loc)
                    n=min(4096,max(0,Atspi.Text.get_character_count(loc)))
                    sel=Atspi.Text.get_selection(loc,0) if count==1 else None
                    view['location-state']={
                        'focused':txt.contains(S.FOCUSED), 'editable':txt.contains(S.EDITABLE),
                        'showing':txt.contains(S.SHOWING), 'chars':n,
                        'caret':min(4096,max(-1,Atspi.Text.get_caret_offset(loc))),
                        'selections':min(8,max(-1,count)),
                        'selected-directory-separator':bool(sel and sel.start_offset==len(s) and sel.end_offset==len(s)+1 and n==len(s)+1),
                    }
                except GLib.Error: view['location-state']='unavailable'
            if dlg is None: return view
            outer=dlg
            ancestor=dlg
            parents=[]
            for _ in range(6):
                ancestor=ancestor.get_parent()
                if ancestor is None or ancestor.get_process_id()!=pid: break
                role=ancestor.get_role()
                if role in (R.APPLICATION,R.DESKTOP_FRAME): break
                matched=role in (R.FILE_CHOOSER,R.DIALOG,R.FRAME,R.WINDOW) and ancestor.get_name()==CHOOSE
                parents.append((role.value_nick,matched))
                if matched: outer=ancestor
            view['owned-ancestors']=parents
            app=outer.get_application()
            if app is not None and app.get_process_id()==pid and loc is not None:
                popups=[]
                for i in range(min(12,app.get_child_count())):
                    candidate=app.get_child_at_index(i)
                    if candidate is None or candidate==outer: continue
                    for rel in (candidate.get_relation_set() or ())[:8]:
                        if rel.get_relation_type()!=Atspi.RelationType.POPUP_FOR: continue
                        if any(rel.get_target(j)==loc for j in range(min(8,rel.get_n_targets()))):
                            st=states(candidate)
                            popups.append((candidate.get_role().value_nick,st.contains(S.SHOWING),st.contains(S.ACTIVE)))
                view['owned-location-popups']=popups
            aliases={'choose folder':'choose-folder','open':'open','select':'select','select folder':'select-folder',
                     'cancel':'cancel','location':'location','search':'search','home':'home'}
            action_names={'click','press','activate','select','toggle','open','expand or contract','dismiss'}
            flags=(S.FOCUSED,S.FOCUSABLE,S.VISIBLE,S.SHOWING,S.ENABLED,S.SENSITIVE,S.IS_DEFAULT,S.MODAL,S.ACTIVE,S.EDITABLE,S.SELECTED)
            interesting=(R.PUSH_BUTTON,R.TOGGLE_BUTTON,R.MENU,R.MENU_ITEM,R.ENTRY,R.TEXT,R.TABLE,R.TREE_TABLE,R.LIST,R.LIST_BOX,R.DIALOG,R.ALERT)
            todo=deque([(outer,0)]); seen=set(); summary={}; controls_seen=[]
            end=time.monotonic()+2
            while todo and len(seen)<220 and time.monotonic()<end:
                obj,depth=todo.popleft()
                if obj in seen: continue
                seen.add(obj)
                try:
                    obj.clear_cache_single()
                    role=obj.get_role()
                    summary[role.value_nick]=summary.get(role.value_nick,0)+1
                    if (role in interesting or depth==0) and len(controls_seen)<30:
                        st=obj.get_state_set()
                        label=aliases.get((obj.get_name() or '').replace('_','').strip().lower().rstrip(':'),'other')
                        actions=[]
                        if 'Action' in obj.get_interfaces():
                            for index in range(min(6,Atspi.Action.get_n_actions(obj))):
                                k=(Atspi.Action.get_action_name(obj,index) or '').lower()
                                actions.append(k if k in action_names else 'other')
                        controls_seen.append((depth,role.value_nick,label,[x.value_nick for x in flags if st.contains(x)],actions))
                    if depth<12:
                        for j in range(min(56,obj.get_child_count())):
                            child=obj.get_child_at_index(j)
                            if child is not None: todo.append((child,depth+1))
                except GLib.Error: continue
            view['roles']=summary
            view['controls']=controls_seen
            view['scan-limited']=bool(todo)
            return view

        def safe_snapshot(chooser, dlg, loc):
            try: return modal_snapshot(chooser,dlg,loc)
            except Exception: return {'diagnostic':'unavailable'}

        def report_status():
            known={
                'Ready to import.':'ready',
                'No folder selected.':'cancelled',
                'The folder picker could not open.':'picker-failed',
                'Inspecting the folder.':'inspecting',
                'Choose one absolute local data folder.':'invalid-source',
                'A writer or database companion was detected.':'source-busy',
                'Setup cannot verify this Classroom database journal mode.':'journal-refused',
                'The selected folder could not be verified.':'incompatible',
                'This is not a complete supported layout.':'ineligible',
                'The bundled importer did not finish.':'helper-failed',
            }
            return next((code for prefix,code in known.items() if nodes(prefix=prefix)),'other-or-unreadable')

        def visible_enabled(obj):
            st=states(obj)
            return usable(st) and st.contains(S.SHOWING) and st.contains(S.SENSITIVE)

        def labeled(obj, label):
            # GTK sidebar rows and Name cells can wrap their text in a child.
            # Examine only a small subtree of the verified row/cell, never log it.
            todo=[obj]; seen=set()
            while todo and len(seen)<16:
                item=todo.pop()
                if item is None or item in seen: continue
                seen.add(item)
                item.clear_cache_single()
                if item.get_name()==label: return True
                if 'Text' in item.get_interfaces():
                    n=Atspi.Text.get_character_count(item)
                    if n==len(label) and Atspi.Text.get_text(item,0,n)==label: return True
                for i in range(min(8,item.get_child_count())):
                    todo.append(item.get_child_at_index(i))
            return False

        chooser=dlg=None
        before_accept=None
        try:
            click('Choose folder')
            chooser=stage('owned GTK folder chooser mapped',lambda:window(CHOOSE,pid))
            evidence['modal']='mapped'
            focus(chooser)
            dlg=stage('owned native GTK chooser accessibility surface',lambda:next(
                (obj for role in (R.FILE_CHOOSER,R.DIALOG,R.FRAME,R.WINDOW)
                 if (obj:=nodes(CHOOSE,role=role)) is not None),None))

            def foreground():
                return window(CHOOSE,pid)==chooser and int(run('xdotool','getactivewindow'))==int(chooser,16)
            def default_choose(obj):
                return (obj.get_role()==R.PUSH_BUTTON and (obj.get_name() or '').lower()=='choose folder'
                        and states(obj).contains(S.IS_DEFAULT))
            def proven_table():
                table=controls(dlg,lambda obj:obj.get_role() in (R.TABLE,R.TREE_TABLE)
                               and 'Table' in obj.get_interfaces() and visible_enabled(obj))
                if table is None: return None
                nrows=Atspi.Table.get_n_rows(table)
                ncols=Atspi.Table.get_n_columns(table)
                evidence['table-shape']=(min(64,max(-1,nrows)),min(12,max(-1,ncols)))
                if nrows!=2 or not 0<ncols<=12: return None
                columns=[j for j in range(ncols) if Atspi.Table.get_column_description(table,j)=='Name'
                         or labeled(Atspi.Table.get_column_header(table,j),'Name')]
                if len(columns)!=1: return None
                names={}
                for i in range(nrows):
                    cell=Atspi.Table.get_accessible_at(table,i,columns[0])
                    hits=[key for key in (basename,'sidecar-profile') if labeled(cell,key)]
                    if len(hits)!=1 or hits[0] in names: return None
                    names[hits[0]]=i
                return table,names[basename]

            if proven_table() is None:
                def mark(obj):
                    return obj.get_role()==R.LIST_ITEM and visible_enabled(obj) and labeled(obj,bookmark_label)
                bookmark=stage('exact synthetic GTK Places bookmark',lambda:controls(dlg,mark))
                sidebar=bookmark.get_parent()
                index=bookmark.get_index_in_parent()
                assert (sidebar is not None and sidebar.get_role()==R.LIST_BOX
                        and 'Selection' in sidebar.get_interfaces() and 0<=index<sidebar.get_child_count()
                        and sidebar.get_child_at_index(index)==bookmark),'Bookmark is not in the native GTK sidebar'
                assert foreground(),'Owned GTK chooser lost foreground before sidebar selection'
                assert Atspi.Component.grab_focus(bookmark),'Cannot focus the native GTK Places bookmark'
                def chosen_bookmark():
                    return (Atspi.Selection.get_n_selected_children(sidebar)==1
                            and Atspi.Selection.get_selected_child(sidebar,0)==bookmark)
                def focused_bookmark():
                    return chosen_bookmark() and states(bookmark).contains(S.FOCUSED)
                if not chosen_bookmark():
                    assert Atspi.Selection.select_child(sidebar,index),'Cannot select the native GTK Places bookmark'
                stage('exact GTK bookmark selected and focused',focused_bookmark)
                if proven_table() is None:
                    assert foreground() and focused_bookmark(), (
                        'GTK bookmark selection or focus changed before navigation')
                    # GTK Space activates the focused list-box row, not the
                    # dialog default. This only navigates to the bookmarked parent.
                    run('xdotool','key','--clearmodifiers','space')
                    evidence['navigation']='bookmark-activated'
                else: evidence['navigation']='bookmark-selected'
            else: evidence['navigation']='fixture-parent-already-visible'

            table,row=stage('native GTK Name table in the exact fixture parent',
                            lambda:proven_table() if foreground() else None,12)
            evidence['table']='exact-fixture-name-rows'
            assert Atspi.Component.grab_focus(table),'Cannot focus the native GTK file list'
            def selected():
                return (list(Atspi.Table.get_selected_rows(table) or ())==[row]
                        and Atspi.Table.is_row_selected(table,row))
            if not selected():
                assert Atspi.Table.add_row_selection(table,row),'Cannot select the exact native GTK Name row'
            stage('only the exact native fixture row is selected',selected)
            evidence['selection']='exact-gtk-row'
            button=stage('enabled, sensitive native GTK Choose after actual row selection',lambda:
                         controls(dlg,lambda obj:default_choose(obj) and visible_enabled(obj)))
            before_accept=safe_snapshot(chooser,dlg,None)
            assert foreground() and proven_table()==(table,row) and selected() and visible_enabled(button), (
                'GTK chooser, exact selected row or affirmative state changed before accepting')
            assert Atspi.Action.do_action(button,0),'Single native GTK default Choose action failed'
            evidence['activation']='native-default-choose'
            stage('native chooser closes after its one affirmative response',lambda:window(CHOOSE,pid) is None,12)
            evidence['modal']='closed'

            def returned():
                obj=path_node()
                if obj is None: return False
                evidence['returned']=classify(Atspi.Text.get_text(obj,0,-1))
                return evidence['returned']=='expected'
            stage('wizard received the exact folder from the GTK chooser',returned)
            stage('GTK chooser preview reached Ready to import.',lambda:nodes('Ready to import.'),18)
            assert returned(),'GTK chooser preview changed the selected folder'
            consent=states(find('I stopped all writers',R.CHECK_BOX))
            confirm=states(find('Import workspace',R.PUSH_BUTTON))
            assert usable(consent) and consent.contains(S.CHECKABLE) and not consent.contains(S.CHECKED)
            assert not consent.contains(S.INDETERMINATE),'Picker retained indeterminate consent'
            assert confirm.contains(S.VISIBLE) and not confirm.contains(S.DEFUNCT)
            assert not confirm.contains(S.ENABLED) and not confirm.contains(S.SENSITIVE),'Picker armed Import'
        except AssertionError as e:
            if chooser is not None:
                import json
                print('GTK modal diagnostic: '+json.dumps({
                    'before-accept':before_accept,'after-failure':safe_snapshot(chooser,dlg,None)
                },separators=(',',':')),file=sys.stderr,flush=True)
            evidence['status']=report_status()
            # Only fixed stage names and categories are reported, never path text or raw UI.
            raise AssertionError(f'{e}; GTK chooser evidence = {evidence}') from None
        print(f"Ubuntu native GTK chooser returned the exact fixture and reached a gated preview "
              f"(native row: {evidence['selection']}).",flush=True)

    def arm():
        R,S=Atspi.Role,Atspi.StateType
        choices={
            'Original workspace':'original',
            'Complete backup made while all writers were stopped':'backup',
            'Partial or unknown copy (preview only)':'unknown',
        }
        shape={}
        def states(obj):
            # libatspi caches GetState, but this polling driver has no event loop.
            obj.clear_cache_single()
            return obj.get_state_set()

        def choice_label(obj, document, membership):
            labels={obj.get_name()}
            # Read label relations only inside this exact owned document.
            for relation in (obj.get_relation_set() or ())[:8]:
                if relation.get_relation_type()!=Atspi.RelationType.LABELLED_BY: continue
                for i in range(min(8,relation.get_n_targets())):
                    label=relation.get_target(i)
                    if membership.get(label)!=document: continue
                    labels.add(label.get_name())
                    if 'Text' in label.get_interfaces():
                        n=Atspi.Text.get_character_count(label)
                        if 0<n<=96: labels.add(Atspi.Text.get_text(label,0,n))
            names=labels.intersection(choices)
            return choices[next(iter(names))] if len(names)==1 else None

        def radios():
            shape.clear()
            shape.update(documents=0,radios=0,recognized=0)
            found={}; membership={}; candidates=[]
            try:
                desktop=Atspi.get_desktop(0)
                for i in range(desktop.get_child_count()):
                    app=desktop.get_child_at_index(i)
                    if app is None or app.get_process_id()!=pid: continue
                    todo=[(app,None)]; seen=set()
                    while todo:
                        obj,document=todo.pop()
                        if obj in seen: continue
                        seen.add(obj)
                        assert len(seen)<=2500,'Owned radio tree exceeded its limit'
                        obj.clear_cache_single()
                        role=obj.get_role()
                        if role in (R.DOCUMENT_WEB,R.DOCUMENT_FRAME):
                            document=obj;shape['documents']+=1
                        if document is not None:
                            membership[obj]=document
                            if role==R.RADIO_BUTTON: candidates.append((obj,document))
                        n=obj.get_child_count()
                        assert 0<=n<=2500,'Unexpected owned accessible child count'
                        for j in range(n):
                            child=obj.get_child_at_index(j)
                            if child is not None: todo.append((child,document))
                shape['radios']=len(candidates)
                if len(candidates)!=len(choices): return None
                for obj,document in candidates:
                    key=choice_label(obj,document,membership)
                    if key is None or key in found: return None
                    shape['recognized']+=1
                    found[key]=obj
            except GLib.Error: return None
            return found
        try: options=poll('three uniquely labeled owned provenance radios',radios,8)
        except AssertionError as e:
            raise AssertionError(f'{e}; provenance control counts = {shape}') from None
        consent=find('I stopped all writers',R.CHECK_BOX)
        confirm=find('Import workspace',R.PUSH_BUTTON)

        def readable(state):
            return (state.contains(S.VISIBLE) and not state.contains(S.DEFUNCT)
                    and not state.contains(S.INDETERMINATE))

        def expect(label, kind, checked, armed):
            want=((kind,) if kind else (),checked,armed)
            observed='unavailable'
            consecutive=0
            def stable():
                nonlocal observed,consecutive
                try:
                    options_state={k:states(obj) for k,obj in options.items()}
                    box,button=states(consent),states(confirm)
                    if (all(readable(x) and x.contains(S.ENABLED) for x in options_state.values())
                            and readable(box) and box.contains(S.CHECKABLE) and box.contains(S.ENABLED)
                            and readable(button) and button.contains(S.ENABLED)==button.contains(S.SENSITIVE)):
                        selected=tuple(k for k,x in options_state.items() if x.contains(S.CHECKED))
                        observed=(selected,box.contains(S.CHECKED),button.contains(S.ENABLED))
                    else: observed='unavailable'
                except GLib.Error: observed='unavailable'
                consecutive=consecutive+1 if observed==want else 0
                return consecutive>=2
            try: poll(label,stable,5)
            except AssertionError as e:
                # Fixed aliases and booleans only, no real accessible text or source paths.
                raise AssertionError(f'{e}; observed (provenance radios, consent, import) = {observed}') from None

        focus(w)
        expect('initial radios all clear, consent off and Import disabled',None,False,False)
        assert Atspi.Action.do_action(options['unknown'],0),'Unknown provenance radio action failed'
        expect('only Unknown selected, consent off and Import disabled','unknown',False,False)
        assert Atspi.Action.do_action(consent,0),'Unknown consent toggle failed'
        expect('Unknown with consent checked must not enable Import','unknown',True,False)
        assert Atspi.Action.do_action(options['original'],0),'Original provenance radio action failed'
        expect('only Original selected, consent automatically reset and Import disabled','original',False,False)
        assert Atspi.Action.do_action(consent,0),'Original consent toggle failed'
        expect('verified Original and fresh consent enable Import','original',True,True)
        print('Ubuntu native provenance and offline consent transitions verified.',flush=True)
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
        stale_main=str(Path(wal).parent/'stale main only')
        typed(stale_main)
        poll('incomplete WAL-mode main refusal',lambda:nodes(prefix='Setup cannot verify this Classroom database journal mode.'))
        native_choose(source,stale_main)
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
