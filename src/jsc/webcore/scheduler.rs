//! The queues of `scheduler.postTask()` and `scheduler.yield()`: one set for every global of a thread.
//! `src/js/internal/scheduler.ts` has the classes and calls in here.
//! `lib.rs` declares the module: `webcore.rs` forbids unsafe code, which an `AbortHandle` owner and a timer node need.

use core::cell::Cell;
use core::sync::atomic::{AtomicUsize, Ordering};
use std::collections::BTreeMap;
use std::rc::{Rc, Weak};

use bun_core::{Timespec, TimespecMockMode};
use bun_event_loop::EventLoopTimer::Tag;
use bun_event_loop::{ContextId, Task, TaskTag, Taskable, task_tag};
use bun_ptr::AliasableBox;

use crate::bindgen::{Callable, JsHeap, JsLocal, JsScope};
use crate::event_loop::Stopped;
use crate::script_execution_context::AbortCause;
use crate::virtual_machine::{CancelHotRunTimers, VirtualMachine};
use crate::webcore::{AbortSignal, AbortSignalRef};
use crate::{
    AbortHandle, AbortHandleOf, JSGlobalObject, JSObject, JSValue, JsCell, JsResult,
    ScriptExecutionContext, ScriptTimer, Strong,
};

/// The most entries that run in one turn of the event loop. Timers and I/O have a turn after them.
const GENERATION_BUDGET: u32 = 128;

/// A turn starts no more entries after this many milliseconds of real time. It cuts none short.
const GENERATION_MS: i64 = 1;

/// What `dispatch(record, event, reason)` of the shell is told.
const EVENT_RUN: i32 = 0;
const EVENT_ABORTED: i32 = 1;

/// What becomes of an exception that `dispatch` of the shell throws.
#[derive(Copy, Clone)]
enum OnThrow {
    /// It is an uncaught exception of the program.
    Report,
    /// It is cleared, and the caller sees to the entry.
    Discard,
}

/// Entries that have not been freed, in every VM of the process.
static LIVE_ENTRIES: AtomicUsize = AtomicUsize::new(0);

/// A field of every entry: it is in `LIVE_ENTRIES` until the entry is freed.
struct Counted;

impl Counted {
    fn new() -> Self {
        LIVE_ENTRIES.fetch_add(1, Ordering::Relaxed);
        Self
    }
}

impl Drop for Counted {
    fn drop(&mut self) {
        LIVE_ENTRIES.fetch_sub(1, Ordering::Relaxed);
    }
}

#[derive(Copy, Clone, PartialEq, Eq)]
enum State {
    /// Its timer has not fired. It is in no queue and has no enqueue order.
    Delayed,
    Queued,
    /// Its callback is on the stack.
    Running,
}

/// What decides the priority of an entry.
#[derive(Copy, Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Source {
    Fixed(u8),
    /// The address of the native `AbortSignal` of a `TaskSignal`. `SchedulerQueue::sources` has its priority.
    Signal(usize),
}

#[derive(Copy, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct QueueKey {
    source: Source,
    is_continuation: bool,
}

struct SourceState {
    priority: u8,
    /// How many entries name it.
    entries: usize,
    /// Keeps the address from being given to another signal.
    _signal: AbortSignalRef,
}

struct Entry {
    abort: AbortHandleOf<Entry>,
    id: u64,
    key: QueueKey,
    context: ContextId,
    /// What `dispatch` is called with: the one value of script that the entry roots.
    record: Strong,
    /// `dispatch(record, event, reason)` of the shell, under a root that entries share.
    dispatch: Rc<Strong>,
    state: Cell<State>,
    /// Its place among the entries of its priority, from when it was queued.
    order: Cell<u64>,
    delay: JsCell<Option<AliasableBox<SchedulerDelay>>>,
    _counted: Counted,
}

crate::impl_abort_handle_owner!(Entry, abort, |this, cause| {
    match cause {
        // SAFETY: trait contract: `this` is live.
        AbortCause::Signal(reason) => unsafe { Entry::signal_aborted(this, reason) },
        // SAFETY: as above. The entry is freed, and `this` is not read after that.
        AbortCause::ContextStopped(_) => unsafe { Entry::context_stopped(this) },
    }
});

impl Entry {
    /// The signal it follows, if that has fired. An entry that still waits then was not told. A
    /// timeout of `node:vm` made script wait, and the abort steps go on in a task of their own,
    /// or the call that `signal_aborted` made did not return.
    fn fired_signal(&self) -> Option<AbortSignalRef> {
        let signal = self.abort.signal()?;
        signal.aborted().then(|| signal.ref_())
    }

    /// The signal it follows has fired: the shell is told to reject its promise, and an entry that
    /// waits leaves the queue. If the call ends before the shell rejects, an entry that waits stays
    /// queued, or joins the queue if it is delayed, and `run_entry` tells it at its turn. A running
    /// entry stays either way: the shell asks its signal when the callback is done.
    ///
    /// # Safety
    /// `this` is a live entry of this thread's queue.
    unsafe fn signal_aborted(this: *mut Entry, reason: JSValue) {
        let vm = VirtualMachine::get();
        let Some(queue) = SchedulerQueue::get_if_created(vm) else {
            return;
        };
        // SAFETY: fn contract.
        let (id, context, record, dispatch, delay) = unsafe {
            let this = &*this;
            (
                this.id,
                this.context,
                this.record.get(),
                this.dispatch.get(),
                this.delay.take(),
            )
        };
        // Before script is told: it must not find the timer counted, or the event loop held.
        drop(delay);
        let told = SchedulerQueue::call_dispatch(
            vm,
            context,
            record,
            dispatch,
            EVENT_ABORTED,
            reason,
            OnThrow::Discard,
        );
        // Looked up again: the call can free the entry.
        let waiting = (queue.entries.get().get(&id))
            .map(|entry| entry.state.get())
            .filter(|&state| state != State::Running);
        match (told, waiting) {
            (Ok(true), Some(_)) => drop(queue.remove(id)),
            (Ok(false) | Err(_), Some(State::Delayed)) => queue.enqueue_ready(id, vm),
            _ => {}
        }
        if let Err(stopped) = told {
            // The call took the termination that ended it. The abort steps look for a pending one.
            let _ = stopped.throw(vm.global());
        }
    }

    /// The context that queued it has stopped: its VM ends, `bun test --isolate` retired its
    /// file, or its `Bun.ModuleGraph` was disposed. Its script hears nothing.
    ///
    /// # Safety
    /// `this` is a live entry of this thread's queue. It is freed when this returns.
    unsafe fn context_stopped(this: *mut Entry) {
        // SAFETY: fn contract.
        let id = unsafe { (*this).id };
        if let Some(queue) = SchedulerQueue::get_if_created(VirtualMachine::get()) {
            drop(queue.remove(id));
        }
    }
}

#[derive(Copy, Clone, PartialEq, Eq)]
enum Permit {
    /// No task is queued for the entries.
    Idle,
    /// The task waits for the next turn of the event loop, where it starts a generation.
    Yielded,
    /// The task is queued in this turn. It may run `left` more entries in it, and none once
    /// `deadline` has passed. A generation of one entry has no deadline.
    Generation {
        left: u32,
        deadline: Option<Timespec>,
    },
}

pub(crate) struct SchedulerQueue {
    /// Every live entry, by id: delayed, queued and running.
    entries: JsCell<BTreeMap<u64, AliasableBox<Entry>>>,
    /// The queued entries of one source and kind, by enqueue order.
    fifos: JsCell<BTreeMap<QueueKey, BTreeMap<u64, u64>>>,
    /// For each effective priority, the enqueue order of the first entry of every queue that has one.
    heads: JsCell<[BTreeMap<u64, QueueKey>; 6]>,
    /// The priority sources that entries name, by the address of their signal.
    sources: JsCell<BTreeMap<usize, SourceState>>,
    /// The `dispatch` that the newest entry was given, while an entry roots it.
    dispatch: JsCell<Weak<Strong>>,
    queued: Cell<usize>,
    next_id: Cell<u64>,
    /// `next_id` at the latest `--hot` reload.
    first_id_of_hot_run: Cell<u64>,
    next_order: Cell<u64>,
    permit: Cell<Permit>,
}

fn address_of(signal: &AbortSignalRef) -> usize {
    core::ptr::from_ref::<AbortSignal>(signal).addr()
}

fn clamp_priority(priority: i32) -> u8 {
    priority.clamp(0, 2) as u8
}

impl SchedulerQueue {
    fn new() -> Self {
        Self {
            entries: JsCell::default(),
            fifos: JsCell::default(),
            heads: JsCell::default(),
            sources: JsCell::default(),
            dispatch: JsCell::default(),
            queued: Cell::new(0),
            next_id: Cell::new(1),
            first_id_of_hot_run: Cell::new(0),
            next_order: Cell::new(0),
            permit: Cell::new(Permit::Idle),
        }
    }

    fn get(vm: &VirtualMachine) -> &SchedulerQueue {
        (vm.rare_data().scheduler).get_or_init(|| Box::new(SchedulerQueue::new()))
    }

    /// The queue of `vm`, if a task was ever posted there.
    pub(crate) fn get_if_created(vm: &VirtualMachine) -> Option<&SchedulerQueue> {
        vm.rare_data.get()?.scheduler.get().map(|queue| &**queue)
    }

    /// How many entries wait in a queue for their turn. One that is delayed or running is not among them.
    fn queued_len(&self) -> usize {
        self.queued.get()
    }

    /// The root of `dispatch`: that of the newest entry when it is the same function, as it is within a realm.
    fn share_dispatch<'a>(&self, heap: &JsHeap<'a>, dispatch: JsLocal<'a, Callable>) -> Rc<Strong> {
        if let Some(shared) = self.dispatch.get().upgrade()
            && shared.get() == dispatch.to_js()
        {
            return shared;
        }
        let root = Rc::new(dispatch.to_strong(heap));
        self.dispatch.set(Rc::downgrade(&root));
        root
    }

    fn effective(&self, key: QueueKey) -> usize {
        let priority = match key.source {
            Source::Fixed(priority) => priority,
            Source::Signal(address) => {
                (self.sources.get().get(&address)).map_or(1, |it| it.priority)
            }
        };
        2 * usize::from(priority) + usize::from(key.is_continuation)
    }

    fn retain_source(&self, signal: AbortSignalRef, priority: u8) -> Source {
        let address = address_of(&signal);
        self.sources.with_mut(|sources| {
            let state = sources.entry(address).or_insert(SourceState {
                priority,
                entries: 0,
                _signal: signal,
            });
            state.entries += 1;
        });
        Source::Signal(address)
    }

    fn release_source(&self, source: Source) {
        let Source::Signal(address) = source else {
            return;
        };
        let released = self.sources.with_mut(|sources| {
            let state = sources.get_mut(&address)?;
            state.entries -= 1;
            if state.entries == 0 {
                sources.remove(&address)
            } else {
                None
            }
        });
        drop(released);
    }

    /// The entry takes its enqueue order and joins its queue.
    fn enqueue_ready(&self, id: u64, vm: &VirtualMachine) {
        let order = self.next_order.get();
        let Some(key) = self.entries.get().get(&id).map(|entry| {
            entry.order.set(order);
            entry.state.set(State::Queued);
            entry.key
        }) else {
            return;
        };
        self.next_order.set(order + 1);
        let was_empty = self.fifos.with_mut(|fifos| {
            let fifo = fifos.entry(key).or_default();
            let was_empty = fifo.is_empty();
            fifo.insert(order, id);
            was_empty
        });
        if was_empty {
            let effective = self.effective(key);
            self.heads
                .with_mut(|heads| heads[effective].insert(order, key));
        }
        self.queued.set(self.queued.get() + 1);
        self.ensure_permit(vm);
    }

    /// Takes a queued entry out of its queue.
    fn unlink(&self, key: QueueKey, order: u64) {
        let effective = self.effective(key);
        let (was_head, new_head) = self.fifos.with_mut(|fifos| {
            let Some(fifo) = fifos.get_mut(&key) else {
                return (false, None);
            };
            let was_head = fifo
                .first_key_value()
                .is_some_and(|(&head, _)| head == order);
            fifo.remove(&order);
            let new_head = fifo.first_key_value().map(|(&head, _)| head);
            if fifo.is_empty() {
                fifos.remove(&key);
            }
            (was_head, new_head)
        });
        if was_head {
            self.heads.with_mut(|heads| {
                heads[effective].remove(&order);
                if let Some(head) = new_head {
                    heads[effective].insert(head, key);
                }
            });
        }
        self.queued.set(self.queued.get() - 1);
    }

    /// The oldest entry of the highest effective priority there is now.
    fn take_next(&self) -> Option<u64> {
        let (order, key) = (self.heads.get().iter().rev())
            .find_map(|heads| heads.first_key_value().map(|(&order, &key)| (order, key)))?;
        let id = *self.fifos.get().get(&key)?.get(&order)?;
        self.unlink(key, order);
        Some(id)
    }

    /// The entry leaves the queue, whatever it waits for: its delay, its turn, or the return of
    /// its callback. Its timer and the hold are gone by then. To drop it stops following its
    /// signal, leaves its context and releases its record. `None` if it has left already.
    fn remove(&self, id: u64) -> Option<AliasableBox<Entry>> {
        let entry = self.entries.with_mut(|entries| entries.remove(&id))?;
        // Script that is told of an abort must not find the timer counted, or the event loop held.
        drop(entry.delay.take());
        if entry.state.get() == State::Queued {
            self.unlink(entry.key, entry.order.get());
        }
        self.release_source(entry.key.source);
        Some(entry)
    }

    /// The turn of the entry that `take_next` gave is over: the entry is freed.
    fn finish(&self, id: u64) {
        drop(self.remove(id));
    }

    /// A `--hot` run ends. Every entry stays, as the timeouts do, unless the run failed and takes
    /// its timeouts with it (`CancelHotRunTimers::All`). Then the entries that were queued during
    /// it go too: nothing runs them, and their promises stay pending.
    pub(crate) fn end_hot_run(&self, cancel: CancelHotRunTimers) {
        let first_id = self.first_id_of_hot_run.replace(self.next_id.get());
        if cancel != CancelHotRunTimers::All {
            return;
        }
        let mut next = first_id;
        loop {
            let id = (self.entries.get().range(next..).next()).map(|(&id, _)| id);
            let Some(id) = id else { break };
            drop(self.remove(id));
            next = id + 1;
        }
    }

    /// A queued entry of a source moves with the priority of the source and keeps its enqueue order.
    fn set_source_priority(&self, address: usize, priority: u8) {
        let Some(old) = self.sources.with_mut(|sources| {
            (sources.get_mut(&address)).map(|it| core::mem::replace(&mut it.priority, priority))
        }) else {
            return;
        };
        if old == priority {
            return;
        }
        for is_continuation in [false, true] {
            let key = QueueKey {
                source: Source::Signal(address),
                is_continuation,
            };
            let head = (self.fifos.get().get(&key))
                .and_then(|fifo| fifo.first_key_value().map(|(&head, _)| head));
            let Some(head) = head else {
                continue;
            };
            let from = 2 * usize::from(old) + usize::from(is_continuation);
            let to = 2 * usize::from(priority) + usize::from(is_continuation);
            self.heads.with_mut(|heads| {
                heads[from].remove(&head);
                heads[to].insert(head, key);
            });
        }
    }

    /// One task runs the entries of a VM. It is queued behind timers and I/O, and then runs entries
    /// in the turn it was promoted in: `GENERATION_BUDGET` at most, and none after `GENERATION_MS`.
    fn ensure_permit(&self, vm: &VirtualMachine) {
        if self.permit.get() == Permit::Idle {
            self.yield_permit(vm);
        }
    }

    /// The task waits for the next turn of the event loop.
    fn yield_permit(&self, vm: &VirtualMachine) {
        // Before the task is handed over: a loop that is closed for tasks releases it inside the call.
        self.permit.set(Permit::Yielded);
        (vm.event_loop()).enqueue_task_after_yield(Task::new::<SchedulerPermit>(()));
    }

    fn run_permit(&self, vm: &VirtualMachine) -> Result<(), Stopped> {
        let (budget, deadline) = match self.permit.replace(Permit::Idle) {
            Permit::Idle => return Ok(()),
            Permit::Yielded => {
                let budget = u32::try_from(self.queued_len())
                    .map_or(GENERATION_BUDGET, |it| it.min(GENERATION_BUDGET));
                // The count ends a generation of one entry: a lone loop of `yield()` reads no clock.
                let deadline = (budget > 1)
                    .then(|| Timespec::now(TimespecMockMode::ForceRealTime).add_ms(GENERATION_MS));
                (budget, deadline)
            }
            Permit::Generation { left, deadline } => {
                if let Some(deadline) = deadline
                    && !deadline.greater(&Timespec::now(TimespecMockMode::ForceRealTime))
                {
                    if self.queued_len() > 0 {
                        self.yield_permit(vm);
                    }
                    return Ok(());
                }
                (left, deadline)
            }
        };
        let Some(id) = self.take_next() else {
            return Ok(());
        };
        // What the callback posts joins this generation.
        self.permit.set(Permit::Generation {
            left: budget,
            deadline,
        });
        let result = self.run_entry(vm, id);
        self.permit.set(Permit::Idle);
        if self.queued_len() > 0 {
            if budget > 1 {
                self.permit.set(Permit::Generation {
                    left: budget - 1,
                    deadline,
                });
                vm.event_loop()
                    .enqueue_task(Task::new::<SchedulerPermit>(()));
            } else {
                self.yield_permit(vm);
            }
        }
        result
    }

    fn run_entry(&self, vm: &VirtualMachine, id: u64) -> Result<(), Stopped> {
        // Copies: the entry can be freed under the call, by its context or by `--hot`.
        let Some((context, record, dispatch, fired)) = self.entries.get().get(&id).map(|entry| {
            entry.state.set(State::Running);
            (
                entry.context,
                entry.record.get(),
                entry.dispatch.get(),
                entry.fired_signal(),
            )
        }) else {
            return Ok(());
        };
        // An entry whose signal has fired does not run. It is told now: the abort steps come
        // later, or their call to it did not return.
        let (event, reason) = match fired.and_then(|signal| signal.reason_for_late_follower()) {
            Some(reason) => (EVENT_ABORTED, reason),
            None => (EVENT_RUN, JSValue::UNDEFINED),
        };
        let result = Self::call_dispatch(
            vm,
            context,
            record,
            dispatch,
            event,
            reason,
            OnThrow::Report,
        );
        self.finish(id);
        result.map(|_| ())
    }

    /// `dispatch(record, event, reason)` in the realm of `dispatch` and in the context of the entry.
    /// `false` if it threw: the shell may not have settled the promise. `true` also where there is nobody to tell.
    fn call_dispatch(
        vm: &VirtualMachine,
        context: ContextId,
        record: JSValue,
        dispatch: JSValue,
        event: i32,
        reason: JSValue,
        on_throw: OnThrow,
    ) -> Result<bool, Stopped> {
        if !(vm.script_allowed() && vm.is_context_live(context)) {
            return Ok(true);
        }
        let _context = vm.enter_context(context);
        JsScope::of(vm.global(), |cx| {
            let Some(function) = JsLocal::new(&cx.heap, dispatch).as_callable() else {
                return Ok(true);
            };
            let args = [
                JsLocal::new(&cx.heap, record),
                JsLocal::new(&cx.heap, JSValue::js_number_from_int32(event)),
                JsLocal::new(&cx.heap, reason),
            ];
            let Some(cx) = cx.in_realm_of(function.upcast::<JSObject>()) else {
                return Ok(true);
            };
            match on_throw {
                OnThrow::Report => function
                    .call_or_report(cx, JsLocal::UNDEFINED, &args)
                    .map(|returned| returned.is_some()),
                OnThrow::Discard => match function.call(cx, JsLocal::UNDEFINED, &args) {
                    Ok(_) => Ok(true),
                    Err(error) => {
                        let error = error.into_js_error(cx.global());
                        cx.catch(error).map(|()| false)
                    }
                },
            }
        })
    }

    /// Entry `id` waits for its delay on a timer that `context` owns. Until the timer fires it is in no queue and has no enqueue order.
    fn arm_delay(
        &self,
        vm: &VirtualMachine,
        context: &ScriptExecutionContext,
        id: u64,
        milliseconds: f64,
    ) {
        let armed = SchedulerDelay::arm(vm, context, id, milliseconds);
        if let Some(entry) = self.entries.get().get(&id) {
            entry.delay.set(Some(armed));
        }
    }

    /// The delay of entry `id` is over. Its timer goes with the hold on the event loop, and it takes its enqueue order now.
    fn fire_delay(&self, vm: &VirtualMachine, id: u64) {
        let Some(delay) = (self.entries.get().get(&id)).and_then(|entry| entry.delay.take()) else {
            return;
        };
        drop(delay);
        self.enqueue_ready(id, vm);
    }

    /// The timer of entry `id` left its heap unfired, or outlived its script. The entry goes, and nothing settles its promise.
    fn discard_delay(&self, id: u64) {
        drop(self.remove(id));
    }
}

impl Drop for SchedulerQueue {
    fn drop(&mut self) {
        debug_assert!(
            self.entries.get().is_empty(),
            "a scheduler task outlived the contexts of its VM"
        );
    }
}

/// The one task of a VM that runs `scheduler` entries.
pub struct SchedulerPermit;

impl Taskable for SchedulerPermit {
    const TAG: TaskTag = task_tag::SchedulerPermit;
    type Payload = ();
    /// The loop is closed. The entries went with their contexts before that.
    fn release_unrun((): ()) {
        if let Some(queue) = SchedulerQueue::get_if_created(VirtualMachine::get()) {
            queue.permit.set(Permit::Idle);
        }
    }
    /// It enters the context of each entry that it runs.
    fn context((): &()) -> ContextId {
        ContextId::NONE
    }
}

impl SchedulerPermit {
    pub fn run(vm: &VirtualMachine, global: &JSGlobalObject) -> JsResult<()> {
        let Some(queue) = SchedulerQueue::get_if_created(vm) else {
            return Ok(());
        };
        queue
            .run_permit(vm)
            .map_err(|stopped| stopped.throw(global))
    }
}

/// The timer of a `scheduler.postTask()` with a `delay`. Its entry is in no queue until it fires.
pub struct SchedulerDelay {
    pub timer: ScriptTimer,
    /// The id of the entry that waits. It owns the timer.
    entry: u64,
    _hold: TimerHold,
}

bun_event_loop::impl_timer_owner!(SchedulerDelay; from_timer_ptr => timer);

/// Keeps the event loop alive until it drops, as a `setTimeout()` does.
struct TimerHold;

impl TimerHold {
    fn new(vm: &VirtualMachine) -> Self {
        vm.timer_hold(1);
        Self
    }
}

impl Drop for TimerHold {
    fn drop(&mut self) {
        VirtualMachine::get().timer_hold(-1);
    }
}

impl SchedulerDelay {
    /// The longest delay: the end of the range of WebIDL's `[EnforceRange] unsigned long long`.
    const MAX_MS: i64 = (1 << 53) - 1;

    /// On the clock of a `setTimeout()` set now. To drop it cancels the timer.
    fn arm(
        vm: &VirtualMachine,
        context: &ScriptExecutionContext,
        entry: u64,
        milliseconds: f64,
    ) -> AliasableBox<Self> {
        let (clock, now) = VirtualMachine::set_timeout_clock();
        // `add_ms` adds whole seconds, so a deadline this far from any reading of a clock does not overflow.
        let milliseconds = (milliseconds as i64).min(Self::MAX_MS);
        let deadline = now.add_ms(milliseconds);

        let timer = ScriptTimer::new(Tag::SchedulerDelay, clock, vm, context);
        timer.next.set(deadline);
        let this = AliasableBox::new(Self {
            timer,
            entry,
            _hold: TimerHold::new(vm),
        });
        // SAFETY: the box is live. The timer is not linked yet, stays where it is, and unlinks itself when it drops.
        unsafe {
            let timer = &raw const (*this.as_ptr()).timer;
            ScriptTimer::track(timer, vm, context);
            vm.timer_insert(ScriptTimer::node(timer));
        }
        this
    }

    /// The timer heap drops it unfired: `clearAllTimers()`, `useRealTimers()`, or its context
    /// stopped. The entry goes with it, and its promise stays pending.
    ///
    /// # Safety
    /// `this` is live. It is freed when this returns.
    pub unsafe fn discard(this: *mut Self) {
        // SAFETY: fn contract.
        let entry = unsafe { (*this).entry };
        if let Some(queue) = SchedulerQueue::get_if_created(VirtualMachine::get()) {
            queue.discard_delay(entry);
        }
    }

    /// # Safety
    /// As [`discard`](Self::discard).
    pub unsafe fn run(this: *mut Self, vm: &VirtualMachine) {
        // SAFETY: fn contract. It is not read after what frees it.
        let (entry, is_stale) = unsafe {
            let this = &*this;
            (this.entry, this.timer.has_outlived_its_script(vm))
        };
        let Some(queue) = SchedulerQueue::get_if_created(vm) else {
            return;
        };
        if is_stale {
            queue.discard_delay(entry);
        } else {
            queue.fire_delay(vm, entry);
        }
    }
}

/// The id of the new entry. -1: `abort_source` is a signal that has fired. Nothing was queued, and the shell
/// rejects the promise. 0: the context of the running script has stopped, and nothing was queued. -1 wins
/// over 0: the shell, when it sees that the signal has fired, rejects without asking about the context.
pub(crate) fn enqueue<'a>(
    heap: &JsHeap<'a>,
    record: JsLocal<'a>,
    dispatch: JsLocal<'a, Callable>,
    priority: i32,
    priority_source: JsLocal<'a>,
    is_continuation: bool,
    abort_source: JsLocal<'a>,
    delay: f64,
) -> f64 {
    // The shell looks first, through a getter that a program can replace before the shell loads.
    let abort_signal = AbortSignal::ref_from_js(abort_source.to_js());
    if abort_signal.as_ref().is_some_and(|signal| signal.aborted()) {
        return -1.0;
    }
    let vm = VirtualMachine::get();
    let context = vm.context_of_caller();
    if context.is_stopped() {
        return 0.0;
    }
    let queue = SchedulerQueue::get(vm);
    let priority = clamp_priority(priority);
    let source = match AbortSignal::ref_from_js(priority_source.to_js()) {
        Some(signal) => queue.retain_source(signal, priority),
        None => Source::Fixed(priority),
    };
    let id = queue.next_id.get();
    queue.next_id.set(id + 1);
    let entry = AliasableBox::new(Entry {
        abort: AbortHandle::for_owner::<Entry>(),
        id,
        key: QueueKey {
            source,
            is_continuation,
        },
        context: context.id(),
        record: record.to_strong(heap),
        dispatch: queue.share_dispatch(heap, dispatch),
        state: Cell::new(State::Delayed),
        order: Cell::new(0),
        delay: JsCell::new(None),
        _counted: Counted::new(),
    });
    // The queue is work that waits, and says so by the permit and by the hold of a delay.
    entry.abort.set_only_waits_to_be_closed();
    let this = entry.as_ptr();
    (queue.entries).with_mut(|entries| entries.insert(id, entry));
    // SAFETY: on the heap until it leaves `entries`, which drops the handle.
    unsafe { AbortHandle::arm_owner(this, context) };
    if let Some(signal) = abort_signal {
        // SAFETY: as above.
        unsafe { AbortHandle::follow_owner(this, signal) };
    }
    if delay >= 1.0 {
        queue.arm_delay(vm, context, id, delay);
    } else {
        queue.enqueue_ready(id, vm);
    }
    id as f64
}

/// `source` is the `TaskSignal` whose priority changed.
pub(crate) fn set_priority(source: JsLocal<'_>, priority: i32) {
    let queue = SchedulerQueue::get_if_created(VirtualMachine::get());
    if let (Some(queue), Some(signal)) = (queue, AbortSignal::ref_from_js(source.to_js())) {
        queue.set_source_priority(address_of(&signal), clamp_priority(priority));
    }
}

/// `schedulerEntryLiveCount()` of bun:internal-for-testing.
pub(crate) fn live_count() -> f64 {
    LIVE_ENTRIES.load(Ordering::Relaxed) as f64
}
