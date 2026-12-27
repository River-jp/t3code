//! `t3-acp-mcp-bridge`: a native stand-in for `t3 acp-mcp-bridge` and `t3 acp-mcp-call`, so ACP
//! agents do not pay a Node/Electron start-up for every session. Pure std: no async runtime, no TLS.

mod bridge;
mod call;
mod http;
mod lines;
mod payload;

use std::ffi::OsString;
use std::io::{self, Write};
use std::process::ExitCode;
use std::sync::{Mutex, MutexGuard};

use serde_json::Value;

const VERSION_LINE: &str = concat!("t3-acp-mcp-bridge ", env!("CARGO_PKG_VERSION"), "\n");
const USAGE: &str = "usage: t3-acp-mcp-bridge --version | acp-mcp-bridge | acp-mcp-call <tool> <arguments-json|->\n";

pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// `result.protocolVersion` when it is a non-empty string that is safe to send back as a header.
pub fn protocol_version_of(entry: &Value) -> Option<String> {
    let version = entry.get("result")?.get("protocolVersion")?.as_str()?;
    (!version.is_empty() && http::validate_header_value("Mcp-Protocol-Version", version).is_ok())
        .then(|| version.to_string())
}

fn stderr(message: &str) {
    let _ = io::stderr().write_all(message.as_bytes());
}

fn env_text(name: &str) -> Option<String> {
    std::env::var_os(name).map(|value| value.to_string_lossy().into_owned())
}

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    let Some(command) = args.next() else {
        stderr(USAGE);
        return ExitCode::from(2);
    };
    if command == "--version" || command == "-V" {
        let _ = io::stdout().write_all(VERSION_LINE.as_bytes());
        return ExitCode::SUCCESS;
    }
    let command_name = if command == "acp-mcp-bridge" {
        "acp-mcp-bridge"
    } else if command == "acp-mcp-call" {
        "acp-mcp-call"
    } else {
        stderr(USAGE);
        return ExitCode::from(2);
    };
    let (Some(endpoint), Some(authorization)) = (
        env_text("T3_ACP_MCP_ENDPOINT"),
        env_text("T3_ACP_MCP_AUTHORIZATION"),
    ) else {
        stderr(&format!(
            "{command_name} requires T3_ACP_MCP_ENDPOINT and T3_ACP_MCP_AUTHORIZATION.\n"
        ));
        return ExitCode::from(2);
    };
    if command_name == "acp-mcp-bridge" {
        let tool_exposure = env_text("T3_ACP_MCP_TOOL_EXPOSURE")
            .map(|value| value.trim().to_string())
            .filter(|value| value == "deferred" || value == "deferred-proxy");
        return bridge::run(
            &endpoint,
            authorization,
            tool_exposure,
            &mut io::stdin().lock(),
            Box::new(io::stdout()),
        );
    }
    let rest: Vec<OsString> = args.collect();
    call::run(&endpoint, &authorization, &rest, &mut io::stdin().lock())
}
