#[path = "../../crates/bunwasm-runtime/src/rolldown_errors.rs"]
mod rolldown_errors;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let source = std::fs::read_to_string(&args[1]).unwrap();
    let adapted = rolldown_errors::adapt(&source, &args[1]);
    std::fs::write(&args[2], adapted.as_bytes()).unwrap();
    println!("{}", source != adapted);
}
