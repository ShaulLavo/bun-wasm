//! Narrow BoringSSL client TLS declarations.
//!
//! Constructors return owned contexts, sessions and BIOs. Method, protocol and
//! ALPN pointers are borrowed from BoringSSL or their owning session. In particular,
//! `SSL_set_bio` transfers both BIO pointers to the SSL object, so callers must
//! disarm their Rust-side BIO owners after that call.

pub use crate::x509::{BIO_free, Bio, Certificate, Key};
use std::ffi::{c_char, c_int, c_long, c_uint, c_void};

pub enum SslCtx {}
pub enum Ssl {}
pub enum SslMethod {}
pub enum X509StoreCtx {}
pub enum X509Store {}
pub enum X509LazyCertSet {}
pub enum SslCipher {}

pub const SSL_FILETYPE_PEM: c_int = 1;
pub const SSL_VERIFY_NONE: c_int = 0;
pub const SSL_VERIFY_PEER: c_int = 1;
pub const SSL_ERROR_NONE: c_int = 0;
pub const SSL_ERROR_SSL: c_int = 1;
pub const SSL_ERROR_WANT_READ: c_int = 2;
pub const SSL_ERROR_WANT_WRITE: c_int = 3;
pub const SSL_ERROR_ZERO_RETURN: c_int = 6;
pub const EVP_PKEY_RSA: c_int = 6;
pub const EVP_PKEY_EC: c_int = 408;

unsafe extern "C" {
    pub fn TLS_client_method() -> *const SslMethod;
    pub fn SSL_CTX_new(method: *const SslMethod) -> *mut SslCtx;
    pub fn SSL_CTX_free(ctx: *mut SslCtx);
    pub fn SSL_CTX_set_verify(
        ctx: *mut SslCtx,
        mode: c_int,
        callback: Option<unsafe extern "C" fn(c_int, *mut X509StoreCtx) -> c_int>,
    );
    pub fn SSL_CTX_set_min_proto_version(ctx: *mut SslCtx, version: u16) -> c_int;
    pub fn SSL_CTX_set_max_proto_version(ctx: *mut SslCtx, version: u16) -> c_int;
    pub fn SSL_CTX_load_verify_locations(
        ctx: *mut SslCtx,
        ca_file: *const c_char,
        ca_directory: *const c_char,
    ) -> c_int;
    pub fn SSL_CTX_set_cert_store(ctx: *mut SslCtx, store: *mut X509Store);
    pub fn SSL_CTX_get_cert_store(ctx: *const SslCtx) -> *mut X509Store;
    pub fn SSL_CTX_use_certificate(ctx: *mut SslCtx, cert: *mut Certificate) -> c_int;
    pub fn SSL_CTX_add1_chain_cert(ctx: *mut SslCtx, cert: *mut Certificate) -> c_int;
    pub fn SSL_CTX_use_PrivateKey(ctx: *mut SslCtx, key: *mut Key) -> c_int;
    pub fn SSL_CTX_check_private_key(ctx: *const SslCtx) -> c_int;
    pub fn SSL_CTX_set_verify_depth(ctx: *mut SslCtx, depth: c_int);
    pub fn SSL_new(ctx: *mut SslCtx) -> *mut Ssl;
    pub fn SSL_free(ssl: *mut Ssl);
    pub fn SSL_set_connect_state(ssl: *mut Ssl);
    pub fn SSL_set_bio(ssl: *mut Ssl, read: *mut Bio, write: *mut Bio);
    pub fn SSL_do_handshake(ssl: *mut Ssl) -> c_int;
    pub fn SSL_read(ssl: *mut Ssl, out: *mut c_void, len: c_int) -> c_int;
    pub fn SSL_write(ssl: *mut Ssl, input: *const c_void, len: c_int) -> c_int;
    pub fn SSL_get_error(ssl: *const Ssl, result: c_int) -> c_int;
    pub fn SSL_shutdown(ssl: *mut Ssl) -> c_int;
    pub fn SSL_is_init_finished(ssl: *const Ssl) -> c_int;
    pub fn SSL_get_version(ssl: *const Ssl) -> *const c_char;
    pub fn SSL_get_current_cipher(ssl: *const Ssl) -> *const SslCipher;
    pub fn SSL_CIPHER_get_name(cipher: *const SslCipher) -> *const c_char;
    pub fn SSL_get0_alpn_selected(ssl: *const Ssl, data: *mut *const u8, len: *mut c_uint);
    pub fn SSL_set_alpn_protos(ssl: *mut Ssl, protos: *const u8, protos_len: usize) -> c_int;
    pub fn SSL_set_tlsext_host_name(ssl: *mut Ssl, name: *const c_char) -> c_int;
    pub fn SSL_set1_host(ssl: *mut Ssl, hostname: *const c_char) -> c_int;
    pub fn SSL_set_verify(
        ssl: *mut Ssl,
        mode: c_int,
        callback: Option<unsafe extern "C" fn(c_int, *mut X509StoreCtx) -> c_int>,
    );
    pub fn SSL_get_verify_result(ssl: *const Ssl) -> c_long;
    pub fn SSL_get_peer_certificate(ssl: *const Ssl) -> *mut Certificate;
    pub fn d2i_AutoPrivateKey(
        out: *mut *mut Key,
        input: *mut *const u8,
        len: c_long,
    ) -> *mut Key;
    pub fn BIO_new_bio_pair(
        bio1: *mut *mut Bio,
        write1: usize,
        bio2: *mut *mut Bio,
        write2: usize,
    ) -> c_int;
    pub fn BIO_read(bio: *mut Bio, out: *mut c_void, len: c_int) -> c_int;
    pub fn BIO_write(bio: *mut Bio, input: *const c_void, len: c_int) -> c_int;
    pub fn BIO_ctrl_pending(bio: *const Bio) -> usize;
    pub fn BIO_ctrl_get_write_guarantee(bio: *mut Bio) -> usize;
    pub fn BIO_shutdown_wr(bio: *mut Bio) -> c_int;
    pub fn ERR_get_error() -> u32;
    pub fn X509_STORE_new() -> *mut X509Store;
    pub fn X509_STORE_free(store: *mut X509Store);
    pub fn X509_STORE_add_cert(store: *mut X509Store, cert: *mut Certificate) -> c_int;
    pub fn X509_LAZY_CERT_SET_new_static(
        certs: *const *const u8,
        cert_lens: *const usize,
        num_certs: usize,
    ) -> *mut X509LazyCertSet;
    pub fn X509_LAZY_CERT_SET_free(set: *mut X509LazyCertSet);
    pub fn X509_STORE_add_lazy_cert_set(
        store: *mut X509Store,
        set: *mut X509LazyCertSet,
    ) -> c_int;
    pub fn SSL_CTX_use_certificate_ASN1(
        ctx: *mut SslCtx,
        der_len: usize,
        der: *const u8,
    ) -> c_int;
    pub fn SSL_CTX_use_PrivateKey_ASN1(
        key_type: c_int,
        ctx: *mut SslCtx,
        der: *const u8,
        der_len: usize,
    ) -> c_int;
}
