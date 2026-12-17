//! Local sealed writer journal. Unlinked from the shipped launcher.
use std::{
    collections::BTreeMap,
    fs::File,
    io::{self, Read, Seek, Write},
    time::Duration,
};

pub(super) const HEADER: &[u8] = b"TESSERACT-WRITER-JOURNAL/2\n";
const WIDTH: usize = 9;
const MAX_RECORDS: usize = 131_072;
const CAP: usize = HEADER.len() + MAX_RECORDS * WIDTH;

trait Durable: Read + Write + Seek { fn sync_persistent(&mut self) -> io::Result<()>; }
impl Durable for File {
    fn sync_persistent(&mut self) -> io::Result<()> { self.sync_all() }
}

fn invalid() -> io::Error { io::Error::new(io::ErrorKind::InvalidData, "unproven protected writer journal") }
#[derive(PartialEq, Eq)]
enum Phase { Dirty, Sealed, Acknowledged }
struct Scan { last: u64, count: usize, writer: BTreeMap<u64, Phase> }

fn scan(io: &mut impl Durable) -> io::Result<Scan> {
    io.rewind()?;
    let mut bytes = Vec::new();
    io.take((CAP + 1) as u64).read_to_end(&mut bytes)?;
    let body = bytes.strip_prefix(HEADER).ok_or_else(invalid)?;
    if bytes.len() > CAP || body.len() % WIDTH != 0 { return Err(invalid()); }
    let mut state = Scan { last: 0, count: body.len() / WIDTH, writer: BTreeMap::new() };
    let mut pending_ack = None;
    for entry in body.chunks_exact(WIDTH) {
        let id = u64::from_le_bytes(entry[1..].try_into().map_err(|_| invalid())?);
        // Under the unique journal writer handle, nothing may interleave seal and ACK.
        if pending_ack.is_some_and(|pending| entry[0] != b'A' || id != pending) { return Err(invalid()); }
        match (entry[0], state.writer.get(&id)) {
            (b'B', None) if id == state.last + 1 => {
                state.last = id;
                state.writer.insert(id, Phase::Dirty);
            }
            (b'S', Some(Phase::Dirty)) => {
                state.writer.insert(id, Phase::Sealed);
                pending_ack = Some(id);
            }
            (b'A', Some(Phase::Sealed)) if pending_ack == Some(id) => {
                state.writer.insert(id, Phase::Acknowledged);
                pending_ack = None;
            }
            _ => return Err(invalid()),
        }
    }
    Ok(state)
}

fn append(io: &mut impl Durable, phase: u8, id: u64) -> io::Result<()> {
    io.seek(io::SeekFrom::End(0))?;
    let mut record = [phase; WIDTH];
    record[1..].copy_from_slice(&id.to_le_bytes());
    io.write_all(&record)
}

fn register(io: &mut impl Durable) -> io::Result<u64> {
    let state = scan(io)?;
    // Reserve capacity for sealing every admitted writer, rather than
    // admitting one that cannot be completed under this finite bound.
    let pending = state.writer.values().filter(|v| **v == Phase::Dirty).count();
    if state.writer.values().any(|v| *v == Phase::Sealed)
        || state.count + 2 * pending + 3 > MAX_RECORDS { return Err(invalid()); }
    let id = state.last + 1;
    append(io, b'B', id)?;
    io.sync_persistent()?; // Nothing has been spawned yet.
    Ok(id)
}

// Private to this module tree. Only the supervisor owning the exact registered
// writer exposes a completion path. The bare ticket is not transferable.
fn seal_and_ack(io: &mut impl Durable, id: u64) -> io::Result<()> {
    let state = scan(io)?;
    if state.writer.get(&id) != Some(&Phase::Dirty)
        || state.writer.values().any(|v| *v == Phase::Sealed)
        || state.count + 2 > MAX_RECORDS { return Err(invalid()); }
    append(io, b'S', id)?;
    // Complete bytes after an unsuccessful flush are insufficient. Only after
    // successful durable sealing may this same serial transaction append ACK.
    io.sync_persistent()?;
    append(io, b'A', id)?;
    io.sync_persistent()
}

fn clear_for_transition(io: &mut impl Durable) -> io::Result<bool> {
    let state = scan(io)?;
    if state.writer.values().any(|v| *v != Phase::Acknowledged) { return Ok(false); }
    // Re-establish durability before acting, including a complete ACK made visible
    // before its original flush failed. Such an ACK attests already-sealed evidence.
    io.sync_persistent()?;
    Ok(true)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DrainFailure { Timeout, Unproven }
struct Observation { launcher_is_member: bool, active: u32 }

fn await_launcher_only(
    deadline: Duration,
    interval: Duration,
    mut observe: impl FnMut() -> io::Result<Observation>,
    mut elapsed: impl FnMut() -> Duration,
    mut pause: impl FnMut(Duration),
) -> Result<(), DrainFailure> {
    if interval.is_zero() { return Err(DrainFailure::Unproven); }
    let mut previous = elapsed();
    loop {
        if previous >= deadline { return Err(DrainFailure::Timeout); }
        let state = observe().map_err(|_| DrainFailure::Unproven)?;
        let after = elapsed();
        if after < previous { return Err(DrainFailure::Unproven); }
        if after >= deadline { return Err(DrainFailure::Timeout); }
        if !state.launcher_is_member || state.active == 0 { return Err(DrainFailure::Unproven); }
        if state.active == 1 { return Ok(()); }
        pause(interval.min(deadline - after));
        let next = elapsed();
        if next <= after { return Err(DrainFailure::Unproven); }
        previous = next;
    }
}

#[cfg(windows)]
#[path = "workspace_drain_windows.rs"]
pub(super) mod windows_native;

#[cfg(test)]
#[path = "workspace_drain_tests.rs"]
mod tests;

// No retry of register(), seal_and_ack() or any partially successful writes.
// Only opening the serial journal handle is eligible for contention recovery.
fn retry_busy<T, E>(limit: Duration, step: Duration, mut attempt: impl FnMut() -> Result<T,E>,
                   is_busy: impl Fn(&E) -> bool, mut elapsed: impl FnMut() -> Duration,
                   mut wait: impl FnMut(Duration)) -> Result<T,E> {
    let mut before = elapsed();
    loop {
        let err = match attempt() { Ok(value) => return Ok(value), Err(err) => err };
        let after = elapsed();
        if !is_busy(&err) || step.is_zero() || after >= limit || after < before { return Err(err); }
        wait(step.min(limit - after));
        before = elapsed();
        if before >= limit || before <= after { return Err(err); }
    }
}

const ENROLLMENT_HEADER: &[u8] = b"TESSERACT-WRITER-ENROLLMENT/2\n";
const ENROLLMENT_BYTES: usize = ENROLLMENT_HEADER.len() + 28;
#[derive(Debug, PartialEq, Eq)]
struct Enrollment { volume: u32, control: u64, gate: u64, journal: u64 }
impl Enrollment {
    fn matches(&self, volume: u32, control: u64, gate: u64, journal: u64) -> bool {
        self.volume == volume && self.control == control && self.gate == gate && self.journal == journal
    }
}
fn parse_enrollment(bytes: &[u8]) -> io::Result<Enrollment> {
    let b = bytes.strip_prefix(ENROLLMENT_HEADER).ok_or_else(invalid)?;
    if bytes.len() != ENROLLMENT_BYTES { return Err(invalid()); }
    let value = Enrollment {
        volume: u32::from_le_bytes(b[..4].try_into().map_err(|_| invalid())?),
        control: u64::from_le_bytes(b[4..12].try_into().map_err(|_| invalid())?),
        gate: u64::from_le_bytes(b[12..20].try_into().map_err(|_| invalid())?),
        journal: u64::from_le_bytes(b[20..28].try_into().map_err(|_| invalid())?),
    };
    if value.control == 0 || value.gate == 0 || value.journal == 0
        || value.control == value.gate || value.control == value.journal || value.gate == value.journal {
        return Err(invalid());
    }
    Ok(value)
}

const SHUTDOWN_MAGIC: &[u8; 8] = b"TESSEND2";
const SHUTDOWN_BYTES: usize = 20;
struct ShutdownBinding { ticket: u64, pid: u32 }
impl ShutdownBinding {
    fn matches(&self, bytes: &[u8]) -> bool {
        bytes.len() == SHUTDOWN_BYTES && &bytes[..8] == SHUTDOWN_MAGIC
            && bytes[8..16] == self.ticket.to_le_bytes() && bytes[16..20] == self.pid.to_le_bytes()
    }

    #[cfg(test)]
    fn fixture_frame(&self) -> [u8; SHUTDOWN_BYTES] {
        let mut out = [0; SHUTDOWN_BYTES];
        out[..8].copy_from_slice(SHUTDOWN_MAGIC);
        out[8..16].copy_from_slice(&self.ticket.to_le_bytes());
        out[16..20].copy_from_slice(&self.pid.to_le_bytes());
        out
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ShutdownMode { Graceful, Forced, Unknown }
fn shutdown_can_seal(mode: ShutdownMode, success: bool, exact_ack: bool) -> bool {
    mode == ShutdownMode::Graceful && success && exact_ack
}
