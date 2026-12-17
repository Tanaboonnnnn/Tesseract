use std::{
    env,
    ffi::OsString,
    fs::{File, OpenOptions, TryLockError},
    io::{self, BufRead, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
#[cfg(any(windows, test))]
mod drive_dpapi;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "windows")]
mod windows;
#[cfg(all(windows, feature = "workspace-relocation-integration"))]
mod workspace_private_drain;
#[cfg(all(windows, feature = "workspace-enrolled-launcher"))]
mod workspace_gate;
#[cfg(any(test, all(windows, feature = "workspace-enrolled-launcher")))]
mod workspace_admission;
#[cfg(all(windows, feature = "workspace-enrolled-launcher"))]
mod installed_writer_command;
#[cfg(all(windows, feature = "workspace-enrolled-launcher"))]
use self::installed_writer_command::InstalledWriterCommand;
fn invalid(s: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, s)
}
// The GUI prepares this marker in its synthetic fixture before invoking us. Never
// create (or delete) it here: a direct invocation must not adopt an unmarked workspace.
fn lock_workspace(data: &Path) -> io::Result<(PathBuf, File)> {
    let canonical = data.canonicalize()?;
    let marker = canonical.join(".tesseract-prototype-workspace");
    let mark = marker.symlink_metadata()?;
    if !mark.is_file() || mark.len() != 0 {
        return Err(invalid(
            "prototype workspace requires an empty regular marker",
        ));
    }
    #[cfg(target_os = "linux")]
    let file = {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        if mark.nlink() != 1 {
            return Err(invalid(
                "prototype workspace marker must not be hard linked",
            ));
        }
        // flock the actual directory inode. Refreshing a marker cannot create
        // a second lock target. Linux x86_64: O_DIRECTORY | O_NOFOLLOW.
        OpenOptions::new()
            .read(true)
            .custom_flags(0o200000 | 0o400000)
            .open(&canonical)?
    };
    #[cfg(windows)]
    let file = {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        // LockFileEx needs a regular file. Do not follow reparse points and
        // do not permit deletion/rename of the locked marker (no SHARE_DELETE).
        let f = OpenOptions::new()
            .read(true)
            .custom_flags(0x00200000)
            .share_mode(3)
            .open(marker)?;
        let meta = f.metadata()?;
        if !meta.is_file() || meta.len() != 0 || meta.file_attributes() & 0x400 != 0 {
            return Err(invalid(
                "prototype workspace requires an empty regular marker, not a reparse point",
            ));
        }
        f
    };
    file.try_lock().map_err(|err| match err {
        TryLockError::WouldBlock => io::Error::new(
            io::ErrorKind::WouldBlock,
            "another native server already owns this prototype workspace",
        ),
        TryLockError::Error(e) => {
            io::Error::new(e.kind(), format!("cannot lock prototype workspace: {e}"))
        }
    })?;
    Ok((canonical, file))
}
fn run() -> io::Result<i32> {
    let mut args = env::args_os().skip(1);
    let mode = args
        .next()
        .ok_or_else(|| invalid("expected server or mcp-stdio"))?;
    #[cfg(windows)]
    if mode == "drive-dpapi" {
        let encrypt = match args.next().as_deref().and_then(|arg| arg.to_str()) {
            Some("protect") => true,
            Some("unprotect") => false,
            _ => return Err(invalid("invalid Drive credential operation")),
        };
        if args.next().is_some() {
            return Err(invalid("invalid Drive credential arguments"));
        }
        return drive_dpapi::run(encrypt).map(|()| 0);
    }
    #[cfg(all(windows,feature="workspace-native-fresh"))]
    {
        use workspace_gate::native_location::fresh_genesis::{inspect_mode,FreshMode};
        let state=inspect_mode().map_err(|_|invalid("Protected workspace state could not be determined"))?;
        if mode=="server-fresh" {
            if state!=FreshMode::Protected {return Err(invalid("No protected workspace selected"))}
            return run_fresh_gui(args);
        }
        // Do not relay a protected path through the old unchecked resource
        // override in either GUI or stdio after a protected generation exists.
        if state==FreshMode::Protected {return Err(invalid("Protected workspace requires its installed native entry"))}
    }
    let server = mode == "server";
    if !server && mode != "mcp-stdio" {
        return Err(invalid("unknown mode"));
    }
    let (mut resources, mut data, mut port, mut agent, mut profile) =
        (None, None, None, None, None);
    while let Some(k) = args.next() {
        let v = args.next().ok_or_else(|| invalid("missing option value"))?;
        let dest = match k.to_str() {
            Some("--resources") => &mut resources,
            Some("--data") => &mut data,
            Some("--port") if server => {
                if !matches!(
                    v.to_str().and_then(|s| s.parse::<u16>().ok()),
                    Some(1..=65535)
                ) {
                    return Err(invalid("invalid port"));
                };
                &mut port
            }
            Some("--agent") if !server => &mut agent,
            Some("--profile") if !server => {
                if !matches!(v.to_str(), Some("local" | "remote" | "classroom")) {
                    return Err(invalid("invalid profile"));
                };
                &mut profile
            }
            _ => return Err(invalid("unknown or inapplicable option")),
        };
        if dest.replace(v).is_some() {
            return Err(invalid("duplicate option"));
        }
    }
    let data = PathBuf::from(data.ok_or_else(|| invalid("required --data"))?);
    // Never guess a distribution-specific resources directory relative to cwd.
    let root = PathBuf::from(resources.ok_or_else(|| {
        invalid("required --resources (absolute installed or runtime-resolved directory)")
    })?);
    if !data.is_absolute() || !root.is_absolute() {
        return Err(invalid("paths must be absolute"));
    }
    let node = root.join(if cfg!(windows) {
        "node/node.exe"
    } else {
        "node/node"
    });
    let mcp = root.join("backend/mcp-stdio.mjs");
    let entry = if server {
        root.join("backend/server.mjs")
    } else {
        mcp.clone()
    };
    for f in [&node, &entry] {
        if !f.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                format!("missing {}", f.display()),
            ));
        }
    }
    // Optional qualification image only: both routes hold a shared enrolled
    // writer lease for their complete lifetime and fail closed before spawn.
    // The feature is off in ordinary builds until provisioning, maintenance
    // proof, and clean legacy shutdown qualification are available.
    #[cfg(all(windows, feature = "workspace-enrolled-launcher",not(feature="workspace-native-fresh")))]
    let enrolled_writer = workspace_gate::writer_journal::windows_native::bind_writer_for_real_launch(&data)?;
    let mut cmd = Command::new(node);
    // Never relay internal future maintenance endpoint text on normal
    // launches. Only a native owned supervisor may bind it to its child.
    cmd.env_remove("TESSERACT_PRIVATE_DRAIN_PIPE")
        .env_remove("TESSERACT_PRIVATE_DRAIN_TICKET");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW; piped protocol stdio still works.
    }
    cmd.arg(entry).arg("--data");
    if !server {
        cmd.arg(data);
        if let Some(a) = agent {
            cmd.arg("--agent").arg(a);
        }
        if let Some(p) = profile {
            cmd.arg("--profile").arg(p);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            return Err(cmd.exec());
        }
        #[cfg(windows)]
        {
            let _owned_job = windows::own_job()?;
            #[cfg(all(feature = "workspace-enrolled-launcher",not(feature="workspace-native-fresh")))]
            enrolled_writer.assert_pinned_workspace()?;
            return Ok(cmd.status()?.code().unwrap_or(1));
        }
    }
    // Keep the OS handle alive until supervision returns. Linux fork shares the
    // lock with the guardian, independent of the outer launcher; exec closes it
    // in Node. Do not explicitly unlock this shared open-file description.
    let (data, _workspace_guard) = lock_workspace(&data)?;
    cmd.arg(data)
        .arg("--desktop")
        .arg("--port")
        .arg(port.unwrap_or_else(|| OsString::from("4320")))
        .env("TESSERACT_SUPERVISED", "1")
        .env("TESSERACT_MCP_ENTRY", mcp)
        .env("TESSERACT_WEB_DIR", root.join(Path::new("web")))
        .stdin(Stdio::piped());
    #[cfg(target_os = "linux")]
    {
        linux::start(cmd)
    }
    #[cfg(target_os = "windows")]
    {
        // This exact packaged executable implements the private DPAPI mode.
        // Override any inherited helper value; there is no external path option.
        cmd.env("TESSERACT_DRIVE_DPAPI_EXE", env::current_exe()?);
        let _owned_job = windows::own_job()?;
        #[cfg(all(feature = "workspace-enrolled-launcher",not(feature="workspace-native-fresh")))]
        enrolled_writer.assert_pinned_workspace()?;
        supervise(cmd, || false)
    }
}
#[cfg(all(windows,feature="workspace-native-fresh"))]
fn run_fresh_gui(args:impl Iterator<Item=OsString>)->io::Result<i32>{
    use installed_writer_command::{InstalledWriterCommand,ShellLaunchId};
    use workspace_gate::writer_journal::windows_native::bind_writer_for_real_launch;
    let args=args.collect::<Vec<_>>();
    let [key_data,data,key_port,port]=args.as_slice() else { return Err(invalid("Expected exact native workspace arguments")); };
    if key_data!="--data"||key_port!="--port"{return Err(invalid("Expected exact native workspace arguments"))}
    let data=PathBuf::from(data);
    let port=port.to_str().and_then(|value|value.parse::<u16>().ok()).filter(|p|*p!=0)
        .ok_or_else(||invalid("Invalid native desktop port"))?;
    let id=ShellLaunchId::parse(env::var("TESSERACT_LAUNCH_ID").map_err(|_|invalid("Missing native Shell launch ID"))?)?;
    let spec=InstalledWriterCommand::gui_from_shell(&data,port,id)?;
    let (mut cmd,package)=spec.into_retained_parts();
    let (_data,_workspace_guard)=lock_workspace(&data)?;
    let _owned_job=windows::own_job()?;
    let writer=bind_writer_for_real_launch(&data)?;
    writer.assert_pinned_workspace()?;
    package.revalidate()?;
    cmd.stdin(Stdio::piped());
    // No durable clean receipt is inferred from ordinary QUIT/exit status.
    supervise(cmd,||false)
}
fn supervise(mut cmd: Command, parent_gone: impl Fn() -> bool) -> io::Result<i32> {
    let mut child = cmd.spawn()?;
    let mut input = child.stdin.take();
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        for line in io::stdin().lock().lines() {
            match line {
                Ok(s) if !s.trim().eq_ignore_ascii_case("quit") => continue,
                _ => break,
            }
        }
        let _ = tx.send(());
    });
    let mut deadline = None;
    loop {
        // Linux: check the leader using waitid(WNOWAIT), retain its PID until the group is signalled.
        #[cfg(target_os = "linux")]
        if linux::finished(child.id())? {
            linux::finish_group(child.id());
            return Ok(child.wait()?.code().unwrap_or(1));
        }
        #[cfg(windows)]
        if let Some(status) = child.try_wait()? {
            return Ok(status.code().unwrap_or(1));
        }
        if deadline.is_none() && (rx.try_recv().is_ok() || parent_gone()) {
            if let Some(mut pipe) = input.take() {
                let _ = pipe.write_all(b"QUIT\n");
            }
            deadline = Some(Instant::now() + Duration::from_secs(4));
        }
        if deadline.is_some_and(|t| Instant::now() >= t) {
            #[cfg(target_os = "linux")]
            linux::finish_group(child.id());
            #[cfg(windows)]
            {
                let _ = child.kill();
            }
            let _ = child.wait();
            return Ok(1);
        }
        thread::sleep(Duration::from_millis(25));
    }
}
fn main() {
    match run() {
        Ok(code) => std::process::exit(code),
        Err(e) => {
            eprintln!("tesseract-sidecar: {e}");
            std::process::exit(1)
        }
    }
}
