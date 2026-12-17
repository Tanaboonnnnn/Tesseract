use super::*;
use std::{cell::Cell, io::Cursor};

struct FakeDisk { bytes: Cursor<Vec<u8>>, syncs: usize, bad_sync: usize, write_limit: usize }
impl FakeDisk {
    fn initial() -> Self { Self { bytes: Cursor::new(HEADER.to_vec()), syncs: 0, bad_sync: usize::MAX, write_limit: usize::MAX } }
}
impl Read for FakeDisk { fn read(&mut self, b: &mut [u8]) -> io::Result<usize> { self.bytes.read(b) } }
impl Write for FakeDisk {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        let n = self.write_limit.min(b.len()); self.write_limit -= n; self.bytes.write(&b[..n])
    }
    fn flush(&mut self) -> io::Result<()> { unreachable!("the protocol requires persistent sync, not buffered flush") }
}
impl Seek for FakeDisk { fn seek(&mut self, p: io::SeekFrom) -> io::Result<u64> { self.bytes.seek(p) } }
impl Durable for FakeDisk {
    fn sync_persistent(&mut self) -> io::Result<()> {
        self.syncs += 1;
        if self.syncs == self.bad_sync { Err(io::Error::other("fixture sync error")) } else { Ok(()) }
    }
}

#[test]
fn dirty_flush_error_and_partial_dirty_cannot_admit_writer() {
    let mut full = FakeDisk::initial();
    full.bad_sync = 1;
    assert!(register(&mut full).is_err());
    assert!(!clear_for_transition(&mut full).unwrap());
    let mut partial = FakeDisk::initial();
    partial.write_limit = 5;
    assert!(register(&mut partial).is_err());
    assert!(clear_for_transition(&mut partial).is_err());
}

#[test]
fn seal_write_or_flush_error_never_emits_ack_even_when_seal_is_visible() {
    let mut disk = FakeDisk::initial();
    let id = register(&mut disk).unwrap();
    disk.bad_sync = 2;
    assert!(seal_and_ack(&mut disk, id).is_err());
    assert_eq!(disk.bytes.get_ref().len(), HEADER.len() + 2 * WIDTH);
    assert!(!clear_for_transition(&mut disk).unwrap());

    let mut disk = FakeDisk::initial();
    let id = register(&mut disk).unwrap();
    disk.write_limit = 3;
    assert!(seal_and_ack(&mut disk, id).is_err());
    assert!(clear_for_transition(&mut disk).is_err());
}

#[test]
fn torn_ack_refuses_but_full_ack_can_be_resynced_after_its_flush_error() {
    let mut torn = FakeDisk::initial();
    let id = register(&mut torn).unwrap();
    torn.write_limit = WIDTH + 2;
    assert!(seal_and_ack(&mut torn, id).is_err());
    assert!(clear_for_transition(&mut torn).is_err());

    let mut complete = FakeDisk::initial();
    let id = register(&mut complete).unwrap();
    complete.bad_sync = 3;
    assert!(seal_and_ack(&mut complete, id).is_err());
    complete.bad_sync = 4;
    assert!(clear_for_transition(&mut complete).is_err());
    assert!(clear_for_transition(&mut complete).unwrap());
}

#[test]
fn every_admitted_writer_is_retained_and_must_commit() {
    let mut disk = FakeDisk::initial();
    let a = register(&mut disk).unwrap();
    let b = register(&mut disk).unwrap();
    assert_ne!(a, b);
    seal_and_ack(&mut disk, b).unwrap();
    assert!(!clear_for_transition(&mut disk).unwrap());
    seal_and_ack(&mut disk, a).unwrap();
    assert!(clear_for_transition(&mut disk).unwrap());
    assert!(seal_and_ack(&mut disk, a).is_err());
}

#[test]
fn empty_malformed_or_noncanonical_store_refuses() {
    for bytes in [vec![], vec![0; HEADER.len()], HEADER[..HEADER.len() - 1].to_vec()] {
        let mut disk = FakeDisk::initial();
        disk.bytes = Cursor::new(bytes);
        assert!(register(&mut disk).is_err());
        assert!(clear_for_transition(&mut disk).is_err());
    }
    let mut disk = FakeDisk::initial();
    append(&mut disk, b'A', 1).unwrap(); // not admitted or sealed
    assert!(clear_for_transition(&mut disk).is_err());
}

#[test]
fn owned_job_failure_nonmember_zero_and_timeout_do_not_yield_drain() {
    for (v, n) in [(false, 1), (true, 0), (true, 2)] {
        let clock = Cell::new(Duration::ZERO);
        assert!(await_launcher_only(Duration::from_millis(50), Duration::from_millis(20),
            || Ok(Observation { launcher_is_member: v, active: n }),
            || clock.get(), |wait| clock.set(clock.get() + wait)).is_err());
    }
    assert!(await_launcher_only(Duration::from_millis(25), Duration::from_millis(10),
        || Ok(Observation { launcher_is_member: true, active: 1 }), || Duration::ZERO,
        |_| unreachable!()).is_ok());
}

#[test]
fn busy_retries_same_acquisition_and_stops_at_bound() {
    let time = Cell::new(Duration::ZERO);
    let attempts = Cell::new(0);
    let result = retry_busy(Duration::from_millis(25), Duration::from_millis(10), || {
        attempts.set(attempts.get() + 1);
        if attempts.get() == 3 { Ok("held") } else { Err(18_u8) }
    }, |e| *e == 18, || time.get(), |d| time.set(time.get() + d));
    assert_eq!(result, Ok("held"));
    assert_eq!(time.get(), Duration::from_millis(20));
    let result = retry_busy(Duration::from_millis(25), Duration::from_millis(10),
        || Err::<(), _>(18_u8), |e| *e == 18, || time.get(), |d| time.set(time.get() + d));
    assert_eq!(result, Err(18));
    assert_eq!(time.get(), Duration::from_millis(25));
}

#[test]
fn non_busy_error_is_not_retried() {
    assert_eq!(retry_busy(Duration::from_secs(1), Duration::from_millis(10),
        || Err::<(), _>(8_u8), |e| *e == 18, || Duration::ZERO, |_| unreachable!()), Err(8));
}

#[test]
fn exact_graceful_ack_is_bound_to_the_same_session() {
    let launch = ShutdownBinding { ticket: 8, pid: 43 };
    let other = ShutdownBinding { ticket: 9, pid: 43 };
    let other_pid = ShutdownBinding { ticket: 8, pid: 44 };
    let frame = launch.fixture_frame();
    assert!(launch.matches(&frame));
    assert!(!other.matches(&frame));
    assert!(!other_pid.matches(&frame));
    assert!(!launch.matches(&frame[..8]));
    let mut wrong_magic = frame;
    wrong_magic[0] ^= 1;
    assert!(!launch.matches(&wrong_magic));
    assert!(!shutdown_can_seal(ShutdownMode::Forced, true, true));
    assert!(!shutdown_can_seal(ShutdownMode::Unknown, true, true));
    assert!(!shutdown_can_seal(ShutdownMode::Graceful, true, false));
    assert!(!shutdown_can_seal(ShutdownMode::Graceful, false, true));
    assert!(shutdown_can_seal(ShutdownMode::Graceful, true, true));
}

#[test]
fn enrollment_requires_exact_schema_and_every_stable_identity() {
    let body = [ENROLLMENT_HEADER, &7_u32.to_le_bytes(), &11_u64.to_le_bytes(),
                &22_u64.to_le_bytes(), &33_u64.to_le_bytes()].concat();
    let enrolled = parse_enrollment(&body).unwrap();
    assert_eq!(enrolled, Enrollment { volume: 7, control: 11, gate: 22, journal: 33 });
    assert!(enrolled.matches(7, 11, 22, 33));
    assert!(!enrolled.matches(7, 11, 22, 34));
    assert!(!enrolled.matches(7, 11, 23, 33));
    assert!(!enrolled.matches(7, 12, 22, 33));
    assert!(!enrolled.matches(8, 11, 22, 33));
    assert!(parse_enrollment(&[]).is_err());
    assert!(parse_enrollment(&body[..body.len()-1]).is_err());
    assert!(parse_enrollment(&[body, vec![0]].concat()).is_err());
}
