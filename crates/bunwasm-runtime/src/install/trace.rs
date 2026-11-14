use std::{sync::OnceLock, time::Instant};

use serde_json::{Value, json};

pub(super) fn event(stage: &str, details: impl FnOnce() -> Value) {
    static START: OnceLock<Option<Instant>> = OnceLock::new();
    let Some(start) = START.get_or_init(|| {
        (std::env::var("BUN_WASM_INSTALL_TRACE").as_deref() == Ok("1")).then(Instant::now)
    }) else {
        return;
    };
    eprintln!(
        "BUN_INSTALL_TRACE {}",
        json!({"ms": start.elapsed().as_secs_f64() * 1000.0, "stage": stage, "details": details()})
    );
}
