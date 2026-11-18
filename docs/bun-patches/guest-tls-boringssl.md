# Guest TLS BoringSSL linkage

Classification: original adapter and test-only probe.

Upstream sources: BoringSSL commit `41bf9b59c2ebf277a7aa427e1ecad5cc80dd4d4f`,
headers and `ssl/` archive built by the existing WASI CMake profile. Bun source
is pinned by the repository's current `scripts/sync-bun.sh` at
`9510e74152073d850a18758ca41114d8f214ffa6`.

This record adds only the libssl link target, narrow Rust declarations, and a
test-only Wasm client probe. The probe drives `SSL_do_handshake`, `SSL_read`,
`SSL_write`, and `SSL_shutdown` through a bounded `BIO_new_bio_pair`; it does
not implement protocol cryptography. A native Node TLS server is the independent
oracle. The Rust declarations document BoringSSL ownership transfer at
`SSL_set_bio`; they are not a reachable JS or host-network API.

The local changes are required because the guest previously linked only
libcrypto. The existing MinSizeRel, no-assembly, no-socket, thread-disabled,
split-profile, `wasm32-wasip1` flags remain the build boundary. This record does
not claim shared-group safety, application guest delivery, browser behavior, or
release admission. It also does not modify the source manifest, producer, or
receipt files owned by the no-Hermes handoff.
