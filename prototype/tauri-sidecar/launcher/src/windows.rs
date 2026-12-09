// A non-inheritable handle is held ONLY by this launcher. Put ourselves in the fresh
// non-breakaway job before Node is created: no spawn/assign race, even on launcher crash.
use std::{
    ffi::c_void,
    io,
    mem::{size_of, zeroed},
    ptr::{null, null_mut},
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
pub fn own_job() -> io::Result<()> {
    unsafe {
        let job = CreateJobObjectW(null(), null());
        if job == null_mut() {
            return Err(io::Error::last_os_error());
        }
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
        Ok(())
    }
}
