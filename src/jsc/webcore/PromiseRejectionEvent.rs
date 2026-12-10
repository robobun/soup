//! https://html.spec.whatwg.org/multipage/webappapis.html#the-promiserejectionevent-interface

use super::event::{Event, EventType};
use super::event_target::{EventTarget, Target};
use super::global_scope::GlobalScope;
use crate::bindgen::{Error, JsHeap, JsLocal, JsNewTarget, JsScope, JsWrapper, Result};
use crate::generated_bindgen::event::{
    EventName, PromiseRejectionEventInit, js_PromiseRejectionEvent as js,
};
use crate::virtual_machine::VirtualMachine;
use crate::{ErrorCode, JSObject, Stopped};

pub struct PromiseRejectionEvent;

bitflags::bitflags! {
    /// What the `unhandledrejection` listeners did with a promise. The queue that reported the promise keeps it for
    /// the handler that comes late (`Bun::RejectedPromiseQueue::noteEventOutcome`).
    #[derive(Clone, Copy)]
    struct Outcome: u8 {
        /// `preventDefault()`: nothing else was told of the rejection.
        const CANCELED = 1 << 0;
        /// A listener gave the promise its first handler, which is then not a late one.
        const HANDLED_IN_EVENT = 1 << 1;
    }
}

/// The global object of the thread as a target, if it has a listener for `name`.
fn listening_target<'a>(heap: &JsHeap<'a>, name: EventName) -> Option<Target<'a>> {
    GlobalScope::existing_target(heap).filter(|it| it.payload_guard().has_listeners(heap, name))
}

#[cold]
fn refuse_promise<'a>(heap: &JsHeap<'a>, promise: JsLocal<'a>) -> Error<'a> {
    if promise.is_undefined() {
        return heap.error_with_code(
            ErrorCode::MISSING_OPTION,
            format_args!(
                "Member PromiseRejectionEventInit.promise is required and must be an instance of object"
            ),
        );
    }
    heap.type_error(format_args!(
        "Member PromiseRejectionEventInit.promise is not of type 'object'"
    ))
}

impl PromiseRejectionEvent {
    /// One that native code fires. Of the two, a listener can cancel `unhandledrejection`.
    fn create<'a>(
        heap: &JsHeap<'a>,
        name: EventName,
        promise: JsLocal<'a, JSObject>,
        reason: JsLocal<'a>,
    ) -> JsWrapper<'a, Event> {
        let event = match name {
            EventName::UnhandledRejection => Event::trusted_cancelable(),
            _ => Event::trusted(),
        };
        let this = js::create(heap, event, Self);
        Event::fill(this.base(), heap, name.to_js_string(heap));
        js::set_promise(this, heap, promise);
        js::set_reason(this, heap, reason);
        this.base()
    }

    /// Makes one and fires it at the global object. Its listeners are the realm's: they run as it, whichever
    /// `Bun.ModuleGraph`'s code made the promise, and whichever context native code has entered.
    fn fire<'a>(
        target: Target<'a>,
        cx: &mut JsScope<'a>,
        name: EventName,
        promise: JsLocal<'a, JSObject>,
        reason: JsLocal<'a>,
    ) -> core::result::Result<JsWrapper<'a, Event>, Stopped> {
        let event = Self::create(&cx.heap, name, promise, reason);
        let vm = VirtualMachine::get();
        let _realm = vm.enter_context(vm.root_context().id());
        EventTarget::fire(target, cx, event)?;
        Ok(event)
    }

    /// `promise` is any object, and is kept as it is.
    pub(crate) fn constructor<'a>(
        cx: &mut JsScope<'a>,
        new_target: JsNewTarget<'a, Self>,
        kind: EventType<'a>,
        init: &PromiseRejectionEventInit<'a>,
    ) -> Result<'a, JsWrapper<'a, Self>> {
        let Some(promise) = init.promise.downcast::<JSObject>() else {
            return Err(refuse_promise(&cx.heap, init.promise));
        };
        let structure = new_target.structure(cx)?;
        let heap = &cx.heap;
        let event = Event::untrusted(init.bubbles, init.cancelable, init.composed);
        let this = structure.create(heap, (event, Self));
        Event::fill(this.base(), heap, kind);
        js::set_promise(this, heap, promise);
        js::set_reason(this, heap, init.reason);
        Ok(this)
    }

    /// `unhandledrejection` for the listeners of the thread's global object. Whether one of them canceled it, which
    /// makes the rejection handled. `Err` if the thread was found stopping before the microtasks of the listeners.
    pub(crate) fn dispatch_unhandled_rejection<'a>(
        cx: &mut JsScope<'a>,
        promise: JsLocal<'a>,
        reason: JsLocal<'a>,
    ) -> core::result::Result<bool, Stopped> {
        let cx = cx.default_realm();
        if cx.heap.has_pending_termination() {
            return Err(Stopped);
        }
        let (value, name) = (promise.to_js(), EventName::UnhandledRejection);
        let (Some(rejected), Some(promise), Some(target)) = (
            value.as_promise(),
            promise.downcast::<JSObject>(),
            listening_target(&cx.heap, name),
        ) else {
            return Ok(false);
        };
        // A promise that native code reports itself can have a handler already. The listeners are told all the same.
        let had_handler = rejected.is_handled();
        let event = Self::fire(target, cx, name, promise, reason)?;

        // HTML reads the answer after the microtask checkpoint that follows a listener: `await null` and then
        // preventDefault() cancels, and a handler that a microtask of a listener attaches is not a late one. As for
        // every event that native code fires, the checkpoint is one for the event and not one for each listener. With
        // script on the stack (a rejection that `expect(fn).toThrow()` reports) there is none, as in HTML.
        if !VirtualMachine::get().jsc_vm().is_entered() && cx.drain_microtasks().is_err() {
            return Ok(false);
        }

        let canceled = event.payload_guard().get_default_prevented();
        let handled_in_event = !had_handler && rejected.is_handled();
        let mut outcome = Outcome::empty();
        outcome.set(Outcome::CANCELED, canceled);
        outcome.set(Outcome::HANDLED_IN_EVENT, handled_in_event);
        if !outcome.is_empty() {
            (cx.heap).note_rejection_event_outcome(rejected, outcome.bits());
        }
        Ok(canceled)
    }

    /// A promise that was reported has got its first handler since: `rejectionhandled` for the listeners of the
    /// thread's global object, if `asks_listeners`. Whether its `unhandledrejection` was canceled, so that `process`
    /// knows nothing of the rejection.
    pub(crate) fn dispatch_rejection_handled<'a>(
        cx: &mut JsScope<'a>,
        promise: JsLocal<'a>,
        asks_listeners: bool,
    ) -> core::result::Result<bool, Stopped> {
        let cx = cx.default_realm();
        if cx.heap.has_pending_termination() {
            return Err(Stopped);
        }
        let value = promise.to_js();
        let (Some(rejected), Some(promise)) = (value.as_promise(), promise.downcast::<JSObject>())
        else {
            return Ok(false);
        };
        let outcome = cx.heap.take_rejection_event_outcome(rejected);
        let outcome = Outcome::from_bits_truncate(outcome);
        let canceled = outcome.contains(Outcome::CANCELED);
        // HTML: a handler that an `unhandledrejection` listener attaches is not a late one.
        if outcome.contains(Outcome::HANDLED_IN_EVENT) || !asks_listeners {
            return Ok(canceled);
        }
        let name = EventName::RejectionHandled;
        if let Some(target) = listening_target(&cx.heap, name) {
            let reason = rejected.result(VirtualMachine::get().jsc_vm());
            let reason = JsLocal::new(&cx.heap, reason);
            Self::fire(target, cx, name, promise, reason)?;
        }
        Ok(canceled)
    }
}
