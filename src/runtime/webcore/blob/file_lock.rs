//! `Bun.file(path).lock()` and `tryLock()`.
//!
//! A [`FileLock`] opens the file for itself and never shows the descriptor to script, so the lock is its own and the system gives it
//! back when the process ends. A try is one job of the work pool, which asks the system without waiting. No thread waits for a lock.
//!
//! The locks that one thread waits for are in the order of their calls. For each file only the first of them asks the system, on a
//! timer, and the others wait for it. While a lock of this thread is held on the file, nobody asks: to give it back wakes the
//! first. Only a lock that is held has a descriptor.

use core::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::sync::Arc;

use bun_core::{Timespec, TimespecMockMode, ZStr};
use bun_io::KeepAlive;
use bun_jsc::{
    self as jsc, AbortCause, AbortHandle, AbortSignalRef, ContextId, GlobalRef, JSPromise, JSValue,
    JsResult, JsThread, Strong, StrongCell, SystemError,
};
use bun_ptr::RefPtr;
use bun_sys::{self as sys, Fd, File};
use bun_threading::Guarded;

use crate::generated_bindgen::file_lock::js_FileLock as js;
use crate::jsc_hooks::timer_all;
use crate::node::fs as node_fs;
use crate::timer::{EventLoopTimerTag, OwnedTimer};
use crate::webcore::AbortSignal;
use crate::webcore::blob::{Blob, Store, store, sys_error_with_path_like};
use crate::webcore::node_types::PathOrFileDescriptor;

/// Read and write: over NFS an exclusive lock needs a descriptor that can write.
const OPEN_FLAGS: i32 = sys::O::RDWR | sys::O::CREAT | sys::O::CLOEXEC;

const FIRST_RETRY_MS: u32 = 1;
const MAX_RETRY_MS: u32 = 32;
/// How often one try opens the path again because the file was replaced under it.
const MAX_OPENS: u32 = 4;

/// The file that a descriptor is open on, whatever its name.
type FileId = (u64, u64);

/// `None` where the file system does not say.
fn file_id_of(file: &File) -> Option<FileId> {
    let stat = sys::fstat(file.fd()).ok()?;
    let (device, inode) = (stat.st_dev as u64, stat.st_ino as u64);
    (!matches!(inode, 0 | u64::MAX)).then_some((device, inode))
}

/// A lock on a file that was deleted or replaced holds back nobody who opens the path.
fn is_still_at(path: &ZStr, file_id: Option<FileId>) -> bool {
    let Some(file_id) = file_id else {
        return true;
    };
    match sys::stat(path) {
        Ok(stat) => (stat.st_dev as u64, stat.st_ino as u64) == file_id,
        Err(err) => err.get_errno() != sys::E::ENOENT,
    }
}

thread_local! {
    /// The locks that this thread waits for, in the order of the calls.
    static WAITING: RefCell<VecDeque<RefPtr<FileLock>>> = const { RefCell::new(VecDeque::new()) };
    /// The files that this thread holds a lock on. Nobody else gets one of them before this thread gives it back.
    static HELD: RefCell<Vec<FileId>> = const { RefCell::new(Vec::new()) };
}

/// What a lock shares with its try on the work pool.
#[derive(Default)]
struct Gate {
    /// Nobody waits for the lock any more: a try takes nothing.
    is_cancelled: bool,
    /// A try has locked this descriptor and has not brought it back yet.
    locked: Option<Fd>,
}

#[derive(Copy, Clone, Eq, PartialEq)]
enum State {
    /// The promise is pending.
    Pending,
    Held,
    Released,
}

#[derive(bun_ptr::CellRefCounted)]
pub(crate) struct FileLock {
    ref_count: Cell<u32>,
    state: Cell<State>,
    /// For the path.
    store: RefPtr<Store>,
    /// The descriptor of a lock that is held. Each try opens the path for itself.
    file: Cell<Option<File>>,
    /// Known after the first try.
    file_id: Cell<Option<FileId>>,
    /// `lock()`. A `tryLock()` has one try.
    waits: bool,
    is_try_on_pool: Cell<bool>,
    /// The lock was given back while the try was on the work pool, which may have asked before that.
    has_asked_too_early: Cell<bool>,
    gate: Arc<Guarded<Gate>>,
    /// Until the next try.
    retry_ms: Cell<u32>,
    pub(crate) timer: OwnedTimer,
    abort_handle: bun_jsc::AbortHandleOf<Self>,
    global: GlobalRef,
    context: ContextId,
    /// A lock that the system is asked for keeps the process alive. One that is held does not, and neither does one that waits
    /// behind a lock of this thread, which only this thread can give back.
    keep_alive: KeepAlive,
    /// Roots the wrapper while the lock is waited for or held: the garbage collector gives no lock back.
    root: StrongCell,
}

bun_jsc::impl_abort_handle_owner!(FileLock, abort_handle, |this, cause| {
    // SAFETY: trait contract: `this` is live. The reference keeps it so until the call ends.
    let this = unsafe { RefPtr::init_ref(this) };
    match cause {
        AbortCause::Signal(reason) => this.aborted(reason),
        AbortCause::ContextStopped(_) => this.release(),
    }
});

/// `options.signal` of `lock()`.
pub(super) fn signal_option(
    global: &jsc::JSGlobalObject,
    options: JSValue,
) -> JsResult<Option<AbortSignalRef>> {
    if options.is_undefined_or_null() {
        return Ok(None);
    }
    if !options.is_object() {
        return Err(global.throw_invalid_argument_type_value(b"options", b"object", options));
    }
    let Some(signal) = options.get_truthy(global, "signal")? else {
        return Ok(None);
    };
    match AbortSignal::from_js(&signal) {
        Some(signal) => Ok(Some(signal.ref_())),
        None => Err(global.throw_invalid_argument_type_value(b"signal", b"AbortSignal", signal)),
    }
}

/// The lock is on a descriptor that Bun opens and closes, so a file that the program holds as a descriptor has none.
fn lockable_store(blob: &Blob) -> Option<RefPtr<Store>> {
    let store = blob.store.get().as_ref()?;
    match &store.data {
        store::Data::File(file) => match &file.pathlike {
            PathOrFileDescriptor::Path(path) if !names_descriptor(path.slice()) => {
                Some(store.clone())
            }
            _ => None,
        },
        _ => None,
    }
}

/// On these systems to open such a path gives the descriptor of the program again, and not a file of its own.
#[cfg(any(target_os = "macos", target_os = "freebsd"))]
fn names_descriptor(path: &[u8]) -> bool {
    matches!(bun_paths::dirname(path), Some(b"/dev/fd"))
        || matches!(path, b"/dev/stdin" | b"/dev/stdout" | b"/dev/stderr")
}

#[cfg(not(any(target_os = "macos", target_os = "freebsd")))]
fn names_descriptor(_: &[u8]) -> bool {
    false
}

impl FileLock {
    /// `lock()` and `tryLock()`. Returns the promise.
    pub(super) fn request(
        blob: &Blob,
        cx: &JsThread<'_>,
        waits: bool,
        signal: Option<AbortSignalRef>,
    ) -> JsResult<JSValue> {
        let global = cx.global();
        let Some(store) = lockable_store(blob) else {
            return Err(global
                .err(
                    jsc::ErrorCode::INVALID_THIS,
                    format_args!("Only a file that has a path can be locked: Bun.file(path)"),
                )
                .throw());
        };
        if let Some(reason) = (signal.as_ref()).and_then(|signal| signal.reason_if_aborted(global))
        {
            return Ok(JSPromise::rejected_promise(global, reason).to_js());
        }

        let promise = JSPromise::create(global).to_js();
        let lock = RefPtr::new(FileLock {
            ref_count: Cell::new(1),
            state: Cell::new(State::Pending),
            store,
            file: Cell::new(None),
            file_id: Cell::new(None),
            waits,
            is_try_on_pool: Cell::new(false),
            has_asked_too_early: Cell::new(false),
            gate: Arc::new(Guarded::init(Gate::default())),
            retry_ms: Cell::new(FIRST_RETRY_MS),
            timer: OwnedTimer::init_paused(EventLoopTimerTag::FileLockRetry),
            abort_handle: AbortHandle::for_owner::<FileLock>(),
            global: GlobalRef::new(global),
            context: cx.context().id(),
            keep_alive: KeepAlive::default(),
            root: StrongCell::default(),
        });
        let this_value = js::to_js(lock.clone(), global);
        js::promise_set_cached(this_value, global, promise);
        lock.root.set(Strong::create(this_value, global));
        // A lock that is held runs no script, and one that the system is asked for says so by its keep-alive.
        lock.abort_handle.set_only_waits_to_be_closed();
        // SAFETY: on the heap, and `release` disarms the handle before the root lets go of the wrapper.
        unsafe { AbortHandle::arm_owner(lock.as_ptr(), cx.context()) };
        if let Some(signal) = signal {
            // SAFETY: as above.
            unsafe { AbortHandle::follow_owner(lock.as_ptr(), signal) };
        }
        if lock.state.get() == State::Pending {
            if waits {
                WAITING.with_borrow_mut(|waiting| waiting.push_back(lock.clone()));
            }
            lock.send_try();
        }
        Ok(promise)
    }

    /// `unlock()` and `[Symbol.dispose]()`. The lock is free when it returns. The second call does nothing.
    pub(crate) fn unlock(&self) {
        self.release();
    }

    /// The first lock that this thread waits for on the file.
    fn first_waiting_for(file_id: FileId) -> Option<RefPtr<FileLock>> {
        WAITING.with_borrow(|waiting| {
            (waiting.iter())
                .find(|lock| lock.file_id.get() == Some(file_id))
                .cloned()
        })
    }

    fn is_held_by_this_thread(file_id: FileId) -> bool {
        HELD.with_borrow(|held| held.contains(&file_id))
    }

    fn send_try(self: &RefPtr<Self>) {
        debug_assert!(self.state.get() == State::Pending && !self.is_try_on_pool.get());
        self.is_try_on_pool.set(true);
        self.has_asked_too_early.set(false);
        self.keep_alive.ref_(bun_io::js_vm_ctx());
        let job = Try {
            store: self.store.clone(),
            gate: self.gate.clone(),
            file: None,
            file_id: None,
            outcome: Outcome::NotTried,
        };
        let context = self.global.bun_vm().context_of(self.context);
        jsc::Job::<Try>::schedule(&self.global.js_thread(context), job, self.clone());
    }

    /// A try has come back from the work pool.
    fn tried(self: &RefPtr<Self>, mut tried: Try, cx: &JsThread<'_>) -> JsResult<()> {
        self.is_try_on_pool.set(false);
        let file = tried.file.take();
        // The descriptor is back on this thread.
        self.gate.lock().locked = None;
        if self.state.get() != State::Pending {
            // The wait has ended meanwhile.
            if let Some(file) = file {
                close(file, matches!(tried.outcome, Outcome::Granted));
            }
            return Ok(());
        }
        if !matches!(tried.outcome, Outcome::Failed(_) | Outcome::NotTried) {
            self.file_id.set(tried.file_id);
            // The open may have made the file.
            let PathOrFileDescriptor::Path(path) = &self.store.data.as_file().pathlike else {
                unreachable!("lockable_store() takes only a path");
            };
            node_fs::note_opened_for_write(path.slice(), false);
        }
        match (tried.outcome, file) {
            (Outcome::Granted, Some(file)) => {
                // The lock goes to the call that came first, whichever asked for it.
                let first = (self.file_id.get())
                    .and_then(Self::first_waiting_for)
                    .filter(|first| !core::ptr::eq(first.as_ptr(), self.as_ptr()));
                match first {
                    Some(first) => {
                        let granted = first.granted(file, cx);
                        self.not_granted(cx).and(granted)
                    }
                    None => self.granted(file, cx),
                }
            }
            (Outcome::Failed(err), _) => self.settle(cx, Err(err)),
            // The thread is stopping, and the promise has nobody left to tell.
            (Outcome::NotTried, _) => {
                self.release();
                Ok(())
            }
            (Outcome::Granted | Outcome::Taken, _) => self.not_granted(cx),
        }
    }

    /// The lock is this one's, on `file`. A try of its own that is on the work pool finds the lock taken.
    fn granted(&self, file: File, cx: &JsThread<'_>) -> JsResult<()> {
        self.file.set(Some(file));
        self.state.set(State::Held);
        self.stop_waiting();
        if let Some(file_id) = self.file_id.get() {
            HELD.with_borrow_mut(|held| held.push(file_id));
        }
        self.settle(cx, Ok(()))
    }

    /// A try did not get the lock, or gave it to a call that came first.
    fn not_granted(self: &RefPtr<Self>, cx: &JsThread<'_>) -> JsResult<()> {
        if !self.waits {
            return self.settle(cx, Ok(()));
        }
        self.wait();
        Ok(())
    }

    /// How a lock that was not granted goes on: behind another lock of this thread, or by asking the system again.
    fn wait(self: &RefPtr<Self>) {
        let is_behind = self.file_id.get().is_some_and(|file_id| {
            Self::is_held_by_this_thread(file_id)
                || Self::first_waiting_for(file_id)
                    .is_some_and(|first| !core::ptr::eq(first.as_ptr(), self.as_ptr()))
        });
        if is_behind {
            // Whoever is ahead wakes this one.
            self.timer.disarm();
            self.keep_alive.unref(bun_io::js_vm_ctx());
            return;
        }
        if self.has_asked_too_early.get() {
            return self.send_try();
        }
        let delay = self.retry_ms.get();
        self.retry_ms.set((delay * 2).min(MAX_RETRY_MS));
        let next = Timespec::ms_from_now(TimespecMockMode::ForceRealTime, i64::from(delay));
        timer_all().update(OwnedTimer::node(&raw const self.timer), &next);
    }

    /// The lock may be free: ask the system now.
    fn wake(self: &RefPtr<Self>) {
        if self.state.get() != State::Pending {
            return;
        }
        self.retry_ms.set(FIRST_RETRY_MS);
        if self.is_try_on_pool.get() {
            self.has_asked_too_early.set(true);
            return;
        }
        self.timer.disarm();
        self.send_try();
    }

    /// The timer of a lock that asks the system.
    ///
    /// # Safety
    /// `this` is the lock whose timer fired.
    pub(crate) unsafe fn on_timer_fire(this: *mut Self) {
        // SAFETY: fn contract. A lock that waits is rooted, and its wrapper holds a reference.
        let this = unsafe { RefPtr::init_ref(this) };
        if this.state.get() == State::Pending && !this.is_try_on_pool.get() {
            this.send_try();
        }
    }

    /// Settles the promise: with the lock if it is held, with `null` for a `tryLock()` that found it taken, or with the error.
    fn settle(&self, cx: &JsThread<'_>, outcome: Result<(), sys::Error>) -> JsResult<()> {
        let Some(this_value) = self.root.get() else {
            return Ok(());
        };
        let global = cx.global();
        let promise = js::promise_take_cached(this_value, global).unwrap_or_default();
        let is_held = self.state.get() == State::Held;
        if !is_held {
            self.release();
        }
        let Some(promise) = promise.as_promise() else {
            return Ok(());
        };
        this_value.ensure_still_alive();
        match outcome {
            Ok(()) if is_held => promise.resolve(global, this_value),
            Ok(()) => promise.resolve(global, JSValue::NULL),
            Err(err) => {
                let err = Box::<SystemError>::from(err);
                let err = err.to_error_instance_with_async_stack(global, promise);
                promise.reject(global, Ok(err))
            }
        }
    }

    /// The signal of a `lock()` that waits has fired.
    fn aborted(&self, reason: JSValue) {
        let Some(this_value) = self.root.get() else {
            return;
        };
        if self.state.get() != State::Pending {
            return;
        }
        reason.ensure_still_alive();
        let global = self.global;
        let promise = js::promise_take_cached(this_value, &global).unwrap_or_default();
        // Before script is told: it finds neither the wait nor the lock.
        self.release();
        let _context = global.bun_vm().enter_context(self.context);
        if let Some(promise) = promise.as_promise() {
            crate::dispatch::fold(promise.reject(&global, Ok(reason)));
        }
        this_value.ensure_still_alive();
    }

    /// What ends with the wait, whether the lock was granted or not.
    fn stop_waiting(&self) {
        self.timer.disarm();
        self.abort_handle.unfollow();
        self.keep_alive.unref(bun_io::js_vm_ctx());
        if self.waits {
            // The one that leaves is most often the first.
            WAITING.with_borrow_mut(|waiting| {
                let at = waiting
                    .iter()
                    .position(|lock| core::ptr::eq(lock.as_ptr(), self));
                at.and_then(|at| waiting.remove(at))
            });
        }
    }

    /// Gives the lock back, or ends the wait for it. Script is told nothing. The second call does nothing.
    fn release(&self) {
        let state = self.state.replace(State::Released);
        if state == State::Released {
            return;
        }
        {
            let mut gate = self.gate.lock();
            gate.is_cancelled = true;
            // A try was granted the lock and is on its way back with the descriptor.
            if let Some(fd) = gate.locked.take() {
                let _ = sys::unlock_advisory(fd);
            }
        }
        if state == State::Pending {
            self.stop_waiting();
        }
        self.abort_handle.leave();
        if let Some(file) = self.file.take() {
            close(file, state == State::Held);
        }
        self.root.clear();

        if state == State::Held {
            // A first try that is on the work pool does not know its file yet, and may have found this lock.
            WAITING.with_borrow(|waiting| {
                for lock in waiting {
                    if lock.file_id.get().is_none() && lock.is_try_on_pool.get() {
                        lock.has_asked_too_early.set(true);
                    }
                }
            });
        }
        let Some(file_id) = self.file_id.get() else {
            return;
        };
        if state == State::Held {
            HELD.with_borrow_mut(|held| {
                if let Some(at) = held.iter().position(|held| *held == file_id) {
                    held.swap_remove(at);
                }
            });
        }
        // The one behind it is the first now.
        if !Self::is_held_by_this_thread(file_id)
            && let Some(next) = Self::first_waiting_for(file_id)
        {
            next.wake();
        }
    }
}

/// The lock is free when this returns. The descriptor closes on the work pool: a file that was written to can take long.
fn close(file: File, is_locked: bool) {
    if is_locked {
        let _ = sys::unlock_advisory(file.fd());
    }
    bun_io::Closer::close(file);
}

enum Outcome {
    /// The lock was no longer waited for, or the thread began to stop before the work pool reached the job.
    NotTried,
    Granted,
    /// Another open file has the lock.
    Taken,
    Failed(sys::Error),
}

/// One try, on the work pool.
struct Try {
    store: RefPtr<Store>,
    gate: Arc<Guarded<Gate>>,
    /// The descriptor that has the lock, if the try was granted.
    file: Option<File>,
    /// Of the file that the try opened.
    file_id: Option<FileId>,
    outcome: Outcome,
}

impl Try {
    fn ask(&mut self) -> Outcome {
        let pathlike = &self.store.data.as_file().pathlike;
        let PathOrFileDescriptor::Path(path) = pathlike else {
            unreachable!("lockable_store() takes only a path");
        };
        let path_z = bun_paths::Path::from(path.slice());
        for _ in 0..MAX_OPENS {
            if let Some(err) = node_fs::refuse_open_for_write(path.slice(), OPEN_FLAGS) {
                return Outcome::Failed(err);
            }
            let file = match File::open(&path_z, OPEN_FLAGS, node_fs::DEFAULT_PERMISSION) {
                Ok(file) => file,
                Err(err) => return Outcome::Failed(sys_error_with_path_like(&err, pathlike)),
            };
            self.file_id = file_id_of(&file);
            let locked = {
                let mut gate = self.gate.lock();
                if gate.is_cancelled {
                    return Outcome::NotTried;
                }
                let locked = sys::try_lock_advisory(file.fd());
                if matches!(locked, Ok(true)) {
                    gate.locked = Some(file.fd());
                }
                locked
            };
            match locked {
                Ok(true) => {}
                Ok(false) => return Outcome::Taken,
                Err(err) => return Outcome::Failed(sys_error_with_path_like(&err, pathlike)),
            }
            if is_still_at(&path_z, self.file_id) {
                self.file = Some(file);
                return Outcome::Granted;
            }
            // The path leads to another file by now, or to none. The next round opens it.
            let mut gate = self.gate.lock();
            if gate.is_cancelled {
                return Outcome::NotTried;
            }
            gate.locked = None;
            let _ = sys::unlock_advisory(file.fd());
        }
        Outcome::Taken
    }
}

impl jsc::JobContext for Try {
    type OffThread = Self;
    type Js = RefPtr<FileLock>;

    fn run(this: &mut Self, done: jsc::Completion<Self>) -> Option<jsc::Completion<Self>> {
        this.outcome = this.ask();
        Some(done)
    }

    fn then(this: Self, lock: RefPtr<FileLock>, cx: &JsThread<'_>) -> JsResult<()> {
        lock.tried(this, cx)
    }
}
