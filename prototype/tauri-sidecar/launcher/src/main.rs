use std::{
    env,
    ffi::OsString,
    io::{self, BufRead, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "windows")]
mod windows;
fn invalid(s: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, s)
}
fn run() -> io::Result<i32> {
    let mut args = env::args_os().skip(1);
    let mode = args
        .next()
        .ok_or_else(|| invalid("expected server or mcp-stdio"))?;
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
    let mut cmd = Command::new(node);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW; piped protocol stdio still works.
    }
    cmd.arg(entry).arg("--data").arg(data);
    if !server {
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
            windows::own_job()?;
            return Ok(cmd.status()?.code().unwrap_or(1));
        }
    }
    cmd.arg("--desktop")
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
        windows::own_job()?;
        supervise(cmd, || false)
    }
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
