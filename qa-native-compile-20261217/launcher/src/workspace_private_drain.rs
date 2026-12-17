//! Internal Win32 graceful handshake. It is never invoked by ordinary QUIT,
//! CLI flags, HTTP, WebView IPC, or default packaging. No journal write occurs.
use super::windows::RetainedLauncherJob;
use std::{
    ffi::c_void,
    fmt::Write as _,
    io::{self, Write as _},
    mem::{size_of, MaybeUninit},
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    process::{Child, Command, ExitStatus, Stdio},
    ptr::{null, null_mut},
    thread,
    time::{Duration, Instant},
};
type Handle = *mut c_void;
const PIPE_ACCESS_DUPLEX: u32 = 3;
const FILE_FLAG_FIRST_PIPE_INSTANCE: u32 = 0x0008_0000;
const PIPE_TYPE_MESSAGE: u32 = 4;
const PIPE_READMODE_MESSAGE: u32 = 2;
const PIPE_NOWAIT: u32 = 1;
const PIPE_REJECT_REMOTE_CLIENTS: u32 = 8;
const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 2;
const TOKEN_QUERY: u32 = 8;
const TOKEN_USER_INFORMATION: i32 = 1;
const ERROR_PIPE_CONNECTED: i32 = 535;
const ERROR_PIPE_LISTENING: i32 = 536;
const ERROR_NO_DATA: i32 = 232;
const ERROR_BROKEN_PIPE: i32 = 109;
const POLL: Duration = Duration::from_millis(10);
const FRAME: usize = 20;

#[repr(C)]
struct SecurityAttributes { length: u32, descriptor: *mut c_void, inherit: i32 }
#[repr(C)]
struct TokenUser { sid: *mut c_void, attributes: u32 }

#[link(name="kernel32")]
extern "system" {
    fn GetCurrentProcess() -> Handle;
    fn GetProcessId(process: Handle) -> u32;
    fn LocalFree(memory: *mut c_void) -> *mut c_void;
    fn CreateNamedPipeW(name: *const u16, open: u32, pipe: u32, instances: u32, out_size: u32,
                        in_size: u32, default_timeout: u32, sa: *const SecurityAttributes) -> Handle;
    fn ConnectNamedPipe(pipe: Handle, overlapped: *mut c_void) -> i32;
    fn GetNamedPipeClientProcessId(pipe: Handle, out: *mut u32) -> i32;
    fn PeekNamedPipe(pipe: Handle, buffer: *mut c_void, size: u32, read: *mut u32,
                     available: *mut u32, remaining: *mut u32) -> i32;
    fn ReadFile(file: Handle, bytes: *mut c_void, length: u32, read: *mut u32, over: *mut c_void) -> i32;
    fn WriteFile(file: Handle, bytes: *const c_void, length: u32, written: *mut u32, over: *mut c_void) -> i32;
}

#[link(name="advapi32")]
extern "system" {
    fn OpenProcessToken(process: Handle, rights: u32, token: *mut Handle) -> i32;
    fn GetTokenInformation(token: Handle, kind: i32, data: *mut c_void, size: u32, written: *mut u32) -> i32;
    fn ConvertSidToStringSidW(sid: *mut c_void, result: *mut *mut u16) -> i32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(text: *const u16, revision: u32,
                                               result: *mut *mut c_void, length: *mut u32) -> i32;
}

#[link(name="bcrypt")]
extern "system" {
    fn BCryptGenRandom(algorithm: Handle, buffer: *mut u8, length: u32, flags: u32) -> i32;
}

struct LocalMemory(*mut c_void);
impl Drop for LocalMemory {
    fn drop(&mut self) { if !self.0.is_null() { unsafe { LocalFree(self.0); } } }
}

fn unproven() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "private workspace shutdown unverified")
}
fn wait_more(until: Instant) -> io::Result<()> {
    let remaining = until.saturating_duration_since(Instant::now());
    if remaining.is_zero() { return Err(io::Error::new(io::ErrorKind::TimedOut, "private workspace shutdown deadline")); }
    thread::sleep(POLL.min(remaining));
    Ok(())
}
fn deadline(limit: Duration) -> io::Result<Instant> {
    if limit.is_zero() || limit > Duration::from_secs(4) { return Err(unproven()); }
    Instant::now().checked_add(limit).ok_or_else(unproven)
}

fn private_acl() -> io::Result<LocalMemory> {
    let mut token = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 || token.is_null() {
        return Err(io::Error::last_os_error());
    }
    let token = unsafe { OwnedHandle::from_raw_handle(token) };
    let mut size = 0;
    unsafe { GetTokenInformation(token.as_raw_handle(), TOKEN_USER_INFORMATION, null_mut(), 0, &mut size); }
    if (size as usize) < size_of::<TokenUser>() || size > 4096 { return Err(unproven()); }
    let mut aligned = vec![MaybeUninit::<usize>::uninit(); (size as usize).div_ceil(size_of::<usize>())];
    let pointer = aligned.as_mut_ptr();
    let mut received = 0;
    if unsafe { GetTokenInformation(token.as_raw_handle(), TOKEN_USER_INFORMATION, pointer.cast(), size, &mut received) } == 0
        || received != size {
        return Err(io::Error::last_os_error());
    }
    let sid = unsafe { (*pointer.cast::<TokenUser>()).sid };
    if sid.is_null() { return Err(unproven()); }
    let mut text = null_mut();
    if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 || text.is_null() {
        return Err(io::Error::last_os_error());
    }
    let saved_sid = LocalMemory(text.cast());
    let len = (0..184).find(|&offset| unsafe { *text.add(offset) } == 0).ok_or_else(unproven)?;
    let sid = String::from_utf16(unsafe { std::slice::from_raw_parts(text, len) }).map_err(|_| unproven())?;
    drop(saved_sid);
    if !sid.starts_with("S-1-") || !sid[2..].bytes().all(|c| c.is_ascii_digit() || c == b'-') {
        return Err(unproven());
    }
    // Explicit protected DACL. No Everyone/NETWORK; do not adopt the
    // service's fallback named-pipe ACL or an external descriptor.
    let acl: Vec<_> = format!("O:{sid}D:P(A;;GA;;;SY)(A;;GA;;;{sid})").encode_utf16().chain(Some(0)).collect();
    let mut result = LocalMemory(null_mut());
    if unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(acl.as_ptr(), 1, &mut result.0, null_mut()) } == 0
        || result.0.is_null() {
        return Err(io::Error::last_os_error());
    }
    Ok(result)
}

fn no_other_frame(pipe: Handle, allow_disconnected: bool) -> io::Result<()> {
    let mut available = 0;
    let ok = unsafe { PeekNamedPipe(pipe, null_mut(), 0, null_mut(), &mut available, null_mut()) };
    if ok != 0 && available == 0 { return Ok(()); }
    // A peer that has already seen our response may close without a
    // further message. Its owned process must still exit successfully.
    if ok == 0 && allow_disconnected && io::Error::last_os_error().raw_os_error() == Some(ERROR_BROKEN_PIPE) {
        return Ok(());
    }
    Err(unproven())
}

fn frame(ticket: u64, pid: u32) -> [u8; FRAME] {
    let mut bytes = [0; FRAME];
    bytes[..8].copy_from_slice(b"TESSEND2");
    bytes[8..16].copy_from_slice(&ticket.to_le_bytes());
    bytes[16..].copy_from_slice(&pid.to_le_bytes());
    bytes
}

struct PrivateDrainPipe {
    handle: OwnedHandle,
    name: String,
    ticket: u64,
}

impl PrivateDrainPipe {
    fn create_for_native_relocation(ticket: u64) -> io::Result<Self> {
        if ticket == 0 { return Err(unproven()); }
        let mut random = [0u8; 16];
        if unsafe { BCryptGenRandom(null_mut(), random.as_mut_ptr(), random.len() as u32, BCRYPT_USE_SYSTEM_PREFERRED_RNG) } != 0 {
            return Err(unproven());
        }
        let mut name = String::from(r"\\.\pipe\tesseract-workspace-drain-");
        for value in random { write!(&mut name,"{value:02x}").map_err(|_| unproven())?; }
        let native: Vec<_> = name.encode_utf16().chain(Some(0)).collect();
        let acl = private_acl()?;
        let attr = SecurityAttributes { length: size_of::<SecurityAttributes>() as u32, descriptor: acl.0, inherit: 0 };
        // Message mode plus first instance, no remote clients. Intentionally
        // use direct bounded short polling of nonblocking operations: no
        // detached or cancellable asynchronous Win32 request outlives this handle.
        let raw = unsafe { CreateNamedPipeW(native.as_ptr(), PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1, 64, 64, 0, &attr) };
        if raw as isize == -1 || raw.is_null() { return Err(io::Error::last_os_error()); }
        Ok(Self { handle: unsafe { OwnedHandle::from_raw_handle(raw) }, name, ticket })
    }

    /// This is an internal attachment to the audited packaged command only.
    fn configure_verified_leader(&self, command: &mut Command) {
        command.env("TESSERACT_PRIVATE_DRAIN_PIPE", &self.name)
            .env("TESSERACT_PRIVATE_DRAIN_TICKET", self.ticket.to_string());
    }

    fn read_exact_owned(self, job: &RetainedLauncherJob, child: &mut Child, until: Instant) -> io::Result<()> {
        let proc = child.as_raw_handle();
        let pid = unsafe { GetProcessId(proc) };
        if pid == 0 || pid != child.id() || !job.contains(proc)? { return Err(unproven()); }
        let pipe = self.handle.as_raw_handle();
        loop {
            if Instant::now() >= until || child.try_wait()?.is_some() { return Err(unproven()); }
            if unsafe { ConnectNamedPipe(pipe, null_mut()) } != 0 { wait_more(until)?; continue; }
            match io::Error::last_os_error().raw_os_error() {
                Some(ERROR_PIPE_CONNECTED) => break,
                Some(ERROR_PIPE_LISTENING) => wait_more(until)?,
                _ => return Err(unproven()), // disconnected or unknown: never accept a second peer
            }
        }
        let mut peer = 0;
        if unsafe { GetNamedPipeClientProcessId(pipe, &mut peer) } == 0 || peer != pid || child.try_wait()?.is_some() {
            return Err(unproven());
        }
        loop {
            if Instant::now() >= until || child.try_wait()?.is_some() { return Err(unproven()); }
            let mut message = [0; FRAME + 1];
            let mut size = 0;
            let ok = unsafe { ReadFile(pipe, message.as_mut_ptr().cast(), message.len() as u32, &mut size, null_mut()) };
            if ok == 0 && io::Error::last_os_error().raw_os_error() == Some(ERROR_NO_DATA) {
                wait_more(until)?;
                continue;
            }
            if ok == 0 || size != FRAME as u32 || message[..FRAME] != frame(self.ticket, pid) { return Err(unproven()); }
            no_other_frame(pipe, false)?;
            let ack = [0x79u8];
            let mut sent = 0;
            if unsafe { WriteFile(pipe, ack.as_ptr().cast(), 1, &mut sent, null_mut()) } == 0 || sent != 1 {
                return Err(unproven());
            }
            // Stay connected until the child closes/exits; avoid destroying
            // the only handle before its pending acknowledgement is read.
            loop {
                no_other_frame(pipe, true)?;
                if child.try_wait()?.is_some() { return Ok(()); }
                wait_more(until)?;
            }
        }
    }

}

/// Affine private candidate: the same route holds Job, Pipe, and the exact
/// direct Child it spawned. Ordinary launcher and stdio behavior do not use it.
pub(crate) struct PrivateManagedChild {
    job: RetainedLauncherJob,
    pipe: PrivateDrainPipe,
    child: Child,
    #[cfg(feature = "workspace-enrolled-launcher")]
    package: crate::installed_writer_command::PinnedInstalledPackage,
}

/// No public accessor or journal can turn this into an activation receipt.
/// Additional external writer and control-journal checks remain mandatory.
pub(crate) struct VerifiedPrivateDrain {
    #[allow(dead_code)]
    status: ExitStatus,
    #[allow(dead_code)]
    ticket: u64,
}
impl VerifiedPrivateDrain {
    #[cfg(feature = "workspace-enrolled-launcher")]
    pub(crate) fn same_ticket(&self, ticket: u64) -> bool { self.ticket == ticket }
}

impl PrivateManagedChild {
    /// For an audited packaged launcher command only, after a durable writer
    /// intent is registered under its protected lease. Not wired to a caller.
    #[cfg(feature = "workspace-enrolled-launcher")]
    pub(crate) fn start(job: RetainedLauncherJob, verified: crate::InstalledWriterCommand, ticket: u64) -> io::Result<Self> {
        let (mut command, package)=verified.into_retained_parts();
        package.revalidate()?;
        if !job.only_launcher_active()? { return Err(unproven()); }
        let pipe = PrivateDrainPipe::create_for_native_relocation(ticket)?;
        pipe.configure_verified_leader(&mut command);
        let child = command.stdin(Stdio::piped()).spawn()?;
        if !job.contains(child.as_raw_handle())? { return Err(unproven()); }
        Ok(Self { job, pipe, child, package })
    }

    /// Path for explicit relocation only. Inheriting parent EOF or writing
    /// ordinary QUIT never invokes this branch. No ack / force / timeout is Err.
    #[cfg(feature = "workspace-enrolled-launcher")]
    pub(crate) fn prove_explicit_graceful(self, limit: Duration) -> io::Result<VerifiedPrivateDrain> {
        let until = deadline(limit)?;
        let Self { job, pipe, mut child, package } = self;
        package.revalidate()?;
        let mut stdin = child.stdin.take().ok_or_else(unproven)?;
        stdin.write_all(b"DRAIN\n")?;
        let ticket = pipe.ticket;
        // KEEP the parent pipe open so a pending DRAIN is not confused with
        // ordinary EOF. It is not used for workspace data or any prompt.
        pipe.read_exact_owned(&job, &mut child, until)?;
        drop(stdin);
        let status = child.try_wait()?.ok_or_else(unproven)?;
        drop(child); // references otherwise can keep the Job's count elevated.
        if !status.success() { return Err(unproven()); }
        loop {
            if Instant::now() >= until { return Err(unproven()); }
            if job.only_launcher_active()? { package.revalidate()?; return Ok(VerifiedPrivateDrain{status,ticket}); }
            wait_more(until)?;
        }
    }
}
