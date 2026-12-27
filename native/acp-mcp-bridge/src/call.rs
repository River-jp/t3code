//! `acp-mcp-call`: one MCP tool invocation, mirroring `mcpToolSession` and `runAcpMcpCliFastPath`.

use std::ffi::OsString;
use std::io::{self, Read, Write};
use std::process::ExitCode;
use std::time::Duration;

use serde_json::{Map, Value, json};

use crate::http::{self, Endpoint, Result};
use crate::payload::for_each_payload;
use crate::protocol_version_of;

/// Pinned to `MCP_PROTOCOL_VERSION` in `apps/server/src/mcp/AcpMcpStdioBridge.ts`.
const MCP_PROTOCOL_VERSION: &str = "2025-06-18";
const END_SESSION_TIMEOUT: Duration = Duration::from_secs(5);
const ACCEPT: &str = "application/json, text/event-stream";

struct Session {
    endpoint: Endpoint,
    authorization: String,
    session_id: Option<String>,
    protocol_version: Option<String>,
    next_id: u32,
}

impl Session {
    fn headers(&self, with_content_type: bool) -> Vec<(&str, &str)> {
        let mut headers = Vec::new();
        if with_content_type {
            headers.push(("Content-Type", "application/json"));
        }
        headers.push(("Accept", ACCEPT));
        headers.push(("Authorization", self.authorization.as_str()));
        if let Some(session_id) = &self.session_id {
            headers.push(("Mcp-Session-Id", session_id.as_str()));
        }
        if let Some(version) = &self.protocol_version {
            headers.push(("Mcp-Protocol-Version", version.as_str()));
        }
        headers
    }

    /// Posts one message and returns the payloads the server answered with, minus server requests
    /// (`ping` and unknown methods are answered in place).
    fn send(&mut self, message: &Value) -> Result<Vec<Value>> {
        let body = serde_json::to_vec(message).map_err(|error| error.to_string())?;
        let mut response = http::send(&self.endpoint, "POST", &self.headers(true), Some(&body))?;
        if let Some(session) = response.header("mcp-session-id") {
            if http::validate_header_value("Mcp-Session-Id", &session).is_ok() {
                self.session_id = Some(session);
            }
        }
        if !response.is_success() {
            return Err(format!(
                "T3 Code MCP endpoint responded with HTTP {}.",
                response.status
            ));
        }
        let mut payloads = Vec::new();
        for_each_payload(&mut response, &mut |payload| {
            if let Some(version) = protocol_version_of(&payload) {
                self.protocol_version = Some(version);
            }
            if let Some(object) = payload.as_object() {
                if let (Some(id), Some(method)) = (
                    object.get("id"),
                    object.get("method").and_then(Value::as_str),
                ) {
                    let reply = if method == "ping" {
                        json!({ "jsonrpc": "2.0", "id": id, "result": {} })
                    } else {
                        json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": { "code": -32601, "message": "Method not found" },
                        })
                    };
                    return self.send(&reply).map(drop);
                }
            }
            payloads.push(payload);
            Ok(())
        })?;
        Ok(payloads)
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        let id = format!("t3-cli-{}", self.next_id);
        self.next_id += 1;
        let responses = self.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))?;
        let envelope = responses
            .into_iter()
            .find(|entry| entry.get("id").and_then(Value::as_str) == Some(id.as_str()));
        match envelope {
            Some(envelope) if envelope.get("error").is_none() => Ok(envelope),
            other => {
                let detail = match other.as_ref().and_then(|envelope| envelope.get("error")) {
                    Some(error) => {
                        format!(": {}", serde_json::to_string(error).unwrap_or_default())
                    }
                    None => ".".to_string(),
                };
                Err(format!("T3 Code MCP {method} failed{detail}"))
            }
        }
    }

    fn initialize(&mut self) -> Result<()> {
        self.request(
            "initialize",
            json!({
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "t3-code-acp-cli", "version": "0.0.0" },
            }),
        )?;
        self.send(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))?;
        Ok(())
    }
}

impl Drop for Session {
    /// Ends a session the server opened, whether or not the call succeeded.
    fn drop(&mut self) {
        if self.session_id.is_none() {
            return;
        }
        // Best effort: a hung server must not hold the tool result for the full request timeout.
        let _ = http::send_with_timeout(
            &self.endpoint,
            "DELETE",
            &self.headers(false),
            None,
            END_SESSION_TIMEOUT,
        );
    }
}

/// Terminal callers see both fields, unlike native MCP clients that choose one.
fn drop_duplicated_structured_text(result: &mut Value) {
    let Some(object) = result.as_object_mut() else {
        return;
    };
    let Some(structured) = object.get("structuredContent") else {
        return;
    };
    let Ok(encoded) = serde_json::to_string(structured) else {
        return;
    };
    let Some(Value::Array(content)) = object.get("content") else {
        return;
    };
    let filtered: Vec<Value> = content
        .iter()
        .filter(|part| {
            !(part.get("type").and_then(Value::as_str) == Some("text")
                && part.get("text").and_then(Value::as_str) == Some(encoded.as_str()))
        })
        .cloned()
        .collect();
    object.insert("content".to_string(), Value::Array(filtered));
}

fn fail(message: &str, code: u8) -> ExitCode {
    let _ = io::stderr().write_all(format!("{message}\n").as_bytes());
    ExitCode::from(code)
}

pub fn run(
    endpoint: &str,
    authorization: &str,
    args: &[OsString],
    stdin: &mut dyn Read,
) -> ExitCode {
    let (Some(tool), Some(arguments)) = (args.first(), args.get(1)) else {
        return fail(
            "acp-mcp-call requires <tool> and <arguments-json>, or - to read it from stdin.",
            2,
        );
    };
    let tool = tool.to_string_lossy().into_owned();
    // Windows PowerShell 5.1 strips the quotes from JSON passed as an argument; stdin keeps them.
    let arguments_json = if arguments == "-" {
        let mut bytes = Vec::new();
        if let Err(error) = stdin.read_to_end(&mut bytes) {
            return fail(&http::io_message(&error), 1);
        }
        String::from_utf8_lossy(&bytes).into_owned()
    } else {
        arguments.to_string_lossy().into_owned()
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&arguments_json) else {
        return fail("acp-mcp-call arguments must be valid JSON.", 2);
    };
    let Value::Object(parsed) = parsed else {
        return fail("acp-mcp-call arguments must be a JSON object.", 2);
    };
    let endpoint = match http::parse_endpoint(endpoint) {
        Ok(endpoint) => endpoint,
        Err(message) => return fail(&message, 1),
    };
    let mut session = Session {
        endpoint,
        authorization: authorization.to_string(),
        session_id: None,
        protocol_version: None,
        next_id: 0,
    };
    let outcome = session.initialize().and_then(|()| {
        let mut params = Map::new();
        params.insert("name".to_string(), Value::String(tool));
        params.insert("arguments".to_string(), Value::Object(parsed));
        session.request("tools/call", Value::Object(params))
    });
    // End the MCP session before reporting, as the scoped session does in the JS CLI.
    drop(session);
    let mut envelope = match outcome {
        Ok(envelope) => envelope,
        Err(message) => return fail(&message, 1),
    };
    let mut result = envelope
        .as_object_mut()
        .and_then(|object| object.remove("result"))
        .unwrap_or(Value::Null);
    drop_duplicated_structured_text(&mut result);
    let mut line = Vec::new();
    if serde_json::to_writer(&mut line, &result).is_err() {
        return fail("could not encode the tool result.", 1);
    }
    line.push(b'\n');
    let mut stdout = io::stdout().lock();
    if stdout
        .write_all(&line)
        .and_then(|()| stdout.flush())
        .is_err()
    {
        return ExitCode::from(1);
    }
    ExitCode::SUCCESS
}
