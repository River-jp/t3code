//! `acp-mcp-bridge`: newline-delimited JSON-RPC on stdio relayed to T3 Code's HTTP MCP endpoint.
//! Behaviour mirrors `runAcpMcpStdioBridge` in `apps/server/src/mcp/AcpMcpStdioBridge.ts`.

use std::any::Any;
use std::collections::BTreeSet;
use std::io::{self, Read, Write};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};

use serde_json::{Map, Value, json};

use crate::http::{self, Endpoint, Result};
use crate::lines::LineSplitter;
use crate::payload::for_each_payload;
use crate::{lock, protocol_version_of};

const ACCEPT: &str = "application/json, text/event-stream";

/// Orders session establishment only: `initialize` and `notifications/initialized` run one after
/// another, and later requests wait for the handshakes that preceded them. Responses bypass it, so
/// an SSE request that is waiting on the client's answer can never deadlock the handshake.
struct SessionBarrier {
    issued: Mutex<u64>,
    state: Mutex<BarrierState>,
    changed: Condvar,
}

/// `completed` is the highest generation whose predecessors have all finished; generations that
/// finish out of order wait in `pending` so they never release a waiter early.
struct BarrierState {
    completed: u64,
    pending: BTreeSet<u64>,
}

impl SessionBarrier {
    fn new() -> Self {
        Self {
            issued: Mutex::new(0),
            state: Mutex::new(BarrierState {
                completed: 0,
                pending: BTreeSet::new(),
            }),
            changed: Condvar::new(),
        }
    }

    /// Reserves the next handshake slot; only the stdin reader thread calls this.
    fn issue(&self) -> u64 {
        let mut issued = lock(&self.issued);
        *issued += 1;
        *issued
    }

    fn current(&self) -> u64 {
        *lock(&self.issued)
    }

    fn wait_for(&self, generation: u64) {
        let mut state = lock(&self.state);
        while state.completed < generation {
            state = self
                .changed
                .wait(state)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }

    fn complete(&self, generation: u64) {
        let mut guard = lock(&self.state);
        let state = &mut *guard;
        if generation > state.completed {
            state.pending.insert(generation);
        }
        while state.pending.remove(&(state.completed + 1)) {
            state.completed += 1;
        }
        self.changed.notify_all();
    }
}

/// Completes a handshake slot even if the worker unwinds or its thread never starts: it is built
/// before spawning, so a failed spawn drops it along with the closure.
struct CompleteOnDrop {
    shared: Arc<Shared>,
    generation: u64,
}

impl Drop for CompleteOnDrop {
    fn drop(&mut self) {
        self.shared.barrier.complete(self.generation);
    }
}

/// `generation` counts `initialize` requests, so a late answer to a request from before the latest
/// one cannot bring back the session it replaced.
#[derive(Default)]
struct Session {
    generation: u64,
    id: Option<String>,
    protocol_version: Option<String>,
}

struct Shared {
    endpoint: Result<Endpoint>,
    authorization: String,
    tool_exposure: Option<String>,
    session: Mutex<Session>,
    output: Mutex<Box<dyn Write + Send>>,
    stopped: AtomicBool,
    barrier: SessionBarrier,
}

impl Shared {
    /// One compact JSON line per message; a closed pipe stops the bridge quietly.
    fn write_message(&self, message: &Value) {
        let mut line = Vec::new();
        if serde_json::to_writer(&mut line, message).is_err() {
            return;
        }
        line.push(b'\n');
        let mut output: MutexGuard<'_, Box<dyn Write + Send>> = lock(&self.output);
        if output
            .write_all(&line)
            .and_then(|()| output.flush())
            .is_err()
        {
            self.stopped.store(true, Ordering::SeqCst);
        }
    }

    fn write_error(&self, id: &Value, code: i64, message: &str) {
        self.write_message(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": message },
        }));
    }

    /// Runs `update` unless a newer `initialize` has replaced the session of `generation`.
    fn update_session(&self, generation: u64, update: impl FnOnce(&mut Session)) {
        let mut session = lock(&self.session);
        if session.generation == generation {
            update(&mut session);
        }
    }

    fn handle_server_payload(&self, payload: Value, generation: u64) -> Result<()> {
        let entries = match payload {
            Value::Array(entries) => entries,
            single => vec![single],
        };
        for entry in entries {
            if let Some(version) = protocol_version_of(&entry) {
                self.update_session(generation, |session| {
                    session.protocol_version = Some(version);
                });
            }
            self.write_message(&entry);
            if self.stopped.load(Ordering::SeqCst) {
                return Err("stdout closed".to_string());
            }
        }
        Ok(())
    }
}

enum Forwarded {
    Delivered,
    Rejected(u16),
}

fn forward(shared: &Shared, line: &str, initializes: bool) -> Result<Forwarded> {
    let endpoint = shared.endpoint.as_ref().map_err(Clone::clone)?;
    let (generation, session_id, protocol_version) = {
        let mut session = lock(&shared.session);
        // Re-initializing starts a new session; MCP rejects initialize carrying a prior session id.
        if initializes {
            *session = Session {
                generation: session.generation + 1,
                ..Session::default()
            };
        }
        (
            session.generation,
            session.id.clone(),
            session.protocol_version.clone(),
        )
    };
    let mut headers: Vec<(&str, &str)> = vec![
        ("Content-Type", "application/json"),
        ("Accept", ACCEPT),
        ("Authorization", &shared.authorization),
    ];
    if let Some(exposure) = &shared.tool_exposure {
        headers.push(("T3-Tool-Exposure", exposure));
    }
    if let Some(session_id) = &session_id {
        headers.push(("Mcp-Session-Id", session_id));
    }
    if let Some(version) = &protocol_version {
        headers.push(("Mcp-Protocol-Version", version));
    }
    let mut response = http::send(endpoint, "POST", &headers, Some(line.as_bytes()))?;
    if let Some(session_id) = response.header("mcp-session-id") {
        if http::validate_header_value("Mcp-Session-Id", &session_id).is_ok() {
            shared.update_session(generation, |session| session.id = Some(session_id));
        }
    }
    if !response.is_success() {
        return Ok(Forwarded::Rejected(response.status));
    }
    for_each_payload(&mut response, &mut |payload| {
        shared.handle_server_payload(payload, generation)
    })?;
    Ok(Forwarded::Delivered)
}

fn panic_message(panic: &(dyn Any + Send)) -> String {
    panic
        .downcast_ref::<&str>()
        .map(|message| (*message).to_string())
        .or_else(|| panic.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "internal error".to_string())
}

/// Forwards one line and answers a failed request (one with an `id`) with a JSON-RPC error.
fn forward_and_report(shared: &Shared, line: &str, id: Option<&Value>, initializes: bool) {
    let failure = match catch_unwind(AssertUnwindSafe(|| forward(shared, line, initializes))) {
        Ok(Ok(Forwarded::Delivered)) => return,
        Ok(Ok(Forwarded::Rejected(status))) => {
            format!("T3 Code MCP endpoint responded with HTTP {status}.")
        }
        Ok(Err(message)) => format!("T3 Code MCP bridge request failed: {message}"),
        Err(panic) => format!(
            "T3 Code MCP bridge request failed: {}",
            panic_message(panic.as_ref())
        ),
    };
    if let Some(id) = id {
        shared.write_error(id, -32603, &failure);
    }
}

struct Workers {
    handles: Vec<JoinHandle<()>>,
}

impl Workers {
    fn spawn(
        &mut self,
        shared: &Arc<Shared>,
        id: Option<Value>,
        task: impl FnOnce(Option<Value>) + Send + 'static,
    ) {
        self.handles.retain(|handle| !handle.is_finished());
        let failed_id = id.clone();
        match thread::Builder::new()
            .name("t3-acp-mcp-request".to_string())
            .spawn(move || task(id))
        {
            Ok(handle) => self.handles.push(handle),
            Err(error) => {
                if let Some(id) = failed_id {
                    shared.write_error(
                        &id,
                        -32603,
                        &format!("T3 Code MCP bridge request failed: {error}"),
                    );
                }
            }
        }
    }
}

fn dispatch(shared: &Arc<Shared>, workers: &mut Workers, bytes: Vec<u8>) {
    let line = String::from_utf8_lossy(&bytes).into_owned();
    if line.trim().is_empty() {
        return;
    }
    let Ok(parsed) = serde_json::from_str::<Value>(&line) else {
        shared.write_error(&Value::Null, -32700, "Parse error");
        return;
    };
    // Primitives and null are not envelopes; arrays are, with no id, so batches are forwarded.
    let empty = Map::new();
    let object = match &parsed {
        Value::Object(object) => object,
        Value::Array(_) => &empty,
        _ => return,
    };
    let id = object.get("id").cloned();
    let is_response =
        id.is_some() && (object.contains_key("result") || object.contains_key("error"));
    let method = object.get("method").and_then(Value::as_str);
    let initializes = method == Some("initialize");
    let is_handshake = initializes || method == Some("notifications/initialized");

    let worker_shared = Arc::clone(shared);
    if is_response {
        workers.spawn(shared, id, move |id| {
            forward_and_report(&worker_shared, &line, id.as_ref(), false);
        });
    } else if is_handshake {
        let generation = shared.barrier.issue();
        let complete = CompleteOnDrop {
            shared: Arc::clone(shared),
            generation,
        };
        workers.spawn(shared, id, move |id| {
            let _complete = complete;
            worker_shared.barrier.wait_for(generation - 1);
            forward_and_report(&worker_shared, &line, id.as_ref(), initializes);
        });
    } else {
        let wait_for = shared.barrier.current();
        workers.spawn(shared, id, move |id| {
            worker_shared.barrier.wait_for(wait_for);
            forward_and_report(&worker_shared, &line, id.as_ref(), false);
        });
    }
}

pub fn run(
    endpoint: &str,
    authorization: String,
    tool_exposure: Option<String>,
    input: &mut dyn Read,
    output: Box<dyn Write + Send>,
) -> ExitCode {
    let shared = Arc::new(Shared {
        endpoint: http::parse_endpoint(endpoint),
        authorization,
        tool_exposure,
        session: Mutex::new(Session::default()),
        output: Mutex::new(output),
        stopped: AtomicBool::new(false),
        barrier: SessionBarrier::new(),
    });
    let mut workers = Workers {
        handles: Vec::new(),
    };
    let mut splitter = LineSplitter::new();
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        if shared.stopped.load(Ordering::SeqCst) {
            // Nobody is reading stdout any more; leaving ends the blocked workers with the process.
            return ExitCode::SUCCESS;
        }
        match input.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => {
                for line in splitter.push(&buffer[..read]) {
                    dispatch(&shared, &mut workers, line);
                }
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(_) => break,
        }
    }
    if let Some(line) = splitter.finish() {
        dispatch(&shared, &mut workers, line);
    }
    for handle in workers.handles {
        let _ = handle.join();
    }
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn out_of_order_completion_waits_for_earlier_generations() {
        let barrier = Arc::new(SessionBarrier::new());
        assert_eq!(barrier.issue(), 1);
        assert_eq!(barrier.issue(), 2);

        barrier.complete(2);
        assert_eq!(lock(&barrier.state).completed, 0);

        let (sender, receiver) = mpsc::channel();
        let waiter = {
            let barrier = Arc::clone(&barrier);
            thread::spawn(move || {
                barrier.wait_for(2);
                sender.send(()).unwrap();
            })
        };
        assert!(receiver.recv_timeout(Duration::from_millis(100)).is_err());

        barrier.complete(1);
        receiver.recv_timeout(Duration::from_secs(5)).unwrap();
        waiter.join().unwrap();
        assert_eq!(lock(&barrier.state).completed, 2);
        assert!(lock(&barrier.state).pending.is_empty());
    }

    #[test]
    fn completing_an_already_covered_generation_is_a_no_op() {
        let barrier = SessionBarrier::new();
        barrier.complete(1);
        barrier.complete(1);
        let state = lock(&barrier.state);
        assert_eq!(state.completed, 1);
        assert!(state.pending.is_empty());
    }
}
