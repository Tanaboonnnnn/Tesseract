// Unlinked decision slice for Windows Candidate workspace transition.
// Consumes only freshly verified facts. Does not authorize native IO: the caller must
// hold the common exclusive lease while comparing a protected record and committing
// its exact successor, and keep each physical root pinned through the operation.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WorkspaceId {
    pub volume: [u8; 16],
    pub file: [u8; 16],
}

type Digest = [u8; 32];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProviderScope {
    Existing,
    ExplicitRebindOnly,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Session {
    pub root: WorkspaceId,
    pub generation: u64,
    pub provider_scope: ProviderScope,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refusal {
    Pending,
    Phase,
    Identity,
    Content,
    CrossVolume,
    GenerationExhausted,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Phase {
    Original { retired: Option<WorkspaceId> },
    Pending { alternate: WorkspaceId, digest: Digest },
    Alternate { alternate: WorkspaceId },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct State {
    original: WorkspaceId,
    generation: u64,
    phase: Phase,
}

impl State {
    // The native adapter may use this solely for a certified absent record in the
    // *installed* private control root. Invalid/unreadable records are not absent.
    pub fn original(original: WorkspaceId) -> Self {
        Self { original, generation: 0, phase: Phase::Original { retired: None } }
    }

    pub fn prepare(self, alternate: WorkspaceId, digest: Digest) -> Result<Self, Refusal> {
        let Phase::Original { retired } = self.phase else { return Err(Refusal::Phase); };
        if alternate == self.original || retired == Some(alternate) {
            return Err(Refusal::Identity);
        }
        // Cross-volume copying is not enabled until separately qualified.
        if alternate.volume != self.original.volume {
            return Err(Refusal::CrossVolume);
        }
        self.next_generation()?;
        Ok(Self { phase: Phase::Pending { alternate, digest }, ..self })
    }

    pub fn open(self, observed: Option<WorkspaceId>) -> Result<Session, Refusal> {
        let root = match self.phase {
            Phase::Original { .. } => self.original,
            Phase::Pending { .. } => return Err(Refusal::Pending),
            Phase::Alternate { alternate } => alternate,
        };
        if observed != Some(root) {
            return Err(Refusal::Identity);
        }
        // A nonzero generation cannot attach any prior provider configuration.
        // A future adapter may allow an explicit rebind to THIS fresh generation.
        let provider_scope = if self.generation == 0 {
            ProviderScope::Existing
        } else {
            ProviderScope::ExplicitRebindOnly
        };
        Ok(Session { root, generation: self.generation, provider_scope })
    }

    // Called only from an explicit native restart acknowledgement; never from
    // ordinary launch recovery. Both portable hashes are re-exported cold.
    pub fn activate(
        self,
        observed_original: WorkspaceId,
        observed_alternate: WorkspaceId,
        original_digest: Digest,
        alternate_digest: Digest,
    ) -> Result<Self, Refusal> {
        let Phase::Pending { alternate, digest } = self.phase else { return Err(Refusal::Phase); };
        if (observed_original, observed_alternate) != (self.original, alternate) {
            return Err(Refusal::Identity);
        }
        if original_digest != digest || alternate_digest != digest {
            return Err(Refusal::Content);
        }
        Ok(Self { generation: self.next_generation()?, phase: Phase::Alternate { alternate }, ..self })
    }

    // No copy or merge. Do not require the alternate to be readable: this is
    // also the explicit restore path for a missing alternate, after confirming
    // the original identity and cold quiescence through the trusted adapter.
    pub fn rollback(self, observed_original: WorkspaceId) -> Result<Self, Refusal> {
        let Phase::Alternate { alternate } = self.phase else { return Err(Refusal::Phase); };
        self.restore(observed_original, alternate, self.next_generation()?)
    }

    pub fn abandon(self, observed_original: WorkspaceId) -> Result<Self, Refusal> {
        let Phase::Pending { alternate, .. } = self.phase else { return Err(Refusal::Phase); };
        self.restore(observed_original, alternate, self.generation)
    }

    fn next_generation(self) -> Result<u64, Refusal> {
        self.generation.checked_add(1).ok_or(Refusal::GenerationExhausted)
    }

    fn restore(self, observed_original: WorkspaceId, retired: WorkspaceId, generation: u64) -> Result<Self, Refusal> {
        if observed_original != self.original {
            return Err(Refusal::Identity);
        }
        Ok(Self { generation, phase: Phase::Original { retired: Some(retired) }, ..self })
    }
}

#[cfg(test)]
#[path = "workspace_activation_tests.rs"]
mod tests;
