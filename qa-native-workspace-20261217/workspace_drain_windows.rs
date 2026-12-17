//! Unlinked native adapter. Neither this file nor workspace_drain.rs is
//! selected by the shipped launcher. Do not call from a WebView/CLI handler.
#![cfg(windows)]

use super::{
    await_launcher_only, clear_for_transition, parse_enrollment, register, retry_busy, seal_and_ack,
    shutdown_can_seal, DrainFailure, Observation, ShutdownBinding, ShutdownMode, ENROLLMENT_BYTES,
    SHUTDOWN_BYTES,
};
use super::super::{FileId, GateError, GateMode, WorkspaceGate, WorkspaceLease,
    native_location::{ProtectedControl, WriterFile}};
use std::{ffi::{OsStr, OsString}, fs::File, io::Read,
          os::windows::io::BorrowedHandle, path::Path};
use std::{ffi::c_void, io, mem::{size_of, MaybeUninit}, process::ExitStatus,
          ptr::NonNull, sync::atomic::{AtomicBool, Ordering}, thread, time::{Duration, Instant}};

const BASIC_ACCOUNTING_INFORMATION: i32 = 1;
const POLL_INTERVAL: Duration = Duration::from_millis(25);
static JOB_CAPABILITY_ISSUED: AtomicBool = AtomicBool::new(false);

#[repr(C)]
struct BasicAccounting {
    user_time: i64,
    kernel_time: i64,
    this_period_user_time: i64,
    this_period_kernel_time: i64,
    page_fault_count: u32,
    total_processes: u32,
    active_processes: u32,
    total_terminated_processes: u32,
}

const _: () = assert!(size_of::<BasicAccounting>() == 48);

#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentProcess() -> *mut c_void;
    fn IsProcessInJob(process: *mut c_void, job: *mut c_void, in_job: *mut i32) -> i32;
    fn QueryInformationJobObject(job: *mut c_void, class: i32, data: *mut c_void,
                                 length: u32, returned_length: *mut u32) -> i32;
}

pub(crate) struct LauncherJob(NonNull<c_void>);
impl LauncherJob {
    /// Safety: handle must be one launcher-created unnamed non-breakaway job
    /// with kill-on-close, already containing the current launcher before any
    /// child spawn. It must be non-inheritable and remain open until process
    /// exit as in the existing launcher. Do not close the final job handle
    /// while clearing writer state: the launcher is a job member itself.
    /// Do not pass an OS/session job, a cached/reused handle or one obtained
    /// from an outside user-controlled source.
    pub(crate) unsafe fn from_retained_launcher_job(handle: NonNull<c_void>) -> io::Result<Self> {
        if JOB_CAPABILITY_ISSUED.swap(true, Ordering::AcqRel) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "launcher job already owned"));
        }
        Ok(Self(handle))
    }

    fn observe(&self) -> io::Result<Observation> {
        let mut member = 0;
        if unsafe { IsProcessInJob(GetCurrentProcess(), self.0.as_ptr(), &mut member) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let size = size_of::<BasicAccounting>() as u32;
        let mut record = MaybeUninit::<BasicAccounting>::uninit();
        let mut length = 0;
        if unsafe { QueryInformationJobObject(self.0.as_ptr(), BASIC_ACCOUNTING_INFORMATION,
                    record.as_mut_ptr().cast(), size, &mut length) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if length != size {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid job accounting size"));
        }
        let record = unsafe { record.assume_init() };
        Ok(Observation { launcher_is_member: member != 0, active: record.active_processes })
    }

    fn contains_child(&self, child: &dyn OwnedWriterChild) -> bool {
        use std::os::windows::io::AsRawHandle;
        let mut member = 0;
        let ok = unsafe { IsProcessInJob(child.process_handle().as_raw_handle(), self.0.as_ptr(), &mut member) };
        ok != 0 && member != 0
    }
}

const BUSY_LIMIT: Duration = Duration::from_millis(500);
pub(crate) struct JournalGate {
    control: ProtectedControl,
    gate: WorkspaceGate,
    journal_id: FileId,
    _enrollment_pin: File,
    _journal_pin: File,
}

impl JournalGate {
    /// Derive both gate and journal from the same retained, typed physical
    /// location; there is no caller-provided file ID. Fixed descriptor must
    /// already be provisioned by the authenticated installation transaction.
    pub(super) fn bind_provisioned(control: ProtectedControl) -> Result<Self, GateError> {
        let gate = control.writer_gate()?;
        let (mut descriptor, _) = control.open_writer_file(WriterFile::Enrollment)?;
        let mut bytes = [0; ENROLLMENT_BYTES];
        descriptor.read_exact(&mut bytes).map_err(|_| GateError::BadProtocol)?;
        if descriptor.read(&mut [0]).map_err(|_| GateError::Io)? != 0 { return Err(GateError::BadProtocol); }
        let expected = parse_enrollment(&bytes).map_err(|_| GateError::BadProtocol)?;
        let control_id = control.control_id();
        let (journal, journal_id) = control.open_writer_file(WriterFile::JournalPin)?;
        if gate.0.gate_id.volume != control_id.volume || journal_id.volume != control_id.volume ||
            !expected.matches(control_id.volume, control_id.index, gate.0.gate_id.index, journal_id.index) {
            return Err(GateError::UnsafeGate);
        }
        Ok(Self { control, gate, journal_id, _enrollment_pin: descriptor, _journal_pin: journal })
    }

    fn writable(&self) -> Result<File, GateError> {
        let started = Instant::now();
        let (f, id) = retry_busy(BUSY_LIMIT, POLL_INTERVAL,
            || self.control.open_writer_file(WriterFile::JournalWrite),
            |e| *e == GateError::Busy, || started.elapsed(), thread::sleep)?;
        if id != self.journal_id { return Err(GateError::UnsafeGate); }
        Ok(f)
    }

    /// Must still satisfy independently established legacy and in-app writer
    /// fences. This permit only attests this journal and holds its own gate.
    pub(crate) fn check_journal_for_maintenance(&self) -> Result<MaintenanceFence<'_>, GateError> {
        let lease = self.gate.try_acquire(GateMode::Exclusive)?;
        let mut journal = self.writable()?;
        if !clear_for_transition(&mut journal).map_err(|_| GateError::Io)? {
            return Err(GateError::Busy);
        }
        Ok(MaintenanceFence { _journal: journal, _lease: lease, _gate: self })
    }
}

pub(crate) struct MaintenanceFence<'a> {
    _journal: File,
    _lease: WorkspaceLease,
    _gate: &'a JournalGate,
}

#[derive(Debug)]
pub(crate) enum SessionError { Gate(GateError), Io(io::Error), Drain(DrainFailure) }
impl From<GateError> for SessionError { fn from(value: GateError) -> Self { Self::Gate(value) } }
impl From<io::Error> for SessionError { fn from(value: io::Error) -> Self { Self::Io(value) } }

/// Single-launch owner; caller cannot hand in a Child, lease, ticket or proof.
/// The borrowed store, private lease, Job and spawned child survive together.
/// Job remains independently retained by the launcher until process exit as
/// in the existing job design. Unknown completion leaves the journal dirty.
pub(crate) struct WriterSupervisor<'a> {
    child: Option<Box<dyn OwnedWriterChild>>,
    job: LauncherJob,
    ticket: u64,
    store: &'a JournalGate,
    _lease: WorkspaceLease,
    status: Option<ExitStatus>,
    binding: ShutdownBinding,
    shutdown: Box<dyn ChildShutdownChannel>,
}

/// Native launcher adapter contract, not an implementation. There must be a
/// dedicated one-shot pipe write endpoint inherited solely by the packaged
/// leader (not MCP stdout and not a network/renderer source). A frame can
/// only become readable after that leader closes durable resources. Exactly
/// one frame plus EOF is required; duplicates/trailing bytes/timeout refuse.
///
/// Safety: the concrete implementation creates and owns both pipe ends,
/// opens the exact packaged image via the audited system launch path, inherits
/// only explicit handles via STARTUPINFOEX, and closes its writer copy before
/// returning. The returned child must be the sole child created in this call.
/// Cannot attach or replay, must not leak handles or read unbounded data.
pub(crate) unsafe trait ChildShutdownChannel {
    fn spawn_verified(&mut self, spec: &VerifiedLaunchSpec<'_>, ticket: u64)
        -> io::Result<Box<dyn OwnedWriterChild>>;
    fn read_exact_finished(&mut self, limit: Duration) -> io::Result<[u8; SHUTDOWN_BYTES]>;
}

pub(crate) trait OwnedWriterChild {
    fn process_handle(&self) -> BorrowedHandle<'_>;
    fn child_pid(&self) -> u32;
    fn try_wait(&mut self) -> io::Result<Option<ExitStatus>>;
}

/// Audited launcher configuration, not a shell or frontend caller. Stdio
/// handles are distinguished from the separately inherited acknowledgement.
pub(crate) struct VerifiedLaunchSpec<'a> {
    pub(crate) image: &'a Path,
    pub(crate) cwd: &'a Path,
    pub(crate) args: &'a [OsString],
    pub(crate) env: &'a [(&'a OsStr, &'a OsStr)],
    pub(crate) standard: [Option<BorrowedHandle<'a>>; 3],
}

impl<'a> WriterSupervisor<'a> {
    /// Integration must issue the private owned Job once and close other spawn
    /// paths. The caller must supply a verified package launch spec.
    /// One unsafe native adapter is needed, with no arbitrary shell inputs.
    pub(crate) fn launch(store: &'a JournalGate, job: LauncherJob,
                         spec: &VerifiedLaunchSpec<'_>,
                         mut shutdown: Box<dyn ChildShutdownChannel>) -> Result<Self, SessionError> {
        let lease = store.gate.try_acquire(GateMode::Shared)?;
        let before = job.observe()?;
        if !before.launcher_is_member || before.active != 1 {
            return Err(SessionError::Drain(DrainFailure::Unproven));
        }
        let ticket = register(&mut store.writable()?)?;
        let child = shutdown.spawn_verified(spec, ticket)?;
        let pid = child.child_pid();
        if !job.contains_child(child.as_ref()) {
            // Do not claim the child tree safe. Launcher teardown owns this
            // process; the shared journal refuses maintenance regardless.
            return Err(SessionError::Drain(DrainFailure::Unproven));
        }
        Ok(Self { child: Some(child), job, ticket, store, _lease: lease, status: None,
                  binding: ShutdownBinding { ticket, pid }, shutdown })
    }

    /// Same child is awaited by this owner. No reaped-leader or drain value
    /// can leave one session and be imported by another.
    pub(crate) fn observe_leader(&mut self) -> Result<Option<ExitStatus>, SessionError> {
        if let Some(child) = &mut self.child {
            if let Some(status) = child.try_wait()? {
                self.status = Some(status);
                drop(self.child.take());
            }
        }
        Ok(self.status)
    }

    /// Forced/unknown shutdown does not enter the clean path, even if an
    /// OS exit code happens to be zero. Drop without explicit completion
    /// keeps BEGIN unresolved. Launcher-controlled cleanup is a separate path.
    pub(crate) fn finish(mut self, mode: ShutdownMode, limit: Duration) -> Result<ExitStatus, SessionError> {
        if mode != ShutdownMode::Graceful { return Err(SessionError::Drain(DrainFailure::Unproven)); }
        let status = self.observe_leader()?.ok_or(SessionError::Drain(DrainFailure::Unproven))?;
        if !status.success() { return Err(SessionError::Drain(DrainFailure::Unproven)); }
        let started = Instant::now();
        let frame = self.shutdown.read_exact_finished(limit)?;
        if !shutdown_can_seal(mode, status.success(), self.binding.matches(&frame)) {
            return Err(SessionError::Drain(DrainFailure::Unproven));
        }
        await_launcher_only(limit, POLL_INTERVAL, || self.job.observe(), || started.elapsed(), thread::sleep)
            .map_err(SessionError::Drain)?;
        // Only the open retries. Same live lease and journal identity until
        // publication. Never retry a write with an unknown durability result.
        let mut journal = self.store.writable()?;
        seal_and_ack(&mut journal, self.ticket)?;
        Ok(status)
    }
}
