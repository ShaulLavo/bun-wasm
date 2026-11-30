//! WASI `bun_http` transport backed by the `bun_wasm` host fetch ABI.
//!
//! Drives concurrent manifest and tarball fetches over `host::Slot::{Fetch, FetchHead, Read,
//! Close, Poll}` when `PackageManager::sleep_until` ticks the mini event loop.

use core::cell::RefCell;
use core::ptr::NonNull;
use core::sync::atomic::Ordering;
use std::collections::VecDeque;
use std::time::{Duration, Instant};

use bun_core::MutableString;
use bun_http::{
    AsyncHTTP, BodySize, Error as HttpError, FetchRedirect, HTTPClientResult, HTTPResponseMetadata,
    RedirectCredentialsPolicy, async_http,
};
use bun_http_types::ETag::HeaderEntryColumns as _;
use bun_picohttp::{Header, HeaderList, Response};
use bun_threading::IntrusiveWorkTask as _;
use bun_threading::thread_pool::Batch;
use serde_json::{Value, json};

use crate::host;

const BODY_LIMIT: usize = 256 * 1024 * 1024;
const READ_CHUNK: usize = 256 * 1024;
const MAX_REDIRECTS: u8 = 20;

enum RequestPhase {
    Head,
    Body {
        metadata: Option<HTTPResponseMetadata>,
        redirected: bool,
        content_length: Option<usize>,
        body: Vec<u8>,
    },
}

struct InFlight {
    async_http: *mut AsyncHTTP<'static>,
    handle: i32,
    method: String,
    current_url: url::Url,
    headers: Vec<(String, String)>,
    request_body: Vec<u8>,
    package_policy: bool,
    follow_redirects: bool,
    redirects: u8,
    idle_timeout: Duration,
    last_progress: Instant,
    started_at: Instant,
    phase: RequestPhase,
}

impl Drop for InFlight {
    fn drop(&mut self) {
        if self.handle > 0 {
            host::close(self.handle);
        }
    }
}

struct HttpPool {
    queued: VecDeque<*mut AsyncHTTP<'static>>,
    active: Vec<InFlight>,
    scratch: Vec<u8>,
}

impl HttpPool {
    const fn new() -> Self {
        Self {
            queued: VecDeque::new(),
            active: Vec::new(),
            scratch: Vec::new(),
        }
    }

    fn max_concurrent() -> usize {
        async_http::MAX_SIMULTANEOUS_REQUESTS
            .load(Ordering::Relaxed)
            .clamp(1, 64)
    }

    fn start_queued(&mut self) {
        let limit = Self::max_concurrent();
        while self.active.len() < limit {
            let Some(req) = self.queued.pop_front() else {
                break;
            };
            match start_in_flight(req) {
                Ok(flight) => self.active.push(flight),
                Err(err) => complete_request(req, Err(err), false),
            }
        }
    }

    fn next_poll_ms(&self, now: Instant) -> i32 {
        let mut min_ms: Option<u64> = None;
        for flight in &self.active {
            let elapsed = now.saturating_duration_since(flight.last_progress);
            let remaining = flight.idle_timeout.saturating_sub(elapsed).as_millis() as u64;
            min_ms = Some(min_ms.map_or(remaining, |cur| cur.min(remaining)));
        }
        min_ms.unwrap_or(50).clamp(1, 1000) as i32
    }
}

struct CompletedResponse {
    metadata: HTTPResponseMetadata,
    body: Vec<u8>,
    redirected: bool,
    content_length: Option<usize>,
}

enum StepOutcome {
    Pending,
    Progressed,
    Finished(Result<CompletedResponse, HttpError>),
}

thread_local! {
    static POOL: RefCell<HttpPool> = const { RefCell::new(HttpPool::new()) };
}

pub fn has_pending() -> bool {
    POOL.with(|pool| {
        let pool = pool.borrow();
        !pool.active.is_empty() || !pool.queued.is_empty()
    })
}

pub fn close_all() {
    POOL.with(|cell| {
        let mut pool = cell.borrow_mut();
        pool.queued.clear();
        pool.active.clear();
    });
}

pub fn tick(blocking: bool) -> bool {
    // Borrow briefly per step; callbacks can re-enter `schedule`, so release the
    // RefCell borrow before invoking completion callbacks (`step_all` runs callbacks
    // only after taking `completed`, wait — we must release `POOL` borrow before callbacks!).
    let mut completed = Vec::new();
    let mut progressed = false;

    POOL.with(|cell| {
        let mut pool = cell.borrow_mut();
        pool.start_queued();
        if pool.active.is_empty() {
            return;
        }
        let (did_progress, done) = drain_active(&mut pool);
        progressed |= did_progress;
        completed.extend(done);
        if !progressed && blocking && completed.is_empty() && !pool.active.is_empty() {
            let timeout_ms = pool.next_poll_ms(Instant::now());
            if timeout_ms > 0 {
                let _ = host::poll(timeout_ms);
            }
            let (did_progress2, done2) = drain_active(&mut pool);
            progressed |= did_progress2;
            completed.extend(done2);
        }
        pool.start_queued();
    });

    for (req, outcome, elapsed) in completed {
        // SAFETY: `req` is live until its completion callback runs.
        unsafe { (*req).elapsed = elapsed };
        complete_request(req, outcome, false);
    }

    POOL.with(|cell| cell.borrow_mut().start_queued());
    progressed
}

type CompletedEntry = (
    *mut AsyncHTTP<'static>,
    Result<CompletedResponse, HttpError>,
    u64,
);

fn drain_active(pool: &mut HttpPool) -> (bool, Vec<CompletedEntry>) {
    if pool.scratch.len() < READ_CHUNK {
        pool.scratch.resize(READ_CHUNK, 0);
    }
    let now = Instant::now();
    let mut progressed = false;
    let mut completed = Vec::new();
    let mut i = 0;
    while i < pool.active.len() {
        match step_in_flight(&mut pool.active[i], &mut pool.scratch, now) {
            StepOutcome::Pending => i += 1,
            StepOutcome::Progressed => {
                progressed = true;
                i += 1;
            }
            StepOutcome::Finished(outcome) => {
                progressed = true;
                let flight = pool.active.swap_remove(i);
                let elapsed = now.duration_since(flight.started_at).as_nanos() as u64;
                completed.push((flight.async_http, outcome, elapsed));
            }
        }
    }
    (progressed, completed)
}

#[unsafe(no_mangle)]
pub fn __bun_wasi_http_schedule(mut batch: Batch) {
    let mut immediate_failures: Vec<(*mut AsyncHTTP<'static>, HttpError)> = Vec::new();
    POOL.with(|cell| {
        let mut pool = cell.borrow_mut();
        while let Some(task_ptr) = batch.pop() {
            // SAFETY: `Batch` links `thread_pool::Task` fields embedded in `AsyncHTTP`.
            let req = unsafe { AsyncHTTP::<'static>::from_task_ptr(task_ptr.as_ptr()) };
            pool.queued.push_back(req);
        }
        let limit = HttpPool::max_concurrent();
        while pool.active.len() < limit {
            let Some(req) = pool.queued.pop_front() else {
                break;
            };
            match start_in_flight(req) {
                Ok(flight) => pool.active.push(flight),
                Err(err) => immediate_failures.push((req, err)),
            }
        }
    });
    for (req, err) in immediate_failures {
        complete_request(req, Err(err), false);
    }
}

#[unsafe(no_mangle)]
pub fn __bun_wasi_http_send_sync(
    request: &mut AsyncHTTP<'_>,
    response_buffer: &mut MutableString,
) -> bun_http::Result<HTTPClientResult<'static>> {
    // SAFETY: request lives for the entire synchronous call.
    let erased = core::ptr::from_mut(request).cast::<AsyncHTTP<'static>>();
    let mut flight = match start_in_flight(erased) {
        Ok(flight) => flight,
        Err(err) => {
            request.err = Some(err);
            return Ok(HTTPClientResult {
                fail: Some(err),
                ..Default::default()
            });
        }
    };
    let mut scratch = vec![0u8; READ_CHUNK];
    loop {
        let now = Instant::now();
        match step_in_flight(&mut flight, &mut scratch, now) {
            StepOutcome::Pending => {
                let elapsed = now.saturating_duration_since(flight.last_progress);
                let remaining = flight.idle_timeout.saturating_sub(elapsed).as_millis() as u64;
                let _ = host::poll(remaining.clamp(1, 1000) as i32);
            }
            StepOutcome::Progressed => {}
            StepOutcome::Finished(Ok(done)) => {
                request.elapsed = now.duration_since(flight.started_at).as_nanos() as u64;
                request.err = None;
                response_buffer.list = done.body;
                let body_size = done.content_length.map_or(
                    BodySize::TotalReceived(response_buffer.list.len()),
                    BodySize::ContentLength,
                );
                return Ok(HTTPClientResult {
                    redirected: done.redirected,
                    metadata: Some(done.metadata),
                    body_size,
                    ..Default::default()
                });
            }
            StepOutcome::Finished(Err(err)) => {
                request.elapsed = now.duration_since(flight.started_at).as_nanos() as u64;
                request.err = Some(err);
                return Ok(HTTPClientResult {
                    fail: Some(err),
                    ..Default::default()
                });
            }
        }
    }
}

fn complete_request(
    req: *mut AsyncHTTP<'static>,
    outcome: Result<CompletedResponse, HttpError>,
    _unused: bool,
) {
    // SAFETY: `req` is owned by the caller (`NetworkTask`) until the callback runs.
    let (callback, result) = unsafe {
        (*req).real = NonNull::new(req);
        let result = match outcome {
            Ok(done) => {
                (*req).err = None;
                (*req).response = Some(done.metadata.response);
                let body_size = done.content_length.map_or(
                    BodySize::TotalReceived(done.body.len()),
                    BodySize::ContentLength,
                );
                HTTPClientResult {
                    body_owned: done.body,
                    redirected: done.redirected,
                    metadata: Some(done.metadata),
                    body_size,
                    ..Default::default()
                }
            }
            Err(err) => {
                (*req).err = Some(err);
                (*req).response = None;
                HTTPClientResult {
                    fail: Some(err),
                    ..Default::default()
                }
            }
        };
        ((*req).result_callback, result)
    };
    callback.run(req, result);
}

fn start_in_flight(req: *mut AsyncHTTP<'static>) -> Result<InFlight, HttpError> {
    // SAFETY: `req` is live and initialized by `AsyncHTTP::init`.
    let (method, url_bytes, mut headers, body, package_policy, follow_redirects, idle_timeout) = unsafe {
        let http = &*req;
        let method = method_str(http.method).to_owned();
        let url_bytes = http.url.href.to_vec();
        let headers = extract_headers(&http.client.header_entries, http.client.header_buf);
        let body = match &http.request_body {
            bun_http::HTTPRequestBody::Bytes(bytes) => bytes.to_vec(),
        };
        let package_policy =
            http.client.flags.redirect_credentials == RedirectCredentialsPolicy::HttpsUpgrade;
        let follow_redirects = http.client.redirect_type == FetchRedirect::Follow;
        let idle_secs = http
            .client
            .idle_timeout_seconds
            .map(u64::from)
            .unwrap_or_else(default_idle_timeout_secs);
        (
            method,
            url_bytes,
            headers,
            body,
            package_policy,
            follow_redirects,
            Duration::from_secs(idle_secs.max(1)),
        )
    };

    // Browser hosts (`web/src/net/install-cache.ts`) key URL rewriting (`rewritePackageUrl`)
    // and Cache Storage on `Accept: application/vnd.bun.install-tarball` for package tarballs.
    // Registry manifests already carry `Accept: application/vnd.npm.install-v1+json; ...`.
    if package_policy
        && method.eq_ignore_ascii_case("GET")
        && !headers
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case("accept"))
    {
        headers.push((
            "Accept".to_owned(),
            "application/vnd.bun.install-tarball".to_owned(),
        ));
    }

    let url_str = core::str::from_utf8(&url_bytes).map_err(|_| HttpError::InvalidURL)?;
    let parsed = validate_url(url_str, package_policy)?;
    let handle = open_fetch(
        &method,
        &parsed,
        &headers,
        &body,
        package_policy,
        follow_redirects,
    )?;
    let now = Instant::now();
    Ok(InFlight {
        async_http: req,
        handle,
        method,
        current_url: parsed,
        headers,
        request_body: body,
        package_policy,
        follow_redirects,
        redirects: 0,
        idle_timeout,
        last_progress: now,
        started_at: now,
        phase: RequestPhase::Head,
    })
}

fn step_in_flight(flight: &mut InFlight, scratch: &mut [u8], now: Instant) -> StepOutcome {
    match &mut flight.phase {
        RequestPhase::Head => step_head(flight, now),
        RequestPhase::Body { .. } => step_body(flight, scratch, now),
    }
}

fn step_head(flight: &mut InFlight, now: Instant) -> StepOutcome {
    let head_bytes = match host::fetch_head(flight.handle) {
        Ok(bytes) => bytes,
        Err(host::AGAIN) => return check_timeout(flight, now),
        Err(code) => return StepOutcome::Finished(Err(classify_host_error(flight.handle, code))),
    };
    flight.last_progress = now;
    let parsed: Value = match serde_json::from_slice(&head_bytes) {
        Ok(value) => value,
        Err(_) => return StepOutcome::Finished(Err(HttpError::InvalidHTTPResponse)),
    };
    let status = parsed["status"].as_u64().unwrap_or(0) as u32;
    if should_follow_loopback_redirect(flight, status) {
        return follow_loopback_redirect(flight, &parsed, now);
    }
    let redirected = flight.redirects > 0 || parsed["redirected"].as_bool().unwrap_or(false);
    let final_url = parsed["url"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(flight.current_url.as_str());
    let (metadata, content_length) = build_metadata(status, &parsed, final_url);
    flight.phase = RequestPhase::Body {
        metadata: Some(metadata),
        redirected,
        content_length,
        body: Vec::new(),
    };
    StepOutcome::Progressed
}

fn step_body(flight: &mut InFlight, scratch: &mut [u8], now: Instant) -> StepOutcome {
    let RequestPhase::Body {
        metadata,
        redirected,
        content_length,
        body,
    } = &mut flight.phase
    else {
        unreachable!();
    };
    let start_len = body.len();
    loop {
        match host::read_to(flight.handle, scratch) {
            Ok(0) => {
                flight.last_progress = now;
                let completed = CompletedResponse {
                    metadata: metadata.take().expect("metadata set in head phase"),
                    body: core::mem::take(body),
                    redirected: *redirected,
                    content_length: *content_length,
                };
                return StepOutcome::Finished(Ok(completed));
            }
            Ok(n) => {
                if body.len().saturating_add(n) > BODY_LIMIT {
                    return StepOutcome::Finished(Err(HttpError::InvalidContentLength));
                }
                body.extend_from_slice(&scratch[..n]);
                flight.last_progress = now;
            }
            Err(host::AGAIN) => {
                if body.len() > start_len {
                    return StepOutcome::Progressed;
                }
                return check_timeout(flight, now);
            }
            Err(code) => {
                return StepOutcome::Finished(Err(classify_host_error(flight.handle, code)));
            }
        }
    }
}

fn check_timeout(flight: &InFlight, now: Instant) -> StepOutcome {
    if now.saturating_duration_since(flight.last_progress) >= flight.idle_timeout {
        return StepOutcome::Finished(Err(HttpError::Timeout));
    }
    StepOutcome::Pending
}

fn should_follow_loopback_redirect(flight: &InFlight, status: u32) -> bool {
    flight.follow_redirects
        && is_loopback_url(&flight.current_url)
        && matches!(status, 301 | 302 | 303 | 307 | 308)
}

fn follow_loopback_redirect(flight: &mut InFlight, head: &Value, now: Instant) -> StepOutcome {
    if flight.redirects >= MAX_REDIRECTS {
        return StepOutcome::Finished(Err(HttpError::TooManyRedirects));
    }
    let Some(location) = find_header(head, "location") else {
        return StepOutcome::Finished(Err(HttpError::InvalidRedirectURL));
    };
    let Ok(next) = flight.current_url.join(location) else {
        return StepOutcome::Finished(Err(HttpError::InvalidRedirectURL));
    };
    if !matches!(next.scheme(), "http" | "https") {
        return StepOutcome::Finished(Err(HttpError::UnsupportedRedirectProtocol));
    }
    if flight.package_policy && has_forbidden_package_url_parts(&next) {
        return StepOutcome::Finished(Err(HttpError::InvalidRedirectURL));
    }
    if !keeps_credentials(&flight.current_url, &next, flight.package_policy) {
        flight
            .headers
            .retain(|(name, _)| !is_sensitive_header(name));
    }
    let handle = match open_fetch(
        &flight.method,
        &next,
        &flight.headers,
        &flight.request_body,
        flight.package_policy,
        flight.follow_redirects,
    ) {
        Ok(h) => h,
        Err(err) => return StepOutcome::Finished(Err(err)),
    };
    host::close(flight.handle);
    flight.handle = handle;
    flight.current_url = next;
    flight.redirects += 1;
    flight.last_progress = now;
    flight.phase = RequestPhase::Head;
    StepOutcome::Progressed
}

fn open_fetch(
    method: &str,
    url: &url::Url,
    headers: &[(String, String)],
    body: &[u8],
    package_policy: bool,
    follow_redirects: bool,
) -> Result<i32, HttpError> {
    let redirect = if !follow_redirects || is_loopback_url(url) {
        "manual"
    } else {
        "follow"
    };
    let mut meta = json!({
        "method": method,
        "url": url.as_str(),
        "headers": headers,
        "redirect": redirect,
    });
    if package_policy {
        meta["credentialPolicy"] = json!("package");
    }
    let handle = host::fetch(meta.to_string().as_bytes(), body);
    if handle < 0 {
        return Err(classify_host_error(0, handle));
    }
    Ok(handle)
}

fn build_metadata(
    status: u32,
    head: &Value,
    final_url: &str,
) -> (HTTPResponseMetadata, Option<usize>) {
    let status_text = head["statusText"].as_str().unwrap_or("");
    let raw_headers = head["headers"].as_array();
    let header_count = raw_headers.map_or(0, Vec::len);

    let mut total_bytes = final_url.len() + status_text.len();
    let mut content_length = None;
    if let Some(entries) = raw_headers {
        for entry in entries {
            let name = entry.get(0).and_then(Value::as_str).unwrap_or("");
            let value = entry.get(1).and_then(Value::as_str).unwrap_or("");
            total_bytes += name.len() + value.len();
            if name.eq_ignore_ascii_case("content-length") {
                content_length = value.trim().parse::<usize>().ok();
            }
        }
    }

    let mut buf = Vec::with_capacity(total_bytes);
    let url_start = buf.len();
    buf.extend_from_slice(final_url.as_bytes());
    let status_start = buf.len();
    buf.extend_from_slice(status_text.as_bytes());

    let mut offsets: Vec<(usize, usize, usize, usize)> = Vec::with_capacity(header_count);
    if let Some(entries) = raw_headers {
        for entry in entries {
            let name = entry.get(0).and_then(Value::as_str).unwrap_or("");
            let value = entry.get(1).and_then(Value::as_str).unwrap_or("");
            let n_start = buf.len();
            buf.extend_from_slice(name.as_bytes());
            let v_start = buf.len();
            buf.extend_from_slice(value.as_bytes());
            offsets.push((n_start, name.len(), v_start, value.len()));
        }
    }

    let owned_buf: Box<[u8]> = buf.into_boxed_slice();
    let base = owned_buf.as_ptr();
    // SAFETY: `owned_buf` stays boxed at a stable heap address for the lifetime of `HTTPResponseMetadata`.
    let url_slice = unsafe { core::slice::from_raw_parts(base.add(url_start), final_url.len()) };
    let status_slice =
        unsafe { core::slice::from_raw_parts(base.add(status_start), status_text.len()) };

    let mut header_vec: Vec<Header> = Vec::with_capacity(offsets.len());
    for (n_start, n_len, v_start, v_len) in offsets {
        let name = unsafe { core::slice::from_raw_parts(base.add(n_start), n_len) };
        let value = unsafe { core::slice::from_raw_parts(base.add(v_start), v_len) };
        header_vec.push(Header::new(name, value));
    }

    let leaked_headers: &'static [Header] = if header_vec.is_empty() {
        &[]
    } else {
        // SAFETY: `HTTPResponseMetadata::drop` reclaims this slice with `bun_core::heap::destroy`.
        Box::leak(header_vec.into_boxed_slice())
    };

    let response = Response {
        status_code: status,
        status: status_slice,
        headers: HeaderList {
            list: leaked_headers,
        },
        bytes_read: 0,
        minor_version: 1,
    };
    let metadata = HTTPResponseMetadata {
        url: bun_ptr::RawSlice::from(url_slice),
        owned_buf,
        response,
    };
    (metadata, content_length)
}

fn extract_headers(entries: &bun_http::headers::EntryList, buf: &[u8]) -> Vec<(String, String)> {
    let sliced = entries.slice();
    let names = sliced.items_name();
    let values = sliced.items_value();
    let mut out = Vec::with_capacity(names.len());
    for (name_ptr, value_ptr) in names.iter().zip(values.iter()) {
        let name = slice_pointer(buf, name_ptr.offset, name_ptr.length);
        let value = slice_pointer(buf, value_ptr.offset, value_ptr.length);
        let Ok(name) = core::str::from_utf8(name) else {
            continue;
        };
        let Ok(value) = core::str::from_utf8(value) else {
            continue;
        };
        if name.eq_ignore_ascii_case("host") || name.eq_ignore_ascii_case("connection") {
            continue;
        }
        out.push((name.to_owned(), value.to_owned()));
    }
    out
}

fn slice_pointer(buf: &[u8], offset: u32, length: u32) -> &[u8] {
    let start = offset as usize;
    let end = start.saturating_add(length as usize).min(buf.len());
    buf.get(start..end).unwrap_or(b"")
}

fn validate_url(raw: &str, package_policy: bool) -> Result<url::Url, HttpError> {
    if package_policy && has_embedded_npm_auth(raw) {
        return Err(HttpError::InvalidURL);
    }
    let parsed = url::Url::parse(raw).map_err(|_| HttpError::InvalidURL)?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(HttpError::UnsupportedProtocol);
    }
    if package_policy && has_forbidden_package_url_parts(&parsed) {
        return Err(HttpError::InvalidURL);
    }
    Ok(parsed)
}

fn has_forbidden_package_url_parts(url: &url::Url) -> bool {
    !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || has_embedded_npm_auth(url.as_str())
}

fn has_embedded_npm_auth(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    [
        ":_authtoken=",
        ":_auth=",
        ":username=",
        ":_username=",
        ":_password=",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn is_loopback_url(url: &url::Url) -> bool {
    url.scheme() == "http"
        && matches!(
            url.host_str(),
            Some("localhost" | "127.0.0.1" | "0.0.0.0" | "[::1]" | "[::]")
        )
}

fn keeps_credentials(current: &url::Url, next: &url::Url, https_upgrade: bool) -> bool {
    if current.origin() == next.origin() {
        return true;
    }
    if !https_upgrade {
        return false;
    }
    current.scheme() == "http"
        && next.scheme() == "https"
        && current.host_str() == next.host_str()
        && ((current.port_or_known_default() == Some(80)
            && next.port_or_known_default() == Some(443))
            || current.port() == next.port())
}

fn is_sensitive_header(name: &str) -> bool {
    name.eq_ignore_ascii_case("authorization")
        || name.eq_ignore_ascii_case("cookie")
        || name.eq_ignore_ascii_case("proxy-authorization")
}

fn find_header<'a>(head: &'a Value, target: &str) -> Option<&'a str> {
    head["headers"].as_array()?.iter().find_map(|entry| {
        let name = entry.get(0)?.as_str()?;
        name.eq_ignore_ascii_case(target)
            .then(|| entry.get(1)?.as_str())
            .flatten()
    })
}

fn default_idle_timeout_secs() -> u64 {
    std::env::var("BUN_CONFIG_HTTP_IDLE_TIMEOUT")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|&s| s > 0)
        .unwrap_or_else(|| {
            async_http::DEFAULT_IDLE_TIMEOUT_SECONDS
                .load(Ordering::Relaxed)
                .max(1) as u64
        })
}

fn classify_host_error(handle: i32, code: i32) -> HttpError {
    if code == host::UNSUPPORTED {
        return HttpError::FailedToOpenSocket;
    }
    let message = host::error(handle)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|v| v["message"].as_str().map(str::to_ascii_lowercase))
        .unwrap_or_default();
    if message.contains("timeout") || message.contains("timed out") {
        return HttpError::Timeout;
    }
    if message.contains("redirect") {
        return HttpError::TooManyRedirects;
    }
    if message.contains("refused") || message.contains("econnrefused") {
        return HttpError::ConnectionRefused;
    }
    if message.contains("dns") || message.contains("enotfound") || message.contains("lookup") {
        return HttpError::DNSResolveFailed;
    }
    if message.contains("tls") || message.contains("certificate") || message.contains("ssl") {
        return HttpError::TLSHandshakeFailed;
    }
    if message.contains("invalid url") || message.contains("malformed") {
        return HttpError::InvalidURL;
    }
    HttpError::ConnectionClosed
}

fn method_str(method: bun_http::Method) -> &'static str {
    match method {
        bun_http::Method::GET => "GET",
        bun_http::Method::HEAD => "HEAD",
        bun_http::Method::POST => "POST",
        bun_http::Method::PUT => "PUT",
        bun_http::Method::DELETE => "DELETE",
        bun_http::Method::PATCH => "PATCH",
        bun_http::Method::OPTIONS => "OPTIONS",
        _ => "GET",
    }
}
