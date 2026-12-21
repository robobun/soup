//! `nonblocking: true` in a signature of `bun:ffi`: a function of `dlopen()`, `linkSymbols()` or `CFunction()` whose native
//! call runs on a thread of the FFI pool. The function returns a promise for the result.
//!
//! `Bun__CreateJSCFFINonblockingFunction` (JSCFFIBridge.cpp) makes the function, and [`call`] is its host function.
//! JavaScriptCore converts the arguments and the result as it does for a blocking call, and the native function is entered
//! through the same code. Only the thread differs: the JS thread converts the arguments, a thread of the pool runs the native
//! function, and the JS thread converts the result.

use std::sync::OnceLock;

use bun_jsc::bindgen::{JsLocal, JsScope};
use bun_jsc::{
    self as jsc, Completion, JSGlobalObject, JSPromiseStrong, JSValue, Job, JobContext, JsResult,
    JsThread, PinnedArrayBuffer, Strong,
};
use bun_threading::thread_pool::{Config, POOL_THREAD_STACK_SIZE};
use bun_threading::{Guarded, ThreadPool};

use crate::generated_bindgen::ffi::js_FFI;

/// How many native calls run at once in the process, those of its Workers included. The calls after that wait for a thread.
/// Deno, whose option this is, has this limit for each of its workers, off Windows.
const MAX_THREADS: u32 = 32;

/// What the main thread has on macOS and on Windows. A function that returns as a blocking call is to return as a
/// nonblocking one, and the stack of a pool thread is sized for the jobs of Bun, which need less.
const STACK_SIZE: u32 = 18 * 1024 * 1024;

/// The threads that run the native calls. A call stays in native code for as long as it likes, so these are not the threads
/// of the work pool, which file, crypto and compression jobs wait for. A thread is started when a call finds none idle.
fn pool() -> &'static ThreadPool {
    static POOL: OnceLock<ThreadPool> = OnceLock::new();
    POOL.get_or_init(|| {
        let config = Config {
            max_threads: MAX_THREADS,
            stack_size: POOL_THREAD_STACK_SIZE.max(STACK_SIZE),
        };
        (ThreadPool::init(config).named("Bun FFI")).without_spare_threads()
    })
}

/// False if the system refuses the first thread. A call that were queued then would never run.
fn has_thread() -> bool {
    /// `has_workers()` also counts a thread that is being started, which the system may refuse.
    static STARTING: Guarded<()> = Guarded::new(());
    let pool = pool();
    let _starting = STARTING.lock();
    pool.warm(1);
    pool.has_workers()
}

bun_opaque::opaque_handle! {
    /// `Bun::FFINonblockingCall` of JSCFFIBridge.cpp.
    struct CallRecord;
}

unsafe extern "C" {
    /// The `FFI` object of the library that made the function, or `undefined`.
    safe fn Bun__FFINonblockingFunction__library(callee: JSValue) -> JSValue;
    /// Always throws.
    safe fn Bun__FFINonblockingFunction__throwClosed(global: &JSGlobalObject, callee: JSValue);
    fn Bun__FFINonblockingCall__create(callee: JSValue) -> core::ptr::NonNull<CallRecord>;
    safe fn Bun__FFINonblockingCall__argumentCount(call: &CallRecord) -> u32;
    /// True for what a pointer, a callback or a JS value is passed as, if the native function reaches something of the
    /// VM through it: that has to be kept until the native function has returned.
    safe fn Bun__FFINonblockingCall__keepsArgument(
        call: &CallRecord,
        index: u32,
        value: JSValue,
    ) -> bool;
    /// After `setArgument`: the buffer whose address `ptr()` returned for the argument, or the empty value.
    safe fn Bun__FFINonblockingCall__bufferBehindArgument(
        global: &JSGlobalObject,
        call: &CallRecord,
        index: u32,
    ) -> JSValue;
    safe fn Bun__FFINonblockingCall__setArgument(
        global: &JSGlobalObject,
        call: &CallRecord,
        index: u32,
        value: JSValue,
    ) -> bool;
    safe fn Bun__FFINonblockingCall__prepare(global: &JSGlobalObject, call: &CallRecord) -> bool;
    safe fn Bun__FFINonblockingCall__run(call: &CallRecord);
    safe fn Bun__FFINonblockingCall__result(global: &JSGlobalObject, call: &CallRecord) -> JSValue;
    fn Bun__FFINonblockingCall__destroy(call: *mut CallRecord);
    /// True for an open `JSCallback`, which then keeps its entry until `Bun__FFINonblockingCall__releaseCallback`.
    safe fn Bun__FFINonblockingCall__holdCallback(value: JSValue) -> bool;
    /// For a callback that `holdCallback` said true for, once.
    safe fn Bun__FFINonblockingCall__releaseCallback(callback: JSValue);
}

bun_opaque::owned_handle! {
    /// The arguments of one call as the native function takes them, and then its result.
    OwnedCall(CallRecord) => Bun__FFINonblockingCall__destroy;
}
// SAFETY: the record holds no JS value and nothing of a VM: numbers, bytes it owns, and pointers for the native function.
// What those pointers lead to is kept by `Settle`, which stays on the JS thread, and the job holds a ticket of the VM.
unsafe impl Send for OwnedCall {}

/// A `JSCallback` that a call in flight was given. The native function can call it until it returns. A `close()` in that
/// time ends the calls of the callback, and this keeps the entry of the callback, which the next callback would get.
struct HeldCallback(Strong);

impl HeldCallback {
    /// `None` for a value that is no open `JSCallback`.
    fn hold(global: &JSGlobalObject, value: JSValue) -> Option<Self> {
        Bun__FFINonblockingCall__holdCallback(value).then(|| Self(Strong::create(value, global)))
    }
}

impl Drop for HeldCallback {
    fn drop(&mut self) {
        Bun__FFINonblockingCall__releaseCallback(self.0.get());
    }
}

/// What the native code can reach through its arguments. It is held until the native function has returned.
#[derive(Default)]
struct Kept {
    /// Pinned, so that `transfer()` of the buffer copies and frees nothing, and rooted.
    buffers: Vec<PinnedArrayBuffer>,
    callbacks: Vec<HeldCallback>,
    /// An object with a `ptr`, a `JSCallback` that is closed, a JS value, and a buffer whose address came from `ptr()`.
    objects: Vec<Strong>,
}

impl Kept {
    /// Before the pointer of `value` is read: to pin a small view moves its bytes. True for a buffer, which is pinned.
    fn keep(&mut self, global: &JSGlobalObject, value: JSValue) -> JsResult<bool> {
        let Some(buffer) = PinnedArrayBuffer::root(global, value) else {
            match HeldCallback::hold(global, value) {
                Some(callback) => self.callbacks.push(callback),
                None => self.objects.push(Strong::create(value, global)),
            }
            return Ok(false);
        };
        if buffer.can_be_freed_while_pinned() {
            return Err(global.throw_invalid_arguments(format_args!(
                "bun:ffi: a nonblocking function takes no resizable ArrayBuffer and no memory of a WebAssembly.Memory, which resize() and grow() free while the call runs"
            )));
        }
        self.buffers.push(buffer);
        Ok(true)
    }
}

/// A call in flight of a library. `close()` does not unload the library before this is dropped.
struct InFlight(Strong);

impl InFlight {
    /// `None` for a function of `CFunction()`, which has no library.
    fn start(global: &JSGlobalObject, library: JSValue) -> Option<Self> {
        js_FFI::from_js(&library)?.call_started();
        Some(Self(Strong::create(library, global)))
    }

    fn is_closed(&self) -> bool {
        let library = self.0.get();
        js_FFI::from_js(&library).is_some_and(|library| library.closed.get())
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        let library = self.0.get();
        if let Some(library) = js_FFI::from_js(&library) {
            library.call_ended();
        }
    }
}

/// The part of a call that stays on the JS thread.
pub(crate) struct Settle {
    promise: JSPromiseStrong,
    kept: Kept,
    in_flight: Option<InFlight>,
}

struct NonblockingCall;

impl JobContext for NonblockingCall {
    type OffThread = OwnedCall;
    type Js = Settle;

    fn pool() -> &'static ThreadPool {
        pool()
    }

    fn run(call: &mut OwnedCall, done: Completion<Self>) -> Option<Completion<Self>> {
        Bun__FFINonblockingCall__run(call);
        Some(done)
    }

    fn then(call: OwnedCall, settle: Settle, cx: &JsThread<'_>) -> JsResult<()> {
        let global = cx.global();
        let Settle {
            mut promise,
            kept,
            in_flight,
        } = settle;
        // The native function has returned: the program has its buffers and its library back before it hears of the result.
        drop(kept);
        drop(in_flight);
        let result =
            jsc::call_zero_is_throw(global, || Bun__FFINonblockingCall__result(global, &call));
        drop(call);
        promise.settle(global, result)
    }
}

/// The host function of every nonblocking function. What it throws rejects the promise that script gets.
pub(crate) fn call<'a>(
    cx: &mut JsScope<'a>,
    callee: JsLocal<'a>,
    args: &'a [JsLocal<'a>],
) -> JsResult<JSValue> {
    let global = cx.global();
    let callee = callee.to_js();

    // From here on `close()` leaves the library loaded: to convert an argument can run script.
    let in_flight = InFlight::start(global, Bun__FFINonblockingFunction__library(callee));
    let throw_if_closed = || match &in_flight {
        Some(in_flight) if in_flight.is_closed() => jsc::call_check_slow(global, || {
            Bun__FFINonblockingFunction__throwClosed(global, callee)
        }),
        _ => Ok(()),
    };
    throw_if_closed()?;

    // SAFETY: `callee` is a function of `Bun__CreateJSCFFINonblockingFunction`, which alone has this host function. The
    // record is new and has no other owner.
    let record = OwnedCall(unsafe { Bun__FFINonblockingCall__create(callee) });

    let mut kept = Kept::default();
    // An argument that was not passed converts as `undefined` does, and the ones after the last are ignored, as in a blocking call.
    for index in 0..Bun__FFINonblockingCall__argumentCount(&record) {
        let value = args
            .get(index as usize)
            .map_or(JSValue::UNDEFINED, |argument| argument.to_js());
        let is_pinned = Bun__FFINonblockingCall__keepsArgument(&record, index, value)
            && kept.keep(global, value)?;
        jsc::call_false_is_throw(global, || {
            Bun__FFINonblockingCall__setArgument(global, &record, index, value)
        })?;
        // A number from `ptr()`, also the `ptr` of an object: the function that called `ptr()` keeps the buffer, but only
        // for as long as that function runs. To pin the buffer now would move the bytes of a small view away from the number.
        if !is_pinned {
            let buffer = Bun__FFINonblockingCall__bufferBehindArgument(global, &record, index);
            if !buffer.is_empty() {
                kept.objects.push(Strong::create(buffer, global));
            }
        }
    }
    jsc::call_false_is_throw(global, || Bun__FFINonblockingCall__prepare(global, &record))?;
    throw_if_closed()?;

    if !has_thread() {
        return Err(global.throw(format_args!(
            "bun:ffi: failed to start a thread for the nonblocking call"
        )));
    }

    let promise = JSPromiseStrong::init(global);
    let promise_value = promise.value();
    Job::<NonblockingCall>::schedule(
        &global.js_thread_of_caller(),
        record,
        Settle {
            promise,
            kept,
            in_flight,
        },
    );
    Ok(promise_value)
}
