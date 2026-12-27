//! Drives the real binary against a loopback HTTP server written with `std::net` only.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

const BIN: &str = env!("CARGO_BIN_EXE_t3-acp-mcp-bridge");

#[derive(Clone, Debug)]
struct Seen {
    method: String,
    headers: Vec<(String, String)>,
    body: String,
}

impl Seen {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

fn read_request(stream: &mut TcpStream) -> Option<Seen> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut start = String::new();
    reader.read_line(&mut start).ok()?;
    let method = start.split_whitespace().next()?.to_string();
    let mut headers = Vec::new();
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).ok()?;
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        let (name, value) = line.split_once(':')?;
        headers.push((name.trim().to_string(), value.trim().to_string()));
    }
    let length = headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, value)| value.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = vec![0u8; length];
    reader.read_exact(&mut body).ok()?;
    Some(Seen {
        method,
        headers,
        body: String::from_utf8_lossy(&body).into_owned(),
    })
}

fn json_response(stream: &mut TcpStream, extra: &str, body: &str) {
    let _ = write!(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{extra}Connection: close\r\n\r\n{body}",
        body.len()
    );
}

fn accepted(stream: &mut TcpStream) {
    let _ = stream
        .write_all(b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
}

struct Server {
    port: u16,
    seen: Arc<Mutex<Vec<Seen>>>,
}

impl Server {
    fn start(handler: impl Fn(Seen, TcpStream) + Send + Sync + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let handler = Arc::new(handler);
        let log = Arc::clone(&seen);
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let handler = Arc::clone(&handler);
                let log = Arc::clone(&log);
                thread::spawn(move || {
                    if let Some(request) = read_request(&mut stream) {
                        log.lock().unwrap().push(request.clone());
                        handler(request, stream);
                    }
                });
            }
        });
        Self { port, seen }
    }

    fn endpoint(&self) -> String {
        format!("http://127.0.0.1:{}/mcp", self.port)
    }

    fn seen(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }
}

fn command(subcommand: &str, endpoint: &str) -> Command {
    let mut command = Command::new(BIN);
    command
        .arg(subcommand)
        .env("T3_ACP_MCP_ENDPOINT", endpoint)
        .env("T3_ACP_MCP_AUTHORIZATION", "Bearer loopback-secret")
        .env_remove("T3_ACP_MCP_TOOL_EXPOSURE")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

#[test]
fn version_flag_prints_the_crate_version() {
    let output = Command::new(BIN).arg("--version").output().unwrap();
    assert!(output.status.success());
    assert_eq!(
        String::from_utf8_lossy(&output.stdout),
        "t3-acp-mcp-bridge 0.1.0\n"
    );
}

#[test]
fn unknown_subcommand_and_missing_environment_exit_with_2() {
    let unknown = Command::new(BIN).arg("nope").output().unwrap();
    assert_eq!(unknown.status.code(), Some(2));
    let missing = Command::new(BIN)
        .arg("acp-mcp-bridge")
        .env_remove("T3_ACP_MCP_ENDPOINT")
        .env_remove("T3_ACP_MCP_AUTHORIZATION")
        .output()
        .unwrap();
    assert_eq!(missing.status.code(), Some(2));
    assert_eq!(
        String::from_utf8_lossy(&missing.stderr),
        "acp-mcp-bridge requires T3_ACP_MCP_ENDPOINT and T3_ACP_MCP_AUTHORIZATION.\n"
    );
}

#[test]
fn bridge_replays_the_session_and_sends_a_clean_header_set() {
    let server = Server::start(|request, mut stream| {
        let id = serde_json::from_str::<serde_json::Value>(&request.body).unwrap()["id"].clone();
        let result = if id == 1 {
            r#"{"protocolVersion":"2025-06-18"}"#
        } else {
            r#"{"ok":true}"#
        };
        json_response(
            &mut stream,
            "Mcp-Session-Id: session-42\r\n",
            &format!(r#"{{"jsonrpc":"2.0","id":{id},"result":{result}}}"#),
        );
    });
    let mut child = command("acp-mcp-bridge", &server.endpoint())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    stdin
        .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\"}\n{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\"}\n")
        .unwrap();
    drop(stdin);
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.lines().count(), 2, "{stdout}");
    assert!(!String::from_utf8_lossy(&output.stderr).contains("loopback-secret"));
    let seen = server.seen();
    assert_eq!(seen.len(), 2);
    let list = seen
        .iter()
        .find(|request| request.body.contains("tools/list"))
        .unwrap();
    assert_eq!(list.header("mcp-session-id"), Some("session-42"));
    assert_eq!(list.header("mcp-protocol-version"), Some("2025-06-18"));
    assert_eq!(list.header("authorization"), Some("Bearer loopback-secret"));
    assert_eq!(
        list.header("host"),
        Some(format!("127.0.0.1:{}", server.port).as_str())
    );
    assert_eq!(list.header("origin"), None);
    assert_eq!(list.header("t3-tool-exposure"), None);
    assert_eq!(list.header("accept-encoding"), Some("identity"));
}

#[test]
fn bridge_drops_the_prior_session_when_the_client_re_initializes() {
    let server = Server::start(|request, mut stream| {
        let id = serde_json::from_str::<serde_json::Value>(&request.body).unwrap()["id"]
            .as_u64()
            .unwrap();
        let (session, version) = if id < 3 {
            ("session-1", "2025-06-18")
        } else {
            ("session-2", "2025-03-26")
        };
        json_response(
            &mut stream,
            &format!("Mcp-Session-Id: {session}\r\n"),
            &format!(r#"{{"jsonrpc":"2.0","id":{id},"result":{{"protocolVersion":"{version}"}}}}"#),
        );
    });
    let mut child = command("acp-mcp-bridge", &server.endpoint())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    for (id, method) in [
        (1, "initialize"),
        (2, "tools/list"),
        (3, "initialize"),
        (4, "tools/list"),
    ] {
        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":{id},"method":"{method}"}}"#
        )
        .unwrap();
        stdout.read_line(&mut String::new()).unwrap();
    }
    drop(stdin);
    assert!(child.wait().unwrap().success());
    let seen = server.seen();
    assert_eq!(seen.len(), 4);
    // MCP rejects an initialize that carries a session id.
    assert_eq!(seen[2].header("mcp-session-id"), None);
    assert_eq!(seen[2].header("mcp-protocol-version"), None);
    assert_eq!(seen[3].header("mcp-session-id"), Some("session-2"));
    assert_eq!(seen[3].header("mcp-protocol-version"), Some("2025-03-26"));
}

#[test]
fn bridge_streams_chunked_sse_events_before_the_response_closes() {
    let (release, wait) = mpsc::channel::<()>();
    let wait = Mutex::new(wait);
    let server = Server::start(move |_request, mut stream| {
        let first = "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\"}\n\n";
        let _ = write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{first}\r\n",
            first.len()
        );
        let _ = stream.flush();
        let _ = wait.lock().unwrap().recv_timeout(Duration::from_secs(20));
        let last = "data: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{}}\n\n";
        let _ = write!(stream, "{:x}\r\n{last}\r\n0\r\n\r\n", last.len());
    });
    let mut child = command("acp-mcp-bridge", &server.endpoint())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    stdin
        .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"tools/call\"}\n")
        .unwrap();
    let mut first = String::new();
    stdout.read_line(&mut first).unwrap();
    assert_eq!(
        first,
        "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\"}\n"
    );
    release.send(()).unwrap();
    let mut second = String::new();
    stdout.read_line(&mut second).unwrap();
    assert_eq!(second, "{\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{}}\n");
    drop(stdin);
    assert!(child.wait().unwrap().success());
}

#[test]
fn call_dedupes_structured_content_ends_the_session_and_keeps_number_text() {
    let server = Server::start(|request, mut stream| {
        if request.method == "DELETE" {
            let _ = stream.write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
            return;
        }
        let message = serde_json::from_str::<serde_json::Value>(&request.body).unwrap();
        match message["method"].as_str() {
            Some("notifications/initialized") => accepted(&mut stream),
            Some("initialize") => json_response(
                &mut stream,
                "Mcp-Session-Id: session-9\r\n",
                r#"{"jsonrpc":"2.0","id":"t3-cli-0","result":{"protocolVersion":"2025-06-18"}}"#,
            ),
            _ => json_response(
                &mut stream,
                "",
                r#"{"jsonrpc":"2.0","id":"t3-cli-1","result":{"structuredContent":{"z":1.0,"a":[2]},"content":[{"type":"text","text":"{\"z\":1.0,\"a\":[2]}"},{"type":"text","text":"kept"}],"isError":false}}"#,
            ),
        }
    });
    let mut child = command("acp-mcp-call", &server.endpoint())
        .args(["task_status", "-"])
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(br#"{"taskId":"t1"}"#)
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&output.stdout),
        "{\"structuredContent\":{\"z\":1.0,\"a\":[2]},\"content\":[{\"type\":\"text\",\"text\":\"kept\"}],\"isError\":false}\n"
    );
    let seen = server.seen();
    let methods: Vec<&str> = seen.iter().map(|request| request.method.as_str()).collect();
    assert_eq!(methods.last(), Some(&"DELETE"));
    assert_eq!(
        seen.last().unwrap().header("mcp-session-id"),
        Some("session-9")
    );
}
