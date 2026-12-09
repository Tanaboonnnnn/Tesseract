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

pub struct CandidatePaths {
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
    match created {
        Ok(()) => {},
        Err(e) if e.kind() == ErrorKind::AlreadyExists => {},
        Err(e) => return Err(e.into()),
    }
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
        },
        Err(e) if e.kind() == ErrorKind::NotFound => {
            if fs::read_dir(&actual)?.next().is_some() {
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
        },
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
    let valid_kind = if directory { m.is_dir() } else { m.is_file() && m.mode() & 0o111 != 0 };
    if !valid_kind || m.uid() != 0 || m.mode() & 0o022 != 0 {
        return Err(format!("Refusing an untrusted Candidate package entry: {}", path.display()).into());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub fn linux_resources() -> Result<PathBuf> {
    let root = PathBuf::from(LINUX_RESOURCES);
    require_package_entry(root.parent().ok_or("Missing Candidate resource parent")?, true)?;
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

pub fn open(local_data: &Path, installed_binary: &Path) -> Result<CandidatePaths> {
    let base = current_state_base(local_data, installed_binary)?;
    let root = ensure_private_child(&base, ROOT, ".candidate-state-v1")?;
    Ok(CandidatePaths {
        workspace: ensure_private_child(&root, "workspace", ".tesseract-prototype-workspace")?,
        home: ensure_private_child(&root, "sidecar-profile", ".candidate-sidecar-profile-v1")?,
        webview: ensure_private_child(&root, "webview-profile", ".candidate-webview-profile-v1")?,
    })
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
        let first = open(base, &bin).unwrap();
        assert!(!first.workspace.starts_with(&install));
        assert!(!first.home.starts_with(&first.workspace));
        assert!(!first.webview.starts_with(&first.home));
        fs::write(first.workspace.join("draft ไทย"), b"synthetic").unwrap();
        fs::write(first.home.join("profile ไทย"), b"synthetic").unwrap();
        let second = open(base, &bin).unwrap();
        assert_eq!(fs::read(second.workspace.join("draft ไทย")).unwrap(), b"synthetic");
        assert_eq!(fs::read(second.home.join("profile ไทย")).unwrap(), b"synthetic");
        assert!(open(base, &first.workspace.join("draft ไทย")).is_err());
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
