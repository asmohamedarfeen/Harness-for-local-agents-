//! Pure-Rust HS256 JWT authentication and RFC 2104 HMAC-SHA256 helpers.
//!
//! Built strictly on Rust `std` plus `lc-core`, `lc-policy`, and `lc-sovereignty`.

use lc_core::{escape_json, LcError};
use lc_policy::Role;
use lc_sovereignty::sha256;

/// SHA-256 internal block size in bytes (FIPS 180-4 / RFC 2104).
const HMAC_BLOCK_SIZE: usize = 64;

/// JWT header emitted for all HS256 tokens.
const JWT_HEADER_JSON: &str = "{\"alg\":\"HS256\",\"typ\":\"JWT\"}";

/// Claims encoded in a LocalCodex HS256 JWT.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JwtClaims {
    pub sub: String,
    pub role: Role,
    pub exp_unix_s: u64,
}

/// Computes the RFC 2104 HMAC-SHA256 digest of `msg` under `key`.
pub fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    let mut key_block = [0u8; HMAC_BLOCK_SIZE];
    if key.len() > HMAC_BLOCK_SIZE {
        let hashed = sha256(key);
        key_block[..hashed.len()].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut inner = Vec::with_capacity(HMAC_BLOCK_SIZE + msg.len());
    for byte in key_block {
        inner.push(byte ^ 0x36);
    }
    inner.extend_from_slice(msg);
    let inner_hash = sha256(&inner);

    let mut outer = Vec::with_capacity(HMAC_BLOCK_SIZE + inner_hash.len());
    for byte in key_block {
        outer.push(byte ^ 0x5c);
    }
    outer.extend_from_slice(&inner_hash);
    sha256(&outer)
}

/// Compares two byte slices in constant time with respect to their contents.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Encodes `input` using URL-safe Base64 without padding (RFC 4648 Section 5).
pub fn base64url_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity((input.len() * 4 + 2) / 3);
    let mut i = 0;
    while i < input.len() {
        let b0 = input[i];
        let b1 = if i + 1 < input.len() { input[i + 1] } else { 0 };
        let b2 = if i + 2 < input.len() { input[i + 2] } else { 0 };

        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if i + 1 < input.len() {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        }
        if i + 2 < input.len() {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        }
        i += 3;
    }
    out
}

fn b64url_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'-' => Some(62),
        b'_' => Some(63),
        _ => None,
    }
}

/// Decodes an unpadded URL-safe Base64 string (RFC 4648 Section 5).
pub fn base64url_decode(input: &str) -> Result<Vec<u8>, LcError> {
    let bytes = input.as_bytes();
    if bytes.len() % 4 == 1 {
        return Err(LcError::InvalidInput("invalid base64url length".into()));
    }

    let mut out = Vec::with_capacity((bytes.len() * 3) / 4);
    let mut i = 0;
    while i < bytes.len() {
        let remaining = bytes.len() - i;
        let v0 = b64url_val(bytes[i])
            .ok_or_else(|| LcError::InvalidInput("invalid base64url character".into()))?;
        let v1 = b64url_val(bytes[i + 1])
            .ok_or_else(|| LcError::InvalidInput("invalid base64url character".into()))?;

        out.push((v0 << 2) | (v1 >> 4));
        if remaining >= 3 {
            let v2 = b64url_val(bytes[i + 2])
                .ok_or_else(|| LcError::InvalidInput("invalid base64url character".into()))?;
            out.push(((v1 & 0x0f) << 4) | (v2 >> 2));
            if remaining >= 4 {
                let v3 = b64url_val(bytes[i + 3])
                    .ok_or_else(|| LcError::InvalidInput("invalid base64url character".into()))?;
                out.push(((v2 & 0x03) << 6) | v3);
            }
        }
        i += 4;
    }

    Ok(out)
}

/// Encodes raw bytes to standard Base64 with `=` padding.
pub fn base64_encode_standard(input: &[u8]) -> String {
    const TABLE: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((input.len() + 2) / 3 * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = if chunk.len() > 1 { u32::from(chunk[1]) } else { 0 };
        let b2 = if chunk.len() > 2 { u32::from(chunk[2]) } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Decodes standard Base64 (ignoring ASCII whitespace).
pub fn base64_decode_standard(input: &str) -> Result<Vec<u8>, LcError> {
    fn val(b: u8) -> Option<u32> {
        match b {
            b'A'..=b'Z' => Some(u32::from(b - b'A')),
            b'a'..=b'z' => Some(u32::from(b - b'a') + 26),
            b'0'..=b'9' => Some(u32::from(b - b'0') + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let clean: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace() && *b != b'=')
        .collect();
    let mut out = Vec::with_capacity(clean.len() * 3 / 4);
    let mut i = 0;
    while i < clean.len() {
        let a = val(clean[i]).ok_or_else(|| LcError::InvalidInput("invalid base64 char".into()))?;
        let b = if i + 1 < clean.len() {
            val(clean[i + 1]).ok_or_else(|| LcError::InvalidInput("invalid base64 char".into()))?
        } else {
            break;
        };
        out.push(((a << 2) | (b >> 4)) as u8);
        if i + 2 < clean.len() {
            let c = val(clean[i + 2])
                .ok_or_else(|| LcError::InvalidInput("invalid base64 char".into()))?;
            out.push((((b & 0x0F) << 4) | (c >> 2)) as u8);
            if i + 3 < clean.len() {
                let d = val(clean[i + 3])
                    .ok_or_else(|| LcError::InvalidInput("invalid base64 char".into()))?;
                out.push((((c & 0x03) << 6) | d) as u8);
            }
        }
        i += 4;
    }
    Ok(out)
}

/// Converts a [`Role`] to its canonical lowercase wire name.
pub fn role_to_str(role: Role) -> &'static str {
    match role {
        Role::Admin => "admin",
        Role::Engineer => "engineer",
        Role::Reviewer => "reviewer",
    }
}

/// Parses a canonical role name (`"admin"`, `"engineer"`, `"reviewer"`).
pub fn role_from_str(s: &str) -> Option<Role> {
    match s.trim() {
        "admin" => Some(Role::Admin),
        "engineer" => Some(Role::Engineer),
        "reviewer" => Some(Role::Reviewer),
        _ => None,
    }
}

/// Issues a signed HS256 JWT containing `claims`.
///
/// Fails closed with [`LcError::InvalidInput`] if `secret` or `claims.sub` is empty.
pub fn issue_jwt(claims: &JwtClaims, secret: &[u8]) -> Result<String, LcError> {
    if secret.is_empty() {
        return Err(LcError::InvalidInput("JWT secret must not be empty".into()));
    }
    if claims.sub.trim().is_empty() {
        return Err(LcError::InvalidInput("JWT subject must not be empty".into()));
    }

    let header_b64 = base64url_encode(JWT_HEADER_JSON.as_bytes());
    let payload_json = format!(
        "{{\"sub\":\"{}\",\"role\":\"{}\",\"exp\":{}}}",
        escape_json(&claims.sub),
        role_to_str(claims.role),
        claims.exp_unix_s
    );
    let payload_b64 = base64url_encode(payload_json.as_bytes());
    let signing_input = format!("{header_b64}.{payload_b64}");
    let sig = hmac_sha256(secret, signing_input.as_bytes());
    let sig_b64 = base64url_encode(&sig);

    Ok(format!("{signing_input}.{sig_b64}"))
}

/// Verifies an HS256 JWT signature (constant-time), checks expiry, and extracts claims.
pub fn verify_jwt(token: &str, secret: &[u8], now_unix_s: u64) -> Result<JwtClaims, LcError> {
    if secret.is_empty() {
        return Err(LcError::InvalidInput("JWT secret must not be empty".into()));
    }

    let mut parts = token.split('.');
    let header_b64 = parts
        .next()
        .ok_or_else(|| LcError::PolicyDenied("malformed JWT".into()))?;
    let payload_b64 = parts
        .next()
        .ok_or_else(|| LcError::PolicyDenied("malformed JWT".into()))?;
    let sig_b64 = parts
        .next()
        .ok_or_else(|| LcError::PolicyDenied("malformed JWT".into()))?;
    if parts.next().is_some() {
        return Err(LcError::PolicyDenied("malformed JWT".into()));
    }

    let signing_input = format!("{header_b64}.{payload_b64}");
    let expected_sig = hmac_sha256(secret, signing_input.as_bytes());
    let provided_sig = base64url_decode(sig_b64)
        .map_err(|_| LcError::PolicyDenied("invalid JWT signature encoding".into()))?;

    if !constant_time_eq(&expected_sig, &provided_sig) {
        return Err(LcError::PolicyDenied("invalid JWT signature".into()));
    }

    let header_bytes = base64url_decode(header_b64)
        .map_err(|_| LcError::PolicyDenied("invalid JWT header encoding".into()))?;
    let header_str = std::str::from_utf8(&header_bytes)
        .map_err(|_| LcError::PolicyDenied("invalid JWT header UTF-8".into()))?;
    let alg = extract_json_string(header_str, "alg")
        .ok_or_else(|| LcError::PolicyDenied("missing JWT alg".into()))?;
    if alg != "HS256" {
        return Err(LcError::PolicyDenied("unsupported JWT alg".into()));
    }

    let payload_bytes = base64url_decode(payload_b64)
        .map_err(|_| LcError::PolicyDenied("invalid JWT payload encoding".into()))?;
    let payload_str = std::str::from_utf8(&payload_bytes)
        .map_err(|_| LcError::PolicyDenied("invalid JWT payload UTF-8".into()))?;

    let sub = extract_json_string(payload_str, "sub")
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| LcError::PolicyDenied("missing JWT sub claim".into()))?;
    let role_str = extract_json_string(payload_str, "role")
        .ok_or_else(|| LcError::PolicyDenied("missing JWT role claim".into()))?;
    let role = role_from_str(&role_str)
        .ok_or_else(|| LcError::PolicyDenied("invalid JWT role claim".into()))?;
    let exp_unix_s = extract_json_u64(payload_str, "exp")
        .ok_or_else(|| LcError::PolicyDenied("missing JWT exp claim".into()))?;

    if exp_unix_s <= now_unix_s {
        return Err(LcError::PolicyDenied("JWT expired".into()));
    }

    Ok(JwtClaims {
        sub,
        role,
        exp_unix_s,
    })
}

/// Finds the value slice immediately after `"key":` in a JSON object string.
fn find_json_field_value<'a>(json: &'a str, key: &str) -> Option<&'a str> {
    let needle = format!("\"{}\"", escape_json(key));
    let mut search_from = 0;

    while let Some(rel) = json[search_from..].find(&needle) {
        let key_start = search_from + rel;
        let after_key = key_start + needle.len();
        let rest = json[after_key..].trim_start();
        if let Some(after_colon) = rest.strip_prefix(':') {
            return Some(after_colon.trim_start());
        }
        search_from = after_key;
    }

    None
}

/// Extracts a string field value for `key` from a JSON object without external crates.
pub fn extract_json_string(json: &str, key: &str) -> Option<String> {
    let rest = find_json_field_value(json, key)?;
    let mut chars = rest.chars();
    if chars.next()? != '"' {
        return None;
    }

    let mut out = String::new();
    let mut escaped = false;
    while let Some(ch) = chars.next() {
        if escaped {
            match ch {
                '"' => out.push('"'),
                '\\' => out.push('\\'),
                '/' => out.push('/'),
                'n' => out.push('\n'),
                'r' => out.push('\r'),
                't' => out.push('\t'),
                'b' => out.push('\x08'),
                'f' => out.push('\x0c'),
                'u' => {
                    let mut hex = String::with_capacity(4);
                    for _ in 0..4 {
                        if let Some(h) = chars.next() {
                            hex.push(h);
                        }
                    }
                    if let Ok(code) = u32::from_str_radix(&hex, 16) {
                        if let Some(decoded) = char::from_u32(code) {
                            out.push(decoded);
                        }
                    }
                }
                other => out.push(other),
            }
            escaped = false;
            continue;
        }
        match ch {
            '\\' => escaped = true,
            '"' => return Some(out),
            other => out.push(other),
        }
    }

    None
}

/// Extracts a string array field value for `key` from a JSON object without external crates.
pub fn extract_json_string_array(json: &str, key: &str) -> Vec<String> {
    let rest = match find_json_field_value(json, key) {
        Some(r) => r,
        None => return Vec::new(),
    };
    let mut chars = rest.chars().peekable();
    if chars.next() != Some('[') {
        return Vec::new();
    }

    let mut items = Vec::new();
    loop {
        while matches!(chars.peek(), Some(c) if c.is_whitespace() || *c == ',') {
            chars.next();
        }
        match chars.peek() {
            Some(']') | None => break,
            Some('"') => {
                chars.next();
                let mut val = String::new();
                let mut escaped = false;
                while let Some(ch) = chars.next() {
                    if escaped {
                        match ch {
                            '"' => val.push('"'),
                            '\\' => val.push('\\'),
                            '/' => val.push('/'),
                            'n' => val.push('\n'),
                            'r' => val.push('\r'),
                            't' => val.push('\t'),
                            other => val.push(other),
                        }
                        escaped = false;
                        continue;
                    }
                    match ch {
                        '\\' => escaped = true,
                        '"' => break,
                        other => val.push(other),
                    }
                }
                if !val.is_empty() {
                    items.push(val);
                }
            }
            _ => break,
        }
    }
    items
}

/// Extracts a boolean field value for `key` from a JSON object without external crates.
pub fn extract_json_bool(json: &str, key: &str) -> Option<bool> {
    let rest = find_json_field_value(json, key)?;
    if let Some(after) = rest.strip_prefix("true") {
        if is_json_delimiter(after.chars().next()) {
            return Some(true);
        }
    } else if let Some(after) = rest.strip_prefix("false") {
        if is_json_delimiter(after.chars().next()) {
            return Some(false);
        }
    }
    None
}

/// Extracts an unsigned integer (`u64`) field value for `key` from a JSON object.
pub fn extract_json_u64(json: &str, key: &str) -> Option<u64> {
    let rest = find_json_field_value(json, key)?;
    let digits_len = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits_len == 0 {
        return None;
    }
    let after = rest[digits_len..].chars().next();
    if !is_json_delimiter(after) {
        return None;
    }
    rest[..digits_len].parse::<u64>().ok()
}

fn is_json_delimiter(next: Option<char>) -> bool {
    matches!(next, None | Some(',' | '}' | ']' | ' ' | '\t' | '\r' | '\n'))
}
