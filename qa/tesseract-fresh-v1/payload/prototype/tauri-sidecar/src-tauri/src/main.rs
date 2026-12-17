#![cfg_attr(
    all(windows, any(feature = "windows-preview", feature = "windows-candidate"), not(test)),
    windows_subsystem = "windows"
)]

// Prototype only. Browser JS never receives shell or process permissions.
use sha2::{Digest, Sha256};
use std::{
    error::Error,
    fs,
    net::{Ipv4Addr, TcpListener},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
type Result<T> = std::result::Result<T, Box<dyn Error>>;

// The preview installer has its own distribution version; its bundled server
// still comes from the RC3-based protocol (app/scripts/desktop-identity.ts).
const BACKEND_PROTOCOL_VERSION: &str = "0.6.8-rc.3";
#[cfg(all(windows, feature = "windows-candidate", any(feature = "windows-preview", feature = "qa-webview")))]
compile_error!("The Candidate cannot use Preview or QA WebView features");
#[cfg(all(windows, feature = "windows-preview", feature = "qa-webview"))]
compile_error!("Do not enable the WebView debug feature in the Windows preview");
#[cfg(all(target_os = "linux", feature = "linux-candidate", any(feature = "windows-preview", feature = "windows-candidate", feature = "qa-webview")))]
compile_error!("The Ubuntu Candidate cannot use Windows packaging or QA WebView features");
#[cfg(any(all(windows, feature = "windows-candidate"), all(target_os = "linux", feature = "linux-candidate")))]
mod candidate_paths;
#[cfg(any(all(windows, feature = "windows-candidate"), all(target_os = "linux", feature = "linux-candidate")))]
mod candidate_setup;
#[cfg(all(windows,feature="workspace-native-fresh-shell"))]
#[path = "../../launcher/src/workspace_gate.rs"]
mod workspace_gate;
#[cfg(any(all(windows, feature = "windows-candidate"), all(target_os = "linux", feature = "linux-candidate")))]
const PRODUCT_TITLE: &str = "Tesseract Desktop Candidate";
#[cfg(all(windows, feature = "windows-preview", not(feature = "windows-candidate")))]
const PRODUCT_TITLE: &str = "Tesseract Preview";
#[cfg(not(any(all(windows, any(feature = "windows-preview", feature = "windows-candidate")), all(target_os = "linux", feature = "linux-candidate"))))]
const PRODUCT_TITLE: &str = "Tesseract Prototype";
#[cfg(any(all(windows, feature = "windows-candidate"), all(target_os = "linux", feature = "linux-candidate")))]
const DEFAULT_PORT: u16 = 24320;
#[cfg(all(windows, feature = "windows-preview", not(feature = "windows-candidate")))]
const DEFAULT_PORT: u16 = 14320;
#[cfg(not(any(all(windows, any(feature = "windows-preview", feature = "windows-candidate")), all(target_os = "linux", feature = "linux-candidate"))))]
const DEFAULT_PORT: u16 = 4320;

struct Lease {
    child: Child,
}
impl Drop for Lease {
    fn drop(&mut self) {
        drop(self.child.stdin.take()); // EOF: supervisor performs owned-tree shutdown
        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline {
            match self.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => {}
                Err(_) => break,
            }
            thread::sleep(Duration::from_millis(40));
        }
        // This handle is exclusively ours. The launcher's guardian/job owns its descendants.
        if let Err(e) = self.child.kill() {
            eprintln!("Owned supervisor termination: {e}");
        }
        if let Err(e) = self.child.wait() {
            eprintln!("Could not reap owned supervisor: {e}");
        }
    }
}
struct Session {
    lease: Arc<Mutex<Option<Lease>>>,
    _temp: tempfile::TempDir,
}

#[derive(Default)]
struct Opts {
    #[cfg(all(windows,feature="workspace-native-fresh-shell"))]
    native_fresh: bool,
    data: Option<PathBuf>,
    profile: Option<PathBuf>,
    port: Option<u16>,
    opacity: Option<u8>,
    #[cfg(all(windows, debug_assertions, feature = "qa-webview"))]
    qa_webview_port: Option<u16>,
}
fn opts() -> Result<Opts> {
    #[cfg(any(all(windows, feature = "windows-candidate"), all(target_os = "linux", feature = "linux-candidate")))]
    if std::env::args_os().nth(1).is_some() {
        return Err("The Candidate uses its own workspace, profile and port; start it without arguments".into());
    }
    let mut o = Opts::default();
    let mut args = std::env::args_os().skip(1);
    while let Some(k) = args.next() {
        let v = args.next().ok_or("missing option argument")?;
        match k.to_str() {
            Some("--profile-dir") => o.profile = Some(v.into()),
            Some("--data") => o.data = Some(v.into()),
            Some("--port") => o.port = Some(v.to_str().ok_or("invalid port")?.parse()?),
            Some("--opacity") => o.opacity = Some(v.to_str().ok_or("invalid opacity")?.parse()?),
            #[cfg(all(windows, debug_assertions, feature = "qa-webview"))]
            Some("--qa-webview-port") if o.qa_webview_port.is_none() => {
                o.qa_webview_port = Some(v.to_str().ok_or("invalid QA WebView port")?.parse()?);
            }
            _ => return Err("unknown argument".into()),
        }
    }
    if o.port == Some(0) || matches!(o.opacity, Some(0 | 101..=255)) {
        return Err("invalid port or opacity".into());
    }
    #[cfg(all(windows, debug_assertions, feature = "qa-webview"))]
    if let Some(p) = o.qa_webview_port {
        if p < 1024
            || o.port.is_none()
            || o.port == Some(p)
            || o.data.is_none()
            || o.profile.is_none()
        {
            return Err(
                "QA WebView requires separate explicit fixture directories and ports".into(),
            );
        }
    }
    Ok(o)
}
// Resolve even non-existent fixture paths without making or marking them.
fn prospective(path: &Path) -> Result<PathBuf> {
    if !path.is_absolute() {
        return Err("Prototype fixtures must use absolute paths".into());
    }
    if path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("Do not use .. in a fixture path".into());
    }
    if path.exists() {
        return Ok(dunce::canonicalize(path)?);
    }
    let parent = path.parent().ok_or("invalid fixture path")?;
    Ok(prospective(parent)?.join(path.file_name().ok_or("missing directory name")?))
}
fn distinct_fixtures(data: &Path, profile: &Path) -> Result<()> {
    let d = prospective(data)?;
    let p = prospective(profile)?;
    #[cfg(windows)]
    let (d, p) = (
        PathBuf::from(d.to_str().ok_or("non-UTF8 path")?.to_lowercase()),
        PathBuf::from(p.to_str().ok_or("non-UTF8 path")?.to_lowercase()),
    );
    if d.starts_with(&p) || p.starts_with(&d) {
        return Err("Workspace and profile must not overlap".into());
    }
    Ok(())
}
fn fixture_dir(input: &Path, marker_name: &str) -> Result<PathBuf> {
    if !input.is_absolute() {
        return Err("Prototype fixture path must be absolute".into());
    }
    fs::create_dir_all(input)?;
    let path = dunce::canonicalize(input)?;
    if path.parent().is_none()
        || ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]
            .iter()
            .filter_map(std::env::var_os)
            .filter_map(|p| dunce::canonicalize(p).ok())
            .any(|p| p == path)
    {
        return Err("Refusing system root or actual user profile".into());
    }
    let marker = path.join(marker_name);
    if !fs::symlink_metadata(&marker)
        .map(|m| m.is_file())
        .unwrap_or(false)
    {
        if fs::read_dir(&path)?.next().is_some() {
            return Err(format!(
                "Refusing non-empty directory without test fixture marker {marker_name}"
            )
            .into());
        }
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(marker)?;
    }
    Ok(path)
}
fn hash_build(root: &Path) -> Result<String> {
    let mut h = Sha256::new();
    for rel in ["backend/server.mjs", "web/index.html"] {
        let b = fs::read(root.join(rel))?;
        h.update(format!("{}:", b.len()));
        h.update(b);
    }
    Ok(format!("{:x}", h.finalize()))
}

fn owned_session(v: &serde_json::Value, build: &str, ws: &str, id: &str) -> bool {
    let d = &v["desktop"];
    v["app"] == "tesseract"
        && v["ok"] == true
        && v["local"] == true
        && d["version"] == BACKEND_PROTOCOL_VERSION
        && d["build"] == build
        && d["workspace"] == ws
        && d["launchId"] == id
}
fn allowed_popup(url: &tauri::Url) -> bool {
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    if matches!(
        (url.host_str(), url.path()),
        (Some("gemini.google.com"), "/customize/connectors")
            | (
                Some("platform.openai.com"),
                "/settings/organization/tunnels"
            )
            | (Some("github.com"), "/openai/tunnel-client/releases/latest")
    ) {
        return url.query().is_none();
    }
    if (url.host_str(), url.path()) != (Some("accounts.google.com"), "/o/oauth2/v2/auth") {
        return false;
    }
    let mut redirects = url.query_pairs().filter(|(k, _)| k == "redirect_uri");
    let Some((_, target)) = redirects.next() else {
        return false;
    };
    if redirects.next().is_some() {
        return false;
    }
    let Ok(t) = tauri::Url::parse(&target) else {
        return false;
    };
    t.scheme() == "http"
        && t.host_str() == Some("127.0.0.1")
        && t.port().is_some_and(|port| port != 0)
        && t.path() == "/callback"
        && t.query().is_none()
        && t.fragment().is_none()
        && t.username().is_empty()
        && t.password().is_none()
}

// The Google Picker page uses a different loopback origin. It executes Google
// scripts and must not gain the workspace web application's capabilities.
fn picker_handoff_shape(url: &tauri::Url, app_url: &tauri::Url) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port().is_some_and(|port| port >= 1024)
        && url.origin() != app_url.origin()
        && url.path() == "/drive-picker"
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_some_and(|nonce| {
            nonce.len() == 43 && nonce.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
}

fn verified_pending_picker(
    agent: &ureq::Agent, origin: &str, url: &tauri::Url, build: &str, workspace: &str, id: &str,
) -> bool {
    use std::io::Read;
    // Shape alone never permits opening an unrelated local port. Ask only the
    // backend already launched by this window and never follow a redirect.
    let own_origin = agent.get(&format!("{origin}/api/session")).call().ok()
        .and_then(|response| serde_json::from_reader::<_, serde_json::Value>(response.into_reader().take(65536)).ok())
        .is_some_and(|value| owned_session(&value, build, workspace, id));
    own_origin && agent.post(&format!("{origin}/api/drive/picker/handoff"))
        .set("Origin", origin)
        .send_json(serde_json::json!({"url": url.as_str()}))
        .is_ok_and(|response| response.status() == 204)
}

const REFERENCE_BRIDGE_PATH: &str = "/.tesseract/open-reference/";

fn reference_target(request: &tauri::Url, bridge_path: &str) -> Option<tauri::Url> {
    if request.path() != bridge_path || request.query().is_some() {
        return None;
    }
    let fragment = request.fragment()?;
    if fragment.len() > 3 * 8192 + 4 {
        return None;
    }
    // Decode the fragment as one URL parameter without ever issuing a request.
    let mut envelope = request.clone();
    envelope.set_query(Some(fragment));
    let mut params = envelope.query_pairs();
    let (key, raw) = params.next()?;
    if key != "url" || params.next().is_some()
        || raw.len() > 8192 || raw.chars().any(|c| c.is_control() || c == '\\') {
        return None;
    }
    let absolute = raw.strip_prefix("https://").or_else(|| raw.strip_prefix("http://"))?;
    if absolute.starts_with('/') || absolute.is_empty() {
        return None;
    }
    let url = tauri::Url::parse(&raw).ok()?;
    (url.host_str().is_some() && url.username().is_empty() && url.password().is_none()
        && url.origin() != request.origin()).then_some(url)
}

fn system_browser(url: tauri::Url) {
    // No process arguments or shell source are constructed from URL pieces.
    thread::spawn(move || {
        #[cfg(target_os = "linux")]
        if !Command::new("/usr/bin/gio")
            .arg("open")
            .arg(url.as_str())
            .status()
            .is_ok_and(|s| s.success())
        {
            eprintln!("Could not open the allowed destination in a browser");
        }
        #[cfg(windows)]
        {
            #[link(name = "shell32")]
            extern "system" {
                fn ShellExecuteW(
                    hwnd: isize,
                    op: *const u16,
                    file: *const u16,
                    params: *const u16,
                    dir: *const u16,
                    show: i32,
                ) -> isize;
            }
            let target: Vec<_> = url.as_str().encode_utf16().chain(Some(0)).collect();
            let open: Vec<_> = "open".encode_utf16().chain(Some(0)).collect();
            let result = unsafe {
                ShellExecuteW(
                    0,
                    open.as_ptr(),
                    target.as_ptr(),
                    std::ptr::null(),
                    std::ptr::null(),
                    1,
                )
            };
            if result <= 32 {
                eprintln!("Could not open the allowed destination in a browser");
            }
        }
    });
}

fn resource_root(_app: &tauri::AppHandle) -> Result<PathBuf> {
    #[cfg(all(target_os = "linux", feature = "linux-candidate"))]
    let resources = candidate_paths::linux_resources()?;
    #[cfg(not(all(target_os = "linux", feature = "linux-candidate")))]
    let resources = _app
        .path()
        .resource_dir()
        .map_err(|e| format!("Resolve bundled desktop resources: {e}"))?
        .join("p5");
    #[cfg(all(debug_assertions, not(all(target_os = "linux", feature = "linux-candidate"))))]
    let resources = if !resources.is_dir() {
        std::env::current_exe()?
            .parent()
            .ok_or("no executable directory")?
            .join("p5")
    } else {
        resources
    };
    Ok(dunce::canonicalize(resources)?)
}

fn launch_session(app: &tauri::AppHandle, o: Opts, port: u16,
    #[cfg(any(all(windows, feature = "windows-candidate"), all(target_os = "linux", feature = "linux-candidate")))] paths: candidate_paths::CandidatePaths,
) -> Result<()> {
    let t = Instant::now();
    let temporary = tempfile::Builder::new()
        .prefix(&format!("{PRODUCT_TITLE} "))
        .tempdir()?;
    #[cfg(any(all(windows, feature = "windows-candidate"), all(target_os = "linux", feature = "linux-candidate")))]
    let data = paths.workspace;
    #[cfg(not(any(all(windows, feature = "windows-candidate"), all(target_os = "linux", feature = "linux-candidate"))))]
    let data = {
    let default_data = temporary.path().join("workspace");
    let data = if let Some(p) = o.data.as_ref() {
        p.as_path()
    } else {
        default_data.as_path()
    };
    let default_profile = temporary.path().join("home");
    let prospective_profile = o.profile.as_deref().unwrap_or(default_profile.as_path());
    distinct_fixtures(data, prospective_profile)?;
    fixture_dir(data, ".tesseract-prototype-workspace")?
    };
    #[cfg(all(windows, debug_assertions, feature = "qa-webview"))]
    if o.qa_webview_port.is_some() {
        let marker = data.join(".tesseract-prototype-webview-qa");
        if !fs::symlink_metadata(marker).is_ok_and(|m| m.is_file() && m.len() == 0) {
            return Err("QA WebView requires a dedicated synthetic fixture marker".into());
        }
    }
    let ws = data.to_str().ok_or("non-UTF-8 workspace path")?;
    let key = if cfg!(windows) {
        ws.to_lowercase()
    } else {
        ws.to_owned()
    };
    let ws_hash = format!("{:x}", Sha256::digest(key.as_bytes()));
    let resources = resource_root(app)?;
    #[cfg(all(windows,feature="workspace-native-fresh-shell"))]
    if o.native_fresh {
        let placement=app.try_state::<candidate_setup::FreshPlacement>()
            .ok_or("Protected native workspace was not loaded")?;
        placement.bundle.revalidate(&resources).map_err(|_|"Protected native runtime changed")?;
    }
    let build = hash_build(&resources)?;
    let id = uuid::Uuid::new_v4().to_string();
    #[cfg(all(target_os = "linux", feature = "linux-candidate"))]
    let sibling = candidate_paths::linux_sidecar(&resources)?;
    #[cfg(not(all(target_os = "linux", feature = "linux-candidate")))]
    let sibling = std::env::current_exe()?
        .parent()
        .ok_or("no executable directory")?
        .join(format!("tesseract-sidecar{}", std::env::consts::EXE_SUFFIX));
    // Fail closed if *anything* is listening. Never adopt or terminate by port.
    let reservation = TcpListener::bind((Ipv4Addr::LOCALHOST, port))
        .map_err(|e| format!("Loopback port {port} unavailable: {e}"))?;
    drop(reservation);
    let mut cmd = Command::new(sibling);
    cmd.env_clear();
    for k in [
        "PATH",
        "SystemRoot",
        "WINDIR",
        "COMSPEC",
        "PATHEXT",
        "LANG",
        "LC_ALL",
        "TZ",
        "TEMP",
        "TMP",
        "TMPDIR",
    ] {
        if let Some(v) = std::env::var_os(k) {
            cmd.env(k, v);
        }
    }
    #[cfg(all(windows,feature="workspace-native-fresh-shell"))]
    if o.native_fresh {
        let placement = app.try_state::<candidate_setup::FreshPlacement>()
            .ok_or("Protected native workspace was not loaded")?;
        if !placement.active.matches_workspace(&data).map_err(|_|"Protected workspace changed")? {
            return Err("Protected workspace changed".into());
        }
        placement.bundle.revalidate(&resources).map_err(|_|"Protected native runtime changed")?;
        // The fresh command does not take a resource override at all.
        cmd.arg("server-fresh");
    } else {
        cmd.arg("server").arg("--resources").arg(resources);
    }
    #[cfg(not(all(windows,feature="workspace-native-fresh-shell")))]
    cmd.arg("server").arg("--resources").arg(resources);
    cmd.arg("--data")
        .arg(&data)
        .arg("--port")
        .arg(port.to_string())
        .env("TESSERACT_LAUNCH_ID", &id)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // In the proof, discovery of the real user's CLI profiles/tokens is never needed.
    #[cfg(any(all(windows, feature = "windows-candidate"), all(target_os = "linux", feature = "linux-candidate")))]
    let home = paths.home;
    #[cfg(not(any(all(windows, feature = "windows-candidate"), all(target_os = "linux", feature = "linux-candidate"))))]
    let home = if let Some(input) = o.profile.as_ref() {
        fixture_dir(input, ".tesseract-prototype-profile")?
    } else {
        temporary.path().join("home")
    };
    for (key, rel) in [
        ("HOME", ""),
        ("USERPROFILE", ""),
        ("APPDATA", "roaming"),
        ("LOCALAPPDATA", "local"),
        ("XDG_CONFIG_HOME", "config"),
        ("XDG_DATA_HOME", "share"),
        ("XDG_CACHE_HOME", "cache"),
        ("XDG_STATE_HOME", "state"),
    ] {
        let dir = home.join(rel);
        #[cfg(all(windows,feature="workspace-native-fresh-shell"))]
        if o.native_fresh { break; } // The typed sidecar independently derives and pins its profiles.
        fs::create_dir_all(&dir)?;
        cmd.env(key, dir);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut lease = Lease {
        child: cmd.spawn()?,
    };
    let agent = ureq::AgentBuilder::new()
        .try_proxy_from_env(false)
        .redirects(0)
        .timeout(Duration::from_millis(700))
        .build();
    let origin = format!("http://127.0.0.1:{port}");
    loop {
        if let Some(s) = lease.child.try_wait()? {
            return Err(format!("Supervisor exited before readiness: {s}").into());
        }
        if let Ok(r) = agent.get(&format!("{origin}/api/session")).call() {
            use std::io::Read;
            let v: serde_json::Value =
                serde_json::from_reader(r.into_reader().take(65536))?;
            if !owned_session(&v, &build, &ws_hash, &id) {
                return Err(
                    "Refusing unverified build, workspace or launcher session".into()
                );
            }
            break;
        }
        if t.elapsed() > Duration::from_secs(25) {
            return Err("Timed out waiting for verified /api/session".into());
        }
        thread::sleep(Duration::from_millis(50));
    }
    eprintln!("verified_session_ms={}", t.elapsed().as_millis());
    let url: tauri::Url = origin.parse()?;
    let expected = url.origin();
    let popup_app_url = url.clone();
    let bridge_path = format!("{REFERENCE_BRIDGE_PATH}{}", uuid::Uuid::new_v4());
    let bridge_init = format!(
        "({})({}, {});",
        include_str!("reference-handoff.js"),
        serde_json::to_string(&origin)?,
        serde_json::to_string(&bridge_path)?,
    );
    let owner = Arc::new(Mutex::new(Some(lease)));
    let nav_owner = owner.clone();
    let popup_owner = owner.clone();
    #[cfg(all(windows, debug_assertions, feature = "qa-webview"))]
    let record_qa_citations = o.qa_webview_port.is_some(); // Dedicated synthetic marker already verified.
    #[cfg(any(all(windows, feature = "windows-candidate"), all(target_os = "linux", feature = "linux-candidate")))]
    let webview_profile = paths.webview;
    #[cfg(not(any(all(windows, feature = "windows-candidate"), all(target_os = "linux", feature = "linux-candidate"))))]
    let webview_profile = temporary.path().join("webview-profile");
    let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
        .title(PRODUCT_TITLE)
        .inner_size(1200., 800.)
        .data_directory(webview_profile)
        .initialization_script(bridge_init)
        .on_navigation(move |u| {
            if u.origin() != expected || !u.username().is_empty() || u.password().is_some() {
                return false;
            }
            let owned = nav_owner.lock().ok().and_then(|mut guard| {
                guard.as_mut().map(|lease| matches!(lease.child.try_wait(), Ok(None)))
            }).unwrap_or(false);
            if !owned {
                return false;
            }
            if u.path().starts_with(REFERENCE_BRIDGE_PATH) {
                if let Some(destination) = reference_target(u, &bridge_path) {
                    #[cfg(all(windows, debug_assertions, feature = "qa-webview"))]
                    if record_qa_citations {
                        // The debug fixture never invokes the runner’s default browser.
                        if destination.host_str() == Some("example.invalid") {
                            eprintln!("qa_citation_url={destination}");
                        }
                        return false;
                    }
                    system_browser(destination);
                }
                // Never let a handoff replace the workspace document or reach the HTTP API.
                return false;
            }
            true
        })
        .on_new_window(move |url, _| {
            let verified_picker = || {
                if !picker_handoff_shape(&url, &popup_app_url) {
                    return false;
                }
                let Ok(mut guard) = popup_owner.lock() else { return false; };
                let Some(lease) = guard.as_mut() else { return false; };
                matches!(lease.child.try_wait(), Ok(None))
                    && verified_pending_picker(&agent, &origin, &url, &build, &ws_hash, &id)
                    && matches!(lease.child.try_wait(), Ok(None))
            };
            if allowed_popup(&url) || verified_picker() {
                system_browser(url);
            }
            tauri::webview::NewWindowResponse::Deny
        });
    // Explicit WebView2 API options for a test-only binary; current
    // elevated runners ignore environment-based debugging arguments.
    #[cfg(all(windows, debug_assertions, feature = "qa-webview"))]
    let builder = if let Some(debug_port) = o.qa_webview_port {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, debug_port))
            .map_err(|e| format!("QA WebView loopback port unavailable: {e}"))?;
        drop(listener);
        builder.additional_browser_args(&format!(
            "--remote-debugging-address=127.0.0.1 --remote-debugging-port={debug_port}"
        ))
    } else {
        builder
    };
    #[cfg(any(all(windows, feature = "windows-candidate"), all(target_os = "linux", feature = "linux-candidate")))]
    let builder = builder.menu(candidate_setup::workspace_menu(app)?)
        .on_menu_event(|window, event| {
            if event.id().as_ref() == "existing-import" { candidate_setup::existing_info(window.app_handle()); }
        });
    let window = builder.build()?;
    #[cfg(all(windows, debug_assertions, feature = "qa-webview"))]
    if record_qa_citations {
        eprintln!("qa_citation_recorder_ready=1");
    }
    if let Some(level) = o.opacity {
        opacity(&window, level)?;
    }
    app.manage(Session {
        lease: owner,
        _temp: temporary,
    });
    let handle = app.clone();
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(100));
        let Some(session) = handle.try_state::<Session>() else {
            return;
        };
        let dead = match session.lease.lock() {
            Ok(mut guard) => match guard.as_mut() {
                Some(lease) => !matches!(lease.child.try_wait(), Ok(None)),
                None => return,
            },
            Err(_) => true,
        };
        if dead {
            handle.exit(1);
            return;
        }
    });
    Ok(())
}

fn run() -> Result<()> {
    #[cfg(all(target_os = "linux", feature = "linux-candidate"))]
    candidate_paths::ensure_regular_user()?;
    let o = opts()?;
    let port = o.port.unwrap_or(DEFAULT_PORT);
    let builder = tauri::Builder::default();
    #[cfg(any(all(windows, feature = "windows-candidate"), all(target_os = "linux", feature = "linux-candidate")))]
    let builder = builder.invoke_handler(tauri::generate_handler![candidate_setup::import_preview, candidate_setup::import_choose, candidate_setup::import_confirm, candidate_setup::import_fresh, candidate_setup::import_later]);
    let app = builder.setup(move |app| {
            #[cfg(all(windows, feature = "windows-preview"))]
            if app.config().identifier != "dev.tesseract.desktop-preview" {
                return Err(
                    "Refusing preview mode without the isolated packaging configuration".into(),
                );
            }
            #[cfg(any(all(windows, feature = "windows-candidate"), all(target_os = "linux", feature = "linux-candidate")))]
            {
            let paths = {
                if app.config().identifier != "dev.tesseract.desktop-candidate" {
                    return Err("Refusing the wrong Candidate package identity".into());
                }
                #[cfg(windows)]
                let local_data = app
                    .path()
                    .local_data_dir()
                    .map_err(|e| format!("Resolve the current Windows user's LocalAppData: {e}"))?;
                #[cfg(target_os = "linux")]
                let local_data = app
                    .path()
                    .local_data_dir()
                    .map_err(|e| format!("Resolve the current user's XDG data directory: {e}"))?;
                candidate_paths::prepare(&local_data, &std::env::current_exe()?)?
            };
                // An existing old workspace is never silently replaced or
                // copied. A prepared/invalid fresh record never falls back.
                #[cfg(all(windows,feature="workspace-native-fresh-shell"))]
                {
                    use workspace_gate::native_location::fresh_genesis::{inspect_mode,open_active,FreshMode};
                    match inspect_mode() {
                        Ok(FreshMode::Fresh)=>return candidate_setup::open(app.handle(),paths),
                        Ok(FreshMode::Legacy)=>return match paths.has_workspace() {
                            Ok(true)=>launch_session(app.handle(),o,port,paths),
                            _=>candidate_setup::blocked(app.handle()),
                        },
                        Err(_)=>return candidate_setup::blocked(app.handle()),
                        Ok(FreshMode::Protected)=>{},
                    }
                    let active=match open_active(){
                        Ok(value)=>value,
                        Err(_)=>return candidate_setup::blocked(app.handle()),
                    };
                    let mut selected=paths.clone();
                    selected.workspace=active.workspace().to_owned();
    selected.home=active.home_path().to_owned();
    selected.webview=active.webview_path().to_owned();
                    let bundle=match candidate_setup::sealed_fresh_bundle(app.handle()){
                        Ok(sealed)=>sealed,
                        Err(_)=>return candidate_setup::blocked(app.handle()),
                    };
                    app.manage(candidate_setup::FreshPlacement{active,bundle});
                    return launch_session(app.handle(),Opts{native_fresh:true,..o},port,selected);
                }
                #[cfg(not(all(windows,feature="workspace-native-fresh-shell")))]
                match paths.has_workspace() {
                    Ok(false) => return candidate_setup::open(app.handle(), paths),
                    Ok(true) => return launch_session(app.handle(), o, port, paths),
                    Err(_) => return candidate_setup::blocked(app.handle()),
                }
            }
            #[cfg(not(any(all(windows, feature = "windows-candidate"), all(target_os = "linux", feature = "linux-candidate"))))]
            launch_session(app.handle(), o, port)
        })
        .build(tauri::generate_context!())?;
    app.run(|h, event| {
        if let tauri::RunEvent::Exit = event {
            if let Some(s) = h.try_state::<Session>() {
                if let Ok(mut l) = s.lease.lock() {
                    drop(l.take());
                }
            }
        }
    });
    Ok(())
}
#[cfg(target_os = "linux")]
fn opacity(w: &tauri::WebviewWindow, pct: u8) -> Result<()> {
    use gtk::prelude::WidgetExt;
    w.gtk_window()?.set_opacity(f64::from(pct) / 100.);
    Ok(())
}
#[cfg(windows)]
fn opacity(w: &tauri::WebviewWindow, pct: u8) -> Result<()> {
    #[link(name = "user32")]
    extern "system" {
        fn GetWindowLongPtrW(h: isize, i: i32) -> isize;
        fn SetWindowLongPtrW(h: isize, i: i32, v: isize) -> isize;
        fn SetLayeredWindowAttributes(h: isize, c: u32, a: u8, f: u32) -> i32;
    }
    let h = w.hwnd()?.0 as isize;
    unsafe {
        let style = GetWindowLongPtrW(h, -20);
        SetWindowLongPtrW(h, -20, style | 0x80000);
        if SetLayeredWindowAttributes(h, 0, ((u16::from(pct) * 255 + 50) / 100) as u8, 2) == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
    }
    Ok(())
}
#[cfg(not(any(windows, target_os = "linux")))]
fn opacity(_: &tauri::WebviewWindow, _: u8) -> Result<()> {
    Err("unsupported platform".into())
}
fn main() {
    if let Err(e) = run() {
        eprintln!("{PRODUCT_TITLE}: {e}");
        #[cfg(all(windows, any(feature = "windows-preview", feature = "windows-candidate"), not(test)))]
        report_startup_failure(&e.to_string());
        std::process::exit(1);
    }
}

#[cfg(all(windows, any(feature = "windows-preview", feature = "windows-candidate"), not(test)))]
fn report_startup_failure(message: &str) {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetStdHandle(id: u32) -> *mut c_void;
    }
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(window: isize, message: *const u16, title: *const u16, flags: u32) -> i32;
    }
    let stderr = unsafe { GetStdHandle((-12i32) as u32) };
    // Explorer's normal Start shortcut supplies no diagnostic console. Retain
    // stderr/exit behavior for automated smoke tests with redirected stderr.
    if !stderr.is_null() && stderr as isize != -1 {
        return;
    }
    let wide = |s: &str| {
        s.encode_utf16()
            .chain(std::iter::once(0))
            .collect::<Vec<_>>()
    };
    let body = wide(&format!("Could not start {PRODUCT_TITLE}.\n\n{message}"));
    let caption = wide(PRODUCT_TITLE);
    unsafe { MessageBoxW(0, body.as_ptr(), caption.as_ptr(), 0x10) }; // MB_ICONERROR
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn popup_allowlist_rejects_arbitrary_handoffs() {
        let is_allowed = |s| allowed_popup(&tauri::Url::parse(s).unwrap());
        assert!(is_allowed("https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A52361%2Fcallback"));
        assert!(is_allowed("https://gemini.google.com/customize/connectors"));
        assert!(!is_allowed(
            "https://gemini.google.com/customize/connectors?next=https://example.com/"
        ));
        assert!(!is_allowed("https://accounts.google.com.evil.invalid/o/oauth2/v2/auth?redirect_uri=http://127.0.0.1:10000/callback"));
        assert!(!is_allowed("https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http://example.com:10000/callback"));
        assert!(!is_allowed("https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http://127.0.0.1:10000/callback&redirect_uri=http://example.com/callback"));
        assert!(!is_allowed("https://accounts.google.com:444/o/oauth2/v2/auth?redirect_uri=http://127.0.0.1:10000/callback"));
    }
    #[test]
    fn picker_handoff_isolated_loopback_shape_does_not_grant_arbitrary_popup() {
        let app = tauri::Url::parse("http://127.0.0.1:24320").unwrap();
        let nonce = "A".repeat(43);
        let candidate = tauri::Url::parse(&format!("http://127.0.0.1:49302/drive-picker#{nonce}")).unwrap();
        assert!(picker_handoff_shape(&candidate, &app));
        assert!(!allowed_popup(&candidate));
        for target in [
            "http://127.0.0.1:24320/drive-picker", "http://127.0.0.1:0/drive-picker",
            "http://127.0.0.1/drive-picker", "http://127.0.0.1:443/drive-picker",
            "https://127.0.0.1:49302/drive-picker", "http://localhost:49302/drive-picker",
            "http://[::1]:49302/drive-picker", "http://example.invalid:49302/drive-picker",
            "http://a:b@127.0.0.1:49302/drive-picker", "http://127.0.0.1:49302/drive-picker/",
            "http://127.0.0.1:49302/callback", "http://127.0.0.1:49302/drive-picker?key=1",
        ] {
            let url = tauri::Url::parse(&format!("{target}#{nonce}")).unwrap();
            assert!(!picker_handoff_shape(&url, &app), "rejected target: {target}");
        }
        for token in ["short".into(), "A".repeat(44), ".".repeat(43), "%41".repeat(43)] {
            let url = tauri::Url::parse(&format!("http://127.0.0.1:49302/drive-picker#{token}")).unwrap();
            assert!(!picker_handoff_shape(&url, &app));
        }
    }
    #[test]
    fn reference_bridge_accepts_only_one_safe_http_destination_on_its_exact_path() {
        let origin = "http://127.0.0.1:24320";
        let bridge = "/.tesseract/open-reference/synthetic-session";
        let request = |path: &str, target: &str| {
            tauri::Url::parse(&format!("{origin}{path}#url={target}")).unwrap()
        };
        let secure = request(bridge, "https%3A%2F%2Fexample.invalid%2Fread%3Fq%3Da%2520b%26page%3D2%23heading");
        assert_eq!(reference_target(&secure, bridge).unwrap().as_str(),
                   "https://example.invalid/read?q=a%20b&page=2#heading");
        let plain = request(bridge, "http%3A%2F%2Fexample.invalid%3A8080%2Fread");
        assert_eq!(reference_target(&plain, bridge).unwrap().as_str(), "http://example.invalid:8080/read");
        for invalid in [
            "file%3A%2F%2F%2Ftmp%2Fsynthetic", "javascript%3Avoid(0)", "data%3Atext%2Fplain%2Csynthetic",
            "%2F%2Fexample.invalid%2Fread", "https%3A%2F%2F%2Fexample.invalid%2Fread",
            "https%3A%2F%2Fuser%3Apassword%40example.invalid%2F",
            "https%3A%2F%2Fexample.invalid%2F%00", "https%3A%2F%2Fexample.invalid%2F%5Cnext",
            "https%3A%2F%2Fexample.invalid%2F&url=http%3A%2F%2Fexample.invalid",
            "http%3A%2F%2F127.0.0.1%3A24320%2Fapi%2Fsession",
        ] {
            assert!(reference_target(&request(bridge, invalid), bridge).is_none(), "{invalid}");
        }
        assert!(reference_target(&request("/.tesseract/open-reference/other-session", "https%3A%2F%2Fexample.invalid"), bridge).is_none());
        assert!(reference_target(&request(&format!("{bridge}?url=unexpected"), "https%3A%2F%2Fexample.invalid"), bridge).is_none());
        // The existing integration popup allowlist stays closed to general reference URLs.
        assert!(!allowed_popup(&reference_target(&secure, bridge).unwrap()));
    }
    #[test]
    fn rejects_overlaps_before_writing() {
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("data");
        let b = a.join("profile");
        assert!(distinct_fixtures(&a, &a).is_err());
        assert!(distinct_fixtures(&a, &b).is_err());
        assert!(distinct_fixtures(&b, &a).is_err());
        assert!(distinct_fixtures(&a, &tmp.path().join("data-profile")).is_ok());
        assert!(!a.exists());
    }
    #[test]
    fn fixtures_refuse_unmarked_data() {
        let p = tempfile::tempdir().unwrap();
        fs::write(p.path().join("precious"), b"untouched").unwrap();
        assert!(fixture_dir(p.path(), ".marker").is_err());
        assert!(!p.path().join(".marker").exists());
        let fresh = p.path().join("fixture");
        assert!(fixture_dir(&fresh, ".marker").is_ok());
        assert!(fixture_dir(&fresh, ".marker").is_ok());
        assert!(fixture_dir(Path::new("relative"), ".marker").is_err());
    }
    #[test]
    fn foreign_build_workspace_or_launch_is_rejected() {
        let v = json!({"app":"tesseract","ok":true,"local":true,"desktop":{"version":env!("CARGO_PKG_VERSION"),"build":"B","workspace":"W","launchId":"L"}});
        assert!(owned_session(&v, "B", "W", "L"));
        for (b, w, id) in [("b", "W", "L"), ("B", "w", "L"), ("B", "W", "l")] {
            assert!(!owned_session(&v, b, w, id));
        }
        let mut remote = v.clone();
        remote["local"] = json!(false);
        assert!(!owned_session(&remote, "B", "W", "L"));
    }
}
