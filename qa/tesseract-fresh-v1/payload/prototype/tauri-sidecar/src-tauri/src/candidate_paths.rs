use super::Result;
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

#[cfg(windows)]
const ROOT: &str = "Tesseract Desktop Candidate Data";
#[cfg(target_os = "linux")]
const ROOT: &str = "tesseract-desktop-candidate";
#[cfg(target_os = "linux")]
const LINUX_EXECUTABLE: &str = "/usr/bin/tesseract-desktop-candidate";
#[cfg(target_os = "linux")]
const LINUX_RESOURCES: &str = "/usr/lib/Tesseract Desktop Candidate/p5";
#[cfg(target_os = "linux")]
const LINUX_SIDECAR: &str = "tesseract-candidate-sidecar";

#[derive(Clone)]
pub struct CandidatePaths {
    pub root: PathBuf,
    root_handle: std::sync::Arc<fs::File>,
    pub workspace: PathBuf,
    pub home: PathBuf,
    pub webview: PathBuf,
}

#[cfg(windows)]
fn physical_directory(m: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    m.is_dir() && m.file_attributes() & 0x400 == 0 // FILE_ATTRIBUTE_REPARSE_POINT
}

#[cfg(target_os = "linux")]
fn effective_uid() -> u32 {
    extern "C" {
        fn geteuid() -> u32;
    }
    // Linux uid_t is an unsigned 32-bit integer.
    unsafe { geteuid() }
}

#[cfg(target_os = "linux")]
pub fn ensure_regular_user() -> Result<()> {
    if effective_uid() == 0 {
        return Err("Open the installed Candidate as your normal desktop user, not as root".into());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn physical_directory(m: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    m.is_dir() && m.uid() == effective_uid() && m.mode() & 0o777 == 0o700
}

#[cfg(windows)]
fn same_path(a: &Path, b: &Path) -> bool {
    a.as_os_str().to_string_lossy().to_lowercase() == b.as_os_str().to_string_lossy().to_lowercase()
}

#[cfg(target_os = "linux")]
fn same_path(a: &Path, b: &Path) -> bool {
    a == b
}

#[cfg(windows)]
fn valid_marker(m: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    m.is_file() && m.len() == 0 && m.file_attributes() & 0x400 == 0
}

#[cfg(target_os = "linux")]
fn valid_marker(m: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    m.is_file() && m.len() == 0 && m.uid() == effective_uid() && m.nlink() == 1
}

fn ensure_private_child(parent: &Path, name: &str, marker_name: &str) -> Result<PathBuf> {
    let target = parent.join(name);
    #[cfg(windows)]
    let created = fs::create_dir(&target);
    #[cfg(target_os = "linux")]
    let created = {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(&target)
    };
    let is_new = match created {
        Ok(()) => true,
        Err(e) if e.kind() == ErrorKind::AlreadyExists => false,
        Err(e) => return Err(e.into()),
    };
    if !physical_directory(&fs::symlink_metadata(&target)?) {
        return Err("Refusing a redirected or non-private Candidate state directory".into());
    }
    let actual = dunce::canonicalize(&target)?;
    if !same_path(&actual, &target) {
        return Err("Candidate state did not resolve to its fixed current-user location".into());
    }
    let marker = actual.join(marker_name);
    match fs::symlink_metadata(&marker) {
        Ok(m) => {
            if !valid_marker(&m) {
                return Err("Invalid Candidate state marker".into());
            }
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {
            if !is_new || fs::read_dir(&actual)?.next().is_some() {
                return Err("Refusing nonempty Candidate state without its marker".into());
            }
            let mut options = fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(target_os = "linux")]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            options.open(marker)?;
        }
        Err(e) => return Err(e.into()),
    }
    Ok(actual)
}

#[cfg(windows)]
fn current_state_base(local_data: &Path, installed_binary: &Path) -> Result<PathBuf> {
    let base = dunce::canonicalize(local_data)?;
    let expected_bin = base
        .join("Tesseract Desktop Candidate")
        .join("tesseract-desktop-candidate.exe");
    let actual_bin = dunce::canonicalize(installed_binary)?;
    if !same_path(&actual_bin, &expected_bin) {
        return Err("Start the Candidate from its installed Start Menu shortcut".into());
    }
    Ok(base)
}

#[cfg(target_os = "linux")]
fn current_state_base(local_data: &Path, installed_binary: &Path) -> Result<PathBuf> {
    let expected_bin = Path::new(LINUX_EXECUTABLE);
    require_package_entry(expected_bin, false)?;
    if dunce::canonicalize(installed_binary)? != dunce::canonicalize(expected_bin)? {
        return Err("Start the Candidate from the installed desktop entry".into());
    }
    if !local_data.is_absolute() || local_data.parent().is_none() {
        return Err("XDG user data directory must be an absolute non-root path".into());
    }
    fs::create_dir_all(local_data)?;
    Ok(dunce::canonicalize(local_data)?)
}

#[cfg(target_os = "linux")]
fn require_package_entry(path: &Path, directory: bool) -> Result<()> {
    use std::os::unix::fs::MetadataExt;
    let m = fs::symlink_metadata(path)?;
    let valid_kind = if directory {
        m.is_dir()
    } else {
        m.is_file() && m.mode() & 0o111 != 0
    };
    if !valid_kind || m.uid() != 0 || m.mode() & 0o022 != 0 {
        return Err(format!(
            "Refusing an untrusted Candidate package entry: {}",
            path.display()
        )
        .into());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub fn linux_resources() -> Result<PathBuf> {
    let root = PathBuf::from(LINUX_RESOURCES);
    require_package_entry(
        root.parent().ok_or("Missing Candidate resource parent")?,
        true,
    )?;
    require_package_entry(&root, true)?;
    Ok(root)
}

#[cfg(target_os = "linux")]
pub fn linux_sidecar(resources: &Path) -> Result<PathBuf> {
    if resources != Path::new(LINUX_RESOURCES) {
        return Err("Refusing unexpected Linux Candidate resource layout".into());
    }
    let helper = resources.join(LINUX_SIDECAR);
    require_package_entry(&helper, false)?;
    Ok(helper)
}

pub fn prepare(local_data: &Path, installed_binary: &Path) -> Result<CandidatePaths> {
    let base = current_state_base(local_data, installed_binary)?;
    let root = ensure_private_child(&base, ROOT, ".candidate-state-v1")?;
    let root_handle = std::sync::Arc::new(open_directory(&root)?);
    #[cfg(all(windows,feature="workspace-native-fresh-shell"))]
    let legacy=matches!(
        crate::workspace_gate::native_location::fresh_genesis::inspect_mode(),
        Ok(crate::workspace_gate::native_location::fresh_genesis::FreshMode::Legacy)
    );
    #[cfg(not(all(windows,feature="workspace-native-fresh-shell")))]
    let legacy=true;
    let (home,webview)=if legacy {
        (ensure_private_child(&root, "sidecar-profile", ".candidate-sidecar-profile-v1")?,
         ensure_private_child(&root, "webview-profile", ".candidate-webview-profile-v1")?)
    }else{
        // Placeholders only, never created or passed to a fresh backend.
        // Protected activation supplies separately pinned profile paths.
        (root.join("sidecar-profile"),root.join("webview-profile"))
    };
    let paths = CandidatePaths {
        root: root.clone(),
        root_handle,
        workspace: root.join("workspace"),
        home,
        webview,
    };
    // The protected feature can observe a legacy or pending generation.
    // Old install staging may contain the only surviving study copy, so
    // starting this opt-in package must not remove abandoned import trees.
    #[cfg(not(all(windows,feature="workspace-native-fresh-shell")))]
    paths.prune_abandoned();
    Ok(paths)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn candidate_state_is_persistent_and_separate_from_binaries() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let install = base.join("Tesseract Desktop Candidate");
        fs::create_dir(&install).unwrap();
        let bin = install.join("tesseract-desktop-candidate.exe");
        fs::write(&bin, b"fake PE").unwrap();
        let first = prepare(base, &bin).unwrap();
        assert!(!first.has_workspace().unwrap());
        first.fresh().unwrap();
        assert!(!first.workspace.starts_with(&install));
        assert!(!first.home.starts_with(&first.workspace));
        assert!(!first.webview.starts_with(&first.home));
        fs::write(first.workspace.join("draft ไทย"), b"synthetic").unwrap();
        fs::write(first.home.join("profile ไทย"), b"synthetic").unwrap();
        let second = prepare(base, &bin).unwrap();
        assert!(second.has_workspace().unwrap());
        assert_eq!(
            fs::read(second.workspace.join("draft ไทย")).unwrap(),
            b"synthetic"
        );
        assert_eq!(
            fs::read(second.home.join("profile ไทย")).unwrap(),
            b"synthetic"
        );
        assert!(prepare(base, &first.workspace.join("draft ไทย")).is_err());
    }

    #[test]
    fn unrelated_existing_state_is_not_opened() {
        let dir = tempfile::tempdir().unwrap();
        let base = dunce::canonicalize(dir.path()).unwrap();
        let unrelated = base.join(ROOT);
        fs::create_dir(&unrelated).unwrap();
        fs::write(unrelated.join("legacy"), b"unchanged").unwrap();
        assert!(ensure_private_child(&base, ROOT, ".candidate-state-v1").is_err());
        assert_eq!(fs::read(unrelated.join("legacy")).unwrap(), b"unchanged");
    }
}

const WORKSPACE_MARKER: &str = ".tesseract-prototype-workspace";

fn open_directory(path: &Path) -> std::io::Result<fs::File> {
    let mut f = fs::OpenOptions::new();
    f.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Hold the directory against renames/deletion while using its pathname.
        f.custom_flags(0x02000000 | 0x00200000).share_mode(1 | 2); // BACKUP_SEMANTICS | OPEN_REPARSE_POINT
    }
    f.open(path)
}

const TX_MARKER: &str = ".candidate-import-owner-v1";
pub struct ImportTxn {
    lock: Option<fs::File>,
    tmp: tempfile::TempDir,
}
impl ImportTxn {
    pub fn path(&self) -> &Path {
        self.tmp.path()
    }
}
impl Drop for ImportTxn {
    fn drop(&mut self) {
        drop(self.lock.take());
    }
}
fn txn_lock(dir: &Path, create: bool) -> Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true).create_new(create);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0).custom_flags(0x00200000);
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(0o400000); /* O_NOFOLLOW */
    }
    let file = options.open(dir.join(TX_MARKER))?;
    if !valid_marker(&file.metadata()?) {
        return Err("Invalid scratch lease".into());
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsRawFd;
        extern "C" {
            fn flock(fd: i32, op: i32) -> i32;
        }
        if unsafe { flock(file.as_raw_fd(), 2 | 4) } != 0 {
            return Err(std::io::Error::last_os_error().into());
        }
    }
    Ok(file)
}

impl CandidatePaths {
    fn validate_root(&self) -> Result<()> {
        let current = fs::symlink_metadata(&self.root)?;
        if !physical_directory(&current)
            || !valid_marker(&fs::symlink_metadata(
                self.root.join(".candidate-state-v1"),
            )?)
            || !same_path(&dunce::canonicalize(&self.root)?, &self.root)
        {
            return Err("Invalid Candidate state".into());
        }
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::MetadataExt;
            let held = self.root_handle.metadata()?;
            if (held.dev(), held.ino()) != (current.dev(), current.ino()) {
                return Err("Candidate state changed".into());
            }
        }
        Ok(())
    }
    // Existing unmarked, empty, partial, redirected, or foreign workspace is never adopted.
    pub fn has_workspace(&self) -> Result<bool> {
        self.validate_root()?;
        let dir = match fs::symlink_metadata(&self.workspace) {
            Ok(m) => m,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(e.into()),
        };
        if !physical_directory(&dir)
            || !same_path(&dunce::canonicalize(&self.workspace)?, &self.workspace)
            || !fs::symlink_metadata(self.workspace.join(WORKSPACE_MARKER))
                .is_ok_and(|m| valid_marker(&m))
        {
            return Err("The existing Candidate workspace cannot be verified. Nothing was overwritten or imported.".into());
        }
        Ok(true)
    }
    pub fn transaction(&self) -> Result<ImportTxn> {
        if self.has_workspace()? {
            return Err("Destination already exists".into());
        }
        let mut builder = tempfile::Builder::new();
        builder.prefix(".candidate-import-").rand_bytes(18);
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(fs::Permissions::from_mode(0o700));
        }
        let tmp = builder.tempdir_in(&self.root)?;
        let lock = txn_lock(tmp.path(), true)?;
        Ok(ImportTxn {
            lock: Some(lock),
            tmp,
        })
    }
    // Remove only our own exact, marked, currently unlocked private transactions. A missing,
    // changed or foreign marker means leave the directory alone. Never touch a source or workspace.
    fn prune_abandoned(&self) {
        if self.validate_root().is_err() {
            return;
        }
        let Ok(entries) = fs::read_dir(&self.root) else {
            return;
        };
        for e in entries.flatten() {
            let name = e.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            let Some(suffix) = name.strip_prefix(".candidate-import-") else {
                continue;
            };
            if suffix.len() != 18 || !suffix.bytes().all(|c| c.is_ascii_alphanumeric()) {
                continue;
            }
            let path = e.path();
            if !fs::symlink_metadata(&path).is_ok_and(|m| physical_directory(&m))
                || !dunce::canonicalize(&path).is_ok_and(|a| same_path(&a, &path))
                || !fs::symlink_metadata(path.join(TX_MARKER)).is_ok_and(|m| valid_marker(&m))
            {
                continue;
            }
            let Ok(lease) = txn_lock(&path, false) else {
                continue;
            };
            let Ok(contents) = fs::read_dir(&path) else {
                continue;
            };
            if !contents.into_iter().all(|e| {
                e.ok()
                    .and_then(|e| e.file_name().into_string().ok())
                    .is_some_and(|n| {
                        n == TX_MARKER
                            || n == "workspace"
                            || n.strip_prefix("tesseract-import-").is_some_and(|r| {
                                r.len() == 6 && r.bytes().all(|b| b.is_ascii_alphanumeric())
                            })
                    })
            }) {
                continue;
            }
            // On Windows the open lease excludes deletion; release only after we established it is stale.
            drop(lease);
            let _ = fs::remove_dir_all(path);
        }
    }
    pub fn fresh(&self) -> Result<()> {
        let tx = self.transaction()?;
        let src = tx.path().join("workspace");
        #[cfg(windows)]
        fs::create_dir(&src)?;
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&src)?;
        }
        self.publish(&tx)
    }
    pub fn publish(&self, tx: &ImportTxn) -> Result<()> {
        if self.has_workspace()?
            || tx.path().parent() != Some(self.root.as_path())
            || !physical_directory(&fs::symlink_metadata(tx.path())?)
        {
            return Err("Destination already exists or transaction directory changed".into());
        }
        let src = tx.path().join("workspace");
        if !physical_directory(&fs::symlink_metadata(&src)?)
            || !same_path(&dunce::canonicalize(&src)?, &src)
        {
            return Err("Invalid private transaction workspace".into());
        }
        let mut marker = fs::OpenOptions::new();
        marker.create_new(true).write(true);
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::OpenOptionsExt;
            marker.mode(0o600);
        }
        marker.open(src.join(WORKSPACE_MARKER))?.sync_all()?;
        self.publish_no_replace(tx.path())
    }
    fn publish_no_replace(&self, transaction: &Path) -> Result<()> {
        #[cfg(target_os = "linux")]
        {
            use std::os::fd::AsRawFd;
            use std::os::raw::{c_char, c_int, c_uint};
            extern "C" {
                fn renameat2(
                    oldfd: c_int,
                    old: *const c_char,
                    newfd: c_int,
                    new: *const c_char,
                    flags: c_uint,
                ) -> c_int;
            }
            let owned_stage = open_directory(transaction)?;
            let name = b"workspace\0".as_ptr().cast();
            // NOREPLACE also refuses an existing *empty* directory. There is no check-then-rename fallback.
            if unsafe {
                renameat2(
                    owned_stage.as_raw_fd(),
                    name,
                    self.root_handle.as_raw_fd(),
                    name,
                    1,
                )
            } != 0
            {
                return Err(std::io::Error::last_os_error().into());
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            #[link(name = "kernel32")]
            extern "system" {
                fn MoveFileExW(old: *const u16, new: *const u16, flags: u32) -> i32;
            }
            let old: Vec<_> = transaction
                .join("workspace")
                .as_os_str()
                .encode_wide()
                .chain(Some(0))
                .collect();
            let new: Vec<_> = self
                .workspace
                .as_os_str()
                .encode_wide()
                .chain(Some(0))
                .collect();
            // Same-volume rename, no replace-existing flag and no copy fallback.
            if unsafe { MoveFileExW(old.as_ptr(), new.as_ptr(), 0) } == 0 {
                return Err(std::io::Error::last_os_error().into());
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod first_run_tests {
    use super::*;
    fn fixture(base: &Path) -> CandidatePaths {
        let base = dunce::canonicalize(base).unwrap();
        let root = ensure_private_child(&base, ROOT, ".candidate-state-v1").unwrap();
        let root_handle = std::sync::Arc::new(open_directory(&root).unwrap());
        CandidatePaths {
            workspace: root.join("workspace"),
            home: root.join("home"),
            webview: root.join("webview"),
            root,
            root_handle,
        }
    }
    #[test]
    fn deferral_has_no_workspace_and_fresh_never_clobbers() {
        let t = tempfile::tempdir().unwrap();
        let p = fixture(t.path());
        assert!(!p.has_workspace().unwrap());
        assert!(!p.workspace.exists());
        p.fresh().unwrap();
        assert!(p.has_workspace().unwrap());
        fs::write(p.workspace.join("keep"), b"do not touch").unwrap();
        assert!(p.fresh().is_err());
        assert_eq!(fs::read(p.workspace.join("keep")).unwrap(), b"do not touch");
    }
    #[test]
    fn refuses_even_an_empty_directory_created_after_preview() {
        let t = tempfile::tempdir().unwrap();
        let p = fixture(t.path());
        let tx = p.transaction().unwrap();
        fs::create_dir(p.workspace.clone()).unwrap();
        assert!(p.publish(&tx).is_err());
        assert_eq!(fs::read_dir(&p.workspace).unwrap().count(), 0);
    }
    #[test]
    fn kernel_no_replace_keeps_both_real_empty_directories() {
        let t = tempfile::tempdir().unwrap();
        let p = fixture(t.path());
        let tx = p.transaction().unwrap();
        fs::create_dir(tx.path().join("workspace")).unwrap();
        fs::create_dir(&p.workspace).unwrap();
        assert!(p.publish_no_replace(tx.path()).is_err());
        assert!(tx.path().join("workspace").is_dir());
        assert!(p.workspace.is_dir());
    }
    #[test]
    fn only_known_stale_transactions_can_be_pruned() {
        let t = tempfile::tempdir().unwrap();
        let p = fixture(t.path());
        let active = p.transaction().unwrap();
        let orphan = p.transaction().unwrap();
        let orphan_path = orphan.path().to_owned();
        // Simulate a terminated host: let OS release lock, intentionally retain on-disk scratch.
        let mut orphan = std::mem::ManuallyDrop::new(orphan);
        drop(orphan.lock.take());
        let unknown = p.root.join(".candidate-import-000000000000000000");
        fs::create_dir(&unknown).unwrap();
        p.prune_abandoned();
        assert!(active.path().is_dir());
        assert!(unknown.is_dir());
        assert!(!orphan_path.exists());
    }
    #[test]
    fn refuses_preexisting_empty_unowned_root() {
        let t = tempfile::tempdir().unwrap();
        let root = t.path().join(ROOT);
        fs::create_dir(&root).unwrap();
        assert!(ensure_private_child(t.path(), ROOT, ".candidate-state-v1").is_err());
        assert_eq!(fs::read_dir(root).unwrap().count(), 0);
    }
}
