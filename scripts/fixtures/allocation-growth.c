#define _DEFAULT_SOURCE
#include <assert.h>
#include <string.h>
#include <stdio.h>
#include <stdint.h>
#include <stddef.h>
#include <errno.h>
static uint64_t pages = 2;
static uint64_t test_capacity(void) { return pages * 65536; }
#define BUN_WASM_TELEMETRY_TEST_CAPACITY 1
#define BUN_WASM_ALLOCATION_GROWTH 1
#define malloc_usable_size test_usable
#include "../../crates/bunwasm-cli/memory-telemetry.c"
_Static_assert(offsetof(struct AllocationGrowth, first_failed) == 120, "first tuple offset");
_Static_assert(offsetof(struct AllocationGrowth, last) == 176, "last tuple offset");
static unsigned char storage[512];
static const char *mode;
size_t test_usable(void *pointer) { errno = ERANGE; return pointer ? 64 : 0; }
void *__real_sbrk(intptr_t increment) {
    if (!increment) return (void *) (uintptr_t) (pages * 65536);
    if (!strcmp(mode, "unknown")) return (void *) 123;
    if (increment < 0 || increment % 65536) { errno = EINVAL; return (void *) -1; }
    if (pages + (uint64_t) increment / 65536 > 8) { errno = ENOMEM; return (void *) -1; }
    uintptr_t previous = pages * 65536;
    pages += increment / 65536;
    return (void *) previous;
}
void *__real_malloc(size_t size) {
    (void) size;
    if (!strcmp(mode, "nested")) return __wrap_calloc(1, 64);
    if (!strcmp(mode, "success") || !strcmp(mode, "success-fail")) __wrap_sbrk(65536);
    if (!strcmp(mode, "failed")) __wrap_sbrk(1048576);
    if (!strcmp(mode, "mixed") || !strcmp(mode, "fallback-success")) {
        __wrap_sbrk(1048576);
        __wrap_sbrk(65536);
    }
    if (!strcmp(mode, "query")) __wrap_sbrk(0);
    if (!strcmp(mode, "unknown")) __wrap_sbrk(65536);
    if (!strcmp(mode, "overflow")) { growth.attempts = UNKNOWN - 1; __wrap_sbrk(65536); }
    if (!strcmp(mode, "pending")) { growth.pending = 1; }
    if (!strcmp(mode, "count-overflow")) { growth.successes = UNKNOWN - 1; __wrap_sbrk(65536); }
    if (!strcmp(mode, "invalid")) __wrap_sbrk(1);
    if (!strcmp(mode, "success") || !strcmp(mode, "fallback-success")) return storage;
    errno = EBUSY;
    return NULL;
}
void *__real_calloc(size_t count, size_t size) { (void) count; (void) size; __wrap_sbrk(65536); errno = EBUSY; return NULL; }
void *__real_realloc(void *pointer, size_t size) { (void) pointer; if (!size) return NULL; errno = EBUSY; return NULL; }
void __real_free(void *pointer) { (void) pointer; }
void *__real_aligned_alloc(size_t align, size_t size) { (void) align; return __real_malloc(size); }
int __real_posix_memalign(void **out, size_t align, size_t size) { (void) out; (void) align; (void) size; return !strcmp(mode, "posix-invalid") ? EINVAL : ENOMEM; }

static void verify_preservation(void) {
    mode = "success";
    errno = EDOM;
    assert(__wrap_malloc(64) == storage && errno == EDOM);
    assert(counters.live == 64);
    errno = EDOM;
    assert(__wrap_realloc(storage, 128) == NULL && errno == EBUSY);
    assert(counters.live == 64 && failure.previous_usable == 64);
    struct AllocationGrowth first = growth_failure;
    errno = EDOM;
    assert(__wrap_realloc(storage, 0) == NULL && errno == EDOM);
    assert(counters.live == 0 && counters.frees == 1);
    assert(!memcmp(&first, bun_memory_allocation_growth_v1(), sizeof(first)));
    errno = EDOM;
    __wrap_free(NULL);
    assert(errno == EDOM);
    void *out = storage;
    errno = EDOM;
    assert(__wrap_posix_memalign(&out, 16, 64) == ENOMEM && errno == EDOM && out == storage);
    assert(!memcmp(&first, bun_memory_allocation_growth_v1(), sizeof(first)));
    uint64_t failures = counters.failures;
    mode = "posix-invalid";
    assert(__wrap_posix_memalign(&out, 3, 64) == EINVAL && out == storage && errno == EDOM);
    assert(counters.failures == failures);
}
static void verify_zero(void) {
    mode = "none";
    assert(__wrap_malloc(0) == NULL);
    assert(__wrap_calloc(0, 64) == NULL);
    assert(__wrap_realloc(NULL, 0) == NULL);
    assert(__wrap_aligned_alloc(16, 0) == NULL);
    void *out = storage;
    assert(__wrap_posix_memalign(&out, 16, 0) == ENOMEM && out == storage);
    assert(counters.failures == 0 && growth_failure.state == GROWTH_NONE);
}
int main(int argc, char **argv) {
    assert(argc == 2);
    mode = argv[1];
    if (!strcmp(mode, "zero")) { verify_zero(); puts(argv[1]); return 0; }
    if (!strcmp(mode, "aligned")) {
        assert(__wrap_aligned_alloc(16, 64) == NULL);
        assert(growth_failure.category == ALIGNED_ALLOC && failure.failed_category == ALIGNED_ALLOC);
        puts(argv[1]); return 0;
    }
    if (!strcmp(mode, "preserve")) { verify_preservation(); puts(argv[1]); return 0; }
    if (!strcmp(mode, "uncorrelated")) __wrap_sbrk(65536);
    if (!strcmp(mode, "id-overflow")) transaction_sequence = UNKNOWN - 1;
    if (!strcmp(mode, "calloc-overflow")) __wrap_calloc(SIZE_MAX, 2);
    else __wrap_malloc(64);
    if (!strcmp(mode, "success") || !strcmp(mode, "fallback-success")) {
        assert(growth_failure.state == GROWTH_NONE);
        assert(growth.completed == (!strcmp(mode, "success") ? 1 : 2));
        assert(errno == (!strcmp(mode, "success") ? 0 : ENOMEM));
        mode = "none";
        __wrap_malloc(77);
        assert(growth_failure.transaction == 2 && growth_failure.attempts == 0);
    }
    assert(growth_failure.version == 1 && growth_failure.byte_length == 232);
    assert(growth_failure.category == (!strcmp(argv[1], "calloc-overflow") ? CALLOC : MALLOC));
    assert(growth_failure.requested == (!strcmp(argv[1], "calloc-overflow") ? UNKNOWN : growth_failure.transaction == 2 ? 77 : 64));
    if (!strcmp(mode, "none") || !strcmp(mode, "uncorrelated") || !strcmp(mode, "query")) assert(growth_failure.state == GROWTH_NO_ATTEMPT);
    if (!strcmp(mode, "query")) assert(growth_failure.queries == 1 && growth_failure.attempts == 0);
    if (!strcmp(mode, "failed")) assert(growth_failure.failures == 1 && growth_failure.first_failed.requested == 1048576);
    if (!strcmp(mode, "mixed")) {
        assert(growth_failure.attempts == 2 && growth_failure.completed == 2);
        assert(growth_failure.failures == 1 && growth_failure.successes == 1);
        assert(growth_failure.first_failed.ordinal == 1 && growth_failure.last.ordinal == 2);
        assert(growth_failure.last.previous_pages == 2 && growth_failure.last.after == 196608);
    }
    if (!strcmp(mode, "nested")) assert(growth_failure.transaction == 1 && growth_failure.attempts == 1 && growth_failure.category == MALLOC);
    if (!strcmp(mode, "success-fail")) {
        assert(growth_failure.state == GROWTH_SUCCEEDED && growth_failure.successes == 1);
        assert(growth_failure.last.requested == 65536 && growth_failure.last.pages == 1);
        assert(growth_failure.last.previous_pages == 2 && growth_failure.last.before == 131072 && growth_failure.last.after == 196608);
        assert(growth_failure.before == 131072 && growth_failure.after == 196608);
    }
    if (!strcmp(mode, "unknown")) assert(growth_failure.state == GROWTH_UNKNOWN && growth_failure.last.outcome == ATTEMPT_UNKNOWN);
    if (!strcmp(mode, "overflow")) assert(growth_failure.coverage == COUNT_OVERFLOW && growth_failure.attempts == UNKNOWN);
    if (!strcmp(mode, "id-overflow")) assert(growth_failure.transaction == UNKNOWN && growth_failure.coverage == COUNT_OVERFLOW);
    if (!strcmp(mode, "count-overflow")) assert(growth_failure.successes == UNKNOWN && growth_failure.coverage == COUNT_OVERFLOW);
    if (!strcmp(mode, "invalid")) assert(growth_failure.coverage == INVALID_INCREMENT && growth_failure.attempts == 0);
    if (!strcmp(mode, "pending")) assert(growth_failure.state == GROWTH_PENDING && growth_failure.pending == 1);
    struct AllocationGrowth first = growth_failure;
    __wrap_malloc(777);
    assert(!memcmp(&first, bun_memory_allocation_growth_v1(), sizeof(first)));
    assert(!memcmp(&first, bun_memory_allocation_growth_v1(), sizeof(first)));
    assert(!transaction_active && depth == 0);
    puts(argv[1]);
}
