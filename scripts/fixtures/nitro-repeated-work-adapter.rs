#[path = "../../crates/bunwasm-runtime/src/nitro_repeated_work.rs"]
mod nitro_repeated_work;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let source = std::fs::read_to_string(&args[1]).unwrap();
    let adapted = nitro_repeated_work::adapt(&source, &args[1]);
    std::fs::write(&args[2], adapted.as_bytes()).unwrap();
}
