//! The hook between the runtime and a source transpiler.
//!
//! The runtime hands every JS-like source file (and TOML) to a [`Transpiler`]
//! before evaluating it. The output must be ESM JavaScript: `import`/`export`
//! preserved, types stripped, JSX lowered to function calls. CommonJS sources
//! are passed through untouched apart from those transforms; the runtime decides
//! afterwards whether the result is a CommonJS or an ES module.
//!
//! JSON and plain-text files never reach the transpiler: the runtime loads them
//! itself.

use std::fmt;

/// How a source file should be parsed. Picked from the file extension.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Loader {
    Js,
    Jsx,
    Ts,
    Tsx,
    Json,
    Toml,
    Yaml,
    Json5,
    Jsonc,
    Text,
}

impl Loader {
    /// Loader for a path, by extension. Unknown extensions load as JS, like Bun.
    pub fn from_path(path: &str) -> Loader {
        let ext = path.rsplit_once('.').map(|(_, ext)| ext).unwrap_or("");
        match ext {
            "jsx" => Loader::Jsx,
            "ts" | "mts" | "cts" => Loader::Ts,
            "tsx" => Loader::Tsx,
            "json" => Loader::Json,
            "jsonc" => Loader::Jsonc,
            "json5" => Loader::Json5,
            "yaml" | "yml" => Loader::Yaml,
            "toml" => Loader::Toml,
            "txt" | "md" | "html" | "css" | "svg" => Loader::Text,
            _ => Loader::Js,
        }
    }
}

impl fmt::Display for Loader {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let name = match self {
            Loader::Js => "js",
            Loader::Jsx => "jsx",
            Loader::Ts => "ts",
            Loader::Tsx => "tsx",
            Loader::Json => "json",
            Loader::Toml => "toml",
            Loader::Yaml => "yaml",
            Loader::Json5 => "json5",
            Loader::Jsonc => "jsonc",
            Loader::Text => "text",
        };
        f.write_str(name)
    }
}

#[derive(Clone, Debug)]
pub struct ModuleImport {
    pub start: usize,
    pub end: usize,
    pub kind: ModuleImportKind,
}

#[derive(Clone, Debug)]
pub enum ModuleImportKind {
    Static(String),
    Dynamic,
}

/// Turns a source file into ESM JavaScript the engine can run.
///
/// `path` is the absolute path of the file (used for error messages and JSX/TS
/// settings lookups). Errors are returned as a human readable message, which
/// the runtime throws as a `SyntaxError`-like error in JS.
pub trait Transpiler {
    fn public_transpile(
        &self,
        _source: &[u8],
        _options: &str,
        _action: &str,
        _loader: &str,
    ) -> Result<String, String> {
        Err("Bun.Transpiler needs Bun's parser, which this bun.wasm was built without".to_owned())
    }

    fn prepare_source(&self, _source: &str, _goal: &str) -> Result<String, String> {
        Err("source preparation needs Bun's parser".to_owned())
    }

    fn prepare_function(
        &self,
        _args: &[String],
        _kind: &str,
        _hooks: bool,
    ) -> Result<String, String> {
        Err("function preparation needs Bun's parser".to_owned())
    }

    /// Version of the async-context hooks printed into transpiled code for
    /// the browser engine, or 0 when none are. Cached printed text is keyed
    /// on it.
    fn hooks_version(&self) -> u32 {
        0
    }

    fn parse_data(&self, _source: &[u8], format: &str) -> Result<String, crate::data::NativeError> {
        Err(crate::data::NativeError::error(format!(
            "{format}.parse needs Bun's parser, which this bun.wasm was built without"
        )))
    }

    /// Parse a `.npmrc` file using Bun's upstream INI loader and return its
    /// resolved `cache` directory, if configured.
    fn parse_npmrc_cache_dir(&self, _path: &std::path::Path) -> Option<std::path::PathBuf> {
        None
    }

    /// Parse `.npmrc` files with Bun's upstream INI loader and return a
    /// deterministic fingerprint of the resolved `BunInstall` configuration.
    fn fingerprint_npmrc(&self, _paths: &[&std::path::Path]) -> Vec<u8> {
        Vec::new()
    }

    /// Classify whether a dependency version specifier is a mutable npm dist-tag
    /// using Bun's upstream `dependency::Tag::infer` / `bun_semver` rules.
    fn is_dependency_dist_tag(&self, _range: &str) -> bool {
        false
    }

    fn transpile(&self, source: &str, path: &str, loader: Loader) -> Result<String, String>;

    /// Like [`Transpiler::transpile`], plus the source map v3 `mappings`
    /// string (one source: the input) when the transpiler records one. The
    /// runtime uses it to report original positions in stack traces.
    fn transpile_with_map(
        &self,
        source: &str,
        path: &str,
        loader: Loader,
    ) -> Result<Transpiled, String> {
        self.transpile(source, path, loader).map(|code| Transpiled {
            code,
            ..Default::default()
        })
    }

    /// File-module preparation, with process-owned semantic import identity.
    /// Keep syntax errors distinct from infrastructure and printer failures.
    fn prepare_module(
        &self,
        source: &str,
        path: &str,
        loader: Loader,
        _intern: &mut crate::import_requests::InternImport<'_>,
    ) -> Result<Transpiled, RecordError> {
        self.transpile_with_map(source, path, loader)
            .map_err(RecordError::Other)
    }

    /// From now on [`Transpiler::transpile_with_map`] prepares modules for
    /// registration records (module-level `this` and literal expressions kept
    /// as written): the host runs every ES module of this process through the
    /// record loader. Called once, before the process loads any module.
    fn use_module_records(&self) {}

    /// Print an ES module as a registration record for engines without native
    /// module support. The optional mappings map record positions to source.
    fn register(&self, _source: &str, path: &str) -> Result<Transpiled, RecordError> {
        Err(RecordError::Other(format!(
            "module registration for {path} needs Bun's parser, which this bun.wasm was built without"
        )))
    }

    /// [`Transpiler::register`] as an ES module that default-exports the
    /// record, for a host that evaluates records as modules.
    fn register_module(&self, _source: &str, path: &str) -> Result<Transpiled, RecordError> {
        Err(RecordError::Other(format!(
            "module registration for {path} needs Bun's parser, which this bun.wasm was built without"
        )))
    }

    /// Semantic imports for the host engine's module URL and dynamic-import hooks.
    fn module_imports(&self, _source: &str, path: &str) -> Result<Vec<ModuleImport>, String> {
        Err(format!("host module linking for {path} needs Bun's parser"))
    }

    /// The ES module at `path` (read from disk) as CommonJS, for `require()`
    /// on an engine that can't evaluate ES modules synchronously (the host
    /// engine). The code starts with [`crate::modules::CJS_WRAPPER_PREFIX`]
    /// (after an optional comment line); imports become `require()` calls with
    /// live bindings. `mappings` maps it back to the file.
    fn esm_to_cjs(&self, path: &str) -> Result<Transpiled, String> {
        Err(format!(
            "require() of ES module {path} needs Bun's bundler, which this bun.wasm was built without"
        ))
    }

    /// `Bun.build`: Bun's bundler. Writes the outputs when `outdir` is set
    /// and returns them either way. Errors are the bundler's log, formatted.
    fn build(&self, _request: &BuildRequest) -> Result<BuildResult, String> {
        Err("Bun.build needs Bun's bundler, which this bun.wasm was built without".to_owned())
    }

    fn dev_server_open(&self, _path: &str) -> Result<DevServerResult, String> {
        Err(
            "HTML development needs Bun's bundler, which this bun.wasm was built without"
                .to_owned(),
        )
    }

    fn dev_server_rebuild(&self, _id: u32, _changed: &[String]) -> Result<DevServerResult, String> {
        Err(
            "HTML development needs Bun's bundler, which this bun.wasm was built without"
                .to_owned(),
        )
    }

    fn dev_server_close(&self, _id: u32) {}

    /// `Bun.color`: Bun's CSS color parser, linked with the bundler.
    fn color(&self, _input: ColorInput<'_>, _format: &str) -> Result<ColorValue, String> {
        Err("Bun.color needs Bun's bundler, which this bun.wasm was built without".to_owned())
    }

    /// `Bun.markdown.html` and `.ansi`: Bun's markdown renderer, linked with the bundler.
    fn markdown(&self, _request: &MarkdownRequest<'_>) -> Result<Vec<u8>, String> {
        Err("Bun.markdown needs Bun's bundler, which this bun.wasm was built without".to_owned())
    }
}

/// `Bun.color` input: CSS text, or the RGBA the runtime read from a number, array or object.
pub enum ColorInput<'a> {
    Css(&'a [u8]),
    Rgba([u8; 4]),
}

/// `Bun.color` result; `Null` when the input is not a color.
pub enum ColorValue {
    Null,
    Text(String),
    Number(f64),
    Array(Vec<f64>),
    Object(Vec<(&'static str, f64)>),
}

/// `Bun.markdown.html(text, options)` or `.ansi(text, theme)`, with the options already read.
pub struct MarkdownRequest<'a> {
    pub text: &'a [u8],
    pub ansi: bool,
    /// HTML: `(snake_case name, value)` for each bool option of Bun's `md::Options`.
    pub flags: Vec<(String, bool)>,
    /// ANSI theme fields; `None` keeps Bun's default.
    pub colors: Option<bool>,
    pub hyperlinks: Option<bool>,
    pub kitty_graphics: Option<bool>,
    pub light: Option<bool>,
    pub columns: Option<u16>,
}

#[derive(Clone, Debug)]
pub struct DevServerFile {
    pub path: String,
    pub contents: Vec<u8>,
    pub mime: String,
}

#[derive(Clone, Debug, Default)]
pub struct DevServerResult {
    pub id: u32,
    pub version: String,
    pub html: Vec<u8>,
    pub files: Vec<DevServerFile>,
    pub watch: Vec<String>,
    pub update: Vec<u8>,
    pub errors: Vec<u8>,
    pub logs: String,
}

/// The `Bun.build` options the runtime passes on (a subset of Bun's
/// `BuildConfig`). Paths are absolute; enum-like fields keep Bun's spelling
/// (`"browser"`, `"esm"`, `"inline"`) and `None` is Bun's default.
#[derive(Clone, Debug, Default)]
pub struct BuildRequest {
    pub entrypoints: Vec<String>,
    pub outdir: Option<String>,
    pub root: Option<String>,
    pub target: Option<String>,
    pub format: Option<String>,
    pub splitting: bool,
    pub external: Vec<String>,
    pub packages: Option<String>,
    pub define: Vec<(String, String)>,
    pub conditions: Vec<String>,
    pub minify_syntax: bool,
    pub minify_whitespace: bool,
    pub minify_identifiers: bool,
    pub sourcemap: Option<String>,
    pub public_path: Option<String>,
    pub entry_naming: Option<String>,
    pub chunk_naming: Option<String>,
    pub asset_naming: Option<String>,
    pub banner: Option<String>,
    pub footer: Option<String>,
    /// Emit `$RefreshReg$`/`$RefreshSig$` calls for React Fast Refresh.
    pub react_fast_refresh: bool,
}

/// One output file of [`Transpiler::build`].
#[derive(Clone, Debug)]
pub struct BuildArtifact {
    /// Absolute when the build had an `outdir`, else `./name.js` like Bun.
    pub path: String,
    /// `"entry-point"`, `"chunk"`, `"asset"`, `"sourcemap"` or `"metafile"`.
    pub kind: &'static str,
    pub contents: Vec<u8>,
}

#[derive(Clone, Debug, Default)]
pub struct BuildResult {
    pub outputs: Vec<BuildArtifact>,
    /// Warnings, formatted. Empty if none.
    pub logs: String,
}

#[derive(Clone, Copy, Debug)]
pub enum ModuleKind {
    Script,
    CommonJs,
    Esm,
}

/// Why file preparation or module registration failed. Both carry the compiler's
/// report (`file:line:col: message` lines).
#[derive(Clone, Debug)]
pub enum RecordError {
    /// The module's source is invalid: a parse error or a module early error, which a
    /// native module load reports as a `SyntaxError`.
    Syntax(String),
    /// Anything else, reported as a build error.
    Other(String),
}

/// Transpiler output with an optional source map and parser classification.
#[derive(Clone, Debug, Default)]
pub struct Transpiled {
    pub module_kind: Option<ModuleKind>,
    pub code: String,
    pub mappings: Option<String>,
    pub imports: Vec<ModuleImport>,
}

/// Stand-in until Bun's real transpiler is wired in: plain JavaScript passes
/// through unchanged, everything that needs real transpiling is refused with a
/// clear message.
#[derive(Clone, Copy, Debug, Default)]
pub struct PassthroughTranspiler;

impl Transpiler for PassthroughTranspiler {
    fn transpile(&self, source: &str, path: &str, loader: Loader) -> Result<String, String> {
        match loader {
            Loader::Js => Ok(source.to_owned()),
            other => Err(format!(
                "Cannot load {path}: the {other} loader needs Bun's transpiler, which this \
                 bun.wasm was built without (rebuild bunwasm-cli with --features bun-transpiler)"
            )),
        }
    }
}
