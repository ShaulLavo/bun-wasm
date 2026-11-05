import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import inventory from "./c1-producer-inputs.json";
import type { C1PreflightConfig } from "./c1-producer-preflight.ts";

const C1_COPIES = inventory.copies;
function receiptTool(value: unknown): string {
  if (value === null || typeof value !== "object" || !("path" in value) || typeof value.path !== "string" || !isAbsolute(value.path))
    throw new Error("C1 sysroot original build-tool path is missing");
  return value.path;
}
export function sysrootBuildTools(config: C1PreflightConfig): { readonly cmake: string; readonly ninja: string } {
  const receipt: unknown = JSON.parse(readFileSync(join(config.native.sysroot, "bun-wasm-sysroot.json"), "utf8"));
  if (receipt === null || typeof receipt !== "object" || !("tools" in receipt) || !Array.isArray(receipt.tools) || receipt.tools.length !== 6)
    throw new Error("C1 sysroot requires the maintained six-tool receipt");
  return { cmake: receiptTool(receipt.tools[4]), ninja: receiptTool(receipt.tools[5]) };
}

export function preparedEnvironment(config: C1PreflightConfig): NodeJS.ProcessEnv {
  const root = config.privateRoot;
  const tools = join(root, C1_COPIES.tools);
  const env: NodeJS.ProcessEnv = { ...process.env, C1_PREPARED_INPUTS: "1", C1_SOURCE_ROOT: config.sourceRoot, C1_WORK_ROOT: root, C1_ARTIFACT_ROOT: config.artifactRoot,
    BUN_EXE: config.tools.find(tool => tool.name === "bun")?.path, NODE_EXE: config.tools.find(tool => tool.name === "node")?.path,
    BUN_WASM_PRODUCER_REPORT_ROOT: config.reportRoot, RUSTUP_HOME: join(root, C1_COPIES.rustup), CARGO_HOME: join(root, C1_COPIES.cargo), WASM_TOOLS: tools,
    WASI_SDK_PATH: config.native.sdk, BUN_WASM_SYSROOT: config.native.sysroot, JSC_BUILD_DIR: config.native.jsc, BASH_WEB_GUESTS_DIR: config.native.shell,
    BUN_INSTALL_CACHE_DIR: join(root, C1_COPIES.bunCache), BUN_WASM_CACHE_DIR: join(root, "wasmtime-cache"), CARGO_TARGET_DIR: join(root, "targets"),
    BUN_WASM_ENGINE_ROOT: join(config.artifactRoot, "split"), TMPDIR: join(root, "t"), TMP: join(root, "t"), TEMP: join(root, "t"), C1_BROWSER_TMPDIR: config.browserTmpRoot,
    CC_wasm32_wasip1: join(config.native.sdk, "bin/clang"), CXX_wasm32_wasip1: join(config.native.sdk, "bin/clang++"), AR_wasm32_wasip1: join(config.native.sdk, "bin/llvm-ar"),
    CFLAGS_wasm32_wasip1: `--sysroot=${config.native.sysroot}`, CXXFLAGS_wasm32_wasip1: `--sysroot=${config.native.sysroot}`,
    CARGO_NET_OFFLINE: "true", WAFFLE_NETWORK_PREBUILT: "1", BASH_WEB_GUESTS: "required", CARGO_BUILD_JOBS: "2", JOBS: "2", CAGE: "" };
  // Scrub ambient values that the product's env.sh owns. Every controller recipe
  // sources env.sh first (RECIPE_PRELUDE), which restores the target Rust flags
  // against the native sysroot and selects this host's Playwright cache.
  for (const key of ["BUN_WASM_SHARED_SYSROOT", "BUN_WASM_PROGRAM_PROFILE", "QUICKJS_PROFILE", "RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS", "CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS", "RUSTC", "GUEST_CARGO", "CARGO_TARGET_WASM32_WASIP1_LINKER", "PLAYWRIGHT_BROWSERS_PATH"]) delete env[key];
  const nativeTools = sysrootBuildTools(config);
  env.PATH = [dirname(nativeTools.cmake), dirname(nativeTools.ninja), join(root, C1_COPIES.cargo, "bin"), join(tools, "wasmtime"), join(tools, "binaryen/bin"), join(tools, "wasm-tools-bin"), join(config.native.sdk, "bin"), process.env.PATH ?? ""].join(":");
  return env;
}
