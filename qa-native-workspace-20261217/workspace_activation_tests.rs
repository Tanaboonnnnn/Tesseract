use super::*;

const ORIGINAL: WorkspaceId = WorkspaceId { volume: [1; 16], file: [2; 16] };
const ALTERNATE: WorkspaceId = WorkspaceId { volume: [1; 16], file: [3; 16] };
const FOREIGN: WorkspaceId = WorkspaceId { volume: [1; 16], file: [4; 16] };
const SNAPSHOT: [u8; 32] = [7; 32];
const CHANGED: [u8; 32] = [8; 32];

fn stage() -> State {
    State::original(ORIGINAL).prepare(ALTERNATE, SNAPSHOT).unwrap()
}

#[test]
fn staging_does_not_activate_and_normal_restart_refuses_pending() {
    assert_eq!(State::original(ORIGINAL).open(Some(ORIGINAL)).unwrap(), Session { root: ORIGINAL, generation: 0, provider_scope: ProviderScope::Existing });
    assert_eq!(stage().open(Some(ORIGINAL)), Err(Refusal::Pending));
    assert_eq!(stage().open(Some(ALTERNATE)), Err(Refusal::Pending));
}

#[test]
fn explicit_restart_requires_same_physical_roots_and_unchanged_snapshots() {
    assert_eq!(stage().activate(ORIGINAL, FOREIGN, SNAPSHOT, SNAPSHOT), Err(Refusal::Identity));
    assert_eq!(stage().activate(FOREIGN, ALTERNATE, SNAPSHOT, SNAPSHOT), Err(Refusal::Identity));
    assert_eq!(stage().activate(ORIGINAL, ALTERNATE, CHANGED, SNAPSHOT), Err(Refusal::Content));
    assert_eq!(stage().activate(ORIGINAL, ALTERNATE, SNAPSHOT, CHANGED), Err(Refusal::Content));
    let state = stage().activate(ORIGINAL, ALTERNATE, SNAPSHOT, SNAPSHOT).unwrap();
    assert_eq!(state.open(Some(ALTERNATE)).unwrap(), Session { root: ALTERNATE, generation: 1, provider_scope: ProviderScope::ExplicitRebindOnly });
    assert_eq!(state.open(None), Err(Refusal::Identity));
    assert_eq!(state.open(Some(ORIGINAL)), Err(Refusal::Identity));
}

#[test]
fn rollback_is_explicit_with_fresh_generation_and_never_merges() {
    let state = stage().activate(ORIGINAL, ALTERNATE, SNAPSHOT, SNAPSHOT).unwrap();
    assert_eq!(state.rollback(FOREIGN), Err(Refusal::Identity));
    let rolled_back = state.rollback(ORIGINAL).unwrap();
    assert_eq!(rolled_back.open(Some(ORIGINAL)).unwrap(), Session { root: ORIGINAL, generation: 2, provider_scope: ProviderScope::ExplicitRebindOnly });
    assert_eq!(rolled_back.open(Some(ALTERNATE)), Err(Refusal::Identity));
    assert_eq!(rolled_back.prepare(ALTERNATE, SNAPSHOT), Err(Refusal::Identity));
    assert_eq!(state.open(Some(ALTERNATE)).unwrap().generation, 1);
}

#[test]
fn pending_can_be_explicitly_abandoned_without_reusing_its_destination() {
    assert_eq!(stage().abandon(FOREIGN), Err(Refusal::Identity));
    let state = stage().abandon(ORIGINAL).unwrap();
    assert_eq!(state.open(Some(ORIGINAL)).unwrap(), Session { root: ORIGINAL, generation: 0, provider_scope: ProviderScope::Existing });
    assert_eq!(state.prepare(ALTERNATE, SNAPSHOT), Err(Refusal::Identity));
    assert_eq!(state.prepare(FOREIGN, SNAPSHOT).unwrap().open(Some(ORIGINAL)), Err(Refusal::Pending));
}

#[test]
fn no_relocation_to_original_or_unqualified_second_volume() {
    let state = State::original(ORIGINAL);
    assert_eq!(state.prepare(ORIGINAL, SNAPSHOT), Err(Refusal::Identity));
    assert_eq!(state.prepare(WorkspaceId { volume: [9; 16], file: [3; 16] }, SNAPSHOT), Err(Refusal::CrossVolume));
}

#[test]
fn ordinary_open_does_not_promote_pending_or_accept_foreign_identity() {
    let state = State::original(ORIGINAL);
    assert_eq!(state.open(None), Err(Refusal::Identity));
    assert_eq!(state.open(Some(FOREIGN)), Err(Refusal::Identity));
    assert_eq!(state.rollback(ORIGINAL), Err(Refusal::Phase));
    assert_eq!(state.activate(ORIGINAL, ALTERNATE, SNAPSHOT, SNAPSHOT), Err(Refusal::Phase));
}
