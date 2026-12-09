use super::Result;
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

const ROOT: &str = "Tesseract Desktop Candidate Data";

pub struct CandidatePaths {
    pub workspace: PathBuf,
    pub home: PathBuf,
    pub webview: PathBuf,
}

fn physical_directory(m: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    m.is_dir() && m.file_attributes() & 0x400 == 0 // FILE_ATTRIBUTE_REPARSE_POINT
}

fn ensure_private_child(parent: &Path, name: &str, marker_name: &str) -> Result<PathBuf> {
    let target = parent.join(name);
    match fs::create_dir(&target) {
        Ok(()) => {},
        Err(e) if e.kind() == ErrorKind::AlreadyExists => {},
        Err(e) => return Err(e.into()),
    }
    if !physical_directory(&fs::symlink_metadata(&target)?) {
        return Err("Refusing a redirected Candidate state directory".into());
    }
    let actual = dunce::canonicalize(&target)?;
    if actual.as_os_str().to_string_lossy().to_lowercase() != target.as_os_str().to_string_lossy().to_lowercase() {
        return Err("Candidate state did not resolve to its fixed current-user location".into());
    }
    let marker = actual.join(marker_name);
    match fs::symlink_metadata(&marker) {
        Ok(m) => {
            use std::os::windows::fs::MetadataExt;
            if !m.is_file() || m.len() != 0 || m.file_attributes() & 0x400 != 0 {
                return Err("Invalid Candidate state marker".into());
            }
        },
        Err(e) if e.kind() == ErrorKind::NotFound => {
            if fs::read_dir(&actual)?.next().is_some() {
                return Err("Refusing nonempty Candidate state without its marker".into());
            }
            fs::OpenOptions::new().write(true).create_new(true).open(marker)?;
        },
        Err(e) => return Err(e.into()),
    }
    Ok(actual)
}

pub fn open(local_data: &Path, installed_binary: &Path) -> Result<CandidatePaths> {
    let base = dunce::canonicalize(local_data)?;
    let expected_bin = base.join("Tesseract Desktop Candidate").join("tesseract-desktop-candidate.exe");
    let actual_bin = dunce::canonicalize(installed_binary)?;
    if expected_bin.as_os_str().to_string_lossy().to_lowercase() != actual_bin.as_os_str().to_string_lossy().to_lowercase() {
        return Err("Start the Candidate from its installed Start Menu shortcut".into());
    }
    let root = ensure_private_child(&base, ROOT, ".candidate-state-v1")?;
    Ok(CandidatePaths {
        workspace: ensure_private_child(&root, "workspace", ".tesseract-prototype-workspace")?,
        home: ensure_private_child(&root, "sidecar-profile", ".candidate-sidecar-profile-v1")?,
        webview: ensure_private_child(&root, "webview-profile", ".candidate-webview-profile-v1")?,
    })
}

#[cfg(test)]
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
