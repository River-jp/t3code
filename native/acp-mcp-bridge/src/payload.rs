//! Turns an MCP HTTP response into JSON-RPC payloads, mirroring `mcpResponsePayloads.ts`.

use std::io::Read;

use serde_json::Value;

use crate::http::{Response, Result, io_message};

const MAX_BODY_BYTES: usize = 64 * 1024 * 1024;
const READ_CHUNK: usize = 16 * 1024;

/// What the next separator scan finds at a position.
enum Break {
    Len(usize),
    NeedMore,
    None,
}

fn line_break_at(buffer: &[u8], index: usize) -> Break {
    match buffer.get(index) {
        Some(b'\n') => Break::Len(1),
        Some(b'\r') => match buffer.get(index + 1) {
            Some(b'\n') => Break::Len(2),
            Some(_) => Break::Len(1),
            // A trailing CR may still become CRLF.
            None => Break::NeedMore,
        },
        _ => Break::None,
    }
}

/// Splits an SSE byte stream on a blank line (two consecutive line breaks) as bytes arrive.
pub struct SseParser {
    buffer: Vec<u8>,
    scanned: usize,
}

impl SseParser {
    pub fn new() -> Self {
        Self {
            buffer: Vec::new(),
            scanned: 0,
        }
    }

    pub fn push(&mut self, bytes: &[u8]) {
        self.buffer.extend_from_slice(bytes);
    }

    fn next_separator(&mut self) -> Option<(usize, usize)> {
        let mut index = self.scanned;
        while index < self.buffer.len() {
            match line_break_at(&self.buffer, index) {
                Break::Len(first) if index + first >= self.buffer.len() => {
                    // The second break may still arrive; rescan from here.
                    self.scanned = index;
                    return None;
                }
                Break::Len(first) => match line_break_at(&self.buffer, index + first) {
                    Break::Len(second) => return Some((index, index + first + second)),
                    // Like the JS regex, a CR that ends the buffer counts as a lone-CR break; the
                    // LF that may follow only adds an empty line to the next event.
                    Break::NeedMore => return Some((index, index + first + 1)),
                    Break::None => {}
                },
                Break::NeedMore => {
                    self.scanned = index;
                    return None;
                }
                Break::None => {}
            }
            index += 1;
        }
        self.scanned = index;
        None
    }

    /// The `data:` payload of the next complete event that carries one.
    pub fn next_data(&mut self) -> Result<Option<String>> {
        loop {
            let Some((start, end)) = self.next_separator() else {
                if self.buffer.len() > MAX_BODY_BYTES {
                    return Err("SSE event is too large".to_string());
                }
                return Ok(None);
            };
            let data = event_data(&String::from_utf8_lossy(&self.buffer[..start]));
            self.buffer.drain(..end);
            self.scanned = 0;
            if !data.is_empty() {
                return Ok(Some(data));
            }
        }
    }
}

fn event_data(raw_event: &str) -> String {
    let mut lines: Vec<&str> = Vec::new();
    let mut start = 0;
    let bytes = raw_event.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'\n' => {
                lines.push(&raw_event[start..index]);
                index += 1;
                start = index;
            }
            b'\r' => {
                lines.push(&raw_event[start..index]);
                index += if bytes.get(index + 1) == Some(&b'\n') {
                    2
                } else {
                    1
                };
                start = index;
            }
            _ => index += 1,
        }
    }
    lines.push(&raw_event[start..]);
    lines
        .into_iter()
        .filter_map(|line| line.strip_prefix("data:"))
        .map(str::trim_start)
        .collect::<Vec<_>>()
        .join("\n")
}

fn media_type(response: &Response) -> String {
    response
        .header("content-type")
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

fn parse_json(text: &str) -> Result<Value> {
    serde_json::from_str::<Value>(text)
        .map_err(|error| format!("invalid JSON in response: {error}"))
}

/// Feeds every JSON payload of a successful response to `on_payload`, as soon as it is complete.
pub fn for_each_payload(
    response: &mut Response,
    on_payload: &mut dyn FnMut(Value) -> Result<()>,
) -> Result<()> {
    if response.status == 202 || response.status == 204 {
        return Ok(());
    }
    if media_type(response) == "text/event-stream" {
        let mut parser = SseParser::new();
        let mut chunk = [0u8; READ_CHUNK];
        loop {
            let read = response
                .body
                .read(&mut chunk)
                .map_err(|error| io_message(&error))?;
            if read == 0 {
                // An event the server never terminated with a blank line is dropped.
                return Ok(());
            }
            parser.push(&chunk[..read]);
            while let Some(data) = parser.next_data()? {
                on_payload(parse_json(&data)?)?;
            }
        }
    }
    let mut bytes = Vec::new();
    (&mut response.body)
        .take(MAX_BODY_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| io_message(&error))?;
    if bytes.len() > MAX_BODY_BYTES {
        return Err("response body is too large".to_string());
    }
    let text = String::from_utf8_lossy(&bytes);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    if text.trim().is_empty() {
        return Ok(());
    }
    on_payload(parse_json(text)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn drain(parser: &mut SseParser) -> Vec<String> {
        let mut out = Vec::new();
        while let Some(data) = parser.next_data().unwrap() {
            out.push(data);
        }
        out
    }

    #[test]
    fn emits_events_split_on_every_blank_line_style() {
        for separator in ["\n\n", "\r\n\r\n", "\r\r", "\r\n\n", "\n\r\n", "\r\n\r"] {
            let mut parser = SseParser::new();
            parser.push(format!("data: one{separator}data: two{separator}").as_bytes());
            assert_eq!(
                drain(&mut parser),
                ["one", "two"],
                "separator {separator:?}"
            );
        }
    }

    #[test]
    fn a_trailing_cr_ends_an_event_and_a_following_lf_is_harmless() {
        let mut parser = SseParser::new();
        parser.push(b"data: a\r\n\r");
        assert_eq!(drain(&mut parser), ["a"]);
        parser.push(b"\ndata: b\n\n");
        assert_eq!(drain(&mut parser), ["b"]);
    }

    #[test]
    fn a_lone_trailing_cr_waits_for_more_bytes() {
        let mut parser = SseParser::new();
        parser.push(b"data: a\r");
        assert!(drain(&mut parser).is_empty());
        parser.push(b"\n\ndata: b\n\n");
        assert_eq!(drain(&mut parser), ["a", "b"]);
    }

    #[test]
    fn joins_multiple_data_lines_and_skips_other_fields_and_empty_events() {
        let mut parser = SseParser::new();
        parser.push(b"event: message\ndata:  a\ndata:b\n\n\n\ndata:\n\n: comment\n\ndata: c\n\n");
        assert_eq!(drain(&mut parser), ["a\nb", "c"]);
    }

    #[test]
    fn drops_an_unterminated_trailing_event() {
        let mut parser = SseParser::new();
        parser.push(b"data: done\n\ndata: partial");
        assert_eq!(drain(&mut parser), ["done"]);
    }

    #[test]
    fn handles_bytes_arriving_one_at_a_time() {
        let mut parser = SseParser::new();
        let mut seen = Vec::new();
        for byte in "data: \u{1f30d}\r\n\r\ndata: x\n\n".as_bytes() {
            parser.push(&[*byte]);
            seen.extend(drain(&mut parser));
        }
        assert_eq!(seen, ["\u{1f30d}", "x"]);
    }
}
