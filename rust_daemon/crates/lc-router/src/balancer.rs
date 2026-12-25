//! Sticky-session replica load balancer and priority queue (`lc-router::balancer`).
//!
//! Uses only Rust `std` and local workspace crates (`lc-core`, `lc-sovereignty`).

use crate::profile::ModelRole;
use lc_core::LcError;
use lc_sovereignty::{validate_local_url, DEFAULT_ALLOWED_HOSTS};
use std::collections::VecDeque;

/// Scheduling priority class for queued inference requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestPriority {
    /// Latency-sensitive user-facing requests drained ahead of batch traffic.
    Interactive,
    /// Background indexing, compaction, or bulk processing requests.
    Batch,
}

/// Registered local inference replica endpoint tracked by [`ReplicaPool`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplicaEndpoint {
    pub id: String,
    pub base_url: String,
    pub role: ModelRole,
    pub healthy: bool,
    pub consecutive_failures: u32,
    pub total_requests: u64,
}

/// Computes a deterministic 64-bit FNV-1a hash for sticky-session APC prefix-cache routing.
pub fn fnv1a_hash(key: &str) -> u64 {
    const FNV_OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
    const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;

    let mut hash = FNV_OFFSET_BASIS;
    for byte in key.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    hash
}

/// Pool of local inference replicas with health tracking and sticky-session routing.
#[derive(Debug, Clone)]
pub struct ReplicaPool {
    replicas: Vec<ReplicaEndpoint>,
    failure_threshold: u32,
}

impl ReplicaPool {
    /// Creates an empty [`ReplicaPool`] that marks a replica unhealthy after
    /// `failure_threshold` consecutive failures.
    pub fn new(failure_threshold: u32) -> Self {
        Self {
            replicas: Vec::new(),
            failure_threshold,
        }
    }

    /// Validates and registers a local replica endpoint for `role`.
    ///
    /// Rejects any non-local or disallowed URL via [`validate_local_url`].
    pub fn register(
        &mut self,
        id: impl Into<String>,
        base_url: impl Into<String>,
        role: ModelRole,
    ) -> Result<(), LcError> {
        let base_url = base_url.into();
        validate_local_url(&base_url, DEFAULT_ALLOWED_HOSTS)?;

        self.replicas.push(ReplicaEndpoint {
            id: id.into(),
            base_url,
            role,
            healthy: true,
            consecutive_failures: 0,
            total_requests: 0,
        });
        Ok(())
    }

    /// Selects a healthy replica for `role` using deterministic sticky hashing of `session_key`
    /// to maximize vLLM APC prefix-cache hits, automatically failing over when a preferred
    /// replica is unhealthy.
    pub fn select_sticky(
        &mut self,
        role: ModelRole,
        session_key: &str,
    ) -> Result<&ReplicaEndpoint, LcError> {
        let healthy_indices: Vec<usize> = self
            .replicas
            .iter()
            .enumerate()
            .filter_map(|(idx, replica)| (replica.role == role && replica.healthy).then_some(idx))
            .collect();

        if healthy_indices.is_empty() {
            return Err(LcError::Config(format!(
                "no healthy replicas available for role {role:?}"
            )));
        }

        let slot = (fnv1a_hash(session_key) as usize) % healthy_indices.len();
        let chosen_idx = healthy_indices[slot];
        self.replicas[chosen_idx].total_requests =
            self.replicas[chosen_idx].total_requests.saturating_add(1);
        Ok(&self.replicas[chosen_idx])
    }

    /// Records a successful request against replica `id`, resetting its failure streak and
    /// restoring it to healthy status.
    pub fn record_success(&mut self, id: &str) {
        for replica in &mut self.replicas {
            if replica.id == id {
                replica.consecutive_failures = 0;
                replica.healthy = true;
            }
        }
    }

    /// Records a failed request against replica `id`, marking it unhealthy once its
    /// consecutive failure count reaches `failure_threshold`.
    pub fn record_failure(&mut self, id: &str) {
        for replica in &mut self.replicas {
            if replica.id == id {
                replica.consecutive_failures = replica.consecutive_failures.saturating_add(1);
                if replica.consecutive_failures >= self.failure_threshold {
                    replica.healthy = false;
                }
            }
        }
    }

    /// Returns the number of currently healthy replicas registered for `role`.
    pub fn healthy_count(&self, role: ModelRole) -> usize {
        self.replicas
            .iter()
            .filter(|replica| replica.role == role && replica.healthy)
            .count()
    }
}

/// Request entry stored in [`PriorityQueue`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueuedRequest {
    pub request_id: String,
    pub session_key: String,
    pub role: ModelRole,
    pub priority: RequestPriority,
}

/// Two-tier FIFO queue that always drains [`RequestPriority::Interactive`] ahead of
/// [`RequestPriority::Batch`].
#[derive(Debug, Default, Clone)]
pub struct PriorityQueue {
    interactive: VecDeque<QueuedRequest>,
    batch: VecDeque<QueuedRequest>,
}

impl PriorityQueue {
    /// Creates an empty [`PriorityQueue`].
    pub fn new() -> Self {
        Self::default()
    }

    /// Enqueues `req` at the back of the FIFO lane matching its priority.
    pub fn push(&mut self, req: QueuedRequest) {
        match req.priority {
            RequestPriority::Interactive => self.interactive.push_back(req),
            RequestPriority::Batch => self.batch.push_back(req),
        }
    }

    /// Dequeues the next request, always draining `Interactive` FIFO before `Batch` FIFO.
    pub fn pop_next(&mut self) -> Option<QueuedRequest> {
        self.interactive
            .pop_front()
            .or_else(|| self.batch.pop_front())
    }

    /// Returns the total number of queued requests across both priority lanes.
    pub fn len(&self) -> usize {
        self.interactive.len() + self.batch.len()
    }

    /// Returns `true` if no requests are queued in either priority lane.
    pub fn is_empty(&self) -> bool {
        self.interactive.is_empty() && self.batch.is_empty()
    }
}
