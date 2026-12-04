use super::*;
use crate::guest::GuestMemory;
use crate::process::{self, Cancellation, FinalOutcome, Runtime, Stdio};
use std::sync::Arc;
use wasmtime::{Config, Engine, Memory, MemoryType, Module, StoreLimitsBuilder, WasmParams};

mod links;

#[test]
fn bash_54a_terminal_geometry_phase_and_no_prompt_contract() {
    use wasm_encoder::{
        CodeSection, EntityType, ExportKind, ExportSection, Function, FunctionSection,
        ImportSection, Instruction, TypeSection, ValType,
    };

    // WAT: imports the terminal geometry, phase, and the no-provider prompt ABI.
    // observe(phase, status) calls phase, then returns columns and rows. The other
    // exports call each prompt import through compiled Wasm so linker arity is covered.
    let mut types = TypeSection::new();
    types.ty().function([], [ValType::I32]);
    types.ty().function([ValType::I32, ValType::I32], []);
    types
        .ty()
        .function([ValType::I32, ValType::I32], [ValType::I32, ValType::I32]);
    types
        .ty()
        .function([ValType::I32, ValType::I32], [ValType::I32]);
    types.ty().function(
        [
            ValType::I32,
            ValType::I32,
            ValType::I32,
            ValType::I32,
            ValType::I32,
        ],
        [ValType::I32],
    );
    types
        .ty()
        .function([ValType::I32, ValType::I32, ValType::I32], [ValType::I32]);
    let mut imports = ImportSection::new();
    imports.import("shell_terminal", "columns", EntityType::Function(0));
    imports.import("shell_terminal", "rows", EntityType::Function(0));
    imports.import("shell_terminal", "phase", EntityType::Function(3));
    imports.import("shell_terminal", "prompt_names", EntityType::Function(3));
    imports.import("shell_terminal", "prompt", EntityType::Function(4));
    imports.import("shell_terminal", "prompt_update", EntityType::Function(5));
    imports.import("shell_terminal", "output_position", EntityType::Function(0));
    let mut functions = FunctionSection::new();
    functions.function(2);
    functions.function(0);
    functions.function(0);
    functions.function(0);
    functions.function(0);
    let mut exports = ExportSection::new();
    exports.export("observe", ExportKind::Func, 7);
    exports.export("prompt_names", ExportKind::Func, 8);
    exports.export("prompt", ExportKind::Func, 9);
    exports.export("prompt_update", ExportKind::Func, 10);
    exports.export("output_position", ExportKind::Func, 11);
    let mut observe = Function::new([]);
    for instruction in [
        Instruction::LocalGet(0),
        Instruction::LocalGet(1),
        Instruction::Call(2),
        Instruction::Drop,
        Instruction::Call(0),
        Instruction::Call(1),
        Instruction::End,
    ] {
        observe.instruction(&instruction);
    }
    let mut code = CodeSection::new();
    code.function(&observe);
    for (import, arguments) in [(3, 2), (4, 5), (5, 3)] {
        let mut function = Function::new([]);
        for _ in 0..arguments {
            function.instruction(&Instruction::I32Const(0));
        }
        function
            .instruction(&Instruction::Call(import))
            .instruction(&Instruction::End);
        code.function(&function);
    }
    let mut output_position = Function::new([]);
    output_position
        .instruction(&Instruction::Call(6))
        .instruction(&Instruction::End);
    code.function(&output_position);
    let mut binary = wasm_encoder::Module::new();
    binary
        .section(&types)
        .section(&imports)
        .section(&functions)
        .section(&exports)
        .section(&code);

    let mut f = Fixture::new();
    add_shell_imports(&mut f.linker).unwrap();
    let module = Module::new(f.store.engine(), binary.finish()).unwrap();
    let instance = f.linker.instantiate(&mut f.store, &module).unwrap();
    let observe = instance
        .get_typed_func::<(i32, i32), (i32, i32)>(&mut f.store, "observe")
        .unwrap();
    let prompt_names = instance
        .get_typed_func::<(), i32>(&mut f.store, "prompt_names")
        .unwrap();
    let prompt = instance
        .get_typed_func::<(), i32>(&mut f.store, "prompt")
        .unwrap();
    let prompt_update = instance
        .get_typed_func::<(), i32>(&mut f.store, "prompt_update")
        .unwrap();
    let output_position = instance
        .get_typed_func::<(), i32>(&mut f.store, "output_position")
        .unwrap();
    for notification in [(1, 7), (2, 130), (1, 0)] {
        assert_eq!(observe.call(&mut f.store, notification).unwrap(), (80, 24));
        assert_eq!(prompt_names.call(&mut f.store, ()).unwrap(), -1);
        assert_eq!(prompt.call(&mut f.store, ()).unwrap(), -1);
        assert_eq!(prompt_update.call(&mut f.store, ()).unwrap(), -1);
        assert_eq!(output_position.call(&mut f.store, ()).unwrap(), 0);
        assert!(
            f.store.data().cancel.check().is_ok(),
            "A terminal phase/status notification must not cancel the native process"
        );
        assert_eq!(f.call("shell_terminal", "inherited_fd", 0), 0);
    }
}

#[test]
fn runtime_proc_getpid_uses_the_calling_process_identity() {
    use wasm_encoder::{
        EntityType, ExportKind, ExportSection, ImportSection, TypeSection, ValType,
    };

    let mut types = TypeSection::new();
    types.ty().function([], [ValType::I32]);
    let mut imports = ImportSection::new();
    imports.import("runtime_proc", "getpid", EntityType::Function(0));
    let mut exports = ExportSection::new();
    exports.export("getpid", ExportKind::Func, 0);
    let mut binary = wasm_encoder::Module::new();
    binary.section(&types).section(&imports).section(&exports);
    let binary = binary.finish();

    for (kind, expected) in [
        (None, 0),
        (Some(process::ProcessKind::Process), 2),
        (Some(process::ProcessKind::Thread), 2),
    ] {
        let mut f = Fixture::with_kind(kind);
        let module = Module::new(f.store.engine(), &binary).unwrap();
        let instance = f.linker.instantiate(&mut f.store, &module).unwrap();
        let getpid = instance
            .get_typed_func::<(), i32>(&mut f.store, "getpid")
            .unwrap();
        assert_eq!(getpid.call(&mut f.store, ()).unwrap(), expected);
        assert_eq!(getpid.call(&mut f.store, ()).unwrap(), expected);
        f.store.data().cancel.select(FinalOutcome::Signal(15));
        assert!(getpid.call(&mut f.store, ()).is_err());
    }
}

#[test]
fn logical_identity_scalars_have_exact_signatures_and_refuse_after_cancellation() {
    use wasm_encoder::{
        EntityType, ExportKind, ExportSection, ImportSection, TypeSection, ValType,
    };
    let mut types = TypeSection::new();
    types.ty().function([], [ValType::I32]);
    let names = ["getpid", "process_id", "parent_process_id"];
    let mut imports = ImportSection::new();
    let mut exports = ExportSection::new();
    for (index, name) in names.into_iter().enumerate() {
        imports.import("runtime_proc", name, EntityType::Function(0));
        exports.export(name, ExportKind::Func, index as u32);
    }
    let mut binary = wasm_encoder::Module::new();
    binary.section(&types).section(&imports).section(&exports);
    let bytes = binary.finish();
    for (kind, expected) in [
        (None, [0, 1, 0]),
        (Some(process::ProcessKind::Process), [2, 2, 1]),
        (Some(process::ProcessKind::Thread), [2, 1, 0]),
    ] {
        for outcome in [FinalOutcome::Exit(23), FinalOutcome::Signal(15)] {
            assert_scalar_identity(&bytes, kind, expected, outcome);
        }
    }
}

fn assert_scalar_identity(
    bytes: &[u8],
    kind: Option<process::ProcessKind>,
    expected: [i32; 3],
    outcome: FinalOutcome,
) {
    let mut f = Fixture::with_kind(kind);
    let module = Module::new(f.store.engine(), bytes).unwrap();
    let instance = f.linker.instantiate(&mut f.store, &module).unwrap();
    let queries = ["getpid", "process_id", "parent_process_id"].map(|name| {
        instance
            .get_typed_func::<(), i32>(&mut f.store, name)
            .unwrap()
    });
    for _ in 0..3 {
        for (query, value) in queries.iter().zip(expected) {
            assert_eq!(query.call(&mut f.store, ()).unwrap(), value);
        }
    }
    let next = f
        .runtime
        .admit_fixture(expected[0], process::ProcessKind::Process, Arc::default())
        .unwrap();
    assert_eq!(
        next.execution_id().get(),
        if kind.is_some() { 3 } else { 2 }
    );
    f.store.data().cancel.select(outcome);
    for query in queries
        .into_iter()
        .skip(if matches!(outcome, FinalOutcome::Exit(_)) {
            1
        } else {
            0
        })
    {
        assert!(query.call(&mut f.store, ()).is_err());
    }
}

#[test]
fn runtime_proc_inherited_fds_are_a_stable_launch_snapshot() {
    use wasm_encoder::{
        EntityType, ExportKind, ExportSection, ImportSection, TypeSection, ValType,
    };

    let mut types = TypeSection::new();
    types.ty().function([ValType::I32], [ValType::I32]);
    let mut imports = ImportSection::new();
    imports.import("runtime_proc", "inherited_fd", EntityType::Function(0));
    let mut exports = ExportSection::new();
    exports.export("inherited_fd", ExportKind::Func, 0);
    let mut binary = wasm_encoder::Module::new();
    binary.section(&types).section(&imports).section(&exports);
    let binary = binary.finish();

    let mut sparse = Stdio::inherited();
    let input = sparse.fds.remove(&0).unwrap();
    let output = sparse.fds.remove(&1).unwrap();
    sparse.fds.insert(17, input);
    sparse.fds.insert(i32::MAX, output);
    for (stdio, expected) in [(Stdio::inherited(), [0, 1, 2]), (sparse, [2, 17, i32::MAX])] {
        let mut f = Fixture::with_stdio(stdio);
        let module = Module::new(f.store.engine(), &binary).unwrap();
        let instance = f.linker.instantiate(&mut f.store, &module).unwrap();
        let inherited = instance
            .get_typed_func::<i32, i32>(&mut f.store, "inherited_fd")
            .unwrap();
        let before =
            [0, 1, 2, 3, -1, i32::MAX].map(|index| inherited.call(&mut f.store, index).unwrap());
        assert_eq!(
            before,
            [
                expected[0],
                expected[1],
                expected[2],
                process::NOENT,
                process::NOENT,
                process::NOENT
            ]
        );
        assert_eq!(f.store.data_mut().processes.close(expected[0]), 0);
        assert_eq!(f.store.data_mut().processes.renumber(expected[1], 23), 0);
        let after =
            [0, 1, 2, 3, -1, i32::MAX].map(|index| inherited.call(&mut f.store, index).unwrap());
        assert_eq!(
            after, before,
            "closing and renumbering descriptors must not change launch bindings"
        );
    }
}

#[test]
fn package_handoff_native_rejects_before_pointers_and_preserves_cancellation() {
    use wasm_encoder::{
        EntityType, ExportKind, ExportSection, ImportSection, TypeSection, ValType,
    };
    let mut types = TypeSection::new();
    types.ty().function([ValType::I32; 4], [ValType::I32]);
    let mut imports = ImportSection::new();
    imports.import("bun_package_scripts", "handoff", EntityType::Function(0));
    let mut exports = ExportSection::new();
    exports.export("handoff", ExportKind::Func, 0);
    let mut binary = wasm_encoder::Module::new();
    binary.section(&types).section(&imports).section(&exports);
    for mut f in Fixture::both() {
        let module = Module::new(f.store.engine(), binary.as_slice()).unwrap();
        // This module has no memory. Even invalid pointers must return NOTSUP untouched.
        let instance = f.linker.instantiate(&mut f.store, &module).unwrap();
        let handoff = instance
            .get_typed_func::<(i32, i32, i32, i32), i32>(&mut f.store, "handoff")
            .unwrap();
        assert_eq!(
            handoff.call(&mut f.store, (-1, -1, -1, -1)).unwrap(),
            process::NOTSUP
        );
        let [reader, writer] = f.pipe();
        f.write(1024, b"live");
        assert_eq!(f.call("runtime_proc", "write", (writer, 1024, 4)), 4);
        assert_eq!(f.call("runtime_proc", "read", (reader, 2048, 4)), 4);
        assert_eq!(f.bytes(2048, 4), b"live");
        f.store.data().cancel.kill(15);
        assert!(handoff.call(&mut f.store, (-1, -1, -1, -1)).is_err());
        assert_eq!(
            f.store.data().cancel.select(FinalOutcome::Exit(126)),
            FinalOutcome::Signal(15)
        );
    }
}

#[test]
fn runtime_proc_exec_links_and_rejects_replacement_without_committing() {
    use wasm_encoder::{
        EntityType, ExportKind, ExportSection, ImportSection, TypeSection, ValType,
    };

    let mut types = TypeSection::new();
    types
        .ty()
        .function([ValType::I32, ValType::I32], [ValType::I32]);
    let mut imports = ImportSection::new();
    imports.import("runtime_proc", "exec", EntityType::Function(0));
    let mut exports = ExportSection::new();
    exports.export("exec", ExportKind::Func, 0);
    let mut binary = wasm_encoder::Module::new();
    binary.section(&types).section(&imports).section(&exports);
    let binary = binary.finish();

    for mut f in Fixture::both() {
        let module = Module::new(f.store.engine(), &binary).unwrap();
        let instance = f.linker.instantiate(&mut f.store, &module).unwrap();
        let exec = instance
            .get_typed_func::<(i32, i32), i32>(&mut f.store, "exec")
            .unwrap();
        let pid = f.store.data().processes.pid;
        let inherited = [0, 1, 2].map(|index| f.call("runtime_proc", "inherited_fd", index));
        let [reader, writer] = f.pipe();
        let request = br#"{"executable":"/bin/bun","argv":["bun"],"env":{},"cwd":"/","fds":[]}"#;
        f.write(1024, request);
        assert_eq!(
            exec.call(&mut f.store, (1024, request.len() as i32))
                .unwrap(),
            process::NOTSUP
        );
        assert!(f.store.data().cancel.check().is_ok());
        assert_eq!(f.store.data().processes.pid, pid);
        assert_eq!(
            [0, 1, 2].map(|index| f.call("runtime_proc", "inherited_fd", index)),
            inherited
        );
        assert_eq!(f.call("runtime_proc", "write", (writer, 1024, 1)), 1);
        assert_eq!(f.call("runtime_proc", "read", (reader, 2048, 1)), 1);
        assert_eq!(f.bytes(2048, 1), b"{");
        let detail = f.call("runtime_proc", "spawn_error", (0, 2048, 1024));
        assert!(
            String::from_utf8(f.bytes(2048, detail as usize))
                .unwrap()
                .contains("not supported")
        );

        f.store.data().cancel.kill(15);
        assert!(
            exec.call(&mut f.store, (1024, request.len() as i32))
                .is_err()
        );
        assert_eq!(
            f.store.data().cancel.select(FinalOutcome::Exit(126)),
            FinalOutcome::Signal(15)
        );
    }
}

struct Fixture {
    store: Store<Host>,
    linker: Linker<Host>,
    runtime: Arc<Runtime>,
    /// A shared fixture's group backing: fields drop in order, so it outlives `store`.
    _backing: Option<crate::shm::SharedMemoryLease>,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.runtime.shutdown();
    }
}
impl Fixture {
    fn new() -> Self {
        Self::at(std::path::Path::new(env!("CARGO_MANIFEST_DIR")))
    }
    fn with_stdio(stdio: Stdio) -> Self {
        Self::with_memory_and_stdio(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")),
            false,
            stdio,
        )
    }
    /// The same imports over a memory group's shared memory.
    fn shared() -> Self {
        Self::with_memory(std::path::Path::new(env!("CARGO_MANIFEST_DIR")), true)
    }
    /// A private-memory fixture, then a shared-memory one.
    fn both() -> [Self; 2] {
        [Self::new(), Self::shared()]
    }
    fn at(directory: &std::path::Path) -> Self {
        Self::with_memory(directory, false)
    }
    fn with_memory(directory: &std::path::Path, shared: bool) -> Self {
        Self::with_memory_and_stdio(directory, shared, Stdio::inherited())
    }
    fn with_memory_and_stdio(directory: &std::path::Path, shared: bool, stdio: Stdio) -> Self {
        Self::with_memory_stdio_and_kind(directory, shared, stdio, None)
    }
    fn with_kind(kind: Option<process::ProcessKind>) -> Self {
        Self::with_memory_stdio_and_kind(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")),
            false,
            Stdio::inherited(),
            kind,
        )
    }
    fn with_mounts(dirs: Vec<(std::path::PathBuf, String)>) -> Self {
        Self::with_dirs_memory_stdio_and_kind(dirs, false, Stdio::inherited(), None)
    }
    fn with_memory_stdio_and_kind(
        directory: &std::path::Path,
        shared: bool,
        stdio: Stdio,
        kind: Option<process::ProcessKind>,
    ) -> Self {
        Self::with_dirs_memory_stdio_and_kind(
            vec![(directory.into(), "/".into())],
            shared,
            stdio,
            kind,
        )
    }
    fn with_dirs_memory_stdio_and_kind(
        dirs: Vec<(std::path::PathBuf, String)>,
        shared: bool,
        stdio: Stdio,
        kind: Option<process::ProcessKind>,
    ) -> Self {
        let mut config = Config::new();
        config.epoch_interruption(true);
        let engine = Engine::new(&config).unwrap();
        let module = Module::new(&engine,b"\0asm\x01\0\0\0\x01\x04\x01\x60\0\0\x03\x02\x01\0\x07\x0a\x01\x06_start\0\0\x0a\x04\x01\x02\0\x0b").unwrap();
        let runtime = Runtime::new(engine.clone(), module, dirs).unwrap();
        let net = crate::net::Net::new();
        let cancel = Arc::new(Cancellation::default());
        let mut wasi = wasmtime_wasi::WasiCtxBuilder::new();
        stdio.install(&mut wasi, cancel.clone());
        for (host, guest) in &runtime.dirs {
            wasi.preopened_dir(
                host,
                guest,
                wasmtime_wasi::DirPerms::all(),
                wasmtime_wasi::FilePerms::all(),
            )
            .unwrap();
        }
        let root_cancel = if kind.is_some() {
            Arc::default()
        } else {
            cancel.clone()
        };
        let root = runtime.admit_root(root_cancel).unwrap();
        let admission = match kind {
            Some(kind) => runtime.admit_fixture(0, kind, cancel.clone()).unwrap(),
            None => root,
        };
        let processes = process::Processes::new(admission, stdio, net.notify());
        let watches = crate::fs_watch::Watches::new(net.notify());
        let mut store = Store::new(
            &engine,
            Host {
                nested: crate::nested::State::default(),
                wasi: wasi.build_p1(),
                watches,
                net,
                memory: None,
                trace: false,
                processes,
                shm: None,
                limits: StoreLimitsBuilder::new().build(),
                functions: Vec::new(),
                cancel,
                cwd: "/work/app".into(),
            },
        );
        store.set_epoch_deadline(1);
        let backing = shared.then(|| {
            let policy = crate::shm::GroupPolicy {
                maximum_pages: 8192,
                ..crate::shm::GroupPolicy::default()
            };
            let budget = crate::shm::GroupBackingBudget::default();
            crate::shm::MemoryGroup::new(&engine, policy, budget)
                .unwrap()
                .memory_lease()
        });
        let memory = match &backing {
            Some(lease) => GuestMemory::Shared(lease.clone()),
            None => {
                GuestMemory::Private(Memory::new(&mut store, MemoryType::new(1, None)).unwrap())
            }
        };
        store.data_mut().memory = Some(memory);
        let mut linker = Linker::new(&engine);
        wasmtime_wasi::p1::add_to_linker_sync(&mut linker, |host: &mut Host| &mut host.wasi)
            .unwrap();
        add_import(&mut linker, &mut store).unwrap();
        Self {
            store,
            linker,
            runtime,
            _backing: backing,
        }
    }
    fn call<P: WasmParams>(&mut self, module: &str, name: &str, args: P) -> i32 {
        let function = self
            .linker
            .get(&mut self.store, module, name)
            .unwrap()
            .into_func()
            .unwrap();
        function
            .typed::<P, i32>(&self.store)
            .unwrap()
            .call(&mut self.store, args)
            .unwrap()
    }

    fn memory(&self) -> GuestMemory {
        self.store.data().memory.clone().unwrap()
    }
    fn write(&mut self, ptr: usize, bytes: &[u8]) {
        self.memory().write(&mut self.store, ptr, bytes).unwrap();
    }
    fn bytes(&self, ptr: usize, len: usize) -> Vec<u8> {
        self.memory().read(&self.store, ptr..ptr + len).unwrap()
    }
    fn word(&self, ptr: usize) -> i32 {
        i32::from_le_bytes(self.bytes(ptr, 4).try_into().unwrap())
    }
    fn pipe(&mut self) -> [i32; 2] {
        assert_eq!(self.call("runtime_proc", "pipe", 0), 0);
        [self.word(0), self.word(4)]
    }
    fn iovec(&mut self, ptr: i32, len: i32) {
        self.write(32, &ptr.to_le_bytes());
        self.write(36, &len.to_le_bytes());
    }
}

#[test]
fn network_slots_have_no_child_or_signal_transport() {
    assert_eq!(SLOT_NAMES.len(), 19);
    assert_eq!(
        &SLOT_NAMES[12..],
        &[
            "shutdown",
            "local_addr",
            "lookup_start",
            "lookup_head",
            "listen_path",
            "connect_path",
            "fetch_stream"
        ]
    );
    assert!(
        SLOT_NAMES
            .iter()
            .all(|name| !name.starts_with("child_") && *name != "spawn" && *name != "signal")
    );
}

#[test]
fn lookup_sized_results_do_not_overwrite_small_buffers() {
    for mut f in Fixture::both() {
        let memory = f.memory();
        f.write(0, &[0x7f; 4]);
        let output = || Output::Bytes(b"abcd".to_vec());
        assert_eq!(put(&memory, &mut f.store, 0, 3, output()).unwrap(), 4);
        assert_eq!(f.bytes(0, 4), [0x7f; 4]);
        assert_eq!(put(&memory, &mut f.store, 0, 4, output()).unwrap(), 4);
        assert_eq!(f.bytes(0, 4), b"abcd");
    }
}

#[test]
fn lookup_start_rejects_invalid_utf8_before_allocating_a_handle() {
    let mut f = Fixture::new();
    f.write(1024, &[0xff]);
    let generation = f.store.data().net.notify().generation();
    let lookup_start = functions(&mut f.store)
        .into_iter()
        .nth(14)
        .flatten()
        .unwrap()
        .typed::<(i32, i32, i32, i32), i32>(&f.store)
        .unwrap();

    assert_eq!(
        lookup_start.call(&mut f.store, (1024, 1, 0, 0)).unwrap(),
        crate::net::ERROR
    );
    assert!(matches!(
        f.store.data_mut().net.lookup_head(1),
        Output::Code(crate::net::BADF)
    ));
    assert_eq!(f.store.data().net.notify().generation(), generation);
    let error = match f.store.data_mut().net.error(0) {
        Output::Bytes(bytes) => serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
        Output::Code(code) => panic!("expected handle-less lookup error, got {code}"),
    };
    assert_eq!(error["code"], "EINVAL");
    assert_eq!(error["syscall"], "getaddrinfo");
}

#[test]
fn runtime_pipe_and_preview1_io_close_and_renumber_share_descriptors() {
    for mut f in Fixture::both() {
        let [read, write] = f.pipe();
        f.write(128, b"abc");
        assert_eq!(f.call("runtime_proc", "write", (write, 128, 3)), 3);
        f.iovec(256, 8);
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_read", (read, 32, 1, 48)),
            0
        );
        assert_eq!(f.word(48), 3);
        assert_eq!(f.bytes(256, 3), b"abc");
        f.iovec(128, 3);
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_write", (write, 32, 1, 48)),
            0
        );
        assert_eq!(f.word(48), 3);
        assert_eq!(f.call("runtime_proc", "read", (read, 256, 3)), 3);
        assert_eq!(f.bytes(256, 3), b"abc");
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_renumber", (write, 19)),
            0
        );
        assert_eq!(
            f.call("runtime_proc", "write", (write, 128, 3)),
            process::BADF
        );
        assert_eq!(f.call("runtime_proc", "write", (19, 128, 3)), 3);
        assert_eq!(f.call("runtime_proc", "read", (read, 256, 3)), 3);
        assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", 19), 0);
        f.iovec(256, 8);
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_read", (read, 32, 1, 48)),
            0
        );
        assert_eq!(f.word(48), 0);
        assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", read), 0);
        assert_eq!(
            f.call("runtime_proc", "read", (read, 256, 3)),
            process::BADF
        );
    }
}

#[test]
fn stdio_binding_can_be_read_through_both_abis_without_buffer_loss() {
    for mut f in Fixture::both() {
        let [read, write] = f.pipe();
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_renumber", (read, 0)),
            0
        );
        f.write(128, b"abcdef");
        assert_eq!(f.call("runtime_proc", "write", (write, 128, 6)), 6);
        f.iovec(256, 1);
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_read", (0, 32, 1, 48)),
            0
        );
        assert_eq!(f.bytes(256, 1), b"a");
        assert_eq!(f.call("runtime_proc", "read", (0, 256, 5)), 5);
        assert_eq!(f.bytes(256, 5), b"bcdef");
        assert_eq!(f.call("wasi_snapshot_preview1", "fd_renumber", (0, 19)), 0);
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_read", (0, 32, 1, 48)),
            -process::BADF
        );
        assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", 19), 0);
        assert_eq!(
            f.call("runtime_proc", "write", (write, 128, 1)),
            process::PIPE
        );
    }
}

#[test]
fn process_import_faults_return_errno_before_resource_changes_or_job_reap() {
    for mut f in Fixture::both() {
        assert_eq!(f.call("runtime_proc", "pipe", 65535), process::FAULT);
        let [read, write] = f.pipe();
        assert_eq!(read, process::FIRST_HANDLE);
        assert_eq!(write, read + 1);
        assert_eq!(
            f.call("runtime_proc", "poll", (0, -1, 0, 64)),
            process::FAULT
        );
        let request = serde_json::to_vec(
        &serde_json::json!({"executable":"/bin/bun","argv":[],"env":{},"cwd":"/","job":0,"fds":[]}),
    )
    .unwrap();
        f.write(512, &request);
        let pid = f.call("runtime_proc", "spawn", (512, request.len() as i32));
        assert!(pid > 0);
        let job = f.call("runtime_proc", "job_of", pid);
        assert_eq!(
            f.call("runtime_proc", "wait_job", (job, 1, 65532)),
            process::FAULT
        );
        assert_eq!(f.call("runtime_proc", "wait_job", (job, 0, 80)), 0);
        assert_eq!(f.word(80), 0);
        assert_eq!(f.word(84), 0);
        assert_eq!(f.call("runtime_proc", "wait", (pid, 88)), process::CHILD);
        assert_eq!(
            f.call("runtime_proc", "wait_job", (job, 1, 80)),
            process::CHILD
        );
    }
}

#[test]
fn signal_import_uses_wasi_errno_and_unwinds_default_death() {
    let mut f = Fixture::new();
    assert_eq!(f.call("runtime_proc", "signal", (32, 0)), process::INVAL);
    assert_eq!(f.call("runtime_proc", "signal", (19, 3)), process::NOTSUP);
    for ignored in [17, 18, 23, 28] {
        assert_eq!(f.call("runtime_proc", "signal", (ignored, 3)), 0);
        assert!(f.store.data().cancel.check().is_ok());
    }
    let function = f
        .linker
        .get(&mut f.store, "runtime_proc", "signal")
        .unwrap()
        .into_func()
        .unwrap()
        .typed::<(i32, i32), i32>(&f.store)
        .unwrap();
    assert!(function.call(&mut f.store, (15, 3)).is_err());
    assert_eq!(
        f.store.data().cancel.select(FinalOutcome::Exit(1)),
        FinalOutcome::Signal(15)
    );
}

#[test]
fn restoring_default_preserves_standard_ignored_signals() {
    let mut f = Fixture::new();
    for signal in [17, 18, 23, 28] {
        assert_eq!(f.call("runtime_proc", "signal", (signal, 2)), 0);
        assert_eq!(f.call("runtime_proc", "signal", (signal, 3)), 0);
        assert!(f.store.data().cancel.interrupted());
        assert_eq!(f.call("runtime_proc", "signal", (signal, 0)), 0);
        assert!(!f.store.data().cancel.interrupted());
        assert_eq!(f.call("runtime_proc", "signal", (signal, 3)), 0);
        assert!(f.store.data().cancel.check().is_ok());
    }
    for signal in [32, 33, 65, -1] {
        assert_eq!(
            f.call("runtime_proc", "signal", (signal, 0)),
            process::INVAL
        );
    }
    for signal in 19..=22 {
        assert_eq!(
            f.call("runtime_proc", "signal", (signal, 0)),
            process::NOTSUP
        );
    }
}

impl Fixture {
    fn open_manifest(&mut self, directory: i32) -> i32 {
        self.write(1024, b"Cargo.toml");
        let rights = (1i64 << 1) | (1i64 << 21); // FD_READ | FD_FILESTAT_GET
        assert_eq!(
            self.call(
                "wasi_snapshot_preview1",
                "path_open",
                (directory, 0, 1024, 10, 0, rights, 0i64, 0, 1080)
            ),
            0
        );
        self.word(1080)
    }
}

#[test]
fn inherited_fd_three_replaces_the_preopen_without_relocation_or_revival() {
    let mut f = Fixture::new();
    let [read, write] = f.store.data_mut().processes.pipe().unwrap();
    assert_eq!(f.store.data_mut().processes.renumber(read, 3), 0);
    // Shared limitation, tracked by the Waffle descriptor-collision design
    // follow-up: inheriting fd3 replaces the root preopen, so libc's scan stops
    // at fd3. Change both hosts together when Waffle's policy changes.
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_prestat_get", (3, 256)),
        -process::BADF
    );
    for fd in [4, 5, 6] {
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_prestat_get", (fd, 256)),
            0
        );
    }
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_prestat_get", (7, 256)),
        -process::BADF
    );
    f.write(1024, b"Cargo.toml");
    for fd in [3, 7] {
        assert_eq!(
            f.call(
                "wasi_snapshot_preview1",
                "path_open",
                (fd, 0, 1024, 10, 0, 2i64, 0i64, 0, 1080)
            ),
            -process::BADF
        );
    }
    assert_eq!(f.store.data_mut().processes.write(write, b"x"), 1);
    let mut byte = [0];
    assert_eq!(f.store.data().processes.read(3, &mut byte), 1);
    assert_eq!(byte, *b"x");
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", 3), 0);
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_fdstat_get", (3, 256)),
        -process::BADF
    );
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_prestat_get", (3, 256)),
        -process::BADF
    );
    assert_eq!(
        f.store.data_mut().processes.write(write, b"x"),
        process::PIPE
    );
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_prestat_get", (7, 256)),
        -process::BADF
    );
}

#[test]
fn engine_preopens_form_a_contiguous_libc_scan_ending_at_ebadf() {
    let mut f = Fixture::new();
    for name in ["quickjs", "jsc"] {
        f.runtime.register_engine(name, &f.runtime.module).unwrap();
    }
    // wasi-libc's actual scan accepts success, stops at BADF, and aborts on
    // every other errno. Check names too, not merely successful descriptors.
    for (fd, expected) in [(3, "/"), (4, "/bin"), (5, "/opt/bun"), (6, "/usr/bin")] {
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_prestat_get", (fd, 256)),
            0
        );
        let len = f.word(260);
        assert_eq!(
            f.call(
                "wasi_snapshot_preview1",
                "fd_prestat_dir_name",
                (fd, 512, len)
            ),
            0
        );
        assert_eq!(f.bytes(512, len as usize), expected.as_bytes());
    }
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_prestat_get", (7, 256)),
        -process::BADF
    );
    // Open non-preopen descriptors also return BADF, exactly as in Waffle.
    let file = f.open_manifest(3);
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_prestat_get", (file, 256)),
        -process::BADF
    );
}

#[test]
fn renumber_files_and_streams_replaces_the_destination_without_hidden_entries() {
    for mut f in Fixture::both() {
        let [read, write] = f.pipe();
        let file = f.open_manifest(3);
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_renumber", (read, 9)),
            0
        );
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_renumber", (file, 9)),
            0
        );
        assert_eq!(
            f.call("runtime_proc", "write", (write, 0, 1)),
            process::PIPE
        );
        f.iovec(2048, 8);
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_read", (9, 32, 1, 48)),
            0
        );
        assert_eq!(f.bytes(2048, 8), b"[package");
        assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", 9), 0);
        let [read, _write] = f.pipe();
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_renumber", (read, 3)),
            0
        );
        assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", 3), 0);
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_prestat_get", (3, 256)),
            -process::BADF
        );
    }
}

#[test]
fn preview1_poll_reports_process_readiness_hangup_and_regular_files() {
    for mut f in Fixture::both() {
        let [read, write] = f.pipe();
        let file = f.open_manifest(3);
        let mut subscriptions = [0u8; 96];
        subscriptions[..8].copy_from_slice(&41u64.to_le_bytes());
        subscriptions[8] = 1;
        subscriptions[16..20].copy_from_slice(&read.to_le_bytes());
        subscriptions[48..56].copy_from_slice(&42u64.to_le_bytes());
        subscriptions[56] = 1;
        subscriptions[64..68].copy_from_slice(&file.to_le_bytes());
        f.write(512, &subscriptions);
        assert_eq!(
            f.call("wasi_snapshot_preview1", "poll_oneoff", (512, 2048, 2, 128)),
            0
        );
        assert_eq!(f.word(128), 1);
        assert_eq!(f.word(2048), 42);
        assert_eq!(f.word(2056) & 0xffff, 0);
        assert!(u64::from_le_bytes(f.bytes(2064, 8).try_into().unwrap()) > 0);
        assert_eq!(f.bytes(2072, 2), &0u16.to_le_bytes());
        assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", write), 0);
        assert_eq!(
            f.call("wasi_snapshot_preview1", "poll_oneoff", (512, 2048, 1, 128)),
            0
        );
        assert_eq!(f.word(128), 1);
        assert_eq!(f.word(2048), 41);
        assert_eq!(f.bytes(2072, 2), &1u16.to_le_bytes());
        assert_eq!(f.bytes(512, 96), subscriptions);
    }
}

#[test]
fn preview1_poll_reports_regular_file_nbytes_and_eof_hangup() {
    let root =
        std::env::temp_dir().join(format!("bun-wasm-poll-regular-file-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let _scratch = Scratch(root.clone());
    std::fs::write(root.join("five.txt"), b"hello").unwrap();

    let mut f = Fixture::at(&root);
    let fd = open_read_only(&mut f, b"five.txt");

    let mut sub = [0u8; 48];
    sub[..8].copy_from_slice(&77u64.to_le_bytes());
    sub[8] = 1; // FD_READ
    sub[16..20].copy_from_slice(&fd.to_le_bytes());
    f.write(512, &sub);

    // Before reading: nonzero readiness count and no hangup.
    assert_eq!(
        f.call("wasi_snapshot_preview1", "poll_oneoff", (512, 2048, 1, 128)),
        0
    );
    assert_eq!(f.word(128), 1);
    assert_eq!(u64::from_le_bytes(f.bytes(2048, 8).try_into().unwrap()), 77);
    assert_eq!(f.bytes(2056, 2), &0u16.to_le_bytes());
    assert!(u64::from_le_bytes(f.bytes(2064, 8).try_into().unwrap()) > 0);
    assert_eq!(f.bytes(2072, 2), &0u16.to_le_bytes());

    // Read all 5 bytes to reach EOF.
    f.iovec(4096, 5);
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_read", (fd, 32, 1, 132)),
        0
    );
    assert_eq!(f.word(132), 5);
    assert_eq!(f.bytes(4096, 5), b"hello");

    // At EOF: nonzero readiness count and FD_READWRITE_HANGUP (1).
    assert_eq!(
        f.call("wasi_snapshot_preview1", "poll_oneoff", (512, 2048, 1, 128)),
        0
    );
    assert_eq!(f.word(128), 1);
    assert_eq!(u64::from_le_bytes(f.bytes(2048, 8).try_into().unwrap()), 77);
    assert_eq!(f.bytes(2056, 2), &0u16.to_le_bytes());
    assert!(u64::from_le_bytes(f.bytes(2064, 8).try_into().unwrap()) > 0);
    assert_eq!(f.bytes(2072, 2), &1u16.to_le_bytes());
}

#[test]
fn imports_can_find_memory_during_a_wasm_start_section() {
    fn section(wasm: &mut Vec<u8>, id: u8, bytes: &[u8]) {
        assert!(bytes.len() < 128);
        wasm.extend_from_slice(&[id, bytes.len() as u8]);
        wasm.extend_from_slice(bytes);
    }
    let mut f = Fixture::new();
    let mut wasm = b"\0asm\x01\0\0\0".to_vec();
    section(&mut wasm, 1, &[2, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 0, 0]);
    let mut import = vec![1, 22];
    import.extend_from_slice(b"wasi_snapshot_preview1");
    import.push(13);
    import.extend_from_slice(b"fd_fdstat_get");
    import.extend_from_slice(&[0, 0]);
    section(&mut wasm, 2, &import);
    section(&mut wasm, 3, &[1, 1]);
    section(&mut wasm, 5, &[1, 0, 1]);
    section(
        &mut wasm,
        7,
        &[1, 6, b'm', b'e', b'm', b'o', b'r', b'y', 2, 0],
    );
    section(&mut wasm, 8, &[1]);
    section(
        &mut wasm,
        10,
        &[1, 9, 0, 0x41, 1, 0x41, 16, 0x10, 0, 0x1a, 0x0b],
    );
    let module = Module::new(f.store.engine(), wasm).unwrap();
    f.store.data_mut().memory = None;
    let instance = f.linker.instantiate(&mut f.store, &module).unwrap();
    let memory = instance.get_memory(&mut f.store, "memory").unwrap();
    assert_eq!(
        &memory.data(&f.store)[24..32],
        &((1u64 << 6) | (1u64 << 27)).to_le_bytes()
    );
}

#[test]
fn virtual_files_survive_stdio_replacement_high_handles_and_allocator_reuse() {
    let mut f = Fixture::new();
    for fd in 0i32..3 {
        let file = f.open_manifest(3);
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_renumber", (file, fd)),
            0
        );
        assert_eq!(f.call("wasi_snapshot_preview1", "fd_renumber", (fd, fd)), 0);
        f.iovec(2048, 8);
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_read", (fd, 32, 1, 48)),
            0
        );
        assert_eq!(f.bytes(2048, 8), b"[package");
        assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", fd), 0);
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_fdstat_get", (fd, 256)),
            -process::BADF
        );
    }
    let file = f.open_manifest(3);
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "fd_renumber",
            (file, process::FIRST_HANDLE)
        ),
        0
    );
    let [read, _write] = f.pipe();
    assert!(read > process::FIRST_HANDLE);
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_close", process::FIRST_HANDLE),
        0
    );
    let first = f.open_manifest(3);
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", first), 0);
    let reused = f.open_manifest(3);
    assert_eq!(first, reused);
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_renumber", (reused, reused)),
        0
    );
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_renumber", (read, read)),
        0
    );
}

#[test]
fn moved_directory_translates_all_path_handle_positions_without_stream_aliases() {
    let mut f = Fixture::new();
    let [read, _write] = f.pipe();
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_renumber", (read, 7)),
        0
    );
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_renumber", (3, 11)), 0);
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "fd_prestat_dir_name",
            (11, 256, 16)
        ),
        0
    );
    assert_eq!(f.bytes(256, 1), b"/");
    let file = f.open_manifest(11);
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_filestat_get", (file, 2048)),
        0
    );
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_fdstat_get", (file, 256)),
        0
    );
    f.write(1024, b"Cargo.toml");
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "path_filestat_get",
            (11, 0, 1024, 10, 2048)
        ),
        0
    );
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "path_link",
            (11, 0, 1024, 10, 7, 1024, 10)
        ),
        -process::BADF
    );
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "path_link",
            (7, 0, 1024, 10, 11, 1024, 10)
        ),
        -process::BADF
    );
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "path_rename",
            (11, 1024, 10, 7, 1024, 10)
        ),
        -process::BADF
    );
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "path_rename",
            (7, 1024, 10, 11, 1024, 10)
        ),
        -process::BADF
    );
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "path_symlink",
            (1024, 10, 7, 1024, 10)
        ),
        -process::BADF
    );
    for name in ["fd_datasync", "fd_sync"] {
        assert_eq!(f.call("wasi_snapshot_preview1", name, 7), -process::BADF);
    }
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_advise", (7, 0i64, 0i64, 0)),
        -process::BADF
    );
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_allocate", (7, 0i64, 0i64)),
        -process::BADF
    );
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_seek", (7, 0i64, 0, 256)),
        -process::BADF
    );
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_tell", (7, 256)),
        -process::BADF
    );
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "fd_readdir",
            (7, 2048, 64, 0i64, 256)
        ),
        -process::BADF
    );
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_fdstat_set_flags", (7, 0)),
        -process::BADF
    );
    // Live pipe supports monotonic fd_fdstat_set_rights reduction without escalating.
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "fd_fdstat_set_rights",
            (7, 1i64 << 6, 0i64)
        ),
        76
    );
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "fd_fdstat_set_rights",
            (7, 0i64, 0i64)
        ),
        0
    );
}

#[test]
fn preview1_poll_preserves_duplicate_streams_unknown_handles_and_relative_clocks() {
    let mut f = Fixture::new();
    let [read, write] = f.pipe();
    let dup = f.call("runtime_proc", "dup", read);
    f.write(256, b"x");
    assert_eq!(f.call("runtime_proc", "write", (write, 256, 1)), 1);
    let mut subscriptions = [0u8; 144];
    for (index, fd) in [read, dup, 99].into_iter().enumerate() {
        let at = index * 48;
        subscriptions[at..at + 8].copy_from_slice(&(index as u64 + 51).to_le_bytes());
        subscriptions[at + 8] = 1;
        subscriptions[at + 16..at + 20].copy_from_slice(&fd.to_le_bytes());
    }
    f.write(512, &subscriptions);
    assert_eq!(
        f.call("wasi_snapshot_preview1", "poll_oneoff", (512, 2048, 3, 128)),
        0
    );
    assert_eq!(f.word(128), 3);
    assert_eq!(f.word(2048), 51);
    assert_eq!(f.word(2080), 52);
    assert_eq!(f.word(2112), 53);
    assert_eq!(f.bytes(2120, 2), &8u16.to_le_bytes());
    assert_eq!(f.bytes(512, 144), subscriptions);
    let mut clock = [0u8; 48];
    clock[..8].copy_from_slice(&61u64.to_le_bytes());
    clock[16..20].copy_from_slice(&1u32.to_le_bytes());
    clock[24..32].copy_from_slice(&10_000_000u64.to_le_bytes());
    f.write(512, &clock);
    let started = std::time::Instant::now();
    assert_eq!(
        f.call("wasi_snapshot_preview1", "poll_oneoff", (512, 2048, 1, 128)),
        0
    );
    assert!(started.elapsed() >= std::time::Duration::from_millis(5));
    assert!(started.elapsed() < std::time::Duration::from_secs(2));
    assert_eq!(f.word(128), 1);
    assert_eq!(f.word(2048), 61);
    assert_eq!(f.bytes(2056, 2), &[0, 0]);
    assert_eq!(f.bytes(512, 48), clock);
}

#[test]
fn local_file_stdio_shares_offsets_between_both_abis_in_both_first_use_orders() {
    let expected = include_bytes!("../../Cargo.toml");
    for process_first in [false, true] {
        let mut f = Fixture::new();
        for fd in 0i32..3 {
            let file = f.open_manifest(3);
            assert_eq!(
                f.call("wasi_snapshot_preview1", "fd_renumber", (file, fd)),
                0
            );
            f.iovec(2048, 8);
            let iovec = f.bytes(32, 8).to_vec();
            for index in 0..3 {
                if (index % 2 == 0) == process_first {
                    assert_eq!(f.call("runtime_proc", "read", (fd, 2048, 8)), 8);
                } else {
                    assert_eq!(
                        f.call("wasi_snapshot_preview1", "fd_read", (fd, 32, 1, 48)),
                        0
                    );
                    assert_eq!(f.word(48), 8);
                }
                assert_eq!(f.bytes(2048, 8), &expected[index * 8..index * 8 + 8]);
                assert_eq!(f.bytes(32, 8), iovec);
            }
            // Async fs.read(0) waits with this ABI if a filesystem returns AGAIN.
            // Native files are synchronous, hence immediately ready, even at EOF.
            let mut subscriptions = [0u8; 32];
            for index in 0..2 {
                let at = index * 16;
                subscriptions[at..at + 4].copy_from_slice(&(index as u32).to_le_bytes());
                subscriptions[at + 4..at + 8].copy_from_slice(&fd.to_le_bytes());
                subscriptions[at + 8..at + 16].copy_from_slice(&(index as u64 + 101).to_le_bytes());
            }
            f.write(512, &subscriptions);
            assert_eq!(f.call("runtime_proc", "poll", (512, 2, 0, 2048)), 2);
            assert_eq!(f.word(2048), 101);
            assert_eq!(f.word(2064), 102);
            assert_eq!(f.bytes(512, 32), subscriptions);
            assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", fd), 0);
            assert_eq!(f.call("runtime_proc", "read", (fd, 2048, 8)), process::BADF);
        }
    }
}

#[test]
fn local_file_writes_share_offsets_without_modifying_guest_iovecs() {
    struct Scratch(std::path::PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).unwrap();
            assert!(!self.0.exists());
        }
    }
    let directory =
        std::env::temp_dir().join(format!("bun-wasm-native-file-{}", std::process::id()));
    std::fs::create_dir(&directory).unwrap();
    let scratch = Scratch(directory);
    for shared in [false, true] {
        std::fs::write(scratch.0.join("output"), b"").unwrap();
        let mut f = Fixture::with_memory(&scratch.0, shared);
        f.write(1024, b"output");
        assert_eq!(
            f.call(
                "wasi_snapshot_preview1",
                "path_open",
                (3, 0, 1024, 6, 0, 64i64, 0i64, 0, 1080)
            ),
            0
        );
        let file = f.word(1080);
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_renumber", (file, 1)),
            0
        );
        f.write(256, b"abc");
        f.iovec(256, 3);
        let iovec = f.bytes(32, 8).to_vec();
        assert_eq!(f.call("runtime_proc", "write", (1, 256, 3)), 3);
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_write", (1, 32, 1, 48)),
            0
        );
        assert_eq!(f.word(48), 3);
        assert_eq!(f.call("runtime_proc", "write", (1, 256, 3)), 3);
        assert_eq!(f.bytes(32, 8), iovec);
        assert_eq!(
            f.call("runtime_proc", "write", (1, 65535, 3)),
            process::FAULT
        );
        assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", 1), 0);
        assert_eq!(
            std::fs::read(scratch.0.join("output")).unwrap(),
            b"abcabcabc"
        );
    }
}

#[test]
fn zero_page_exported_memory_does_not_prevent_descriptor_initialization() {
    let mut f = Fixture::new();
    let module = Module::new(f.store.engine(), b"\0asm\x01\0\0\0\x01\x04\x01\x60\0\0\x03\x02\x01\0\x05\x03\x01\0\0\x07\x13\x02\x06memory\x02\0\x06_start\0\0\x0a\x04\x01\x02\0\x0b").unwrap();
    let instance = f.linker.instantiate(&mut f.store, &module).unwrap();
    f.store.data_mut().memory = instance
        .get_memory(&mut f.store, "memory")
        .map(GuestMemory::Private);
    process::wasi::initialize(&f.linker, &mut f.store).unwrap();
    instance
        .get_typed_func::<(), ()>(&mut f.store, "_start")
        .unwrap()
        .call(&mut f.store, ())
        .unwrap();
}

#[test]
fn access_import_validation_never_allocates_a_request_on_invalid_input() {
    let mut f = Fixture::new();
    f.write(1024, b"/bin/bun");
    f.write(2048, b"/");
    for mode in [0, 2, 3, -1] {
        assert_eq!(
            f.call("runtime_proc", "access_start", (1024, 8, 2048, 1, mode)),
            process::INVAL
        );
    }
    for (path, cwd) in [
        (b"".as_slice(), b"/".as_slice()),
        (b"a\0b", b"/"),
        (b"bun", b""),
        (b"bun", b"bin"),
        (b"bun", b"/a\0b"),
        (&[255], b"/"),
        (b"bun", &[255]),
    ] {
        f.write(1024, path);
        f.write(2048, cwd);
        assert_eq!(
            f.call(
                "runtime_proc",
                "access_start",
                (1024, path.len() as i32, 2048, cwd.len() as i32, 1)
            ),
            process::INVAL
        );
    }
    assert_eq!(
        f.call("runtime_proc", "access_start", (65536, 1, 2048, 1, 1)),
        process::FAULT
    );
    assert_eq!(
        f.call("runtime_proc", "access_start", (1024, 1, 65536, 1, 1)),
        process::FAULT
    );
    assert_eq!(f.call("runtime_proc", "access_take", 1), process::BADF);
    assert_eq!(f.call("runtime_proc", "access_cancel", 1), process::BADF);
    f.write(1024, b"/bin/bun");
    f.write(2048, b"/");
    let id = f.call("runtime_proc", "access_start", (1024, 8, 2048, 1, 1));
    assert_eq!(id, 1);
    // Mutating the guest strings after submission cannot alter the query.
    f.write(1024, b"/missing");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let result = f.call("runtime_proc", "access_take", id);
        if result != process::AGAIN {
            assert_eq!(result, 0);
            break;
        }
        assert!(std::time::Instant::now() < deadline);
        std::thread::yield_now();
    }
    assert_eq!(f.call("runtime_proc", "access_cancel", id), process::BADF);
    let id = f.call("runtime_proc", "access_start", (1024, 8, 2048, 1, 1));
    assert_eq!(f.call("runtime_proc", "access_cancel", id), 0);
    assert_eq!(f.call("runtime_proc", "access_take", id), process::BADF);
}

#[test]
fn engine_files_are_visible_to_wasi_metadata_open_and_readdir() {
    for mut f in Fixture::both() {
        // root is fd 3, /bin fd 4, /opt/bun fd 5.
        for path in ["bun", "node"] {
            f.write(1024, path.as_bytes());
            assert_eq!(
                f.call(
                    "wasi_snapshot_preview1",
                    "path_filestat_get",
                    (4, 0, 1024, path.len() as i32, 2048)
                ),
                0
            );
            assert_eq!(f.bytes(2064, 1), &[4]); // regular file
        }
        assert_eq!(
            f.call(
                "wasi_snapshot_preview1",
                "fd_readdir",
                (4, 2048, 1024, 0i64, 128)
            ),
            0
        );
        let count = f.word(128) as usize;
        let directory = f.bytes(2048, count);
        assert!(directory.windows(3).any(|name| name == b"bun"));
        assert!(directory.windows(4).any(|name| name == b"node"));
        for (engine, paths) in [
            ("quickjs", ["quickjs/bin/bun", "quickjs/bin/node"]),
            ("jsc", ["jsc/bin/bun", "jsc/bin/node"]),
        ] {
            for path in paths {
                f.write(1024, path.as_bytes());
                assert_eq!(
                    f.call(
                        "wasi_snapshot_preview1",
                        "path_filestat_get",
                        (5, 0, 1024, path.len() as i32, 2048)
                    ),
                    -process::NOENT
                );
            }
            f.runtime
                .register_engine(engine, &f.runtime.module)
                .unwrap();
            for path in paths {
                f.write(1024, path.as_bytes());
                assert_eq!(
                    f.call(
                        "wasi_snapshot_preview1",
                        "path_filestat_get",
                        (5, 0, 1024, path.len() as i32, 2048)
                    ),
                    0
                );
                assert_eq!(f.bytes(2064, 1), &[4]);
                let rights = (1i64 << 1) | (1i64 << 21); // FD_READ | FD_FILESTAT_GET
                assert_eq!(
                    f.call(
                        "wasi_snapshot_preview1",
                        "path_open",
                        (5, 0, 1024, path.len() as i32, 0, rights, 0i64, 0, 1080)
                    ),
                    0
                );
                let fd = f.word(1080);
                assert_eq!(
                    f.call("wasi_snapshot_preview1", "fd_filestat_get", (fd, 2048)),
                    0
                );
                assert_eq!(f.bytes(2064, 1), &[4]);
                assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", fd), 0);
            }
        }
    }
}

#[test]
fn spawn_error_validates_the_entire_span_and_preserves_short_buffers() {
    for mut f in Fixture::both() {
        f.write(1024, b"sentinel");
        assert_eq!(
            f.call("runtime_proc", "spawn_error", (0, 65536, 1)),
            process::FAULT
        );
        assert_eq!(
            f.call("runtime_proc", "spawn_error", (-1, 1024, 0)),
            process::INVAL
        );
        assert_eq!(
            f.call("runtime_proc", "spawn_error", (123, 1024, 0)),
            process::CHILD
        );
        assert_eq!(f.call("runtime_proc", "spawn_error", (0, 1024, 8)), 0);
        assert_eq!(f.bytes(1024, 8), b"sentinel");
        f.write(512, b"{");
        assert_eq!(f.call("runtime_proc", "spawn", (512, 1)), process::INVAL);
        let length = f.call("runtime_proc", "spawn_error", (0, 1024, 0));
        assert!(length > 8);
        assert_eq!(f.call("runtime_proc", "spawn_error", (0, 1024, 8)), length);
        assert_eq!(f.bytes(1024, 8), b"sentinel");
        assert_eq!(
            f.call("runtime_proc", "spawn_error", (0, 1024, 4096)),
            length
        );
        assert!(
            std::str::from_utf8(&f.bytes(1024, length as usize))
                .unwrap()
                .contains("28")
        );
        assert_eq!(f.call("runtime_proc", "spawn", (65536, 1)), process::FAULT);
        let length = f.call("runtime_proc", "spawn_error", (0, 1024, 4096));
        assert_eq!(
            f.bytes(1024, length as usize),
            b"Invalid spawn descriptor memory"
        );
    }
}

#[test]
fn both_wait_imports_encode_startup_failure_as_eight_bytes_without_consuming_on_fault() {
    for by_job in [false, true] {
        for mut f in Fixture::both() {
            let request=serde_json::to_vec(&serde_json::json!({"executable":"/missing","argv":[],"env":{},"cwd":"/","job":0,"fds":[]})).unwrap();
            f.write(512, &request);
            let pid = f.call("runtime_proc", "spawn", (512, request.len() as i32));
            assert!(pid > 0);
            let job = f.call("runtime_proc", "job_of", pid);
            let subscription: Vec<u8> = [6u32, pid as u32, 123, 0]
                .into_iter()
                .flat_map(u32::to_le_bytes)
                .collect();
            f.write(256, &subscription);
            assert_eq!(f.call("runtime_proc", "poll", (256, 1, 5000, 80)), 1);
            assert_eq!(f.word(80), 123);
            assert_eq!(f.word(88), 6);
            assert_eq!(f.call("runtime_proc", "start_status", pid), 44);
            assert_eq!(f.call("runtime_proc", "start_status", pid), 44);
            let length = f.call("runtime_proc", "spawn_error", (pid, 2048, 4096));
            assert!(length > 0);
            assert!(
                std::str::from_utf8(&f.bytes(2048, length as usize))
                    .unwrap()
                    .contains("/missing")
            );
            if by_job {
                assert_eq!(
                    f.call("runtime_proc", "wait_job", (job, 1, 65532)),
                    process::FAULT
                );
                assert_eq!(f.call("runtime_proc", "wait_job", (job, 0, 80)), 0);
            } else {
                assert_eq!(f.call("runtime_proc", "wait", (pid, 65532)), process::FAULT);
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
                loop {
                    let result = f.call("runtime_proc", "wait", (pid, 80));
                    if result == 0 {
                        break;
                    }
                    assert_eq!(result, process::AGAIN);
                    assert!(std::time::Instant::now() < deadline);
                    std::thread::yield_now();
                }
            }
            assert_eq!(f.word(80), 2);
            assert_eq!(f.word(84), 44);
            assert_eq!(f.call("runtime_proc", "start_status", pid), process::CHILD);
            assert_eq!(
                f.call("runtime_proc", "spawn_error", (pid, 2048, 4096)),
                process::CHILD
            );
            assert_eq!(
                f.call("runtime_proc", "poll", (256, 1, 0, 80)),
                process::CHILD
            );
            assert_eq!(f.call("runtime_proc", "wait", (pid, 80)), process::CHILD);
            if by_job {
                assert_eq!(
                    f.call("runtime_proc", "wait_job", (job, 1, 80)),
                    process::CHILD
                );
            }
        }
    }
}

#[test]
fn fd_kind_tracks_pipes_files_remaps_and_closed_descriptors_without_consuming() {
    for mut f in Fixture::both() {
        assert_eq!(f.call("runtime_proc", "fd_kind", 3), 4);
        for fd in [-1, 400000, i32::MAX] {
            assert_eq!(f.call("runtime_proc", "fd_kind", fd), process::BADF);
        }
        let [read, write] = f.pipe();
        for fd in [read, write] {
            assert_eq!(f.call("runtime_proc", "fd_kind", fd), 1);
        }
        let duplicate = f.call("runtime_proc", "dup", read);
        assert_eq!(f.call("runtime_proc", "fd_kind", duplicate), 1);
        assert_eq!(f.call("runtime_proc", "write", (write, 256, 1)), 1);
        assert_eq!(f.call("runtime_proc", "fd_kind", read), 1);
        assert_eq!(f.call("runtime_proc", "read", (read, 512, 1)), 1);
        let file = f.open_manifest(3);
        assert_eq!(f.call("runtime_proc", "fd_kind", file), 3);
        f.iovec(2048, 8);
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_read", (file, 32, 1, 48)),
            0
        );
        assert_eq!(f.bytes(2048, 8), b"[package");
        assert_eq!(
            f.call("wasi_snapshot_preview1", "fd_renumber", (file, 0)),
            0
        );
        assert_eq!(f.call("runtime_proc", "fd_kind", 0), 3);
        assert_eq!(f.call("runtime_proc", "fd_kind", file), process::BADF);
        assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", read), 0);
        assert_eq!(f.call("runtime_proc", "fd_kind", read), process::BADF);
        assert_eq!(f.call("runtime_proc", "fd_kind", duplicate), 1);
    }
}

#[test]
fn cwd_reports_the_full_length_and_writes_only_when_it_fits() {
    for mut f in Fixture::both() {
        assert_eq!(f.call("runtime_proc", "cwd", (1024, 0)), 9);
        assert_eq!(f.call("runtime_proc", "cwd", (1024, 4)), 9);
        assert_eq!(f.bytes(1024, 4), &[0; 4]);
        assert_eq!(f.call("runtime_proc", "cwd", (1024, 64)), 9);
        assert_eq!(f.bytes(1024, 9), b"/work/app");
        assert_eq!(f.call("runtime_proc", "cwd", (65536, 0)), 9);
        assert_eq!(f.call("runtime_proc", "cwd", (65530, 9)), process::FAULT);
    }
}

/// Removes its scratch directory however the test ends.
struct Scratch(std::path::PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

type WatchRecord = (u8, Option<String>);

/// Reads one `runtime_fs.watch_read` result into (type, name) pairs.
fn watch_records(f: &mut Fixture, id: i32) -> Result<Vec<WatchRecord>, i32> {
    let errno = f.call("runtime_fs", "watch_read", (id, 4096, 2048, 64));
    if errno != 0 {
        return Err(errno);
    }
    Ok(decode_records(f.bytes(4096, f.word(64) as usize).to_vec()))
}

/// Reads one `runtime_fs.watch_next` result: the ready id and its records, or (errno, id).
fn next_records(f: &mut Fixture) -> Result<(i32, Vec<WatchRecord>), (i32, i32)> {
    let errno = f.call("runtime_fs", "watch_next", (60, 4096, 2048, 64));
    let id = f.word(60);
    if errno != 0 {
        return Err((errno, id));
    }
    Ok((
        id,
        decode_records(f.bytes(4096, f.word(64) as usize).to_vec()),
    ))
}

fn decode_records(mut bytes: Vec<u8>) -> Vec<WatchRecord> {
    let mut records = Vec::new();
    while !bytes.is_empty() {
        let length = u32::from_le_bytes(bytes[4..8].try_into().unwrap());
        let (name, stride) = if length == u32::MAX {
            (None, 8)
        } else {
            let length = length as usize;
            (
                Some(String::from_utf8(bytes[8..8 + length].to_vec()).unwrap()),
                8 + length.next_multiple_of(4),
            )
        };
        records.push((bytes[0], name));
        bytes.drain(..stride);
    }
    records
}

/// Sleep in the network poll until a drain of the watch reports `name` as a rename.
fn wait_for_rename(f: &mut Fixture, id: i32, name: &str) {
    wait_for(f, id, (2, Some(name.to_string())));
}

/// Sleep in the network poll until a drain of the watch reports `wanted`.
fn wait_for(f: &mut Fixture, id: i32, wanted: (u8, Option<String>)) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        assert!(std::time::Instant::now() < deadline, "no record {wanted:?}");
        f.store.data_mut().net.poll(1000);
        if f.call("runtime_fs", "watch_ready", ()) == 0 {
            continue;
        }
        assert_eq!(f.call("runtime_fs", "watch_ready", ()), 1);
        if watch_contains(f, id, &wanted) {
            return;
        }
    }
}

fn watch_contains(f: &mut Fixture, id: i32, wanted: &(u8, Option<String>)) -> bool {
    while let Ok(records) = watch_records(f, id) {
        if records.contains(wanted) {
            return true;
        }
    }
    false
}

/// `path_open` of `path` under preopen 3 with the rights Rust's `File::open` uses (wasi-libc
/// `open(O_RDONLY)`): every right except FD_DATASYNC, FD_WRITE, FD_ALLOCATE and
/// FD_FILESTAT_SET_SIZE.
fn open_read_only(f: &mut Fixture, path: &[u8]) -> i32 {
    f.write(1024, path);
    let rights = 0x1fff_ffffi64 & !(1 | 1 << 6 | 1 << 8 | 1 << 22);
    let length = path.len() as i32;
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "path_open",
            (3, 1, 1024, length, 0, rights, rights, 0, 128)
        ),
        0
    );
    f.word(128)
}

/// The names of the complete entries in one `fd_readdir` page of the root preopen, the cookie
/// that continues after them, and whether the page ended the listing.
fn readdir_page(f: &mut Fixture, cookie: u64, len: i32) -> (Vec<String>, u64, bool) {
    let bytes = readdir_bytes(f, cookie, len);
    let (names, next) = whole_dirents(&bytes, cookie);
    (names, next, bytes.len() < len as usize)
}

/// The names of the whole dirents in `bytes`, and the cookie after the last of them.
fn whole_dirents(bytes: &[u8], cookie: u64) -> (Vec<String>, u64) {
    let (mut names, mut next, mut at) = (Vec::new(), cookie, 0);
    // A dirent is d_next (u64), d_ino (u64), d_namlen (u32), d_type (u8) and padding: 24 bytes.
    while at + 24 <= bytes.len() {
        let d_next = u64::from_le_bytes(bytes[at..at + 8].try_into().unwrap());
        let end =
            at + 24 + u32::from_le_bytes(bytes[at + 16..at + 20].try_into().unwrap()) as usize;
        if end > bytes.len() {
            break;
        }
        names.push(String::from_utf8(bytes[at + 24..end].to_vec()).unwrap());
        (next, at) = (d_next, end);
    }
    (names, next)
}

/// The bytes one `fd_readdir` call writes for the root preopen.
fn readdir_bytes(f: &mut Fixture, cookie: u64, len: i32) -> Vec<u8> {
    let result = f.call(
        "wasi_snapshot_preview1",
        "fd_readdir",
        (3, 8192, len, cookie as i64, 128),
    );
    assert_eq!(result, 0, "fd_readdir at cookie {cookie}");
    let used = f.word(128) as usize;
    f.bytes(8192, used)
}

/// Every name the traversal at `cookie` returns from there on, in 160-byte pages.
fn readdir_rest(f: &mut Fixture, mut cookie: u64) -> Vec<String> {
    let mut seen = Vec::new();
    loop {
        let (page, next, end) = readdir_page(f, cookie, 160);
        seen.extend(page);
        if end {
            return seen;
        }
        assert!(next > cookie, "a full page left the cookie at {cookie}");
        cookie = next;
    }
}

fn readdir_scratch(label: &str, names: &[String]) -> (std::path::PathBuf, Scratch) {
    let root =
        std::env::temp_dir().join(format!("bun-wasm-readdir-{label}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    for name in names {
        std::fs::write(root.join(name), b"").unwrap();
    }
    (root.clone(), Scratch(root))
}

/// A cookie that continues the previous page continues the same host directory stream.
/// Wasmtime 39 listed the directory again for every page, so unlinking an entry already
/// returned shifted the rest and the next page skipped one that was never removed.
#[test]
fn fd_readdir_pages_one_listing_while_entries_are_unlinked() {
    // More than one 64-entry host batch, so pages also come from the open host stream.
    let names: Vec<String> = (0..100).map(|index| format!("entry-{index:03}")).collect();
    let (root, _scratch) = readdir_scratch("pages", &names);
    let mut f = Fixture::at(&root);
    // Room for five 32-byte entries, so the listing takes several pages.
    let (mut seen, cookie, done) = readdir_page(&mut f, 0, 160);
    let returned = names
        .iter()
        .find(|name| seen.contains(name))
        .unwrap()
        .clone();
    let pending = names
        .iter()
        .find(|name| !seen.contains(name))
        .unwrap()
        .clone();
    std::fs::remove_file(root.join(&returned)).unwrap();
    std::fs::remove_file(root.join(&pending)).unwrap();
    assert!(!done);
    seen.extend(readdir_rest(&mut f, cookie));
    for name in names
        .iter()
        .filter(|name| **name != returned && **name != pending)
    {
        let count = seen.iter().filter(|seen| *seen == name).count();
        assert_eq!(
            count, 1,
            "{name} after unlinking {returned} and {pending}: {seen:?}"
        );
    }
}

/// Unlinks `path` when wasmtime-wasi traces the stat of the listed entry named `victim`, which
/// puts the unlink between the listing and the stat every time.
struct UnlinkBeforeStat {
    path: std::path::PathBuf,
    unlinked: Arc<std::sync::atomic::AtomicBool>,
}
struct EntryName(Option<String>);
impl tracing::field::Visit for EntryName {
    fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
        if field.name() == "name" {
            self.0 = Some(value.into());
        }
    }
    fn record_debug(&mut self, _: &tracing::field::Field, _: &dyn std::fmt::Debug) {}
}
impl tracing::Subscriber for UnlinkBeforeStat {
    fn register_callsite(
        &self,
        _: &'static tracing::Metadata<'static>,
    ) -> tracing::subscriber::Interest {
        tracing::subscriber::Interest::sometimes()
    }
    fn max_level_hint(&self) -> Option<tracing::level_filters::LevelFilter> {
        Some(tracing::level_filters::LevelFilter::TRACE)
    }
    fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
        metadata.is_event() && metadata.target() == "wasmtime_wasi::p1"
    }
    fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        tracing::span::Id::from_u64(1)
    }
    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
    fn event(&self, event: &tracing::Event<'_>) {
        let mut name = EntryName(None);
        event.record(&mut name);
        if name.0.as_deref() != Some("victim") {
            return;
        }
        std::fs::remove_file(&self.path).unwrap();
        self.unlinked
            .store(true, std::sync::atomic::Ordering::Relaxed);
    }
    fn enter(&self, _: &tracing::span::Id) {}
    fn exit(&self, _: &tracing::span::Id) {}
}

/// An entry unlinked between the listing and its stat is left out, as POSIX readdir allows.
/// Wasmtime 39 failed the whole call with ENOENT, which `bun install` reported as a bare
/// `error: ENOENT` while its lockfile temp file came and went (CI run 47211922585).
/// Runs the stat test alone in a child test process: tracing-core caches a callsite's
/// interest process-wide, so a test thread running beside it could register the stat's
/// callsite as disabled before the unlinking subscriber sees it.
#[test]
fn fd_readdir_leaves_out_an_entry_unlinked_before_its_stat() {
    let module = module_path!().split_once("::").unwrap().1;
    let test = format!("{module}::fd_readdir_alone_leaves_out_an_entry_unlinked_before_its_stat");
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", &test, "--ignored", "--test-threads=1"])
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{stdout}\n{stderr}");
    assert!(stdout.contains("1 passed"), "{stdout}\n{stderr}");
}

#[test]
#[ignore = "run alone by fd_readdir_leaves_out_an_entry_unlinked_before_its_stat"]
fn fd_readdir_alone_leaves_out_an_entry_unlinked_before_its_stat() {
    let names = ["entry-000", "entry-001", "victim"].map(String::from);
    let (root, _scratch) = readdir_scratch("stat", &names);
    let mut f = Fixture::at(&root);
    let unlinked = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let subscriber = UnlinkBeforeStat {
        path: root.join("victim"),
        unlinked: unlinked.clone(),
    };
    let (mut listed, _, done) =
        tracing::subscriber::with_default(subscriber, || readdir_page(&mut f, 0, 4096));
    let unlinked = unlinked.load(std::sync::atomic::Ordering::Relaxed);
    assert!(unlinked, "the subscriber never saw the stat of victim");
    assert!(done);
    listed.sort();
    assert_eq!(listed, [".", "..", "entry-000", "entry-001"]);
}

#[cfg(target_os = "linux")]
/// A page that cuts an entry short returns its `d_next`, and resuming there skips that entry
/// in the same traversal; resuming at the last whole entry still returns it. Before, any cookie
/// but the last whole entry's listed the directory again, so after an unlink the fresh listing
/// skipped one more entry.
#[test]
fn fd_readdir_resumes_past_an_entry_it_cut_short() {
    let names: Vec<String> = (0..8).map(|index| format!("entry-{index}")).collect();
    let (root, _scratch) = readdir_scratch("cut", &names);
    let mut f = Fixture::at(&root);
    let order = readdir_rest(&mut f, 0).split_off(2);
    // ".", "..", the first entry whole, then the second's header and one byte of its name.
    let len = 25 + 26 + 24 + order[0].len() + 25;
    let whole = [".", "..", order[0].as_str()];

    let bytes = readdir_bytes(&mut f, 0, len as i32);
    assert_eq!(bytes.len(), len);
    assert_eq!(whole_dirents(&bytes, 0).0, whole);
    let skip = u64::from_le_bytes(bytes[len - 25..len - 17].try_into().unwrap());
    std::fs::remove_file(root.join(&order[0])).unwrap();
    assert_eq!(
        readdir_rest(&mut f, skip),
        order[2..],
        "after skipping {}",
        order[1]
    );

    let (listed, cookie, done) = readdir_page(&mut f, 0, len as i32);
    assert!(!done);
    assert_eq!(listed, [".", "..", order[1].as_str()]);
    assert_eq!(
        readdir_rest(&mut f, cookie),
        order[2..],
        "retrying {}",
        order[2]
    );
}

/// Host descriptors open on `root`: the preopen, plus a directory stream while one is held.
fn host_descriptors_on(root: &std::path::Path) -> usize {
    std::fs::read_dir("/proc/self/fd")
        .unwrap()
        .filter_map(|entry| std::fs::read_link(entry.ok()?.path()).ok())
        .filter(|target| target == root)
        .count()
}

/// A traversal holds one host directory stream between pages and lets it go at the end, so
/// a handle keeps no listing once it has been read to the end.
#[test]
#[cfg(target_os = "linux")]
fn fd_readdir_lets_the_host_stream_go_at_the_end() {
    // More than one 64-entry host batch, so pages also come from the open host stream.
    let names: Vec<String> = (0..100).map(|index| format!("entry-{index:03}")).collect();
    let (root, _scratch) = readdir_scratch("eof", &names);
    let root = root.canonicalize().unwrap();
    let mut f = Fixture::at(&root);
    let idle = host_descriptors_on(&root);
    let (_, cookie, done) = readdir_page(&mut f, 0, 160);
    assert!(!done);
    assert!(
        host_descriptors_on(&root) > idle,
        "no host stream held between pages"
    );
    readdir_rest(&mut f, cookie);
    assert_eq!(host_descriptors_on(&root), idle);
}

#[test]
fn runtime_fs_watches_follow_an_opened_directory_and_wake_the_network_poll() {
    let root =
        std::env::temp_dir().join(format!("bun-wasm-runtime-fs-watch-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(root.join("app")).unwrap();
    let _scratch = Scratch(root.clone());
    let mut f = Fixture::at(&root);
    let directory = open_read_only(&mut f, b"app");
    assert_eq!(
        f.call("runtime_fs", "watch_open", (directory, 2, 132)),
        28,
        "unknown flags"
    );
    assert_eq!(
        f.call("runtime_fs", "watch_open", (999, 0, 132)),
        8,
        "unknown descriptor"
    );
    let [reader, _writer] = f.pipe();
    assert_eq!(
        f.call("runtime_fs", "watch_open", (reader, 0, 132)),
        28,
        "a pipe is not a file"
    );
    assert_eq!(
        f.call("runtime_fs", "watch_open", (directory, 0, 65_534)),
        21,
        "output span"
    );
    assert_eq!(f.call("runtime_fs", "watch_open", (directory, 1, 132)), 0);
    let id = f.word(132);
    assert_eq!(f.call("runtime_fs", "watch_ready", ()), 0);
    assert_eq!(watch_records(&mut f, id), Err(6), "nothing pending yet");
    std::fs::write(root.join("app/page.tsx"), "1").unwrap();
    wait_for_rename(&mut f, id, "page.tsx");
    // The watch follows the node, not the descriptor that registered it.
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", directory), 0);
    std::fs::create_dir(root.join("app/routes")).unwrap();
    std::fs::write(root.join("app/routes/index.tsx"), "1").unwrap();
    wait_for_rename(&mut f, id, "routes/index.tsx");
    assert_eq!(f.call("runtime_fs", "watch_close", id), 0);
    assert_eq!(f.call("runtime_fs", "watch_close", id), 8);
    assert_eq!(watch_records(&mut f, id), Err(8));
}

#[test]
fn runtime_fs_watch_next_reports_each_ready_watch_with_its_id() {
    let root =
        std::env::temp_dir().join(format!("bun-wasm-runtime-fs-next-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(root.join("app/a")).unwrap();
    std::fs::create_dir_all(root.join("app/b")).unwrap();
    let _scratch = Scratch(root.clone());
    let mut f = Fixture::at(&root);
    let mut ids = Vec::new();
    for path in [b"app/a", b"app/b"] {
        let directory = open_read_only(&mut f, path);
        assert_eq!(f.call("runtime_fs", "watch_open", (directory, 0, 132)), 0);
        ids.push(f.word(132));
    }
    assert_eq!(next_records(&mut f), Err((6, 0)), "nothing pending yet");
    let next =
        |f: &mut Fixture, args: (i32, i32, i32, i32)| f.call("runtime_fs", "watch_next", args);
    assert_eq!(
        next(&mut f, (64, 4096, 2048, 64)),
        28,
        "id and length overlap"
    );
    assert_eq!(
        next(&mut f, (4100, 4096, 2048, 64)),
        28,
        "id inside the buffer"
    );
    assert_eq!(next(&mut f, (60, 65_530, 2048, 64)), 21, "buffer span");
    assert_eq!(
        f.call("runtime_fs", "watch_read", (ids[0], 4096, 2048, 4100)),
        28,
        "watch_read buffer and length overlap"
    );
    std::fs::write(root.join("app/b/page.tsx"), "1").unwrap();
    std::fs::write(root.join("app/a/page.tsx"), "1").unwrap();
    let wanted = (2, Some("page.tsx".to_string()));
    let mut seen = Vec::new();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while seen.len() < 2 {
        assert!(std::time::Instant::now() < deadline, "saw only {seen:?}");
        f.store.data_mut().net.poll(1000);
        while let Ok((id, records)) = next_records(&mut f) {
            if records.contains(&wanted) && !seen.contains(&id) {
                seen.push(id);
            }
        }
    }
    seen.sort_unstable();
    assert_eq!(seen, ids);
    for id in ids {
        assert_eq!(f.call("runtime_fs", "watch_close", id), 0);
    }
    assert_eq!(
        next_records(&mut f),
        Err((6, 0)),
        "closed watches report nothing"
    );
}

#[test]
fn runtime_fs_watches_the_descriptor_node_through_rename_replacement_and_renumber() {
    let root =
        std::env::temp_dir().join(format!("bun-wasm-runtime-fs-node-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(root.join("app")).unwrap();
    std::fs::write(root.join("app/page.tsx"), "original").unwrap();
    std::fs::write(root.join("app/gone.tsx"), "x").unwrap();
    let _scratch = Scratch(root.clone());
    let mut f = Fixture::at(&root);
    let opened = open_read_only(&mut f, b"app/page.tsx");
    // Another writer moves the node away and puts a different file at the old path.
    std::fs::rename(root.join("app/page.tsx"), root.join("app/moved.tsx")).unwrap();
    std::fs::write(root.join("app/page.tsx"), "replacement").unwrap();
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_renumber", (opened, 30)),
        0
    );
    // The descriptor's preview1 ino is the identity the native watch table looks up.
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_filestat_get", (30, 256)),
        0
    );
    let ino = u64::from_le_bytes(f.bytes(264, 8).try_into().unwrap());
    let moved = std::fs::metadata(root.join("app/moved.tsx")).unwrap();
    assert_eq!(ino, crate::fs_watch::node_identity(&moved));
    assert_eq!(f.call("runtime_fs", "watch_open", (30, 0, 132)), 0);
    let id = f.word(132);
    std::fs::write(root.join("app/page.tsx"), "replacement changed").unwrap();
    f.store.data_mut().net.poll(300);
    assert_eq!(
        watch_records(&mut f, id),
        Err(6),
        "the replacement is a different node"
    );
    std::fs::write(root.join("app/moved.tsx"), "original changed").unwrap();
    wait_for(&mut f, id, (1, None));
    assert_eq!(f.call("runtime_fs", "watch_close", id), 0);
    // A descriptor whose node was unlinked names no path: ENOENT, as for a detached node.
    let unlinked = open_read_only(&mut f, b"app/gone.tsx");
    std::fs::remove_file(root.join("app/gone.tsx")).unwrap();
    assert_eq!(f.call("runtime_fs", "watch_open", (unlinked, 0, 132)), 44);
}

#[test]
fn closing_stdio_descriptor_reuses_it_on_path_open_and_rejects_double_close() {
    let mut f = Fixture::new();
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", 2), 0);
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_close", 2),
        -process::BADF
    );
    let reopened = f.open_manifest(3);
    assert_eq!(reopened, 2);
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", 2), 0);
}

#[test]
fn adopted_regular_file_preserves_requested_rights_and_nonblock_flag() {
    let root = std::env::temp_dir().join(format!("bun-wasm-adopted-rights-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let _scratch = Scratch(root.clone());
    let mut f = Fixture::at(&root);
    f.write(1024, b"probe.txt");
    let rights_base: i64 = (1i64 << 6) | (1i64 << 21); // FD_WRITE | FD_FILESTAT_GET = 0x200040
    let rights_inheriting: i64 = 0;
    let fdflags: i32 = 4; // NONBLOCK
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "path_open",
            (
                3,
                1,
                1024,
                9,
                9, // O_CREAT | O_TRUNC
                rights_base,
                rights_inheriting,
                fdflags,
                128,
            ),
        ),
        0
    );
    let fd = f.word(128) as i32;
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_fdstat_get", (fd, 256)),
        0
    );
    let stat = f.bytes(256, 24);
    assert_eq!(stat[0], 4); // regular file
    assert_eq!(u16::from_le_bytes(stat[2..4].try_into().unwrap()), 4);
    assert_eq!(
        u64::from_le_bytes(stat[8..16].try_into().unwrap()),
        rights_base as u64
    );
    assert_eq!(u64::from_le_bytes(stat[16..24].try_into().unwrap()), 0);
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_filestat_get", (fd, 512)),
        0
    );
    f.iovec(2048, 4);
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_read", (fd, 32, 1, 48)),
        76 // ENOTCAPABLE
    );
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", fd), 0);

    // Subdirectory opened O_RDONLY|O_DIRECTORY preserves fs_rights_inheriting (including FD_WRITE)
    // so openat(subdir, ..., O_WRONLY|O_CREAT|O_TRUNC) retains write rights on adopted files.
    std::fs::create_dir_all(root.join("sub")).unwrap();
    f.write(1024, b"sub");
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_fdstat_get", (3, 256)),
        0
    );
    let root_inheriting = u64::from_le_bytes(f.bytes(272, 8).try_into().unwrap());
    let dir_base = root_inheriting & !(1u64 << 6); // O_RDONLY directory open (no FD_WRITE)
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "path_open",
            (
                3,
                1,
                1024,
                3,
                2, // O_DIRECTORY
                dir_base as i64,
                root_inheriting as i64,
                0,
                128,
            ),
        ),
        0
    );
    let sub_fd = f.word(128) as i32;
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_fdstat_get", (sub_fd, 256)),
        0
    );
    let sub_inheriting = u64::from_le_bytes(f.bytes(272, 8).try_into().unwrap());
    assert_ne!(sub_inheriting & (1u64 << 6), 0); // FD_WRITE preserved

    // A rejected fd_fdstat_set_rights call (escalation) on a directory must not mutate rights.
    let set_rights_rc = f.call(
        "wasi_snapshot_preview1",
        "fd_fdstat_set_rights",
        (
            sub_fd,
            dir_base as i64,
            (sub_inheriting | (1u64 << 63)) as i64,
        ),
    );
    assert_eq!(set_rights_rc, 76);
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_fdstat_get", (sub_fd, 256)),
        0
    );
    assert_eq!(
        u64::from_le_bytes(f.bytes(272, 8).try_into().unwrap()),
        sub_inheriting
    );
    f.write(1024, b"child.txt");
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "path_open",
            (
                sub_fd,
                1,
                1024,
                9,
                9, // O_CREAT | O_TRUNC
                sub_inheriting as i64,
                sub_inheriting as i64,
                0,
                128,
            ),
        ),
        0
    );
    let child_fd = f.word(128) as i32;
    f.write(2048, b"ok");
    f.iovec(2048, 2);
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_write", (child_fd, 32, 1, 48)),
        0
    );
    assert_eq!(f.word(48), 2);
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", child_fd), 0);
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", sub_fd), 0);
    assert_eq!(
        std::fs::read_to_string(root.join("sub/child.txt")).unwrap(),
        "ok"
    );
}

#[test]
fn runtime_fs_path_open_cooperative_handles_ordinary_opens_null_and_direct_aliases() {
    let root = std::env::temp_dir().join(format!("bun-wasm-coop-open-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(root.join("sub")).unwrap();
    std::fs::write(root.join("hello.txt"), "world").unwrap();
    std::os::unix::fs::symlink("/dev/stdin", root.join("link-stdin")).unwrap();
    let _scratch = Scratch(root.clone());
    let mut f = Fixture::at(&root);
    let rights = 0x1fff_ffffi64;
    let call_coop =
        |f: &mut Fixture, fd: i32, path: &[u8], oflags: i32, expected: i64, out: i32| {
            f.write(1024, path);
            f.call(
                "runtime_fs",
                "path_open_cooperative",
                (
                    fd,
                    1,
                    1024,
                    path.len() as i32,
                    oflags,
                    rights,
                    rights,
                    0,
                    expected,
                    out,
                ),
            )
        };

    // Ordinary file open writes [0, fd].
    assert_eq!(call_coop(&mut f, 3, b"hello.txt", 0, -1, 128), 0);
    assert_eq!(f.word(128), 0);
    let opened = f.word(132) as i32;
    f.iovec(2048, 16);
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_read", (opened, 32, 1, 48)),
        0
    );
    assert_eq!(f.bytes(2048, f.word(48) as usize), b"world");
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", opened), 0);

    // Direct logical aliases confirm [1, logical] without opening.
    for (path, expected) in [
        (&b"dev/stdin"[..], 0i64),
        (b"dev/stdout", 1),
        (b"dev/stderr", 2),
        (b"dev/fd/0", 0),
        (b"proc/self/fd/2", 2),
        (b"dev//./fd/./1", 1),
    ] {
        assert_eq!(call_coop(&mut f, 3, path, 0, expected, 128), 0);
        assert_eq!(f.word(128), 1);
        assert_eq!(f.word(132), expected as i32);
    }

    // Trailing slash or continuation past an alias fails ENOTDIR (54).
    assert_eq!(call_coop(&mut f, 3, b"dev/stdin/", 0, 0, 128), 54);
    assert_eq!(call_coop(&mut f, 3, b"dev/fd/0/child", 0, 0, 128), 54);
    assert_eq!(call_coop(&mut f, 3, b"dev/fd/0/../1", 0, 1, 128), 54);

    // Mismatched expected alias, direct alias under expected=-1, or indirect symlink -> ENOTCAPABLE (76).
    assert_eq!(call_coop(&mut f, 3, b"dev/stdin", 0, 1, 128), 76);
    assert_eq!(call_coop(&mut f, 3, b"dev/stdin", 0, -1, 128), 76);
    assert_eq!(call_coop(&mut f, 3, b"hello.txt", 0, 0, 128), 76);
    assert_eq!(call_coop(&mut f, 3, b"link-stdin", 0, 0, 128), 76);
    assert_eq!(call_coop(&mut f, 3, b"link-stdin", 0, -1, 128), 76);

    // Virtual dev/null opens with [0, fd], rejects trailing slash and O_DIRECTORY.
    assert_eq!(call_coop(&mut f, 3, b"dev/null", 0, -1, 128), 0);
    assert_eq!(f.word(128), 0);
    let null_fd = f.word(132) as i32;
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", null_fd), 0);
    assert_eq!(call_coop(&mut f, 3, b"dev/null/", 0, -1, 128), 54);
    assert_eq!(call_coop(&mut f, 3, b"dev/null", 2, -1, 128), 54);

    // Validation & non-root preopen errors.
    assert_eq!(call_coop(&mut f, 3, b"hello.txt", 0, -2, 128), 28);
    assert_eq!(call_coop(&mut f, 3, b"dev/stdin", 1, 0, 128), 28);
    assert_eq!(call_coop(&mut f, 3, b"dev/stdin", 4, 0, 128), 28);
    assert_eq!(call_coop(&mut f, 3, b"hello.txt", 0, -1, 65_532), 21);
    let sub_fd = open_read_only(&mut f, b"sub");
    assert_eq!(call_coop(&mut f, sub_fd, b"hello.txt", 0, -1, 128), 76);
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", sub_fd), 0);
}

#[test]
fn runtime_fs_fd_reopen_alias_reopens_files_pipes_and_directories() {
    let root = std::env::temp_dir().join(format!("bun-wasm-reopen-alias-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(root.join("dir")).unwrap();
    std::fs::write(root.join("data.txt"), "abcdef").unwrap();
    let _scratch = Scratch(root.clone());
    let mut f = Fixture::at(&root);
    let rw_rights = 0x1fff_ffffi64;
    let read_right = 1i64 << 1;
    let write_right = 1i64 << 6;

    // Regular file: advance offset on original, reopen gets independent offset 0.
    let orig = open_read_only(&mut f, b"data.txt");
    f.iovec(2048, 2);
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_read", (orig, 32, 1, 48)),
        0
    );
    assert_eq!(f.bytes(2048, 2), b"ab");

    assert_eq!(
        f.call(
            "runtime_fs",
            "fd_reopen_alias",
            (orig, 0, 0, rw_rights, 128)
        ),
        0
    );
    let reopened = f.word(128) as i32;
    f.iovec(2048, 6);
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_read", (reopened, 32, 1, 48)),
        0
    );
    assert_eq!(f.bytes(2048, f.word(48) as usize), b"abcdef");

    // Reopen regular file with O_DIRECTORY -> ENOTDIR (54); O_CREAT/O_EXCL -> EINVAL (28).
    assert_eq!(
        f.call(
            "runtime_fs",
            "fd_reopen_alias",
            (orig, 2, 0, read_right, 128)
        ),
        54
    );
    assert_eq!(
        f.call(
            "runtime_fs",
            "fd_reopen_alias",
            (orig, 1, 0, read_right, 128)
        ),
        28
    );
    assert_eq!(
        f.call(
            "runtime_fs",
            "fd_reopen_alias",
            (orig, 4, 0, read_right, 128)
        ),
        28
    );
    assert_eq!(
        f.call(
            "runtime_fs",
            "fd_reopen_alias",
            (999, 0, 0, read_right, 128)
        ),
        8
    );

    // Reopen regular file with O_TRUNC truncates inode to 0.
    assert_eq!(
        f.call(
            "runtime_fs",
            "fd_reopen_alias",
            (orig, 8, 0, rw_rights, 128)
        ),
        0
    );
    let truncated = f.word(128) as i32;
    assert_eq!(std::fs::read_to_string(root.join("data.txt")).unwrap(), "");
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", truncated), 0);
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", reopened), 0);
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", orig), 0);

    // Pipe endpoints: compatible rights succeed and share the pipe; incompatible rights fail EACCES (2).
    let [reader, writer] = f.pipe();
    assert_eq!(
        f.call(
            "runtime_fs",
            "fd_reopen_alias",
            (reader, 0, 0, read_right, 128)
        ),
        0
    );
    let reader_alias = f.word(128) as i32;
    assert_eq!(
        f.call(
            "runtime_fs",
            "fd_reopen_alias",
            (reader, 0, 0, write_right, 128)
        ),
        2
    );
    assert_eq!(
        f.call(
            "runtime_fs",
            "fd_reopen_alias",
            (reader, 2, 0, read_right, 128)
        ),
        54
    );
    f.write(2048, b"ping");
    f.iovec(2048, 4);
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_write", (writer, 32, 1, 48)),
        0
    );
    f.iovec(2100, 4);
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "fd_read",
            (reader_alias, 32, 1, 48)
        ),
        0
    );
    assert_eq!(f.bytes(2100, f.word(48) as usize), b"ping");
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_close", reader_alias),
        0
    );
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", reader), 0);
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", writer), 0);

    // Directory fd: reopen succeeds, O_TRUNC -> EISDIR (31), WRITE -> EACCES (2).
    let dir_fd = open_read_only(&mut f, b"dir");
    assert_eq!(
        f.call(
            "runtime_fs",
            "fd_reopen_alias",
            (dir_fd, 2, 0, 1i64 << 14, 128)
        ),
        0
    );
    let dir_alias = f.word(128) as i32;
    assert_eq!(
        f.call(
            "runtime_fs",
            "fd_reopen_alias",
            (dir_fd, 8, 0, 1i64 << 14, 128)
        ),
        31
    );
    assert_eq!(
        f.call(
            "runtime_fs",
            "fd_reopen_alias",
            (dir_fd, 0, 0, write_right, 128)
        ),
        2
    );
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", dir_alias), 0);
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", dir_fd), 0);
}

#[test]
fn runtime_fs_path_permissions_get_respects_symlink_follow_flag() {
    use std::os::unix::fs::PermissionsExt;

    let root = std::env::temp_dir().join(format!("bun-wasm-perms-follow-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let target = root.join("target.txt");
    std::fs::write(&target, "hi").unwrap();
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o640)).unwrap();
    std::os::unix::fs::symlink("target.txt", root.join("link")).unwrap();
    let _scratch = Scratch(root.clone());
    let mut f = Fixture::at(&root);
    f.write(1024, b"link");

    // flags = 1 follows the symlink and reads target.txt's mode (0o640).
    assert_eq!(
        f.call("runtime_fs", "path_permissions_get", (3, 1024, 4, 1, 128)),
        0
    );
    assert_eq!(f.word(128), 0o640);

    // flags = 0 does not follow the symlink and reads the symlink's own mode (0o777).
    assert_eq!(
        f.call("runtime_fs", "path_permissions_get", (3, 1024, 4, 0, 128)),
        0
    );
    assert_eq!(f.word(128), 0o777);

    // Unknown flags fail ENOTSUP (58).
    assert_eq!(
        f.call("runtime_fs", "path_permissions_get", (3, 1024, 4, 2, 128)),
        58
    );

    // Process-owned regular file or pipe returns ENOTDIR (54), not EBADF.
    let file_fd = open_read_only(&mut f, b"target.txt");
    assert_eq!(
        f.call(
            "runtime_fs",
            "path_permissions_get",
            (file_fd, 1024, 4, 1, 128)
        ),
        54
    );
    let [reader, writer] = f.pipe();
    assert_eq!(
        f.call(
            "runtime_fs",
            "path_permissions_get",
            (reader, 1024, 4, 1, 128)
        ),
        54
    );
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", file_fd), 0);
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", reader), 0);
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", writer), 0);
}

#[test]
fn runtime_fs_cooperative_walk_rights_flags_and_raw_bytes_match_waffle_v4() {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::PermissionsExt;

    let root = std::env::temp_dir().join(format!("bun-wasm-coop-strict-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(root.join("sub")).unwrap();
    std::fs::write(root.join("keep.txt"), "intact").unwrap();
    let raw_name = b"raw\xfffile";
    std::fs::write(root.join(OsStr::from_bytes(raw_name)), "bytes").unwrap();
    // Regular file named `dev` blocks `dev/stdin` with ENOTDIR (54).
    std::fs::write(root.join("dev"), "not-a-dir").unwrap();
    let _scratch = Scratch(root.clone());
    let mut f = Fixture::at(&root);
    let rw_rights = 0x1fff_ffffi64;
    let read_right = 1i64 << 1;
    let write_right = 1i64 << 6;
    let readdir_right = 1i64 << 14;
    let stat_right = 1i64 << 18;

    let call_coop = |f: &mut Fixture,
                     path: &[u8],
                     oflags: i32,
                     rights: i64,
                     fdflags: i32,
                     expected: i64,
                     out: i32| {
        f.write(1024, path);
        f.call(
            "runtime_fs",
            "path_open_cooperative",
            (
                3,
                1,
                1024,
                path.len() as i32,
                oflags,
                rights,
                0i64,
                fdflags,
                expected,
                out,
            ),
        )
    };

    // File named `dev` rejects `dev/stdin` with ENOTDIR (54).
    assert_eq!(
        call_coop(&mut f, b"dev/stdin", 0, read_right, 0, 0, 128),
        54
    );

    // Replace `dev` with a non-searchable directory (mode 0o000) -> EACCES (2).
    std::fs::remove_file(root.join("dev")).unwrap();
    std::fs::create_dir(root.join("dev")).unwrap();
    std::fs::set_permissions(root.join("dev"), std::fs::Permissions::from_mode(0o000)).unwrap();
    assert_eq!(call_coop(&mut f, b"dev/stdin", 0, read_right, 0, 0, 128), 2);
    std::fs::set_permissions(root.join("dev"), std::fs::Permissions::from_mode(0o755)).unwrap();

    // Symlink to reserved parent `dev` rejects `alias-dev/stdin` with ENOTCAPABLE (76).
    std::os::unix::fs::symlink("dev", root.join("alias-dev")).unwrap();
    assert_eq!(
        call_coop(&mut f, b"alias-dev/stdin", 0, read_right, 0, 0, 128),
        76
    );
    assert_eq!(
        call_coop(&mut f, b"alias-dev/stdin", 0, read_right, 0, -1, 128),
        76
    );

    // Unaligned guest output pointer & non-UTF-8 POSIX filename succeed via scratch.
    assert_eq!(call_coop(&mut f, raw_name, 0, read_right, 0, -1, 129), 0);
    let raw_kind = u32::from_le_bytes(f.bytes(129, 4).try_into().unwrap());
    let raw_fd = i32::from_le_bytes(f.bytes(133, 4).try_into().unwrap());
    assert_eq!(raw_kind, 0);
    f.iovec(2048, 8);
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_read", (raw_fd, 32, 1, 48)),
        0
    );
    assert_eq!(f.bytes(2048, f.word(48) as usize), b"bytes");
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", raw_fd), 0);

    f.write(1024, raw_name);
    assert_eq!(
        f.call(
            "runtime_fs",
            "path_permissions_get",
            (3, 1024, raw_name.len() as i32, 1, 128)
        ),
        0
    );

    // Synchronous fdflags (DSYNC=2, RSYNC=8, SYNC=16) fail ENOTSUP (58) before any O_TRUNC side effect.
    for sync_flag in [2, 8, 16] {
        assert_eq!(
            call_coop(&mut f, b"keep.txt", 8, rw_rights, sync_flag, -1, 128),
            58
        );
    }
    let keep_fd = open_read_only(&mut f, b"keep.txt");
    for sync_flag in [2, 8, 16] {
        assert_eq!(
            f.call(
                "runtime_fs",
                "fd_reopen_alias",
                (keep_fd, 8, sync_flag, rw_rights, 128)
            ),
            58
        );
    }
    assert_eq!(
        std::fs::read_to_string(root.join("keep.txt")).unwrap(),
        "intact"
    );
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", keep_fd), 0);

    // Virtual /dev/null is a character device whose reopen intersects source rights.
    assert_eq!(
        call_coop(
            &mut f,
            b"dev/null",
            0,
            read_right | write_right | (1 << 21),
            0,
            -1,
            128
        ),
        0
    );
    let null_fd = f.word(132) as i32;
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_fdstat_get", (null_fd, 256)),
        0
    );
    assert_eq!(f.bytes(256, 1)[0], 2);
    assert_eq!(
        f.call(
            "runtime_fs",
            "fd_reopen_alias",
            (null_fd, 0, 0, read_right, 128)
        ),
        0
    );
    let null_ro = f.word(128) as i32;
    f.write(2048, b"x");
    f.iovec(2048, 1);
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_write", (null_ro, 32, 1, 48)),
        76
    );
    assert_eq!(
        f.call(
            "runtime_fs",
            "fd_reopen_alias",
            (null_ro, 0, 0, write_right, 128)
        ),
        2
    );
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", null_ro), 0);
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", null_fd), 0);

    // Reopened pipe with 0 rights rejects fd_read with ENOTCAPABLE (76).
    let [reader, writer] = f.pipe();
    assert_eq!(
        f.call("runtime_fs", "fd_reopen_alias", (reader, 0, 0, 0i64, 128)),
        0
    );
    let narrowed_pipe = f.word(128) as i32;
    f.iovec(2048, 4);
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "fd_read",
            (narrowed_pipe, 32, 1, 48)
        ),
        76
    );
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_close", narrowed_pipe),
        0
    );
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", reader), 0);
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", writer), 0);

    // Reopened directory enforces narrowed base rights across fd_readdir, path_open, path_permissions_get.
    let sub_fd = open_read_only(&mut f, b"sub");
    assert_eq!(
        f.call(
            "runtime_fs",
            "fd_reopen_alias",
            (sub_fd, 2, 0, readdir_right, 128)
        ),
        0
    );
    let narrowed_dir = f.word(128) as i32;
    f.write(1024, b".");
    assert_eq!(
        f.call(
            "runtime_fs",
            "path_permissions_get",
            (narrowed_dir, 1024, 1, 1, 128)
        ),
        76
    );
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "path_open",
            (narrowed_dir, 0, 1024, 1, 2, stat_right, 0i64, 0, 128)
        ),
        76
    );
    assert_eq!(
        f.call(
            "runtime_fs",
            "fd_reopen_alias",
            (sub_fd, 2, 0, stat_right, 128)
        ),
        0
    );
    let stat_only_dir = f.word(128) as i32;
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "fd_readdir",
            (stat_only_dir, 2048, 64, 0i64, 128)
        ),
        76
    );
    // Direct fd_fdstat_set_rights narrows a directory descriptor across fd_filestat_get,
    // path_unlink_file, fd_readdir, and child regular-file inheriting masks.
    std::fs::write(root.join("sub/child.txt"), "data").unwrap();
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "fd_fdstat_set_rights",
            (sub_fd, (1i64 << 13) | stat_right, read_right)
        ),
        0
    );
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_filestat_get", (sub_fd, 256)),
        76
    );
    f.iovec(2048, 4);
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "fd_pread",
            (sub_fd, 32, 1, 0i64, 48)
        ),
        76
    );
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_seek", (sub_fd, 0i64, 0, 48)),
        76
    );
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_tell", (sub_fd, 48)),
        76
    );
    f.write(1024, b"child.txt");
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "path_unlink_file",
            (sub_fd, 1024, 9)
        ),
        76
    );
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "path_open",
            (
                sub_fd,
                1,
                1024,
                9,
                0,
                read_right | write_right,
                0i64,
                0,
                128
            )
        ),
        0
    );
    let clamped_child = f.word(128) as i32;
    f.write(2048, b"z");
    f.iovec(2048, 1);
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "fd_write",
            (clamped_child, 32, 1, 48)
        ),
        76
    );
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_close", clamped_child),
        0
    );
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "fd_fdstat_set_rights",
            (sub_fd, stat_right, 0i64)
        ),
        0
    );
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "fd_readdir",
            (sub_fd, 2048, 64, 0i64, 128)
        ),
        76
    );
    assert_eq!(
        f.call(
            "runtime_fs",
            "fd_reopen_alias",
            (sub_fd, 2, 0, readdir_right, 128)
        ),
        0
    );
    let reopened_sub = f.word(128) as i32;
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "fd_readdir",
            (reopened_sub, 2048, 64, 0i64, 128)
        ),
        76
    );
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_close", reopened_sub),
        0
    );
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_close", stat_only_dir),
        0
    );
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_close", narrowed_dir),
        0
    );
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", sub_fd), 0);

    // Non-UTF-8 directory open (O_DIRECTORY) + readdir, capability clamping, and O_CREAT|O_EXCL -> EEXIST.
    let raw_dir_name = b"raw-\xff-dir";
    let raw_dir_path = root.join(OsStr::from_bytes(raw_dir_name));
    std::fs::create_dir(&raw_dir_path).unwrap();
    std::fs::write(raw_dir_path.join("entry.txt"), "hi").unwrap();
    assert_eq!(
        call_coop(&mut f, raw_dir_name, 1 | 4 | 2, readdir_right, 0, -1, 128),
        20
    );
    assert_eq!(
        call_coop(
            &mut f,
            raw_dir_name,
            2,
            readdir_right | (1i64 << 13),
            0,
            -1,
            128
        ),
        0
    );
    let raw_dir_fd = f.word(132) as i32;
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_fdstat_get", (raw_dir_fd, 256)),
        0
    );
    let raw_dir_rights = u64::from_le_bytes(f.bytes(264, 8).try_into().unwrap());
    assert_eq!(raw_dir_rights & (1u64 << 13), 0);
    f.write(1024, b"entry.txt");
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "path_open",
            (raw_dir_fd, 1, 1024, 9, 0, read_right, 0i64, 0, 128)
        ),
        76
    );
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "fd_readdir",
            (raw_dir_fd, 2048, 256, 0i64, 128)
        ),
        0
    );
    assert!(f.word(128) > 0);
    assert_eq!(
        f.call(
            "wasi_snapshot_preview1",
            "fd_advise",
            (raw_dir_fd, 0i64, 0i64, 0)
        ),
        76
    );
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", raw_dir_fd), 0);

    let xonly_dir = root.join("xonly");
    std::fs::create_dir(&xonly_dir).unwrap();
    let xonly_raw_file = xonly_dir.join(OsStr::from_bytes(b"child-\xff.txt"));
    std::fs::write(&xonly_raw_file, "xonly-ok").unwrap();
    std::fs::set_permissions(&xonly_dir, std::fs::Permissions::from_mode(0o111)).unwrap();
    let open_xonly_rc = call_coop(&mut f, b"xonly/child-\xff.txt", 0, read_right, 0, -1, 128);
    std::fs::set_permissions(&xonly_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(open_xonly_rc, 0);
    let xonly_fd = f.word(132) as i32;
    f.iovec(2048, 16);
    assert_eq!(
        f.call("wasi_snapshot_preview1", "fd_read", (xonly_fd, 32, 1, 48)),
        0
    );
    assert_eq!(f.bytes(2048, f.word(48) as usize), b"xonly-ok");
    assert_eq!(f.call("wasi_snapshot_preview1", "fd_close", xonly_fd), 0);

    // Shadowed physical entry under dev (`dev/null` directory) must not be classified as reserved `dev/fd`.
    std::fs::create_dir(root.join("dev/null")).unwrap();
    std::fs::write(root.join("dev/null/0"), "shadowed").unwrap();
    std::os::unix::fs::symlink("/dev/null", root.join("dev/fd")).unwrap();
    // `dev/fd/0` traverses through `/dev/null` which is shadowed as the virtual null device -> ENOTDIR (54).
    assert_eq!(call_coop(&mut f, b"dev/fd/0", 0, read_right, 0, 0, 128), 54);
    // Overflowing decimal alias (> u32::MAX) is recognized as a shadowed endpoint (ENOENT / ENOTDIR).
    std::fs::remove_file(root.join("dev/fd")).unwrap();
    std::fs::create_dir(root.join("dev/fd")).unwrap();
    std::fs::create_dir(root.join("dev/fd/99999999999")).unwrap();
    std::fs::write(root.join("dev/fd/99999999999/child"), "x").unwrap();
    assert_eq!(
        call_coop(&mut f, b"dev/fd/99999999999", 0, read_right, 0, -1, 128),
        44
    );
    assert_eq!(
        call_coop(
            &mut f,
            b"dev/fd/99999999999/child",
            0,
            read_right,
            0,
            -1,
            128
        ),
        54
    );
}
