//! Pinned trust material and bounded DER/PEM framing.

pub const ROOTS: &[u8] = include_bytes!("../../data/tls-roots.der");
pub const ROOT_COUNT: usize = 121;
pub const ROOT_BYTES: usize = 129_635;
pub const ROOT_SHA256: &str = "9c211f519356eff61365ff890856135b1b8ee298775b144ce6089782ae603f90";
pub const MAX_CERTIFICATE_BYTES: usize = 256 * 1024;
pub const MAX_CHAIN_DEPTH: usize = 16;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DerSlice<'a> {
    pub bytes: &'a [u8],
}

/// Return one complete DER SEQUENCE from the front of `input`.
///
/// The root bundle is a concatenation of DER certificates. Rejecting
/// indefinite lengths and non-minimal long forms keeps framing bounded and
/// prevents a malformed bundle from turning into a parser loop.
pub fn take_der(input: &[u8]) -> Result<DerSlice<'_>, &'static str> {
    if input.len() < 2 || input[0] != 0x30 {
        return Err("certificate is not a DER SEQUENCE");
    }
    let (header, body) = der_length(&input[1..])?;
    let total = 1usize
        .checked_add(header)
        .and_then(|n| n.checked_add(body))
        .ok_or("certificate length overflow")?;
    if total > input.len() || total > MAX_CERTIFICATE_BYTES {
        return Err("certificate exceeds the bounded DER input");
    }
    Ok(DerSlice { bytes: &input[..total] })
}

fn der_length(input: &[u8]) -> Result<(usize, usize), &'static str> {
    let first = *input.first().ok_or("missing DER length")?;
    if first < 0x80 {
        return Ok((1, usize::from(first)));
    }
    let count = usize::from(first & 0x7f);
    if count == 0 || count > std::mem::size_of::<usize>() || input.len() < count + 1 {
        return Err("invalid DER length");
    }
    if input[1] == 0 {
        return Err("non-minimal DER length");
    }
    let mut value = 0usize;
    for byte in &input[1..=count] {
        value = value
            .checked_shl(8)
            .and_then(|n| n.checked_add(usize::from(*byte)))
            .ok_or("DER length overflow")?;
    }
    if value < 0x80 {
        return Err("non-minimal DER length");
    }
    Ok((count + 1, value))
}

pub fn bundled() -> Result<Vec<DerSlice<'static>>, &'static str> {
    if ROOTS.len() != ROOT_BYTES {
        return Err("pinned TLS root byte count changed");
    }
    let mut rest = ROOTS;
    let mut roots = Vec::with_capacity(ROOT_COUNT);
    while !rest.is_empty() {
        let cert = take_der(rest)?;
        roots.push(cert);
        rest = &rest[cert.bytes.len()..];
        if roots.len() > ROOT_COUNT {
            return Err("pinned TLS root count exceeded");
        }
    }
    if roots.len() != ROOT_COUNT {
        return Err("pinned TLS root count changed");
    }
    Ok(roots)
}

/// Split a PEM or concatenated DER trust input without accepting arbitrary
/// text. The returned vectors own decoded PEM bytes; DER slices borrow input.
pub fn certificates(input: &[u8]) -> Result<Vec<Vec<u8>>, &'static str> {
    if input.is_empty() {
        return Ok(Vec::new());
    }
    if input.windows(b"-----BEGIN CERTIFICATE-----".len())
        .any(|window| window == b"-----BEGIN CERTIFICATE-----")
    {
        return pem_certificates(input);
    }
    let mut rest = input;
    let mut output = Vec::new();
    while !rest.is_empty() {
        let cert = take_der(rest)?;
        output.push(cert.bytes.to_vec());
        rest = &rest[cert.bytes.len()..];
        if output.len() > ROOT_COUNT.max(MAX_CHAIN_DEPTH) {
            return Err("too many certificates");
        }
    }
    Ok(output)
}

fn pem_certificates(input: &[u8]) -> Result<Vec<Vec<u8>>, &'static str> {
    let text = std::str::from_utf8(input).map_err(|_| "PEM is not UTF-8")?;
    let begin = "-----BEGIN CERTIFICATE-----";
    let end = "-----END CERTIFICATE-----";
    let mut rest = text;
    let mut output = Vec::new();
    while let Some(start) = rest.find(begin) {
        rest = &rest[start + begin.len()..];
        let finish = rest.find(end).ok_or("unterminated certificate PEM")?;
        let encoded: String = rest[..finish]
            .chars()
            .filter(|character| !character.is_ascii_whitespace())
            .collect();
        let decoded = crate::encoding::base64_decode(&encoded);
        if decoded.is_empty() || crate::encoding::base64_encode(&decoded, false) != encoded {
            return Err("invalid certificate PEM encoding");
        }
        let cert = take_der(&decoded)?;
        if cert.bytes.len() != decoded.len() {
            return Err("trailing bytes after certificate PEM");
        }
        output.push(decoded);
        if output.len() > MAX_CHAIN_DEPTH {
            return Err("certificate chain exceeds the bounded depth");
        }
        rest = &rest[finish + end.len()..];
    }
    if output.is_empty() || rest.trim().is_empty() {
        return Ok(output);
    }
    Err("unexpected text outside certificate PEM")
}

#[cfg(test)]
mod tests {
    use super::{ROOT_BYTES, ROOT_COUNT, ROOTS, bundled, take_der};

    #[test]
    fn pinned_bundle_has_exact_shape() {
        let roots = bundled().expect("pinned roots");
        assert_eq!(roots.len(), ROOT_COUNT);
        assert_eq!(ROOTS.len(), ROOT_BYTES);
        assert!(roots.iter().all(|root| root.bytes.starts_with(&[0x30])));
    }

    #[test]
    fn der_framing_rejects_truncation_and_indefinite_lengths() {
        assert!(take_der(&[0x30, 0x80]).is_err());
        assert!(take_der(&[0x30, 0x82, 0x01]).is_err());
        assert!(take_der(&[0x30, 0x01, 0x00]).is_ok());
        assert!(take_der(&[0x30, 0x81, 0x01, 0x00]).is_ok());
    }
}
