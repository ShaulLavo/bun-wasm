// QuickJS stack guard trace glue, a diagnostic variant (docs/bun-patches/quickjs-stack-guard-trace.md).
//
// scripts/build-engine-quickjs.sh links this object into the QuickJS side with `--wrap` for the core
// imports bun_core_dispatch, bun_core_idle, bun_core_poll and bun_core_exit, and for JS_NewRuntime and
// JS_FreeRuntime. The Rust engine is compiled exactly as before: only the targets of those calls
// change, so no Rust function's code, locals or shadow-stack reservation moves.
//
// Opt-in: BUN_WASM_QUICKJS_STACK_GUARD_TRACE is exactly "1" when the runtime is created, before any
// JavaScript runs. The engine records each refusal at its guard (quickjs.c); this file writes the
// waiting records to stderr, one `[bunwasm-stack-guard] {json}` line each, before the side crosses to
// the core. Every drain ends with a `checkpoint` record and a direct exit with an `end` record:
//
//   start       {"record":"start","version":1,"enabled":true}
//   event       one engine event: kind, refusal sequence, guard site, budgets, live frames
//   checkpoint  {"record":"checkpoint","valid":...,"invalid":[...],"records":N,"sequence":...}
//   end         the same, with "boundary":"direct-exit" and the exit code
//
// A reader trusts a stream only if it has an enabled start record, ends with a valid checkpoint or end
// record, and the process ended normally: every normal ending (completion's final flush, the exit
// native, an uncaught error's exit) crosses a wrapped import after the last JavaScript ran, so a
// refusal can never follow the last drain unseen.
//
// The drain runs out of line and returns before the real import is called, so its buffers are never
// on the stack while the core reenters JavaScript. It calls no JavaScript, never touches the pending
// exception, allocates nothing and restores errno. A failed or stalled write is a sticky invalid bit;
// after one, only checkpoint and end records are attempted, each on a fresh line.
#include <errno.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "quickjs.h"

#define TRACE_VARIABLE "BUN_WASM_QUICKJS_STACK_GUARD_TRACE"
#define PREFIX "[bunwasm-stack-guard] "
/* Invalid bits this glue adds above the engine's JS_BUNWASM_GUARD_INVALID_*. */
#define INVALID_OUTPUT (1u << 16)
#define INVALID_READOUT (1u << 17)
#define INVALID_START (1u << 18)
#define INVALID_LINE (1u << 19)
#define INVALID_RECORDS (1u << 20)
/* Writes that make no progress, or are interrupted, this many times in a row fail. */
#define MAX_STALLS 8
/* One record; the longest event is about 1.6 KiB with every name escaped. */
#define LINE_BYTES 2048

typedef ssize_t (*guard_sink)(int fd, const void *bytes, size_t length);

#ifdef JS_BUNWASM_GUARD_TEST
/* Host controls inject short, interrupted and failing writes. */
static guard_sink test_sink;
#define SINK_WRITE(fd, bytes, length) (test_sink ? test_sink(fd, bytes, length) : write(fd, bytes, length))
#else
/* A direct call: taking write's address would add an import to the side. */
#define SINK_WRITE write
#endif

static struct {
    JSRuntime *runtime; /* the traced runtime; NULL when off, failed or freed */
    bool requested;     /* a start was attempted on this side */
    bool draining;
    uint32_t invalid;   /* this glue's sticky bits */
    uint32_t reported_invalid; /* glue bits included in a fully written marker */
    uint32_t records;   /* records written completely */
    JSBunwasmGuardStatus status; /* the engine's status at the last take */
} trace;

static const struct {
    uint32_t bit;
    const char *name;
} invalid_names[] = {
    { JS_BUNWASM_GUARD_INVALID_EVENT_LOSS, "event-loss" },
    { JS_BUNWASM_GUARD_INVALID_IDENTITY_CAP, "identity-cap" },
    { JS_BUNWASM_GUARD_INVALID_READ_CAP, "read-cap" },
    { JS_BUNWASM_GUARD_INVALID_CAPTURE, "capture" },
    { JS_BUNWASM_GUARD_INVALID_UNKNOWN_FRAME, "unknown-frame" },
    { JS_BUNWASM_GUARD_INVALID_WALK_TRUNCATED, "walk-truncated" },
    { JS_BUNWASM_GUARD_INVALID_COUNTER, "counter" },
    { INVALID_OUTPUT, "output" },
    { INVALID_READOUT, "readout" },
    { INVALID_START, "start" },
    { INVALID_LINE, "line-overflow" },
    { INVALID_RECORDS, "record-count" },
};

/* A fixed buffer for one record; overflow is reported, never a reallocation. */
typedef struct {
    char bytes[LINE_BYTES];
    size_t length;
    bool overflow;
    bool terminal; /* a checkpoint or end record, attempted even after an output failure */
} guard_line;

static void line_printf(guard_line *line, const char *format, ...)
{
    va_list args;
    size_t room = LINE_BYTES - line->length;
    int written;

    va_start(args, format);
    written = vsnprintf(line->bytes + line->length, room, format, args);
    va_end(args);
    if (written < 0 || (size_t)written >= room) {
        line->overflow = true;
        return;
    }
    line->length += (size_t)written;
}

/* A NUL-terminated printable-ASCII copy from the engine, as a JSON string. */
static bool line_ascii(guard_line *line, const char *chars, size_t size)
{
    const char *end = memchr(chars, 0, size);
    const char *c;

    if (!end)
        return false;
    line_printf(line, "\"");
    for (c = chars; c < end; c++) {
        if (*c < 0x20 || *c > 0x7e)
            return false;
        line_printf(line, *c == '"' || *c == '\\' ? "\\%c" : "%c", *c);
    }
    line_printf(line, "\"");
    return true;
}

static void line_invalid(guard_line *line, uint32_t invalid)
{
    uint32_t known = 0;
    const char *separator = "";
    size_t i;

    line_printf(line, "[");
    for (i = 0; i < sizeof(invalid_names) / sizeof(invalid_names[0]); i++) {
        known |= invalid_names[i].bit;
        if (!(invalid & invalid_names[i].bit))
            continue;
        line_printf(line, "%s\"%s\"", separator, invalid_names[i].name);
        separator = ",";
    }
    if (invalid & ~known)
        line_printf(line, "%s\"unknown-%#x\"", separator, invalid & ~known);
    line_printf(line, "]");
}

/* Writes every byte, retrying short and interrupted writes. Fails on an error, an impossible
   count, or MAX_STALLS writes in a row without progress. */
static bool write_all(const char *bytes, size_t length)
{
    unsigned stalls = 0;
    ssize_t n;

    while (length) {
        if (stalls == MAX_STALLS)
            return false;
        n = SINK_WRITE(2, bytes, length);
        if ((n < 0 && errno == EINTR) || n == 0) {
            stalls++;
            continue;
        }
        if (n < 0 || (size_t)n > length)
            return false;
        bytes += n;
        length -= (size_t)n;
        stalls = 0;
    }
    return true;
}

/* Writes one record or latches the output bit. errno is left as it was. */
static void emit(const guard_line *line)
{
    int saved = errno;
    bool resume = trace.invalid & INVALID_OUTPUT;
    bool written;

    if (line->overflow) {
        trace.invalid |= INVALID_LINE;
        return;
    }
    if (resume && !line->terminal)
        return;
    if (trace.records == UINT32_MAX ||
        (!line->terminal && trace.records == UINT32_MAX - 1)) {
        trace.invalid |= INVALID_RECORDS;
        return;
    }
    written = (!resume || write_all("\n", 1)) && write_all(PREFIX, sizeof(PREFIX) - 1) &&
        write_all(line->bytes, line->length) && write_all("\n", 1);
    errno = saved;
    if (!written) {
        trace.invalid |= INVALID_OUTPUT;
        return;
    }
    trace.records++;
}

static const char *event_kind(uint32_t kind)
{
    switch (kind) {
    case JS_BUNWASM_GUARD_THROW: return "throw";
    case JS_BUNWASM_GUARD_FORMAT_THROW: return "format-throw";
    case JS_BUNWASM_GUARD_STACK_READ: return "stack-read";
    default: return NULL;
    }
}

static const char *frame_kind(uint32_t kind)
{
    switch (kind) {
    case JS_BUNWASM_FRAME_NATIVE: return "native";
    case JS_BUNWASM_FRAME_FROM_C: return "from-c";
    case JS_BUNWASM_FRAME_INLINE: return "inline";
    case JS_BUNWASM_FRAME_COROUTINE: return "coroutine";
    default: return NULL;
    }
}

static bool encode_frame(guard_line *line, const JSBunwasmGuardFrame *frame, bool comma)
{
    const char *kind = frame_kind(frame->kind);

    if (!kind)
        return false;
    line_printf(line, "%s{\"kind\":\"%s\",\"name\":", comma ? "," : "", kind);
    if (!line_ascii(line, frame->name, sizeof(frame->name)))
        return false;
    line_printf(line, ",\"file\":");
    if (!line_ascii(line, frame->file, sizeof(frame->file)))
        return false;
    line_printf(line, ",\"line\":%d,\"column\":%d}", (int)frame->line, (int)frame->column);
    return true;
}

/* Validates the discriminants once, here, and encodes one event. False for a record the engine
   could not have written. */
static bool encode_event(guard_line *line, const JSBunwasmGuardEvent *e)
{
    const char *kind = event_kind(e->kind);
    int shown = 0, i;

    if (!kind || e->live[0] > 1)
        return false;
    line_printf(line,
        "{\"record\":\"event\",\"kind\":\"%s\",\"sequence\":%u,\"site\":%u,\"observerNativeUsed\":%u,"
        "\"nativeBudget\":%u,\"frameLive\":%u,\"frameCommitted\":%u,\"frameLimit\":%u,"
        "\"live\":{\"native\":%u,\"fromC\":%u,\"inline\":%u,\"coroutine\":%u,\"truncated\":%u},\"newest\":[",
        kind, e->sequence, e->site, e->observer_native_used, e->native_budget, e->frame_live,
        e->frame_committed, e->frame_limit, e->live[1], e->live[2], e->live[3], e->live[4], e->live[0]);
    while (shown < JS_BUNWASM_GUARD_FRAMES && e->newest[shown].kind)
        shown++;
    for (i = shown; i < JS_BUNWASM_GUARD_FRAMES; i++) {
        if (e->newest[i].kind)
            return false;
    }
    for (i = 0; i < shown; i++) {
        if (!encode_frame(line, &e->newest[i], i != 0))
            return false;
    }
    line_printf(line, "]}");
    return true;
}

static void emit_event(const JSBunwasmGuardEvent *event)
{
    guard_line line = { .length = 0 };

    if (!encode_event(&line, event)) {
        trace.invalid |= INVALID_READOUT;
        return;
    }
    emit(&line);
}

/* A checkpoint, or with a boundary the end record, with every count a reader checks. */
static void emit_marker(const char *boundary, int code)
{
    guard_line line = { .length = 0, .terminal = true };
    if (trace.records >= UINT32_MAX - 1)
        trace.invalid |= INVALID_RECORDS;
    uint32_t invalid = trace.invalid | trace.status.invalid;
    uint32_t glue_invalid = trace.invalid;
    uint32_t before = trace.records;

    if (boundary)
        line_printf(&line, "{\"record\":\"end\",\"boundary\":\"%s\",\"code\":%d,", boundary, code);
    else
        line_printf(&line, "{\"record\":\"checkpoint\",");
    line_printf(&line, "\"valid\":%s,\"invalid\":", invalid ? "false" : "true");
    line_invalid(&line, invalid);
    /* records counts the records before this one. */
    line_printf(&line, ",\"records\":%u,\"sequence\":%u,\"dropped\":%u,\"errors\":%u}", trace.records,
                trace.status.sequence, trace.status.dropped, trace.status.errors);
    emit(&line);
    if (trace.records != before)
        trace.reported_invalid = glue_invalid;
}

/* Takes every waiting event, one at a time so the buffer stays small, writes it, and ends with a
   checkpoint or end record. A reentrant call returns at once. */
static __attribute__((noinline)) void guard_drain(const char *boundary, int code)
{
    JSBunwasmGuardEvent event;
    JSBunwasmGuardStatus status;
    uint32_t taken;

    if (trace.draining)
        return;
    trace.draining = true;
    for (;;) {
        taken = JS_bunwasm_TakeStackGuardEvents(trace.runtime, &event, 1, &status);
        trace.status = status;
        if (taken == 0)
            break;
        if (taken != 1) {
            trace.invalid |= INVALID_READOUT;
            break;
        }
        emit_event(&event);
    }
    emit_marker(boundary, code);
    trace.draining = false;
}

static __attribute__((noinline)) void guard_finish(const char *boundary, int code);

/* No buffer is retained here across a core call; both slow paths return first. */
static inline void guard_drain_if_pending(void)
{
    if (trace.runtime && (JS_bunwasm_StackGuardPending(trace.runtime) ||
                         trace.invalid != trace.reported_invalid)) {
        guard_drain(NULL, 0);
        return;
    }
    if (trace.requested && trace.invalid != trace.reported_invalid)
        guard_finish(NULL, 0);
}

/* Drains whatever is waiting and writes the end record, before a boundary that never returns. */
static __attribute__((noinline)) void guard_finish(const char *boundary, int code)
{
    if (!trace.requested || trace.draining)
        return;
    if (trace.runtime) {
        guard_drain(boundary, code);
        return;
    }
    trace.draining = true;
    emit_marker(boundary, code);
    trace.draining = false;
}

static __attribute__((noinline)) void guard_start(JSRuntime *rt)
{
    guard_line line = { .length = 0 };
    bool enabled;

    if (trace.requested) {
        /* A second traced runtime on this side would share one stream. */
        trace.invalid |= INVALID_START;
        return;
    }
    trace.requested = true;
    enabled = JS_bunwasm_EnableStackGuardTrace(rt) == 0;
    if (enabled)
        trace.runtime = rt;
    else
        trace.invalid |= INVALID_START;
    line_printf(&line, "{\"record\":\"start\",\"version\":1,\"enabled\":%s}", enabled ? "true" : "false");
    emit(&line);
}

JSRuntime *__real_JS_NewRuntime(void);
void __real_JS_FreeRuntime(JSRuntime *rt);
uint32_t __real_bun_core_dispatch(uint32_t frame);
void __real_bun_core_idle(int32_t ms);
int32_t __real_bun_core_poll(int32_t ms);
__attribute__((noreturn)) void __real_bun_core_exit(int32_t code);

JSRuntime *__wrap_JS_NewRuntime(void)
{
    JSRuntime *rt = __real_JS_NewRuntime();
    const char *value = getenv(TRACE_VARIABLE);

    if (rt && value && !strcmp(value, "1"))
        guard_start(rt);
    return rt;
}

/* The handle is cleared before the runtime, and the trace with it, is freed. */
void __wrap_JS_FreeRuntime(JSRuntime *rt)
{
    if (rt == trace.runtime) {
        guard_drain_if_pending();
        trace.runtime = NULL;
    }
    __real_JS_FreeRuntime(rt);
}

uint32_t __wrap_bun_core_dispatch(uint32_t frame)
{
    guard_drain_if_pending();
    return __real_bun_core_dispatch(frame);
}

void __wrap_bun_core_idle(int32_t ms)
{
    guard_drain_if_pending();
    __real_bun_core_idle(ms);
}

int32_t __wrap_bun_core_poll(int32_t ms)
{
    guard_drain_if_pending();
    return __real_bun_core_poll(ms);
}

__attribute__((noreturn)) void __wrap_bun_core_exit(int32_t code)
{
    guard_finish("direct-exit", code);
    __real_bun_core_exit(code);
}

#ifdef JS_BUNWASM_GUARD_TEST
/* Host controls only (scripts/fixtures/quickjs-stack-guard-trace.c); never built into a guest. */
void JS_bunwasm_GuardTestReset(guard_sink sink)
{
    memset(&trace, 0, sizeof(trace));
    test_sink = sink;
}

JSRuntime *JS_bunwasm_GuardTestTraced(void)
{
    return trace.runtime;
}

uint32_t JS_bunwasm_GuardTestInvalid(void)
{
    return trace.invalid;
}

void JS_bunwasm_GuardTestDrain(void)
{
    guard_drain_if_pending();
}

void JS_bunwasm_GuardTestRecords(uint32_t records)
{
    trace.records = records;
}
#endif
