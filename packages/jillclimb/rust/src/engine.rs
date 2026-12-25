use std::future::Future;
use std::io::{self, BufRead};
use std::ops::ControlFlow;

use jillclimb::{
    CompileError, CompileOptions, ExecutionError, Fault, Goal, ObjectHandle, ObjectPreview,
    OwnValue, OwnedObject, Policy, Program, Realm, ValueHandle, compile, parse,
};

use crate::host::{SERVICES, Worker};
use crate::repl;
use crate::scheduler::Meter;
use crate::wire::{self, Failure, Json, Run};

const SCRIPT: CompileOptions = CompileOptions { goal: Goal::Script, strict: true };
const MODULE: CompileOptions = CompileOptions { goal: Goal::Module, strict: true };
const REBIND: ValueHandle = ValueHandle::Number(0.0);
const ENCODE: ValueHandle = ValueHandle::Number(1.0);
const PUBLISH: ValueHandle = ValueHandle::Number(2.0);
const MAX_DIAGNOSTIC_UNITS: usize = 8192;

type VmError = ExecutionError<io::Error>;
type Outcome<T> = Result<T, Failure>;

pub struct Turn<'r, 'h, 't> {
    pub realm: &'r Realm<'h, Worker>,
    pub host: &'h Worker,
    pub policy: &'t Policy,
    pub meter: Meter<'t>,
}

fn fault(error: Fault<io::Error>) -> Failure {
    match error {
        Fault::Exhausted(resource) => Failure::timeout(resource.name()),
        Fault::MissingCapability(_) | Fault::Unsupported => Failure::exception(error.to_string()),
        Fault::Host(e) => Failure::protocol(e.to_string()),
        _ => Failure::new("worker-exit", error.to_string()),
    }
}

fn compile_error(error: CompileError<io::Error>) -> Failure {
    match error {
        CompileError::Syntax { .. } => Failure::exception(format!("SyntaxError: {error}")),
        CompileError::Fault(error) => fault(error),
    }
}

fn diagnostic(units: &[u16]) -> String {
    String::from_utf16_lossy(&units[..units.len().min(MAX_DIAGNOSTIC_UNITS)])
}

impl<'r, 'h, 't> Turn<'r, 'h, 't> {
    // Read data descriptors only. Rendering a throw must not run a guest
    // getter, start a tool, or mask the original exception with another one.
    fn own_string(&self, object: ObjectHandle, key: &[u8]) -> Option<String> {
        let key: Vec<u16> = key.iter().copied().map(u16::from).collect();
        let property = self.realm.inspect_object(object, &key).ok()??;
        let OwnValue::Data(ValueHandle::String(id)) = property.value() else { return None };
        self.realm.with_string(id, diagnostic).ok()
    }

    fn describe(&self, value: ValueHandle) -> String {
        match value {
            ValueHandle::String(id) => self.realm.with_string(id, diagnostic).unwrap_or_default(),
            ValueHandle::Object(object) => {
                let label = self.own_string(object, b"name").or_else(|| {
                    self.realm.error_label(value).ok().flatten().map(|name| name.to_string())
                }).unwrap_or_else(|| "uncaught JavaScript exception".into());
                match self.own_string(object, b"message") {
                    Some(message) if !message.is_empty() => format!("{label}: {message}"),
                    _ => label,
                }
            }
            ValueHandle::Boolean(b) => b.to_string(),
            ValueHandle::Number(n) => n.to_string(),
            ValueHandle::Undefined => "undefined".into(),
            ValueHandle::Null => "null".into(),
            ValueHandle::BigInt(_) => "uncaught BigInt".into(),
            ValueHandle::Symbol(_) => "uncaught Symbol".into(),
        }
    }

    fn error(&self, error: VmError) -> Failure {
        match error {
            ExecutionError::Exception(value) => Failure::exception(self.describe(value)),
            ExecutionError::Fault(error) => fault(error),
            ExecutionError::JobCallLimit => Failure::timeout("job call"),
            ExecutionError::Busy => Failure::protocol("unexpected reentrant realm call"),
        }
    }

    fn vm<T>(&self, future: impl Future<Output = Result<T, VmError>>) -> Outcome<T> {
        self.meter.drive(future)?.map_err(|e| self.error(e))
    }

    fn script(&self, source: &str) -> Outcome<Program<Vec<u8>>> {
        self.meter.drive(compile(self.host, source, SCRIPT, self.policy))?.map_err(compile_error)
    }

    fn bootstrap(&self) -> Outcome<OwnedObject<'r>> {
        let program = self.script(include_str!("bootstrap.js"))?;
        for (name, service) in SERVICES {
            self.vm(self.realm.install(None, name, service))?;
        }
        let callback = self.vm(self.realm.execute_object(&program))?
            .ok_or_else(|| Failure::protocol("missing bridge controller"))?;
        self.realm.retain_object(callback).map_err(|e| self.error(e))
    }

    fn control(&self, callback: &OwnedObject<'_>, op: ValueHandle, value: ValueHandle) -> Outcome<ValueHandle> {
        self.vm(self.realm.call_object(callback, ValueHandle::Undefined, &[op, value]))
    }

    fn evaluate(&self, callback: &OwnedObject<'_>, code: &str) -> Outcome<ValueHandle> {
        let lowered = if code.contains("await") || code.contains("import") {
            let tree = self.meter.drive(parse(self.host, code, MODULE, self.policy))?
                .map_err(compile_error)?;
            let nodes = tree.nodes().ok_or_else(|| Failure::protocol("missing parsed source"))?;
            use jillclimb::Kind;
            if nodes.iter().any(|node| matches!(node.kind, Kind::ImportCall | Kind::SourceImportCall | Kind::DeferredImportCall)) {
                return Err(Failure::exception("Dynamic import is unavailable"));
            }
            repl::lower(code, nodes)?
        } else {
            None
        };
        let program = self.script(lowered.as_deref().unwrap_or(code))?;
        if lowered.is_none() {
            return self.vm(self.realm.execute_value(&program));
        }
        let function = self.vm(self.realm.execute_object(&program))?
            .ok_or_else(|| Failure::protocol("missing async entry point"))?;
        let entry = self.realm.retain_object(function).map_err(|e| self.error(e))?;
        let publish = self.control(callback, PUBLISH, ValueHandle::Undefined)?;
        self.vm(self.realm.call_object(&entry, ValueHandle::Undefined, &[publish]))
    }

    fn drain_jobs(&self) -> Outcome<()> {
        while self.vm(self.realm.run_next_job())? {}
        Ok(())
    }

    fn deliver(&self, input: &mut impl BufRead, run: u64) -> Outcome<()> {
        let (reply, line) = wire::reply(input, run)?;
        let keys = self.host.take_request(reply.id)
            .ok_or_else(|| Failure::protocol("unknown or duplicate reply id"))?;
        let resolve = self.realm.claim_object(keys.resolve()).map_err(|e| self.error(e))?;
        let reject = self.realm.claim_object(keys.reject()).map_err(|e| self.error(e))?;
        let (callback, text) = if reply.ok {
            (&resolve, line)
        } else {
            (&reject, reply.message.ok_or_else(|| Failure::protocol("missing rejection"))?)
        };
        // Pass an inert string rather than a thenable reply object. A user
        // change to Object.prototype.then must not expose private image IDs.
        let bytes = serde_json::to_vec(&text).map_err(|_| Failure::protocol("invalid reply"))?;
        let data = self.vm(self.realm.parse_json(&bytes))?;
        self.vm(self.realm.call_object(callback, ValueHandle::Undefined, &[data]))?;
        Ok(())
    }

    fn settle(&self, input: &mut impl BufRead, run: &Run, result: ValueHandle) -> Outcome<ValueHandle> {
        // Jobs and reply decoding may compact the heap. Never carry an
        // unrooted handle across either operation.
        let retained = self.realm.retain(result).map_err(|e| self.error(e))?;
        loop {
            self.drain_jobs()?;
            let value = self.realm.value_handle(&retained).map_err(|e| self.error(e))?;
            let Some(object) = value.object() else { return Ok(value) };
            let (kind, _) = self.realm.preview_object(object, 0, |_, _| ControlFlow::Continue(()))
                .map_err(|e| self.error(e))?;
            if !matches!(kind, ObjectPreview::Promise) {
                return Ok(value);
            }
            if let Some(value) = self.realm.promise_result(object).map_err(|e| self.error(e))? {
                return Ok(value);
            }
            if !self.host.pending() && run.timeout_ms.is_none() {
                return Err(Failure::exception("promise has no remaining source of progress"));
            }
            // The parent owns interruption, including a never-resolving
            // promise: the blocking read holds no VM lease or host lock.
            self.deliver(input, run.run)?;
        }
    }

    fn completion(&self, callback: &OwnedObject<'_>, value: ValueHandle, run: &Run) -> Outcome<Option<Json>> {
        if run.discard || value == ValueHandle::Undefined {
            return Ok(None);
        }
        let encoded = self.control(callback, ENCODE, value).map_err(|e| {
            if e.kind == "exception" { Failure::invalid() } else { e }
        })?;
        let ValueHandle::String(id) = encoded else { return Err(Failure::invalid()) };
        let text = self.realm.with_string(id, String::from_utf16).map_err(|e| self.error(e))?
            .map_err(|_| Failure::invalid())?;
        let json = Json::checked(text).ok_or_else(Failure::invalid)?;
        if json.len() > run.options.max_output_bytes {
            return Err(Failure::new("output-limit", "program completion exceeds byte limit"));
        }
        Ok(Some(json))
    }

    fn execute(&self, callback: &OwnedObject<'_>, run: &Run, input: &mut impl BufRead) -> Outcome<Option<Json>> {
        let bytes = serde_json::to_vec(&run.bindings).map_err(|_| Failure::protocol("invalid bindings"))?;
        let bindings = self.vm(self.realm.parse_json(&bytes))?;
        self.control(callback, REBIND, bindings).map_err(|e| {
            if e.terminal() { e } else { Failure::protocol(format!("binding installation failed: {}", e.message)) }
        })?;
        let result = self.evaluate(callback, &run.code)?;
        let settled = self.settle(input, run, result)?;
        self.completion(callback, settled, run)
    }

    pub fn run(&self, controller: &mut Option<OwnedObject<'r>>, run: &Run, input: &mut impl BufRead) -> Outcome<Option<Json>> {
        if controller.is_none() {
            *controller = Some(self.bootstrap().map_err(|e| {
                if e.terminal() { e } else { Failure::protocol(format!("bootstrap: {}", e.message)) }
            })?);
        }
        self.host.begin(run);
        let result = self.execute(controller.as_ref().unwrap(), run, input);
        let abandoned = self.host.end();
        if result.as_ref().is_err_and(Failure::terminal) {
            return result; // The entire realm is being retired.
        }
        // A detached or losing Promise.race branch must not settle on the
        // next turn. Relinquish *both* resolving roots without replaying it.
        for keys in abandoned.into_values() {
            self.realm.claim(keys.resolve()).map_err(|e| self.error(e))?;
            self.realm.claim(keys.reject()).map_err(|e| self.error(e))?;
        }
        // Includes jobs queued by a throwing script or a proxy during
        // encoding. No output or calls can escape once the run is revoked.
        self.drain_jobs()?;
        if run.options.trim {
            self.vm(self.realm.collect_idle())?;
        }
        result
    }
}
