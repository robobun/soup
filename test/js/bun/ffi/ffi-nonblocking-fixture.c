// The native side of the `nonblocking` tests of ffi.test.js.
//
// A gate is an int32 that the caller owns. A function that waits at a gate returns once the caller has written 1 to it.
// So a test decides when a call ends, and no test waits for a clock.
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#ifdef _WIN32
#include <windows.h>
#define FFI_EXPORT __declspec(dllexport)
static uint64_t this_thread(void) { return (uint64_t)GetCurrentThreadId(); }
static void doze(void) { Sleep(1); }
#else
#include <pthread.h>
#include <time.h>
#define FFI_EXPORT __attribute__((visibility("default")))
static uint64_t this_thread(void) { return (uint64_t)(uintptr_t)pthread_self(); }
static void doze(void) {
  struct timespec interval = {0, 200000};
  nanosleep(&interval, NULL);
}
#endif

// Dozes between two looks at the gate, so that many threads that wait leave the processors to the test.
static void wait_at(int32_t *gate) {
  while (!__atomic_load_n(gate, __ATOMIC_SEQ_CST)) doze();
}

FFI_EXPORT uint64_t nb_thread(void) { return this_thread(); }

FFI_EXPORT int32_t nb_add(int32_t a, int32_t b) { return a + b; }

// Writes one byte in every 4096 of `megabytes` megabytes of the stack of its thread, and returns how many it wrote.
FFI_EXPORT int32_t nb_burn(int32_t megabytes) {
  size_t length = (size_t)megabytes << 20;
  volatile char stack[length];
  int32_t written = 0;
  for (size_t at = 0; at < length; at += 4096) stack[at] = 1;
  for (size_t at = 0; at < length; at += 4096) written += stack[at];
  return written;
}

FFI_EXPORT int32_t nb_add_at_gate(int32_t *gate, int32_t a, int32_t b) {
  wait_at(gate);
  return a + b;
}

// Writes 1 to `entered` when the call runs, waits at the gate, and then writes `byte` over `out`.
FFI_EXPORT void nb_fill_at_gate(int32_t *gate, int32_t *entered, uint8_t *out, uint64_t length, uint8_t byte) {
  __atomic_store_n(entered, 1, __ATOMIC_SEQ_CST);
  wait_at(gate);
  memset(out, byte, (size_t)length);
}

// Until the gate opens, writes ASCII over `bytes` and then sequences of four bytes of UTF-8, again and again. So a text
// of these bytes has another length each time.
FFI_EXPORT void nb_rewrite_at_gate(int32_t *gate, int32_t *entered, uint8_t *bytes, uint64_t length) {
  static const uint8_t four_bytes[4] = {0xF0, 0x9F, 0x98, 0x80};
  __atomic_store_n(entered, 1, __ATOMIC_SEQ_CST);
  while (!__atomic_load_n(gate, __ATOMIC_SEQ_CST)) {
    memset(bytes, 'a', (size_t)length);
    for (uint64_t at = 0; at + 4 <= length; at += 4) memcpy(bytes + at, four_bytes, 4);
  }
}

FFI_EXPORT uint64_t nb_strlen_at_gate(int32_t *gate, const char *text) {
  wait_at(gate);
  return (uint64_t)strlen(text);
}

FFI_EXPORT const char *nb_greeting(void) { return "hello from another thread"; }

FFI_EXPORT const char *nb_no_text(void) { return NULL; }

#ifdef FFI_FIXTURE_WITH_SCRATCH
// Returns `text` in storage of the calling thread, which the next call on that thread overwrites, as strerror() does.
// Only the copy that its test compiles has this function. A system may never unload a library that has storage of
// threads, and other tests are about the unloading of this library.
FFI_EXPORT const char *nb_text_in_scratch(const char *text) {
  static _Thread_local char scratch[64];
  strncpy(scratch, text, sizeof scratch - 1);
  return scratch;
}
#endif

FFI_EXPORT void nb_nothing(void) {}

FFI_EXPORT void nb_call_with(void (*callback)(int32_t), int32_t value) { callback(value); }

FFI_EXPORT void nb_call_at_gate(int32_t *gate, void (*callback)(int32_t), int32_t value) {
  wait_at(gate);
  callback(value);
}

// Calls `callback` with 0, 1 and so on up to `n - 1`, and returns at once after the last call.
FFI_EXPORT void nb_call_n(void (*callback)(int32_t), int32_t n) {
  for (int32_t value = 0; value < n; value++) callback(value);
}

// Never returns.
FFI_EXPORT void nb_forever(int32_t *entered) {
  __atomic_store_n(entered, 1, __ATOMIC_SEQ_CST);
  for (;;) doze();
}
