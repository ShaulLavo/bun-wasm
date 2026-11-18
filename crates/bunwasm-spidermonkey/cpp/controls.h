#pragma once
#include "engine.h"
#if defined(BUNSM_CONTROLS)
extern "C" {
void bsm_control_fault(const char* site, unsigned nth, const char* kind);
void bsm_control_fault_log(bool enabled);
void bsm_control_require_promises(bsm_handle*, bsm_handle*, bsm_handle*, bsm_handle*);
void bsm_control_mark_handled(bsm_handle);
void bsm_control_observe(const char* point, void (*callback)());
bool bsm_control_run_one_job(bool* ok, bsm_handle* error);
bool bsm_control_run_until(const char* point, bsm_handle* error);
void bsm_control_clear();
void bsm_control_fill_heap();
void bsm_control_release_heap();
bool bsm_control_module_linked(const char* name);
}
#endif
