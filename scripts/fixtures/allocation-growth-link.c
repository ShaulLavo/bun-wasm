#include <stdint.h>
#include <stdlib.h>
#include <unistd.h>
#include <errno.h>
#define EX(name) __attribute__((export_name(name)))
static void *held;
EX("control_success") int control_success(void) {
    errno = 33;
    held = malloc(196608);
    return held != NULL && errno == 33;
}
EX("control_failure") int control_failure(void) {
    held = malloc(1048576);
    return held == NULL && errno == ENOMEM;
}
EX("control_no_growth") int control_no_growth(void) {
    volatile size_t size = SIZE_MAX;
    held = malloc(size);
    return held == NULL;
}
EX("control_query") uintptr_t control_query(void) { return (uintptr_t) sbrk(0); }
EX("control_free") void control_free(void) { free(held); held = NULL; }
/* Input ABI/trap controls are test-only, not linked into the diagnostic guest. */
EX("control_fixture") int control_fixture(void) { return 1; }
EX("_start") void start(void) {}
EX("bunwasm_ready") int ready(void) { return 1; }
EX("bunwasm_alloc") void *input(size_t size) { (void) size; return (void *) 8192; }
EX("bunwasm_call") int call(int index, int pointer, int length) {
    (void) index; (void) pointer; (void) length;
    control_failure();
    __builtin_trap();
}
