struct RequirePromises {
  bsm_handle loading = 0, bridge = 0, evaluation = 0, derived = 0;
  RequirePromises() { bsm_control_require_promises(&loading, &bridge, &evaluation, &derived); }
  ~RequirePromises() {
    bsm_release(loading); bsm_release(bridge); bsm_release(evaluation); bsm_release(derived);
  }
};

Value require_module(const std::string& name) {
  bsm_handle out = 0;
  check(bsm_require(name.data(), name.size(), &out), "require creates bridge");
  return Value(out);
}

void clean_ownership() {
  check(rejected.empty(), "require promises never reported");
  check(uncaught.empty(), "require failure stays caught");
  for (const auto& event : rejectionEvents) { bsm_release(event.promise); bsm_release(event.reason); }
  rejectionEvents.clear();
  bsm_control_clear();
}

void require_poisoning(unsigned operation, const char* property) {
  const std::string name = "owned-poison-" + std::to_string(operation) + "-" + property;
  const bool constructor = !strcmp(property, "constructor");
  sources[name] = constructor
      ? "export let answer; await { then(r) { globalThis.resumeSlow = r; } }; answer = 42;"
      : "export let answer; await new Promise(r => globalThis.resumeSlow = r); answer = 42;";
  Value save(script("globalThis.poisonReads = 0; globalThis.descriptors = [Object.getOwnPropertyDescriptor(Promise.prototype, 'then'), Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor'), Object.getOwnPropertyDescriptor(Promise, Symbol.species)];"));
  std::string poison;
  if (!strcmp(property, "removed")) poison = "Promise.prototype.then = undefined;";
  if (!strcmp(property, "getter")) poison = "Object.defineProperty(Promise.prototype, 'then', { configurable: true, get() { poisonReads++; throw 'public then'; } });";
  if (!strcmp(property, "replacement")) poison = "Promise.prototype.then = function () { poisonReads++; };";
  if (constructor) poison = "Object.defineProperty(Promise.prototype, 'constructor', { configurable: true, get() { poisonReads++; throw 'public constructor'; } });";
  if (!strcmp(property, "species")) poison = "Object.defineProperty(Promise, Symbol.species, { configurable: true, get() { poisonReads++; throw 'public species'; } });";
  Value changed(script(poison.c_str()));
  bsm_handle out = 0;
  bool ok = operation == 0 ? bsm_import(name.data(), name.size(), &out)
      : operation == 1 ? bsm_eval_module(sources[name].data(), sources[name].size(), name.data(), name.size(), &out)
      : bsm_require(name.data(), name.size(), &out);
  check(ok, "poisoned operation creates promise");
  Value result(out);
  bsm_control_mark_handled(result.handle);
  jobs();
  check(bsm_promise_state(result.handle) == 0, "poisoned operation waits");
  if (operation == 2) {
    RequirePromises p;
    check(p.derived && bsm_same_value(p.bridge, result.handle), "pending branch has owned derived promise");
  }
  Value resume(script("resumeSlow();"));
  jobs();
  check(bsm_promise_state(result.handle) == 1, "sealed adoption fulfills under poison");
  if (operation != 1) {
    Value ns(bsm_promise_result(result.handle));
    install("poisonNamespace", ns.handle);
    Value verify(script("if (poisonNamespace.answer !== 42) throw new Error('namespace');"));
  }
  Value restore(script("Object.defineProperty(Promise.prototype, 'then', descriptors[0]); Object.defineProperty(Promise.prototype, 'constructor', descriptors[1]); Object.defineProperty(Promise, Symbol.species, descriptors[2]); if (poisonReads !== 0) throw new Error('public promise read');"));
  clean_ownership();
}

void ownership_poisoning() {
  for (const char* property : {"removed", "getter", "replacement"}) require_poisoning(2, property);
  for (unsigned operation = 0; operation < 3; ++operation) {
    require_poisoning(operation, "constructor");
    require_poisoning(operation, "species");
  }
}

void owned_rejections() {
  for (const char* body : {"throw globalThis.ownedReason;", "await 0; throw globalThis.ownedReason;"}) {
    const std::string name = "owned-rejection-" + std::to_string(sources.size());
    Value reason(script("globalThis.ownedReason = new Error('owned'); ownedReason"));
    sources[name] = body;
    Value result(require_module(name));
    jobs();
    check(bsm_promise_state(result.handle) == 2, "owned rejection settles bridge");
    Value error(bsm_promise_result(result.handle));
    check(bsm_same_value(error.handle, reason.handle), "rejection reason identity");
    Value repeat(require_module(name));
    jobs();
    Value again(bsm_promise_result(repeat.handle));
    check(bsm_same_value(again.handle, reason.handle), "cached evaluation error identity");
    clean_ownership();
  }
  sources["owned-missing"] = "import 'missing-owned-dependency';";
  Value missing(require_module("owned-missing"));
  jobs();
  check(bsm_promise_state(missing.handle) == 2, "missing dependency rejected");
  clean_ownership();
}

void owned_adoption(bool settled) {
  const std::string name = settled ? "owned-settled-adoption" : "owned-pending-adoption";
  Value setup(script(settled
      ? "globalThis.adoptionReason = {}; globalThis.adopted = Promise.reject(adoptionReason);"
      : "globalThis.adoptionReason = {}; globalThis.adopted = new Promise((_, r) => globalThis.rejectAdopted = r);"));
  sources[name] = "export function then(resolve) { resolve(globalThis.adopted); }";
  Value bridge(require_module(name));
  jobs();
  if (!settled) {
    check(bsm_promise_state(bridge.handle) == 0, "pending native adoption waits");
    Value reject(script("rejectAdopted(adoptionReason);"));
    jobs();
  }
  check(bsm_promise_state(bridge.handle) == 2, "adoption rejects owned bridge");
  Value reason(script("adoptionReason"));
  Value error(bsm_promise_result(bridge.handle));
  check(bsm_same_value(reason.handle, error.handle), "adoption keeps reason identity");
  clean_ownership();
}

void first_resolution_wins(bool pendingBranch, unsigned resolution) {
  const std::string name = "owned-first-" + std::to_string(pendingBranch) + "-" + std::to_string(resolution);
  std::string prefix = pendingBranch ? "await 0; " : "";
  sources[name] = prefix + "export function then(resolve, reject) { " +
      (resolution == 0 ? "resolve(7);" : resolution == 1 ? "reject(globalThis.firstReason);" : "resolve(globalThis.firstPending);") +
      " throw new Error('ignored second resolution'); }";
  Value setup(script("globalThis.firstReason = {}; globalThis.firstPending = new Promise(r => globalThis.finishFirst = r);"));
  Value bridge(require_module(name));
  jobs();
  if (resolution == 2) {
    check(bsm_promise_state(bridge.handle) == 0, "first pending adoption retained");
    Value finish(script("finishFirst(7);"));
    jobs();
  }
  check(bsm_promise_state(bridge.handle) == (resolution == 1 ? 2 : 1), "first resolution sets final state");
  Value result(bsm_promise_result(bridge.handle));
  if (resolution == 1) {
    Value expected(script("firstReason"));
    check(bsm_same_value(result.handle, expected.handle), "first rejection wins by identity");
  } else check(bsm_number(result.handle) == 7, "first fulfillment wins");
  clean_ownership();
}

void drain_owned() {
  bsm_handle error = 0;
  bsm_drain_jobs(&error);
  if (!error) return;
  bunsm_host_uncaught(error);
  bsm_release(error);
}

void assert_pending_async(bsm_handle bridge) {
  check(bsm_promise_state(bridge) == 0, "degraded bridge remains pending");
  Value error(bsm_error(1, "Cannot require an async module", 30));
  check(bsm_is_error(error.handle), "pending caller delivers async TypeError");
}

void setup_fault_module(const std::string& name, bool pending, bool thenable = false) {
  sources[name] = std::string(pending ? "await new Promise(r => globalThis.resumeFault = r); " : "") +
      (thenable ? "export function then(resolve) { resolve(7); }" : "export const answer = 42;");
}

unsigned hostFaultNth = 1;
void arm_host_fault() { bsm_control_fault("host-data", hostFaultNth, "oom"); }

void before_fault(const char* site) {
  const std::string name = std::string("owned-fault-") + site;
  setup_fault_module(name, false);
  bsm_control_fault(site, 1, "oom");
  bsm_handle out = 0;
  check(!bsm_require(name.data(), name.size(), &out), "before fault returns Err");
  Value error(out);
  bsm_control_fault("", 0, "");
  jobs();
  clean_ownership();
  Value retry(require_module(name));
  jobs();
  check(bsm_promise_state(retry.handle) == 1, "shallow retry after before fault");
  clean_ownership();
}

void handler_fault(const char* site, unsigned nth, bool pending) {
  const std::string name = std::string("owned-handler-fault-") + site + std::to_string(nth);
  setup_fault_module(name, pending);
  Value bridge(require_module(name));
  if (!strcmp(site, "host-data")) bsm_control_observe("require-after-evaluate", arm_host_fault);
  else bsm_control_fault(site, nth, "oom");
  jobs();
  check(bsm_promise_state(bridge.handle) == 2, "handler fault rejects result capability");
  bsm_control_fault("", 0, "");
  if (pending) {
    RequirePromises p;
    check(p.evaluation && bsm_promise_state(p.evaluation) == 0, "in-flight evaluation remains pending");
    Value resume(script("resumeFault();"));
    jobs();
  }
  clean_ownership();
  Value retry(require_module(name));
  jobs();
  check(bsm_promise_state(retry.handle) == 1, "completed record reusable after handler fault");
  clean_ownership();
}

void missing_dependency_fault() {
  clean_ownership();
  sources["fault-parent"] = "import 'fault-child'; export const answer = 42;";
  sources["fault-child"] = "export const answer = 42;";
  bsm_control_fault("module-load", 1, "oom");
  Value bridge(require_module("fault-parent"));
  RequirePromises p;
  check(rejectionEvents.size() == 2 && !rejectionEvents[0].handled && rejectionEvents[1].handled,
        "load failure reports then scrubs loading during require");
  check(bsm_same_value(rejectionEvents[0].promise, p.loading) && bsm_same_value(rejectionEvents[1].promise, p.loading),
        "both load transitions belong to loading");
  bsm_control_fault("", 0, "");
  jobs();
  check(bsm_promise_state(bridge.handle) == 2, "hook error reaches bridge");
  Value error(bsm_promise_result(bridge.handle));
  check(bsm_same_value(error.handle, rejectionEvents[0].reason), "hook error identity reaches caller");
  clean_ownership();
  Value repeat(require_module("fault-parent"));
  jobs();
  check(bsm_promise_state(repeat.handle) == 1, "load error retries at shallow depth");
  clean_ownership();
}

void settlement_fault(bool pending, bool thenable, bool insideAdoption) {
  const std::string name = "settlement-fault-" + std::to_string(pending) + std::to_string(thenable) + std::to_string(insideAdoption);
  setup_fault_module(name, pending, thenable);
  Value bridge(require_module(name));
  const bool pendingThen = pending && thenable;
  if (pendingThen) {
    jobs();
    bsm_control_observe("require-namespace-returned", arm_host_fault);
    Value resume(script("resumeFault();"));
  } else {
    hostFaultNth = insideAdoption ? 3 : pending ? 2 : 1;
    bsm_control_observe("require-after-evaluate", arm_host_fault);
  }
  drain_owned();
  bsm_control_fault("", 0, "");
  bsm_control_observe("", nullptr);
  RequirePromises p;
  check(p.loading && p.bridge && p.evaluation, "settlement exposes actual owned promises");
  if (insideAdoption) {
    check(bsm_promise_state(bridge.handle) == 2 && uncaught.empty(), "adoption-record OOM rejects bridge without uncaught");
  } else {
    assert_pending_async(bridge.handle);
    check(uncaught.size() == 1, "N1 delivers one uncaught");
    Value expected(script("'out of memory'"));
    check(bsm_same_value(expected.handle, uncaught[0]), "N1 uncaught is the OOM value");
    bsm_release(uncaught[0]);
    uncaught.clear();
  }
  check(rejected.empty(), "settlement fault has no rejection report");
  if (pending && !pendingThen) {
    Value resume(script("resumeFault();"));
    jobs();
  }
  clean_ownership();
  hostFaultNth = 1;
  Value repeat(require_module(name));
  jobs();
  check(bsm_promise_state(repeat.handle) == 1, "record survives settlement fault");
  clean_ownership();
}

void import_fault(const char* site, bool before, bool adoption) {
  const std::string name = std::string("import-fault-") + site + std::to_string(before) + std::to_string(adoption);
  setup_fault_module(name, true);
  if (before) bsm_control_fault(site, 1, "oom");
  bsm_handle out = 0;
  bool ok = bsm_import(name.data(), name.size(), &out);
  Value result(out);
  if (before) {
    check(!ok, "import result reaction allocation fails as Err");
    bsm_control_fault("", 0, "");
    jobs();
    clean_ownership();
    return;
  }
  check(ok, "import exposes result before callback fault");
  bsm_control_mark_handled(result.handle);
  if (adoption) bsm_control_observe("module-evaluate-returned", arm_host_fault);
  else if (!strcmp(site, "host-data")) bsm_control_observe("module-after-evaluate", arm_host_fault);
  else bsm_control_fault(site, 1, "oom");
  jobs();
  check(bsm_promise_state(result.handle) == 2, "import callback or adoption fault rejects its result");
  bsm_control_fault("", 0, "");
  bsm_control_observe("", nullptr);
  Value resume(script("resumeFault();"));
  jobs();
  clean_ownership();
}

void silent_fault() {
  sources["owned-silent"] = "export const answer = 42;";
  Value bridge(require_module("owned-silent"));
  bsm_control_fault("require-after-evaluate", 1, "silent");
  drain_owned();
  assert_pending_async(bridge.handle);
  clean_ownership();
}

void temporary_report_fault() {
  sources["owned-n3"] = "export let then; globalThis.armThen = f => { then = f; }; await 0;";
  Value bridge(require_module("owned-n3"));
  bsm_handle error = 0;
  check(bsm_control_run_until("require-namespace-returned", &error) && !error, "N3 setup stops before bridge adoption reaction");
  Value arm(script("armThen(function () {});"));
  bsm_control_fault("host-data", 1, "oom");
  jobs();
  assert_pending_async(bridge.handle);
  check(rejected.size() == 1 && uncaught.empty(), "N3 temporary allocation succeeds and reports exactly once");
  RequirePromises p;
  for (bsm_handle owned : {p.loading, p.bridge, p.evaluation, p.derived}) {
    check(!bsm_same_value(owned, rejected[0]), "N3 temporary is not a require-path promise");
  }
  Value reason(bsm_promise_result(rejected[0]));
  Value oom(script("'out of memory'"));
  check(bsm_same_value(reason.handle, oom.handle), "temporary rejects with OOM");
  bsm_control_mark_handled(rejected[0]);
  clean_ownership();
}

void ownership_controls() {
  puts("ownership poisoning");
  ownership_poisoning();
  owned_rejections();
  owned_adoption(false);
  owned_adoption(true);
  for (bool pending : {false, true}) {
    for (unsigned resolution = 0; resolution < 3; ++resolution) first_resolution_wins(pending, resolution);
  }
  for (const char* site : {"require-handler", "load-requested", "host-data"}) before_fault(site);
  handler_fault("namespace", 1, false);
  handler_fault("namespace-handler", 1, true);
  handler_fault("seal-derived", 1, true);
  handler_fault("host-data", 1, true);
  puts("ownership load-hook fault");
  missing_dependency_fault();
  puts("ownership settlement faults");
  settlement_fault(true, false, false);
  settlement_fault(false, true, false);
  settlement_fault(true, true, false);
  settlement_fault(true, false, true);
  puts("ownership import faults");
  import_fault("host-data", true, false);
  import_fault("host-data", false, false);
  import_fault("seal-forward", false, false);
  import_fault("host-data", false, true);
  silent_fault();
  puts("ownership temporary report fault");
  temporary_report_fault();
}
