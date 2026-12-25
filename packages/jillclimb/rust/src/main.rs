#![forbid(unsafe_code)]

mod engine;
mod host;
mod repl;
mod scheduler;
mod storage;
mod wire;

use std::cell::Cell;
use std::io;
use std::thread;

use jillclimb::{Realm, Resource};

use engine::Turn;
use host::Worker;
use scheduler::Meter;
use wire::Failure;

fn session() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let Some(mut request) = wire::next_run(&mut input)? else { return Ok(()) };
    let policy = scheduler::policy(&request);
    let host = Worker::default();
    let realm = Realm::new(&host, &policy);
    let mut controller = None;
    let granted = Cell::new(0);
    // Initialization and the first user program have separate wire ids but
    // share one allowance. Keep the original baseline and refill count.
    let mut initialization = None;
    loop {
        let (start, refills) = match initialization.take() {
            Some(previous) => previous,
            None => (realm.used(Resource::Fuel).map_err(io::Error::other)?, 0),
        };
        let turn = Turn {
            realm: &realm,
            host: &host,
            policy: &policy,
            meter: Meter::new(&host, &request, start, &granted),
        };
        let result = if scheduler::policy(&request) != policy {
            Err(Failure::protocol("memoryBytes cannot change on a live realm"))
        } else {
            turn.run(&mut controller, &request, &mut input)
        };
        let total = realm.used(Resource::Fuel).ok();
        let retire = total.is_none() || result.as_ref().is_err_and(Failure::terminal);
        let mut stats = turn.meter.stats(total);
        stats.refills += refills;
        if request.initializing && result.is_ok() {
            initialization = Some((start, stats.refills));
        }
        wire::done(request.run, result, stats)?;
        if retire {
            return Ok(());
        }
        let Some(next) = wire::next_run(&mut input)? else { return Ok(()) };
        request = next;
    }
}

fn main() -> io::Result<()> {
    // The interpreter's statically nested poll/drop frames can be large in
    // unoptimized builds. Keep that stack separate from the platform default.
    thread::Builder::new()
        .name("jillclimb".into())
        .stack_size(64 * 1024 * 1024)
        .spawn(session)?
        .join()
        .map_err(|_| io::Error::other("jillclimb worker panicked"))?
}
