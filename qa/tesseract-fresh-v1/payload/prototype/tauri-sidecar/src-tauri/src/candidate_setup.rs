// Only compiled into the installed Candidate. There are no import HTTP endpoints or filesystem plugins.
use super::{
    candidate_paths::CandidatePaths, launch_session, resource_root, Opts, Result as AppResult,
    DEFAULT_PORT,
};
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const WIZARD: &str = "candidate-setup";
type Reply<T> = std::result::Result<T, String>;
struct Receipt {
    path: PathBuf,
    classroom: bool,
    digest: String,
    token: String,
}
struct Setup {
    paths: CandidatePaths,
    receipt: Mutex<Option<Receipt>>,
    busy: Arc<AtomicBool>,
}
struct Busy(Arc<AtomicBool>);
impl Drop for Busy {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}
#[derive(Clone,Copy)]
enum Operation { DefaultSetup, NativePlacement }
#[cfg(all(windows,feature="workspace-native-fresh-shell"))]
fn operation_allowed(operation:Operation, mode:crate::workspace_gate::native_location::fresh_genesis::FreshMode)
    ->Reply<()>{
    use crate::workspace_gate::native_location::fresh_genesis::FreshMode;
    match (operation,mode){
        (Operation::NativePlacement,FreshMode::Fresh)=>Ok(()),
        (_,FreshMode::Legacy)=>Err("LEGACY_PRESENT".into()),
        (_,FreshMode::Protected)=>Err("PLACEMENT_PENDING".into()),
        // The opt-in first-run wizard has exactly one write-capable route.
        // Stock package builds retain their existing setup behavior.
        (Operation::DefaultSetup,FreshMode::Fresh)=>Err("NATIVE_PLACEMENT_REQUIRED".into()),
    }
}
fn begin(s: &Setup, operation: Operation) -> Reply<Busy> {
    s.busy
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .map_err(|_| "BUSY")?;
    let busy = Busy(Arc::clone(&s.busy));
    #[cfg(all(windows,feature="workspace-native-fresh-shell"))]
    {
        use crate::workspace_gate::native_location::fresh_genesis::inspect_mode;
        operation_allowed(operation,inspect_mode().map_err(|_|"PLACEMENT_PENDING")?)?;
    }
    #[cfg(not(all(windows,feature="workspace-native-fresh-shell")))]
    let _ = operation;
    if s.paths.has_workspace().unwrap_or(true) {
        return Err("DESTINATION_EXISTS".into());
    }
    Ok(busy)
}
fn bundled(u: &tauri::Url, page: &str) -> bool {
    // Tauri keeps the bare packaged URL for WebviewUrl::App("index.html") on Linux.
    let index_root = page == "/index.html"
        && (u.path() == "/" || cfg!(target_os = "linux") && u.as_str() == "tauri://localhost");
    let origin = if cfg!(windows) {
        u.scheme() == "http" && u.host_str() == Some("tauri.localhost")
    } else {
        u.scheme() == "tauri" && u.host_str() == Some("localhost")
    };
    origin
        && u.port().is_none()
        && u.username().is_empty()
        && u.password().is_none()
        && u.query().is_none()
        && u.fragment().is_none()
        && (u.path() == page || index_root)
}
fn authorize(w: &WebviewWindow) -> Reply<()> {
    if w.label() != WIZARD || !w.url().is_ok_and(|u| bundled(&u, "/index.html")) {
        return Err("DENIED".into());
    }
    Ok(())
}
pub fn workspace_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{MenuBuilder, SubmenuBuilder};
    let workspace = SubmenuBuilder::new(app, "Workspace")
        .text("existing-import", "Import a data folder…")
        .build()?;
    MenuBuilder::new(app).item(&workspace).build()
}
pub fn existing_info(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("existing-import-info") {
        let _ = w.set_focus();
        return;
    }
    let Some(s) = app.try_state::<super::Session>() else {
        return;
    };
    let profile = s._temp.path().join("import-info");
    let _ = WebviewWindowBuilder::new(
        app,
        "existing-import-info",
        WebviewUrl::App("existing.html".into()),
    )
    .title("Workspace import")
    .inner_size(590., 360.)
    .data_directory(profile)
    .on_navigation(|u| bundled(u, "/existing.html"))
    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
    .build();
}
pub fn blocked(app: &AppHandle) -> AppResult<()> {
    let profile = tempfile::Builder::new()
        .prefix("tesseract-setup-info-")
        .tempdir()?;
    WebviewWindowBuilder::new(
        app,
        "blocked-import-info",
        WebviewUrl::App("existing.html".into()),
    )
    .title("Candidate workspace already exists")
    .inner_size(590., 360.)
    .data_directory(profile.path().to_owned())
    .incognito(true)
    .on_navigation(|u| bundled(u, "/existing.html"))
    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
    .build()?;
    struct BlockedLease {
        _profile: tempfile::TempDir,
    }
    app.manage(BlockedLease { _profile: profile });
    Ok(())
}
pub fn open(app: &AppHandle, paths: CandidatePaths) -> AppResult<()> {
    // Fresh per-run browser profile, distinct from both the previous wizard and course-rendering WebView.
    let profile = tempfile::Builder::new()
        .prefix(".setup-view-")
        .tempdir_in(&paths.root)?;
    let profile_path = profile.path().to_owned();
    struct ViewLease {
        _profile: tempfile::TempDir,
    }
    app.manage(ViewLease { _profile: profile });
    app.manage(Setup {
        paths,
        receipt: Mutex::new(None),
        busy: Arc::new(AtomicBool::new(false)),
    });
    let builder = WebviewWindowBuilder::new(app, WIZARD, WebviewUrl::App("index.html".into()))
        .title("Set up Tesseract Desktop Candidate")
        .inner_size(810., 800.)
        .min_inner_size(400., 420.)
        .data_directory(profile_path)
        .incognito(true)
        .on_navigation(|u| bundled(u, "/index.html"))
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny);
    #[cfg(all(windows,feature="workspace-native-fresh-shell"))]
    let builder = builder.menu(fresh_placement_menu(app)?).on_menu_event(|window,event|{
        if event.id().as_ref()=="fresh-workspace-location"{
            use tauri::Manager;
            if let Some(wizard)=window.app_handle().get_webview_window(WIZARD){
                if let Err(reason)=native_first_placement(&wizard){
                    report_native_placement(&wizard,&reason);
                }
            }
        }
    });
    let w=builder.build()?;
    let a = app.clone();
    w.on_window_event(move |event| match event {
        tauri::WindowEvent::CloseRequested { api, .. }
            if a.try_state::<Setup>()
                .is_some_and(|s| s.busy.load(Ordering::Acquire)) =>
        {
            api.prevent_close()
        }
        tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
            drop_folder(&a, paths)
        }
        _ => {}
    });
    let a = app.clone();
    w.on_webview_event(move |event| {
        if let tauri::WebviewEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
            drop_folder(&a, paths);
        }
    });
    Ok(())
}
#[cfg(all(windows,feature="workspace-native-fresh-shell"))]
pub(crate) struct FreshPlacement {
    pub(crate) active: crate::workspace_gate::native_location::fresh_genesis::ActiveFresh,
    pub(crate) bundle: SealedFreshBundle,
}
#[cfg(all(windows,feature="workspace-native-fresh-shell"))]
pub(crate) struct SealedFreshBundle {
    resources:PathBuf,
    pins:Vec<crate::workspace_gate::native_location::PinnedBundleFile>,
    closure:crate::workspace_gate::native_location::p5_closure::PinnedP5Closure,
}
#[cfg(all(windows,feature="workspace-native-fresh-shell"))]
impl SealedFreshBundle{
    pub(crate) fn revalidate(&self,resources:&Path)->Reply<()>{
        if resources!=self.resources{return Err("PLACEMENT_UNAVAILABLE".into())}
        self.closure.revalidate().map_err(|_|"PLACEMENT_UNAVAILABLE")?;
        self.pins.iter().try_for_each(|pin|pin.revalidate().map_err(|_|"PLACEMENT_UNAVAILABLE".into()))
    }
}
#[cfg(all(windows,feature="workspace-native-fresh-shell"))]
pub(crate) fn sealed_fresh_bundle(app:&AppHandle)->Reply<SealedFreshBundle>{
    use crate::workspace_gate::native_location::PinnedBundleFile;
    use sha2::{Digest,Sha256};
    let exe=std::env::current_exe().map_err(|_|"PLACEMENT_UNAVAILABLE")?;
    let install=exe.parent().ok_or("PLACEMENT_UNAVAILABLE")?;
    let resources=resource_root(app).map_err(|_|"PLACEMENT_UNAVAILABLE")?;
    if resources!=install.join("p5"){return Err("PLACEMENT_UNAVAILABLE".into())}
    let pinned=[(install.join("tesseract-sidecar.exe"),option_env!("TESS_BUILD_FRESH_SIDECAR_SHA256")),
        (resources.join("node/node.exe"),option_env!("TESS_BUILD_NODE_SHA256")),
        (resources.join("backend/server.mjs"),option_env!("TESS_BUILD_SERVER_SHA256")),
        (resources.join("backend/mcp-stdio.mjs"),option_env!("TESS_BUILD_MCP_SHA256")),
        (resources.join("web/index.html"),option_env!("TESS_BUILD_WEB_INDEX_SHA256"))];
    let mut pins=Vec::new();
    for (path,declared) in pinned{
        let declared=declared.ok_or("PLACEMENT_UNAVAILABLE")?;
        if declared.len()!=64||!declared.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b)){
            return Err("PLACEMENT_UNAVAILABLE".into());
        }
        let pinned=PinnedBundleFile::open(&path.components().collect::<PathBuf>()).map_err(|_|"PLACEMENT_UNAVAILABLE")?;
        let mut file=pinned.handle();
        let mut hash=Sha256::new();
        let mut buffer=[0u8;65536];
        loop{
            let length=file.read(&mut buffer).map_err(|_|"PLACEMENT_UNAVAILABLE")?;
            if length==0{break}
            hash.update(&buffer[..length]);
        }
        if format!("{:x}",hash.finalize())!=declared{return Err("PLACEMENT_UNAVAILABLE".into())}
        pinned.revalidate().map_err(|_|"PLACEMENT_UNAVAILABLE")?;
        pins.push(pinned);
    }
    use crate::workspace_gate::{GateError,native_location::p5_closure::PinnedP5Closure};
    let closure=PinnedP5Closure::open(&resources,|file|{
        use std::io::Seek;
        let err=|_|GateError::UnsafeGate;
        let mut stream=file.try_clone().map_err(err)?;
        stream.rewind().map_err(err)?;
        let mut hash=Sha256::new();
        let mut buffer=[0;65536];
        loop{
            let n=stream.read(&mut buffer).map_err(err)?;
            if n==0{break}
            hash.update(&buffer[..n]);
        }
        Ok(format!("{:x}",hash.finalize()))
    }).map_err(|_|"PLACEMENT_UNAVAILABLE")?;
    Ok(SealedFreshBundle{resources,pins,closure})
}
#[cfg(all(windows,feature="workspace-native-fresh-shell"))]
fn fresh_placement_menu(app:&AppHandle)->tauri::Result<tauri::menu::Menu<tauri::Wry>>{
    use tauri::menu::{MenuBuilder,SubmenuBuilder};
    let workspace=SubmenuBuilder::new(app,"Workspace")
      .text("fresh-workspace-location","Choose where to store a new workspace…").build()?;
    MenuBuilder::new(app).item(&workspace).build()
}
#[cfg(all(windows,feature="workspace-native-fresh-shell"))]
fn native_first_placement(w:&WebviewWindow)->Reply<()>{
    authorize(w)?;
    let s=w.state::<Setup>();
    let busy=begin(&s,Operation::NativePlacement)?;
    // The stock Shell browser must execute with its exact owned HWND on the
    // main thread. Never create a WebView2 window from this synchronous menu
    // handler: WebviewWindowBuilder documents a Windows deadlock there.
    let bundle=sealed_fresh_bundle(w.app_handle())?;
    let chosen=choose_on_main(w)?.ok_or("PICKER_CANCELLED")?;
    let selected=s.paths.clone();
    let wizard=w.clone();
    thread::Builder::new().name("tesseract-fresh-placement".into())
        .spawn(move||{
            let _busy=busy;
            if let Err(reason)=complete_native_placement(&wizard,selected,bundle,&chosen){
                report_native_placement(&wizard,&reason);
            }
        }).map_err(|_|"PLACEMENT_REFUSED")?;
    Ok(())
}
#[cfg(all(windows,feature="workspace-native-fresh-shell"))]
fn complete_native_placement(w:&WebviewWindow,mut selected:CandidatePaths,bundle:SealedFreshBundle,chosen:&str)->Reply<()>{
    use crate::workspace_gate::native_location::fresh_genesis::{prepare_fresh,FreshError};
    authorize(w)?;
    let stage=prepare_fresh(Path::new(chosen)).map_err(|e| match e{
        FreshError::LegacyPresent=>"LEGACY_PRESENT",_=>"PLACEMENT_REFUSED",
    })?;
    let active=stage.activate_fresh().map_err(|_|"PLACEMENT_REFUSED")?;
    selected.workspace=active.workspace().to_owned();
    selected.home=active.home_path().to_owned();
    selected.webview=active.webview_path().to_owned();
    w.app_handle().manage(FreshPlacement{active,bundle});
    enter_with_options(w,&selected,Opts{native_fresh:true,..Opts::default()})
}
#[cfg(all(windows,feature="workspace-native-fresh-shell"))]
fn report_native_placement(w:&WebviewWindow,reason:&str){
    if authorize(w).is_err(){return}
    let msg=match reason{
        "PICKER_CANCELLED"=>return,
        "LEGACY_PRESENT"=>"This setup cannot move old work. The old data has not been changed.",
        "BUSY"=>return,
        _=>"Workspace setup was not completed. Keep the original and restart the app to check before doing anything else.",
    };
    let _=w.eval(format!("document.getElementById('status').textContent={}",json!(msg)));
}
fn drop_folder(app: &AppHandle, paths: &[PathBuf]) {
    let Some(w) = app.get_webview_window(WIZARD) else {
        return;
    };
    if authorize(&w).is_err() {
        return;
    }
    let (path, reason) = match paths {
        [p] => match p.to_str() {
            Some(s) if s.len() <= 4096 => (Some(s), None),
            _ => (None, Some("INVALID_SOURCE")),
        },
        _ => (None, Some("MULTIPLE")),
    };
    // Data is JSON-encoded for the fixed private page, never concatenated as executable source or URL.
    let _ = w.eval(format!(
        "window.tesseractFolderDropped?.({}, {})",
        json!(path),
        json!(reason)
    ));
}

#[cfg(target_os = "linux")]
fn mountpoint(s: &str) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStringExt;
    let mut out = Vec::new();
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' {
            let n = match b.get(i + 1..i + 4)? {
                b"040" => 32,
                b"011" => 9,
                b"012" => 10,
                b"134" => 92,
                _ => return None,
            };
            out.push(n);
            i += 4;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    Some(std::ffi::OsString::from_vec(out).into())
}
#[cfg(target_os = "linux")]
fn local_backing(path: &Path) -> bool {
    let Ok(map) = fs::read_to_string("/proc/self/mountinfo") else {
        return false;
    };
    let mut best = 0;
    let mut allowed = false;
    for row in map.lines() {
        let Some((left, right)) = row.split_once(" - ") else {
            return false;
        };
        let Some(p) = left.split_ascii_whitespace().nth(4).and_then(mountpoint) else {
            return false;
        };
        if p != path && p.starts_with(path) {
            return false;
        } // don't walk/probe a nested mount
        if path.starts_with(&p) {
            let local = matches!(
                right.split_ascii_whitespace().next(),
                Some(
                    "ext2"
                        | "ext3"
                        | "ext4"
                        | "xfs"
                        | "btrfs"
                        | "overlay"
                        | "tmpfs"
                        | "iso9660"
                        | "udf"
                        | "vfat"
                        | "ntfs"
                        | "ntfs3"
                        | "exfat"
                )
            );
            // autofs/network mount on any ancestor must not be probed, including symlink inspection.
            if !local {
                return false;
            }
            let len = p.components().count();
            if len >= best {
                best = len;
                allowed = local;
            }
        }
    }
    best != 0 && allowed
}
#[cfg(windows)]
fn local_backing(path: &Path) -> bool {
    use std::path::Prefix;
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return false;
    };
    let Prefix::Disk(d) = prefix.kind() else {
        return false;
    };
    let root = [d as u16, 58, 92, 0];
    #[link(name = "kernel32")]
    extern "system" {
        fn GetDriveTypeW(p: *const u16) -> u32;
    }
    matches!(unsafe { GetDriveTypeW(root.as_ptr()) }, 2 | 3 | 5 | 6)
}
fn source_path(input: &str, paths: &CandidatePaths) -> Reply<PathBuf> {
    #[cfg(windows)]
    let input = input
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or(input);
    if input.is_empty()
        || input.len() > 4096
        || input.chars().any(char::is_control)
        || input.starts_with("//")
        || input.starts_with("\\\\")
        || input.split(['/', '\\']).any(|p| matches!(p, "." | ".."))
    {
        return Err("INVALID_SOURCE".into());
    }
    #[cfg(windows)]
    if input.as_bytes().get(1) != Some(&b':')
        || input.get(2..).is_none_or(|s| s.contains([':', '"']))
    {
        return Err("INVALID_SOURCE".into());
    }
    let p = Path::new(input);
    if !p.is_absolute()
        || p.parent().is_none()
        || p.components()
            .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
        || !local_backing(p)
    {
        return Err("INVALID_SOURCE".into());
    }
    let ancestors: Vec<_> = p.ancestors().collect();
    for ancestor in ancestors.into_iter().rev() {
        let m = fs::symlink_metadata(ancestor).map_err(|_| "INVALID_SOURCE")?;
        if !m.is_dir() || m.file_type().is_symlink() {
            return Err("INVALID_SOURCE".into());
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if m.file_attributes() & (0x400 | 0x1000 | 0x400000 | 0x40000) != 0 {
                return Err("INVALID_SOURCE".into());
            }
        }
    }
    let actual = dunce::canonicalize(p).map_err(|_| "INVALID_SOURCE")?;
    let comparable = |p: &Path| {
        if cfg!(windows) {
            PathBuf::from(p.to_string_lossy().to_lowercase())
        } else {
            p.to_owned()
        }
    };
    let a = comparable(&actual);
    let root = comparable(&paths.root);
    if a.starts_with(&root) || root.starts_with(&a) {
        return Err("INVALID_SOURCE".into());
    }
    for key in [
        "HOME",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
        "XDG_DATA_HOME",
    ] {
        if std::env::var_os(key).is_some_and(|v| comparable(Path::new(&v)) == a) {
            return Err("INVALID_SOURCE".into());
        }
    }
    #[cfg(windows)]
    check_source_attributes(&actual)?;
    Ok(actual)
}

// Do not hydrate a cloud placeholder or cross a junction during Node inspection. Only inspect metadata,
// never the contents of a skipped file or an unrelated top-level folder. Repeat before every helper run.
#[cfg(windows)]
fn check_source_attributes(root: &Path) -> Reply<()> {
    use std::os::windows::fs::MetadataExt;
    const UNSAFE: u32 = 0x400 | 0x1000 | 0x400000 | 0x40000;
    let mut left = 20_000u32;
    let mut dirs = vec![(root.to_owned(), 0)];
    while let Some((dir, depth)) = dirs.pop() {
        for entry in fs::read_dir(dir).map_err(|_| "ACCESS_DENIED")? {
            left = left.checked_sub(1).ok_or("LIMIT_EXCEEDED")?;
            let entry = entry.map_err(|_| "ACCESS_DENIED")?;
            let name = entry.file_name();
            let name = name.to_str().ok_or("INVALID_SOURCE")?;
            if depth == 0
                && !matches!(
                    name,
                    "goals"
                        | "projects"
                        | "learning"
                        | "skills"
                        | "assessments"
                        | "quizzes"
                        | "notes"
                        | "schedule"
                        | "inbox"
                        | "attachments"
                        | ".classroom"
                        | ".fieldbook-resume.json"
                )
            {
                continue;
            }
            let m = fs::symlink_metadata(entry.path()).map_err(|_| "ACCESS_DENIED")?;
            if m.file_attributes() & UNSAFE != 0 {
                return Err("UNSAFE_PATH".into());
            }
            if m.is_dir() {
                if depth >= 5 {
                    return Err("UNSAFE_PATH".into());
                }
                dirs.push((entry.path(), depth + 1));
            }
        }
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn choose_on_main(w: &WebviewWindow) -> Reply<Option<String>> {
    use gtk::prelude::{FileChooserExt, NativeDialogExt};
    let parent = w.gtk_window().map_err(|_| "PICKER_FAILED")?;
    let dlg = gtk::FileChooserNative::new(
        Some("Choose a Tesseract data folder"),
        Some(&parent),
        gtk::FileChooserAction::SelectFolder,
        Some("Choose folder"),
        Some("Cancel"),
    );
    dlg.set_local_only(true);
    dlg.set_select_multiple(false);
    dlg.set_create_folders(false);
    dlg.set_modal(true);
    if dlg.run() != gtk::ResponseType::Accept {
        return Ok(None);
    }
    dlg.filename()
        .and_then(|p| p.to_str().map(str::to_owned))
        .map(Some)
        .ok_or_else(|| "INVALID_SOURCE".into())
}
#[cfg(windows)]
fn choose_on_main(w: &WebviewWindow) -> Reply<Option<String>> {
    use std::ffi::c_void;
    #[repr(C)]
    struct Browse {
        owner: isize,
        root: *const c_void,
        display: *mut u16,
        title: *const u16,
        flags: u32,
        callback: usize,
        param: isize,
        image: i32,
    }
    #[link(name = "shell32")]
    extern "system" {
        fn SHBrowseForFolderW(info: *mut Browse) -> *mut c_void;
        fn SHGetPathFromIDListEx(id: *const c_void, path: *mut u16, len: u32, flags: u32) -> i32;
    }
    #[link(name = "ole32")]
    extern "system" {
        fn CoTaskMemFree(p: *mut c_void);
    }
    let owner = w.hwnd().map_err(|_| "PICKER_FAILED")?.0 as isize;
    let title: Vec<_> = "Choose a Tesseract data folder"
        .encode_utf16()
        .chain(Some(0))
        .collect();
    let mut display = [0u16; 260];
    let mut info = Browse {
        owner,
        root: std::ptr::null(),
        display: display.as_mut_ptr(),
        title: title.as_ptr(),
        flags: 0x1 | 0x10 | 0x40 | 0x200,
        callback: 0,
        param: 0,
        image: 0,
    };
    let id = unsafe { SHBrowseForFolderW(&mut info) };
    if id.is_null() {
        return Ok(None);
    }
    let mut path = vec![0u16; 32768];
    let ok = unsafe { SHGetPathFromIDListEx(id, path.as_mut_ptr(), path.len() as u32, 0) };
    unsafe { CoTaskMemFree(id) };
    if ok == 0 {
        return Err("INVALID_SOURCE".into());
    }
    let n = path.iter().position(|&c| c == 0).ok_or("INVALID_SOURCE")?;
    String::from_utf16(&path[..n])
        .map(Some)
        .map_err(|_| "INVALID_SOURCE".into())
}

#[tauri::command]
pub async fn import_choose(window: WebviewWindow) -> Reply<Option<String>> {
    authorize(&window)?;
    let state = window.state::<Setup>();
    let _busy = begin(&state,Operation::DefaultSetup)?;
    *state.receipt.lock().map_err(|_| "BUSY")? = None;
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let w = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = tx.send(choose_on_main(&w));
        })
        .map_err(|_| "PICKER_FAILED")?;
    rx.recv().map_err(|_| "PICKER_FAILED")?
}

fn code(s: &str) -> &'static str {
    match s {
        "UNSUPPORTED_CLASSROOM_JOURNAL" => "UNSUPPORTED_CLASSROOM_JOURNAL",
        "SOURCE_BUSY" => "SOURCE_BUSY",
        "SOURCE_CHANGED" | "SOURCE_MISSING_OR_CHANGED" => "SOURCE_CHANGED",
        "ACTIVE_VISUALS_UNSUPPORTED" => "ACTIVE_VISUALS_UNSUPPORTED",
        "MISSING_CLASSROOM"
        | "UNSUPPORTED_CLASSROOM_SCHEMA"
        | "UNSUPPORTED_CLASSROOM_CONTENT"
        | "INVALID_CLASSROOM" => "UNSUPPORTED_CLASSROOM",
        "MISSING_REFERENCE" | "INVALID_RESUME" => "MISSING_REFERENCE",
        "PATH_COLLISION" => "PATH_COLLISION",
        "ACCESS_DENIED" => "ACCESS_DENIED",
        "LIMIT_EXCEEDED" => "LIMIT_EXCEEDED",
        "INVALID_PATH" | "WRONG_FOLDER" | "UNSUPPORTED_FILESYSTEM" => "INVALID_SOURCE",
        "UNSAFE_PATH" => "UNSAFE_PATH",
        "NOT_ENOUGH_SPACE" => "NOT_ENOUGH_SPACE",
        "UNSUPPORTED_RECORD" | "INVALID_RECORD" => "INVALID_RECORD",
        _ => "INCOMPATIBLE",
    }
}
fn matches_source(v: &Value, ws: &str) -> bool {
    v["app"] == "tesseract"
        && v["ok"] == true
        && v["local"] == true
        && v["desktop"]["workspace"] == ws
}
fn source_server_seen(path: &Path) -> bool {
    use sha2::{Digest, Sha256};
    let spelling = path.to_string_lossy();
    let key = if cfg!(windows) {
        spelling.to_lowercase()
    } else {
        spelling.into_owned()
    };
    let hash = format!("{:x}", Sha256::digest(key.as_bytes()));
    let client = ureq::AgentBuilder::new()
        .try_proxy_from_env(false)
        .redirects(0)
        .timeout(Duration::from_millis(250))
        .build();
    // Fixed loopback, no supplied path, no launch/stop, no remote or alternate-port discovery.
    [4320u16, 14320].into_iter().any(|port| {
        client
            .get(&format!("http://127.0.0.1:{port}/api/session"))
            .call()
            .ok()
            .and_then(|r| serde_json::from_reader::<_, Value>(r.into_reader().take(65536)).ok())
            .is_some_and(|v| matches_source(&v, &hash))
    })
}
#[cfg(windows)]
fn own_helper(child: &std::process::Child) -> std::io::Result<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::JobObjects::*;
    let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if job.is_null() {
        return Err(std::io::Error::last_os_error());
    }
    let owned = unsafe { OwnedHandle::from_raw_handle(job) };
    let mut limit: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    limit.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if unsafe {
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&limit as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of_val(&limit) as u32,
        )
    } == 0
        || unsafe { AssignProcessToJobObject(job, child.as_raw_handle()) } == 0
    {
        return Err(std::io::Error::last_os_error());
    }
    Ok(owned)
}
fn engine(app: &AppHandle, req: Value, scratch: &Path) -> Reply<Value> {
    let resources = resource_root(app).map_err(|_| "HELPER_FAILED")?;
    let node = resources
        .join("node")
        .join(format!("node{}", std::env::consts::EXE_SUFFIX));
    let entry = resources.join("backend/desktop-import.mjs");
    if !node.is_file() || !entry.is_file() {
        return Err("HELPER_FAILED".into());
    }
    let mut cmd = Command::new(node);
    cmd.env_clear()
        .arg("--no-warnings")
        .arg(entry)
        .current_dir(&resources)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for key in ["SystemRoot", "WINDIR", "LANG", "LC_ALL"] {
        if let Some(v) = std::env::var_os(key) {
            cmd.env(key, v);
        }
    }
    for key in [
        "TMPDIR",
        "TMP",
        "TEMP",
        "HOME",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
    ] {
        cmd.env(key, scratch);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let bytes = serde_json::to_vec(&req).map_err(|_| "HELPER_FAILED")?;
    if bytes.len() > 65536 {
        return Err("INVALID_SOURCE".into());
    }
    // Ensure a killed first-run host cannot leave the importer reading or staging in the background.
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::process::CommandExt;
        extern "C" {
            fn getppid() -> i32;
            fn prctl(option: i32, ...) -> i32;
        }
        let parent = std::process::id() as i32;
        unsafe {
            cmd.pre_exec(move || {
                if prctl(1i32, 9usize, 0usize, 0usize, 0usize) != 0 || getppid() != parent {
                    return Err(std::io::Error::from_raw_os_error(1));
                }
                Ok(())
            });
        }
    }
    let mut child = cmd.spawn().map_err(|_| "HELPER_FAILED")?;
    // The new helper cannot act before the native parent supplies its request on stdin.
    #[cfg(windows)]
    let _job = match own_helper(&child) {
        Ok(v) => v,
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err("HELPER_FAILED".into());
        }
    };

    let read = child.stdout.take().ok_or("HELPER_FAILED")?;
    let reader = thread::spawn(move || {
        let mut msg = Vec::new();
        read.take(65537).read_to_end(&mut msg).map(|_| msg)
    });
    let sent = child
        .stdin
        .take()
        .is_some_and(|mut pipe| pipe.write_all(&bytes).is_ok());
    let deadline = Instant::now() + Duration::from_secs(300);
    let exit = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if sent && Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(35))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = reader.join();
                return Err("HELPER_FAILED".into());
            }
        }
    };
    let body = reader
        .join()
        .map_err(|_| "HELPER_FAILED")?
        .map_err(|_| "HELPER_FAILED")?;
    if body.len() > 65536 {
        return Err("HELPER_FAILED".into());
    }
    let v: Value = serde_json::from_slice(&body).map_err(|_| "HELPER_FAILED")?;
    if !exit.success() || v["ok"] != true {
        return Err(code(v["code"].as_str().unwrap_or("")).into());
    }
    Ok(v)
}
fn summary(preview: &Value) -> Reply<Value> {
    let mut counts = serde_json::Map::new();
    for key in [
        "files",
        "bytes",
        "records",
        "assets",
        "courses",
        "revisions",
        "attempts",
        "excluded",
        "activeVisuals",
        "clearedCalendarLinks",
    ] {
        counts.insert(
            key.to_string(),
            json!(preview["counts"][key].as_u64().ok_or("HELPER_FAILED")?),
        );
    }
    Ok(
        json!({"counts":counts,"eligible":preview["eligible"].as_bool().ok_or("HELPER_FAILED")?,
         "classroom":preview["classroom"].as_bool().ok_or("HELPER_FAILED")?,"reason":preview["reason"].as_str().map(code)}),
    )
}
#[tauri::command]
pub async fn import_preview(window: WebviewWindow, path: String) -> Reply<Value> {
    authorize(&window)?;
    let s = window.state::<Setup>();
    let _busy = begin(&s,Operation::DefaultSetup)?;
    *s.receipt.lock().map_err(|_| "BUSY")? = None;
    let p = source_path(&path, &s.paths)?;
    if source_server_seen(&p) {
        return Err("SOURCE_BUSY".into());
    }
    let tx = s.paths.transaction().map_err(|_| "DESTINATION_EXISTS")?;
    let v = engine(
        window.app_handle(),
        json!({"op":"preview","sourcePath":&p}),
        tx.path(),
    )?;
    let mut report = summary(&v["preview"])?;
    if report["eligible"] == true {
        let digest = v["preview"]["digest"].as_str().ok_or("HELPER_FAILED")?;
        if digest.len() != 64
            || !digest
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err("HELPER_FAILED".into());
        }
        let token = uuid::Uuid::new_v4().to_string();
        report["token"] = json!(token);
        *s.receipt.lock().map_err(|_| "BUSY")? = Some(Receipt {
            classroom: report["classroom"] == true,
            path: p,
            digest: digest.to_owned(),
            token,
        });
    }
    Ok(report)
}
fn enter(w: &WebviewWindow, paths: &CandidatePaths) -> Reply<()> {
    enter_with_options(w,paths,Opts::default())
}
fn enter_with_options(w:&WebviewWindow,paths:&CandidatePaths,opts:Opts)->Reply<()> {
    launch_session(w.app_handle(), opts, DEFAULT_PORT, paths.clone())
        .map_err(|_| "START_FAILED")?;
    w.destroy().map_err(|_| "START_FAILED".into())
}
#[tauri::command]
pub async fn import_confirm(
    window: WebviewWindow,
    token: String,
    source_kind: String,
    offline_confirmed: bool,
    no_classroom_acknowledged: Option<bool>,
) -> Reply<()> {
    authorize(&window)?;
    let s = window.state::<Setup>();
    let _busy = begin(&s,Operation::DefaultSetup)?;
    let receipt = s
        .receipt
        .lock()
        .map_err(|_| "BUSY")?
        .take()
        .ok_or("STALE")?;
    if receipt.token != token
        || !offline_confirmed
        || (!receipt.classroom && no_classroom_acknowledged != Some(true))
        || !matches!(source_kind.as_str(), "original" | "offline-backup")
    {
        return Err("STALE".into());
    }
    let path = source_path(receipt.path.to_str().ok_or("INVALID_SOURCE")?, &s.paths)?;
    if source_server_seen(&path) {
        return Err("SOURCE_BUSY".into());
    }
    let tx = s.paths.transaction().map_err(|_| "DESTINATION_EXISTS")?;
    let req = json!({"op":"stage","sourcePath":&path,"expectedDigest":receipt.digest,"sourceKind":source_kind,"offlineConfirmed":true,"stagePath":tx.path().join("workspace")});
    let report = engine(window.app_handle(), req, tx.path())?;
    if report["staged"] != true
        || report["consistency"] != "user-attested-offline"
        || report["sourceKind"] != source_kind
        || report["preview"]["eligible"] != true
        || report["preview"]["digest"] != receipt.digest
    {
        return Err("SOURCE_CHANGED".into());
    }
    if source_server_seen(&path) {
        return Err("SOURCE_BUSY".into());
    }
    s.paths.publish(&tx).map_err(|_| "DESTINATION_EXISTS")?;
    enter(&window, &s.paths)
}
#[tauri::command]
pub async fn import_fresh(window: WebviewWindow) -> Reply<()> {
    authorize(&window)?;
    let s = window.state::<Setup>();
    let _busy = begin(&s,Operation::DefaultSetup)?;
    *s.receipt.lock().map_err(|_| "BUSY")? = None;
    s.paths.fresh().map_err(|_| "DESTINATION_EXISTS")?;
    enter(&window, &s.paths)
}
#[tauri::command]
pub async fn import_later(window: WebviewWindow) -> Reply<()> {
    authorize(&window)?;
    if window.state::<Setup>().busy.load(Ordering::Acquire) {
        return Err("BUSY".into());
    }
    window.close().map_err(|_| "DENIED".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(all(windows,feature="workspace-native-fresh-shell"))]
    #[test]
    fn failed_activation_or_launch_never_reenables_default_imports_in_the_wizard() {
        use crate::workspace_gate::native_location::fresh_genesis::FreshMode;
        assert!(operation_allowed(Operation::NativePlacement,FreshMode::Fresh).is_ok());
        for mode in [FreshMode::Fresh,FreshMode::Legacy,FreshMode::Protected]{
            assert!(operation_allowed(Operation::DefaultSetup,mode).is_err());
        }
        assert!(operation_allowed(Operation::NativePlacement,FreshMode::Protected).is_err());
        assert!(operation_allowed(Operation::NativePlacement,FreshMode::Legacy).is_err());
    }
    #[test]
    fn only_exact_packaged_page_is_an_import_origin() {
        let base = if cfg!(windows) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        };
        let allow = |s: &str| bundled(&tauri::Url::parse(s).unwrap(), "/index.html");
        assert!(allow(&format!("{base}/index.html")));
        assert!(allow(&format!("{base}/")));
        for other in [
            "/existing.html",
            "/index.html?x=1",
            "/index.html#a",
            "/else",
        ] {
            assert!(!allow(&format!("{base}{other}")));
        }
        for other in [
            "http://127.0.0.1:24320/",
            "https://example.invalid/",
            "tauri://not-localhost/",
        ] {
            assert!(!allow(other));
        }
    }
    #[test]
    fn navigation_and_ipc_allow_tauri_platform_start_url_only_for_wizard_index() {
        // Tauri 2.11.6's WebviewUrl::App("index.html") keeps the literal base URL.
        // url parses the authority-only custom protocol with an empty path, unlike HTTP.
        let (authority, path) = if cfg!(windows) {
            ("http://tauri.localhost", "/")
        } else {
            ("tauri://localhost", "")
        };
        let startup = tauri::Url::parse(authority).unwrap();
        assert_eq!(startup.path(), path);
        assert!(bundled(&startup, "/index.html"));
        assert!(!bundled(&startup, "/existing.html"));
        let parse = |suffix: &str| tauri::Url::parse(&format!("{authority}{suffix}")).unwrap();
        for suffix in [
            ":34320",
            "?query=yes",
            "#fragment",
            "//",
            "/existing.html",
            "/setup.js",
        ] {
            assert!(!bundled(&parse(suffix), "/index.html"), "{suffix}");
        }
        let scheme = startup.scheme();
        let denied = [
            format!("{scheme}://credential@{}", startup.host_str().unwrap()),
            format!("{scheme}://user:secret@{}", startup.host_str().unwrap()),
            format!("{scheme}://attacker.invalid"),
            "https://tauri.localhost/".to_owned(),
            "http://127.0.0.1:24320/".to_owned(),
        ];
        for u in denied {
            assert!(!bundled(&tauri::Url::parse(&u).unwrap(), "/index.html"));
        }
    }

    #[test]
    fn writer_probe_is_positive_identity_only() {
        let v = json!({"app":"tesseract","ok":true,"local":true,"desktop":{"workspace":"candidate-source"}});
        assert!(matches_source(&v, "candidate-source"));
        assert!(!matches_source(&v, "other"));
        let mut unrelated = v.clone();
        unrelated["app"] = json!("another app");
        assert!(!matches_source(&unrelated, "candidate-source"));
        let mut remote = v.clone();
        remote["local"] = json!(false);
        assert!(!matches_source(&remote, "candidate-source"));
    }
    #[test]
    fn reports_only_bounded_categories_and_reason_codes() {
        let mut x = json!({"eligible":true,"classroom":true,"reason":null,"unused":"source data",
        "counts":{"files":1,"bytes":9,"records":1,"assets":0,"courses":0,"revisions":0,"attempts":0,"excluded":1,
        "activeVisuals":0,"clearedCalendarLinks":0,"unknown_path":"source data"}});
        assert!(!summary(&x).unwrap().to_string().contains("source data"));
        assert_eq!(
            code("UNSUPPORTED_CLASSROOM_JOURNAL"),
            "UNSUPPORTED_CLASSROOM_JOURNAL"
        );
        x["counts"]["bytes"] = json!("source data");
        assert!(summary(&x).is_err());
    }
}
