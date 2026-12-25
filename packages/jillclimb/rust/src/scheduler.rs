//! jillclimb's fuel allowance belongs to the realm, not to the current run.
//! Keep the cumulative grants across turns, including all unspent credit.

use std::cell::Cell;
use std::future::Future;
use std::num::NonZeroUsize;
use std::pin::pin;
use std::task::{Context, Poll, Waker};
use std::time::Instant;

use jillclimb::{Limit, Policy, Resource};

use crate::host::Worker;
use crate::wire::{Failure, Run, Stats};

const DEFAULT_SLICE: usize = 100_000;
const DEFAULT_MAX: usize = 10_000_000;

pub fn policy(run: &Run) -> Policy {
    let mut policy = Policy::bounded();
    // Issue even the initial credit through the pump so that the first
    // execution and subsequent runs have exactly the same accounting.
    policy.set(Resource::Fuel, Limit::Finite(0));
    if let Some(bytes) = run.options.memory_bytes {
        policy.set(Resource::MemoryBytes, Limit::Finite(bytes));
    }
    policy
}

pub struct Meter<'a> {
    host: &'a Worker,
    started: Instant,
    timeout_ms: Option<f64>,
    start: usize,
    initial: usize,
    refill: usize,
    ceiling: usize,
    granted: &'a Cell<usize>,
    refills: Cell<usize>,
}

impl<'a> Meter<'a> {
    pub fn new(host: &'a Worker, run: &Run, start: usize, granted: &'a Cell<usize>) -> Self {
        let options = &run.options;
        let ceiling = start.saturating_add(options.max_fuel.unwrap_or(DEFAULT_MAX));
        let initial = start.saturating_add(options.fuel.unwrap_or(DEFAULT_SLICE)).min(ceiling);
        Self {
            host,
            started: Instant::now(),
            timeout_ms: run.timeout_ms,
            start,
            initial,
            refill: options.refill.unwrap_or(DEFAULT_SLICE),
            ceiling,
            granted,
            refills: Cell::new(0),
        }
    }

    pub fn stats(&self, total: Option<usize>) -> Stats {
        Stats {
            fuel: total.and_then(|used| used.checked_sub(self.start)),
            refills: self.refills.get(),
        }
    }

    pub fn drive<T>(&self, future: impl Future<Output = T>) -> Result<T, Failure> {
        // There is no credit-revocation API. A smaller cap must never let
        // residual credit bypass a new turn's ceiling, even for one poll.
        if self.granted.get() > self.ceiling {
            return Err(Failure::timeout("fuel (unused credit exceeds new limit)"));
        }
        let mut task = pin!(future);
        let mut cx = Context::from_waker(Waker::noop());
        loop {
            if self.timeout_ms.is_some_and(|ms| self.started.elapsed().as_secs_f64() * 1000.0 >= ms) {
                return Err(Failure::timeout("wall-clock"));
            }
            if let Poll::Ready(result) = task.as_mut().poll(&mut cx) {
                return Ok(result);
            }
            // All storage is local. Host I/O waits on JS promises outside
            // this poll loop. Only the credit pump may park the Rust future.
            let ticket = self.host.pump.request().ok_or_else(|| {
                Failure::protocol("unexpected suspended jillclimb operation")
            })?;
            let request = ticket.request();
            if request.resource() != Resource::Fuel {
                return Err(Failure::timeout(request.resource().name()));
            }
            let granted = self.granted.get();
            let remaining = self.ceiling - granted;
            let initial = self.initial.saturating_sub(granted);
            let slice = if initial > 0 { initial } else { self.refill };
            let amount = slice.min(remaining).min(request.maximum().get());
            let amount = NonZeroUsize::new(amount).ok_or_else(|| Failure::timeout("fuel"))?;
            ticket.grant(amount).map_err(|_| Failure::protocol("invalid fuel grant"))?;
            self.granted.set(granted + amount.get());
            if initial == 0 {
                self.refills.set(self.refills.get() + 1);
            }
            // Poll this exact pinned future again, never the source program.
        }
    }
}
