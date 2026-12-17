//! Windows-only synthetic acceptance fixtures for the unlinked lease primitive.
use super::*;
use std::{
    fs,
    io::Write,
    os::windows::{ffi::OsStrExt, io::FromRawHandle},
    path::Path,
    sync::atomic::{AtomicU64, Ordering},
};

static NEXT: AtomicU64 = AtomicU64::new(0);
const KNOWN_PUBLIC_READ: bool = true;

#[repr(C)]
struct SecurityAttributes {
    length: u32,
    descriptor: *mut std::ffi::c_void,
    inherit_handle: i32,
}

#[link(name = "kernel32")]
extern "system" {
    fn CreateDirectoryW(name: *const u16, attributes: *const SecurityAttributes) -> i32;
    fn CreateFileW(
        name: *const u16, access: u32, share: u32, attributes: *const SecurityAttributes,
        disposition: u32, flags: u32, template: *mut std::ffi::c_void,
    ) -> *mut std::ffi::c_void;
}
#[link(name = "advapi32")]
extern "system" {
    fn ConvertSidToStringSidW(sid: *mut std::ffi::c_void, text: *mut *mut u16) -> i32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        text: *const u16, revision: u32, descriptor: *mut *mut std::ffi::c_void, length: *mut u32,
    ) -> i32;
}
fn utf16(p: &Path) -> Vec<u16> {
    p.as_os_str().encode_wide().chain(Some(0)).collect()
}
fn fixture_dacl(directory: bool, public_read: bool) -> LocalMemory {
    let me = CurrentUser::read().expect("read test token SID");
    let mut name = std::ptr::null_mut();
    assert_ne!(unsafe { ConvertSidToStringSidW(me.sid, &mut name) }, 0);
    let allocation = LocalMemory(name.cast());
    let len = (0..184).find(|&i| unsafe { *name.add(i) } == 0).unwrap();
    let user = String::from_utf16(unsafe { std::slice::from_raw_parts(name, len) }).unwrap();
    drop(allocation);
    let flags = if directory { "OICI" } else { "" };
    let extra = if public_read { "(A;;GR;;;WD)" } else { "" };
    let sddl = format!("O:{user}D:P(A;{flags};FA;;;SY)(A;{flags};FA;;;{user}){extra}");
    let wide = sddl.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
    let mut descriptor = std::ptr::null_mut();
    assert_ne!(
        unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide.as_ptr(), 1, &mut descriptor, std::ptr::null_mut(),
        ) },
        0,
    );
    LocalMemory(descriptor)
}
fn attrs(descriptor: &LocalMemory) -> SecurityAttributes {
    SecurityAttributes { length: std::mem::size_of::<SecurityAttributes>() as u32,
        descriptor: descriptor.0, inherit_handle: 0 }
}
fn create_gate(root: &Path, bytes: &[u8], public_read: bool) {
    let descriptor = fixture_dacl(false, public_read);
    let attr = attrs(&descriptor);
    let path = utf16(&root.join(".workspace-gate-v1"));
    let raw = unsafe {
        CreateFileW(path.as_ptr(), 0x40000000, 0, &attr, 1, 0x80, std::ptr::null_mut())
    }; // GENERIC_WRITE, CREATE_NEW, FILE_ATTRIBUTE_NORMAL
    assert_ne!(raw as isize, -1, "fixture gate create: {:?}", std::io::Error::last_os_error());
    let mut file = unsafe { File::from_raw_handle(raw) };
    file.write_all(bytes).unwrap();
    file.sync_all().unwrap();
}
struct Fixture {
    base: PathBuf,
    control: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let temp = normalize_local(&fs::canonicalize(std::env::temp_dir()).unwrap()).unwrap();
        let base = loop {
            let name = format!("tesseract-gate-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed));
            let place = temp.join(name);
            match fs::create_dir(&place) {
                Ok(()) => break place,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("test fixture directory: {e}"),
            }
        };
        let control = base.join("Tesseract Desktop Candidate Data");
        let descriptor = fixture_dacl(true, false);
        let attr = attrs(&descriptor);
        assert_ne!(unsafe { CreateDirectoryW(utf16(&control).as_ptr(), &attr) }, 0);
        File::create(control.join(".candidate-state-v1")).unwrap();
        Self { base, control }
    }
    fn hold(&self) -> File {
        // Independent ordinary OS handle, as the existing CandidatePaths makes.
        fs::OpenOptions::new().read(true).share_mode(3)
            .custom_flags(0x02000000 | 0x00200000).open(&self.control).unwrap()
    }
    fn bind(&self) -> Result<WorkspaceGate, GateError> {
        WorkspaceGate::bind_verified_control(&self.control, &self.hold())
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.base).expect("the synthetic lease has released all of its handles");
    }
}

// Synthetic coverage for the unlinked location guard. This remains distinct
// from the installed fixture that must prove the actual known-folder path.
#[test]
fn direct_fixed_volume_mapping_has_only_a_single_numeric_physical_suffix() {
    use super::native_location::direct_harddisk_mapping;
    assert!(direct_harddisk_mapping(r"\Device\HarddiskVolume7"));
    assert!(direct_harddisk_mapping(r"\DEVICE\HARDDISKVOLUME32"));
    for bad in [r"\??\C:\Users\fake", r"\Device\Mup\server", r"\Device\HarddiskVolume8\folder",
        r"\Device\HarddiskVolume", r"\Device\HarddiskVolume3x", r"\Device\HarddiskVolume0000000000000009"] {
        assert!(!direct_harddisk_mapping(bad), "unexpected direct physical mapping");
    }
}

#[test]
fn overlap_is_component_bound_and_windows_case_insensitive() {
    use super::native_location::path_overlap;
    assert!(path_overlap(Path::new(r"C:\Users\Me\Data"), Path::new(r"c:\users\me\data\work")));
    assert!(path_overlap(Path::new(r"D:\A\B"), Path::new(r"d:\a")));
    assert!(!path_overlap(Path::new(r"C:\Users\Me\Data"), Path::new(r"C:\Users\Me\Database")));
    assert!(!path_overlap(Path::new(r"C:\Users\Me"), Path::new(r"D:\Users\Me")));
}

#[test]
fn alternate_names_and_device_forms_are_not_accepted_as_selected_path() {
    use super::native_location::strict_local_path;
    for bad in [r"C:\Users\CON", r"C:\Users\NUL.log", r"C:\Users\COM1.txt", r"C:\Users\LPT¹",
        r"C:\Users\space. ", r"C:\Users\..\name", r"C:\Users\foo:stream", r"\\host\share\",
        r"\\.\C:\foo", r"\\?\Volume{11111111-1111-1111-1111-111111111111}\foo"] {
        assert!(strict_local_path(Path::new(bad)).is_err());
    }
    assert!(strict_local_path(Path::new(r"C:\Users\ไทย")).is_ok());
}

#[test]
fn test_medium_must_pin_exact_real_ntfs_volume_and_control_acl() {
    use super::native_location::{pin_local_dir, protect_exact_child, verify_fixed_control};
    let f = Fixture::new();
    let parent = pin_local_dir(&f.control).expect("Windows x64 job requires fixed local NTFS fixture");
    // Ordinary fake local app-data path must not pass the real KnownFolder / protected-store check.
    assert!(verify_fixed_control(&f.control,&f.hold()).is_err());
    let leaf = f.control.join(".workspace-location-v1");
    let descriptor = fixture_dacl(true, false);
    let a = attrs(&descriptor);
    assert_ne!(unsafe { CreateDirectoryW(utf16(&leaf).as_ptr(), &a) }, 0);
    let child = protect_exact_child(&parent, ".workspace-location-v1").expect("exact private ACL");
    let renamed = f.control.join("renamed");
    assert!(fs::rename(&leaf, &renamed).is_err(), "held data-access pin must reject rename");
    assert!(leaf.is_dir() && !renamed.exists(), "failed rename must not alter fixture namespace");
    drop(child);
    fs::rename(&leaf, &renamed).expect("rename must work after the pin, not fail for unrelated reasons");
    assert!(renamed.is_dir() && !leaf.exists());
    let public = f.control.join("public");
    let descriptor = fixture_dacl(true, true);
    let a = attrs(&descriptor);
    assert_ne!(unsafe { CreateDirectoryW(utf16(&public).as_ptr(), &a) }, 0);
    assert!(protect_exact_child(&parent,"public").is_err());
}

#[test]
fn physical_overlap_matches_equal_ids_independent_of_drive_spelling() {
    use super::native_location::{physical_overlap,synthetic_identity};
    let upstream=[synthetic_identity("volume-1",100),synthetic_identity("volume-1",101)];
    let descendant=[synthetic_identity("volume-1",100),synthetic_identity("volume-1",101),synthetic_identity("volume-1",102)];
    let sibling=[synthetic_identity("volume-1",100),synthetic_identity("volume-1",103)];
    let different_volume=[synthetic_identity("volume-2",100),synthetic_identity("volume-2",101)];
    assert!(physical_overlap(&upstream,&descendant));
    assert!(physical_overlap(&descendant,&upstream));
    assert!(!physical_overlap(&upstream,&sibling));
    assert!(!physical_overlap(&upstream,&different_volume));
    assert!(physical_overlap(&[],&upstream),"incomplete physical identities must refuse");
}

const EXACT: &[u8] = b"TESSERACT-WORKSPACE-GATE/1\n";

#[test]
fn gui_and_independent_stdio_shared_handles_can_coexist_and_each_blocks_maintenance() {
    let f = Fixture::new();
    create_gate(&f.control, EXACT, false);
    let gui = f.bind().unwrap();
    let stdio = f.bind().unwrap();
    let maintenance = f.bind().unwrap();
    let a = gui.try_acquire(GateMode::Shared).unwrap();
    let b = stdio.try_acquire(GateMode::Shared).unwrap();
    assert!(matches!(maintenance.try_acquire(GateMode::Exclusive), Err(GateError::Busy)));
    drop(a);
    assert!(matches!(maintenance.try_acquire(GateMode::Exclusive), Err(GateError::Busy)));
    drop(b);
    assert!(maintenance.try_acquire(GateMode::Exclusive).is_ok());
}

#[test]
fn maintenance_denies_both_new_shared_and_exclusive_handles_and_drop_releases_it() {
    let f = Fixture::new();
    create_gate(&f.control, EXACT, false);
    let maintenance = f.bind().unwrap();
    let token = maintenance.try_acquire(GateMode::Exclusive).unwrap();
    drop(maintenance);
    let other = f.bind().unwrap();
    assert!(matches!(other.try_acquire(GateMode::Shared), Err(GateError::Busy)));
    assert!(matches!(other.try_acquire(GateMode::Exclusive), Err(GateError::Busy)));
    drop(token);
    assert!(other.try_acquire(GateMode::Shared).is_ok());
}

#[test]
fn scope_and_lease_keep_file_and_control_against_replacement_and_release_only_on_drop() {
    let f = Fixture::new();
    create_gate(&f.control, EXACT, false);
    let gate = f.control.join(".workspace-gate-v1");
    let lease = f.bind().unwrap().try_acquire(GateMode::Shared).unwrap();
    assert!(fs::rename(&gate, f.control.join("unexpected")).is_err());
    assert!(fs::rename(&f.control, f.base.join("unexpected-root")).is_err());
    drop(lease);
    fs::rename(&gate, f.control.join("private-finished")).unwrap();
    assert!(matches!(f.bind(), Err(GateError::MissingGate)));
    assert_eq!(fs::read(f.control.join("private-finished")).unwrap(), EXACT);
}

#[test]
fn refuses_wrong_control_handle_alias_or_non_single_link_file() {
    let f = Fixture::new();
    let other = Fixture::new();
    create_gate(&f.control, EXACT, false);
    assert!(matches!(WorkspaceGate::bind_verified_control(&f.control, &other.hold()),
        Err(GateError::UnsafeControl)));
    let alias = f.control.join("..").join("Tesseract Desktop Candidate Data");
    assert!(matches!(WorkspaceGate::bind_verified_control(&alias, &f.hold()),
        Err(GateError::UnsafeControl)));
    let original = f.control.join(".workspace-gate-v1");
    fs::hard_link(&original, f.control.join("another-name")).unwrap();
    assert!(matches!(f.bind(), Err(GateError::UnsafeGate)));
    assert_eq!(fs::read(original).unwrap(), EXACT);
}

#[test]
fn missing_unsafe_version_and_broader_acl_fail_without_creating_or_editing_any_gate() {
    let missing = Fixture::new();
    assert!(matches!(missing.bind(), Err(GateError::MissingGate)));
    assert!(!missing.control.join(".workspace-gate-v1").exists());

    let old = Fixture::new();
    let version = b"TESSERACT-WORKSPACE-GATE/2\n";
    create_gate(&old.control, version, false);
    let busy = old.bind().unwrap();
    for mode in [GateMode::Exclusive, GateMode::Shared] {
        assert!(matches!(busy.try_acquire(mode), Err(GateError::BadProtocol)));
    }
    assert_eq!(fs::read(old.control.join(".workspace-gate-v1")).unwrap(), version);

    let public = Fixture::new();
    create_gate(&public.control, EXACT, KNOWN_PUBLIC_READ);
    assert!(matches!(public.bind(), Err(GateError::UnsafeGate)));
    assert_eq!(fs::read(public.control.join(".workspace-gate-v1")).unwrap(), EXACT);
}

// Synthetic cross-process lease fixture. It is distinct from the real installed
// GUI/stdio qualification and runs only when this test executable self-spawns.
const FIXTURE_CONTROL: &str = "TESSERACT_TEST_LEASE_CONTROL_V1";
const FIXTURE_SENTINEL: &str = "tesseract-test-leased-v1";
fn is_fixture_ready(line: &str, expected_pid: u32) -> bool {
    line == format!("{FIXTURE_SENTINEL}:{expected_pid}")
}

#[test]
fn child_readiness_rejects_wrong_pid_prefix_or_unframed_data() {
    assert!(is_fixture_ready("tesseract-test-leased-v1:39481",39481));
    for wrong in ["tesseract-test-leased-v1", "tesseract-test-leased-v1:39482",
                  "test child ... tesseract-test-leased-v1:39481", "tesseract-test-leased-v1:39481 ",
                  ""] {
        assert!(!is_fixture_ready(wrong,39481));
    }
}
const FIXTURE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

#[test]
fn workspace_lease_fixture_child() {
    use std::io::{Read as _, Write as _};
    let Some(control) = std::env::var_os(FIXTURE_CONTROL) else { return };
    let control = normalize_local(Path::new(&control)).expect("absolute fixture control");
    let name = control.parent().and_then(Path::file_name).and_then(|s| s.to_str()).unwrap_or("");
    assert!(name.starts_with("tesseract-gate-"), "refusing nonfixture path");
    let expected_root = normalize_local(&fs::canonicalize(std::env::temp_dir()).unwrap()).unwrap();
    assert_eq!(control.parent().and_then(Path::parent), Some(expected_root.as_path()));
    let pin = fs::OpenOptions::new().read(true).share_mode(3)
        .custom_flags(0x02000000 | 0x00200000).open(&control).unwrap();
    let gate = WorkspaceGate::bind_verified_control(&control, &pin).unwrap();
    let lease = gate.try_acquire(GateMode::Shared).expect("child shared fixture lock");
    drop(gate);
    drop(pin);
    // Serial libtest's pretty formatter writes its test name without a
    // newline. Delimit the exact frame independently of that output.
    println!("\n{FIXTURE_SENTINEL}:{}", std::process::id());
    std::io::stdout().flush().unwrap();
    let mut input = [0u8; 1];
    std::io::stdin().lock().read_exact(&mut input).unwrap();
    assert_eq!(input, [b'q']);
    drop(lease);
}

struct LeaseFixtureChild(std::process::Child);
impl Drop for LeaseFixtureChild {
    fn drop(&mut self) {
        // Only this test's uniquely spawned subprocess; never enumerate or
        // terminate some unrelated process. Ensure fixture handles are gone.
        if !matches!(self.0.try_wait(), Ok(Some(_))) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}
impl LeaseFixtureChild {
    fn start(control: &Path) -> Self {
        use std::io::BufRead as _;
        use std::process::{Command, Stdio};
        let (_, test_module) = module_path!().split_once("::").expect("qualified test module");
        let selector = format!("{test_module}::workspace_lease_fixture_child");
        let mut child = Self(Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &selector, "--nocapture", "--test-threads=1"])
            .env(FIXTURE_CONTROL, control)
            .stdin(Stdio::piped()).stdout(Stdio::piped())
            .spawn().expect("spawn only this owned test binary"));
        let expected_pid = child.0.id();
        let output = child.0.stdout.take().unwrap();
        let (send, receive) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for line in std::io::BufReader::new(output).lines() {
                match line {
                    Ok(line) if is_fixture_ready(&line, expected_pid) => {
                        let _ = send.send(());
                    }
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
        });
        if let Err(error) = receive.recv_timeout(FIXTURE_TIMEOUT) {
            panic!("owned child {expected_pid} gave no lock acknowledgement: {error:?}; exit={:?}", child.0.try_wait());
        }
        assert!(child.0.try_wait().unwrap().is_none(), "child must still hold the acknowledged lock");
        child
    }
    fn release(mut self) {
        let mut input = self.0.stdin.take().unwrap();
        input.write_all(b"q").unwrap();
        drop(input);
        let deadline = std::time::Instant::now() + FIXTURE_TIMEOUT;
        loop {
            if let Some(status) = self.0.try_wait().unwrap() {
                assert!(status.success());
                return;
            }
            assert!(std::time::Instant::now() < deadline, "owned synthetic child did not exit");
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
}

#[test]
fn two_independent_processes_hold_shared_lease_until_each_owned_child_exits() {
    let f = Fixture::new();
    create_gate(&f.control, EXACT, false);
    let maintenance = f.bind().unwrap();
    let gui_like = LeaseFixtureChild::start(&f.control);
    let stdio_like = LeaseFixtureChild::start(&f.control);
    assert_ne!(gui_like.0.id(), stdio_like.0.id(), "two distinct live child processes required");
    assert!(matches!(maintenance.try_acquire(GateMode::Exclusive), Err(GateError::Busy)));
    gui_like.release();
    assert!(matches!(maintenance.try_acquire(GateMode::Exclusive), Err(GateError::Busy)));
    stdio_like.release();
    assert!(maintenance.try_acquire(GateMode::Exclusive).is_ok());
}
