use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::io;
use std::num::NonZeroUsize;
use std::sync::Mutex;

use jillclimb::{
    ExtensionHost, ExtensionId, ExtensionOwners, FuelPump, Host, HostBinding, HostDispatch,
    HostInput, HostResult, Immediate, PromiseKeys, PumpError, Request, Value,
};

use crate::storage::PumpLock;
use crate::wire::{self, Json, Run};

const CALL: ExtensionId = ExtensionId::new(1);
const OUTPUT: ExtensionId = ExtensionId::new(2);

pub const SERVICES: [(&str, HostBinding); 2] = [
    ("__ptcCall", HostBinding::Function { arity: 3, service: CALL }),
    ("__ptcOutput", HostBinding::Function { arity: 2, service: OUTPUT }),
];

#[derive(Default)]
pub struct Worker {
    pub pump: FuelPump<PumpLock>,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    run: u64,
    allowed: HashMap<String, HashSet<String>>,
    next_id: u64,
    pending: HashMap<u64, PromiseKeys>,
    text_left: usize,
    overflow: bool,
}

impl Worker {
    pub fn begin(&self, run: &Run) {
        let mut state = self.state.lock().unwrap();
        state.run = run.run;
        state.text_left = run.options.max_output_bytes;
        state.overflow = false;
        state.allowed = run.bindings.iter().map(|ns| {
            (ns.global.clone(), ns.functions.iter().cloned().collect())
        }).collect();
    }

    pub fn pending(&self) -> bool {
        !self.state.lock().unwrap().pending.is_empty()
    }

    pub fn take_request(&self, id: u64) -> Option<PromiseKeys> {
        self.state.lock().unwrap().pending.remove(&id)
    }

    pub fn end(&self) -> HashMap<u64, PromiseKeys> {
        let mut state = self.state.lock().unwrap();
        state.allowed.clear();
        state.overflow = true;
        std::mem::take(&mut state.pending)
    }
}

impl State {
    fn emit(&mut self, image: bool, mut data: String) -> io::Result<()> {
        if self.overflow {
            return Ok(());
        }
        if !image {
            if data.len() > self.text_left {
                // Include one whole character over budget. The parent owns
                // outputTruncated and the exact final UTF-8 cut, including images.
                let mut end = self.text_left + 1;
                while !data.is_char_boundary(end) {
                    end += 1;
                }
                data.truncate(end);
                self.overflow = true;
            } else {
                self.text_left -= data.len();
            }
        }
        wire::output(self.run, image, &data)
    }
}

impl Host for Worker {
    type Error = io::Error;

    fn cancelled(&self) -> bool {
        // The parent interrupts both CPU-bound work and blocked pipe reads
        // by terminating the worker. The scheduler enforces local quotas.
        false
    }

    fn refill(&self, request: Request) -> impl Future<Output = Result<NonZeroUsize, PumpError>> + Send {
        self.pump.refill(request)
    }
}

impl ExtensionHost for Worker {
    const OWNERS: Option<&'static ExtensionOwners> = {
        static OWNERS: ExtensionOwners = ExtensionOwners::new();
        Some(&OWNERS)
    };

    async fn extension(request: HostDispatch<'_, Self>) -> io::Result<Option<HostResult<'_, Self>>> {
        let (host, service, call) = request.into_parts();
        let string = |index| {
            call.string(HostInput::Argument(index))
                .map(String::from_utf16_lossy)
                .map_err(io::Error::other)
        };
        if service == OUTPUT {
            let image = matches!(call.arguments().first(), Some(Value::Boolean(true)));
            let data = string(1)?;
            host.state.lock().unwrap().emit(image, data)?;
            return Ok(Some(HostResult::Return(Immediate::Undefined)));
        }
        if service != CALL {
            return Ok(None);
        }
        let global = string(0)?;
        let name = string(1)?;
        let Some(args) = Json::checked(string(2)?) else {
            return Ok(Some(HostResult::Throw(Immediate::Null)));
        };
        if !host.state.lock().unwrap().allowed.get(&global).is_some_and(|ns| ns.contains(&name)) {
            return Ok(Some(HostResult::Throw(Immediate::Undefined)));
        }
        // Do not block inside the exclusive VM lease. Persist the intrinsic
        // pair before publishing a call; Promise.all can now issue its siblings.
        let Ok(promise) = call.pending_promise().await else {
            return Ok(None);
        };
        let (result, keys) = promise.persist().map_err(io::Error::other)?;
        let mut state = host.state.lock().unwrap();
        state.next_id = state.next_id.checked_add(1).ok_or_else(|| io::Error::other("call id overflow"))?;
        let id = state.next_id;
        state.pending.insert(id, keys);
        wire::call(state.run, id, &global, &name, &args)?;
        Ok(Some(HostResult::Forward(result)))
    }
}
