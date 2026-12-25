//! Sovereign CLI client (`lc-cli`) for the LocalCodex daemon (`lc-server`).
//!
//! Uses only the Rust standard library plus `lc-core` and `lc-sovereignty` (zero external crates).
//! Every outbound server URL is validated via [`lc_sovereignty::validate_local_url`] before any
//! TCP socket is opened.

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

use lc_core::{escape_json, LcError};
use lc_sovereignty::{validate_local_url, DEFAULT_ALLOWED_HOSTS};

/// Default loopback base URL for `lc-server`.
pub const DEFAULT_SERVER_URL: &str = "http://127.0.0.1:8080";

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const IO_TIMEOUT: Duration = Duration::from_secs(10);

/// Parsed CLI subcommand.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    Health,
    Login {
        username: String,
        role: String,
    },
    Models,
    Run {
        prompt: String,
        token: String,
        mode: Option<String>,
        has_image_or_pdf: bool,
    },
    Approve {
        task_id: String,
        token: String,
        approved: bool,
    },
    Audit {
        token: String,
    },
    Egress,
    Help,
}

/// Top-level parsed CLI arguments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliArgs {
    pub server_url: String,
    pub json: bool,
    pub command: Command,
}

/// Raw HTTP/1.1 reply returned by [`send_local_request`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpReply {
    pub status: u16,
    pub content_type: String,
    pub body: String,
}

/// Returns human-readable CLI usage text.
pub fn usage() -> &'static str {
    "LocalCodex Sovereign CLI (lc-cli)\n\
\n\
USAGE:\n\
  lc-cli [--url URL] [--json] <SUBCOMMAND> [OPTIONS]\n\
\n\
GLOBAL OPTIONS:\n\
  --url URL          Server base URL (env: LC_SERVER_URL, default: http://127.0.0.1:8080)\n\
  --json             Output raw JSON / newline-delimited stream-json\n\
  -h, --help         Show this help message\n\
\n\
SUBCOMMANDS:\n\
  health                                              GET /api/health\n\
  login --username U --role R                         POST /api/auth/login\n\
  models                                              GET /api/models\n\
  run --prompt P --token T [--mode M] [--image]       POST /api/tasks + SSE events\n\
  approve --task-id ID --token T (--yes | --no)       POST /api/tasks/{id}/approve\n\
  audit --token T                                     GET /api/audit/events\n\
  egress                                              GET /api/network/status\n\
  help                                                Show this help message\n"
}

fn take_flag_value(args: &[String], idx: &mut usize, flag: &str) -> Result<String, String> {
    let next = args
        .get(*idx + 1)
        .ok_or_else(|| format!("missing value for {flag}"))?;
    *idx += 2;
    Ok(next.clone())
}

/// Parses command-line arguments (excluding `argv[0]`).
pub fn parse_args(args: &[String]) -> Result<CliArgs, String> {
    let mut server_url = std::env::var("LC_SERVER_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_SERVER_URL.to_string());
    let mut json = false;
    let mut positional: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        match arg {
            "--url" => {
                server_url = take_flag_value(args, &mut i, "--url")?;
            }
            "--json" => {
                json = true;
                i += 1;
            }
            "-h" | "--help" => {
                return Ok(CliArgs {
                    server_url,
                    json,
                    command: Command::Help,
                });
            }
            _ => {
                positional.push(args[i].clone());
                i += 1;
            }
        }
    }

    let Some(subcmd) = positional.first().map(String::as_str) else {
        return Ok(CliArgs {
            server_url,
            json,
            command: Command::Help,
        });
    };

    let rest = &positional[1..];
    let command = match subcmd {
        "help" => Command::Help,
        "health" => {
            if !rest.is_empty() {
                return Err(format!("unexpected argument(s) for health: {}", rest.join(" ")));
            }
            Command::Health
        }
        "models" => {
            if !rest.is_empty() {
                return Err(format!("unexpected argument(s) for models: {}", rest.join(" ")));
            }
            Command::Models
        }
        "egress" => {
            if !rest.is_empty() {
                return Err(format!("unexpected argument(s) for egress: {}", rest.join(" ")));
            }
            Command::Egress
        }
        "login" => {
            let mut username: Option<String> = None;
            let mut role: Option<String> = None;
            let mut j = 0;
            while j < rest.len() {
                match rest[j].as_str() {
                    "--username" => username = Some(take_flag_value(rest, &mut j, "--username")?),
                    "--role" => role = Some(take_flag_value(rest, &mut j, "--role")?),
                    other => return Err(format!("unknown flag for login: {other}")),
                }
            }
            let username = username
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "login requires --username".to_string())?;
            let role = role
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "login requires --role".to_string())?;
            Command::Login { username, role }
        }
        "run" => {
            let mut prompt: Option<String> = None;
            let mut token: Option<String> = None;
            let mut mode: Option<String> = None;
            let mut has_image_or_pdf = false;
            let mut j = 0;
            while j < rest.len() {
                match rest[j].as_str() {
                    "--prompt" => prompt = Some(take_flag_value(rest, &mut j, "--prompt")?),
                    "--token" => token = Some(take_flag_value(rest, &mut j, "--token")?),
                    "--mode" => mode = Some(take_flag_value(rest, &mut j, "--mode")?),
                    "--image" => {
                        has_image_or_pdf = true;
                        j += 1;
                    }
                    other => return Err(format!("unknown flag for run: {other}")),
                }
            }
            let prompt = prompt
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "run requires --prompt".to_string())?;
            let token = token
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "run requires --token".to_string())?;
            Command::Run {
                prompt,
                token,
                mode,
                has_image_or_pdf,
            }
        }
        "approve" => {
            let mut task_id: Option<String> = None;
            let mut token: Option<String> = None;
            let mut yes = false;
            let mut no = false;
            let mut j = 0;
            while j < rest.len() {
                match rest[j].as_str() {
                    "--task-id" => task_id = Some(take_flag_value(rest, &mut j, "--task-id")?),
                    "--token" => token = Some(take_flag_value(rest, &mut j, "--token")?),
                    "--yes" => {
                        yes = true;
                        j += 1;
                    }
                    "--no" => {
                        no = true;
                        j += 1;
                    }
                    other => return Err(format!("unknown flag for approve: {other}")),
                }
            }
            let task_id = task_id
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "approve requires --task-id".to_string())?;
            let token = token
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "approve requires --token".to_string())?;
            if yes && no {
                return Err("approve cannot specify both --yes and --no".to_string());
            }
            if !yes && !no {
                return Err("approve requires either --yes or --no".to_string());
            }
            Command::Approve {
                task_id,
                token,
                approved: yes,
            }
        }
        "audit" => {
            let mut token: Option<String> = None;
            let mut j = 0;
            while j < rest.len() {
                match rest[j].as_str() {
                    "--token" => token = Some(take_flag_value(rest, &mut j, "--token")?),
                    other => return Err(format!("unknown flag for audit: {other}")),
                }
            }
            let token = token
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "audit requires --token".to_string())?;
            Command::Audit { token }
        }
        other => return Err(format!("unknown subcommand: {other}")),
    };

    Ok(CliArgs {
        server_url,
        json,
        command,
    })
}

struct ParsedEndpoint {
    host: String,
    port: u16,
    host_header: String,
    base_path: String,
}

fn parse_validated_http_endpoint(base_url: &str) -> Result<ParsedEndpoint, LcError> {
    // Enforce sovereign zero-egress allowlist BEFORE any parsing or socket creation.
    validate_local_url(base_url, DEFAULT_ALLOWED_HOSTS)?;

    let trimmed = base_url.trim();
    let lower = trimmed.to_ascii_lowercase();
    let rest = if lower.starts_with("http://") {
        &trimmed[7..]
    } else {
        return Err(LcError::InvalidInput(format!(
            "unsupported scheme for raw TCP loopback client in '{trimmed}'; use http://"
        )));
    };

    let authority_end = rest
        .find(|c| c == '/' || c == '?' || c == '#')
        .unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let path_part = &rest[authority_end..];
    let base_path = path_part
        .split_once('?')
        .map(|(p, _)| p)
        .unwrap_or(path_part)
        .split_once('#')
        .map(|(p, _)| p)
        .unwrap_or(path_part)
        .trim_end_matches('/')
        .to_string();

    let (host, port, host_header) = if let Some(after_open) = authority.strip_prefix('[') {
        let close_idx = after_open
            .find(']')
            .ok_or_else(|| LcError::InvalidInput("unclosed IPv6 bracket in URL".into()))?;
        let ipv6 = &after_open[..close_idx];
        let rem = &after_open[close_idx + 1..];
        let port = if let Some(port_str) = rem.strip_prefix(':') {
            port_str
                .parse::<u16>()
                .map_err(|_| LcError::InvalidInput(format!("invalid port '{port_str}'")))?
        } else {
            80
        };
        (ipv6.to_string(), port, format!("[{ipv6}]:{port}"))
    } else if let Some((h, port_str)) = authority.split_once(':') {
        let port = port_str
            .parse::<u16>()
            .map_err(|_| LcError::InvalidInput(format!("invalid port '{port_str}'")))?;
        (h.to_string(), port, format!("{h}:{port}"))
    } else {
        (authority.to_string(), 80, authority.to_string())
    };

    Ok(ParsedEndpoint {
        host,
        port,
        host_header,
        base_path,
    })
}

/// Sends an HTTP/1.1 request to a validated local `lc-server` URL over raw `std::net::TcpStream`.
pub fn send_local_request(
    base_url: &str,
    method: &str,
    path: &str,
    bearer_token: Option<&str>,
    json_body: Option<&str>,
) -> Result<HttpReply, LcError> {
    let endpoint = parse_validated_http_endpoint(base_url)?;

    let addr = (endpoint.host.as_str(), endpoint.port)
        .to_socket_addrs()
        .map_err(|e| LcError::Io(format!("failed resolving '{}': {e}", endpoint.host)))?
        .next()
        .ok_or_else(|| LcError::Io(format!("no socket address for '{}'", endpoint.host)))?;

    let mut stream = TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT)
        .map_err(|e| LcError::Io(format!("failed connecting to '{addr}': {e}")))?;
    stream
        .set_read_timeout(Some(IO_TIMEOUT))
        .map_err(|e| LcError::Io(format!("failed setting read timeout: {e}")))?;
    stream
        .set_write_timeout(Some(IO_TIMEOUT))
        .map_err(|e| LcError::Io(format!("failed setting write timeout: {e}")))?;

    let normalized_path = if path.starts_with('/') {
        format!("{}{}", endpoint.base_path, path)
    } else {
        format!("{}/{}", endpoint.base_path, path)
    };

    let body_str = json_body.unwrap_or("");
    let mut req = format!(
        "{method} {normalized_path} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n",
        endpoint.host_header
    );
    if let Some(tok) = bearer_token {
        req.push_str(&format!("Authorization: Bearer {tok}\r\n"));
    }
    if json_body.is_some() {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", body_str.len()));
    } else if matches!(method, "POST" | "PUT" | "PATCH") {
        req.push_str("Content-Length: 0\r\n");
    }
    req.push_str("\r\n");
    req.push_str(body_str);

    stream
        .write_all(req.as_bytes())
        .map_err(|e| LcError::Io(format!("failed writing HTTP request: {e}")))?;
    stream
        .flush()
        .map_err(|e| LcError::Io(format!("failed flushing HTTP request: {e}")))?;

    let mut raw = String::new();
    stream
        .read_to_string(&mut raw)
        .map_err(|e| LcError::Io(format!("failed reading HTTP response: {e}")))?;

    let (head, body) = raw
        .split_once("\r\n\r\n")
        .ok_or_else(|| LcError::Io("malformed HTTP response: missing header terminator".into()))?;

    let mut lines = head.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| LcError::Io("malformed HTTP response: missing status line".into()))?;
    let status_tok = status_line
        .split_whitespace()
        .nth(1)
        .ok_or_else(|| LcError::Io(format!("malformed HTTP status line: '{status_line}'")))?;
    let status = status_tok
        .parse::<u16>()
        .map_err(|_| LcError::Io(format!("invalid HTTP status code: '{status_tok}'")))?;

    let mut content_type = String::new();
    for line in lines {
        if let Some((name, val)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-type") {
                content_type = val.trim().to_string();
            }
        }
    }

    Ok(HttpReply {
        status,
        content_type,
        body: body.to_string(),
    })
}

/// Extracts JSON payload lines from a Server-Sent Events (`text/event-stream`) body.
///
/// Strips `data:` prefixes (and optional following space), skips blank lines and `:` comments.
pub fn parse_sse_events(body: &str) -> Vec<String> {
    let mut events = Vec::new();
    for line in body.lines() {
        let trimmed = line.trim_end_matches('\r');
        if trimmed.is_empty() || trimmed.starts_with(':') {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("data:") {
            let payload = rest.strip_prefix(' ').unwrap_or(rest).trim();
            if !payload.is_empty() {
                events.push(payload.to_string());
            }
        }
    }
    events
}

/// Minimal pure-Rust JSON string field extractor (handles `\"` and `\\` escapes).
fn extract_json_string(json: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let mut search_from = 0;
    while let Some(rel_idx) = json[search_from..].find(&needle) {
        let key_start = search_from + rel_idx;
        let after_key = &json[key_start + needle.len()..];
        let after_ws = after_key.trim_start();
        if let Some(after_colon) = after_ws.strip_prefix(':') {
            let val_start = after_colon.trim_start();
            if let Some(content) = val_start.strip_prefix('"') {
                let mut out = String::new();
                let mut chars = content.chars();
                while let Some(ch) = chars.next() {
                    match ch {
                        '"' => return Some(out),
                        '\\' => {
                            if let Some(esc) = chars.next() {
                                match esc {
                                    '"' => out.push('"'),
                                    '\\' => out.push('\\'),
                                    '/' => out.push('/'),
                                    'n' => out.push('\n'),
                                    'r' => out.push('\r'),
                                    't' => out.push('\t'),
                                    other => out.push(other),
                                }
                            } else {
                                return None;
                            }
                        }
                        other => out.push(other),
                    }
                }
                return None;
            }
            return None;
        }
        search_from = key_start + needle.len();
    }
    None
}

fn format_output(label: &str, reply: &HttpReply, as_json: bool) -> (u16, String) {
    if as_json {
        (reply.status, reply.body.clone())
    } else if reply.status >= 400 {
        (reply.status, format!("{label} failed (HTTP {}): {}", reply.status, reply.body))
    } else {
        (reply.status, format!("{label} (HTTP {}): {}", reply.status, reply.body))
    }
}

/// Executes a parsed [`CliArgs`] command against `cli.server_url`.
///
/// Returns `(http_status_or_0_for_help, formatted_output)`.
pub fn execute_command(cli: &CliArgs) -> Result<(u16, String), LcError> {
    match &cli.command {
        Command::Help => Ok((0, usage().to_string())),
        Command::Health => {
            let reply = send_local_request(&cli.server_url, "GET", "/api/health", None, None)?;
            Ok(format_output("health", &reply, cli.json))
        }
        Command::Login { username, role } => {
            let payload = format!(
                "{{\"username\":\"{}\",\"role\":\"{}\"}}",
                escape_json(username),
                escape_json(role)
            );
            let reply = send_local_request(
                &cli.server_url,
                "POST",
                "/api/auth/login",
                None,
                Some(&payload),
            )?;
            Ok(format_output("login", &reply, cli.json))
        }
        Command::Models => {
            let reply = send_local_request(&cli.server_url, "GET", "/api/models", None, None)?;
            Ok(format_output("models", &reply, cli.json))
        }
        Command::Run {
            prompt,
            token,
            mode,
            has_image_or_pdf,
        } => {
            let mut payload = format!(
                "{{\"prompt\":\"{}\",\"has_image_or_pdf\":{}",
                escape_json(prompt),
                has_image_or_pdf
            );
            if let Some(m) = mode {
                payload.push_str(&format!(",\"mode\":\"{}\"", escape_json(m)));
            }
            payload.push('}');

            let create_reply = send_local_request(
                &cli.server_url,
                "POST",
                "/api/tasks",
                Some(token),
                Some(&payload),
            )?;
            if create_reply.status >= 400 {
                return Ok(format_output("run", &create_reply, cli.json));
            }

            let task_id = extract_json_string(&create_reply.body, "task_id").ok_or_else(|| {
                LcError::Io("missing task_id in POST /api/tasks response".to_string())
            })?;

            let events_path = format!("/api/tasks/{task_id}/events");
            let events_reply = send_local_request(
                &cli.server_url,
                "GET",
                &events_path,
                Some(token),
                None,
            )?;
            if events_reply.status >= 400 {
                return Ok(format_output("run events", &events_reply, cli.json));
            }

            let events = parse_sse_events(&events_reply.body);
            if cli.json {
                Ok((events_reply.status, events.join("\n")))
            } else {
                let mut out = format!("task {task_id} created: {}\n", create_reply.body);
                for ev in &events {
                    out.push_str(&format!("event: {ev}\n"));
                }
                Ok((events_reply.status, out.trim_end().to_string()))
            }
        }
        Command::Approve {
            task_id,
            token,
            approved,
        } => {
            let path = format!("/api/tasks/{task_id}/approve");
            let payload = format!("{{\"approved\":{approved}}}");
            let reply = send_local_request(
                &cli.server_url,
                "POST",
                &path,
                Some(token),
                Some(&payload),
            )?;
            Ok(format_output("approve", &reply, cli.json))
        }
        Command::Audit { token } => {
            let reply = send_local_request(
                &cli.server_url,
                "GET",
                "/api/audit/events",
                Some(token),
                None,
            )?;
            Ok(format_output("audit", &reply, cli.json))
        }
        Command::Egress => {
            let reply =
                send_local_request(&cli.server_url, "GET", "/api/network/status", None, None)?;
            Ok(format_output("egress", &reply, cli.json))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    fn vec_args(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    fn spawn_mock_server(responses: Vec<(u16, &'static str, &'static str)>) -> (String, thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback mock");
        let addr = listener.local_addr().expect("mock local addr");
        let url = format!("http://{addr}");

        let handle = thread::spawn(move || {
            let mut recorded = Vec::new();
            for (status, content_type, body) in responses {
                let (mut stream, _) = listener.accept().expect("accept client");
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).expect("read request");
                recorded.push(String::from_utf8_lossy(&buf[..n]).to_string());

                let reason = match status {
                    200 => "OK",
                    201 => "Created",
                    403 => "Forbidden",
                    _ => "OK",
                };
                let raw = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(raw.as_bytes()).expect("write mock reply");
                stream.flush().expect("flush mock reply");
            }
            recorded
        });

        (url, handle)
    }

    #[test]
    fn test_parse_all_subcommands_and_global_flags() {
        let health = parse_args(&vec_args(&["--url", "http://127.0.0.1:9090", "--json", "health"]))
            .expect("parse health");
        assert_eq!(health.server_url, "http://127.0.0.1:9090");
        assert!(health.json);
        assert_eq!(health.command, Command::Health);

        let login = parse_args(&vec_args(&["login", "--username", "arfeen", "--role", "admin"]))
            .expect("parse login");
        assert_eq!(
            login.command,
            Command::Login {
                username: "arfeen".into(),
                role: "admin".into(),
            }
        );

        let models = parse_args(&vec_args(&["models"])).expect("parse models");
        assert_eq!(models.command, Command::Models);

        let run = parse_args(&vec_args(&[
            "run",
            "--prompt",
            "Inspect P&ID",
            "--token",
            "tok-1",
            "--mode",
            "fast",
            "--image",
            "--json",
        ]))
        .expect("parse run");
        assert!(run.json);
        assert_eq!(
            run.command,
            Command::Run {
                prompt: "Inspect P&ID".into(),
                token: "tok-1".into(),
                mode: Some("fast".into()),
                has_image_or_pdf: true,
            }
        );

        let approve_yes = parse_args(&vec_args(&[
            "approve",
            "--task-id",
            "task-7",
            "--token",
            "tok-2",
            "--yes",
        ]))
        .expect("parse approve yes");
        assert_eq!(
            approve_yes.command,
            Command::Approve {
                task_id: "task-7".into(),
                token: "tok-2".into(),
                approved: true,
            }
        );

        let approve_no = parse_args(&vec_args(&[
            "approve",
            "--task-id",
            "task-7",
            "--token",
            "tok-2",
            "--no",
        ]))
        .expect("parse approve no");
        assert_eq!(
            approve_no.command,
            Command::Approve {
                task_id: "task-7".into(),
                token: "tok-2".into(),
                approved: false,
            }
        );

        let audit = parse_args(&vec_args(&["audit", "--token", "tok-3"])).expect("parse audit");
        assert_eq!(
            audit.command,
            Command::Audit {
                token: "tok-3".into(),
            }
        );

        let egress = parse_args(&vec_args(&["egress"])).expect("parse egress");
        assert_eq!(egress.command, Command::Egress);

        let help = parse_args(&vec_args(&["--help"])).expect("parse help");
        assert_eq!(help.command, Command::Help);
    }

    #[test]
    fn test_parse_args_errors() {
        assert!(parse_args(&vec_args(&["login", "--username", "a"])).is_err());
        assert!(parse_args(&vec_args(&["run", "--prompt", "hi"])).is_err());
        assert!(parse_args(&vec_args(&[
            "approve",
            "--task-id",
            "t1",
            "--token",
            "tok",
            "--yes",
            "--no"
        ]))
        .is_err());
        assert!(parse_args(&vec_args(&[
            "approve",
            "--task-id",
            "t1",
            "--token",
            "tok"
        ]))
        .is_err());
        assert!(parse_args(&vec_args(&["audit"])).is_err());
        assert!(parse_args(&vec_args(&["--url"])).is_err());
        assert!(parse_args(&vec_args(&["unknown-cmd"])).is_err());
    }

    #[test]
    fn test_send_local_request_rejects_external_and_userinfo_urls() {
        let external = send_local_request("https://example.com", "GET", "/api/health", None, None);
        assert!(matches!(external, Err(LcError::SovereigntyViolation(_))));

        let bypass =
            send_local_request("http://127.0.0.1@evil.com", "GET", "/api/health", None, None);
        assert!(matches!(bypass, Err(LcError::SovereigntyViolation(_))));
    }

    #[test]
    fn test_parse_sse_events_strips_prefixes_and_comments() {
        let body = ": keep-alive\n\ndata: {\"event\":\"queued\"}\n\n: comment\ndata:{\"event\":\"done\"}\r\n";
        let events = parse_sse_events(body);
        assert_eq!(
            events,
            vec![
                "{\"event\":\"queued\"}".to_string(),
                "{\"event\":\"done\"}".to_string()
            ]
        );
    }

    #[test]
    fn test_end_to_end_mock_loopback_commands() {
        let responses = vec![
            (200, "application/json", "{\"status\":\"ok\"}"),
            (200, "application/json", "{\"token\":\"jwt-abc\",\"role\":\"engineer\"}"),
            (200, "application/json", "{\"active_model\":\"qwen-coder\"}"),
            (201, "application/json", "{\"task_id\":\"task-1\",\"role\":\"coder\"}"),
            (
                200,
                "text/event-stream",
                ": start\ndata: {\"event\":\"model_selected\"}\n\ndata: {\"event\":\"egress_snapshot\",\"external_calls\":0}\n\n",
            ),
            (200, "application/json", "{\"state\":\"EXECUTING\"}"),
            (200, "application/json", "{\"valid\":true,\"events\":[]}"),
            (200, "application/json", "{\"external_calls\":0,\"zero_egress\":true}"),
        ];
        let (url, handle) = spawn_mock_server(responses);

        let (st, out) = execute_command(&CliArgs {
            server_url: url.clone(),
            json: true,
            command: Command::Health,
        })
        .expect("health");
        assert_eq!(st, 200);
        assert_eq!(out, "{\"status\":\"ok\"}");

        let (st, out) = execute_command(&CliArgs {
            server_url: url.clone(),
            json: true,
            command: Command::Login {
                username: "eng".into(),
                role: "engineer".into(),
            },
        })
        .expect("login");
        assert_eq!(st, 200);
        assert!(out.contains("jwt-abc"));

        let (st, out) = execute_command(&CliArgs {
            server_url: url.clone(),
            json: true,
            command: Command::Models,
        })
        .expect("models");
        assert_eq!(st, 200);
        assert!(out.contains("qwen-coder"));

        let (st, out) = execute_command(&CliArgs {
            server_url: url.clone(),
            json: true,
            command: Command::Run {
                prompt: "debug script".into(),
                token: "jwt-abc".into(),
                mode: Some("standard".into()),
                has_image_or_pdf: false,
            },
        })
        .expect("run");
        assert_eq!(st, 200);
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains("model_selected"));
        assert!(lines[1].contains("\"external_calls\":0"));

        let (st, out) = execute_command(&CliArgs {
            server_url: url.clone(),
            json: true,
            command: Command::Approve {
                task_id: "task-1".into(),
                token: "jwt-abc".into(),
                approved: true,
            },
        })
        .expect("approve");
        assert_eq!(st, 200);
        assert!(out.contains("EXECUTING"));

        let (st, out) = execute_command(&CliArgs {
            server_url: url.clone(),
            json: true,
            command: Command::Audit {
                token: "jwt-admin".into(),
            },
        })
        .expect("audit");
        assert_eq!(st, 200);
        assert!(out.contains("\"valid\":true"));

        let (st, out) = execute_command(&CliArgs {
            server_url: url,
            json: true,
            command: Command::Egress,
        })
        .expect("egress");
        assert_eq!(st, 200);
        assert!(out.contains("\"zero_egress\":true"));

        let recorded = handle.join().expect("mock server join");
        assert_eq!(recorded.len(), 8);
        assert!(recorded[0].starts_with("GET /api/health "));
        assert!(recorded[1].starts_with("POST /api/auth/login "));
        assert!(recorded[2].starts_with("GET /api/models "));
        assert!(recorded[3].starts_with("POST /api/tasks "));
        assert!(recorded[3].contains("Authorization: Bearer jwt-abc"));
        assert!(recorded[4].starts_with("GET /api/tasks/task-1/events "));
        assert!(recorded[5].starts_with("POST /api/tasks/task-1/approve "));
        assert!(recorded[5].contains("{\"approved\":true}"));
        assert!(recorded[6].starts_with("GET /api/audit/events "));
        assert!(recorded[6].contains("Authorization: Bearer jwt-admin"));
        assert!(recorded[7].starts_with("GET /api/network/status "));
    }
}
