#include <stdint.h>
#include <errno.h>
#include <stdlib.h>
#include <malloc.h>
#include <unistd.h>

#if defined(__wasm__)
#define EXPORT(name) __attribute__((export_name(name)))
#else
#define EXPORT(name)
#endif

#define UNKNOWN UINT64_MAX

enum Category { NONE, MALLOC, CALLOC, REALLOC, ALIGNED_ALLOC, POSIX_MEMALIGN };
struct MemoryTelemetry {
    uint64_t version, byte_length, live, peak, failed_size, failed_category;
    uint64_t failures, allocations, frees, capacity;
};
_Static_assert(sizeof(struct MemoryTelemetry) == 80, "memory telemetry ABI");
static struct MemoryTelemetry counters = { 1, 80, 0, 0, UNKNOWN, NONE, 0, 0, 0, UNKNOWN };
struct MemoryFailureTelemetry {
    uint64_t version, byte_length, failed_size, failed_category, previous_usable;
    uint64_t live, peak, capacity_before, capacity_after;
};
_Static_assert(sizeof(struct MemoryFailureTelemetry) == 72, "memory failure telemetry ABI");
static struct MemoryFailureTelemetry failure = { 1, 72, UNKNOWN, NONE, UNKNOWN, UNKNOWN, UNKNOWN, UNKNOWN, UNKNOWN };
static unsigned depth;

void *__real_malloc(size_t);
void *__real_calloc(size_t, size_t);
void *__real_realloc(void *, size_t);
void __real_free(void *);
void *__real_aligned_alloc(size_t, size_t);
int __real_posix_memalign(void **, size_t, size_t);

static uint64_t usable(void *pointer) {
    return pointer ? malloc_usable_size(pointer) : 0;
}

static uint64_t capacity(void) {
#if defined(BUN_WASM_TELEMETRY_TEST_CAPACITY)
    return test_capacity();
#elif defined(__wasm__)
    return (uint64_t) __builtin_wasm_memory_size(0) * 65536;
#else
    return UNKNOWN;
#endif
}

#if defined(BUN_WASM_ALLOCATION_GROWTH)
/* Non-atomic, opt-in single-memory browser diagnostic. No shared-group support. */
enum GrowthState { GROWTH_NONE, GROWTH_NO_ATTEMPT, GROWTH_SUCCEEDED,
                   GROWTH_FAILED, GROWTH_UNKNOWN, GROWTH_PENDING };
enum Coverage { COUNT_OVERFLOW = 1, UNKNOWN_RESULT = 2, PENDING_CALL = 4, INVALID_INCREMENT = 8 };
enum Outcome { ATTEMPT_NONE, ATTEMPT_SUCCESS, ATTEMPT_FAILURE, ATTEMPT_UNKNOWN };
struct GrowthAttempt {
    uint64_t ordinal, requested, pages, outcome, previous_pages, before, after;
};
struct AllocationGrowth {
    uint64_t version, byte_length, state, coverage, transaction, category, requested;
    uint64_t before, after, attempts, completed, successes, failures, queries, pending;
    struct GrowthAttempt first_failed, last;
};
_Static_assert(sizeof(struct AllocationGrowth) == 232, "allocation growth ABI v1");
static struct AllocationGrowth growth_failure = { .version = 1, .byte_length = 232 };
static struct AllocationGrowth growth;
static uint64_t transaction_sequence;
static unsigned transaction_active;
void *__real_sbrk(intptr_t);

static void growth_increment(uint64_t *value) {
    if (*value >= UNKNOWN - 1) {
        *value = UNKNOWN;
        growth.coverage |= COUNT_OVERFLOW;
        return;
    }
    ++*value;
}

static void growth_begin(uint64_t requested, enum Category category) {
    if (depth || transaction_active) return;
    growth = (struct AllocationGrowth) { .version = 1, .byte_length = 232,
        .requested = requested, .category = category, .before = capacity(), .after = UNKNOWN };
    growth_increment(&transaction_sequence);
    growth.transaction = transaction_sequence;
    transaction_active = 1;
}

static void growth_end(void) {
    if (!depth) transaction_active = 0;
}

static void growth_freeze(void) {
    growth.after = capacity();
    if (growth.pending) growth.coverage |= PENDING_CALL;
    growth.state = growth.pending ? GROWTH_PENDING : growth.coverage ? GROWTH_UNKNOWN :
        growth.failures ? GROWTH_FAILED : growth.attempts ? GROWTH_SUCCEEDED : GROWTH_NO_ATTEMPT;
    growth_failure = growth;
}

static void growth_complete(struct GrowthAttempt attempt) {
    growth_increment(&growth.completed);
    if (growth.pending != UNKNOWN && growth.pending) --growth.pending;
    if (attempt.outcome == ATTEMPT_SUCCESS) growth_increment(&growth.successes);
    if (attempt.outcome == ATTEMPT_FAILURE) growth_increment(&growth.failures);
    if (attempt.outcome == ATTEMPT_FAILURE && !growth.first_failed.outcome) growth.first_failed = attempt;
    growth.last = attempt;
}

void *__wrap_sbrk(intptr_t increment) {
    int correlated = transaction_active;
    int positive = increment > 0 && (uint64_t) increment % 65536 == 0;
    struct GrowthAttempt attempt = { .requested = (uint64_t) increment, .outcome = ATTEMPT_UNKNOWN,
        .previous_pages = UNKNOWN, .before = UNKNOWN, .after = UNKNOWN };
    if (correlated && increment == 0) growth_increment(&growth.queries);
    if (correlated && increment != 0 && !positive) growth.coverage |= INVALID_INCREMENT;
    if (correlated && positive) {
        growth_increment(&growth.attempts);
        growth_increment(&growth.pending);
        attempt.ordinal = growth.attempts;
        attempt.pages = (uint64_t) increment / 65536;
        attempt.before = capacity();
    }
    void *result = __real_sbrk(increment);
    int saved_errno = errno;
    if (correlated && positive) {
        attempt.after = capacity();
        if (result == (void *) -1) attempt.outcome = ATTEMPT_FAILURE;
        else if ((uintptr_t) result % 65536 == 0) {
            attempt.outcome = ATTEMPT_SUCCESS;
            attempt.previous_pages = (uintptr_t) result / 65536;
        } else growth.coverage |= UNKNOWN_RESULT;
        growth_complete(attempt);
    }
    errno = saved_errno;
    return result;
}

EXPORT("bun_memory_allocation_growth_v1") const struct AllocationGrowth *bun_memory_allocation_growth_v1(void) {
    return &growth_failure;
}
#else
#define growth_begin(requested, category) ((void) 0)
#define growth_end() ((void) 0)
#define growth_freeze() ((void) 0)
#endif

static void allocated(void *pointer, uint64_t previous, uint64_t requested, enum Category category,
                      uint64_t capacity_before) {
    if (!pointer) {
        if (!requested) return;
        counters.failures++;
        if (counters.failed_category != NONE) return;
        counters.failed_size = requested;
        counters.failed_category = category;
        failure = (struct MemoryFailureTelemetry) {
            1, 72, requested, category, previous, counters.live, counters.peak, capacity_before, capacity()
        };
        growth_freeze();
        return;
    }
    counters.live = counters.live - previous + usable(pointer);
    if (counters.live > counters.peak) counters.peak = counters.live;
    counters.allocations++;
}

EXPORT("malloc") void *__wrap_malloc(size_t size) {
    growth_begin(size, MALLOC);
    depth++;
    void *pointer = __real_malloc(size);
    int saved_errno = errno;
    if (--depth == 0) allocated(pointer, 0, size, MALLOC, UNKNOWN);
    growth_end();
    errno = saved_errno;
    return pointer;
}

EXPORT("calloc") void *__wrap_calloc(size_t count, size_t size) {
    uint64_t requested = size && count > SIZE_MAX / size ? UNKNOWN : (uint64_t) count * size;
    growth_begin(requested, CALLOC);
    depth++;
    void *pointer = __real_calloc(count, size);
    int saved_errno = errno;
    if (--depth == 0) allocated(pointer, 0, requested, CALLOC, UNKNOWN);
    growth_end();
    errno = saved_errno;
    return pointer;
}

EXPORT("realloc") void *__wrap_realloc(void *previous, size_t size) {
    int incoming_errno = errno;
    uint64_t before = depth == 0 ? usable(previous) : 0;
    uint64_t capacity_before = depth == 0 ? capacity() : UNKNOWN;
    growth_begin(size, REALLOC);
    depth++;
    errno = incoming_errno;
    void *pointer = __real_realloc(previous, size);
    int saved_errno = errno;
    if (--depth == 0) {
        if (!pointer && !size && previous) {
            counters.live -= before;
            counters.frees++;
        } else allocated(pointer, before, size, REALLOC, capacity_before);
    }
    growth_end();
    errno = saved_errno;
    return pointer;
}

EXPORT("free") void __wrap_free(void *pointer) {
    int incoming_errno = errno;
    uint64_t before = depth == 0 ? usable(pointer) : 0;
    depth++;
    errno = incoming_errno;
    __real_free(pointer);
    int saved_errno = errno;
    if (--depth == 0 && pointer) {
        counters.live -= before;
        counters.frees++;
    }
    errno = saved_errno;
}

EXPORT("aligned_alloc") void *__wrap_aligned_alloc(size_t align, size_t size) {
    growth_begin(size, ALIGNED_ALLOC);
    depth++;
    void *pointer = __real_aligned_alloc(align, size);
    int saved_errno = errno;
    if (--depth == 0) allocated(pointer, 0, size, ALIGNED_ALLOC, UNKNOWN);
    growth_end();
    errno = saved_errno;
    return pointer;
}

EXPORT("posix_memalign") int __wrap_posix_memalign(void **out, size_t align, size_t size) {
    growth_begin(size, POSIX_MEMALIGN);
    depth++;
    int result = __real_posix_memalign(out, align, size);
    int saved_errno = errno;
    if (--depth == 0 && result == 0) allocated(*out, 0, size, POSIX_MEMALIGN, UNKNOWN);
    if (depth == 0 && result == ENOMEM) allocated(NULL, 0, size, POSIX_MEMALIGN, UNKNOWN);
    growth_end();
    errno = saved_errno;
    return result;
}

EXPORT("bun_memory_telemetry") const struct MemoryTelemetry *bun_memory_telemetry(void) {
    counters.capacity = capacity();
    return &counters;
}

EXPORT("bun_memory_failure_telemetry") const struct MemoryFailureTelemetry *bun_memory_failure_telemetry(void) {
    return &failure;
}

EXPORT("__libc_malloc") void *__wrap___libc_malloc(size_t size) {
    return __wrap_malloc(size);
}
EXPORT("__libc_calloc") void *__wrap___libc_calloc(size_t count, size_t size) {
    return __wrap_calloc(count, size);
}
EXPORT("__libc_free") void __wrap___libc_free(void *pointer) {
    __wrap_free(pointer);
}
