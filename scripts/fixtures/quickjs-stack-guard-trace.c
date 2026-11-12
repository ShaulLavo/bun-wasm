/* Host controls for the QuickJS stack guard trace (docs/bun-patches/quickjs-stack-guard-trace.md).
   Links the bare engine with no bun-wasm runtime. scripts/check-quickjs-stack-guard-trace.ts builds
   it twice: against the unchanged baseline engine, and with -DGUARD_TRACE -DJS_BUNWASM_GUARD_TEST
   against the changed one.

     quickjs-stack-guard-trace run SCRIPT STACK_KIB TRACE   evaluates the control script
     quickjs-stack-guard-trace negative NAME                 one disposable invalid-trace control
     quickjs-stack-guard-trace layout                        prints the C layout of the records
     quickjs-stack-guard-trace glue                          the side glue's drain, sink and exit controls */
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "quickjs.h"

static int trace_enabled;

#ifdef GUARD_TRACE
static const char *event_kind(uint32_t kind)
{
    switch (kind) {
    case JS_BUNWASM_GUARD_THROW: return "throw";
    case JS_BUNWASM_GUARD_FORMAT_THROW: return "format-throw";
    case JS_BUNWASM_GUARD_STACK_READ: return "stack-read";
    default: return "unknown";
    }
}

static const char *frame_kind(uint32_t kind)
{
    switch (kind) {
    case JS_BUNWASM_FRAME_NATIVE: return "native";
    case JS_BUNWASM_FRAME_FROM_C: return "from-c";
    case JS_BUNWASM_FRAME_INLINE: return "inline";
    case JS_BUNWASM_FRAME_COROUTINE: return "coroutine";
    default: return "none";
    }
}

static size_t format_event(char *out, size_t size, const JSBunwasmGuardEvent *e)
{
    size_t used = (size_t)snprintf(out, size,
        "[stack-guard] #%u %s site=%u native=%u/%u frames=%u/%u/%u live:native=%u,from-c=%u,inline=%u,coroutine=%u,truncated=%u newest:",
        e->sequence, event_kind(e->kind), e->site, e->observer_native_used, e->native_budget,
        e->frame_live, e->frame_committed, e->frame_limit,
        e->live[JS_BUNWASM_FRAME_NATIVE], e->live[JS_BUNWASM_FRAME_FROM_C],
        e->live[JS_BUNWASM_FRAME_INLINE], e->live[JS_BUNWASM_FRAME_COROUTINE], e->live[0]);
    for (int i = 0; i < JS_BUNWASM_GUARD_FRAMES && e->newest[i].kind && used < size; i++) {
        const JSBunwasmGuardFrame *f = &e->newest[i];
        used += (size_t)snprintf(out + used, size - used, " %s<%s>(%s:%d:%d)",
                                 frame_kind(f->kind), f->name, f->file, f->line, f->column);
    }
    if (used < size)
        used += (size_t)snprintf(out + used, size - used, "\n");
    return used < size ? used : size - 1;
}

/* Takes every waiting event and the status into 'text'. */
static size_t take_all(JSRuntime *rt, char *text, size_t size, JSBunwasmGuardStatus *status)
{
    JSBunwasmGuardEvent events[JS_BUNWASM_GUARD_EVENTS];
    uint32_t count = JS_bunwasm_TakeStackGuardEvents(rt, events, JS_BUNWASM_GUARD_EVENTS, status);
    size_t used = 0;

    for (uint32_t i = 0; i < count && used < size; i++)
        used += format_event(text + used, size - used, &events[i]);
    if (used < size)
        used += (size_t)snprintf(text + used, size - used,
                                 "[stack-guard] status enabled=%u invalid=%#x dropped=%u sequence=%u errors=%u waiting=%u\n",
                                 status->enabled, status->invalid, status->dropped, status->sequence,
                                 status->errors, status->waiting);
    return used < size ? used : size - 1;
}
#endif

/* flush(): prints the waiting events and the status, and returns their text; "" when off. */
static JSValue flush(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    static char text[32 * 1024];
    size_t used = 0;

    text[0] = '\0';
#ifdef GUARD_TRACE
    JSBunwasmGuardStatus status;
    if (trace_enabled) {
        used = take_all(JS_GetRuntime(ctx), text, sizeof(text), &status);
        fputs(text, stdout);
    }
#endif
    return JS_NewStringLen(ctx, text, used);
}

static JSValue print(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    const char *text = argc > 0 ? JS_ToCString(ctx, argv[0]) : NULL;

    if (!text)
        return JS_EXCEPTION;
    puts(text);
    JS_FreeCString(ctx, text);
    return JS_UNDEFINED;
}

static char *read_file(const char *path, size_t *length)
{
    FILE *file = fopen(path, "rb");
    char *data;
    long size;

    if (!file)
        return NULL;
    fseek(file, 0, SEEK_END);
    size = ftell(file);
    fseek(file, 0, SEEK_SET);
    data = malloc((size_t)size + 1);
    if (fread(data, 1, (size_t)size, file) != (size_t)size)
        size = 0;
    data[size] = '\0';
    fclose(file);
    *length = (size_t)size;
    return data;
}

static JSRuntime *new_runtime(JSContext **pctx, size_t stack_bytes)
{
    JSRuntime *rt = JS_NewRuntime();
    JSContext *ctx = JS_NewContext(rt);
    JSValue global;

    JS_UpdateStackTop(rt);
    JS_SetMaxStackSize(rt, stack_bytes);
    global = JS_GetGlobalObject(ctx);
    JS_SetPropertyStr(ctx, global, "print", JS_NewCFunction(ctx, print, "print", 1));
    JS_SetPropertyStr(ctx, global, "flush", JS_NewCFunction(ctx, flush, "flush", 0));
    JS_SetPropertyStr(ctx, global, "traceEnabled", JS_NewBool(ctx, trace_enabled));
    JS_SetPropertyStr(ctx, global, "nativeBudget", JS_NewInt64(ctx, (int64_t)stack_bytes));
    JS_FreeValue(ctx, global);
    *pctx = ctx;
    return rt;
}

static int eval(JSContext *ctx, const char *source, size_t length, const char *name)
{
    JSValue result = JS_Eval(ctx, source, length, name, JS_EVAL_TYPE_GLOBAL);
    int status = 0;

    if (JS_IsException(result)) {
        JSValue error = JS_GetException(ctx);
        const char *text = JS_ToCString(ctx, error);
        fprintf(stderr, "uncaught: %s\n", text ? text : "?");
        JS_FreeCString(ctx, text);
        JS_FreeValue(ctx, error);
        status = 1;
    }
    JS_FreeValue(ctx, result);
    return status;
}

static int run(const char *path, const char *kib, const char *trace)
{
    size_t length = 0;
    char *source = read_file(path, &length);
    JSContext *ctx;
    JSRuntime *rt;
    int status;

    if (!source)
        return 2;
    trace_enabled = atoi(trace);
#ifndef GUARD_TRACE
    trace_enabled = 0;
#endif
    rt = new_runtime(&ctx, (size_t)atoi(kib) * 1024);
#ifdef GUARD_TRACE
    if (trace_enabled && JS_bunwasm_EnableStackGuardTrace(rt) != 0)
        return 2;
#endif
    status = eval(ctx, source, length, "quickjs-stack-guard-trace.js");
    JS_FreeContext(ctx);
    /* Frees the kept errors before the runtime's last collection. */
    JS_FreeRuntime(rt);
    free(source);
    return status;
}

#ifdef GUARD_TRACE
void JS_bunwasm_StackGuardTestSaturate(JSRuntime *rt);

/* Plain recursion whose frames are large enough that the frame-stack limit
   refuses it inside the 1,024-frame walk. */
#define DEEP "var deep = Function('n', 'var ' + Array.from({ length: 512 }, (_, i) => 'a' + i).join(',') + '; return deep(n + 1) + 1;');\n"
#define SHALLOW "function shallow(n) { return shallow(n + 1) + 1; }\n"

static const struct {
    const char *name;
    const char *source;
    uint32_t invalid;
    uint32_t dropped;
} negatives[] = {
    { "event-loss", DEEP "var kept = []; for (let i = 0; i < 17; i++) { try { deep(0) } catch (e) { if (i < 8) kept.push(e) } }",
      JS_BUNWASM_GUARD_INVALID_EVENT_LOSS | JS_BUNWASM_GUARD_INVALID_IDENTITY_CAP, 1 },
    { "identity-cap", DEEP "for (let i = 0; i < 9; i++) { try { deep(0) } catch (e) {} flush() }",
      JS_BUNWASM_GUARD_INVALID_IDENTITY_CAP, 0 },
    { "read-cap", DEEP "var e; try { deep(0) } catch (error) { e = error } flush(); for (let i = 0; i < 9; i++) { e.stack; flush() }",
      JS_BUNWASM_GUARD_INVALID_READ_CAP, 0 },
    { "walk-truncated", SHALLOW "try { shallow(0) } catch (e) {}",
      JS_BUNWASM_GUARD_INVALID_WALK_TRUNCATED, 0 },
    { "counter", DEEP "try { deep(0) } catch (e) {} flush(); try { deep(0) } catch (e) {}",
      JS_BUNWASM_GUARD_INVALID_COUNTER, 0 },
};

/* One disposable runtime per control. Each must end with exactly the expected
   invalid bits, keep them through partial and empty takes, and free cleanly. */
static int negative(const char *name)
{
    char text[32 * 1024];
    JSBunwasmGuardStatus status, again;
    JSBunwasmGuardEvent one;
    JSContext *ctx;
    JSRuntime *rt;
    size_t i;
    int failed = 0;

    for (i = 0; i < sizeof(negatives) / sizeof(negatives[0]); i++) {
        if (!strcmp(negatives[i].name, name))
            break;
    }
    if (i == sizeof(negatives) / sizeof(negatives[0]))
        return 2;
    trace_enabled = 1;
    rt = new_runtime(&ctx, 36 * 1024);
    if (JS_bunwasm_EnableStackGuardTrace(rt) != 0)
        return 2;
    if (!strcmp(name, "counter"))
        JS_bunwasm_StackGuardTestSaturate(rt);
    if (!strcmp(name, "event-loss")) {
        /* A partial take must not clear the loss. */
        failed |= eval(ctx, negatives[i].source, strlen(negatives[i].source), name);
        JS_bunwasm_TakeStackGuardEvents(rt, &one, 1, &status);
        printf("partial invalid=%#x dropped=%u waiting=%u\n", status.invalid, status.dropped, status.waiting);
        failed |= !(status.invalid & JS_BUNWASM_GUARD_INVALID_EVENT_LOSS) || status.waiting != 15;
    } else {
        failed |= eval(ctx, negatives[i].source, strlen(negatives[i].source), name);
    }
    take_all(rt, text, sizeof(text), &status);
    fputs(text, stdout);
    JS_bunwasm_TakeStackGuardEvents(rt, &one, 1, &again);
    failed |= status.invalid != negatives[i].invalid || status.dropped != negatives[i].dropped;
    /* An empty take reports the same sticky bits, and nothing is pending once reported. */
    failed |= again.invalid != status.invalid || again.dropped != status.dropped || JS_bunwasm_StackGuardPending(rt);
    JS_FreeContext(ctx);
    JS_FreeRuntime(rt);
    printf("negative %s invalid=%#x expected=%#x %s\n", name, status.invalid, negatives[i].invalid,
           failed ? "FAIL" : "ok");
    return failed;
}

/* ---- Glue controls (crates/bunwasm-engine-quickjs/stack-guard-trace.c), linked unwrapped here. */
#include <errno.h>
#include <setjmp.h>
#include <sys/types.h>

typedef ssize_t (*guard_sink)(int fd, const void *bytes, size_t length);
void JS_bunwasm_GuardTestReset(guard_sink sink);
JSRuntime *JS_bunwasm_GuardTestTraced(void);
uint32_t JS_bunwasm_GuardTestInvalid(void);
void JS_bunwasm_GuardTestDrain(void);
JSRuntime *__wrap_JS_NewRuntime(void);
void __wrap_JS_FreeRuntime(JSRuntime *rt);
uint32_t __wrap_bun_core_dispatch(uint32_t frame);
__attribute__((noreturn)) void __wrap_bun_core_exit(int32_t code);

static struct {
    char bytes[64 * 1024];
    size_t used;
    size_t chunk;        /* at most this many bytes per write; 0 for all */
    int interrupts;      /* EINTR this many times first */
    int zero;            /* return 0 this many times */
    size_t fail_after;   /* fail with EIO once this many bytes are written; 0 never */
    int calls;
    int reenter;         /* drain again from inside a write */
    int nested;          /* such a drain wrote something */
    size_t at_crossing;  /* bytes written when the real import ran */
} sink;
static jmp_buf exited;

static ssize_t test_write(int fd, const void *bytes, size_t length)
{
    size_t n;

    (void)fd;
    sink.calls++;
    if (sink.reenter) {
        size_t before = sink.used;
        JS_bunwasm_GuardTestDrain();
        sink.nested |= sink.used != before;
    }
    if (sink.interrupts > 0) {
        sink.interrupts--;
        errno = EINTR;
        return -1;
    }
    if (sink.zero > 0) {
        sink.zero--;
        return 0;
    }
    if (sink.fail_after && sink.used >= sink.fail_after) {
        errno = EIO;
        return -1;
    }
    n = sink.chunk && length > sink.chunk ? sink.chunk : length;
    if (n > sizeof(sink.bytes) - sink.used - 1)
        n = sizeof(sink.bytes) - sink.used - 1;
    memcpy(sink.bytes + sink.used, bytes, n);
    sink.used += n;
    sink.bytes[sink.used] = 0;
    return (ssize_t)n;
}

JSRuntime *__real_JS_NewRuntime(void) { return JS_NewRuntime(); }
void __real_JS_FreeRuntime(JSRuntime *rt) { JS_FreeRuntime(rt); }
uint32_t __real_bun_core_dispatch(uint32_t frame) { sink.at_crossing = sink.used; return frame; }
void __real_bun_core_idle(int32_t ms) { (void)ms; sink.at_crossing = sink.used; }
int32_t __real_bun_core_poll(int32_t ms) { sink.at_crossing = sink.used; return ms; }
__attribute__((noreturn)) void __real_bun_core_exit(int32_t code)
{
    sink.at_crossing = sink.used;
    longjmp(exited, code + 1);
}

static int glue_failed;
static void expect(const char *label, int ok)
{
    printf("%s glue %s\n", ok ? "ok" : "FAIL", label);
    glue_failed |= !ok;
}

/* A traced runtime made through the wrapped constructor, as the side makes its one runtime. */
static JSRuntime *glue_runtime(JSContext **pctx, size_t chunk, int interrupts)
{
    memset(&sink, 0, sizeof(sink));
    sink.chunk = chunk;
    sink.interrupts = interrupts;
    JS_bunwasm_GuardTestReset(test_write);
    setenv("BUN_WASM_QUICKJS_STACK_GUARD_TRACE", "1", 1);
    JSRuntime *rt = __wrap_JS_NewRuntime();
    *pctx = JS_NewContext(rt);
    JS_UpdateStackTop(rt);
    JS_SetMaxStackSize(rt, 36 * 1024);
    return rt;
}

static void glue_refuse(JSContext *ctx)
{
    eval(ctx, DEEP "try { deep(0) } catch (e) {}", strlen(DEEP "try { deep(0) } catch (e) {}"), "glue");
}

static void glue_free(JSRuntime *rt, JSContext *ctx)
{
    JS_FreeContext(ctx);
    __wrap_JS_FreeRuntime(rt);
    expect("freeing clears the traced handle", JS_bunwasm_GuardTestTraced() == NULL);
}

static void glue_opt_in(void)
{
    const char *values[] = { "0", "true", "1 ", " 1", "01", "", NULL };
    JSRuntime *rt;
    int off = 1;

    for (int i = 0; i < 7; i++) {
        memset(&sink, 0, sizeof(sink));
        JS_bunwasm_GuardTestReset(test_write);
        if (values[i])
            setenv("BUN_WASM_QUICKJS_STACK_GUARD_TRACE", values[i], 1);
        else
            unsetenv("BUN_WASM_QUICKJS_STACK_GUARD_TRACE");
        rt = __wrap_JS_NewRuntime();
        off &= JS_bunwasm_GuardTestTraced() == NULL && sink.used == 0;
        __wrap_JS_FreeRuntime(rt);
    }
    expect("only the exact value 1 turns the trace on", off);
}

static void glue_drain_and_exit(void)
{
    JSContext *ctx;
    JSRuntime *rt = glue_runtime(&ctx, 7, 3);
    int code;

    expect("start record names an enabled trace", strstr(sink.bytes, "[bunwasm-stack-guard] {\"record\":\"start\",\"version\":1,\"enabled\":true}\n") == sink.bytes);
    glue_refuse(ctx);
    __wrap_bun_core_dispatch(42);
    expect("short and interrupted writes still deliver the event before the crossing",
           strstr(sink.bytes, "\"kind\":\"throw\"") && strstr(sink.bytes, "\"site\":3802") && sink.at_crossing == sink.used);
    expect("the drain ends with a valid checkpoint counting the records before it",
           strstr(sink.bytes, "{\"record\":\"checkpoint\",\"valid\":true,\"invalid\":[],\"records\":2,") != NULL);
    glue_refuse(ctx);
    code = setjmp(exited);
    if (!code)
        __wrap_bun_core_exit(3);
    expect("an exit that never returns is preceded by the event and a valid end record",
           code == 4 && sink.at_crossing == sink.used &&
           strstr(sink.bytes, "{\"record\":\"end\",\"boundary\":\"direct-exit\",\"code\":3,\"valid\":true,\"invalid\":[],\"records\":4,"));
    glue_free(rt, ctx);
}

static void glue_failures(void)
{
    JSContext *ctx;
    JSRuntime *rt = glue_runtime(&ctx, 0, 0);
    int code;

    glue_refuse(ctx);
    sink.zero = 1 << 30;
    sink.calls = 0;
    __wrap_bun_core_dispatch(1);
    expect("a writer that never progresses stops after a bounded number of tries", sink.calls < 64);
    expect("its failure is a sticky output bit", JS_bunwasm_GuardTestInvalid() & (1u << 16));
    sink.zero = 0;
    __wrap_bun_core_dispatch(2);
    expect("an empty crossing retries an unreported output failure",
           strstr(sink.bytes, "\"record\":\"checkpoint\",\"valid\":false,\"invalid\":[\"output\"]") != NULL);
    code = setjmp(exited);
    if (!code)
        __wrap_bun_core_exit(1);
    expect("the end record after a failed write starts a new line and is invalid",
           strstr(sink.bytes, "\n[bunwasm-stack-guard] {\"record\":\"end\",\"boundary\":\"direct-exit\",\"code\":1,\"valid\":false,\"invalid\":[\"output\"]") != NULL);
    glue_free(rt, ctx);

    rt = glue_runtime(&ctx, 0, 0);
    glue_refuse(ctx);
    sink.fail_after = sink.used + 1;
    sink.calls = 0;
    errno = 1234;
    __wrap_bun_core_dispatch(1);
    expect("a permanent failure is not retried and errno is restored", sink.calls < 8 && errno == 1234);
    glue_free(rt, ctx);
}

static void glue_exception_and_reentry(void)
{
    JSContext *ctx;
    JSRuntime *rt = glue_runtime(&ctx, 0, 0);
    JSValue result, error;
    const char *message;

    result = JS_Eval(ctx, DEEP "deep(0)", strlen(DEEP "deep(0)"), "pending", JS_EVAL_TYPE_GLOBAL);
    sink.reenter = 1;
    sink.calls = 0;
    __wrap_bun_core_dispatch(1);
    sink.reenter = 0;
    expect("a drain reentered from its own write writes nothing more",
           !sink.nested && strstr(sink.bytes, "\"kind\":\"throw\"") != NULL &&
           strstr(strstr(sink.bytes, "\"record\":\"checkpoint\"") + 1, "\"record\":\"checkpoint\"") == NULL);
    expect("the drain leaves the pending exception", JS_IsException(result) && JS_HasException(ctx));
    error = JS_GetException(ctx);
    message = JS_ToCString(ctx, error);
    expect("and it is still the refusal", message && strstr(message, "Maximum call stack size exceeded"));
    JS_FreeCString(ctx, message);
    JS_FreeValue(ctx, error);

    /* A second runtime asking for the trace would share the stream: the first trace turns invalid. */
    JSRuntime *second = __wrap_JS_NewRuntime();
    expect("a second traced runtime is refused", JS_bunwasm_GuardTestTraced() == rt && (JS_bunwasm_GuardTestInvalid() & (1u << 18)));
    __wrap_JS_FreeRuntime(second);
    size_t before = sink.used;
    __wrap_bun_core_dispatch(1);
    expect("an empty final crossing publishes glue-only invalidity", sink.used > before &&
           strstr(sink.bytes, "\"valid\":false,\"invalid\":[\"start\"]") != NULL);
    before = sink.used;
    __wrap_bun_core_dispatch(2);
    expect("a fully reported glue failure does not repeatedly drain", sink.used == before);
    glue_free(rt, ctx);
}

static void glue_pending_free(void)
{
    JSContext *ctx;
    JSRuntime *rt = glue_runtime(&ctx, 0, 0);
    int code;

    glue_refuse(ctx);
    __wrap_bun_core_dispatch(1);
    glue_refuse(ctx);
    expect("pending teardown event exists before free", JS_bunwasm_StackGuardPending(rt));
    glue_free(rt, ctx);
    code = setjmp(exited);
    if (!code)
        __wrap_bun_core_exit(0);
    const char *end = strstr(sink.bytes, "{\"record\":\"end\"");
    expect("free drains the last refusal before clearing the handle", end && strstr(end, "\"sequence\":2"));
}

void JS_bunwasm_GuardTestRecords(uint32_t records);

static void glue_record_limit(void)
{
    JSContext *ctx;
    JSRuntime *rt = glue_runtime(&ctx, 0, 0);

    JS_bunwasm_GuardTestRecords(UINT32_MAX - 1);
    glue_refuse(ctx);
    __wrap_bun_core_dispatch(1);
    expect("record saturation publishes an invalid terminal marker before output stops",
           strstr(sink.bytes, "\"record\":\"checkpoint\",\"valid\":false,\"invalid\":[\"record-count\"]") != NULL);
    glue_free(rt, ctx);
}

static int glue(void)
{
    trace_enabled = 1;
    glue_opt_in();
    glue_drain_and_exit();
    glue_failures();
    glue_exception_and_reentry();
    glue_pending_free();
    glue_record_limit();
    unsetenv("BUN_WASM_QUICKJS_STACK_GUARD_TRACE");
    printf("glue %s\n", glue_failed ? "FAIL" : "ok");
    return glue_failed;
}

static int layout(void)
{
    printf("frame size=%zu align=%zu name=%zu file=%zu line=%zu column=%zu kind=%zu\n",
           sizeof(JSBunwasmGuardFrame), _Alignof(JSBunwasmGuardFrame),
           offsetof(JSBunwasmGuardFrame, name), offsetof(JSBunwasmGuardFrame, file),
           offsetof(JSBunwasmGuardFrame, line), offsetof(JSBunwasmGuardFrame, column),
           offsetof(JSBunwasmGuardFrame, kind));
    printf("event size=%zu align=%zu site=%zu observer_native_used=%zu frame_limit=%zu live=%zu newest=%zu\n",
           sizeof(JSBunwasmGuardEvent), _Alignof(JSBunwasmGuardEvent),
           offsetof(JSBunwasmGuardEvent, site), offsetof(JSBunwasmGuardEvent, observer_native_used),
           offsetof(JSBunwasmGuardEvent, frame_limit), offsetof(JSBunwasmGuardEvent, live),
           offsetof(JSBunwasmGuardEvent, newest));
    printf("status size=%zu align=%zu waiting=%zu\n", sizeof(JSBunwasmGuardStatus),
           _Alignof(JSBunwasmGuardStatus), offsetof(JSBunwasmGuardStatus, waiting));
    return 0;
}
#endif

int main(int argc, char **argv)
{
    if (argc == 5 && !strcmp(argv[1], "run"))
        return run(argv[2], argv[3], argv[4]);
#ifdef GUARD_TRACE
    if (argc == 3 && !strcmp(argv[1], "negative"))
        return negative(argv[2]);
    if (argc == 2 && !strcmp(argv[1], "layout"))
        return layout();
    if (argc == 2 && !strcmp(argv[1], "glue"))
        return glue();
#endif
    fprintf(stderr, "usage: %s run SCRIPT STACK_KIB TRACE | negative NAME | layout\n", argv[0]);
    return 2;
}
