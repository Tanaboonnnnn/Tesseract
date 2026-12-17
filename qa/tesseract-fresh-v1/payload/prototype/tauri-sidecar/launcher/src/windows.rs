// A non-inheritable handle is held ONLY by this launcher. Put ourselves in the fresh
// non-breakaway job before Node is created: no spawn/assign race, even on launcher crash.
use std::{
    ffi::c_void,
    io,
    mem::{size_of, zeroed},
    ptr::{null, NonNull},
};
type Handle = *mut c_void;
#[repr(C)]
struct Basic {
    process_time: i64,
    job_time: i64,
    flags: u32,
    min_ws: usize,
    max_ws: usize,
    active: u32,
    affinity: usize,
    priority: u32,
    sched: u32,
}
#[repr(C)]
struct Extended {
    basic: Basic,
    io: [u64; 6],
    proc_mem: usize,
    job_mem: usize,
    peak_proc_mem: usize,
    peak_job_mem: usize,
}
#[link(name = "kernel32")]
extern "system" {
    fn CreateJobObjectW(attributes: *const c_void, name: *const u16) -> Handle;
    fn SetInformationJobObject(job: Handle, kind: i32, data: *const c_void, size: u32) -> i32;
    fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
    fn GetCurrentProcess() -> Handle;
    fn CloseHandle(handle: Handle) -> i32;
}
// Owns this launcher's Job identity; the kernel retains the underlying
// final handle until launcher exit. Closing it earlier would also kill the
// launcher itself because it is intentionally assigned before spawning.
pub(crate) struct RetainedLauncherJob(NonNull<c_void>);

pub(crate) fn own_job() -> io::Result<RetainedLauncherJob> {
    unsafe {
        let job_identity = NonNull::new(CreateJobObjectW(null(), null())).ok_or_else(io::Error::last_os_error)?;
        let job = job_identity.as_ptr();
        let mut lim: Extended = zeroed();
        lim.basic.flags = 0x2000;
        if SetInformationJobObject(
            job,
            9,
            (&lim as *const Extended).cast(),
            size_of::<Extended>() as u32,
        ) == 0
            || AssignProcessToJobObject(job, GetCurrentProcess()) == 0
        {
            let e = io::Error::last_os_error();
            CloseHandle(job);
            return Err(e);
        }
        // The kernel closes this final job handle upon launcher exit, terminating all owned descendants.
        Ok(RetainedLauncherJob(job_identity))
    }
}


#[cfg(feature = "workspace-relocation-integration")]
#[repr(C)]
struct BasicAccounting {
    times: [i64; 4],
    page_faults: u32,
    total_processes: u32,
    active_processes: u32,
    terminated_processes: u32,
}
#[cfg(feature = "workspace-relocation-integration")]
const _: () = assert!(size_of::<BasicAccounting>() == 48);

#[cfg(feature = "workspace-relocation-integration")]
#[link(name = "kernel32")]
extern "system" {
    fn IsProcessInJob(process: Handle, job: Handle, member: *mut i32) -> i32;
    fn QueryInformationJobObject(job: Handle, class: i32, data: *mut c_void, size: u32, used: *mut u32) -> i32;
}

#[cfg(feature = "workspace-relocation-integration")]
impl RetainedLauncherJob {
    pub(crate) fn contains(&self, process: Handle) -> io::Result<bool> {
        let mut found = 0;
        if unsafe { IsProcessInJob(process, self.0.as_ptr(), &mut found) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(found != 0)
    }

    pub(crate) fn only_launcher_active(&self) -> io::Result<bool> {
        if !self.contains(unsafe { GetCurrentProcess() })? {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "owned launcher Job membership lost"));
        }
        let mut record = std::mem::MaybeUninit::<BasicAccounting>::uninit();
        let expected= size_of::<BasicAccounting>() as u32;
        let mut used = 0;
        let ok = unsafe { QueryInformationJobObject(self.0.as_ptr(), 1, record.as_mut_ptr().cast(), expected, &mut used) };
        if ok == 0 { return Err(io::Error::last_os_error()); }
        if used != expected {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "unverified Job accounting"));
        }
        let active = unsafe { record.assume_init() }.active_processes;
        if active == 0 { return Err(io::Error::new(io::ErrorKind::InvalidData, "unverified Job member count")); }
        Ok(active == 1)
    }
}
