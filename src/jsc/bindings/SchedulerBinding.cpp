#include "root.h"

#include "SchedulerBinding.h"

#include "BunClientData.h"
#include "GeneratedDOMException.h"
#include "GeneratedEvent.h"
#include "GeneratedEventTarget.h"
#include "ModuleGraph.h"
#include "ZigGlobalObject.h"

#include <JavaScriptCore/JSFunction.h>
#include <JavaScriptCore/MicrotaskQueue.h>
#include <JavaScriptCore/ObjectConstructor.h>

namespace Bun {

using namespace JSC;

// True while promise reactions and queueMicrotask() callbacks run. scheduler.yield() asks only where the async context has
// no scheduling state and the callback of a task is on the stack: a job that a checkpoint runs there is no part of that task.
JSC_DEFINE_HOST_FUNCTION(jsSchedulerIsPerformingMicrotaskCheckpoint, (JSC::JSGlobalObject * globalObject, JSC::CallFrame*))
{
    return JSValue::encode(jsBoolean(JSC::getVM(globalObject).defaultMicrotaskQueue().isPerformingMicrotaskCheckpoint()));
}

// As withoutSchedulingState() of src/js/internal/async_context_frame.ts and copyUntil() of node:async_hooks: the frames above
// the one that is left out are copied, because other captures share them, and the new head masks what the old head masked.
JSValue asyncContextWithoutFrameOf(JSGlobalObject* lexicalGlobalObject, JSValue asyncContext, JSValue storage)
{
    VM& vm = lexicalGlobalObject->vm();
    auto& names = WebCore::builtinNames(vm);
    auto field = [&](JSObject* frame, const Identifier& name) {
        JSValue value = frame->getDirect(vm, name);
        return value ? value : jsUndefined();
    };

    JSObject* head = asyncContext.getObject();
    JSObject* found = head;
    while (found && field(found, names.storagePublicName()) != storage)
        found = field(found, names.prevPublicName()).getObject();
    if (!found)
        return asyncContext;

    // The head keeps every frame alive while the copies are made.
    EnsureStillAliveScope keepsFramesAlive(asyncContext);
    auto* globalObject = defaultGlobalObject(lexicalGlobalObject);
    auto copyOf = [&](JSObject* frame, JSValue previous, JSValue masked) {
        JSObject* copy = createAsyncContextFrame(globalObject, asObject(field(frame, names.storagePublicName())), previous);
        copy->putDirect(vm, vm.propertyNames->value, field(frame, vm.propertyNames->value));
        copy->putDirect(vm, names.maskedPublicName(), masked);
        return copy;
    };

    JSValue result = field(found, names.prevPublicName());
    if (found == head) {
        JSObject* below = result.getObject();
        JSValue masked = field(found, names.maskedPublicName());
        if (!below || field(below, names.maskedPublicName()) == masked)
            return result;
        return copyOf(below, field(below, names.prevPublicName()), masked);
    }

    Vector<JSObject*, 8> above;
    for (JSObject* frame = head; frame != found; frame = asObject(field(frame, names.prevPublicName())))
        above.append(frame);
    for (size_t i = above.size(); i--;)
        result = copyOf(above[i], result, field(above[i], names.maskedPublicName()));
    return result;
}

// `stateStorage.running` of src/js/internal/scheduler.ts: the state of the task whose callback is on the stack.
static Identifier runningStateName(VM& vm)
{
    return Identifier::fromString(vm, "running"_s);
}

// FakeTimers.rs calls these two around a callback that the fake clock of bun:test runs. The callback is part of no task,
// whatever moves the clock: until reenterTask(), the async context has no scheduling state and no task counts as the
// running one. False, with nothing changed, until a task of the realm has had a state. `replacedContext` stays empty
// where the context had no state: what the callback leaves in place then stays, as it does without a scheduler.
extern "C" bool Bun__Scheduler__leaveTask(JSGlobalObject* globalObject, EncodedJSValue* replacedContext, EncodedJSValue* runningState)
{
    auto* asyncContextData = globalObject->m_asyncContextData.get();
    JSObject* stateStorage = asyncContextData->getInternalField(1).getObject();
    if (!stateStorage) [[likely]]
        return false;
    VM& vm = globalObject->vm();
    Identifier running = runningStateName(vm);
    *runningState = JSValue::encode(stateStorage->getDirect(vm, running));
    stateStorage->putDirect(vm, running, jsUndefined());

    JSValue context = asyncContextData->getInternalField(0);
    JSValue withoutState = asyncContextWithoutFrameOf(globalObject, context, stateStorage);
    if (withoutState != context) {
        *replacedContext = JSValue::encode(context);
        asyncContextData->putInternalField(vm, 0, withoutState);
    }
    return true;
}

extern "C" void Bun__Scheduler__reenterTask(JSGlobalObject* globalObject, EncodedJSValue replacedContext, EncodedJSValue runningState)
{
    VM& vm = globalObject->vm();
    auto* asyncContextData = globalObject->m_asyncContextData.get();
    if (JSValue context = JSValue::decode(replacedContext))
        asyncContextData->putInternalField(vm, 0, context);
    if (JSObject* stateStorage = asyncContextData->getInternalField(1).getObject())
        stateStorage->putDirect(vm, runningStateName(vm), JSValue::decode(runningState));
}

// What src/js/internal/scheduler.ts is built on. The module loads when a program first reads
// `scheduler` or one of its four classes, and that can be while a test library has its own
// classes of these names on the global object (happy-dom's registrator). These are the ones of
// the realm.
JSC::JSValue createSchedulerBinding(Zig::GlobalObject* globalObject)
{
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);

    auto* binding = constructEmptyArray(globalObject, nullptr, 6);
    RETURN_IF_EXCEPTION(scope, {});
    binding->putDirectIndex(globalObject, 0, Bindgen::Generated::JSEvent::getConstructor(vm, globalObject));
    RETURN_IF_EXCEPTION(scope, {});
    binding->putDirectIndex(globalObject, 1, Bindgen::Generated::JSDOMException::getConstructor(vm, globalObject));
    RETURN_IF_EXCEPTION(scope, {});
    binding->putDirectIndex(globalObject, 2, Bindgen::Generated::JSAbortController::getConstructor(vm, globalObject));
    RETURN_IF_EXCEPTION(scope, {});
    binding->putDirectIndex(globalObject, 3, Bindgen::Generated::JSAbortSignal::getConstructor(vm, globalObject));
    RETURN_IF_EXCEPTION(scope, {});
    binding->putDirectIndex(globalObject, 4, JSFunction::create(vm, globalObject, 0, "isPerformingMicrotaskCheckpoint"_s, jsSchedulerIsPerformingMicrotaskCheckpoint, ImplementationVisibility::Public));
    RETURN_IF_EXCEPTION(scope, {});
    // The storage of the frames that hold a scheduling state. An ordinary object: the DFG types an InternalFieldTuple as
    // a cell that is no object (JSType.h), and folds `frame.storage === stateStorage` to false where it has seen objects.
    JSObject* stateStorage = constructEmptyObject(vm, globalObject->nullPrototypeObjectStructure());
    stateStorage->putDirect(vm, runningStateName(vm), jsUndefined());
    binding->putDirectIndex(globalObject, 5, stateStorage);
    RETURN_IF_EXCEPTION(scope, {});

    return binding;
}

}
