
#include "root.h"

#include <JavaScriptCore/BunFFI.h>
#include <JavaScriptCore/FFIConversions.h>
#include <JavaScriptCore/FFISignature.h>
#include <JavaScriptCore/FFIStubs.h>
#include <JavaScriptCore/FFIType.h>
#include <JavaScriptCore/FFIContext.h>
#include <JavaScriptCore/JSFFICallback.h>
#include <JavaScriptCore/JSFFIFunction.h>
#include <JavaScriptCore/JSArrayBuffer.h>
#include "GeneratedDomContext.h"
#include <JavaScriptCore/JSCJSValueInlines.h>
#include <JavaScriptCore/JSCast.h>
#include <JavaScriptCore/JSObject.h>
#include <wtf/HashSet.h>
#include <wtf/Lock.h>
#include <wtf/NeverDestroyed.h>
#include <wtf/text/MakeString.h>

#include "BunClientData.h"
#include "FFIPointerRoots.h"
#include "JSFFIFunction.h"
#include "ZigGlobalObject.h"
#include "headers-handwritten.h"

namespace Bun {
struct FFINonblockingCall;
}

#if defined(BUN_DISABLE_FFI)

static JSC::EncodedJSValue throwBuiltWithoutFFI(JSC::JSGlobalObject* globalObject)
{
    auto scope = DECLARE_THROW_SCOPE(JSC::getVM(globalObject));
    JSC::throwTypeError(globalObject, scope, "bun:ffi: this build of Bun does not call native functions"_s);
    return {};
}

extern "C" JSC::EncodedJSValue Bun__CreateJSCFFIFunction(Zig::GlobalObject* globalObject, const EncodedSlice*, const uint8_t*, unsigned, uint8_t, void*, JSC::EncodedJSValue)
{
    return throwBuiltWithoutFFI(globalObject);
}

extern "C" JSC::EncodedJSValue Bun__CreateJSCFFICallback(Zig::GlobalObject* globalObject, JSC::EncodedJSValue, const uint8_t*, unsigned, uint8_t, bool)
{
    return throwBuiltWithoutFFI(globalObject);
}

extern "C" void Bun__JSCFFICallbackClose(JSC::EncodedJSValue)
{
}

extern "C" uint64_t Bun__FFI__jsValueToSlotSlow(JSC::JSGlobalObject* globalObject, int32_t, bool* threw, JSC::EncodedJSValue)
{
    throwBuiltWithoutFFI(globalObject);
    *threw = true;
    return 0;
}

extern "C" JSC::EncodedJSValue Bun__CreateJSCFFINonblockingFunction(Zig::GlobalObject* globalObject, const EncodedSlice*, const uint8_t*, unsigned, uint8_t, void*, JSC::EncodedJSValue, Zig::FFIFunction)
{
    return throwBuiltWithoutFFI(globalObject);
}

// Nothing makes a nonblocking function in this build, so nothing calls one.
extern "C" JSC::EncodedJSValue Bun__FFINonblockingFunction__library(JSC::EncodedJSValue)
{
    RELEASE_ASSERT_NOT_REACHED();
}

extern "C" void Bun__FFINonblockingFunction__throwClosed(JSC::JSGlobalObject*, JSC::EncodedJSValue)
{
    RELEASE_ASSERT_NOT_REACHED();
}

extern "C" bool Bun__FFINonblockingCall__holdCallback(JSC::EncodedJSValue)
{
    RELEASE_ASSERT_NOT_REACHED();
}

extern "C" void Bun__FFINonblockingCall__releaseCallback(JSC::EncodedJSValue)
{
    RELEASE_ASSERT_NOT_REACHED();
}

extern "C" Bun::FFINonblockingCall* Bun__FFINonblockingCall__create(JSC::EncodedJSValue)
{
    RELEASE_ASSERT_NOT_REACHED();
}

extern "C" unsigned Bun__FFINonblockingCall__argumentCount(Bun::FFINonblockingCall*)
{
    RELEASE_ASSERT_NOT_REACHED();
}

extern "C" bool Bun__FFINonblockingCall__keepsArgument(Bun::FFINonblockingCall*, unsigned, JSC::EncodedJSValue)
{
    RELEASE_ASSERT_NOT_REACHED();
}

extern "C" JSC::EncodedJSValue Bun__FFINonblockingCall__bufferBehindArgument(JSC::JSGlobalObject*, Bun::FFINonblockingCall*, unsigned)
{
    RELEASE_ASSERT_NOT_REACHED();
}

extern "C" bool Bun__FFINonblockingCall__setArgument(JSC::JSGlobalObject*, Bun::FFINonblockingCall*, unsigned, JSC::EncodedJSValue)
{
    RELEASE_ASSERT_NOT_REACHED();
}

extern "C" bool Bun__FFINonblockingCall__prepare(JSC::JSGlobalObject*, Bun::FFINonblockingCall*)
{
    RELEASE_ASSERT_NOT_REACHED();
}

extern "C" void Bun__FFINonblockingCall__run(Bun::FFINonblockingCall*)
{
    RELEASE_ASSERT_NOT_REACHED();
}

extern "C" JSC::EncodedJSValue Bun__FFINonblockingCall__result(JSC::JSGlobalObject*, Bun::FFINonblockingCall*)
{
    RELEASE_ASSERT_NOT_REACHED();
}

extern "C" void Bun__FFINonblockingCall__destroy(Bun::FFINonblockingCall*)
{
    RELEASE_ASSERT_NOT_REACHED();
}

#else

static_assert(static_cast<uint8_t>(JSC::FFI::Type::Char) == 0, "FFI::Type tag drift");
static_assert(static_cast<uint8_t>(JSC::FFI::Type::Int64) == 7, "FFI::Type tag drift");
static_assert(static_cast<uint8_t>(JSC::FFI::Type::Uint64) == 8, "FFI::Type tag drift");
static_assert(static_cast<uint8_t>(JSC::FFI::Type::Pointer) == 12, "FFI::Type tag drift");
static_assert(static_cast<uint8_t>(JSC::FFI::Type::CString) == 14, "FFI::Type tag drift");
static_assert(static_cast<uint8_t>(JSC::FFI::Type::Int64Fast) == 15, "FFI::Type tag drift");
static_assert(static_cast<uint8_t>(JSC::FFI::Type::Uint64Fast) == 16, "FFI::Type tag drift");
static_assert(static_cast<uint8_t>(JSC::FFI::Type::Function) == 17, "FFI::Type tag drift");
static_assert(static_cast<uint8_t>(JSC::FFI::Type::JSValue) == 19, "FFI::Type tag drift");
static_assert(static_cast<uint8_t>(JSC::FFI::Type::Buffer) == 20, "FFI::Type tag drift");
static_assert(static_cast<uint8_t>(JSC::FFI::Type::BufferLength) == 21, "FFI::Type tag drift");
static_assert(JSC::FFI::numberOfTypes == 22, "FFI::Type has a type that src/runtime/ffi/abi_type.rs does not know");

extern "C" JSC::EncodedJSValue Bun__CreateJSCFFIFunction(
    Zig::GlobalObject* globalObject,
    const EncodedSlice* symbolName,
    const uint8_t* argTypes,
    unsigned argCount,
    uint8_t returnType,
    void* target,
    JSC::EncodedJSValue ownerValue)
{
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);

    Vector<JSC::FFI::Type, 8> arguments;
    arguments.reserveInitialCapacity(argCount);
    for (unsigned i = 0; i < argCount; ++i)
        arguments.append(static_cast<JSC::FFI::Type>(argTypes[i]));

    RefPtr<JSC::FFI::Signature> signature = JSC::FFI::Signature::tryCreate(arguments.span(), static_cast<JSC::FFI::Type>(returnType));
    if (!signature) {
        JSC::throwTypeError(globalObject, scope, "bun:ffi: unsupported signature"_s);
        RELEASE_AND_RETURN(scope, {});
    }

    JSC::JSObject* owner = JSC::JSValue::decode(ownerValue).getObject();

    WTF::String name = symbolName ? Zig::toStringCopy(*symbolName) : WTF::String();
    JSC::JSFFIFunction* function = JSC::JSFFIFunction::create(vm, globalObject, globalObject->ffiFunctionStructure(), signature.releaseNonNull(), target, name, owner, nullptr);
    RETURN_IF_EXCEPTION(scope, {});
    if (!function)
        RELEASE_AND_RETURN(scope, {});

    RELEASE_AND_RETURN(scope, JSC::JSValue::encode(function));
}

// Of this thread's VM. One that is collected without `close()` stays counted: what it is for may still call it.
static thread_local unsigned openThreadsafeCallbacks = 0;

// The entry addresses of the callbacks that are not threadsafe, of every VM. Such a callback takes the lock of its VM
// where it is called, and the JS thread of that VM holds the lock for as long as it lives. So a thread of the FFI pool that
// calls one waits forever, and a nonblocking call refuses an address that is here.
//
// The maker of callbacks puts an address in, or takes it out for a threadsafe callback. `close()` takes it out. The
// engine's own `close()` and a VM that ends leave an address behind. Such an address is in the memory of the JIT or in
// the table of entries, where only the next callback can get it, and the maker sees that one.
static Lock plainCallbackEntriesLock;

static HashSet<void*>& plainCallbackEntries() WTF_REQUIRES_LOCK(plainCallbackEntriesLock)
{
    static NeverDestroyed<HashSet<void*>> entries;
    return entries;
}

static bool isEntryOfPlainCallback(uint64_t address)
{
    auto* entry = reinterpret_cast<void*>(static_cast<uintptr_t>(address));
    if (!HashSet<void*>::isValidValue(entry))
        return false;
    Locker locker { plainCallbackEntriesLock };
    return plainCallbackEntries().contains(entry);
}

static void Bun__jscFFIThreadsafeDispatch(JSC::FFI::ThreadsafeInvocation& invocation)
{
    static_assert(sizeof(WebCore::ScriptExecutionContextIdentifier) <= sizeof(void*));
    auto contextId = static_cast<WebCore::ScriptExecutionContextIdentifier>(reinterpret_cast<uintptr_t>(invocation.embedderContext()));
    WebCore::ScriptExecutionContext::postTaskTo(contextId, [protectedInvocation = Ref { invocation }](WebCore::ScriptExecutionContext&) mutable { JSC::FFI::runThreadsafeInvocation(protectedInvocation.get()); });
}

extern "C" JSC::EncodedJSValue Bun__CreateJSCFFICallback(
    Zig::GlobalObject* globalObject,
    JSC::EncodedJSValue callableValue,
    const uint8_t* argTypes,
    unsigned argCount,
    uint8_t returnType,
    bool threadsafe)
{
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);

    if (threadsafe) {
        static std::once_flag registerDispatch;
        std::call_once(registerDispatch, [] {
            JSC::FFI::FFIContext::setThreadsafeDispatch(Bun__jscFFIThreadsafeDispatch);
        });
    }

    JSC::JSObject* callable = JSC::JSValue::decode(callableValue).getObject();
    if (!callable || !callable->isCallable()) [[unlikely]] {
        JSC::throwTypeError(globalObject, scope, "bun:ffi: JSCallback requires a function"_s);
        RELEASE_AND_RETURN(scope, {});
    }

    Vector<JSC::FFI::Type, 8> arguments;
    arguments.reserveInitialCapacity(argCount);
    for (unsigned i = 0; i < argCount; ++i)
        arguments.append(static_cast<JSC::FFI::Type>(argTypes[i]));

    RefPtr<JSC::FFI::Signature> signature = JSC::FFI::Signature::tryCreate(arguments.span(), static_cast<JSC::FFI::Type>(returnType));
    if (!signature) {
        JSC::throwTypeError(globalObject, scope, "bun:ffi: unsupported callback signature"_s);
        RELEASE_AND_RETURN(scope, {});
    }

    void* embedderContext = nullptr;
    if (threadsafe) {
        auto* scriptExecutionContext = globalObject->scriptExecutionContext();
        if (!scriptExecutionContext) [[unlikely]] {
            JSC::throwTypeError(globalObject, scope, "bun:ffi: no script execution context for a threadsafe JSCallback"_s);
            RELEASE_AND_RETURN(scope, {});
        }
        embedderContext = reinterpret_cast<void*>(static_cast<uintptr_t>(scriptExecutionContext->identifier()));
    }
    JSC::JSFFICallback* callback = JSC::FFI::createCallback(globalObject, signature.releaseNonNull(), callable, threadsafe, embedderContext);
    RETURN_IF_EXCEPTION(scope, {});
    if (!callback)
        RELEASE_AND_RETURN(scope, {});
    if (threadsafe)
        ++openThreadsafeCallbacks;
    {
        Locker locker { plainCallbackEntriesLock };
        if (threadsafe)
            plainCallbackEntries().remove(callback->nativeEntrypoint());
        else
            plainCallbackEntries().add(callback->nativeEntrypoint());
    }

    RELEASE_AND_RETURN(scope, JSC::JSValue::encode(callback));
}

extern "C" void Bun__JSCFFICallbackClose(JSC::EncodedJSValue callbackValue)
{
    if (auto* callback = dynamicDowncast<JSC::JSFFICallback>(JSC::JSValue::decode(callbackValue))) {
        if (callback->isThreadsafe() && !callback->isClosed())
            --openThreadsafeCallbacks;
        if (!callback->isThreadsafe() && !callback->isClosed()) {
            Locker locker { plainCallbackEntriesLock };
            plainCallbackEntries().remove(callback->nativeEntrypoint());
        }
        callback->close();
    }
}

// A call in flight holds each JSCallback that it was given as the engine holds one that a thread has entered: with its
// count of calls that are accepted and not made yet. Every `close()` asks that count, also the engine's own one. While it
// is not zero a closed callback keeps its entry, which no other callback can take, and a call of it does nothing.
// False for a value that is no open JSCallback.
extern "C" bool Bun__FFINonblockingCall__holdCallback(JSC::EncodedJSValue value)
{
    auto* callback = dynamicDowncast<JSC::JSFFICallback>(JSC::JSValue::decode(value));
    return callback && callback->tryBeginThreadsafeInvocation();
}

// On the JS thread, when the native function has returned.
extern "C" void Bun__FFINonblockingCall__releaseCallback(JSC::EncodedJSValue value)
{
    auto* callback = uncheckedDowncast<JSC::JSFFICallback>(JSC::JSValue::decode(value));
    if (callback->endThreadsafeInvocation())
        callback->unroot();
}

// Implements JSVALUE_TO_SLOT_SLOW in src/runtime/ffi/FFI.h. Converts a cc() wrapper's arguments the way dlopen() does.
extern "C" uint64_t Bun__FFI__jsValueToSlotSlow(JSC::JSGlobalObject* globalObject, int32_t abiType, bool* threw, JSC::EncodedJSValue encodedValue)
{
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto type = static_cast<JSC::FFI::Type>(abiType);
    JSC::JSValue value = JSC::JSValue::decode(encodedValue);

    // The wrapper already holds raw pointers into the buffers of earlier arguments, and JS could free those buffers.
    // writeSlotFromJSValue only runs JS to get `ptr` from an object, so read it here without running a getter.
    bool isPointer = type == JSC::FFI::Type::Pointer || type == JSC::FFI::Type::CString || type == JSC::FFI::Type::Function;
    if (auto* object = value.getObject(); isPointer && object && !object->inherits<JSC::JSArrayBuffer>() && !object->inherits<JSC::JSFFICallback>()) {
        value = object->getDirect(vm, JSC::Identifier::fromString(vm, "ptr"_s));
        if (!value || !(value.isNumber() || value.isBigInt())) {
            JSC::throwTypeError(globalObject, scope, makeString("bun:ffi cannot convert argument to '"_s, JSC::FFI::name(type), '\''));
            *threw = true;
            return 0;
        }
    }

    uint64_t slot = 0;
    // Nothing could free a transcoded `cstring` after the call, so pass a null arena, which makes a JS string throw.
    JSC::FFI::writeSlotFromJSValue(globalObject, globalObject->ffiContext(), type, value, slot, nullptr);
    if (scope.exception()) [[unlikely]] {
        *threw = true;
        return 0;
    }
    return slot;
}

// What `nonblocking: true` makes in place of a JSC::JSFFIFunction. The function has no machine code of its own: `call`,
// which is Bun__FFI__callNonblocking of src/runtime/ffi/nonblocking.rs, finds the signature in `dataPtr` and the
// native function in `symbolFromDynamicLibrary`, and the library that has to stay loaded under a private name.
extern "C" JSC::EncodedJSValue Bun__CreateJSCFFINonblockingFunction(
    Zig::GlobalObject* globalObject,
    const EncodedSlice* symbolName,
    const uint8_t* argTypes,
    unsigned argCount,
    uint8_t returnType,
    void* target,
    JSC::EncodedJSValue ownerValue,
    Zig::FFIFunction call)
{
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);

    Vector<JSC::FFI::Type, 8> arguments;
    arguments.reserveInitialCapacity(argCount);
    for (unsigned i = 0; i < argCount; ++i)
        arguments.append(static_cast<JSC::FFI::Type>(argTypes[i]));

    RefPtr<JSC::FFI::Signature> signature = JSC::FFI::Signature::tryCreate(arguments.span(), static_cast<JSC::FFI::Type>(returnType));
    if (!signature) {
        JSC::throwTypeError(globalObject, scope, "bun:ffi: unsupported signature"_s);
        RELEASE_AND_RETURN(scope, {});
    }

    // What JSC::JSFFIFunction::create() refuses.
    if (JSC::FFI::codeSource() == JSC::FFI::CodeSource::None) [[unlikely]] {
        JSC::throwTypeError(globalObject, scope, "bun:ffi requires the JIT"_s);
        RELEASE_AND_RETURN(scope, {});
    }
#if ENABLE(JIT_CAGE) || !(CPU(X86_64) || CPU(ARM64))
    JSC::throwTypeError(globalObject, scope, "bun:ffi is not supported on this architecture"_s);
    RELEASE_AND_RETURN(scope, {});
#else
    JSC::JSValue address = JSC::FFI::pointerToJSValue(globalObject, reinterpret_cast<uint64_t>(target));
    RETURN_IF_EXCEPTION(scope, {});

    WTF::String name = symbolName ? Zig::toStringCopy(*symbolName) : WTF::String();
    auto* function = Zig::JSFFIFunction::create(vm, globalObject, argCount, name, call, JSC::NoIntrinsic);
    // The cell has no destructor, so the reference is never given back. The registry of signatures keeps each one
    // until the process ends anyway.
    function->dataPtr = &signature.releaseNonNull().leakRef();
    function->symbolFromDynamicLibrary = target;

    // The two own properties of a JSC::JSFFIFunction, with its attributes.
    static constexpr unsigned attributes = JSC::PropertyAttribute::ReadOnly | JSC::PropertyAttribute::DontEnum | JSC::PropertyAttribute::DontDelete;
    function->putDirect(vm, JSC::Identifier::fromString(vm, "ptr"_s), address, attributes);
    function->putDirect(vm, JSC::Identifier::fromString(vm, "native"_s), function, attributes);
    if (JSC::JSObject* owner = JSC::JSValue::decode(ownerValue).getObject())
        function->putDirect(vm, WebCore::builtinNames(vm).dataPrivateName(), owner, attributes);

    RELEASE_AND_RETURN(scope, JSC::JSValue::encode(function));
#endif
}

static Zig::JSFFIFunction* nonblockingFunction(JSC::EncodedJSValue calleeValue)
{
    // Bun__FFI__callNonblocking is the host function of nothing else.
    return uncheckedDowncast<Zig::JSFFIFunction>(JSC::JSValue::decode(calleeValue));
}

// The library that made the function, or undefined for a function of CFunction().
extern "C" JSC::EncodedJSValue Bun__FFINonblockingFunction__library(JSC::EncodedJSValue calleeValue)
{
    auto* function = nonblockingFunction(calleeValue);
    auto& vm = function->vm();
    JSC::JSValue library = function->getDirect(vm, WebCore::builtinNames(vm).dataPrivateName());
    return JSC::JSValue::encode(library ? library : JSC::jsUndefined());
}

// The error of a function of a closed cc() library (JSFFIFunction.cpp).
extern "C" void Bun__FFINonblockingFunction__throwClosed(JSC::JSGlobalObject* globalObject, JSC::EncodedJSValue calleeValue)
{
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSC::throwTypeError(globalObject, scope, makeString("bun:ffi: cannot call '"_s, nonblockingFunction(calleeValue)->name(vm), "' because its library was closed"_s));
}

namespace Bun {

// One call of a nonblocking function. The JS thread converts the arguments into it, a thread of the FFI pool runs
// the native function on it, and the JS thread reads the result from it. It holds nothing of the VM.
struct FFINonblockingCall {
    WTF_MAKE_STRUCT_TZONE_ALLOCATED(FFINonblockingCall);

    FFINonblockingCall(JSC::FFI::Signature& signature, void* target)
        : signature(signature)
        , target(target)
        , slots(FillWith {}, signature.slotCount(), 0)
    {
        arena.enter();
    }

    Ref<JSC::FFI::Signature> signature;
    void* target;
    // One of the two, as in ffiCall() of JavaScriptCore.
    const JSC::FFI::Stubs* stubs { nullptr };
    JSC::FFI::InvokeThunkFunction thunk { nullptr };
    // The bytes of the JS strings that were passed for `cstring` arguments. The arena of the global object frees
    // what a call allocated when the host function returns, which is before this call runs.
    JSC::FFI::StringArena arena;
    // The arguments, then the result.
    Vector<uint64_t, 9> slots;
    // A `cstring` result.
    WTF::String text;
};

}

// The native function of a nonblocking call runs when the host function has returned. So what an argument leads to has to
// be kept until then: memory, a callback, a JS value. A blocking call keeps nothing, because nothing else runs under it.
// Without a default: a type that the engine gets later does not compile here.
static bool leadsToWhatIsKept(JSC::FFI::Type type)
{
    switch (type) {
    case JSC::FFI::Type::Pointer:
    case JSC::FFI::Type::CString:
    case JSC::FFI::Type::Function:
    case JSC::FFI::Type::Buffer:
    case JSC::FFI::Type::JSValue:
        return true;
    case JSC::FFI::Type::Char:
    case JSC::FFI::Type::Int8:
    case JSC::FFI::Type::Uint8:
    case JSC::FFI::Type::Int16:
    case JSC::FFI::Type::Uint16:
    case JSC::FFI::Type::Int32:
    case JSC::FFI::Type::Uint32:
    case JSC::FFI::Type::Int64:
    case JSC::FFI::Type::Uint64:
    case JSC::FFI::Type::Double:
    case JSC::FFI::Type::Float:
    case JSC::FFI::Type::Bool:
    case JSC::FFI::Type::Void:
    case JSC::FFI::Type::Int64Fast:
    case JSC::FFI::Type::Uint64Fast:
    case JSC::FFI::Type::RESERVED_WasNapiEnv:
    case JSC::FFI::Type::BufferLength:
        return false;
    }
    RELEASE_ASSERT_NOT_REACHED();
}

// The types whose slot can be the address of a callback: the pointers, and the integers that are as wide as one.
static bool canBeAddressOfCallback(JSC::FFI::Type type)
{
    switch (type) {
    case JSC::FFI::Type::Pointer:
    case JSC::FFI::Type::CString:
    case JSC::FFI::Type::Function:
    case JSC::FFI::Type::Int64:
    case JSC::FFI::Type::Uint64:
    case JSC::FFI::Type::Int64Fast:
    case JSC::FFI::Type::Uint64Fast:
        return true;
    case JSC::FFI::Type::Char:
    case JSC::FFI::Type::Int8:
    case JSC::FFI::Type::Uint8:
    case JSC::FFI::Type::Int16:
    case JSC::FFI::Type::Uint16:
    case JSC::FFI::Type::Int32:
    case JSC::FFI::Type::Uint32:
    case JSC::FFI::Type::Double:
    case JSC::FFI::Type::Float:
    case JSC::FFI::Type::Bool:
    case JSC::FFI::Type::Void:
    case JSC::FFI::Type::RESERVED_WasNapiEnv:
    case JSC::FFI::Type::JSValue:
    case JSC::FFI::Type::Buffer:
    case JSC::FFI::Type::BufferLength:
        return false;
    }
    RELEASE_ASSERT_NOT_REACHED();
}

// The results that jsValueFromSlot() reads from memory of the native code, which can be gone when the JS thread comes
// to the result.
static bool isReadFromNativeMemory(JSC::FFI::Type type)
{
    switch (type) {
    case JSC::FFI::Type::CString:
        return true;
    case JSC::FFI::Type::Char:
    case JSC::FFI::Type::Int8:
    case JSC::FFI::Type::Uint8:
    case JSC::FFI::Type::Int16:
    case JSC::FFI::Type::Uint16:
    case JSC::FFI::Type::Int32:
    case JSC::FFI::Type::Uint32:
    case JSC::FFI::Type::Int64:
    case JSC::FFI::Type::Uint64:
    case JSC::FFI::Type::Double:
    case JSC::FFI::Type::Float:
    case JSC::FFI::Type::Bool:
    case JSC::FFI::Type::Pointer:
    case JSC::FFI::Type::Void:
    case JSC::FFI::Type::Int64Fast:
    case JSC::FFI::Type::Uint64Fast:
    case JSC::FFI::Type::Function:
    case JSC::FFI::Type::RESERVED_WasNapiEnv:
    case JSC::FFI::Type::JSValue:
    case JSC::FFI::Type::Buffer:
    case JSC::FFI::Type::BufferLength:
        return false;
    }
    RELEASE_ASSERT_NOT_REACHED();
}

static void throwNeedsThreadsafeCallback(JSC::JSGlobalObject* globalObject, JSC::ThrowScope& scope)
{
    JSC::throwTypeError(globalObject, scope, "bun:ffi: a nonblocking function runs on another thread, so a JSCallback that is passed to it needs \"threadsafe: true\""_s);
}

extern "C" Bun::FFINonblockingCall* Bun__FFINonblockingCall__create(JSC::EncodedJSValue calleeValue)
{
    auto* function = nonblockingFunction(calleeValue);
    return new Bun::FFINonblockingCall(*static_cast<JSC::FFI::Signature*>(function->dataPtr), function->symbolFromDynamicLibrary);
}

extern "C" unsigned Bun__FFINonblockingCall__argumentCount(Bun::FFINonblockingCall* call)
{
    return call->signature->argumentCount();
}

// True if the caller has to keep `value` until the native function has returned. Of what a pointer can be, a number has
// nothing to keep, and the record has a copy of a text.
extern "C" bool Bun__FFINonblockingCall__keepsArgument(Bun::FFINonblockingCall* call, unsigned index, JSC::EncodedJSValue encodedValue)
{
    auto type = call->signature->argumentType(index);
    JSC::JSValue value = JSC::JSValue::decode(encodedValue);
    return leadsToWhatIsKept(type) && (type == JSC::FFI::Type::JSValue ? value.isCell() : value.isObject());
}

// Converts as a blocking call does (writeSlotFromJSValue). False with an exception for a value that the type refuses.
extern "C" bool Bun__FFINonblockingCall__setArgument(JSC::JSGlobalObject* globalObject, Bun::FFINonblockingCall* call, unsigned index, JSC::EncodedJSValue encodedValue)
{
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);

    auto type = call->signature->argumentType(index);
    JSC::FFI::writeSlotFromJSValue(globalObject, globalObject->ffiContext(), type, JSC::JSValue::decode(encodedValue), call->slots[index], &call->arena);
    RETURN_IF_EXCEPTION(scope, false);

    // The native function would call it on the thread of this call. The address says what the callback is, however it
    // was passed: as the JSCallback, as its `ptr`, as a BigInt, or in an object with a `ptr`.
    if (canBeAddressOfCallback(type) && isEntryOfPlainCallback(call->slots[index])) [[unlikely]] {
        throwNeedsThreadsafeCallback(globalObject, scope);
        return false;
    }
    return true;
}

// The buffer whose address `ptr()` returned for the argument, if the function that called `ptr()` still runs, or the empty
// value. FFIPointerRoots keeps such a buffer only until that function returns, which is before this call does.
extern "C" JSC::EncodedJSValue Bun__FFINonblockingCall__bufferBehindArgument(JSC::JSGlobalObject* globalObject, Bun::FFINonblockingCall* call, unsigned index)
{
    auto type = call->signature->argumentType(index);
    auto* roots = WebCore::clientData(JSC::getVM(globalObject))->ffiPointerRootsIfMade();
    if (!roots || (type != JSC::FFI::Type::Pointer && type != JSC::FFI::Type::CString))
        return {};
    JSC::JSCell* buffer = roots->bufferAt(reinterpret_cast<const void*>(static_cast<uintptr_t>(call->slots[index])));
    return buffer ? JSC::JSValue::encode(buffer) : JSC::EncodedJSValue {};
}

// Finds the code that enters the native function, on the JS thread, which is where JavaScriptCore compiles it.
extern "C" bool Bun__FFINonblockingCall__prepare(JSC::JSGlobalObject* globalObject, Bun::FFINonblockingCall* call)
{
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);

    // A function of CFunction() or linkSymbols() over the `ptr` of a callback.
    if (isEntryOfPlainCallback(reinterpret_cast<uintptr_t>(call->target))) [[unlikely]] {
        JSC::throwTypeError(globalObject, scope, "bun:ffi: a nonblocking function runs on another thread, so a JSCallback that it is made over needs \"threadsafe: true\""_s);
        return false;
    }

    // The rest is ffiCall() of JavaScriptCore (FFICallHost.cpp), which knows these sources of code. Without a default: one
    // that the engine gets later does not compile here, and is to be entered below as ffiCall() enters it.
    switch (JSC::FFI::codeSource()) {
    case JSC::FFI::CodeSource::None:
    case JSC::FFI::CodeSource::JIT:
    case JSC::FFI::CodeSource::Stubs:
        break;
    }

    call->stubs = JSC::FFI::Stubs::current();
    if (call->stubs)
        return true;
    auto thunk = call->signature->invokeThunk();
    if (!thunk) [[unlikely]] {
        JSC::throwOutOfMemoryError(globalObject, scope, "bun:ffi failed to allocate executable memory for the invoke thunk"_s);
        return false;
    }
    call->thunk = thunk.taggedPtr<JSC::FFI::InvokeThunkFunction>();
    return true;
}

// On a thread of the FFI pool.
extern "C" void Bun__FFINonblockingCall__run(Bun::FFINonblockingCall* call)
{
    uint64_t* slots = call->slots.mutableSpan().data();
    if (call->stubs)
        JSC::FFI::invokeThroughStub(call->stubs->invoke(), call->signature.get(), call->target, slots);
    else
        call->thunk(call->target, slots);

    // A blocking call reads the text before anything else runs. The JS thread reads the result of this call later,
    // when the native code may have freed or overwritten the text.
    if (isReadFromNativeMemory(call->signature->returnType())) {
        if (auto* text = reinterpret_cast<const char*>(static_cast<uintptr_t>(call->slots.last())))
            call->text = JSC::FFI::stringFromCString(text);
    }
}

extern "C" JSC::EncodedJSValue Bun__FFINonblockingCall__result(JSC::JSGlobalObject* globalObject, Bun::FFINonblockingCall* call)
{
    auto& vm = JSC::getVM(globalObject);
    auto scope = DECLARE_THROW_SCOPE(vm);

    auto type = call->signature->returnType();
    if (isReadFromNativeMemory(type)) {
        if (call->text.isNull())
            return JSC::JSValue::encode(JSC::jsNull());
        RELEASE_AND_RETURN(scope, JSC::JSValue::encode(JSC::jsString(vm, WTF::move(call->text))));
    }
    RELEASE_AND_RETURN(scope, JSC::JSValue::encode(JSC::FFI::jsValueFromSlot(globalObject, globalObject->ffiContext(), type, call->slots.last())));
}

extern "C" void Bun__FFINonblockingCall__destroy(Bun::FFINonblockingCall* call)
{
    delete call;
}

#endif // defined(BUN_DISABLE_FFI)

// Another thread can call one at any time, and none of them keeps the event loop alive.
extern "C" [[ZIG_EXPORT(nothrow)]] bool Bun__FFI__hasThreadsafeCallbacks()
{
#if defined(BUN_DISABLE_FFI)
    return false;
#else
    return openThreadsafeCallbacks;
#endif
}

extern "C" void Bun__FFI__throwIfDisabled(JSC::JSGlobalObject* globalObject)
{
#if defined(BUN_DISABLE_FFI)
    throwBuiltWithoutFFI(globalObject);
#else
    UNUSED_PARAM(globalObject);
#endif
}
