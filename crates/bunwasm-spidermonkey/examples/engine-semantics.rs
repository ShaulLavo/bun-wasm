fn main() {
    // SAFETY: the driver initializes and shuts down its own single engine.
    assert_eq!(unsafe { bunwasm_spidermonkey::bsm_test_main() }, 0);
}
