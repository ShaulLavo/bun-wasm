// bun-wasm bootstrap. Evaluated once at startup with the `native` object
// (src/natives.rs). Installs the globals and returns `internal`: the hooks the
// Rust side calls (module loading, the event loop, error reporting).
(function (native) {
  "use strict";

  const apply = Reflect.apply;
  // Runtime modules load lazily, after user code can replace globals. They take these captures.
  const { Boolean } = globalThis;

  const uncurry = method => Function.prototype.call.bind(method);
  const internal = { native, sharedObjects: native.sharedObjects, primordials: Object.freeze({ Boolean }),
    stringIsWellFormed: uncurry(String.prototype.isWellFormed),
    // node:path's POSIX operations run on these before user code can replace them.
    stringIntrinsics: { slice: uncurry(String.prototype.slice), indexOf: uncurry(String.prototype.indexOf),
      lastIndexOf: uncurry(String.prototype.lastIndexOf), Int32Array } };

  // Engine hooks for the formatter (inspect.js) and util.types.
  function isModuleNamespace(value) {
    const branded = native.isModuleNamespaceObject?.(value);
    if (branded !== undefined) return branded;
    return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === null &&
      Object.prototype.toString.call(value) === "[object Module]";
  }
  Object.assign(internal, {
    promiseState: native.promiseState,
    promiseResult: native.promiseResult,
    promiseThen: native.promiseThen,
    isProxy: native.isProxy,
    getProxyTarget: native.getProxyTarget,
    iteratorEntries: native.iteratorEntries,
    ownKeysInOrder: native.ownKeysInOrder,
    isPromise: native.isPromise,
    isError: native.isError,
    getSourceLine: native.getSourceLine,
    sourceColumn: native.sourceColumn,
    mapPosition: native.mapPosition,
    isESMNamespace: isModuleNamespace,
    isModuleNamespaceObject: isModuleNamespace,
  });
  const polyfills = new Map();

  // Lazily evaluate src/js/<name>.js; every file is a factory taking `internal`.
  internal.require = function requirePolyfill(name) {
    if (polyfills.has(name)) return polyfills.get(name);
    const factory = native.loadPolyfill(name);
    const exports = factory(internal);
    polyfills.set(name, exports);
    return exports;
  };

  // ERR_INVALID_ARG_TYPE's "Received ..." text for assert, util and events. Resolved here,
  // before user code runs, so their error paths never go through the polyfill loader.
  internal.describeReceived = internal.require("received_value").describeReceived;

  // --- stack traces ---------------------------------------------------------
  //
  // QuickJS-ng supports V8's Error.prepareStackTrace. We use it to print
  // frames in QuickJS's own format, but with positions mapped back to the
  // file on disk (source maps for transpiled code, the injected ESM
  // prologue), and without the Error subclass constructor frames that JSC
  // doesn't show either.

  function isErrorConstructor(fn) {
    return typeof fn === "function" && (fn === Error || fn.prototype instanceof Error);
  }

  internal.hasNativeStackTrace = internal.require("stack_capability");

  // V8 (the host engine in Chromium/Node): eval'd code (CommonJS) names its
  // file through //# sourceURL, and strict-mode frames hide their function,
  // so top-level code is recognised by its enclosing position (1:1).
  // Host JavaScriptCore captures text but ignores prepareStackTrace. Probe before
  // installing our formatter so native V8 CallSites stay native.
  const isV8 = native.engine === "host" && internal.hasNativeStackTrace;
  function v8TopLevel(site) {
    return typeof site.getEnclosingLineNumber === "function" && site.getEnclosingLineNumber() === 1 && site.getEnclosingColumnNumber() === 1;
  }

  // V8 places `new Error()` at `new`; Bun (JSC) at the constructor name.
  function pastNew(file, line, col) {
    let text;
    try {
      text = internal.getSourceLine && internal.getSourceLine(file, line);
    } catch {
      return col;
    }
    if (typeof text !== "string") return col;
    const m = /^new\s+/.exec(text.slice(col - 1));
    return m ? col + m[0].length : col;
  }

  function evalOriginFile(site) {
    if (typeof site.getEvalOrigin !== "function") return null;
    const origin = site.getEvalOrigin();
    const match = typeof origin === "string" && /\(([^()]+):\d+:\d+\)/.exec(origin);
    return match ? match[1] : null;
  }

  function formatPosition(file, line, col) {
    if (typeof line !== "number") return file;
    if (typeof col !== "number") return `${file}:${line}`;
    return `${file}:${line}:${col}`;
  }

  function callSiteName(file, site) {
    if (typeof file === "string" && file.startsWith("bunwasm:hot:")) return file;
    return internal.displayName ? internal.displayName(file, typeof site.isEval === "function" && site.isEval()) : file;
  }

  // The runtime's own code (its polyfills, and the Browser engine's host worker) is internal, as
  // Bun's native code is: Bun's stacks never show it, so the default text leaves its frames out.
  // A custom Error.prepareStackTrace still receives them, as Bun's formatters receive its own.
  function isRuntimeFrameFile(file) {
    return typeof file === "string" && file.startsWith("bun-wasm:");
  }

  // BUN_WASM_INTERNAL_FRAMES=1 keeps them, for debugging the runtime itself. An environment that
  // cannot be read yet hides them, so no unfiltered text reaches JavaScriptCore's stack cache.
  let runtimeFramesShown;
  function showRuntimeFrames() {
    if (runtimeFramesShown !== undefined) return runtimeFramesShown;
    try {
      runtimeFramesShown = native.env().BUN_WASM_INTERNAL_FRAMES === "1";
    } catch {
      return false;
    }
    return runtimeFramesShown;
  }
  internal.showRuntimeFrames = showRuntimeFrames;

  function callSiteFile(site) {
    return (typeof site.getScriptNameOrSourceURL === "function" && site.getScriptNameOrSourceURL()) || site.getFileName();
  }

  function isRuntimeCallSite(site) {
    const rawFile = callSiteFile(site);
    if (typeof rawFile !== "string" || rawFile.startsWith("bunwasm:hot:")) return false;
    return isRuntimeFrameFile(rawFile) || isRuntimeFrameFile(callSiteName(rawFile, site));
  }

  function isNativeCallSite(site) {
    if (site.isNative()) return true;
    return !callSiteFile(site) && !(typeof site.isEval === "function" && site.isEval()) && !evalOriginFile(site);
  }

  // V8 lists a module suspended in a top-level await among its async frames; JavaScriptCore
  // does not, so Bun never prints it.
  function isSuspendedProgram(site) {
    return isV8 && typeof site.isAsync === "function" && site.isAsync() && !site.getFunctionName() && v8TopLevel(site);
  }

  // The frames Bun would not show: the runtime's own, and native frames the runtime called, such
  // as the `apply` its event loop runs a callback through. A native frame called by user code,
  // like `forEach`, stays. Sites run from the innermost call outwards.
  // The tick pass (`internal.runTicks`, named after Bun's processTicksAndRejections) is the
  // one runtime frame Bun shows: it prints `tickPassFrame`, and the native call it runs a
  // callback through stays hidden. A program's own function of that name is an ordinary frame.
  function hiddenCallSites(callsites) {
    const hidden = new Array(callsites.length);
    let callerHidden = false;
    for (let i = callsites.length - 1; i >= 0; i--) {
      const site = callsites[i];
      if (isTickPass(site)) {
        hidden[i] = tickPass;
        callerHidden = true;
        continue;
      }
      hidden[i] = isRuntimeCallSite(site) || isSuspendedProgram(site) || callerHidden && isNativeCallSite(site);
      callerHidden = hidden[i];
    }
    return hidden;
  }

  const tickPass = "tick pass";
  // Bun's frame for its tick pass, a builtin at a fixed position.
  const tickPassFrame = "processTicksAndRejections (native:7:39)";
  internal.tickPassFrame = tickPassFrame;
  // The runtime's own script is `bun-wasm:bootstrap`. Node's frame of the same name on the
  // Browser fixture host (`node:internal/process/task_queues`) only maps to a host frame.
  function isTickPass(site) {
    return site.getFunctionName() === "processTicksAndRejections" && isRuntimeFrameFile(callSiteFile(site));
  }

  function syntaxCallSite(site, name, file) {
    return !isV8 && site.getFunction() === undefined && !name && file;
  }

  function formatCallSite(site, keepIdentity = false, anonymousFunction = false) {
    // The host engine loads modules from blob:/data: URLs; show their paths.
    const rawFile = (typeof site.getScriptNameOrSourceURL === "function" && site.getScriptNameOrSourceURL()) || site.getFileName() || evalOriginFile(site);
    const generated = native.engine === "host" && native.preparedSourceName(rawFile) !== undefined;
    const hotName = typeof rawFile === "string" && rawFile.startsWith("bunwasm:hot:");
    const file = callSiteName(rawFile, site);
    const name = site.getFunctionName();
    let line = site.getLineNumber();
    let col = site.getColumnNumber();
    // A syntax error's location: no function, just file and any known position.
    if (!anonymousFunction && syntaxCallSite(site, name, file)) return formatPosition(file, line, col);
    const hasCompletePosition = typeof line === "number" && typeof col === "number";
    if (hasCompletePosition && file && !internal.mappedCallSites?.has(site)) {
      const mapped = native.mapPosition(generated ? rawFile : file, line, col);
      if (mapped) [line, col] = mapped;
      if (isV8 && !generated) col = pastNew(file, line, col);
    }
    const shown = !keepIdentity && hotName ? internal.hotDisplayName?.(file) || file : file;
    // Module and script top-level code prints bare, like JSC.
    const topLevel = isV8 ? !name && v8TopLevel(site) : isTopLevel(site.getFunction());
    if (!anonymousFunction && (!name || name === "__bunwasm_cjs__") && file && typeof line === "number" && (topLevel || name === "__bunwasm_cjs__")) return formatPosition(shown, line, col);
    const label = name || "<anonymous>";
    if (site.isNative()) return `${label} (native)`;
    if (file === null || file === undefined) {
      const evalFrame = typeof site.isEval === "function" && site.isEval();
      return `${label} (${evalFrame ? "unknown" : "native"})`;
    }
    return `${label} (${formatPosition(shown, line, col)})`;
  }

  // CommonJS wrappers (registered by wrapperArguments) and ES module bodies,
  // which QuickJS represents as nameless functions printing as native code.
  const topLevelFunctions = new WeakSet();
  internal.topLevelFunctions = topLevelFunctions;
  function isTopLevel(fn) {
    if (typeof fn !== "function") return false;
    if (topLevelFunctions.has(fn)) return true;
    return Function.prototype.toString.call(fn).startsWith("function () {\n    [native code]");
  }

  // The first line of Bun's error.stack: JavaScriptCore's sanitized "name: message", which
  // reads data properties only, so no getter or Proxy trap runs. The name is the error's own or
  // its prototype's, the message the error's own. Any other capture target reads "Error".
  function dataSlot(holder, key) {
    let descriptor;
    try { descriptor = Reflect.getOwnPropertyDescriptor(holder, key); } catch { return undefined; }
    return descriptor !== undefined && "value" in descriptor ? descriptor : undefined;
  }

  // A Proxy prototype is skipped, as JavaScriptCore's inquiry skips it. Where the host cannot
  // tell a Proxy (a browser), a throwing trap reads as no name.
  const builtinErrorPrototypes = new Set([Error, TypeError, RangeError, ReferenceError, SyntaxError, EvalError, URIError]
    .concat(typeof AggregateError === "function" ? [AggregateError] : [])
    .map(constructor => constructor.prototype));
  function prototypeSlot(error, key) {
    const prototype = Object.getPrototypeOf(error);
    if (prototype === null || !builtinErrorPrototypes.has(prototype) && native.isProxy?.(prototype)) return undefined;
    return dataSlot(prototype, key);
  }

  function primitiveText(value) {
    if (typeof value === "symbol" || typeof value === "function" || typeof value === "object" && value !== null) return undefined;
    return String(value);
  }

  const isErrorValue = typeof Error.isError === "function" ? Error.isError : native.isError;
  function stackHeader(error) {
    if (!isErrorValue(error)) return "Error";
    const nameSlot = dataSlot(error, "name") ?? prototypeSlot(error, "name");
    const name = nameSlot === undefined || nameSlot.value === undefined ? "Error" : primitiveText(nameSlot.value) ?? "Error";
    const messageSlot = dataSlot(error, "message");
    const message = messageSlot === undefined ? "" : primitiveText(messageSlot.value) ?? "";
    return name + (name && message ? ": " : "") + message;
  }
  internal.stackHeader = stackHeader;

  // The frame lines of `stack`, after the error's header when it begins with one.
  function stackWithoutHeader(error, stack) {
    const header = stackHeader(error);
    if (stack === header) return "";
    return stack.startsWith(header + "\n") ? stack.slice(header.length + 1) : stack;
  }
  internal.stackWithoutHeader = stackWithoutHeader;

  Error.prepareStackTrace = function prepareStackTrace(error, callsites) {
    let start = 0;
    while (start < callsites.length - 1 && isErrorConstructorFrame(callsites[start])) start++;
    let out = stackHeader(error);
    let raw = "";
    const hidden = showRuntimeFrames() ? undefined : hiddenCallSites(callsites);
    // QuickJS captures past Error.stackTraceLimit, so hidden frames leave room for the program's.
    const limit = internal.capturedStackLimit?.(callsites);
    let shown = 0;
    for (let i = start; i < callsites.length; i++) {
      if (hidden?.[i] === true) continue;
      if (shown === limit) break;
      shown++;
      if (hidden?.[i] === tickPass) {
        out += `\n    at ${tickPassFrame}`;
        if (internal.hotRun) raw += `    at ${tickPassFrame}\n`;
        continue;
      }
      out +=`\n    at ${formatCallSite(callsites[i])}`;
      if (internal.hotRun) raw += `    at ${formatCallSite(callsites[i], true)}\n`;
    }
    if (internal.hotRun) internal.hotErrorStacks.set(error, raw);
    return out;
  };
  internal.defaultPrepareStackTrace = Error.prepareStackTrace;
  internal.hotErrorStacks = new WeakMap();

  function isErrorConstructorFrame(site) {
    return site.isConstructor() && isErrorConstructor(site.getFunction());
  }

  internal.formatCallSite = formatCallSite;
  internal.mappedCallSites = new WeakSet();

  // --- small path helpers (the full node:path lives in path.js) ------------

  function dirname(path) {
    const i = path.lastIndexOf("/");
    if (i < 0) return ".";
    if (i === 0) return "/";
    return path.slice(0, i);
  }

  function basename(path) {
    return path.slice(path.lastIndexOf("/") + 1);
  }

  function pathToFileHref(path) {
    // encodeURI leaves a few characters that URL paths must escape.
    return "file://" + encodeURI(path).replace(/[?#]/g, encodeURIComponent);
  }
  internal.dirname = dirname;
  internal.basename = basename;
  internal.pathToFileHref = pathToFileHref;

  function defineHidden(target, values) {
    for (const key of Object.keys(values)) {
      Object.defineProperty(target, key, {
        value: values[key],
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
  }
  internal.defineHidden = defineHidden;
  internal.require("stack_trace");

  function defineGlobal(name, value) {
    Object.defineProperty(globalThis, name, {
      value,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  internal.defineGlobal = defineGlobal;

  // Lazily computed global (evaluated on first access, then replaced by a
  // plain data property).
  function defineLazyGlobal(name, compute) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      enumerable: false,
      get() {
        const value = compute();
        defineGlobal(name, value);
        return value;
      },
      set(value) {
        defineGlobal(name, value);
      },
    });
  }

  // --- async context ----------------------------------------------------------
  //
  // QuickJS (patched in third_party/rquickjs-sys) keeps an async-context value
  // that promise reactions capture at then/await time and restore when they
  // run. Timers, ticks and immediates do the same here, so AsyncLocalStorage
  // follows the logical flow of a program.

  function runInContext(context, fn, thisArg, args) {
    const previous = native.getAsyncContext();
    native.setAsyncContext(context);
    try {
      return fn.apply(thisArg, args);
    } catch (error) {
      rememberThrown(error, context);
      throw error;
    } finally {
      native.setAsyncContext(previous);
    }
  }
  internal.runInContext = runInContext;
  // The context of the last callback an error escaped, for Bun's uncaught exception dispatch:
  // its handlers read the store current when the error goes uncaught, which is the outermost
  // callback's, since every inner one has unwound. Each escape overwrites the entry, so the
  // outermost callback wins and an error caught in one callback and rethrown from another gets
  // the second one's. Keyed by the error, so an error something caught keeps its entry only as
  // long as the error lives; a thrown primitive keeps the last escape. Declared after
  // runInContext, which first uses them only once a callback runs.
  const thrownContexts = new WeakMap();
  let thrownPrimitive = null;
  function rememberThrown(error, context) {
    if (error === null || (typeof error !== "object" && typeof error !== "function")) thrownPrimitive = { error, context };
    else thrownContexts.set(error, context);
  }
  // The context `error` escaped from, once; null for an error no callback threw.
  internal.takeThrownContext = function takeThrownContext(error) {
    if (error === null || (typeof error !== "object" && typeof error !== "function")) {
      const origin = thrownPrimitive !== null && thrownPrimitive.error === error ? { context: thrownPrimitive.context } : null;
      thrownPrimitive = null;
      return origin;
    }
    if (!thrownContexts.has(error)) return null;
    const context = thrownContexts.get(error);
    thrownContexts.delete(error);
    return { context };
  };

  // --- timers ---------------------------------------------------------------

  let timerSeq = 1;
  // Pending timers sorted by (when, seq).
  let timerQueue = [];
  let immediates = null;
  function immediateQueue() {
    if (!immediates) {
      const ImmediateQueue = internal.require("immediate_queue");
      immediates = new ImmediateQueue();
    }
    return immediates;
  }
  let immediateBatchRemaining = null;
  let refedTimers = 0;

  // Errors thrown by 'unhandledRejection' listeners that no uncaught exception handler claimed
  // (Bun's unhandled_error_counter; reportListenerError counts them). Bun prints each one and
  // goes on reporting. Its event loop then skips 'beforeExit' and exits 1 once it finds no
  // immediate queued at the start of an iteration (VirtualMachine::is_event_loop_alive); an
  // iteration that ran immediates still waits for and runs the next timer.
  let unclaimedErrors = 0;
  // Whether an immediate ran since runTimers last found nothing due.
  let immediateRan = false;
  // Set when nothing was due after immediates ran: the loop then waits for the next timer,
  // through as many bounded waits as that takes. A timer that runs clears it.
  let timerWait = false;
  // Whether the entry module's promise is still pending; the engines keep it current. Bun's
  // load_entry_point waits for that promise without looking at the error count, so the loop
  // stops only after it settles, or when nothing at all is left to wake it.
  internal.entryPending = false;
  // runTimers asks whenever no callback is due. `idle`: nothing else keeps the loop alive.
  function loopStopped(idle) {
    if (immediateRan) timerWait = !idle;
    immediateRan = false;
    if (unclaimedErrors === 0) return false;
    return idle || (!internal.entryPending && !timerWait);
  }

  function insertTimer(timer) {
    timer._queued = true;
    let lo = 0;
    let hi = timerQueue.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const other = timerQueue[mid];
      const before = other._when < timer._when || (other._when === timer._when && other._seq < timer._seq);
      if (before) lo = mid + 1;
      else hi = mid;
    }
    timerQueue.splice(lo, 0, timer);
    // A host-owned event loop (engine-host) may be idle waiting on a promise.
    if (native.wake) native.wake(timer._delay);
  }

  function removeTimer(timer) {
    if (!timer._queued) return;
    timer._queued = false;
    const i = timerQueue.indexOf(timer);
    if (i >= 0) timerQueue.splice(i, 1);
  }

  function scheduleTimer(timer, start) {
    timer._idleStartValue = start;
    timer._when = start + timer._delay;
    timer._seq = timerSeq++;
    insertTimer(timer);
  }

  // A Timeout stays active (not `_destroyed`, and counted as a ref) from
  // scheduling until it is cleared, or until a one-shot callback returns
  // without re-arming it through refresh() or an _idleStart write.
  class Timeout {
    constructor(callback, delay, args, repeat) {
      this._id = timerSeq;
      this._callback = callback;
      this._args = args;
      this._delay = delay;
      this._repeat = repeat;
      this._ref = true;
      this._active = true;
      this._cleared = false;
      this._queued = false;
      this._context = native.getAsyncContext();
      timersById.set(this._id, this);
      refedTimers++;
      scheduleTimer(this, native.now());
    }
    ref() {
      if (!this._ref && this._active) refedTimers++;
      this._ref = true;
      return this;
    }
    unref() {
      if (this._ref && this._active) refedTimers--;
      this._ref = false;
      return this;
    }
    hasRef() {
      return this._ref && this._active;
    }
    // Like Node and Bun, refresh() re-arms a timer that already fired, but not
    // one that was cleared.
    refresh() {
      if (this._cleared) return this;
      if (!this._active) {
        this._active = true;
        if (this._ref) refedTimers++;
        timersById.set(this._id, this);
      }
      removeTimer(this);
      scheduleTimer(this, native.now());
      return this;
    }
    close() {
      cancelTimer(this);
      return this;
    }
    get _destroyed() {
      return !this._active;
    }
    get _idleStart() {
      return this._idleStartValue;
    }
    // Node's deadline is _idleStart + _idleTimeout, so Next.js writes
    // `t2._idleStart = t1._idleStart` to make two timers fire together.
    set _idleStart(value) {
      this._idleStartValue = value;
      if (!this._queued || typeof value !== "number" || !Number.isFinite(value)) return;
      const seq = this._seq;
      removeTimer(this);
      this._when = Math.max(0, value + this._delay);
      this._seq = seq;
      insertTimer(this);
    }
    [Symbol.toPrimitive]() {
      return this._id;
    }
  }

  function retireTimer(timer) {
    if (!timer._active) return;
    timer._active = false;
    if (timer._ref) refedTimers--;
    timersById.delete(timer._id);
  }

  function cancelTimer(timer) {
    if (!timer) return;
    timer._cleared = true;
    retireTimer(timer);
    removeTimer(timer);
  }

  const timersById = new Map();

  function normalizeDelay(delay) {
    const ms = Number(delay);
    if (!(ms >= 1) || ms > 2147483647) return 1;
    return ms;
  }

  function checkCallback(callback) {
    if (typeof callback === "function") return;
    const err = new TypeError(`The "callback" argument must be of type function. Received ${internal.describe(callback)}`);
    err.code = "ERR_INVALID_ARG_TYPE";
    throw err;
  }

  function setTimeout(callback, delay, ...args) {
    checkCallback(callback);
    if (internal.fakeTimers?.active) return internal.fakeTimers.schedule(callback, delay, args, "timeout");
    return realSetTimeout(callback, delay, ...args);
  }

  function realSetTimeout(callback, delay, ...args) {
    checkCallback(callback);
    return new Timeout(callback, normalizeDelay(delay), args, false);
  }

  function setInterval(callback, delay, ...args) {
    checkCallback(callback);
    if (internal.fakeTimers?.active) return internal.fakeTimers.schedule(callback, delay, args, "interval");
    return new Timeout(callback, normalizeDelay(delay), args, true);
  }

  // Node and Bun accept a timer's primitive id as a string, written exactly as
  // String(id) prints it: no sign, spaces or leading zeros.
  const timerIdString = /^[1-9][0-9]{0,15}$/;

  function lookupTimer(handle) {
    if (handle instanceof Timeout) return handle;
    if (typeof handle === "number") return timersById.get(handle);
    if (typeof handle === "string" && timerIdString.test(handle)) return timersById.get(Number(handle));
    return undefined;
  }

  function clearTimeout(handle) {
    if (internal.fakeTimers?.clear(handle)) return;
    realClearTimeout(handle);
  }

  function realClearTimeout(handle) {
    cancelTimer(lookupTimer(handle));
  }

  class Immediate {
    constructor(callback, args) {
      this._callback = callback;
      this._args = args;
      this._ref = true;
      this._active = true;
      this._running = false;
      this._context = native.getAsyncContext();
    }
    ref() {
      this._ref = true;
      return this;
    }
    unref() {
      this._ref = false;
      return this;
    }
    hasRef() {
      return this._ref && this._active;
    }
    // Node and Bun report a running immediate as not destroyed until its
    // callback returns or clears it, though it no longer holds a ref.
    get _destroyed() {
      return !this._active && !this._running;
    }
  }

  function setImmediate(callback, ...args) {
    checkCallback(callback);
    if (internal.fakeTimers?.active) return internal.fakeTimers.schedule(callback, 0, args, "immediate");
    return realSetImmediate(callback, ...args);
  }

  function realSetImmediate(callback, ...args) {
    checkCallback(callback);
    const immediate = new Immediate(callback, args);
    immediateQueue().push(immediate);
    if (native.wake) native.wake(0);
    return immediate;
  }

  function queueSelectedTask(callback) {
    checkCallback(callback);
    const immediate = new Immediate(callback, []);
    const queue = immediateQueue();
    const previousLength = queue.length;
    let reserved = false;
    try {
      queue.pushFront(immediate);
      if (immediateBatchRemaining !== null) { immediateBatchRemaining++; reserved = true; }
      if (native.wake) native.wake(0);
      return immediate;
    } catch (error) {
      immediate._active = false;
      if (!reserved && immediateBatchRemaining !== null && queue.length > previousLength) immediateBatchRemaining++;
      throw error;
    }
  }

  function clearImmediate(immediate) {
    if (internal.fakeTimers?.clear(immediate)) return;
    realClearImmediate(immediate);
  }

  function realClearImmediate(immediate) {
    if (!(immediate instanceof Immediate)) return;
    immediate._active = false;
    immediate._running = false;
  }

  // Like Node's listOnTimeout, a repeating timer is re-armed after its
  // callback from the time it fired, overriding refresh() or _idleStart writes
  // made inside the callback, so it can never become due again in this phase.
  function runOneTimer(now) {
    const timer = timerQueue.shift();
    timer._queued = false;
    timerWait = false;
    try {
      runInContext(timer._context, timer._callback, timer, timer._args);
    } finally {
      finishTimer(timer, now);
    }
  }

  function finishTimer(timer, start) {
    if (!timer._repeat || !timer._active) {
      if (!timer._queued) retireTimer(timer);
      return;
    }
    removeTimer(timer);
    scheduleTimer(timer, start);
  }

  // Node's timers phase: every timer due when the phase starts runs before the
  // next immediate, even one an earlier timer in the phase queued.
  let timerPhaseEnd = null;

  function runDueTimer() {
    if (timerQueue.length === 0 || timerQueue[0]._when > timerPhaseEnd) {
      timerPhaseEnd = null;
      return false;
    }
    runOneTimer(native.now());
    return true;
  }

  function reportCallbackError(err) {
    if (internal.exitStarted || native.isExecutionUnwind?.(err)) throw err;
    if (typeof internal.handleUncaught !== "function") throw err;
    if (!internal.handleUncaught(err)) {
      internal.exitStarted = true;
      native.exit(1);
    }
  }

  // Called by the Rust event loop. Runs at most one callback so microtasks
  // drain between callbacks. Returns 0 when another turn is ready, the delay in ms
  // until the next timer, -1 when nothing keeps the process alive, or -2 (LOOP_STOPPED)
  // when an unclaimed error stops the loop without 'beforeExit' (loopStopped above).
  internal.runTimers = function runTimers() {
    const workerProgress = internal.workerPump && internal.workerPump();
    if (timerPhaseEnd !== null && runDueTimer()) return 0;
    // Immediates first: like Bun, setImmediate callbacks queued by the
    // main script run before even a due setTimeout(0).
    if (immediateBatchRemaining === null) immediateBatchRemaining = immediates?.length || 0;
    let batchThrew = false;
    while (immediateBatchRemaining > 0 && immediates && immediates.length > 0) {
      immediateBatchRemaining--;
      const immediate = immediates.shift();
      if (!immediate._active) continue;
      immediate._active = false;
      immediateRan = true;
      immediate._running = true;
      let threw = false;
      try {
        runInContext(immediate._context, immediate._callback, immediate, immediate._args);
      } catch (err) {
        threw = true;
        batchThrew = true;
        reportCallbackError(err);
      } finally {
        immediate._running = false;
      }
      if (!threw) return 0;
      if (immediateBatchRemaining === 0 || !immediates || immediates.length === 0) {
        immediateBatchRemaining = null;
        return 0;
      }
    }
    immediateBatchRemaining = null;
    if (batchThrew) return 0;
    const now = native.now();
    if (timerQueue.length > 0 && timerQueue[0]._when <= now) {
      timerPhaseEnd = now;
      runOneTimer(now);
      return 0;
    }
    if (immediates?.length || workerProgress || internal.pendingIo > 0) return 0;
    const idle = refedTimers <= 0 && !internal.messagePortRefs.size;
    if (loopStopped(idle)) return -2;
    if (idle) return -1;
    // Unref'd timers at the front don't keep us alive but still fire if a
    // ref'd one is pending later.
    return timerQueue.length ? Math.max(0.01, timerQueue[0]._when - now) : 1000;
  };
  internal.pendingIo = 0;
  internal.messagePortRefs = new Set();
  internal.loopState = () => ({
    refedTimers,
    immediates: immediates?.length || 0,
    ticks: tickQueue.length,
    pendingIo: internal.pendingIo,
    messagePortRefs: internal.messagePortRefs.size,
    networkHandles: internal.ioPending(),
  });
  internal.require("exit_provenance");
  // Replaced by net.js when a networking host is present.
  internal.ioPending = () => 0;
  internal.pumpIo = () => false;
  internal.removeIoWaiter = () => {};
  internal.cancelIoWaiters = () => {};
  internal.require("loop_scheduler");

  // --- process.nextTick -------------------------------------------------------

  const tickQueue = [];
  let drainingTicks = false;

  internal.nextTick = function nextTick(callback, ...args) {
    checkCallback(callback);
    if (tickQueue.length === 0 && !drainingTicks) native.scheduleTick();
    tickQueue.push([callback, args, native.getAsyncContext()]);
  };

  // Named after Bun's tick pass, whose frame error.stack shows (see hiddenCallSites).
  internal.runTicks = function processTicksAndRejections() {
    drainingTicks = true;
    try {
      while (tickQueue.length > 0) {
        const [callback, args, context] = tickQueue.shift();
        try {
          runInContext(context, callback, undefined, args);
        } catch (err) {
          reportCallbackError(err);
        }
      }
    } finally {
      drainingTicks = false;
      if (tickQueue.length > 0) native.scheduleTick();
    }
  };

  function queueMicrotask(callback) {
    checkCallback(callback);
    // Errors thrown by a microtask are uncaught exceptions, not rejections.
    // Microtask hop; the callback handles its own errors.
    void Promise.resolve().then(() => {
      try {
        callback();
      } catch (err) {
        reportCallbackError(err);
      }
    });
  }

  defineGlobal("setTimeout", setTimeout);
  defineGlobal("setInterval", setInterval);
  defineGlobal("clearTimeout", clearTimeout);
  defineGlobal("clearInterval", clearTimeout);
  defineGlobal("setImmediate", setImmediate);
  defineGlobal("clearImmediate", clearImmediate);
  defineGlobal("queueMicrotask", queueMicrotask);
  // Node's lib/timers.js: a getter-only, non-configurable accessor that
  // util.promisify uses, without loading node:util or the promises module.
  const promisifyCustom = Symbol.for("nodejs.util.promisify.custom");
  for (const [fn, name] of [[setTimeout, "setTimeout"], [setInterval, "setInterval"], [setImmediate, "setImmediate"]]) {
    Object.defineProperty(fn, promisifyCustom, {
      enumerable: true,
      configurable: false,
      get() {
        return internal.builtin("node:timers/promises")[name];
      },
    });
  }
  internal.realTimers = {
    setTimeout: realSetTimeout,
    clearTimeout: realClearTimeout,
    setImmediate: realSetImmediate,
    queueSelectedTask,
    clearImmediate: realClearImmediate,
  };
  internal.timers = { setTimeout, setInterval, clearTimeout, clearInterval: clearTimeout, setImmediate, clearImmediate, Timeout, Immediate };

  // Short description of a value for ERR_INVALID_ARG_TYPE messages.
  internal.describe = function describe(value) {
    if (value === null) return "null";
    if (value === undefined) return "undefined";
    if (typeof value === "function") return `function ${value.name}`;
    if (typeof value === "object") {
      const name = value.constructor && value.constructor.name;
      return name ? `an instance of ${name}` : "an instance of Object";
    }
    let shown = String(value);
    if (shown.length > 28) shown = shown.slice(0, 25) + "...";
    if (typeof value === "string") shown = `'${shown}'`;
    return `type ${typeof value} (${shown})`;
  };

  // --- CommonJS ---------------------------------------------------------------

  const moduleCache = Object.create(null);
  const esmNamespaces = new WeakMap();
  let mainModule;
  const compileModule = internal.require("module_compile");

  class Module {
    constructor(id, parent) {
      this.id = id;
      this.filename = id;
      this.path = dirname(id);
      this.exports = {};
      this.loaded = false;
      this.children = [];
      this.paths = nodeModulePaths(this.path);
      defineHidden(this, { parent });
    }
    _compile(content, filename) {
      const wrapper = compileModule(content, filename);
      return apply(wrapper, this.exports, wrapperArguments(this, wrapper, filename));
    }
  }

  function nodeModulePaths(dir) {
    const paths = [];
    let current = dir.startsWith("/") ? dir : internal.require("path").posix.resolve(native.cwd(), dir);
    for (;;) {
      if (basename(current) !== "node_modules") paths.push((current === "/" ? "" : current) + "/node_modules");
      if (current === "/") break;
      current = dirname(current);
    }
    return paths;
  }

  function isBuiltinId(id) {
    return Object.prototype.hasOwnProperty.call(internal.builtinFactories, id) || id.startsWith("node:") || id === "bun" || id.startsWith("bun:");
  }

  function isRegisteredBuiltin(spec) {
    if (typeof spec !== "string") return false;
    const factories = internal.builtinFactories;
    if (Object.prototype.hasOwnProperty.call(factories, spec)) return true;
    return !spec.startsWith("node:") && Object.prototype.hasOwnProperty.call(factories, "node:" + spec);
  }

  function loadModule(path, format) {
    const cached = moduleCache[path];
    if (cached) return cached;
    const kind = format || native.moduleFormat(path);
    const mod = new Module(path, undefined);
    moduleCache[path] = mod;
    evaluateModule(mod, path, kind);
    return mod;
  }

  // The entry points outside require(): the main module and ES module imports.
  function evaluateModule(mod, path, kind) {
    try {
      const wrapper = moduleWrapper(mod, path, kind);
      if (wrapper) apply(wrapper, mod.exports, wrapperArguments(mod, wrapper, path));
      if (kind === "esm") selectCommonJsExport(mod);
    } catch (err) {
      delete moduleCache[path];
      throw err;
    }
    mod.loaded = true;
  }

  function selectCommonJsExport(mod) {
    const namespace = mod.exports;
    const common = namespace["module.exports"];
    if (common == null) return;
    esmNamespaces.set(mod, namespace);
    mod.exports = common;
  }

  // Data formats fill mod.exports here. Code formats return their compiled wrapper, and the
  // caller runs it: a frame of this function under the module body would stay live for every
  // nested require (docs/stack-limits.md).
  function moduleWrapper(mod, path, kind) {
    if (kind === "json") {
      mod.exports = JSON.parse(native.readFileUtf8(path));
      return undefined;
    }
    if (kind === "html") {
      mod.exports = internal.require("html_server").create(path);
      return undefined;
    }
    if (kind === "text") {
      mod.exports = native.readFileUtf8(path);
      return undefined;
    }
    if (kind !== "esm") return native.compileCjs(path);
    // The host engine can't evaluate an ES module synchronously: it runs
    // the module converted to CommonJS by Bun's bundler instead.
    if (native.compileEsmAsCjs) return native.compileEsmAsCjs(path);
    mod.exports = native.requireEsm(path);
    return undefined;
  }

  function wrapperArguments(mod, wrapper, path) {
    topLevelFunctions.add(wrapper);
    const args = [mod.exports, makeRequire(path, mod), mod, path, dirname(path)];
    if (wrapper.length !== 6) return args;
    const meta = Object.create(null);
    internal.initImportMeta(meta, path, mod === mainModule);
    args.push(meta);
    return args;
  }

  // require.resolve and import.meta.resolve name what a mock.module() key replaces (its file
  // path or builtin name), as Bun does, not the key that loading uses.
  function mockedTarget(resolved) {
    return typeof resolved === "string" && resolved.startsWith("bun:plugin:") ? native.mockTarget(resolved) ?? resolved : resolved;
  }
  internal.mockedTarget = mockedTarget;

  function resolveFrom(spec, parent, options) {
    if (typeof spec !== "string") {
      const err = new TypeError(`The "id" argument must be of type string. Received ${internal.describe(spec)}`);
      err.code = "ERR_INVALID_ARG_TYPE";
      throw err;
    }
    return internal.builtin("node:module")._resolveFilename(spec, parent, false, options);
  }

  // Method dispatch preserves hook receivers without a native Reflect.apply reentry on
  // QuickJS. The loader runs the module body directly; preparatory calls return before it.
  // See docs/stack-limits.md for the separate native and ordinary bytecode frame budgets.
  function requireFunction(owner) {
    return function require(spec) {
      if (owner) return owner.require(spec);
      const parent = this;
      if (typeof spec === "string" && spec.startsWith("internal/") && globalThis.process.env.BUN_FEATURE_FLAG_INTERNAL_FOR_TESTING === "1") {
        const exposed = internal.require("node_stream_internals").modules;
        if (Object.prototype.hasOwnProperty.call(exposed, spec)) return exposed[spec];
        // Group lane ledger counts for the shared-group fixtures; read only.
        const lanes = internal.sharedObjects?.groupLanes;
        if (spec === "internal/bunwasm/group-lanes" && lanes) return { census: () => lanes.census() };
      }
      const resolved = typeof spec === "string" && spec.startsWith("node:")
        ? native.resolve(spec, parent.filename, true)
        : resolveFrom(spec, parent);
      if (isBuiltinId(resolved)) return internal.builtin(resolved);
      internal.hotFileRequire?.();
      const cached = moduleCache[resolved];
      if (cached) return cached.exports;
      const kind = native.moduleFormat(resolved);
      const mod = new Module(resolved, undefined);
      moduleCache[resolved] = mod;
      try {
        const wrapper = moduleWrapper(mod, resolved, kind);
        if (wrapper) apply(wrapper, mod.exports, wrapperArguments(mod, wrapper, resolved));
        if (kind === "esm") selectCommonJsExport(mod);
      } catch (err) {
        delete moduleCache[resolved];
        throw err;
      }
      mod.loaded = true;
      return mod.exports;
    };
  }
  const moduleRequire = requireFunction(undefined);
  defineHidden(Module.prototype, { require: moduleRequire });

  function makeRequire(fromPath, mod) {
    const parent = mod || new Module(fromPath, undefined);
    const require = requireFunction(parent);
    require.resolve = function resolve(spec, options) {
      const resolved = mockedTarget(resolveFrom(spec, parent, options));
      return resolved === "node:" + spec ? spec : resolved;
    };
    require.resolve.paths = function paths(spec) {
      if (typeof spec !== "string") {
        const err = new TypeError(`The "request" argument must be of type string. Received ${internal.describe(spec)}`);
        err.code = "ERR_INVALID_ARG_TYPE";
        throw err;
      }
      return isRegisteredBuiltin(spec) ? null : nodeModulePaths(dirname(fromPath));
    };
    require.cache = moduleCache;
    require.main = mainModule;
    require.extensions = { ".js": null, ".json": null, ".node": null };
    return require;
  }
  internal.makeRequire = makeRequire;
  internal.moduleCache = moduleCache;
  internal.Module = Module;
  internal.isBuiltinId = isBuiltinId;

  // ESM importing a non-ES module. Returns [namespace source, default export].
  internal.importNonEsm = function importNonEsm(path, format) {
    const exports = loadModule(path, format).exports;
    if (format === "cjs" && exports !== null && typeof exports === "object" && exports.__esModule) {
      const hasDefault = Object.prototype.hasOwnProperty.call(exports, "default");
      return [exports, hasDefault ? exports.default : exports];
    }
    return [exports, exports];
  };

  internal.initImportMeta = function initImportMeta(meta, path, isMain) {
    path = native.modulePath(path);
    defineHidden(meta, {
      url: pathToFileHref(path),
      dir: dirname(path),
      dirname: dirname(path),
      path,
      filename: path,
      file: basename(path),
      main: isMain,
      require: makeRequire(path, undefined),
      requireNamespace(spec) {
        const resolved = native.resolve(String(spec), path, false);
        const commonJsNamespace = internal.require("require_namespace");
        if (isBuiltinId(resolved)) return commonJsNamespace(internal.builtin(resolved));
        internal.hotFileRequire?.();
        const format = native.moduleFormat(resolved);
        const mod = loadModule(resolved, format);
        return format === "esm" ? esmNamespaces.get(mod) ?? mod.exports : commonJsNamespace(mod.exports);
      },
      resolve(spec) {
        const resolved = mockedTarget(native.resolve(String(spec), path, false));
        return isBuiltinId(resolved) || !resolved.startsWith("/") ? resolved : pathToFileHref(resolved);
      },
      resolveSync(spec) {
        return mockedTarget(native.resolve(String(spec), path, false));
      },
    });
    Object.defineProperty(meta, "env", {
      get: () => globalThis.process.env,
      configurable: true,
      enumerable: false,
    });
  };

  internal.runMain = function runMain(requested) {
    const scripts = internal.require("package_scripts");
    const stdin = requested.endsWith("/[stdin]") && native.mainArg() === "-";
    const path = stdin ? requested : scripts.resolve(requested);
    if (native.runMode() === "hot") {
      if (typeof path !== "string" || stdin || process.env.BUNWASM_WORKER_INIT) throw new Error("--hot supports only file-based ESM server entries, not package scripts, stdin or workers");
      internal.hotRun = internal.require("hot_run");
      return internal.hotRun.run(path);
    }
    if (typeof path !== "string") return scripts.run(path);
    if (!stdin && !native.exists(path)) {
      // A worker's missing entry reaches its parent as Node's require error, as in Bun.
      if (internal.workerError) throw Object.assign(new Error(`Cannot find module '${path}'`), { code: "MODULE_NOT_FOUND" });
      const err = new Error(`Module not found "${native.mainArg() || path}"`);
      err.code = "ERR_MODULE_NOT_FOUND";
      err.__bunwasmPlain = true;
      throw err;
    }
    const format = native.moduleFormat(path);
    if (format === "html") return internal.require("html_server").start(path);
    if (format === "esm") return internal.importModule(path);
    mainModule = new Module(path, null);
    mainModule.id = ".";
    moduleCache[path] = mainModule;
    evaluateModule(mainModule, path, format);
    return undefined;
  };
  internal.getMainModule = () => mainModule;

  // `bun test [args]`: the runner lives in bun_test.js. It sets
  // process.exitCode when tests fail.
  internal.runTests = function runTests(args) {
    internal.exitReason = "test-complete";
    return internal.require("bun_test").run(args);
  };
  // Pending async mock.module() factories settle before a module graph links.
  internal.importModule = (path) => {
    const ready = internal.mockImportReady?.(path);
    return ready ? ready.then(() => native.importModule(path)) : native.importModule(path);
  };

  // --- built-in modules -------------------------------------------------------

  const builtinCache = new Map();
  const builtinFactories = Object.create(null);
  internal.builtinFactories = builtinFactories;

  // A mock.module() whose async factory settled replaces the value require() saw before.
  internal.forgetBuiltin = (id) => builtinCache.delete(id);

  internal.builtin = function builtin(id) {
    if (builtinCache.has(id)) return builtinCache.get(id);
    const factory = builtinFactories[id];
    if (!factory) throw new Error(`Cannot find module '${id}'`);
    const exports = factory();
    builtinCache.set(id, exports);
    return exports;
  };

  // Modules whose `default` key is their default export, as for an ES module,
  // instead of the whole exports object: mock.module() results.
  const esmShapedBuiltins = new Set();
  internal.esmShapedBuiltins = esmShapedBuiltins;

  // [exports, default] for importing a builtin. Builtins marked __esModule
  // name their own default export.
  internal.builtinImport = function builtinImport(id) {
    const shaped = esmShapedBuiltins.has(id);
    const exports = shaped ? internal.mockImport(id) : internal.builtin(id);
    const named = shaped || (exports !== null && typeof exports === "object" && exports.__esModule === true);
    return [exports, named ? exports.default : exports];
  };

  // --- uncaught errors --------------------------------------------------------

  // Whether uncaught errors print in colour (Bun's enable_ansi_colors_stderr).
  function stderrColors() {
    try {
      return internal.require("pretty_output").stderr === true;
    } catch {
      return false;
    }
  }

  function printError(err, versionLine = true) {
    let text;
    try {
      text = internal.require("inspect").formatError(err, { colors: stderrColors() });
    } catch (_formatErr) {
      text = fallbackErrorText(err);
    }
    native.writeStderr(text.endsWith("\n") ? text : text + "\n");
    if (versionLine) printVersionLine();
  }

  // run_command.rs: `<r>\n<d>Bun v...<r>\n`.
  function printVersionLine() {
    const version = `Bun v${native.platformInfo.version} (WASI ${native.platformInfo.arch})`;
    native.writeStderr(stderrColors() ? `\u001b[0m\n\u001b[2m${version}\u001b[0m\n` : `\n${version}\n`);
  }
  internal.printError = printError;

  function fallbackErrorText(err) {
    if (!(err instanceof Error)) return `error: ${String(err)}\n`;
    // The label line below replaces the stack's own "Name: message" header.
    const frames = stackWithoutHeader(err, typeof err.stack === "string" ? err.stack : "");
    return `${err.name === "Error" ? "error" : err.name}: ${err.message}\n${frames}\n`;
  }

  function emitExit(code) {
    const process = globalThis.process;
    if (!process || process._exiting) return;
    process._exiting = true;
    function reportExitError(err) {
      // An exception inside an exit handler goes to the uncaught exception handlers, and is
      // fatal when none claims it.
      if (dispatchUncaught(err, false)) return;
      if (internal.workerError) internal.workerError(err);
      process.exitCode = 1;
      if (!internal.workerError) printError(err);
    }
    try {
      internal.hotRun?.dispose();
      try { internal.cancelIoWaiters(); }
      catch (err) { reportExitError(err); }
      process.emit("exit", code);
    } catch (err) {
      // An exit an 'exit' listener started (process.exit() on the browser engine) unwinds on,
      // after the cleanup below.
      if (internal.exitStarted) throw err;
      reportExitError(err);
    } finally {
      try {
        internal.finalizeWorkerChildren?.();
      } catch (err) {
        reportExitError(err);
      }
      try { internal.cancelIoWaiters(); }
      catch (err) { reportExitError(err); }
      try {
        native.tlsDispose();
      } catch (err) {
        reportExitError(err);
      }
      try {
        if (internal.workerExit) internal.workerExit((process.exitCode | 0) || code);
      } catch (err) {
        reportExitError(err);
      } finally {
        try { native.closeAllDirs(); }
        catch (err) { reportExitError(err); }
      }
    }
  }
  internal.emitExit = emitExit;

  function listenerCount(event) {
    const process = globalThis.process;
    return process && typeof process.listenerCount === "function" ? process.listenerCount(event) : 0;
  }

  // Plain messages like `Module not found "x"` print without a stack.
  function printFatal(err) {
    if (err && err.name === "ResolveMessage" && Array.isArray(err.notes)) {
      native.writeStderr(`${internal.require("resolve_message").format(err)}Bun v${native.platformInfo.version} (WASI ${native.platformInfo.arch})\n`);
      return;
    }
    if (err && typeof err.__bunwasmFormatted === "string") {
      native.writeStderr(`${err.__bunwasmFormatted}Bun v${native.platformInfo.version} (WASI ${native.platformInfo.arch})\n`);
      return;
    }
    if (err && err.__bunwasmPlain) {
      native.writeStderr(`error: ${err.message}\n\nBun v${native.platformInfo.version} (WASI ${native.platformInfo.arch})\n`);
      return;
    }
    printError(err);
  }

  internal.reportHotError = printFatal;

  internal.handleUncaught = function handleUncaught(err) {
    // Bun's test runner reports uncaught exceptions itself; the program's own listeners and
    // monitor never see them.
    const origin = internal.takeThrownContext?.(err);
    if (internal.testUncaught) {
      // The runner tells tests apart by its own async context, not the callback's.
      internal.testUncaught(err);
      return true;
    }
    const claimed = origin
      ? internal.runInContext(origin.context, () => dispatchUncaught(err, false), undefined, [])
      : dispatchUncaught(err, false);
    if (claimed) return true;
    fatalExit("uncaught-exception", 1, err);
    return false;
  };

  // A fatal error ends the run, a worker's included: report the error (when there is one),
  // emit 'exit' with the code, and exit with the code the listeners left.
  function fatalExit(reason, code, err, report = true) {
    const process = globalThis.process;
    if (report && internal.workerError) internal.workerError(err);
    internal.traceExit(reason, code, err);
    if (report && !internal.workerError) printFatal(err);
    process.exitCode = code;
    emitExit(code);
    internal.exitStarted = true;
    native.exit((process.exitCode | 0) || 0);
  }

  // Runs one uncaught exception handler. A throw from it is fatal with `code`, unless it is
  // the unwind of an exit the handler started (process.exit() on the browser engine).
  function runUncaughtHandler(handler, reason, code) {
    try {
      handler();
      return true;
    } catch (inner) {
      if (internal.exitStarted) throw inner;
      fatalExit(reason, code, inner);
      return false;
    }
  }

  // Bun__handleUncaughtException (BunProcess.cpp) and VirtualMachine::uncaught_exception: a
  // process._fatalException that is not callable exits 6, uncaughtExceptionMonitor sees the
  // error first, then the capture callback or else the 'uncaughtException' listeners claim it.
  // A throw from the capture callback exits 1, one from a listener 7 (1 in a worker).
  function dispatchUncaught(err, isRejection) {
    const process = globalThis.process;
    if (!process) return false;
    let fatalException = dispatchUncaught;
    try { fatalException = process._fatalException; }
    catch { /* Bun clears a throwing getter and goes on. */ }
    if (typeof fatalException !== "function") {
      fatalExit("uncaught-exception", 6, err, false);
      return true;
    }
    const origin = isRejection ? "unhandledRejection" : "uncaughtException";
    const listenerThrew = internal.workerError ? 1 : 7;
    if (listenerCount("uncaughtExceptionMonitor") > 0
      && !runUncaughtHandler(() => process.emit("uncaughtExceptionMonitor", err, origin), "uncaught-exception-handler", listenerThrew)) return true;
    const capture = internal.uncaughtCapture;
    if (capture) {
      runUncaughtHandler(() => capture(err, origin), "uncaught-exception-capture", 1);
      return true;
    }
    if (listenerCount("uncaughtException") === 0) return false;
    runUncaughtHandler(() => process.emit("uncaughtException", err, origin), "uncaught-exception-handler", listenerThrew);
    return true;
  }
  internal.dispatchUncaught = dispatchUncaught;

  // Promises reported to 'unhandledRejection' listeners. A handler attached to one later owes
  // it 'rejectionHandled' (Bun's RejectedPromiseQueue::markReported). Weak: a reported promise
  // that dies leaves it.
  const reportedRejections = new WeakSet();

  internal.handleRejection = function handleRejection(reason, promise) {
    // Bun's test runner reports unhandled rejections itself (VirtualMachine's
    // onUnhandledRejection for `bun test`); the program's own listeners never see them.
    if (internal.testRejection) {
      internal.testRejection(reason, promise);
      return true;
    }
    if (listenerCount("unhandledRejection") > 0) {
      if (promise !== null && typeof promise === "object") reportedRejections.add(promise);
      try {
        globalThis.process.emit("unhandledRejection", reason, promise);
      } catch (err) {
        // An exit a listener started (process.exit() on the browser engine) unwinds on.
        if (internal.exitStarted) throw err;
        reportListenerError(err);
      }
      return true;
    }
    if (internal.workerError) internal.workerError(reason);
    internal.traceExit("unhandled-rejection", 1, reason);
    if (!internal.workerError) printFatal(reason);
    // Bun reports exit code 0 to "exit" listeners here (and still exits 1).
    emitExit(0);
    return false;
  };

  // A throw from an 'unhandledRejection' listener is an uncaught exception (origin
  // 'uncaughtException', as Bun reports it). One that no handler claims is printed and counted;
  // the remaining rejections are still reported. In a worker it is fatal at once.
  function reportListenerError(err) {
    if (dispatchUncaught(err, false)) return;
    if (internal.workerError) {
      fatalExit("uncaught-exception", 1, err);
      return;
    }
    unclaimedErrors++;
    // Bun sets its exit code to 1 here; process.exitCode shows it only once a code was set.
    const process = globalThis.process;
    if (process.exitCode !== undefined) process.exitCode = 1;
    printError(err, false);
    // The browser engine's loop may be asleep until a later timer: have it look now.
    if (native.wake) native.wake(0);
  }

  // A promise got its first handler after it left the engine's rejection queue. Bun's
  // Bun__emitHandledPromiseEvent: 'rejectionHandled' with the promise, once, and only for
  // promises reported as unhandled. A throw from a listener is an uncaught exception.
  internal.handleRejectionHandled = function handleRejectionHandled(promise) {
    if (!reportedRejections.delete(promise) || internal.exitStarted) return;
    if (listenerCount("rejectionHandled") > 0) globalThis.process.emit("rejectionHandled", promise);
  };

  // Bun's dispatch_on_before_exit: a throw goes to the uncaught exception handlers. Returns
  // whether listeners ran. The engine then runs the microtasks and ticks they queued, and
  // emits again only after loop work that this left alive (`loopAlive`).
  // The loop's own 'beforeExit' and 'exit' run outside every async context, as in Bun: an
  // enterWith() left by the entry module or a callback does not reach them.
  const outsideContext = (fn) => internal.runInContext(undefined, fn, undefined, []);
  internal.emitBeforeExit = function emitBeforeExit() {
    if (listenerCount("beforeExit") === 0) return false;
    const process = globalThis.process;
    try {
      outsideContext(() => process.emit("beforeExit", (process.exitCode | 0) || 0));
    } catch (err) {
      if (internal.exitStarted) throw err;
      if (!internal.handleUncaught(err)) {
        internal.exitStarted = true;
        native.exit(1);
      }
    }
    return true;
  };
  internal.loopAlive = () => refedTimers > 0 || Boolean(immediates?.length) || tickQueue.length > 0 || internal.ioPending() > 0;

  internal.beforeExit = function beforeExit() {
    const process = globalThis.process;
    if (unclaimedErrors > 0) return outsideContext(() => exitUnclaimed(process));
    const code = (process.exitCode | 0) || 0;
    outsideContext(() => emitExit(code));
    const finalCode = (process.exitCode | 0) || 0;
    internal.traceExit(internal.exitReason || "event-loop-drained", finalCode);
    return finalCode;
  };

  // After unclaimed listener errors Bun's 'exit' listeners see code 1 unless an exit code was set
  // after the last of them (reportListenerError), and the process exits 1 whatever they leave.
  function exitUnclaimed(process) {
    if (process.exitCode === undefined) process.exitCode = 1;
    emitExit(process.exitCode | 0);
    printVersionLine();
    internal.traceExit("uncaught-exception", 1);
    return 1;
  }

  // --- globals ----------------------------------------------------------------

  defineGlobal("global", globalThis);
  defineGlobal("self", globalThis);

  internal.mainPath = native.mainPath();
  internal.require("web")(defineGlobal, defineLazyGlobal);
  // The ReadableStream programs construct runs its source in the stream's construction context.
  defineGlobal("ReadableStream", internal.require("stream_context").ReadableStream);
  internal.require("readable_stream_methods"); // Bun's ReadableStream text/json/bytes/blob
  internal.require("stream_inspect"); // Bun's util.inspect.custom for the web stream classes
  internal.require("crypto")(defineGlobal);
  // process.env.TZ, once the engine applied it to local time: the Intl fallback's default zone
  // follows the zone ID the engine resolved. A zone the fallback's data cannot use keeps the
  // previous one; Intl never throws for it. Set before process, which applies the zone the
  // process started with.
  let fallbackIntl = null;
  let intlTimeZone;
  // The fallback's Date locale formatters by kind and locale (formatLocalDate below); they
  // format in the zone they were made in, so a zone change drops them.
  const localeFormats = new Map();
  const {
    getTime: dateGetTime, getTimezoneOffset: dateGetTimezoneOffset, getFullYear: dateGetFullYear,
    getMonth: dateGetMonth, getDate: dateGetDate, getHours: dateGetHours, getMinutes: dateGetMinutes,
    getSeconds: dateGetSeconds,
  } = Date.prototype;
  function applyIntlTimeZone() {
    const DateTimeFormat = fallbackIntl.DateTimeFormat;
    // FormatJS's data lacks Africa/Abidjan, which Bun knows as GMT all along (time_zone.ts).
    DateTimeFormat.tzData["Africa/Abidjan"] ??= [[-Infinity, "GMT", 0, false]];
    const previous = DateTimeFormat.__defaultTimeZone;
    try {
      DateTimeFormat.__setDefaultTimeZone(intlTimeZone);
      if (typeof new DateTimeFormat().resolvedOptions().timeZone !== "string") throw new RangeError(intlTimeZone);
      // FormatJS canonicalizes through its links (Asia/Kuala_Lumpur becomes Asia/Singapore);
      // the default keeps the zone the engine resolved, whose data FormatJS has, as Bun does.
      if (intlTimeZone !== undefined) DateTimeFormat.__defaultTimeZone = intlTimeZone;
    } catch {
      // Unknown to the fallback's zone data: the previous zone stays, as it was set.
      DateTimeFormat.__defaultTimeZone = previous;
    }
  }
  internal.setIntlTimeZone = zone => {
    intlTimeZone = zone;
    localeFormats.clear();
    if (fallbackIntl) applyIntlTimeZone();
  };
  internal.fallbackIntlLoaded = intl => {
    fallbackIntl = intl;
    if (intlTimeZone !== undefined) applyIntlTimeZone();
  };
  defineGlobal("process", internal.require("process"));
  // Node's setupWarningHandler: the default 'warning' listener and the warning flags.
  internal.require("process_warning");
  if (typeof globalThis.Temporal === "undefined") defineLazyGlobal("Temporal", () => internal.require("temporal").Temporal);
  defineGlobal("console", internal.require("console"));
  defineGlobal("Bun", internal.require("bun"));
  defineLazyGlobal("Buffer", () => internal.require("buffer").Buffer);
  function hasRealIntl() {
    if (native.engine === "host") return true;
    if (typeof globalThis.Intl === "undefined") return false;
    try {
      // JSC's WASI build has ICU but only root/English data. Check behavior,
      // not just constructor presence, so those partial builds get FormatJS.
      return new Intl.NumberFormat("de-DE").format(1234.5) === "1.234,5" &&
        new Intl.PluralRules("he").select(2) === "two";
    } catch {
      return false;
    }
  }
  const installIntlFallback = !hasRealIntl();
  if (installIntlFallback) {
    defineLazyGlobal("Intl", () => {
      const intl = internal.require("intl");
      internal.fakeTimers?.installIntl(intl);
      internal.fallbackIntlLoaded?.(intl);
      return intl;
    });
  }
  defineLazyGlobal("structuredClone", () => internal.require("structured_clone").structuredClone);
  if (typeof globalThis.WebAssembly === "undefined") defineLazyGlobal("WebAssembly", () => internal.require("webassembly"));
  // A group guest's workers share Module and Memory objects through its host. The polyfill
  // owns them, so it loads only when a worker actually sends or receives one.
  if (!internal.sharedObjects && native.wasm?.sharedMemorySupported?.()) {
    const group = () => { internal.require("webassembly"); return internal.groupSharedObjects; };
    internal.sharedObjects = {
      begin: () => group().begin(),
      // Nothing is owed before the polyfill has loaded, so this does not load it.
      settle: () => { internal.groupSharedObjects?.settle(); },
      read: reference => group().read(reference),
      readWasm: reference => group().readWasm(reference),
      wait: () => null,
      // MessagePort frames between this group's guests travel in group memory (worker_lane.ts).
      get groupLanes() { return internal.require("worker_lane"); },
    };
  }
  defineLazyGlobal("HTMLRewriter", () => internal.require("html_rewriter").HTMLRewriter);
  internal.require("builtins");
  internal.bunBuiltinGlobals = internal.require("bun_builtin_globals");
  internal.require("import_requests");
  internal.require("source_prepare");
  internal.require("function");
  internal.fakeTimers = internal.require("fake_timers");
  // Networking factories require the installed web globals.
  if (native.hostCaps?.lookup_start && native.hostCaps?.lookup_head) {
    internal.require("host_lookup").install();
  }
  if (process.env.BUNWASM_IPC_CHANNEL) internal.require("child_ipc").initialize();
  if (process.env.BUNWASM_WORKER_INIT) internal.require("worker_threads").initialize();

  // QuickJS prints local time without the zone's name; Bun's JavaScriptCore appends it, as in
  // "GMT-0500 (Eastern Standard Time)". zone_names.js holds ICU's names for every zone
  // (scripts/generate-zone-names.ts), so printing a date never loads Intl.
  if (installIntlFallback && native.engine === "quickjs") {
    const nativeToString = Date.prototype.toString;
    const nativeToTimeString = Date.prototype.toTimeString;
    // zone_names.js lists, per zone, "minutes:dst:name:day" entries: a name for that offset and
    // daylight flag from that day (since 1970, base 36) on; a key's first entry applies to every
    // earlier day too. Parsed once per zone, with the latest name for each daylight flag, which
    // an offset the table never saw (before 1970, a future rule) takes: JavaScriptCore names a
    // date by the zone's standard or daylight name.
    let zoneNames;
    const zoneTables = new Map();
    function zoneTable(zone) {
      let table = zoneTables.get(zone);
      if (table) return table;
      zoneNames ??= internal.require("zone_names");
      table = { keys: new Map(), latest: [[-1, undefined], [-1, undefined]] };
      for (const entry of (zoneNames.zones[zone] ?? "").split(",")) {
        if (!entry) continue;
        const [minutes, dst, index, day] = entry.split(":");
        const key = `${minutes}:${dst}`;
        const from = day === "0" ? -Infinity : parseInt(day, 36);
        const name = zoneNames.names[Number(index)];
        if (!table.keys.has(key)) table.keys.set(key, []);
        table.keys.get(key).push([from, name]);
        if (from >= table.latest[dst][0]) table.latest[dst] = [from, name];
      }
      zoneTables.set(zone, table);
      return table;
    }
    function zoneName(date) {
      const zone = internal.localTimeZone;
      if (zone === undefined || zone === "UTC") return "Coordinated Universal Time";
      const time = Reflect.apply(dateGetTime, date, []);
      const minutes = -Reflect.apply(dateGetTimezoneOffset, date, []);
      const dst = internal.localTimeZoneDaylight?.(time) ? 1 : 0;
      const table = zoneTable(zone);
      const day = Math.floor(time / 864e5);
      let name;
      for (const [from, value] of table.keys.get(`${minutes}:${dst}`) ?? []) if (from <= day) name = value;
      name ??= table.latest[dst][1];
      return name || gmtName(minutes);
    }
    // ICU's name for an offset with no name of its own, as in "GMT-03:00" (Etc/GMT+3).
    function gmtName(minutes) {
      if (minutes === 0) return "GMT";
      const abs = Math.abs(minutes);
      return `GMT${minutes < 0 ? "-" : "+"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
    }
    function withZoneName(date, text) {
      return Number.isNaN(Reflect.apply(dateGetTime, date, [])) ? text : `${text} (${zoneName(date)})`;
    }
    defineHidden(Date.prototype, {
      toString() {
        return withZoneName(this, Reflect.apply(nativeToString, this, []));
      },
      toTimeString() {
        return withZoneName(this, Reflect.apply(nativeToTimeString, this, []));
      },
    });
  }

  // Temporal probes Date's native locale methods during initialization. Install
  // these wrappers last so that probe does not eagerly load the Intl bundle.
  if (installIntlFallback) {
    defineHidden(Number.prototype, {
      toLocaleString(locales, options) {
        return new globalThis.Intl.NumberFormat(locales, options).format(Number(this));
      },
    });
    // Bun formats in en-US unless told otherwise, and so does the fallback Intl, so a call with
    // no arguments is built from the local fields without loading Intl: "1/15/2024, 7:00:00 AM".
    // Other calls keep one formatter per kind and locale until TZ changes (localeFormats).
    // QuickJS's own toLocaleString ignores its arguments and pads ("01/15/2024, 07:00:00 AM");
    // JavaScriptCore keeps its own.
    const dateLocaleMethods = {
      toLocaleDateString() {
        return formatLocalDate(this, "date", arguments[0], arguments[1]);
      },
      toLocaleTimeString() {
        return formatLocalDate(this, "time", arguments[0], arguments[1]);
      },
    };
    if (native.engine === "quickjs") {
      dateLocaleMethods.toLocaleString = function toLocaleString() {
        return formatLocalDate(this, "any", arguments[0], arguments[1]);
      };
    }
    defineHidden(Date.prototype, dateLocaleMethods);
    function formatLocalDate(date, kind, locales, options) {
      // A TypeError for a receiver that is not a Date, "Invalid Date" for NaN, as natively.
      const time = Reflect.apply(dateGetTime, date, []);
      if (Number.isNaN(time)) return "Invalid Date";
      const year = Reflect.apply(dateGetFullYear, date, []);
      if (locales === undefined && options === undefined && year > 0 && year < 10000) return defaultLocalDate(date, kind, year);
      // ICU prints a narrow no-break space before AM/PM; Bun's Date methods print a space.
      return localeFormat(kind, locales, options).format(time).replace(/ /g, " ");
    }
    function defaultLocalDate(date, kind, year) {
      const day = `${Reflect.apply(dateGetMonth, date, []) + 1}/${Reflect.apply(dateGetDate, date, [])}/${year}`;
      if (kind === "date") return day;
      const hours = Reflect.apply(dateGetHours, date, []);
      const minutes = String(Reflect.apply(dateGetMinutes, date, [])).padStart(2, "0");
      const seconds = String(Reflect.apply(dateGetSeconds, date, [])).padStart(2, "0");
      const time = `${hours % 12 || 12}:${minutes}:${seconds} ${hours < 12 ? "AM" : "PM"}`;
      return kind === "time" ? time : `${day}, ${time}`;
    }
    function localeFormat(kind, locales, options) {
      const key = options === undefined && (locales === undefined || typeof locales === "string") ? `${kind}|${locales}` : undefined;
      let format = key === undefined ? undefined : localeFormats.get(key);
      if (format) return format;
      format = new globalThis.Intl.DateTimeFormat(locales, localeOptions(kind, options));
      if (key !== undefined) localeFormats.set(key, format);
      return format;
    }
    // ECMA-402 ToDateTimeOptions(options, "any", "all") for toLocaleString: the date and time
    // defaults apply only when the options choose no field or style of their own. The date and
    // time methods add theirs under the given options, as before.
    const dateTimeFields = ["weekday", "year", "month", "day", "dayPeriod", "hour", "minute", "second", "fractionalSecondDigits", "dateStyle", "timeStyle"];
    function localeOptions(kind, options) {
      if (kind === "date") return Object.assign({ year: "numeric", month: "numeric", day: "numeric" }, options);
      if (kind === "time") return Object.assign({ hour: "numeric", minute: "2-digit", second: "2-digit" }, options);
      if (options != null && dateTimeFields.some(field => options[field] !== undefined)) return options;
      return Object.assign({ year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" }, options);
    }
  }

  return internal;
})
