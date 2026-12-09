// Linux x86_64 only (prototype target). The guardian is the Node parent, NOT in Node's group.
use std::ffi::{c_int, c_uint, c_void};
use std::{io, os::unix::process::CommandExt, process::Command};
extern "C" {
    fn fork() -> c_int;
    fn setsid() -> c_int;
    fn getpid() -> c_int;
    fn getppid() -> c_int;
    fn waitpid(pid: c_int, status: *mut c_int, options: c_int) -> c_int;
    fn waitid(kind: c_int, pid: c_uint, info: *mut c_void, options: c_int) -> c_int;
    fn kill(pid: c_int, signal: c_int) -> c_int;
    fn prctl(option: c_int, ...) -> c_int;
    fn _exit(code: c_int) -> !;
}
pub fn start(mut cmd: Command) -> io::Result<i32> {
    // Before any threads or child processes. Keep the guardian alive if the launcher is SIGKILLed.
    let owner = unsafe { getpid() };
    let guardian = unsafe { fork() };
    if guardian < 0 {
        return Err(io::Error::last_os_error());
    }
    if guardian == 0 {
        let result = (|| {
            // Survive terminal/session process-group termination of the launcher/GUI.
            // Before setsid completes there is no Node process to orphan.
            if unsafe { setsid() } < 0 {
                return Err(io::Error::last_os_error());
            }
            if unsafe { prctl(36, 1usize, 0usize, 0usize, 0usize) } < 0 {
                return Err(io::Error::last_os_error());
            }
            let expected_guardian = unsafe { getpid() };
            cmd.process_group(0);
            // A direct guardian crash also terminates the Node leader. This is not
            // a cgroup and cannot contain deliberately detached or double-forked helpers.
            unsafe {
                cmd.pre_exec(move || {
                    if prctl(1, 9usize, 0usize, 0usize, 0usize) < 0 {
                        return Err(io::Error::last_os_error());
                    }
                    // Check AFTER arming PR_SET_PDEATHSIG to close the fork race.
                    if getppid() != expected_guardian {
                        return Err(io::Error::from_raw_os_error(3)); // ESRCH
                    }
                    Ok(())
                });
            }
            let result = super::supervise(cmd, || unsafe { getppid() != owner });
            // Reap adopted same-group grandchildren after SIGKILL. Do not wait on detached third-party services.
            let end = std::time::Instant::now() + std::time::Duration::from_millis(400);
            loop {
                let r = unsafe { waitpid(-1, std::ptr::null_mut(), 1) };
                if r < 0 || std::time::Instant::now() >= end {
                    break;
                }
                if r == 0 {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
            }
            result
        })();
        let code = match result {
            Ok(v) => v,
            Err(e) => {
                eprintln!("tesseract-sidecar guardian: {e}");
                1
            }
        };
        unsafe { _exit(code) }
    }
    let mut status = 0;
    loop {
        if unsafe { waitpid(guardian, &mut status, 0) } >= 0 {
            break;
        }
        let e = io::Error::last_os_error();
        if e.kind() != io::ErrorKind::Interrupted {
            return Err(e);
        }
    }
    Ok(if status & 0x7f == 0 {
        (status >> 8) & 0xff
    } else {
        1
    })
}
pub fn finish_group(pid: u32) {
    unsafe {
        kill(-(pid as i32), 9);
    }
}
pub fn finished(pid: u32) -> io::Result<bool> {
    // x86_64 Linux siginfo_t is 128 bytes, si_pid is at byte offset 16.
    #[cfg(not(target_arch = "x86_64"))]
    compile_error!("verify siginfo_t layout for this architecture first");
    let mut info = [0u64; 16];
    let rc = unsafe { waitid(1, pid, info.as_mut_ptr().cast(), 4 | 1 | 0x01000000) };
    if rc < 0 {
        let e = io::Error::last_os_error();
        if e.kind() == io::ErrorKind::Interrupted {
            return Ok(false);
        }
        return Err(e);
    }
    Ok((info[2] as u32) == pid)
}
