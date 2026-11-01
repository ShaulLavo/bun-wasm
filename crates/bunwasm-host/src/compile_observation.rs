//! Optional host-only compiler span emission for engine measurements.
//!
//! The launcher receives its request through the host environment.  The request and
//! output path never enter the guest mount.  This module only records the direct
//! `wasmtime::Module::new` calls that a parent wraps with [`Observer::measure`].

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Map, Value, json};
use std::env;
use std::fs;
use std::path::PathBuf;
use std::time::Instant;

const PATH_ENV: &str = "BUN_WASM_COMPILE_PHASE_PATH";
const REQUEST_ENV: &str = "BUN_WASM_COMPILE_PHASE_REQUEST";

#[derive(Debug)]
struct Span {
    part: &'static str,
    start_ms: f64,
    end_ms: f64,
}

/// A request-bound observation writer.  Constructing one is optional: absent
/// measurement environment means the normal launcher path has no overhead.
pub struct Observer {
    path: PathBuf,
    request: Value,
    started: Instant,
    expected_parts: &'static [&'static str],
    spans: Vec<Span>,
}

/// Read and validate the host-only request supplied by the measurement runner.
pub fn from_env() -> Result<Option<Observer>> {
    let Some(path) = env::var_os(PATH_ENV) else {
        return Ok(None);
    };
    let path = PathBuf::from(path);
    ensure!(!path.as_os_str().is_empty(), "{PATH_ENV} must not be empty");
    let request = env::var(REQUEST_ENV).context("reading BUN_WASM_COMPILE_PHASE_REQUEST")?;
    let request: Value = serde_json::from_str(&request).context("parsing compile observation request")?;
    let expected_parts = expected_parts(&request)?;
    Ok(Some(Observer { path, request, started: Instant::now(), expected_parts, spans: Vec::new() }))
}

impl Observer {
    /// Measure one direct compiler call.  Failed compiler calls are not emitted;
    /// the caller therefore leaves the sample's compile value unavailable.
    pub fn measure<T, E>(&mut self, part: &'static str, operation: impl FnOnce() -> std::result::Result<T, E>) -> std::result::Result<T, E> {
        let start_ms = self.started.elapsed().as_secs_f64() * 1000.0;
        let result = operation();
        let end_ms = self.started.elapsed().as_secs_f64() * 1000.0;
        if result.is_ok() {
            self.spans.push(Span { part, start_ms, end_ms });
        }
        result
    }

    /// Atomically publish a complete observation.  Incomplete observations are
    /// rejected instead of being serialized as zero or partial timings.
    pub fn finish(self) -> Result<()> {
        validate_spans(self.expected_parts, &self.spans)?;
        let mut output = object(self.request)?;
        output.insert(
            "spans".into(),
            Value::Array(self.spans.into_iter().map(|span| json!({
                "part": span.part,
                "startMs": span.start_ms,
                "endMs": span.end_ms,
            })).collect()),
        );
        let bytes = serde_json::to_vec(&Value::Object(output)).context("serializing compile observation")?;
        let temporary = self.path.with_extension("tmp");
        fs::write(&temporary, bytes).with_context(|| format!("writing {}", temporary.display()))?;
        if let Err(error) = fs::rename(&temporary, &self.path) {
            let _ = fs::remove_file(&temporary);
            return Err(error).with_context(|| format!("publishing {}", self.path.display()));
        }
        Ok(())
    }
}

/// Wrap a direct compiler call without changing the uninstrumented launcher path.
pub fn measure<T, E>(observer: &mut Option<Observer>, part: &'static str, operation: impl FnOnce() -> std::result::Result<T, E>) -> std::result::Result<T, E> {
    match observer {
        Some(observer) => observer.measure(part, operation),
        None => operation(),
    }
}

/// Publish when instrumentation was requested.  Callers normally invoke this
/// only after every admitted core and side compiler call succeeds.
pub fn finish(observer: Option<Observer>) -> Result<()> {
    if let Some(observer) = observer {
        observer.finish()?;
    }
    Ok(())
}

fn expected_parts(request: &Value) -> Result<&'static [&'static str]> {
    let fields = object(request.clone())?;
    ensure!(fields.get("schemaVersion") == Some(&Value::from(1)), "compile observation schemaVersion must be 1");
    ensure!(fields.get("source") == Some(&Value::from("launcher")), "compile observation source must be launcher");
    ensure!(fields.get("phase") == Some(&Value::from("module-compilation")), "compile observation phase must be module-compilation");
    ensure!(fields.get("clock") == Some(&Value::from("monotonic")), "compile observation clock must be monotonic");
    ensure!(fields.get("runId").and_then(Value::as_str).is_some_and(|id| !id.is_empty()), "compile observation runId is required");
    let program = fields.get("program").context("compile observation program is required")?;
    let program = object(program.clone())?;
    match program.get("kind").and_then(Value::as_str) {
        Some("single") => Ok(&["core"]),
        Some("quickjs" | "jsc" | "spidermonkey") => Ok(&["core", "side"]),
        _ => bail!("compile observation program kind is invalid"),
    }
}

fn object(value: Value) -> Result<Map<String, Value>> {
    value.as_object().cloned().context("compile observation must be an object")
}

fn validate_spans(expected: &[&str], spans: &[Span]) -> Result<()> {
    ensure!(spans.len() == expected.len(), "compile observation spans must cover every module exactly once");
    for part in expected {
        let matches = spans.iter().filter(|span| span.part == *part).count();
        ensure!(matches == 1, "compile observation is missing or duplicated {part} span");
    }
    for span in spans {
        ensure!(span.start_ms.is_finite() && span.end_ms.is_finite() && span.start_ms >= 0.0 && span.end_ms >= span.start_ms,
            "compile observation span has invalid monotonic bounds");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    fn request(kind: &str) -> Value {
        json!({
            "schemaVersion": 1,
            "source": "launcher",
            "runId": "fixture/1",
            "armLabel": "spidermonkey-interp",
            "sourceCommit": "a".repeat(40),
            "sourceTree": "b".repeat(40),
            "program": { "kind": kind, "core": { "path": "/guest.wasm", "bytes": 8, "sha256": "c".repeat(64) } },
            "phase": "module-compilation",
            "clock": "monotonic"
        })
    }

    #[test]
    fn complete_observation_publishes_direct_spans() {
        let directory = tempfile_dir();
        let path = directory.join("observation.json");
        let mut observer = Observer { path: path.clone(), request: request("single"), started: Instant::now(), expected_parts: &["core"], spans: Vec::new() };
        observer.measure("core", || -> Result<(), anyhow::Error> { std::thread::sleep(Duration::from_millis(1)); Ok(()) }).unwrap();
        observer.finish().unwrap();
        let value: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert_eq!(value["spans"].as_array().unwrap().len(), 1);
        assert!(value["spans"][0]["endMs"].as_f64().unwrap() >= value["spans"][0]["startMs"].as_f64().unwrap());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn incomplete_observation_is_not_published() {
        let directory = tempfile_dir();
        let path = directory.join("observation.json");
        let observer = Observer { path: path.clone(), request: request("spidermonkey"), started: Instant::now(), expected_parts: &["core", "side"], spans: Vec::new() };
        assert!(observer.finish().is_err());
        assert!(!path.exists());
        fs::remove_dir_all(directory).unwrap();
    }

    fn tempfile_dir() -> PathBuf {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let path = env::temp_dir().join(format!("bun-wasm-compile-observation-{}-{nonce}", std::process::id()));
        fs::create_dir_all(&path).unwrap();
        path
    }
}
