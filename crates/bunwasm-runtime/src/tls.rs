//! Bounded, engine-independent BoringSSL client TLS driver.
//!
//! This module is deliberately unregistered in this checkpoint. The parent
//! runtime change wires these plain-data operations into the native table after
//! the independent source and native gates pass. No JS value, socket handle,
//! callback, or engine type enters this file.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::ffi::{CStr, CString, c_long, c_void};
use std::mem;
use std::ptr::{self, NonNull};
use std::rc::Rc;

use bunwasm_crypto_sys::{tls as ffi, x509};

#[path = "tls/roots.rs"]
pub mod roots;

const BIO_CAPACITY: usize = 64 * 1024;
const OUTPUT_BATCH: usize = 64 * 1024;
const MAX_PLAINTEXT: usize = 16 * 1024;
const MAX_PUMP_OPERATIONS: usize = 32;
const TLS1_2: u16 = 0x0303;
const TLS1_3: u16 = 0x0304;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailureCode {
    InvalidArgument,
    InvalidHandle,
    StaleHandle,
    Protocol,
    Verification,
    Identity,
    Truncated,
    Closed,
    WantRead,
    WantWrite,
    Native,
}

impl FailureCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::InvalidArgument => "ERR_TLS_INVALID_ARGUMENT",
            Self::InvalidHandle => "ERR_TLS_INVALID_HANDLE",
            Self::StaleHandle => "ERR_TLS_STALE_HANDLE",
            Self::Protocol => "ERR_TLS_PROTOCOL",
            Self::Verification => "ERR_TLS_CERTIFICATE_VERIFY_FAILED",
            Self::Identity => "ERR_TLS_CERTIFICATE_NAME_MISMATCH",
            Self::Truncated => "ERR_TLS_UNEXPECTED_EOF",
            Self::Closed => "ERR_TLS_CLOSED",
            Self::WantRead => "ERR_TLS_WANT_READ",
            Self::WantWrite => "ERR_TLS_WANT_WRITE",
            Self::Native => "ERR_TLS_NATIVE",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TlsError {
    pub code: FailureCode,
    pub message: String,
    pub native_errors: Vec<u32>,
}

impl TlsError {
    fn new(code: FailureCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            native_errors: Vec::new(),
        }
    }

    fn native(message: impl Into<String>, errors: Vec<u32>) -> Self {
        Self {
            code: FailureCode::Native,
            message: message.into(),
            native_errors: errors,
        }
    }
}

#[derive(Default)]
struct ErrorQueue;

impl ErrorQueue {
    fn clear() {
        unsafe { ffi::ERR_clear_error() };
    }

    fn capture() -> Vec<u32> {
        let mut errors = Vec::new();
        for _ in 0..16 {
            let error = unsafe { ffi::ERR_get_error() };
            if error == 0 {
                break;
            }
            errors.push(error);
        }
        errors
    }
}

struct Ctx(NonNull<ffi::SslCtx>);

impl Drop for Ctx {
    fn drop(&mut self) {
        unsafe { ffi::SSL_CTX_free(self.0.as_ptr()) };
        ErrorQueue::clear();
    }
}

struct Ssl {
    ptr: NonNull<ffi::Ssl>,
}

impl Drop for Ssl {
    fn drop(&mut self) {
        unsafe { ffi::SSL_free(self.ptr.as_ptr()) };
        ErrorQueue::clear();
    }
}

struct Bio(NonNull<ffi::Bio>);

impl Bio {
    fn new(pointer: *mut ffi::Bio) -> Result<Self, TlsError> {
        NonNull::new(pointer)
            .map(Self)
            .ok_or_else(|| TlsError::native("BoringSSL BIO allocation failed", ErrorQueue::capture()))
    }

    fn ptr(&self) -> *mut ffi::Bio {
        self.0.as_ptr()
    }
}

impl Drop for Bio {
    fn drop(&mut self) {
        unsafe { ffi::BIO_free(self.ptr()) };
        ErrorQueue::clear();
    }
}

struct Store(NonNull<ffi::X509Store>);

impl Store {
    fn new() -> Result<Self, TlsError> {
        ErrorQueue::clear();
        let pointer = unsafe { ffi::X509_STORE_new() };
        NonNull::new(pointer)
            .map(Self)
            .ok_or_else(|| TlsError::native("X509 store allocation failed", ErrorQueue::capture()))
    }

    fn ptr(&self) -> *mut ffi::X509Store {
        self.0.as_ptr()
    }

    fn release(self) -> *mut ffi::X509Store {
        let pointer = self.ptr();
        mem::forget(self);
        pointer
    }
}

impl Drop for Store {
    fn drop(&mut self) {
        unsafe { ffi::X509_STORE_free(self.ptr()) };
        ErrorQueue::clear();
    }
}

struct LazySet(NonNull<ffi::X509LazyCertSet>);

impl Drop for LazySet {
    fn drop(&mut self) {
        unsafe { ffi::X509_LAZY_CERT_SET_free(self.0.as_ptr()) };
        ErrorQueue::clear();
    }
}

struct Certificate(NonNull<x509::Certificate>);

impl Drop for Certificate {
    fn drop(&mut self) {
        unsafe { x509::X509_free(self.0.as_ptr()) };
        ErrorQueue::clear();
    }
}

struct PrivateKey(NonNull<x509::Key>);

impl Drop for PrivateKey {
    fn drop(&mut self) {
        unsafe { x509::EVP_PKEY_free(self.0.as_ptr()) };
        ErrorQueue::clear();
    }
}

struct SharedRoots {
    set: LazySet,
    count: usize,
}

impl SharedRoots {
    fn new() -> Result<Self, TlsError> {
        let roots = roots::bundled().map_err(|message| TlsError::new(FailureCode::Native, message))?;
        let pointers: Vec<*const u8> = roots.iter().map(|root| root.bytes.as_ptr()).collect();
        let lengths: Vec<usize> = roots.iter().map(|root| root.bytes.len()).collect();
        ErrorQueue::clear();
        let set = unsafe {
            ffi::X509_LAZY_CERT_SET_new_static(pointers.as_ptr(), lengths.as_ptr(), roots.len())
        };
        let set = NonNull::new(set).map(LazySet).ok_or_else(|| {
            TlsError::native("pinned TLS root set allocation failed", ErrorQueue::capture())
        })?;
        Ok(Self {
            set,
            count: roots.len(),
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CaMode {
    Bundled,
    Explicit(Vec<Vec<u8>>),
}

#[derive(Clone, Debug)]
pub struct ContextConfig {
    pub min_version: u16,
    pub max_version: u16,
    pub verify_peer: bool,
    pub ca: CaMode,
    pub certificate: Option<Vec<u8>>,
    pub private_key: Option<Vec<u8>>,
}

impl Default for ContextConfig {
    fn default() -> Self {
        Self {
            min_version: TLS1_2,
            max_version: TLS1_3,
            verify_peer: true,
            ca: CaMode::Bundled,
            certificate: None,
            private_key: None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct ExtraCaSnapshot {
    pub path: Option<String>,
    pub bytes: Option<Vec<u8>>,
    pub warning: Option<String>,
}

impl ExtraCaSnapshot {
    pub fn from_environment() -> Self {
        let Some(path) = std::env::var_os("NODE_EXTRA_CA_CERTS") else {
            return Self {
                path: None,
                bytes: None,
                warning: None,
            };
        };
        let path = path.to_string_lossy().into_owned();
        match std::fs::read(&path) {
            Ok(bytes) => Self {
                path: Some(path),
                bytes: Some(bytes),
                warning: None,
            },
            Err(error) => Self {
                path: Some(path.clone()),
                bytes: None,
                warning: Some(format!("NODE_EXTRA_CA_CERTS could not be read: {error}")),
            },
        }
    }
}

struct ContextInner {
    ssl: Ctx,
    roots: Option<Rc<SharedRoots>>,
}

#[derive(Clone)]
pub struct Context(Rc<ContextInner>);

impl Context {
    pub fn new(config: ContextConfig, extra: &ExtraCaSnapshot) -> Result<Self, TlsError> {
        validate_protocol_range(config.min_version, config.max_version)?;
        if config.certificate.is_some() != config.private_key.is_some() {
            return Err(TlsError::new(
                FailureCode::InvalidArgument,
                "certificate and private key must be supplied together",
            ));
        }
        ErrorQueue::clear();
        let pointer = unsafe { ffi::SSL_CTX_new(ffi::TLS_client_method()) };
        let ssl = NonNull::new(pointer)
            .map(Ctx)
            .ok_or_else(|| TlsError::native("SSL_CTX allocation failed", ErrorQueue::capture()))?;
        let context = Self::configure(ssl, config, extra)?;
        Ok(context)
    }

    fn configure(ssl: Ctx, config: ContextConfig, extra: &ExtraCaSnapshot) -> Result<Self, TlsError> {
        let pointer = ssl.0.as_ptr();
        set_ctx_protocol(pointer, config.min_version, config.max_version)?;
        ErrorQueue::clear();
        unsafe { ffi::SSL_CTX_set_verify(pointer, i32::from(config.verify_peer), None) };
        ErrorQueue::clear();
        unsafe { ffi::SSL_CTX_set_verify_depth(pointer, roots::MAX_CHAIN_DEPTH as i32) };

        let shared = matches!(&config.ca, CaMode::Bundled).then(|| Rc::new(SharedRoots::new()));
        let shared = match shared {
            Some(Ok(value)) => Some(value),
            Some(Err(error)) => return Err(error),
            None => None,
        };
        let store = Store::new()?;
        if let Some(roots) = &shared {
            ErrorQueue::clear();
            let result = unsafe {
                ffi::X509_STORE_add_lazy_cert_set(store.ptr(), roots.set.0.as_ptr())
            };
            if result != 1 {
                return Err(TlsError::native(
                    "unable to attach pinned TLS roots",
                    ErrorQueue::capture(),
                ));
            }
            if let Some(bytes) = &extra.bytes {
                add_certificates(store.ptr(), bytes)?;
            }
        }
        if let CaMode::Explicit(certificates) = &config.ca {
            for certificate in certificates {
                add_certificates(store.ptr(), certificate)?;
            }
        }
        ErrorQueue::clear();
        unsafe { ffi::SSL_CTX_set_cert_store(pointer, store.release()) };

        if let (Some(certificate), Some(private_key)) = (&config.certificate, &config.private_key) {
            configure_identity(pointer, certificate, private_key)?;
        }
        Ok(Self(Rc::new(ContextInner { ssl, roots: shared })))
    }

    fn inner(&self) -> Rc<ContextInner> {
        Rc::clone(&self.0)
    }
}

fn validate_protocol_range(minimum: u16, maximum: u16) -> Result<(), TlsError> {
    if !(TLS1_2..=TLS1_3).contains(&minimum)
        || !(TLS1_2..=TLS1_3).contains(&maximum)
        || minimum > maximum
    {
        return Err(TlsError::new(
            FailureCode::InvalidArgument,
            "TLS protocol range must be TLS 1.2 through TLS 1.3",
        ));
    }
    Ok(())
}

fn set_ctx_protocol(ctx: *mut ffi::SslCtx, minimum: u16, maximum: u16) -> Result<(), TlsError> {
    ErrorQueue::clear();
    let min_result = unsafe { ffi::SSL_CTX_set_min_proto_version(ctx, minimum) };
    let min_errors = ErrorQueue::capture();
    if min_result != 1 {
        return Err(TlsError::native("unable to set minimum TLS version", min_errors));
    }
    ErrorQueue::clear();
    let max_result = unsafe { ffi::SSL_CTX_set_max_proto_version(ctx, maximum) };
    let max_errors = ErrorQueue::capture();
    if max_result != 1 {
        return Err(TlsError::native("unable to set maximum TLS version", max_errors));
    }
    Ok(())
}

fn configure_identity(
    ctx: *mut ffi::SslCtx,
    certificate_bytes: &[u8],
    private_key_bytes: &[u8],
) -> Result<(), TlsError> {
    let certificates = roots::certificates(certificate_bytes)
        .map_err(|message| TlsError::new(FailureCode::InvalidArgument, message))?;
    let leaf = certificates
        .first()
        .ok_or_else(|| TlsError::new(FailureCode::InvalidArgument, "certificate chain is empty"))?;
    let certificate = decode_certificate(leaf)?;
    ErrorQueue::clear();
    let result = unsafe { ffi::SSL_CTX_use_certificate(ctx, certificate.0.as_ptr()) };
    let errors = ErrorQueue::capture();
    if result != 1 {
        return Err(TlsError::native("unable to configure TLS certificate", errors));
    }
    for chain in certificates.iter().skip(1) {
        let certificate = decode_certificate(chain)?;
        ErrorQueue::clear();
        let result = unsafe { ffi::SSL_CTX_add1_chain_cert(ctx, certificate.0.as_ptr()) };
        let errors = ErrorQueue::capture();
        if result != 1 {
            return Err(TlsError::native("unable to configure TLS certificate chain", errors));
        }
    }
    let key = decode_private_key(private_key_bytes)?;
    ErrorQueue::clear();
    let result = unsafe { ffi::SSL_CTX_use_PrivateKey(ctx, key.0.as_ptr()) };
    let errors = ErrorQueue::capture();
    if result != 1 {
        return Err(TlsError::native("unable to configure TLS private key", errors));
    }
    ErrorQueue::clear();
    let matches = unsafe { ffi::SSL_CTX_check_private_key(ctx) };
    let errors = ErrorQueue::capture();
    if matches != 1 {
        return Err(TlsError::native("TLS certificate and private key do not match", errors));
    }
    Ok(())
}

fn decode_certificate(bytes: &[u8]) -> Result<Certificate, TlsError> {
    let mut cursor = bytes.as_ptr();
    let length = c_long::try_from(bytes.len())
        .map_err(|_| TlsError::new(FailureCode::InvalidArgument, "certificate is too large"))?;
    ErrorQueue::clear();
    let pointer = unsafe { x509::d2i_X509(ptr::null_mut(), &mut cursor, length) };
    let certificate = NonNull::new(pointer)
        .map(Certificate)
        .ok_or_else(|| TlsError::native("unable to decode certificate", ErrorQueue::capture()))?;
    if cursor != bytes.as_ptr().wrapping_add(bytes.len()) {
        return Err(TlsError::new(
            FailureCode::InvalidArgument,
            "certificate has trailing bytes",
        ));
    }
    Ok(certificate)
}

fn decode_private_key(bytes: &[u8]) -> Result<PrivateKey, TlsError> {
    let mut cursor = bytes.as_ptr();
    let length = c_long::try_from(bytes.len())
        .map_err(|_| TlsError::new(FailureCode::InvalidArgument, "private key is too large"))?;
    ErrorQueue::clear();
    let pointer = unsafe { ffi::d2i_AutoPrivateKey(ptr::null_mut(), &mut cursor, length) };
    let key = NonNull::new(pointer)
        .map(PrivateKey)
        .ok_or_else(|| TlsError::native("unable to decode private key", ErrorQueue::capture()))?;
    if cursor != bytes.as_ptr().wrapping_add(bytes.len()) {
        return Err(TlsError::new(
            FailureCode::InvalidArgument,
            "private key has trailing bytes",
        ));
    }
    Ok(key)
}

fn add_certificates(store: *mut ffi::X509Store, input: &[u8]) -> Result<(), TlsError> {
    let certificates = roots::certificates(input)
        .map_err(|message| TlsError::new(FailureCode::InvalidArgument, message))?;
    for certificate in certificates {
        let certificate = decode_certificate(&certificate)?;
        ErrorQueue::clear();
        let result = unsafe { ffi::X509_STORE_add_cert(store, certificate.0.as_ptr()) };
        let errors = ErrorQueue::capture();
        if result != 1 {
            return Err(TlsError::native("unable to add TLS trust certificate", errors));
        }
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConnectionOptions {
    pub server_name: Option<String>,
    pub alpn: Vec<Vec<u8>>,
    pub verify_peer: bool,
}

impl Default for ConnectionOptions {
    fn default() -> Self {
        Self {
            server_name: None,
            alpn: Vec::new(),
            verify_peer: true,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PeerReport {
    pub verified: bool,
    pub verify_result: i64,
    pub certificate_der: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TlsInspection {
    pub protocol: String,
    pub cipher: String,
    pub alpn: Vec<u8>,
    pub peer: PeerReport,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StepOutput {
    pub consumed_ciphertext: usize,
    pub accepted_ciphertext: usize,
    pub committed_plaintext: usize,
    pub ciphertext: Vec<u8>,
    pub plaintext: Vec<u8>,
    pub shutdown_write: bool,
}

impl Default for StepOutput {
    fn default() -> Self {
        Self {
            consumed_ciphertext: 0,
            accepted_ciphertext: 0,
            committed_plaintext: 0,
            ciphertext: Vec::new(),
            plaintext: Vec::new(),
            shutdown_write: false,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StepResult {
    Progress(StepOutput),
    WaitRead(StepOutput),
    WaitWrite(StepOutput),
    VerificationRequired { output: StepOutput, peer: PeerReport },
    Closed(StepOutput),
    Failed { output: StepOutput, error: TlsError },
}

#[derive(Debug)]
pub enum TlsEvent {
    Poll,
    Ciphertext(Vec<u8>),
    Plaintext(Vec<u8>),
    TransportEof,
    ShutdownWrite,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ConnectionState {
    Handshaking,
    VerifyingIdentity,
    Open,
    ClosingWrite,
    WriteClosed,
    ReadClosed,
    Failed,
    Closed,
}

struct PendingWrite {
    bytes: Vec<u8>,
    offset: usize,
}

pub struct Connection {
    context: Rc<ContextInner>,
    ssl: Ssl,
    transport_bio: Bio,
    state: ConnectionState,
    verify_peer: bool,
    pending_write: Option<PendingWrite>,
    transport_eof: bool,
    read_requested: bool,
}

impl Connection {
    pub fn new(context: &Context, options: ConnectionOptions) -> Result<Self, TlsError> {
        if options.server_name.as_deref().is_some_and(|name| name.contains('\0')) {
            return Err(TlsError::new(
                FailureCode::InvalidArgument,
                "TLS server name contains NUL",
            ));
        }
        let context_inner = context.inner();
        ErrorQueue::clear();
        let ssl = NonNull::new(unsafe { ffi::SSL_new(context_inner.ssl.0.as_ptr()) })
            .map(|ptr| Ssl { ptr })
            .ok_or_else(|| TlsError::native("SSL allocation failed", ErrorQueue::capture()))?;
        let mut ssl_bio = ptr::null_mut();
        let mut transport_bio = ptr::null_mut();
        ErrorQueue::clear();
        let pair_result = unsafe {
            ffi::BIO_new_bio_pair(
                &mut ssl_bio,
                BIO_CAPACITY,
                &mut transport_bio,
                BIO_CAPACITY,
            )
        };
        if pair_result != 1 {
            return Err(TlsError::native(
                "TLS BIO pair allocation failed",
                ErrorQueue::capture(),
            ));
        }
        let ssl_bio = Bio::new(ssl_bio)?;
        let transport_bio = Bio::new(transport_bio)?;
        ErrorQueue::clear();
        unsafe {
            ffi::SSL_set_bio(
                ssl.ptr.as_ptr(),
                ssl_bio.ptr(),
                ssl_bio.ptr(),
            );
            ffi::SSL_set_connect_state(ssl.ptr.as_ptr());
        }
        mem::forget(ssl_bio);
        configure_connection(ssl.ptr.as_ptr(), &options)?;
        Ok(Self {
            context: context_inner,
            ssl,
            transport_bio,
            state: ConnectionState::Handshaking,
            verify_peer: options.verify_peer,
            pending_write: None,
            transport_eof: false,
            read_requested: true,
        })
    }

    pub fn step(&mut self, event: TlsEvent, max_ciphertext: usize, max_plaintext: usize) -> StepResult {
        if max_ciphertext > OUTPUT_BATCH || max_plaintext > MAX_PLAINTEXT {
            return self.failed(
                StepOutput::default(),
                TlsError::new(FailureCode::InvalidArgument, "TLS step allowance exceeds the bound"),
            );
        }
        let mut output = StepOutput::default();
        if let Err(error) = self.accept_event(event, &mut output) {
            return self.failed(output, error);
        }
        let result = self.pump(&mut output, max_ciphertext, max_plaintext);
        if let Some(peer) = self.verification_required() {
            return StepResult::VerificationRequired { output, peer };
        }
        match result {
            Ok(DriverWait::Progress) => StepResult::Progress(output),
            Ok(DriverWait::Read) => StepResult::WaitRead(output),
            Ok(DriverWait::Write) => StepResult::WaitWrite(output),
            Ok(DriverWait::Closed) => StepResult::Closed(output),
            Err(error) => self.failed(output, error),
        }
    }

    pub fn accept_identity(&mut self, accepted: bool) -> Result<(), TlsError> {
        if self.state != ConnectionState::VerifyingIdentity {
            return Err(TlsError::new(
                FailureCode::InvalidArgument,
                "TLS identity decision is only valid after chain verification",
            ));
        }
        if !accepted {
            self.state = ConnectionState::Failed;
            return Err(TlsError::new(
                FailureCode::Identity,
                "TLS peer identity was rejected",
            ));
        }
        self.state = ConnectionState::Open;
        self.read_requested = true;
        Ok(())
    }

    pub fn inspect(&self) -> Result<TlsInspection, TlsError> {
        if matches!(self.state, ConnectionState::Failed | ConnectionState::Closed) {
            return Err(TlsError::new(FailureCode::Closed, "TLS connection is closed"));
        }
        let protocol = c_string(unsafe { ffi::SSL_get_version(self.ssl.ptr.as_ptr()) })?;
        let cipher_pointer = unsafe { ffi::SSL_get_current_cipher(self.ssl.ptr.as_ptr()) };
        let cipher = if cipher_pointer.is_null() {
            String::new()
        } else {
            c_string(unsafe { ffi::SSL_CIPHER_get_name(cipher_pointer) })?
        };
        let mut alpn = ptr::null();
        let mut alpn_len = 0;
        unsafe { ffi::SSL_get0_alpn_selected(self.ssl.ptr.as_ptr(), &mut alpn, &mut alpn_len) };
        let alpn = if alpn.is_null() {
            Vec::new()
        } else {
            unsafe { std::slice::from_raw_parts(alpn, alpn_len as usize) }.to_vec()
        };
        Ok(TlsInspection {
            protocol,
            cipher,
            alpn,
            peer: self.peer_report()?,
        })
    }

    fn accept_event(&mut self, event: TlsEvent, output: &mut StepOutput) -> Result<(), TlsError> {
        match event {
            TlsEvent::Poll => self.read_requested = true,
            TlsEvent::Ciphertext(bytes) => {
                self.read_requested = true;
                output.consumed_ciphertext = self.feed_ciphertext(&bytes)?;
                output.accepted_ciphertext = output.consumed_ciphertext;
            }
            TlsEvent::Plaintext(bytes) => {
                if bytes.is_empty() {
                    return Ok(());
                }
                if bytes.len() > MAX_PLAINTEXT {
                    return Err(TlsError::new(
                        FailureCode::InvalidArgument,
                        "TLS plaintext write exceeds the record bound",
                    ));
                }
                if self.pending_write.is_some() {
                    return Err(TlsError::new(
                        FailureCode::WantWrite,
                        "TLS write retry is still pending",
                    ));
                }
                self.pending_write = Some(PendingWrite { bytes, offset: 0 });
            }
            TlsEvent::TransportEof => {
                self.transport_eof = true;
                ErrorQueue::clear();
                let result = unsafe { ffi::BIO_shutdown_wr(self.transport_bio.ptr()) };
                let errors = ErrorQueue::capture();
                if result != 1 {
                    return Err(TlsError::native("unable to mark TLS transport EOF", errors));
                }
            }
            TlsEvent::ShutdownWrite => {
                if !matches!(self.state, ConnectionState::Open | ConnectionState::WriteClosed) {
                    return Err(TlsError::new(
                        FailureCode::InvalidArgument,
                        "TLS write shutdown is not valid in this state",
                    ));
                }
                self.state = ConnectionState::ClosingWrite;
            }
        }
        Ok(())
    }

    fn feed_ciphertext(&mut self, bytes: &[u8]) -> Result<usize, TlsError> {
        if bytes.is_empty() {
            return Ok(0);
        }
        let capacity = unsafe { ffi::BIO_ctrl_get_write_guarantee(self.transport_bio.ptr()) };
        let length = bytes.len().min(capacity).min(OUTPUT_BATCH);
        if length == 0 {
            return Ok(0);
        }
        ErrorQueue::clear();
        let written = unsafe {
            ffi::BIO_write(
                self.transport_bio.ptr(),
                bytes.as_ptr().cast::<c_void>(),
                i32::try_from(length).map_err(|_| {
                    TlsError::new(FailureCode::InvalidArgument, "ciphertext length overflow")
                })?,
            )
        };
        let errors = ErrorQueue::capture();
        if written < 0 {
            return Err(TlsError::native("unable to feed TLS ciphertext", errors));
        }
        Ok(written as usize)
    }

    fn pump(
        &mut self,
        output: &mut StepOutput,
        max_ciphertext: usize,
        max_plaintext: usize,
    ) -> Result<DriverWait, TlsError> {
        let mut wait = DriverWait::Read;
        for _ in 0..MAX_PUMP_OPERATIONS {
            let before = self.progress_marker(output);
            self.drain_ciphertext(output, max_ciphertext)?;
            if output.ciphertext.len() >= max_ciphertext {
                return Ok(DriverWait::Write);
            }
            let operation = match self.state {
                ConnectionState::Handshaking => self.handshake()?,
                ConnectionState::Open => self.open_step(output, max_plaintext)?,
                ConnectionState::ClosingWrite => self.shutdown(output)?,
                ConnectionState::VerifyingIdentity => return Ok(DriverWait::Read),
                ConnectionState::WriteClosed | ConnectionState::ReadClosed => {
                    self.read_closed_step(output, max_plaintext)?
                }
                ConnectionState::Failed => return Err(TlsError::new(FailureCode::Closed, "TLS connection failed")),
                ConnectionState::Closed => return Ok(DriverWait::Closed),
            };
            wait = operation;
            self.drain_ciphertext(output, max_ciphertext)?;
            if self.progress_marker(output) == before {
                break;
            }
        }
        if self.state == ConnectionState::Closed {
            return Ok(DriverWait::Closed);
        }
        if output.committed_plaintext > 0 || !output.plaintext.is_empty() || !output.ciphertext.is_empty() {
            return Ok(DriverWait::Progress);
        }
        Ok(wait)
    }

    fn progress_marker(&self, output: &StepOutput) -> (usize, usize, usize, ConnectionState) {
        (
            output.ciphertext.len() + output.plaintext.len(),
            output.committed_plaintext,
            output.accepted_ciphertext,
            self.state,
        )
    }

    fn drain_ciphertext(&mut self, output: &mut StepOutput, allowance: usize) -> Result<(), TlsError> {
        let pending = unsafe { ffi::BIO_ctrl_pending(self.transport_bio.0.as_ptr()) };
        if pending == 0 || output.ciphertext.len() >= allowance {
            return Ok(());
        }
        let length = pending.min(allowance - output.ciphertext.len()).min(OUTPUT_BATCH);
        let start = output.ciphertext.len();
        output.ciphertext.resize(start + length, 0);
        ErrorQueue::clear();
        let read = unsafe {
            ffi::BIO_read(
                self.transport_bio.ptr(),
                output.ciphertext[start..].as_mut_ptr().cast::<c_void>(),
                i32::try_from(length).map_err(|_| {
                    TlsError::new(FailureCode::InvalidArgument, "ciphertext allowance overflow")
                })?,
            )
        };
        let errors = ErrorQueue::capture();
        if read < 0 {
            output.ciphertext.truncate(start);
            return Err(TlsError::native("unable to drain TLS ciphertext", errors));
        }
        output.ciphertext.truncate(start + read as usize);
        Ok(())
    }

    fn handshake(&mut self) -> Result<DriverWait, TlsError> {
        ErrorQueue::clear();
        let result = unsafe { ffi::SSL_do_handshake(self.ssl.ptr.as_ptr()) };
        let ssl_error = unsafe { ffi::SSL_get_error(self.ssl.ptr.as_ptr(), result) };
        let errors = ErrorQueue::capture();
        if result == 1 {
            self.state = if self.verify_peer {
                ConnectionState::VerifyingIdentity
            } else {
                ConnectionState::Open
            };
            return Ok(DriverWait::Progress);
        }
        match ssl_error {
            ffi::SSL_ERROR_WANT_READ => Ok(DriverWait::Read),
            ffi::SSL_ERROR_WANT_WRITE => Ok(DriverWait::Write),
            _ => {
                if self.transport_eof {
                    Err(TlsError::new(FailureCode::Truncated, "TLS handshake ended at transport EOF"))
                } else {
                    Err(TlsError::native("TLS handshake failed", errors))
                }
            }
        }
    }

    fn open_step(&mut self, output: &mut StepOutput, max_plaintext: usize) -> Result<DriverWait, TlsError> {
        if self.pending_write.is_some() {
            return self.write_plaintext(output);
        }
        if !self.read_requested || max_plaintext == 0 {
            return Ok(DriverWait::Read);
        }
        self.read_requested = false;
        self.read_plaintext(output, max_plaintext)
    }

    fn write_plaintext(&mut self, output: &mut StepOutput) -> Result<DriverWait, TlsError> {
        let Some(pending) = self.pending_write.as_mut() else {
            return Ok(DriverWait::Read);
        };
        let remaining = &pending.bytes[pending.offset..];
        ErrorQueue::clear();
        let result = unsafe {
            ffi::SSL_write(
                self.ssl.ptr.as_ptr(),
                remaining.as_ptr().cast::<c_void>(),
                i32::try_from(remaining.len()).map_err(|_| {
                    TlsError::new(FailureCode::InvalidArgument, "plaintext length overflow")
                })?,
            )
        };
        let ssl_error = unsafe { ffi::SSL_get_error(self.ssl.ptr.as_ptr(), result) };
        let errors = ErrorQueue::capture();
        if result > 0 {
            let committed = result as usize;
            pending.offset += committed;
            output.committed_plaintext += committed;
            if pending.offset == pending.bytes.len() {
                self.pending_write = None;
            }
            return Ok(DriverWait::Progress);
        }
        match ssl_error {
            ffi::SSL_ERROR_WANT_READ => Ok(DriverWait::Read),
            ffi::SSL_ERROR_WANT_WRITE => Ok(DriverWait::Write),
            _ => Err(TlsError::native("TLS plaintext write failed", errors)),
        }
    }

    fn read_plaintext(&mut self, output: &mut StepOutput, allowance: usize) -> Result<DriverWait, TlsError> {
        let length = allowance.min(MAX_PLAINTEXT);
        let mut bytes = vec![0; length];
        ErrorQueue::clear();
        let result = unsafe {
            ffi::SSL_read(
                self.ssl.ptr.as_ptr(),
                bytes.as_mut_ptr().cast::<c_void>(),
                i32::try_from(length).map_err(|_| {
                    TlsError::new(FailureCode::InvalidArgument, "plaintext allowance overflow")
                })?,
            )
        };
        let ssl_error = unsafe { ffi::SSL_get_error(self.ssl.ptr.as_ptr(), result) };
        let errors = ErrorQueue::capture();
        if result > 0 {
            bytes.truncate(result as usize);
            output.plaintext.extend(bytes);
            return Ok(DriverWait::Progress);
        }
        match ssl_error {
            ffi::SSL_ERROR_WANT_READ => {
                if self.transport_eof {
                    Err(TlsError::new(FailureCode::Truncated, "TLS transport closed without close-notify"))
                } else {
                    Ok(DriverWait::Read)
                }
            }
            ffi::SSL_ERROR_ZERO_RETURN => {
                self.state = match self.state {
                    ConnectionState::WriteClosed => ConnectionState::Closed,
                    _ => ConnectionState::ReadClosed,
                };
                Ok(DriverWait::Closed)
            }
            _ => Err(TlsError::native("TLS plaintext read failed", errors)),
        }
    }

    fn read_closed_step(&mut self, output: &mut StepOutput, allowance: usize) -> Result<DriverWait, TlsError> {
        if self.state == ConnectionState::WriteClosed {
            return Ok(DriverWait::Closed);
        }
        self.read_requested = true;
        self.read_plaintext(output, allowance)
    }

    fn shutdown(&mut self, output: &mut StepOutput) -> Result<DriverWait, TlsError> {
        ErrorQueue::clear();
        let result = unsafe { ffi::SSL_shutdown(self.ssl.ptr.as_ptr()) };
        let ssl_error = if result < 0 {
            unsafe { ffi::SSL_get_error(self.ssl.ptr.as_ptr(), result) }
        } else {
            ffi::SSL_ERROR_NONE
        };
        let errors = ErrorQueue::capture();
        if result == 1 {
            self.state = ConnectionState::WriteClosed;
            output.shutdown_write = true;
            return Ok(DriverWait::Progress);
        }
        if result == 0 || ssl_error == ffi::SSL_ERROR_WANT_READ {
            return Ok(DriverWait::Read);
        }
        if ssl_error == ffi::SSL_ERROR_WANT_WRITE {
            return Ok(DriverWait::Write);
        }
        Err(TlsError::native("TLS shutdown failed", errors))
    }

    fn verification_required(&self) -> Option<PeerReport> {
        (self.state == ConnectionState::VerifyingIdentity)
            .then(|| self.peer_report().ok())
            .flatten()
    }

    fn peer_report(&self) -> Result<PeerReport, TlsError> {
        let verify_result = unsafe { ffi::SSL_get_verify_result(self.ssl.ptr.as_ptr()) };
        let certificate = unsafe { ffi::SSL_get_peer_certificate(self.ssl.ptr.as_ptr()) };
        let certificate = NonNull::new(certificate)
            .map(Certificate)
            .ok_or_else(|| TlsError::new(FailureCode::Verification, "TLS peer sent no certificate"))?;
        let mut output = ptr::null_mut();
        ErrorQueue::clear();
        let length = unsafe { x509::i2d_X509(certificate.0.as_ptr(), &mut output) };
        let errors = ErrorQueue::capture();
        if length <= 0 || output.is_null() {
            return Err(TlsError::native("unable to copy TLS peer certificate", errors));
        }
        let bytes = unsafe { std::slice::from_raw_parts(output, length as usize) }.to_vec();
        unsafe { x509::OPENSSL_free(output.cast()) };
        Ok(PeerReport {
            verified: verify_result == 0,
            verify_result,
            certificate_der: bytes,
        })
    }

    fn failed(&mut self, output: StepOutput, error: TlsError) -> StepResult {
        self.state = ConnectionState::Failed;
        StepResult::Failed { output, error }
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.state = ConnectionState::Closed;
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DriverWait {
    Progress,
    Read,
    Write,
    Closed,
}

fn configure_connection(ssl: *mut ffi::Ssl, options: &ConnectionOptions) -> Result<(), TlsError> {
    if let Some(name) = &options.server_name {
        let name = CString::new(name.as_bytes()).map_err(|_| {
            TlsError::new(FailureCode::InvalidArgument, "TLS server name contains NUL")
        })?;
        ErrorQueue::clear();
        let result = unsafe { ffi::SSL_set_tlsext_host_name(ssl, name.as_ptr()) };
        let errors = ErrorQueue::capture();
        if result != 1 {
            return Err(TlsError::native("unable to configure TLS SNI", errors));
        }
    }
    let encoded = encode_alpn(&options.alpn)?;
    if !encoded.is_empty() {
        ErrorQueue::clear();
        let result = unsafe { ffi::SSL_set_alpn_protos(ssl, encoded.as_ptr(), encoded.len()) };
        let errors = ErrorQueue::capture();
        if result != 0 {
            return Err(TlsError::native("unable to configure TLS ALPN", errors));
        }
    }
    Ok(())
}

fn encode_alpn(protocols: &[Vec<u8>]) -> Result<Vec<u8>, TlsError> {
    let mut output = Vec::new();
    for protocol in protocols {
        if protocol.is_empty() || protocol.len() > u8::MAX as usize {
            return Err(TlsError::new(
                FailureCode::InvalidArgument,
                "TLS ALPN protocol length is outside 1..=255",
            ));
        }
        output.push(protocol.len() as u8);
        output.extend_from_slice(protocol);
    }
    if output.len() > u16::MAX as usize {
        return Err(TlsError::new(FailureCode::InvalidArgument, "TLS ALPN list is too large"));
    }
    Ok(output)
}

fn c_string(pointer: *const std::ffi::c_char) -> Result<String, TlsError> {
    if pointer.is_null() {
        return Ok(String::new());
    }
    Ok(CStr::from_bytes_until_nul(unsafe { CStr::from_ptr(pointer) }.to_bytes())
        .map_err(|_| TlsError::new(FailureCode::Native, "invalid BoringSSL string"))?
        .to_string_lossy()
        .into_owned())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ContextId(u64);

impl ContextId {
    pub fn raw(self) -> u64 {
        self.0
    }

    pub fn from_raw(raw: u64) -> Result<Self, TlsError> {
        decode_id(raw).map(Self)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ConnectionId(u64);

impl ConnectionId {
    pub fn raw(self) -> u64 {
        self.0
    }

    pub fn from_raw(raw: u64) -> Result<Self, TlsError> {
        decode_id(raw).map(Self)
    }
}

fn decode_id(raw: u64) -> Result<u64, TlsError> {
    let index = raw as u32;
    let generation = raw >> 32;
    if raw > MAX_SAFE_INTEGER || index == 0 || generation == 0 {
        return Err(TlsError::new(FailureCode::InvalidHandle, "invalid TLS handle"));
    }
    Ok(raw)
}

struct Slot<T> {
    generation: u32,
    value: Option<T>,
    reusable: bool,
}

struct Slots<T> {
    slots: Vec<Slot<T>>,
    free: VecDeque<u32>,
}

impl<T> Default for Slots<T> {
    fn default() -> Self {
        Self {
            slots: Vec::new(),
            free: VecDeque::new(),
        }
    }
}

impl<T> Slots<T> {
    fn insert(&mut self, value: T) -> Result<(u32, u32), TlsError> {
        while let Some(index) = self.free.pop_front() {
            let slot = &mut self.slots[index as usize];
            if !slot.reusable || slot.value.is_some() {
                continue;
            }
            slot.value = Some(value);
            return Ok((index, slot.generation));
        }
        let index = u32::try_from(self.slots.len())
            .map_err(|_| TlsError::new(FailureCode::InvalidHandle, "TLS handle table is full"))?;
        let generation = 1;
        if encode_id(index, generation).is_none() {
            return Err(TlsError::new(FailureCode::InvalidHandle, "TLS handle exceeds safe integer range"));
        }
        self.slots.push(Slot {
            generation,
            value: Some(value),
            reusable: true,
        });
        Ok((index, generation))
    }

    fn get(&self, raw: u64) -> Result<&T, TlsError> {
        let (index, generation) = split_id(raw)?;
        let slot = self
            .slots
            .get(index as usize)
            .ok_or_else(|| TlsError::new(FailureCode::InvalidHandle, "unknown TLS handle"))?;
        if slot.generation != generation {
            return Err(TlsError::new(FailureCode::StaleHandle, "stale TLS handle"));
        }
        slot.value
            .as_ref()
            .ok_or_else(|| TlsError::new(FailureCode::StaleHandle, "released TLS handle"))
    }

    fn get_mut(&mut self, raw: u64) -> Result<&mut T, TlsError> {
        let (index, generation) = split_id(raw)?;
        let slot = self
            .slots
            .get_mut(index as usize)
            .ok_or_else(|| TlsError::new(FailureCode::InvalidHandle, "unknown TLS handle"))?;
        if slot.generation != generation {
            return Err(TlsError::new(FailureCode::StaleHandle, "stale TLS handle"));
        }
        slot.value
            .as_mut()
            .ok_or_else(|| TlsError::new(FailureCode::StaleHandle, "released TLS handle"))
    }

    fn remove(&mut self, raw: u64) -> Result<bool, TlsError> {
        let (index, generation) = split_id(raw)?;
        let Some(slot) = self.slots.get_mut(index as usize) else {
            return Ok(false);
        };
        if slot.generation != generation || slot.value.is_none() {
            return Ok(false);
        }
        slot.value = None;
        if slot.generation == u32::MAX {
            slot.reusable = false;
            return Ok(true);
        }
        slot.generation += 1;
        self.free.push_back(index);
        Ok(true)
    }
}

fn split_id(raw: u64) -> Result<(u32, u32), TlsError> {
    decode_id(raw)?;
    Ok((raw as u32 - 1, (raw >> 32) as u32))
}

fn encode_id(index: u32, generation: u32) -> Option<u64> {
    let raw = (u64::from(generation) << 32) | u64::from(index + 1);
    (raw <= MAX_SAFE_INTEGER).then_some(raw)
}

pub struct TlsRegistry {
    contexts: Slots<Context>,
    connections: Slots<Connection>,
    extra: ExtraCaSnapshot,
}

impl Default for TlsRegistry {
    fn default() -> Self {
        Self {
            contexts: Slots::default(),
            connections: Slots::default(),
            extra: ExtraCaSnapshot::from_environment(),
        }
    }
}

impl TlsRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn extra_ca_snapshot(&self) -> &ExtraCaSnapshot {
        &self.extra
    }

    pub fn create_context(&mut self, config: ContextConfig) -> Result<ContextId, TlsError> {
        let context = Context::new(config, &self.extra)?;
        let (index, generation) = self.contexts.insert(context)?;
        let raw = encode_id(index, generation)
            .ok_or_else(|| TlsError::new(FailureCode::InvalidHandle, "TLS handle exceeds safe integer range"))?;
        Ok(ContextId(raw))
    }

    pub fn create_connection(
        &mut self,
        context: ContextId,
        options: ConnectionOptions,
    ) -> Result<ConnectionId, TlsError> {
        let context = self.contexts.get(context.raw())?.clone();
        let connection = Connection::new(&context, options)?;
        let (index, generation) = self.connections.insert(connection)?;
        let raw = encode_id(index, generation)
            .ok_or_else(|| TlsError::new(FailureCode::InvalidHandle, "TLS handle exceeds safe integer range"))?;
        Ok(ConnectionId(raw))
    }

    pub fn step(
        &mut self,
        connection: ConnectionId,
        event: TlsEvent,
        max_ciphertext: usize,
        max_plaintext: usize,
    ) -> Result<StepResult, TlsError> {
        Ok(self
            .connections
            .get_mut(connection.raw())?
            .step(event, max_ciphertext, max_plaintext))
    }

    pub fn accept_identity(&mut self, connection: ConnectionId, accepted: bool) -> Result<(), TlsError> {
        self.connections.get_mut(connection.raw())?.accept_identity(accepted)
    }

    pub fn inspect(&self, connection: ConnectionId) -> Result<TlsInspection, TlsError> {
        self.connections.get(connection.raw())?.inspect()
    }

    pub fn release_connection(&mut self, connection: ConnectionId) -> Result<bool, TlsError> {
        self.connections.remove(connection.raw())
    }

    pub fn release_context(&mut self, context: ContextId) -> Result<bool, TlsError> {
        self.contexts.remove(context.raw())
    }

    #[cfg(test)]
    fn counts(&self) -> (usize, usize) {
        (
            self.contexts.slots.iter().filter(|slot| slot.value.is_some()).count(),
            self.connections.slots.iter().filter(|slot| slot.value.is_some()).count(),
        )
    }
}

pub type SharedRegistry = Rc<RefCell<TlsRegistry>>;

#[cfg(test)]
#[path = "tls/tests.rs"]
mod tests;
