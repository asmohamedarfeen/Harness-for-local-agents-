//! Sovereignty enforcement primitives for LocalCodex (`lc-sovereignty`).
//!
//! Provides pure-Rust FIPS 180-4 SHA-256 hashing, strict local-only URL validation,
//! and zero-egress accounting without external crate dependencies.

use lc_core::LcError;

/// Default allowlist of local/on-premise hostnames permitted under zero-egress policy.
pub const DEFAULT_ALLOWED_HOSTS: &[&str] = &[
    "127.0.0.1",
    "localhost",
    "host.docker.internal",
    "vllm-text",
    "vllm-vl",
    "ocr-gpu",
    "postgres",
    "::1",
];

/// FIPS 180-4 SHA-256 initial hash values.
const SHA256_INIT: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

/// FIPS 180-4 SHA-256 round constants.
const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/// Computes the FIPS 180-4 SHA-256 digest of `data`.
pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut state = SHA256_INIT;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(data.len() + 9 + (64 - ((data.len() + 9) % 64)) % 64);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for block in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            let offset = i * 4;
            w[i] = u32::from_be_bytes([
                block[offset],
                block[offset + 1],
                block[offset + 2],
                block[offset + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let mut a = state[0];
        let mut b = state[1];
        let mut c = state[2];
        let mut d = state[3];
        let mut e = state[4];
        let mut f = state[5];
        let mut g = state[6];
        let mut h = state[7];

        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    let mut out = [0u8; 32];
    for (idx, word) in state.iter().enumerate() {
        let bytes = word.to_be_bytes();
        out[idx * 4..idx * 4 + 4].copy_from_slice(&bytes);
    }
    out
}

/// Computes the lowercase 64-character hexadecimal SHA-256 digest of `data`.
pub fn sha256_hex(data: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = sha256(data);
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

/// Validates that `url` uses an approved scheme and targets an allowed local host.
///
/// Rejects:
/// - Schemes other than `http://`, `https://`, `ws://`, and `wss://`.
/// - Authority segments containing `@` (prevents `http://127.0.0.1@evil.com` bypasses).
/// - Malformed bracketed IPv6 hosts or invalid port suffixes.
/// - Any host not matched case-insensitively in `allowed_hosts`.
pub fn validate_local_url(url: &str, allowed_hosts: &[&str]) -> Result<(), LcError> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();

    let rest = if lower.starts_with("http://") {
        &trimmed[7..]
    } else if lower.starts_with("https://") {
        &trimmed[8..]
    } else if lower.starts_with("ws://") {
        &trimmed[5..]
    } else if lower.starts_with("wss://") {
        &trimmed[6..]
    } else {
        return Err(LcError::SovereigntyViolation(format!(
            "disallowed URL scheme in '{trimmed}'"
        )));
    };

    let authority_end = rest
        .find(|c| c == '/' || c == '?' || c == '#')
        .unwrap_or(rest.len());
    let authority = &rest[..authority_end];

    if authority.is_empty() {
        return Err(LcError::SovereigntyViolation(format!(
            "missing host in URL '{trimmed}'"
        )));
    }

    if authority.contains('@') {
        return Err(LcError::SovereigntyViolation(format!(
            "userinfo '@' is forbidden in URL authority: '{trimmed}'"
        )));
    }

    let host = if let Some(after_open) = authority.strip_prefix('[') {
        let close_idx = after_open.find(']').ok_or_else(|| {
            LcError::SovereigntyViolation(format!("unclosed IPv6 bracket in URL '{trimmed}'"))
        })?;
        let ipv6_host = &after_open[..close_idx];
        let remainder = &after_open[close_idx + 1..];
        if !remainder.is_empty() {
            let port_str = remainder.strip_prefix(':').ok_or_else(|| {
                LcError::SovereigntyViolation(format!("invalid IPv6 authority in URL '{trimmed}'"))
            })?;
            validate_port(port_str, trimmed)?;
        }
        ipv6_host
    } else if let Some((h, port_str)) = authority.split_once(':') {
        if port_str.contains(':') {
            return Err(LcError::SovereigntyViolation(format!(
                "unbracketed IPv6 host in URL '{trimmed}'"
            )));
        }
        validate_port(port_str, trimmed)?;
        h
    } else {
        authority
    };

    if host.is_empty() {
        return Err(LcError::SovereigntyViolation(format!(
            "empty host in URL '{trimmed}'"
        )));
    }

    let host_allowed = allowed_hosts
        .iter()
        .any(|allowed| allowed.eq_ignore_ascii_case(host));

    if !host_allowed {
        return Err(LcError::SovereigntyViolation(format!(
            "host '{host}' is not in the local allowlist"
        )));
    }

    Ok(())
}

fn validate_port(port_str: &str, full_url: &str) -> Result<(), LcError> {
    if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return Err(LcError::SovereigntyViolation(format!(
            "invalid port '{port_str}' in URL '{full_url}'"
        )));
    }
    port_str.parse::<u16>().map_err(|_| {
        LcError::SovereigntyViolation(format!("port out of range '{port_str}' in URL '{full_url}'"))
    })?;
    Ok(())
}

/// Tracks allowed local calls, blocked egress attempts, and external calls.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct EgressCounter {
    allowed_local_calls: u64,
    blocked_attempts: u64,
    external_calls: u64,
}

impl EgressCounter {
    /// Creates a zero-initialized [`EgressCounter`].
    pub fn new() -> Self {
        Self::default()
    }

    /// Increments the allowed local call counter.
    pub fn record_local_allowed(&mut self) {
        self.allowed_local_calls += 1;
    }

    /// Increments the blocked outbound attempt counter.
    pub fn record_blocked(&mut self) {
        self.blocked_attempts += 1;
    }

    /// Increments the observed external call counter.
    pub fn record_external(&mut self) {
        self.external_calls += 1;
    }

    /// Returns the number of allowed local calls recorded.
    pub fn allowed_local_calls(&self) -> u64 {
        self.allowed_local_calls
    }

    /// Returns the number of blocked outbound attempts recorded.
    pub fn blocked_attempts(&self) -> u64 {
        self.blocked_attempts
    }

    /// Returns the number of external calls recorded.
    pub fn external_calls(&self) -> u64 {
        self.external_calls
    }

    /// Fails with [`LcError::SovereigntyViolation`] if any external call was observed.
    pub fn assert_zero_egress(&self) -> Result<(), LcError> {
        if self.external_calls > 0 {
            return Err(LcError::SovereigntyViolation(format!(
                "zero-egress invariant violated: {} external call(s) observed",
                self.external_calls
            )));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sha256_nist_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        assert_eq!(sha256(b"abc").len(), 32);
    }

    #[test]
    fn test_validate_local_url_allowed() {
        let allowed = [
            "http://127.0.0.1:11434/api/generate",
            "https://localhost/health?ok=1",
            "ws://LOCALHOST:8000/ws/tasks",
            "wss://vllm-text:8001/stream",
            "http://[::1]:11434/v1/chat/completions",
            "http://[::1]/status",
            "http://host.docker.internal:5432/db",
            "http://postgres:5432",
        ];
        for url in allowed {
            assert!(
                validate_local_url(url, DEFAULT_ALLOWED_HOSTS).is_ok(),
                "expected allowed URL: {url}"
            );
        }
    }

    #[test]
    fn test_validate_local_url_blocked() {
        let blocked = [
            "ftp://127.0.0.1/file",
            "file:///etc/passwd",
            "http://example.com/api",
            "http://127.0.0.1@evil.com/path",
            "https://user:pass@localhost/path",
            "http://[::1]:notaport/v1",
            "http://[::1/v1",
            "http://::1:8080/v1",
            "http:///only-path",
            "http://localhost:99999/v1",
        ];
        for url in blocked {
            assert!(
                matches!(
                    validate_local_url(url, DEFAULT_ALLOWED_HOSTS),
                    Err(LcError::SovereigntyViolation(_))
                ),
                "expected blocked URL: {url}"
            );
        }
    }

    #[test]
    fn test_egress_counter() {
        let mut counter = EgressCounter::new();
        assert_eq!(counter.allowed_local_calls(), 0);
        assert_eq!(counter.blocked_attempts(), 0);
        assert_eq!(counter.external_calls(), 0);
        assert!(counter.assert_zero_egress().is_ok());

        counter.record_local_allowed();
        counter.record_local_allowed();
        counter.record_blocked();
        assert_eq!(counter.allowed_local_calls(), 2);
        assert_eq!(counter.blocked_attempts(), 1);
        assert_eq!(counter.external_calls(), 0);
        assert!(counter.assert_zero_egress().is_ok());

        counter.record_external();
        assert_eq!(counter.external_calls(), 1);
        assert!(matches!(
            counter.assert_zero_egress(),
            Err(LcError::SovereigntyViolation(_))
        ));
    }
}
