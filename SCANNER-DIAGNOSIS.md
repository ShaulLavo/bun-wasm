# Next 16.4.3 scanner refusal diagnosis

Date: 2026-11-02

## Finding

The refusal is **not caused by bun-wasm source** and is **not a dependency crash**. It is the shared first-party Boat input scanner refusing a public npm replay object after a decompressed-content regex matched credential-shaped text. The matched text is recorded as coming from benign upstream Next documentation and type-definition content.

The immediate setup path used the ordinary `--input` policy for the replay directory. That policy scans compressed tar content. The supported `--public-npm-replay` policy is a separate boundary: it verifies public registry provenance and integrity, then does not rescan proven tarballs as arbitrary local input. A later preserved Boat attempt used that route and reports that the unchanged replay capture was accepted.

## Causal chain

1. The exact refused registry key is `/next/-/next-16.4.3.tgz`, with object SHA-256 `d37409b7530c4873cd14c0619a7b8734777fd0dc2cae627bb592e5a82f74f8f4`.
2. The preserved failing probe passed the replay directory as `{ name: "replay", path: replay }` to `bundleInputs`, without `provenance: "npm-replay"` (`/work/reports/wave-20261031/engines/hermes-non-next-matrix/boat/control/probe-bundle-inputs.ts`).
3. `capture()` in `/home/shaul/.agents/skills/machine-fleet/scripts/boat-inputs.ts:74-96` copies each object and calls `scanContainer()` when no provenance proof exists.
4. `scanContainer()` decompresses gzip/tar input and calls `refuseSecretContent()` on expanded chunks (`boat-inputs.ts:144-175`).
5. The scanner regex at `boat-inputs.ts:34-37` treats private-key PEM markers and `password: <20+ characters>` as possible credentials. The preserved scan-hit report records these exact Next members as matches:
   - `package/dist/docs/01-app/02-guides/environment-variables.md` — a generic RSA private-key example marker.
   - `package/dist/compiled/@edge-runtime/primitives/url.d.ts` — `password: URLPatternComponentResult`, a type declaration rather than a credential.
6. The scanner raises exit 77 with `Possible credential in compressed input; nothing uploaded.` before the worker command is launched. The preserved helper receipt says `commandExecuted: false` and `commandStatus: never ran`.

## Policy boundary

`--public-npm-replay` is explicit in `/home/shaul/.agents/skills/machine-fleet/scripts/boat-job.ts:28-32`. It sets `provenance: "npm-replay"`; ordinary `--input` remains unchanged.

The provenance verifier in `/home/shaul/.agents/skills/machine-fleet/scripts/boat-public-npm.ts` checks the public registry and tarball integrity before returning proofs (`:62-75`, `:133-152`). With a proof, `copyChecked()` still hashes and compares the local bytes but skips the arbitrary-content scan (`boat-inputs.ts:53-67`, `:93-96`). Uncovered files, the index, and unverified metadata fields remain scanned. This is a provenance boundary, not a scanner weakening.

The shared host reference documents the same rule: public npm replays must use `--public-npm-replay`, not ordinary `--input` (`/home/shaul/.agents/skills/machine-fleet/references/hosts.md:295-316`). The preserved `attempt-002/REPORT.md` says the verifier accepted the unchanged replay capture and that no scanner pattern or payload was changed.

## Classification

| Candidate cause | Verdict | Evidence |
| --- | --- | --- |
| bun-wasm source | Not the cause | No bun-wasm scanner or upload implementation references this refusal. The repository's Next work only consumes the package after staging. Current worktree is source-clean. |
| Shared scanner / tooling | Immediate cause | `boat-inputs.ts:34-37` emits the exact error and exit 77; `:144-175` scans decompressed tar content. |
| Upstream archive content | Triggering false positive | Preserved scan diagnostics identify public Next docs and a `.d.ts` type declaration as the matching members. |
| Shared dependency defect | Not evidenced | The refusal is thrown by our TypeScript helper before any remote worker or application starts. |

## Safe action

No bun-wasm patch is warranted. The safe correction is to select the existing public npm provenance route at the caller boundary; it does not alter the refused bytes or weaken scanner policy. This task made no code change, did not retry or recover the object, and did not run the scanner.

Do not file this as a Next security issue from the available evidence. The evidence supports a shared-scanner false positive against benign public archive content, with an earlier caller-policy mismatch. If scanner maintainers want a follow-up, it belongs in shared `machine-fleet` tooling: preserve the fail-closed default, but report the matched member and distinguish ordinary input from provenance-verified public npm input without exposing matched bytes.

## Evidence limits

- This task did not read the refused archive or any object body, run the scanner, download, upload, repackage, substitute, or execute Next or an application.
- The two member-level matches above come from the preserved prior report `/work/reports/wave-20261031/engines/hermes-non-next-matrix/boat/control/replay-scan-hit.log`; they were not regenerated here.
- The refusal capture is preserved only by its digest `8835f1286d2ff49a1f978bd868034711b8e9bbce79b2bbede232c3d471d66f97`; its raw contents were not reread for this diagnosis.
- The replay identity `d2374d6dc8ffcd7fa41b3c296e42b69a34794a0aaa443c4c5ecaf07a5507ff4` binds the historical selection, not a new scan.
