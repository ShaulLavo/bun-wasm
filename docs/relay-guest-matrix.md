# Relay guest matrix

The relay guest matrix runs real bun-wasm guests in headless Chromium against any server that
speaks Waffle relay TCP protocol v1. It qualifies a relay server with the workloads bun-wasm
users run: the unmodified `pg` client over TLS, HTTP and HTTPS over guest sockets, and uploads
that end with `socket.end()`. Every row runs once on a forced WebSocket carrier and once on a
forced WebTransport carrier.

The server under test is a command. The driver writes the server's `serve --config` JSON,
starts the command, mints tokens with `@waffle-os/relay/token`, and never imports server code.

## Run it

Inputs: a browser guest (`dist/bun-browser.wasm`), `pg` 8.16.3 installed with
`--linker hoisted`, and the server command. `{config}` is replaced with the config path.
The Docker lab is outside the job's network namespace, so the job passes `--net host`.

```sh
source env.sh
bun /work/heavy-runner/current/run.js --host local --class browser --net host relay-bw-matrix -- \
  bun web/tests/relay-matrix/run.ts \
    --wasm /abs/bun-browser.wasm \
    --pg-modules /abs/pg-project/node_modules \
    --output /abs/output \
    -- node /abs/relay/node_modules/@waffle-os/relay/dist/cli.js serve --config '{config}'
```

For the native server, pass its binary instead: `-- /abs/waffle-relay serve --config '{config}'`.
`--carriers websocket` or `--carriers webtransport` runs one carrier. The command exits 0 only
when every row passed on every carrier, the server stopped cleanly and the teardown checks held.
It writes `result.json` (every verdict with its guest row, target evidence summary and run
metadata), `summary.md` (the table) and `server.log`. The PostgreSQL password, token secret and
token are registered for redaction when they are generated. Each output pipe (the server's stdout
and stderr, Docker's stderr, and the guest's console, stderr and non-JSON stdout) is redacted on its own and only then
clipped or joined, and nothing is written before redaction. `server.log` is kept from the moment the server starts, so a server
that exits before it is ready still leaves its output there, and the failure in `result.json`
quotes its redacted tail. The password reaches PostgreSQL through a mounted file, never a command
line.

The TypeScript server runs from an npm install of `@waffle-os/relay` with
`@fails-components/webtransport` and `@fails-components/webtransport-transport-http3-quiche`
1.6.11 beside it, under Node.

This is a PC command, not a CI job. It needs Docker, a built guest and a server build, and it
qualifies a server rather than a bun-wasm change. CI runs the verdict rules
(`scripts/relay-guest-matrix.test.ts`) and the lab, recovery, redaction and server-shutdown rules
against a fake Docker, a Docker CLI stub and a stub server (`scripts/relay-guest-lab.test.ts`).

## Threat model and non-goals

These are binding for the lab. Reviews hold the lab to them, and do not ask for machinery
for anything listed as a non-goal.

The lab is a manual qualification tool, run by an operator on a held host. It is not CI, and
nothing else depends on it running unattended.

Goals:

- **Normal path.** The lab creates its resources, the matrix runs, and teardown removes them by
  exact label and verifies that nothing is left. A failed teardown or verification is reported
  and fails the run. This is the only teardown the lab owns.
- **Recovery.** Every resource carries `dev.bun-wasm.relay-matrix.run=<run>` and
  `dev.bun-wasm.relay-matrix.owner=<host>:<pid>`. Before it creates anything, the lab removes the
  resources whose owner on this host is dead, by exact owner label and never by prune. An owner
  PID that is alive, even a reused one, keeps its resources.
- **Redaction.** No generated secret reaches `result.json`, `summary.md`, `server.log` or stderr.

Non-goals:

- In-process handling of interrupts, signals or a hung Docker CLI. The driver installs no signal
  handlers and sets no Docker deadlines. Ctrl+C, SIGTERM or a stuck Engine ends or stalls the
  run with default behaviour, and the next start or `clean` recovers.
- Confirming cleanup after an abnormal exit. A run that did not reach its normal teardown makes
  no claim about what it left; recovery removes it later.

To recover without starting a run:

```sh
bun web/tests/relay-matrix/run.ts clean
```

It removes every lab resource on this host whose owner is dead and prints what it removed.

## Lab

The driver starts a disposable Docker lab on the first free /24 in 172.31.200.0 to
172.31.249.0 that overlaps no Docker network, host address, or route in any IPv4 routing table.
Routes come from `ip -j -4 route show table all`, and only each entry's `dst` is read, never its
type, so policy-table, local-table and any other route counts. `dst: "default"` is ignored, a bare
address counts as its /32, and any other prefix, however wide, blocks the candidates it covers. An
entry with a missing or unparseable `dst` stops the lab from starting:

| Address | Container | Role |
| --- | --- | --- |
| .10 | `relay-bw-<run>-pg` | PostgreSQL 17.2 with TLS, PGDATA on tmpfs, logging connections, disconnections and `debug1` |
| .20 | `relay-bw-<run>-canary` | Denied destination: logs any accepted connection on 443 and 5432 |
| .30 | `relay-bw-<run>-fixture` | HTTP 80, HTTPS 443, HTTPS 8443 with a certificate for another name, sink 9, silent 13, control 16 |

Every container and the network carry the run and owner labels above. Docker CLIs run as
ordinary awaited children. Teardown removes the containers (with their anonymous volumes), network
and volumes that carry the run's label, then checks that no container, network or volume of the
run is left. It removes no volume by mount, so a named volume that is not the run's survives.

The certificates, PostgreSQL password and token secret are generated per run in the run's scratch
directory under `/work/tmp` (or the system temporary directory), which is removed at the end.

The server listens on loopback and reaches the lab by address through `connect` overrides. The
config raises the admission limits (`maxConnections`, `maxConnectionsPerSubject`,
`attemptsPerMinute`) so the matrix is not rate limited. Flow-control limits stay at their defaults.

## Rows

Each row asserts its outcome. A missing guest row, a missing field or missing target evidence
fails the row. Every guest step has its own hang cap and each workload has a deadline.

| Row | Passes when |
| --- | --- |
| `pg-tls` | `pg_stat_ssl` reports TLSv1.3 for the session |
| `pg-200k` | 200,000 rows arrive and their ordered digest matches |
| `pg-error-then-query` | `SELECT 1/0` fails with `22012`, then the same connection answers 42 |
| `pg-end` | `client.end()` resolves, PostgreSQL logs at `debug1` (where a close without Terminate logs `unexpected EOF on client connection`), and the server logged the TLS session and its disconnection for that backend with no EOF or reset line |
| `pg-no-terminate-control` | a session that closes TLS without Terminate is recorded by the server as `unexpected EOF on client connection` (a reset line does not count), so `pg-end` can fail |
| `pg-missing-ca` | the connection fails with an untrusted-issuer code |
| `pg-wrong-password` | `28P01`, and the server logged the failed authentication |
| `pg-denied` | `EACCES` for the canary's address, and the canary accepted nothing |
| `http-1MB`, `https-5MB`, `https-64MiB` | byte count and the offset-sensitive digest match, and the target logged the request with its seed |
| `https-redirect` | 302, then 200; the target logged both requests with the seed and two different, present source ports |
| `https-upload-3MiB` | the target's length and digest match the body sent |
| `https-cert-mismatch` | `ERR_TLS_CERT_ALTNAME_INVALID` |
| `https-refused` | `ECONNREFUSED` |
| `https-dns-failure` | `ENOTFOUND` |
| `https-denied` | `EACCES`, and the canary accepted nothing |
| `idle-timeout` | the guest's 3 s timeout fires on an open, silent connection, and the target sees the guest's teardown |
| `cancel-then-download` | a 50 MB download answers 200 and is destroyed after 1 MB without an error; the target logged that request with its seed, and then the new 1 MB download, which matches |
| `https-8-concurrent` | 8 parallel downloads with distinct seeds all match, each with its own target request |
| `upload-8MiB-end-1` to `-5` | `socket.end(body)` closes cleanly and the target logged EOF with exactly 8 MiB and this trial's digest |
| `pg-run`, `net-run` | the guest exited 0, reported every row once and reported done |
| `pg-carrier`, `net-carrier` | every opened stream used the forced carrier, and at least the expected number opened |
| `cleanup-fixture`, `cleanup-pg` | after both workloads, the fixture has no open connection and PostgreSQL has no client session; a failed or malformed probe fails the row, whatever later probes report |
| `denied-canary` | after that cleanup settled, the canary has accepted nothing since the lab started |
| `denied-canary-final` | counted after the relay stopped and before the lab is removed, the canary accepted nothing during the whole run |
| `server-shutdown` | the server was still running at the end, exited 0 within 15 s of SIGTERM, and released its TCP and WebTransport UDP ports. A forced kill still cleans up but fails |
