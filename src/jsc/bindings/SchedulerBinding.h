#pragma once

#include "root.h"

#include <JavaScriptCore/InternalFieldTuple.h>

namespace Bun {

JSC::JSValue createSchedulerBinding(Zig::GlobalObject* globalObject);

// `asyncContext`, a chain of frames as src/js/node/async_hooks.ts makes them, without the frame whose storage is `storage`.
// The frames above that frame are copied and the frames below it are shared. An AsyncLocalStorage reads the same from the
// result at that moment. With a frame left out its head is another object, and a later disable() masks only the current head.
JSC::JSValue asyncContextWithoutFrameOf(JSC::JSGlobalObject*, JSC::JSValue asyncContext, JSC::JSValue storage);

// `asyncContext` as a callback that is kept for later captures it: without the scheduling state of a task of `scheduler`.
// Field 1 of the realm's async context data is undefined until a task has a state, and the storage of the frames that
// hold one from then on (src/js/internal/scheduler.ts). A realm without such a task pays this one test.
ALWAYS_INLINE JSC::JSValue asyncContextWithoutSchedulingState(JSC::JSGlobalObject* globalObject, JSC::JSValue asyncContext)
{
    JSC::JSValue stateStorage = globalObject->m_asyncContextData.get()->getInternalField(1);
    if (stateStorage.isUndefined()) [[likely]]
        return asyncContext;
    return asyncContextWithoutFrameOf(globalObject, asyncContext, stateStorage);
}

}
