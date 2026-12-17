//! Common native handoff kernel. The start-admission barrier is distinct
//! from the shared/exclusive workspace writer lease. No active standby Job
//! is allowed to be counted as a clean result. External proof is affine and
//! explicitly required; never derive it from a count of visible processes.
use std::io;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum HandoffRefusal {
    StartsNotFenced,
    IndependentUnproven,
    AnotherWriter,
    OwnDrainUnproven,
    WorkspaceBusy,
    JournalUnproven,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase { Active, StartsFenced, OwnDrained, MaintenanceOwned }
pub(super) struct HandoffOrder(Phase);
impl HandoffOrder {
    pub(super) fn active() -> Self { Self(Phase::Active) }
    pub(super) fn block_starts(&mut self, barrier_held: bool, independently_held: bool,
                               another_writer: bool) -> Result<(), HandoffRefusal> {
        if self.0 != Phase::Active || !barrier_held { return Err(HandoffRefusal::StartsNotFenced); }
        if !independently_held { return Err(HandoffRefusal::IndependentUnproven); }
        if another_writer { return Err(HandoffRefusal::AnotherWriter); }
        self.0 = Phase::StartsFenced;
        Ok(())
    }
    pub(super) fn seal_own_drain(&mut self, exact_ack: bool) -> Result<(), HandoffRefusal> {
        if self.0 != Phase::StartsFenced || !exact_ack { return Err(HandoffRefusal::OwnDrainUnproven); }
        self.0 = Phase::OwnDrained;
        Ok(())
    }
    pub(super) fn own_maintenance(&mut self, still_fenced: bool, dropped_shared: bool, holds_exclusive: bool,
                                   reverified_journal: bool, same_independent_authority: bool) -> Result<(),HandoffRefusal> {
        if self.0 != Phase::OwnDrained { return Err(HandoffRefusal::OwnDrainUnproven); }
        if !still_fenced { return Err(HandoffRefusal::StartsNotFenced); }
        if !dropped_shared || !holds_exclusive { return Err(HandoffRefusal::WorkspaceBusy); }
        if !same_independent_authority { return Err(HandoffRefusal::IndependentUnproven); }
        if !reverified_journal { return Err(HandoffRefusal::JournalUnproven); }
        self.0 = Phase::MaintenanceOwned;
        Ok(())
    }
}
impl From<HandoffRefusal> for io::Error {
    fn from(_: HandoffRefusal) -> Self {
        io::Error::new(io::ErrorKind::PermissionDenied, "trusted workspace handoff not proven")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn takes_exclusive_only_after_own_shared_released_under_same_admission() {
        let mut handoff=HandoffOrder::active();
        assert_eq!(handoff.own_maintenance(true,true,true,true,true), Err(HandoffRefusal::OwnDrainUnproven));
        handoff.block_starts(true,true,false).unwrap();
        handoff.seal_own_drain(true).unwrap();
        assert_eq!(handoff.own_maintenance(true,false,true,true,true),Err(HandoffRefusal::WorkspaceBusy));
        assert_eq!(handoff.own_maintenance(true,true,false,true,true),Err(HandoffRefusal::WorkspaceBusy));
        assert_eq!(handoff.own_maintenance(false,true,true,true,true),Err(HandoffRefusal::StartsNotFenced));
        handoff.own_maintenance(true,true,true,true,true).unwrap();
    }
    #[test]
    fn unknown_owner_another_writer_and_missing_ack_refuse() {
        let mut handoff=HandoffOrder::active();
        assert_eq!(handoff.block_starts(true,false,false),Err(HandoffRefusal::IndependentUnproven));
        assert_eq!(handoff.block_starts(true,true,true),Err(HandoffRefusal::AnotherWriter));
        handoff.block_starts(true,true,false).unwrap();
        assert_eq!(handoff.seal_own_drain(false),Err(HandoffRefusal::OwnDrainUnproven));
        handoff.seal_own_drain(true).unwrap();
        assert_eq!(handoff.own_maintenance(true,true,true,true,false),Err(HandoffRefusal::IndependentUnproven));
        assert_eq!(handoff.own_maintenance(true,true,true,false,true),Err(HandoffRefusal::JournalUnproven));
    }
}
