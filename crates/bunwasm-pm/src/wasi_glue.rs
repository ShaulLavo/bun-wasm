//! Link-time runtime symbols expected by `bun_install` without JavaScriptCore:
//! - WHATWG `URL__*` backed by Rust `url::Url`
//! - `__bun_regex_*` backed by `regex_automata::meta::Regex`
//! - `Bun__parseDateTimeString` (ISO-8601 / RFC-2822 timestamps)
//! - `__bun_get_vm_ctx` + unreachable dispatch-table stubs for JSC/other-CLI handlers.

#![allow(non_snake_case, clippy::missing_safety_doc)]

use core::ffi::c_void;
use core::ptr::NonNull;

use bun_core::String as BunString;
use bun_event_loop::MiniEventLoop::MiniEventLoop;
use bun_io::{AllocatorType, EventLoopCtx};
use bun_spawn::process::{Process, Rusage, Status};
use regex_automata::meta::Regex;

// ── WHATWG URL ────────────────────────────────────────────────────────────

fn bun_string_from_str(text: &str) -> BunString {
    if text.is_empty() {
        return BunString::EMPTY;
    }
    let leaked: &'static [u8] = Box::leak(text.as_bytes().to_vec().into_boxed_slice());
    BunString::borrow_utf8(leaked)
}

#[unsafe(no_mangle)]
pub extern "C" fn URL__fromString(input: &BunString) -> Option<NonNull<c_void>> {
    let utf8 = input.to_utf8();
    let text = core::str::from_utf8(utf8.slice()).ok()?;
    let parsed = url::Url::parse(text).ok()?;
    let ptr = Box::into_raw(Box::new(parsed)).cast::<c_void>();
    NonNull::new(ptr)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn URL__deinit(url_ptr: *mut c_void) {
    if url_ptr.is_null() {
        return;
    }
    // SAFETY: created by `URL__fromString`.
    drop(unsafe { Box::from_raw(url_ptr.cast::<url::Url>()) });
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn URL__protocol(url_ptr: *const c_void) -> BunString {
    if url_ptr.is_null() {
        return BunString::EMPTY;
    }
    let u = unsafe { &*url_ptr.cast::<url::Url>() };
    bun_string_from_str(&format!("{}:", u.scheme()))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn URL__hostname(url_ptr: *const c_void) -> BunString {
    if url_ptr.is_null() {
        return BunString::EMPTY;
    }
    let u = unsafe { &*url_ptr.cast::<url::Url>() };
    bun_string_from_str(u.host_str().unwrap_or(""))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn URL__pathname(url_ptr: *const c_void) -> BunString {
    if url_ptr.is_null() {
        return BunString::EMPTY;
    }
    let u = unsafe { &*url_ptr.cast::<url::Url>() };
    bun_string_from_str(u.path())
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn URL__fragmentIdentifier(url_ptr: *const c_void) -> BunString {
    if url_ptr.is_null() {
        return BunString::EMPTY;
    }
    let u = unsafe { &*url_ptr.cast::<url::Url>() };
    bun_string_from_str(u.fragment().unwrap_or(""))
}

#[unsafe(no_mangle)]
pub extern "C" fn URL__getHref(input: &BunString) -> BunString {
    let utf8 = input.to_utf8();
    let Ok(text) = core::str::from_utf8(utf8.slice()) else {
        return BunString::DEAD;
    };
    let Ok(parsed) = url::Url::parse(text) else {
        return BunString::DEAD;
    };
    bun_string_from_str(parsed.as_str())
}

#[unsafe(no_mangle)]
pub extern "C" fn URL__getHrefJoin(base: &BunString, relative: &BunString) -> BunString {
    let base_u8 = base.to_utf8();
    let rel_u8 = relative.to_utf8();
    let (Ok(base_str), Ok(rel_str)) = (
        core::str::from_utf8(base_u8.slice()),
        core::str::from_utf8(rel_u8.slice()),
    ) else {
        return BunString::DEAD;
    };
    let Ok(base_url) = url::Url::parse(base_str) else {
        return BunString::DEAD;
    };
    let Ok(joined) = base_url.join(rel_str) else {
        return BunString::DEAD;
    };
    bun_string_from_str(joined.as_str())
}

// ── RegularExpression (PnpmMatcher) ───────────────────────────────────────

#[unsafe(no_mangle)]
pub fn __bun_regex_compile(pattern: &BunString) -> Option<NonNull<()>> {
    let utf8 = pattern.to_utf8();
    let text = core::str::from_utf8(utf8.slice()).ok()?;
    let re = Regex::new(text).ok()?;
    NonNull::new(Box::into_raw(Box::new(re)).cast::<()>())
}

#[unsafe(no_mangle)]
pub fn __bun_regex_matches(regex: NonNull<()>, input: &BunString) -> bool {
    let utf8 = input.to_utf8();
    // SAFETY: `regex` was created by `__bun_regex_compile`.
    let re = unsafe { &*regex.as_ptr().cast::<Regex>() };
    re.is_match(utf8.slice())
}

#[unsafe(no_mangle)]
pub fn __bun_regex_drop(regex: NonNull<()>) {
    // SAFETY: `regex` was created by `__bun_regex_compile`.
    drop(unsafe { Box::from_raw(regex.as_ptr().cast::<Regex>()) });
}

// ── Date parsing (ISO-8601 UTC / offset timestamps for npm publish dates) ─

#[unsafe(no_mangle)]
pub unsafe extern "C" fn Bun__parseDateTimeString(bytes: *const u8, length: usize) -> f64 {
    if bytes.is_null() || length == 0 {
        return f64::NAN;
    }
    // SAFETY: caller provides a valid byte slice.
    let raw = unsafe { core::slice::from_raw_parts(bytes, length) };
    let Ok(text) = core::str::from_utf8(raw) else {
        return f64::NAN;
    };
    parse_iso8601_ms(text.trim()).unwrap_or(f64::NAN)
}

fn parse_iso8601_ms(s: &str) -> Option<f64> {
    // Minimal RFC 3339 / ISO-8601 parser: YYYY-MM-DD[T| ]HH:MM:SS[.sss][Z|±HH:MM]
    let bytes = s.as_bytes();
    if bytes.len() < 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let mut hour: i64 = 0;
    let mut min: i64 = 0;
    let mut sec: i64 = 0;
    let mut ms: i64 = 0;
    let mut tz_offset_secs: i64 = 0;

    if bytes.len() > 10 {
        let sep = bytes[10];
        if sep != b'T' && sep != b't' && sep != b' ' {
            return None;
        }
        let rest = s.get(11..)?;
        if rest.len() < 5 || rest.as_bytes()[2] != b':' {
            return None;
        }
        hour = rest.get(0..2)?.parse().ok()?;
        min = rest.get(3..5)?.parse().ok()?;
        let mut idx = 5;
        if rest.as_bytes().get(idx) == Some(&b':') {
            sec = rest.get(idx + 1..idx + 3)?.parse().ok()?;
            idx += 3;
        }
        if rest.as_bytes().get(idx) == Some(&b'.') {
            idx += 1;
            let frac_start = idx;
            while rest.as_bytes().get(idx).is_some_and(u8::is_ascii_digit) {
                idx += 1;
            }
            let frac = rest.get(frac_start..idx)?;
            let mut val: i64 = 0;
            for i in 0..3 {
                let d = frac.as_bytes().get(i).map_or(0, |b| i64::from(b - b'0'));
                val = val * 10 + d;
            }
            ms = val;
        }
        let tz = rest.get(idx..).unwrap_or("");
        if let Some(sign) = tz.as_bytes().first().copied()
            && (sign == b'+' || sign == b'-')
        {
            let tz_h: i64 = tz.get(1..3)?.parse().ok()?;
            let tz_m: i64 = if tz.as_bytes().get(3) == Some(&b':') {
                tz.get(4..6)?.parse().ok()?
            } else {
                tz.get(3..5).and_then(|v| v.parse().ok()).unwrap_or(0)
            };
            let mag = tz_h * 3600 + tz_m * 60;
            tz_offset_secs = if sign == b'+' { mag } else { -mag };
        }
    }

    let days = days_from_civil(year, month, day);
    let total_secs = days * 86_400 + hour * 3600 + min * 60 + sec - tz_offset_secs;
    Some((total_secs * 1000 + ms) as f64)
}

/// Howard Hinnant's civil-from-days inverse (days since 1970-01-01).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = i64::from(month);
    let d = i64::from(day);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

// ── Process stdio initialization (bun_core::Output::stdio::init) ─────────

#[unsafe(no_mangle)]
pub extern "C" fn bun_initialize_process() {}

// ── Event-loop and dispatch stubs (non-JSC / unused CLI handlers) ─────────

#[cold]
fn no_jsc(what: &str) -> ! {
    panic!("{what} requires JavaScriptCore and is not available in bun-pm.wasm")
}

#[unsafe(no_mangle)]
pub fn __bun_get_vm_ctx(kind: AllocatorType) -> EventLoopCtx {
    match kind {
        AllocatorType::Mini => {
            let ptr = bun_event_loop::MiniEventLoop::init_global(None, None);
            // SAFETY: thread-lifetime global MiniEventLoop singleton.
            MiniEventLoop::as_event_loop_ctx(unsafe { &mut *ptr })
        }
        AllocatorType::Js | AllocatorType::SpawnSync => no_jsc("Js/SpawnSync EventLoopCtx"),
    }
}

#[unsafe(no_mangle)]
pub fn __bun_js_event_loop_current() -> *mut () {
    no_jsc("JsEventLoop::current")
}

macro_rules! jsc_event_loop_stub {
    ($name:ident -> $ret:ty) => {
        #[unsafe(no_mangle)]
        pub fn $name(_owner: *mut ()) -> $ret {
            no_jsc(stringify!($name))
        }
    };
}

jsc_event_loop_stub!(__bun_dispatch__JsEventLoop__Jsc__tick -> ());
jsc_event_loop_stub!(__bun_dispatch__JsEventLoop__Jsc__auto_tick -> ());
jsc_event_loop_stub!(__bun_dispatch__JsEventLoop__Jsc__auto_tick_active -> ());
jsc_event_loop_stub!(__bun_dispatch__JsEventLoop__Jsc__event_loop_ctx -> EventLoopCtx);
jsc_event_loop_stub!(__bun_dispatch__JsEventLoop__Jsc__iteration_number -> u64);
jsc_event_loop_stub!(__bun_dispatch__JsEventLoop__Jsc__uws_loop -> *mut bun_uws::Loop);

#[unsafe(no_mangle)]
pub fn __bun_dispatch__EventLoopCtx__Js__platform_event_loop_ptr(_: *mut ()) -> *mut bun_uws::Loop {
    no_jsc("EventLoopCtx::Js")
}
#[unsafe(no_mangle)]
pub fn __bun_dispatch__EventLoopCtx__Js__file_polls_ptr(
    _: *mut (),
) -> *mut bun_io::file_poll::Store {
    no_jsc("EventLoopCtx::Js")
}
#[unsafe(no_mangle)]
pub fn __bun_dispatch__EventLoopCtx__Js__after_event_loop_callback(
    _: *mut (),
) -> Option<unsafe extern "C" fn(*mut c_void)> {
    no_jsc("EventLoopCtx::Js")
}
#[unsafe(no_mangle)]
pub fn __bun_dispatch__EventLoopCtx__Js__set_after_event_loop_callback(
    _: *mut (),
    _: Option<unsafe extern "C" fn(*mut c_void)>,
    _: Option<NonNull<c_void>>,
) {
    no_jsc("EventLoopCtx::Js")
}

#[unsafe(no_mangle)]
pub fn __bun_dispatch__EventLoopCtx__SpawnSync__platform_event_loop_ptr(
    _: *mut (),
) -> *mut bun_uws::Loop {
    no_jsc("EventLoopCtx::SpawnSync")
}
#[unsafe(no_mangle)]
pub fn __bun_dispatch__EventLoopCtx__SpawnSync__file_polls_ptr(
    _: *mut (),
) -> *mut bun_io::file_poll::Store {
    no_jsc("EventLoopCtx::SpawnSync")
}
#[unsafe(no_mangle)]
pub fn __bun_dispatch__EventLoopCtx__SpawnSync__after_event_loop_callback(
    _: *mut (),
) -> Option<unsafe extern "C" fn(*mut c_void)> {
    no_jsc("EventLoopCtx::SpawnSync")
}
#[unsafe(no_mangle)]
pub fn __bun_dispatch__EventLoopCtx__SpawnSync__set_after_event_loop_callback(
    _: *mut (),
    _: Option<unsafe extern "C" fn(*mut c_void)>,
    _: Option<NonNull<c_void>>,
) {
    no_jsc("EventLoopCtx::SpawnSync")
}

macro_rules! buffered_reader_stubs {
    ($($fn_el:ident, $fn_loop:ident;)*) => {
        $(
            #[unsafe(no_mangle)]
            pub fn $fn_el(_: *mut ()) -> EventLoopCtx {
                no_jsc(stringify!($fn_el))
            }
            #[unsafe(no_mangle)]
            pub fn $fn_loop(_: *mut ()) -> *mut bun_io::Loop {
                no_jsc(stringify!($fn_loop))
            }
        )*
    };
}

buffered_reader_stubs! {
    __bun_dispatch__BufferedReaderParentLink__CronRegister__event_loop, __bun_dispatch__BufferedReaderParentLink__CronRegister__loop_ptr;
    __bun_dispatch__BufferedReaderParentLink__CronRemove__event_loop, __bun_dispatch__BufferedReaderParentLink__CronRemove__loop_ptr;
    __bun_dispatch__BufferedReaderParentLink__FileReader__event_loop, __bun_dispatch__BufferedReaderParentLink__FileReader__loop_ptr;
    __bun_dispatch__BufferedReaderParentLink__FileResponseStream__event_loop, __bun_dispatch__BufferedReaderParentLink__FileResponseStream__loop_ptr;
    __bun_dispatch__BufferedReaderParentLink__FilterRunHandle__event_loop, __bun_dispatch__BufferedReaderParentLink__FilterRunHandle__loop_ptr;
    __bun_dispatch__BufferedReaderParentLink__MultiRunPipeReader__event_loop, __bun_dispatch__BufferedReaderParentLink__MultiRunPipeReader__loop_ptr;
    __bun_dispatch__BufferedReaderParentLink__ShellIoReader__event_loop, __bun_dispatch__BufferedReaderParentLink__ShellIoReader__loop_ptr;
    __bun_dispatch__BufferedReaderParentLink__ShellPipeReader__event_loop, __bun_dispatch__BufferedReaderParentLink__ShellPipeReader__loop_ptr;
    __bun_dispatch__BufferedReaderParentLink__SubprocessPipeReader__event_loop, __bun_dispatch__BufferedReaderParentLink__SubprocessPipeReader__loop_ptr;
    __bun_dispatch__BufferedReaderParentLink__Terminal__event_loop, __bun_dispatch__BufferedReaderParentLink__Terminal__loop_ptr;
    __bun_dispatch__BufferedReaderParentLink__TestParallelWorkerPipe__event_loop, __bun_dispatch__BufferedReaderParentLink__TestParallelWorkerPipe__loop_ptr;
}

macro_rules! process_exit_stubs {
    ($($name:ident),* $(,)?) => {
        $(
            #[unsafe(no_mangle)]
            pub fn $name(_owner: *mut (), _process: &mut Process, _status: Status, _rusage: &Rusage) {
                no_jsc(stringify!($name))
            }
        )*
    };
}

process_exit_stubs!(
    __bun_dispatch__ProcessExit__ChromeProcess__on_process_exit,
    __bun_dispatch__ProcessExit__CronRegister__on_process_exit,
    __bun_dispatch__ProcessExit__CronRemove__on_process_exit,
    __bun_dispatch__ProcessExit__FilterRunHandle__on_process_exit,
    __bun_dispatch__ProcessExit__HostProcess__on_process_exit,
    __bun_dispatch__ProcessExit__MultiRunHandle__on_process_exit,
    __bun_dispatch__ProcessExit__Shell__on_process_exit,
    __bun_dispatch__ProcessExit__Subprocess__on_process_exit,
    __bun_dispatch__ProcessExit__TestParallelWorker__on_process_exit,
);
