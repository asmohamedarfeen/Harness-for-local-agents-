//! Sovereign local-only HTTP/1.1 client for OpenAI-compatible chat completions.

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

use lc_core::{escape_json, LcError};
use lc_sovereignty::{validate_local_url, EgressCounter, DEFAULT_ALLOWED_HOSTS};

const TOOL_FALLBACK_INSTRUCTION: &str = "\n\nWhen you need to invoke a tool, respond ONLY with a single JSON object matching {\"tool_call\":{\"name\":\"<tool_name>\",\"arguments\":{...}}}.";

/// Request payload inputs for a local chat completion call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatRequest {
    pub model_id: String,
    pub prompt: String,
    pub system_prompt: String,
    pub supports_tools: bool,
}

/// Builds a valid OpenAI-compatible JSON payload for `/v1/chat/completions`.
///
/// When `req.supports_tools` is `false`, appends a structured-JSON tool-call fallback
/// instruction to the system prompt so non-tool-calling models remain compatible.
pub fn build_chat_completions_payload(req: &ChatRequest) -> String {
    let effective_system = if req.supports_tools {
        req.system_prompt.clone()
    } else {
        format!("{}{TOOL_FALLBACK_INSTRUCTION}", req.system_prompt)
    };

    format!(
        "{{\"model\":\"{}\",\"messages\":[{{\"role\":\"system\",\"content\":\"{}\"}},{{\"role\":\"user\",\"content\":\"{}\"}}],\"stream\":false}}",
        escape_json(&req.model_id),
        escape_json(&effective_system),
        escape_json(&req.prompt),
    )
}

/// Validates `base_url` against [`DEFAULT_ALLOWED_HOSTS`] and normalizes the chat completions URL.
pub fn build_endpoint_url(base_url: &str) -> Result<String, LcError> {
    let trimmed = base_url.trim();
    validate_local_url(trimmed, DEFAULT_ALLOWED_HOSTS)?;

    let without_slash = trimmed.trim_end_matches('/');
    if without_slash.ends_with("/chat/completions") {
        Ok(without_slash.to_string())
    } else if without_slash.ends_with("/v1") {
        Ok(format!("{without_slash}/chat/completions"))
    } else {
        Ok(format!("{without_slash}/v1/chat/completions"))
    }
}

struct ParsedEndpoint {
    host_header: String,
    host: String,
    port: u16,
    path: String,
}

fn parse_endpoint(url: &str) -> Result<ParsedEndpoint, LcError> {
    let lower = url.to_ascii_lowercase();
    let (default_port, rest) = if lower.starts_with("http://") {
        (80u16, &url[7..])
    } else if lower.starts_with("https://") {
        return Err(LcError::InvalidInput(
            "raw std::net client supports local http:// endpoints only".into(),
        ));
    } else {
        return Err(LcError::SovereigntyViolation(format!(
            "unsupported scheme in endpoint '{url}'"
        )));
    };

    let (authority, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/v1/chat/completions"),
    };

    let (host, port) = if let Some(after_open) = authority.strip_prefix('[') {
        let close_idx = after_open.find(']').ok_or_else(|| {
            LcError::SovereigntyViolation(format!("unclosed IPv6 bracket in '{url}'"))
        })?;
        let ipv6_host = &after_open[..close_idx];
        let remainder = &after_open[close_idx + 1..];
        let port = if remainder.is_empty() {
            default_port
        } else {
            let port_str = remainder.strip_prefix(':').ok_or_else(|| {
                LcError::SovereigntyViolation(format!("invalid IPv6 authority in '{url}'"))
            })?;
            port_str.parse::<u16>().map_err(|_| {
                LcError::SovereigntyViolation(format!("invalid port '{port_str}' in '{url}'"))
            })?
        };
        (ipv6_host.to_string(), port)
    } else if let Some((h, port_str)) = authority.split_once(':') {
        let port = port_str.parse::<u16>().map_err(|_| {
            LcError::SovereigntyViolation(format!("invalid port '{port_str}' in '{url}'"))
        })?;
        (h.to_string(), port)
    } else {
        (authority.to_string(), default_port)
    };

    Ok(ParsedEndpoint {
        host_header: authority.to_string(),
        host,
        port,
        path: path.to_string(),
    })
}

/// Sends an HTTP/1.1 POST request to a validated local chat-completions endpoint.
///
/// External URLs are rejected before any socket is opened and increment
/// `egress.blocked_attempts()`. Allowed local URLs increment `egress.allowed_local_calls()`.
/// If the local model server is unreachable, returns `Err(LcError::Io(...))` without panicking.
pub fn post_local_chat(
    base_url: &str,
    req: &ChatRequest,
    egress: &mut EgressCounter,
) -> Result<String, LcError> {
    let endpoint_url = match build_endpoint_url(base_url) {
        Ok(url) => url,
        Err(err) => {
            egress.record_blocked();
            return Err(err);
        }
    };

    let endpoint = parse_endpoint(&endpoint_url)?;
    let payload = build_chat_completions_payload(req);

    egress.record_local_allowed();

    let addrs = (endpoint.host.as_str(), endpoint.port)
        .to_socket_addrs()
        .map_err(|e| {
            LcError::Io(format!(
                "failed to resolve local host '{}:{}': {e}",
                endpoint.host, endpoint.port
            ))
        })?;

    let mut last_err = None;
    let mut stream_opt = None;
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, Duration::from_secs(5)) {
            Ok(s) => {
                stream_opt = Some(s);
                break;
            }
            Err(e) => last_err = Some(e),
        }
    }

    let mut stream = stream_opt.ok_or_else(|| {
        let detail = last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "no resolved addresses".to_string());
        LcError::Io(format!(
            "failed to connect to local endpoint '{endpoint_url}': {detail}"
        ))
    })?;

    stream
        .set_read_timeout(Some(Duration::from_secs(30)))
        .map_err(|e| LcError::Io(format!("failed to set read timeout: {e}")))?;
    stream
        .set_write_timeout(Some(Duration::from_secs(10)))
        .map_err(|e| LcError::Io(format!("failed to set write timeout: {e}")))?;

    let http_req = format!(
        "POST {} HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        endpoint.path,
        endpoint.host_header,
        payload.len(),
        payload
    );

    stream
        .write_all(http_req.as_bytes())
        .map_err(|e| LcError::Io(format!("failed to write HTTP request: {e}")))?;

    let mut raw_response = String::new();
    stream
        .read_to_string(&mut raw_response)
        .map_err(|e| LcError::Io(format!("failed to read HTTP response: {e}")))?;

    let (headers, body) = raw_response
        .split_once("\r\n\r\n")
        .ok_or_else(|| LcError::Io("malformed HTTP response: missing header terminator".into()))?;

    let status_line = headers.lines().next().unwrap_or_default();
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| LcError::Io(format!("malformed HTTP status line: '{status_line}'")))?;

    if !(200..300).contains(&status_code) {
        return Err(LcError::Io(format!(
            "local endpoint returned HTTP {status_code}: {body}"
        )));
    }

    Ok(body.to_string())
}
