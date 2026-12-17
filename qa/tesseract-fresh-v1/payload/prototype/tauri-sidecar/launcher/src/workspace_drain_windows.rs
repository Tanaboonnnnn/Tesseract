//! Unlinked native adapter. Neither this file nor workspace_drain.rs is
//! selected by the shipped launcher. Do not call from a WebView/CLI handler.
#![cfg(windows)]

use super::{
    await_launcher_only, clear_for_transition, parse_enrollment, register, retry_busy, scan, seal_and_ack, Phase,
    shutdown_can_seal, DrainFailure, Observation, ShutdownBinding, ShutdownMode, ENROLLMENT_BYTES,
    SHUTDOWN_BYTES,
};
use super::super::{FileId, GateError, GateMode, WorkspaceGate, WorkspaceLease,
    native_location::{ProtectedControl, WriterFile}};
use crate::{windows::RetainedLauncherJob, workspace_private_drain::PrivateManagedChild,
            workspace_admission::{HandoffOrder,HandoffRefusal}, InstalledWriterCommand, installed_writer_command::ShellLaunchId};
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

// Launcher integration remains default-off. All writer starts cross a
// separate enrolled start lock. Window/MCP startup can bind only the exact
// verified old workspace under the current user's fixed Candidate control.
const START_ENROLL: &[u8] = b"TESSERACT-WRITER-START-ENROLL/1\n";
const START_LOCK: &[u8; b"TESSERACT-WRITER-START-LOCK/1\n".len()] = b"TESSERACT-WRITER-START-LOCK/1\n";

struct StartGate { id: FileId, _lock_pin: File, _enrollment_pin: File }

fn gate_error(err: std::fs::TryLockError) -> GateError {
    match err { std::fs::TryLockError::WouldBlock => GateError::Busy, _ => GateError::Io }
}
fn validate_lock_bytes<const N: usize>(file: &mut File, expected: [u8; N]) -> Result<(),GateError> {
    let mut actual=[0;N];
    file.read_exact(&mut actual).map_err(|_| GateError::BadProtocol)?;
    if actual!=expected || file.read(&mut [0]).map_err(|_| GateError::Io)?!=0 { return Err(GateError::BadProtocol); }
    Ok(())
}

impl StartGate {
    fn bind(store: &JournalGate) -> Result<Self, GateError> {
        let (mut descriptor, _) = store.control.open_writer_file(WriterFile::AdmissionEnrollment)?;
        let (mut lock,id) = store.control.open_writer_file(WriterFile::AdmissionLock)?;
        let c=store.control.control_id();
        let journal=store.journal_id;
        let gate=store.gate.0.gate_id;
        if id==c || id==journal || id==gate || id.volume!=c.volume { return Err(GateError::UnsafeGate); }
        let expected = [START_ENROLL,&c.volume.to_le_bytes(),&c.index.to_le_bytes(),&gate.index.to_le_bytes(),
                        &journal.index.to_le_bytes(),&id.index.to_le_bytes()].concat();
        let mut bytes=vec![0;expected.len()];
        descriptor.read_exact(&mut bytes).map_err(|_| GateError::BadProtocol)?;
        if bytes!=expected || descriptor.read(&mut [0]).map_err(|_| GateError::Io)?!=0 {
            return Err(GateError::UnsafeGate);
        }
        lock.try_lock_shared().map_err(gate_error)?;
        validate_lock_bytes(&mut lock,*START_LOCK)?;
        // The pin is a different handle, never carrying the shared lock.
        // Closing the temporary validation handle avoids a phantom peer.
        let (pin, pin_id)=store.control.open_writer_file(WriterFile::AdmissionLock)?;
        if pin_id!=id { return Err(GateError::UnsafeGate); }
        drop(lock);
        Ok(Self { id, _lock_pin:pin, _enrollment_pin:descriptor })
    }

    fn hold(&self, store: &JournalGate, mode: GateMode) -> Result<File,GateError> {
        let (mut file,id)=store.control.open_writer_file(WriterFile::AdmissionLock)?;
        if id!=self.id { return Err(GateError::UnsafeGate); }
        match mode {
            GateMode::Shared => file.try_lock_shared(),
            GateMode::Exclusive => file.try_lock(),
        }.map_err(gate_error)?;
        validate_lock_bytes(&mut file,*START_LOCK)?;
        Ok(file)
    }
}

pub(crate) struct EnrolledLauncherWriter {
    store: JournalGate,
    starts: StartGate,
    ticket: u64,
    lease: WorkspaceLease,
}

impl EnrolledLauncherWriter {
    pub(crate) fn assert_pinned_workspace(&self) -> io::Result<()> {
        self.store.control.revalidate_enrolled_workspace()
            .map_err(|_| io::Error::new(io::ErrorKind::PermissionDenied, "Protected workspace identity changed"))
    }

    pub(crate) fn bind_original(path: &std::path::Path) -> Result<Self, SessionError> {
        #[cfg(feature="workspace-native-fresh")]
        let control = if super::super::native_location::fresh_genesis::inspect_mode().map_err(|_|GateError::UnsafeControl)?
            ==super::super::native_location::fresh_genesis::FreshMode::Protected {
            use super::super::native_location::fresh_genesis::open_active;
            let active=open_active().map_err(|_|GateError::UnsafeControl)?;
            if !active.matches_workspace(path).map_err(|_|GateError::UnsafeControl)?{
                return Err(GateError::UnsafeControl.into());
            }
            active.into_protected()
        }else{ProtectedControl::bind_existing_launcher(path)?};
        #[cfg(not(feature="workspace-native-fresh"))]
        let control = ProtectedControl::bind_existing_launcher(path)?;
        let store = JournalGate::bind_provisioned(control)?;
        let starts = StartGate::bind(&store)?;
        let admission = starts.hold(&store, GateMode::Shared)?;
        let lease = store.gate.try_acquire(GateMode::Shared)?;
        let ticket = register(&mut store.writable()?)?;
        drop(admission); // Durable BEGIN and protected shared writer lease remain held.
        Ok(Self { store, starts, ticket, lease })
    }
}

pub(crate) fn bind_writer_for_real_launch(path: &std::path::Path) -> io::Result<EnrolledLauncherWriter> {
    EnrolledLauncherWriter::bind_original(path).map_err(|_| {
        io::Error::new(io::ErrorKind::PermissionDenied, "Protected workspace enrollment unavailable; no writer was started")
    })
}

#[derive(PartialEq,Eq)]
pub(crate) struct IndependentSession {
    pub(crate) volume: u32,
    pub(crate) control: u64,
    pub(crate) journal: u64,
    pub(crate) ticket: u64,
}

/// The implementation must enforce the independent/legacy writer boundary
/// for this exact session for as long as this capability is borrowed.
/// No processes matching a name, PID scan absence, empty listener list,
/// environment marker or sampled observations cannot implement this contract.
/// There is intentionally no production implementation for old installs yet.
pub(crate) unsafe trait PositiveIndependentWriterProof {
    fn authority_still_held(&self, session: &IndependentSession) -> bool;
}
pub(crate) struct EnrolledManagedChild {
    writer: Option<EnrolledLauncherWriter>,
    child: Option<PrivateManagedChild>,
}
pub(crate) struct EnrolledMaintenance<'a> {
    _journal: File,
    _workspace: WorkspaceLease,
    _new_starts_excluded: File,
    _store: JournalGate,
    authority: &'a dyn PositiveIndependentWriterProof,
    session: IndependentSession,
}

impl EnrolledMaintenance<'_> {
    /// Check again immediately before each filesystem authority change.
    pub(crate) fn independently_held(&self) -> bool {
        self._store.control.revalidate_enrolled_workspace().is_ok() &&
            self.authority.authority_still_held(&self.session)
    }
}

impl EnrolledLauncherWriter {
    /// Start the exact audited packaged command with this writer lease and
    /// ownership ticket; these cannot later be supplied to a different child.
    /// The ordinary launcher keeps its existing supervise/exit path for now.
    pub(crate) fn spawn_for_explicit_maintenance(self, job: RetainedLauncherJob,
                                                   port: u16, launch_id: ShellLaunchId) -> io::Result<EnrolledManagedChild> {
        let data=self.store.control.enrolled_workspace_path()
            .map_err(|_| io::Error::new(io::ErrorKind::PermissionDenied, "Protected workspace identity changed"))?;
        let command=InstalledWriterCommand::gui(data,port,launch_id)?;
        let child=PrivateManagedChild::start(job,command,self.ticket)?;
        Ok(EnrolledManagedChild { writer:Some(self), child:Some(child) })
    }
}

impl EnrolledManagedChild {
    pub(crate) fn independent_scope(&self) -> Option<IndependentSession> {
        self.writer.as_ref().map(|w| IndependentSession {
            volume:w.store.control.control_id().volume, control:w.store.control.control_id().index,
            journal:w.store.journal_id.index, ticket:w.ticket,
        })
    }

    pub(crate) fn try_enter_maintenance<'a>(&mut self, proof: &'a dyn PositiveIndependentWriterProof,
                                          limit: Duration) -> io::Result<EnrolledMaintenance<'a>> {
        let session=self.independent_scope().ok_or_else(|| io::Error::from(HandoffRefusal::OwnDrainUnproven))?;
        // Do not begin stopping if native cannot positively attest all relevant
        // older/independent writers. Existing normal session is still untouched.
        if !proof.authority_still_held(&session) { return Err(HandoffRefusal::IndependentUnproven.into()); }
        let writer=self.writer.as_ref().ok_or_else(|| io::Error::from(HandoffRefusal::OwnDrainUnproven))?;
        let gate_io=|_err: GateError| io::Error::from(HandoffRefusal::StartsNotFenced);
        writer.assert_pinned_workspace()?;
        let starts=writer.starts.hold(&writer.store, GateMode::Exclusive).map_err(gate_io)?;
        let before=scan(&mut writer.store.writable().map_err(gate_io)?)?;
        let another=before.writer.get(&writer.ticket)!=Some(&Phase::Dirty) ||
            before.writer.iter().any(|(t,p)| *t!=writer.ticket && *p!=Phase::Acknowledged);
        let mut order=HandoffOrder::active();
        order.block_starts(true,proof.authority_still_held(&session),another)?;
        // Only after nondestructive refusal checks consume the owned Child.
        // No attempt to disable transports or kill an independent process.
        let child=self.child.take().ok_or_else(|| io::Error::from(HandoffRefusal::OwnDrainUnproven))?;
        let drained=child.prove_explicit_graceful(limit)?;
        order.seal_own_drain(drained.same_ticket(writer.ticket))?;
        let writer=self.writer.take().ok_or_else(|| io::Error::from(HandoffRefusal::OwnDrainUnproven))?;
        let EnrolledLauncherWriter { store, starts:_, ticket, lease }=writer;
        seal_and_ack(&mut store.writable().map_err(gate_io)?, ticket)?;
        // Workspace exclusive cannot coexist with our own shared lease.
        // Release only this affine lease; the distinct start fence remains
        // held through validation, maintenance, and final permit drop.
        drop(lease);
        let workspace=store.gate.try_acquire(GateMode::Exclusive)
            .map_err(|_| io::Error::from(HandoffRefusal::WorkspaceBusy))?;
        let mut journal=store.writable().map_err(gate_io)?;
        let clear=clear_for_transition(&mut journal)?;
        store.control.revalidate_enrolled_workspace().map_err(gate_io)?;
        order.own_maintenance(true,true,true,clear,proof.authority_still_held(&session))?;
        Ok(EnrolledMaintenance {
            _journal:journal, _workspace:workspace, _new_starts_excluded:starts, _store:store,
            authority:proof, session,
        })
    }
}
