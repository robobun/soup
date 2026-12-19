#include "root.h"

#include "WebSocketStreamBinding.h"

#include "GeneratedDOMException.h"
#include "GeneratedEventTarget.h"
#include "GeneratedWebSocket.h"
#include "ZigGlobalObject.h"
#include "node/NodeTimers.h"
#include "streams/JSReadableStream.h"
#include "streams/JSReadableStreamDefaultController.h"
#include "streams/JSWritableStream.h"
#include "streams/JSWritableStreamDefaultController.h"

#include <JavaScriptCore/JSFunction.h>
#include <JavaScriptCore/ObjectConstructor.h>

namespace Bun {

using namespace JSC;

// The classes that src/js/internal/websocket_stream.ts is built on. The module loads when a program
// first reads `WebSocketStream` or `WebSocketError`, and that can be while a test library has its
// own classes of these names on the global object (happy-dom's registrator). These are the ones of
// the realm.
JSC::JSValue createWebSocketStreamBinding(Zig::GlobalObject* globalObject)
{
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);

    auto* binding = constructEmptyArray(globalObject, nullptr, 8);
    RETURN_IF_EXCEPTION(scope, {});
    binding->putDirectIndex(globalObject, 0, Bindgen::Generated::JSDOMException::getConstructor(vm, globalObject));
    RETURN_IF_EXCEPTION(scope, {});
    binding->putDirectIndex(globalObject, 1, Bindgen::Generated::JSWebSocket::getConstructor(vm, globalObject));
    RETURN_IF_EXCEPTION(scope, {});
    binding->putDirectIndex(globalObject, 2, Bindgen::Generated::JSAbortSignal::getConstructor(vm, globalObject));
    RETURN_IF_EXCEPTION(scope, {});
    binding->putDirectIndex(globalObject, 3, WebCore::JSReadableStream::getConstructor(vm, globalObject));
    RETURN_IF_EXCEPTION(scope, {});
    binding->putDirectIndex(globalObject, 4, WebCore::JSWritableStream::getConstructor(vm, globalObject));
    RETURN_IF_EXCEPTION(scope, {});
    binding->putDirectIndex(globalObject, 5, WebCore::JSReadableStreamDefaultController::getConstructor(vm, globalObject));
    RETURN_IF_EXCEPTION(scope, {});
    binding->putDirectIndex(globalObject, 6, WebCore::JSWritableStreamDefaultController::getConstructor(vm, globalObject));
    RETURN_IF_EXCEPTION(scope, {});
    // A task of its own, whatever a fake clock has put in the place of the global setImmediate().
    binding->putDirectIndex(globalObject, 7, JSFunction::create(vm, globalObject, 1, "setImmediate"_s, functionSetImmediate, ImplementationVisibility::Public));
    RETURN_IF_EXCEPTION(scope, {});

    return binding;
}

}
