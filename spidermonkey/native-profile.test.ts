import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkSymbolDelta, checkUnicodeCommands, commands, installOverlay, nativeInputs, overlayFiles, symbolSets, verifyOverlay } from "./native-profile.ts";

const root = "/work/tmp/bun-wasm-native-profile-fixture";
const irregexp = root + "/firefox/js/src/irregexp/";
const units = ["RegExpAPI.cpp", "RegExpShim.cpp", "RegExpNativeMacroAssembler.cpp", "bunwasm-icu/icu_subset.cpp", "bunwasm-icu/allocator.cpp", "bunwasm-icu/generated/special-case.cc", "util/ZoneShimFFI.cpp"];
const entries = units.map((name) => ({ file: irregexp + name, directory: root, arguments: ["clang++", "-DV8_INTL_SUPPORT", "-DBUNWASM_IRREGEXP_ICU4X", "-I" + irregexp + "bunwasm-icu/include"] }));
const firstEntry = entries[0];
assert(firstEntry);
const rust = ["mozilla_properties_glue_has_property", "mozilla_properties_glue_add_property_ranges", "bunsm_ucd_simple_fold", "bunsm_ucd_is_letter", "bunsm_ucd_close_over_scf", "bunsm_ucd_value_enum", "bunsm_ucd_property_ranges"];
const definitions = ["u_foldCase", "u_getPropertyEnum", "u_getPropertyValueEnum", "u_isalpha", "bunsm_icu_is_exact_property_alias", "bunsm_icu_is_exact_property_value_alias"].concat(Array.from({ length: 22 }, (_, index) => `_ZN3icu10UnicodeSet${index}`));
const symbols = definitions.map((name) => `${name} T 0 1`).concat(rust.map((name) => `${name} U`), ["malloc U", "u_foldCase U"]).join("\n");

test("native Unicode command gate covers every API, shim, generated support and allocator unit", () => {
  assert.equal(checkUnicodeCommands(entries, root).length, units.length);
  for (const unit of units) assert.throws(() => checkUnicodeCommands(entries.filter((entry) => entry.file !== irregexp + unit), root), /missing compiled/);
  const missing = entries.map((entry) => ({ ...entry, arguments: entry.arguments.filter((arg) => arg !== "-DV8_INTL_SUPPORT") }));
  assert.throws(() => checkUnicodeCommands(missing, root), /V8_INTL_SUPPORT/);
  assert.throws(() => checkUnicodeCommands(entries.concat([{ ...firstEntry, file: irregexp + "imported/special-case.cc" }]), root), /original generated/);
});

test("native Unicode command gate rejects native Intl, ICU4C and escaping subset includes", () => {
  for (const extra of [["-DJS_HAS_INTL_API=1"], ["-D", "JS_HAS_INTL_API"], ["-I/firefox/intl/icu/source/common"]]) {
    assert.throws(() => checkUnicodeCommands(entries.map((entry) => ({ ...entry, arguments: entry.arguments.concat(extra) })), root));
  }
  const outside = { file: root + "/firefox/js/src/vm/Interpreter.cpp", directory: root, arguments: firstEntry.arguments };
  assert.throws(() => checkUnicodeCommands(entries.concat([outside]), root), /outside irregexp/);
});

test("archive symbols must resolve ICU in C++ and add only the seven documented Rust entries", () => {
  assert.equal(checkSymbolDelta(symbols, "malloc U").added.length, 7);
  assert(symbolSets("archive.a:\nu_foldCase U\nu_foldCase T 0 2").defined.has("u_foldCase"));
  assert.throws(() => checkSymbolDelta(symbols + "\nu_missing U", "malloc U"), /ICU4C/);
  assert.throws(() => checkSymbolDelta(symbols + "\nnew_core_api U", "malloc U"), /undocumented/);
  assert.throws(() => checkSymbolDelta(symbols.replace("bunsm_ucd_simple_fold U", ""), "malloc U"), /missing Rust/);
});

test("compile database parser rejects untyped or incomplete compiler inputs", () => {
  assert.deepEqual(commands(entries), entries);
  for (const value of [null, [{}], [{ file: "x", directory: "/x", arguments: [1] }]]) assert.throws(() => commands(value));
});

test("fresh-profile overlay installs once, checks exact bytes and rejects stale generations", () => {
  const scratch = mkdtempSync("/work/tmp/bun-wasm-native-profile-test-");
  try {
    installOverlay(scratch);
    installOverlay(scratch);
    assert.deepEqual(verifyOverlay(scratch), nativeInputs());
    const first = overlayFiles()[0];
    assert(first);
    const path = join(scratch, "firefox/js/src/irregexp/bunwasm-icu", first);
    const original = readFileSync(path);
    writeFileSync(path, "stale");
    assert.throws(() => installOverlay(scratch), /overlay bytes/);
    writeFileSync(path, original);
    writeFileSync(join(scratch, "firefox/js/src/irregexp/bunwasm-icu/extra.h"), "");
    assert.throws(() => verifyOverlay(scratch), /unexpected overlay/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("an old configured tree cannot acquire a new profile", () => {
  const scratch = mkdtempSync("/work/tmp/bun-wasm-native-profile-test-");
  try {
    mkdirSync(join(scratch, "obj"));
    writeFileSync(join(scratch, "obj/config.status"), "old");
    assert.throws(() => installOverlay(scratch), /old native generation/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
