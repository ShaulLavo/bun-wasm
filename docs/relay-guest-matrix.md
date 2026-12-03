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

```sh
source env.sh
bun /work/heavy-runner/current/run.js --host local --class browser relay-bw-matrix -- \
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
and stderr, and Docker's stderr) is redacted on its own and only then clipped or joined, and nothing
is written before redaction. `server.log` is kept from the moment the server starts, so a server
that exits before it is ready still leaves its output there, and the failure in `result.json`
quotes its redacted tail. The password reaches PostgreSQL through a mounted file, never a command
line.

The TypeScript server runs from an npm install of `@waffle-os/relay` with
`@fails-components/webtransport` and `@fails-components/webtransport-transport-http3-quiche`
1.6.11 beside it, under Node.

This is a PC command, not a CI job. It needs Docker, a built guest and a server build, and it
qualifies a server rather than a bun-wasm change. CI runs the verdict rules
(`scripts/relay-guest-matrix.test.ts`) and the lab, interruption, redaction and server-shutdown
rules against a fake Docker, a Docker CLI stub over a test-held Engine and a stub server
(`scripts/relay-guest-lab.test.ts`).

## Lab

The driver starts a disposable Docker lab on the first free /24 in 172.31.200.0 to
172.31.249.0 that overlaps no Docker network, host route or host address:

| Address | Container | Role |
| --- | --- | --- |
| .10 | `relay-bw-<run>-pg` | PostgreSQL 17.2 with TLS, PGDATA on tmpfs, logging connections, disconnections and `debug1` |
| .20 | `relay-bw-<run>-canary` | Denied destination: logs any accepted connection on 443 and 5432 |
| .30 | `relay-bw-<run>-fixture` | HTTP 80, HTTPS 443, HTTPS 8443 with a certificate for another name, sink 9, silent 13, control 16 |

Every container and the network carry two labels: `dev.bun-wasm.relay-matrix.run=<run>` and
`dev.bun-wasm.relay-matrix.owner=<host>:<driver pid>`. Each Docker CLI runs in its own process
group, so Ctrl+C in the terminal reaches only the driver and never cuts a create off from the
Engine's answer. Once the run is interrupted or finishing, no new Docker create starts. Teardown
first waits for creates already in flight, then removes the containers (with their anonymous
volumes), network and volumes that carry the run's label, and checks that no container, network
or volume of the run is left. It removes no volume by mount, so a named volume that is not the
run's survives.

Cleanup is confirmed only when every create exited 0 and teardown then removed everything with
the run's label. A create that exited non-zero, was killed or gave no answer in time may still be
committed by the Engine (Docker exits 125 both when the Engine rejects a request and when its
response is lost), so teardown reports cleanup as unconfirmed and the run fails. A Docker command
that outlives its deadline is killed, and settles only once its CLI has exited.

Before it creates anything, the driver removes the resources of earlier drivers on the same host
whose PID is no longer running, by their exact owner label and never by prune. Resources of a
live driver, of another host, or without an owner label are left alone. This sweep, like every
other Docker command the lab issues, is tracked: none starts once the run is interrupted or
finishing, teardown waits for those in flight before it reports, and a failed sweep is a cleanup
problem.

The certificates, PostgreSQL password and token secret are generated per run in the run's scratch
directory, which is removed at the end. It is created under `RELAY_MATRIX_SCRATCH` when set,
otherwise `/work/tmp` or the system temporary directory.

### Non-goals

- Teardown after the driver is killed outright (SIGKILL, a crash of the host): no in-process
  cleanup can run then, and a detached Docker CLI may still complete its create. Those resources
  carry the dead driver's owner label, and the next driver on the host removes them at startup.
- Telling an Engine rejection from a lost response. Both are reported as unconfirmed.

The server listens on loopback and reaches the lab by address through `connect` overrides. The
config raises the admission limits (`maxConnections`, `maxConnectionsPerSubject`,
`attemptsPerMinute`) so the matrix is not rate limited. Flow-control limits stay at their defaults.

## Rows

Each row asserts its outcome. A missing guest row, a missing field or missing target evidence
fails the row. Every guest step has its own hang cap, each workload has a deadline, and the
command has a 40-minute cap.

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
| `cancel-then-download` | a 50 MB download is destroyed after 1 MB without an error, then a new 1 MB download matches |
| `https-8-concurrent` | 8 parallel downloads with distinct seeds all match, each with its own target request |
| `upload-8MiB-end-1` to `-5` | `socket.end(body)` closes cleanly and the target logged EOF with exactly 8 MiB and this trial's digest |
| `pg-run`, `net-run` | the guest exited 0, reported every row once and reported done |
| `pg-carrier`, `net-carrier` | every opened stream used the forced carrier, and at least the expected number opened |
| `cleanup-fixture`, `cleanup-pg` | after both workloads, the fixture has no open connection and PostgreSQL has no client session |
| `denied-canary` | the canary accepted nothing during the whole run |
| `server-shutdown` | the server was still running at the end, exited 0 within 15 s of SIGTERM, and released its TCP and WebTransport UDP ports. A forced kill still cleans up but fails |
