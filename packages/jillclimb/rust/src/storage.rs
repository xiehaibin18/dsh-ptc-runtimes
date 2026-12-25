//! Fallible, process-local storage. No module loader, secondary realms,
//! string compilation, clock, entropy, shared blocks or external I/O grants.

use std::io;
use std::sync::Mutex;

use jillclimb as jc;

use crate::host::Worker;

pub struct PumpLock;

impl jc::FuelLock for PumpLock {
    type Slot<S: Send> = Mutex<S>;

    fn occupied<S: Send>(state: S) -> Mutex<S> {
        Mutex::new(state)
    }

    fn with<S: Send, T>(slot: &Mutex<S>, edit: impl FnOnce(&mut S) -> T) -> T {
        edit(&mut slot.lock().unwrap())
    }
}

pub struct Slot<T>(Mutex<T>);

impl<T> jc::Lock<T> for Slot<T> {
    fn occupied(value: T) -> Self {
        Self(Mutex::new(value))
    }

    fn with(&self, edit: impl FnOnce(&mut T)) {
        edit(&mut self.0.lock().unwrap());
    }
}

fn allocate<T: Default>(len: usize) -> io::Result<Vec<T>> {
    let mut storage = Vec::new();
    storage.try_reserve_exact(len).map_err(io::Error::other)?;
    storage.resize_with(len, T::default);
    Ok(storage)
}

macro_rules! buffer {
    ($method:ident, $store:ident, $item:ty) => {
        type $store = Vec<$item>;

        async fn $method(&self, len: usize) -> io::Result<Self::$store> {
            allocate(len)
        }
    };
}

macro_rules! provider {
    ($trait:ident, $method:ident, $store:ident, $item:ty) => {
        impl jc::$trait for Worker {
            type Error = io::Error;
            buffer!($method, $store, $item);
        }
    };
}

provider!(NodeHost, parse_nodes, ParseNodes, jc::Node);
provider!(ParseFrameHost, parse_frames, ParseFrames, jc::ParseFrame);
provider!(MatchHost, regexp_match, MatchBuffer, jc::MatchFrame);
provider!(PatternHost, regexp_pattern, PatternBuffer, jc::PatternSlot);
provider!(LowerHost, lower_frames, LowerFrames, jc::LowerFrame);
provider!(ImageHost, bytecode_buffer, BytecodeBuffer, u8);
provider!(VerificationHost, verification_slots, VerificationSlots, jc::VerificationSlot);
provider!(DynamicHost, source_buffer, SourceBuffer, u8);
provider!(CollectionHost, collection_buffer, CollectionBuffer, jc::CollectionSlot);
provider!(EnvironmentHost, environment_buffer, EnvironmentBuffer, jc::EnvironmentSlot);
provider!(RegisterHost, registers, Registers, jc::Value);

impl jc::RootHost for Worker {
    type Lock<T: Send> = Slot<T>;
    type RootSlots = Vec<jc::RootSlot>;

    fn root_slots(&self, len: usize) -> Result<Self::RootSlots, jc::Fault<io::Error>> {
        allocate(len).map_err(|_| jc::Fault::Capacity)
    }
}

impl jc::Runtime for Worker {
    type GcSlots = Vec<jc::GcSlot>;

    fn gc_slots(&self, len: usize) -> Result<Self::GcSlots, jc::Fault<io::Error>> {
        allocate(len).map_err(|_| jc::Fault::Capacity)
    }
}

impl jc::HeapHost for Worker {
    buffer!(heap_slots, HeapSlots, jc::HeapSlot);
    buffer!(string_units, StringUnits, u16);
}

impl jc::BufferHost for Worker {
    buffer!(buffer_bytes, BufferBytes, u8);
    buffer!(buffer_slots, BufferSlots, jc::BufferSlot<Vec<u8>>);
}

impl jc::BigIntHost for Worker {
    buffer!(bigint_buffer, BigIntBuffer, u32);
}

impl jc::JsonHost for Worker {
    buffer!(json_buffer, JsonBuffer, jc::JsonRecord);
}

impl jc::ModuleStateHost for Worker {
    buffer!(module_state_buffer, ModuleStateBuffer, jc::ModuleStateSlot);
}

impl jc::ProgramHost for Worker {
    buffer!(program_buffer, ProgramBuffer, jc::ProgramSlot<Vec<u8>>);
}

impl jc::JobHost for Worker {
    type RequestOwner = jc::RequestOwner;
    buffer!(job_buffer, JobBuffer, jc::JobSlot);

    fn request_arenas() -> &'static jc::RequestArenas {
        static ARENAS: jc::RequestArenas = jc::RequestArenas::new();
        &ARENAS
    }
}

impl jc::EnvironmentAccess for Worker {
    type EnvironmentError = io::Error;
    type EnvironmentStorage = Self;

    fn environment_provider(&self) -> &Self { self }
}

impl jc::RegisterAccess for Worker {
    type StackError = io::Error;
    type Values = Self;

    fn register_provider(&self) -> &Self { self }
}

impl<C: Copy + Send> jc::StackHost<C> for Worker {
    type Callers = Self;

    fn frame_provider(&self) -> &Self { self }
}

impl<C: Copy + Send> jc::FrameHost<C> for Worker {
    type Error = io::Error;
    buffer!(frames, Frames, jc::Frame<C>);
}

impl<C: Copy + Send> jc::SuspensionHost<C, jc::RegisterBuffer<Self>> for Worker {
    type Error = io::Error;
    buffer!(suspensions, Suspensions, jc::SuspensionSlot<C, jc::RegisterBuffer<Self>>);
}

impl<C: Copy + Send> jc::SuspensionAccess<C> for Worker {
    type Parked = Self;

    fn suspension_provider(&self) -> &Self { self }
}

impl jc::ImportHost for Worker {
    type Imports = jc::NoImports;

    fn imports(&self) -> &Self::Imports { &jc::NoImports }
}

impl jc::SecondaryRealmHost for Worker {
    type Realms = jc::NoSecondaryRealms;

    fn secondary_realms(&self) -> &Self::Realms { &jc::NoSecondaryRealms }
}

impl jc::StringCompilationHost for Worker {
    type Compilation = jc::NoStringCompilation;

    fn string_compilation(&self) -> &Self::Compilation { &jc::NoStringCompilation }
}

impl jc::ClockHost<io::Error> for Worker {
    type Clock = jc::NoClock<io::Error>;

    fn clock(&self) -> &Self::Clock { &Self::Clock::DENIED }
}

impl jc::EntropyHost<io::Error> for Worker {
    type Entropy = jc::NoEntropy<io::Error>;

    fn entropy(&self) -> &Self::Entropy { &Self::Entropy::DENIED }
}
