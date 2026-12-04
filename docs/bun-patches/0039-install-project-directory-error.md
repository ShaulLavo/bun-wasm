## 0039 Name the project directory when install cannot read it

File `0039-wasm-name-the-project-directory-when-install-cannot-.patch`. Class
**Upstream bug**. Upstream `src/install/PackageManager.rs` at Bun revision
`a7733435cf40429e3b35c36072769df2052b80f1`.

`PackageManager::init` lists the project directory before it prints the
`bun install` header. Upstream returns the resolver's errno when that listing
fails, so the command prints only `error: ENOENT` or `error: EACCES`, which could
have come from any file the install touches. The patch adds
`<errno>: could not read the project directory "<path>"` to the CLI log and
returns the same error. Each command's caller keeps its own output policy:
`bun install` prints the log, and silent commands such as
`bun outdated --silent` print nothing, as upstream.

`scripts/install-conformance.test.ts` covers both with a project directory that
can be searched but not listed. Hosts that can list it anyway, such as root with
DAC override, skip the test.

## Classification

| Patch or source | Class | Change |
| --- | --- | --- |
| [0039](#0039-name-the-project-directory-when-install-cannot-read-it) | Upstream bug | The project directory `bun install` could not list goes to the CLI log instead of a bare errno. |
