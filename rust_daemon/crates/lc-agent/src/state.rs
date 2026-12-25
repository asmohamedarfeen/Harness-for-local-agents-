//! Task execution state machine matching `ARCHITECTURE.md` Section 9.

use lc_core::LcError;

/// Explicit lifecycle states for a LocalCodex agent task.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskState {
    Created,
    Planning,
    AwaitingPlanApproval,
    Executing,
    Compacting,
    AwaitingPermission,
    Paused,
    Verifying,
    Completed,
    Failed,
    Cancelled,
}

impl TaskState {
    /// Returns the canonical uppercase state name.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Created => "CREATED",
            Self::Planning => "PLANNING",
            Self::AwaitingPlanApproval => "AWAITING_PLAN_APPROVAL",
            Self::Executing => "EXECUTING",
            Self::Compacting => "COMPACTING",
            Self::AwaitingPermission => "AWAITING_PERMISSION",
            Self::Paused => "PAUSED",
            Self::Verifying => "VERIFYING",
            Self::Completed => "COMPLETED",
            Self::Failed => "FAILED",
            Self::Cancelled => "CANCELLED",
        }
    }

    /// Returns `true` if `self -> next` is a valid edge in `ARCHITECTURE.md` Section 9.
    pub fn can_transition_to(&self, next: TaskState) -> bool {
        matches!(
            (self, next),
            (Self::Created, Self::Planning)
                | (Self::Planning, Self::AwaitingPlanApproval | Self::Executing)
                | (
                    Self::AwaitingPlanApproval,
                    Self::Executing | Self::Planning | Self::Cancelled
                )
                | (
                    Self::Executing,
                    Self::Compacting | Self::AwaitingPermission | Self::Verifying | Self::Failed
                )
                | (Self::Compacting, Self::Executing)
                | (Self::AwaitingPermission, Self::Executing | Self::Paused)
                | (Self::Paused, Self::Executing)
                | (Self::Verifying, Self::Executing | Self::Completed)
                | (Self::Failed, Self::Executing)
        )
    }

    /// Returns `true` for terminal states (`Completed`, `Cancelled`).
    pub fn is_terminal(&self) -> bool {
        matches!(self, Self::Completed | Self::Cancelled)
    }
}

/// Stateful wrapper that enforces valid transitions and records state history.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskStateMachine {
    state: TaskState,
    history: Vec<TaskState>,
}

impl TaskStateMachine {
    /// Creates a new state machine initialized to [`TaskState::Created`].
    pub fn new() -> Self {
        Self {
            state: TaskState::Created,
            history: vec![TaskState::Created],
        }
    }

    /// Returns the current task state.
    pub fn state(&self) -> TaskState {
        self.state
    }

    /// Returns the ordered history of states visited, starting with [`TaskState::Created`].
    pub fn history(&self) -> &[TaskState] {
        &self.history
    }

    /// Attempts to transition to `next`, returning an error on invalid edges.
    pub fn transition(&mut self, next: TaskState) -> Result<(), LcError> {
        if !self.state.can_transition_to(next) {
            return Err(LcError::InvalidInput(format!(
                "invalid task state transition: {} -> {}",
                self.state.as_str(),
                next.as_str()
            )));
        }
        self.state = next;
        self.history.push(next);
        Ok(())
    }
}

impl Default for TaskStateMachine {
    fn default() -> Self {
        Self::new()
    }
}
