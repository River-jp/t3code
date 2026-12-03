//! Minimal HTTP/1.1 client over `std::net::TcpStream`: one `Connection: close` request per call.

use std::io::{self, Read, Write};
use std::net::{Ipv6Addr, TcpStream, ToSocketAddrs};
use std::time::Duration;

pub type Result<T> = std::result::Result<T, String>;

/// Matches undici's header and body timeouts.
const IO_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_HEAD_BYTES: usize = 64 * 1024;
const MAX_LINE_BYTES: usize = 8 * 1024;
const READ_CHUNK: usize = 16 * 1024;

pub fn io_message(error: &io::Error) -> String {
    match error.kind() {
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => "request timed out".to_string(),
        io::ErrorKind::UnexpectedEof => "unexpected end of response body".to_string(),
        _ => error.to_string(),
    }
}

/// Rejects anything that could split or smuggle an HTTP header line.
pub fn validate_header_value(name: &str, value: &str) -> Result<()> {
    if value
        .bytes()
        .any(|byte| byte == b'\r' || byte == b'\n' || byte == 0)
    {
        return Err(format!(
            "invalid {name}: control characters are not allowed"
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Endpoint {
    host: String,
    port: u16,
    target: String,
    host_header: String,
}

#[cfg(test)]
impl Endpoint {
    pub fn host_header(&self) -> &str {
        &self.host_header
    }
}

fn percent_encode_target(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte <= 0x20 || byte >= 0x7f || matches!(byte, b'"' | b'<' | b'>') {
            out.push_str(&format!("%{byte:02X}"));
        } else {
            out.push(byte as char);
        }
    }
    out
}

/// Parses an `http://` endpoint. The `Host` header follows `new URL(endpoint).host`.
pub fn parse_endpoint(raw: &str) -> Result<Endpoint> {
    validate_header_value("endpoint", raw)?;
    let raw = raw.trim();
    let Some((scheme, rest)) = raw.split_once("://") else {
        return Err("invalid endpoint URL".to_string());
    };
    if !scheme.eq_ignore_ascii_case("http") {
        return Err(format!(
            "unsupported endpoint scheme \"{}\"; only http:// endpoints are supported",
            scheme.to_ascii_lowercase()
        ));
    }
    let rest = rest.split('#').next().unwrap_or("");
    let authority_end = rest.find(['/', '?']).unwrap_or(rest.len());
    let (authority, target) = rest.split_at(authority_end);
    if authority.contains('@') {
        return Err("endpoint URLs with credentials are not supported".to_string());
    }
    let (host, port_text) = if let Some(after_bracket) = authority.strip_prefix('[') {
        let Some((inside, tail)) = after_bracket.split_once(']') else {
            return Err("invalid endpoint host".to_string());
        };
        let Some(address) = inside.parse::<Ipv6Addr>().ok() else {
            return Err("invalid endpoint IPv6 host".to_string());
        };
        let port = match tail {
            "" => None,
            _ => Some(
                tail.strip_prefix(':')
                    .ok_or_else(|| "invalid endpoint host".to_string())?,
            ),
        };
        (format!("[{address}]"), port)
    } else {
        let (host, port) = match authority.rsplit_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (authority, None),
        };
        let valid = !host.is_empty()
            && host
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_'));
        if !valid {
            return Err("invalid endpoint host".to_string());
        }
        (host.to_ascii_lowercase(), port)
    };
    let port = match port_text {
        None | Some("") => 80,
        Some(text) => {
            if !text.bytes().all(|byte| byte.is_ascii_digit()) {
                return Err("invalid endpoint port".to_string());
            }
            match text.parse::<u16>() {
                Ok(port) if port != 0 => port,
                _ => return Err("invalid endpoint port".to_string()),
            }
        }
    };
    let target = match target {
        "" => "/".to_string(),
        target if target.starts_with('?') => format!("/{}", percent_encode_target(target)),
        target => percent_encode_target(target),
    };
    let connect_host = host
        .strip_prefix('[')
        .and_then(|inner| inner.strip_suffix(']'))
        .unwrap_or(&host)
        .to_string();
    let host_header = if port == 80 {
        host
    } else {
        format!("{host}:{port}")
    };
    Ok(Endpoint {
        host: connect_host,
        port,
        target,
        host_header,
    })
}

struct Connection {
    stream: TcpStream,
    buffer: Vec<u8>,
    position: usize,
}

impl Connection {
    fn fill(&mut self) -> io::Result<usize> {
        if self.position == self.buffer.len() {
            self.buffer.clear();
            self.position = 0;
        } else if self.position > 0 {
            self.buffer.drain(..self.position);
            self.position = 0;
        }
        let start = self.buffer.len();
        self.buffer.resize(start + READ_CHUNK, 0);
        loop {
            match self.stream.read(&mut self.buffer[start..]) {
                Ok(read) => {
                    self.buffer.truncate(start + read);
                    return Ok(read);
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => {
                    self.buffer.truncate(start);
                    return Err(error);
                }
            }
        }
    }

    fn read_raw(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if self.position == self.buffer.len() && self.fill()? == 0 {
            return Ok(0);
        }
        let available = &self.buffer[self.position..];
        let count = available.len().min(out.len());
        out[..count].copy_from_slice(&available[..count]);
        self.position += count;
        Ok(count)
    }

    /// One line without its terminator, for chunk framing.
    fn read_line(&mut self) -> io::Result<Vec<u8>> {
        let mut line = Vec::new();
        loop {
            if self.position == self.buffer.len() && self.fill()? == 0 {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            let byte = self.buffer[self.position];
            self.position += 1;
            if byte == b'\n' {
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                return Ok(line);
            }
            line.push(byte);
            if line.len() > MAX_LINE_BYTES {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "chunk framing line is too long",
                ));
            }
        }
    }
}

enum Framing {
    Empty,
    Length(u64),
    UntilClose,
    Chunked(ChunkState),
}

enum ChunkState {
    Size,
    Data(u64),
    DataEnd,
    Trailers,
    Done,
}

/// The decoded response body, yielded as it arrives so SSE events are not held until close.
pub struct Body {
    connection: Connection,
    framing: Framing,
}

impl Read for Body {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        loop {
            match &mut self.framing {
                Framing::Empty => return Ok(0),
                Framing::UntilClose => return self.connection.read_raw(out),
                Framing::Length(remaining) => {
                    if *remaining == 0 {
                        return Ok(0);
                    }
                    let limit = out
                        .len()
                        .min(usize::try_from(*remaining).unwrap_or(usize::MAX));
                    let count = self.connection.read_raw(&mut out[..limit])?;
                    if count == 0 {
                        return Err(io::ErrorKind::UnexpectedEof.into());
                    }
                    *remaining -= count as u64;
                    return Ok(count);
                }
                Framing::Chunked(state) => match state {
                    ChunkState::Size => {
                        let line = self.connection.read_line()?;
                        let text = String::from_utf8_lossy(&line);
                        let size_text = text.split(';').next().unwrap_or("").trim();
                        let size = u64::from_str_radix(size_text, 16).map_err(|_| {
                            io::Error::new(io::ErrorKind::InvalidData, "invalid chunk size")
                        })?;
                        *state = if size == 0 {
                            ChunkState::Trailers
                        } else {
                            ChunkState::Data(size)
                        };
                    }
                    ChunkState::Data(remaining) => {
                        let limit = out
                            .len()
                            .min(usize::try_from(*remaining).unwrap_or(usize::MAX));
                        let count = self.connection.read_raw(&mut out[..limit])?;
                        if count == 0 {
                            return Err(io::ErrorKind::UnexpectedEof.into());
                        }
                        *remaining -= count as u64;
                        if *remaining == 0 {
                            *state = ChunkState::DataEnd;
                        }
                        return Ok(count);
                    }
                    ChunkState::DataEnd => {
                        if !self.connection.read_line()?.is_empty() {
                            return Err(io::Error::new(
                                io::ErrorKind::InvalidData,
                                "invalid chunk terminator",
                            ));
                        }
                        *state = ChunkState::Size;
                    }
                    ChunkState::Trailers => {
                        if self.connection.read_line()?.is_empty() {
                            *state = ChunkState::Done;
                        }
                    }
                    ChunkState::Done => return Ok(0),
                },
            }
        }
    }
}

pub struct Response {
    pub status: u16,
    headers: Vec<(String, String)>,
    pub body: Body,
}

impl Response {
    /// Case-insensitive lookup; repeated headers join with `, ` like `Headers.get`.
    pub fn header(&self, name: &str) -> Option<String> {
        let values: Vec<&str> = self
            .headers
            .iter()
            .filter(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
            .collect();
        (!values.is_empty()).then(|| values.join(", "))
    }

    pub fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

fn connect(endpoint: &Endpoint, timeout: Duration) -> Result<TcpStream> {
    let addresses = (endpoint.host.as_str(), endpoint.port)
        .to_socket_addrs()
        .map_err(|error| {
            format!(
                "could not resolve {}: {}",
                endpoint.host,
                io_message(&error)
            )
        })?;
    let mut last = None;
    for address in addresses {
        match TcpStream::connect_timeout(&address, timeout) {
            Ok(stream) => {
                let _ = stream.set_nodelay(true);
                stream
                    .set_read_timeout(Some(timeout))
                    .map_err(|error| io_message(&error))?;
                stream
                    .set_write_timeout(Some(timeout))
                    .map_err(|error| io_message(&error))?;
                return Ok(stream);
            }
            Err(error) => last = Some(error),
        }
    }
    Err(match last {
        Some(error) => format!(
            "could not connect to {}: {}",
            endpoint.host_header,
            io_message(&error)
        ),
        None => format!("could not resolve {}", endpoint.host),
    })
}

fn find_head_end(buffer: &[u8]) -> Option<usize> {
    buffer.windows(4).position(|window| window == b"\r\n\r\n")
}

fn parse_head(head: &[u8]) -> Result<(u16, Vec<(String, String)>)> {
    let text = String::from_utf8_lossy(head);
    let mut lines = text.split("\r\n");
    let status_line = lines.next().unwrap_or("");
    let mut parts = status_line.split_whitespace();
    let version = parts.next().unwrap_or("");
    let status = parts.next().unwrap_or("");
    if !version.starts_with("HTTP/1.") || status.len() != 3 {
        return Err("malformed HTTP response".to_string());
    }
    let status = status
        .parse::<u16>()
        .map_err(|_| "malformed HTTP response".to_string())?;
    let headers = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_string()))
        .collect();
    Ok((status, headers))
}

fn framing_for(status: u16, headers: &[(String, String)]) -> Result<Framing> {
    if status == 204 || status == 304 {
        return Ok(Framing::Empty);
    }
    let header = |name: &str| {
        headers
            .iter()
            .filter(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
            .collect::<Vec<_>>()
    };
    let transfer_encoding = header("transfer-encoding");
    if !transfer_encoding.is_empty() {
        // The body is only decoded for chunked framing, so any other coding (gzip, ...) would reach
        // the parser still encoded. `identity` is a no-op and may precede `chunked`.
        let codings: Vec<&str> = transfer_encoding
            .iter()
            .flat_map(|value| value.split(','))
            .map(str::trim)
            .filter(|coding| !coding.is_empty())
            .collect();
        let Some((last, earlier)) = codings.split_last() else {
            return Err("unsupported Transfer-Encoding".to_string());
        };
        let supported = last.eq_ignore_ascii_case("chunked")
            && earlier
                .iter()
                .all(|coding| coding.eq_ignore_ascii_case("identity"));
        return if supported {
            Ok(Framing::Chunked(ChunkState::Size))
        } else {
            Err("unsupported Transfer-Encoding".to_string())
        };
    }
    let lengths = header("content-length");
    let mut parsed = None;
    for value in lengths.iter().flat_map(|value| value.split(',')) {
        let length = value
            .trim()
            .parse::<u64>()
            .map_err(|_| "invalid Content-Length".to_string())?;
        if parsed.is_some_and(|previous| previous != length) {
            return Err("conflicting Content-Length headers".to_string());
        }
        parsed = Some(length);
    }
    Ok(match parsed {
        Some(length) => Framing::Length(length),
        None => Framing::UntilClose,
    })
}

fn read_head(stream: TcpStream) -> Result<Response> {
    let mut connection = Connection {
        stream,
        buffer: Vec::new(),
        position: 0,
    };
    loop {
        let end = loop {
            if let Some(end) = find_head_end(&connection.buffer[connection.position..]) {
                break end;
            }
            if connection.buffer.len() - connection.position > MAX_HEAD_BYTES {
                return Err("HTTP response headers are too large".to_string());
            }
            if connection.fill().map_err(|error| io_message(&error))? == 0 {
                return Err("connection closed before the response headers".to_string());
            }
        };
        let head_start = connection.position;
        let (status, headers) = parse_head(&connection.buffer[head_start..head_start + end])?;
        connection.position = head_start + end + 4;
        if (100..200).contains(&status) && status != 101 {
            continue;
        }
        if status == 101 {
            return Err("unexpected protocol upgrade".to_string());
        }
        let framing = framing_for(status, &headers)?;
        return Ok(Response {
            status,
            headers,
            body: Body {
                connection,
                framing,
            },
        });
    }
}

/// Sends one request and returns once the final response head is read.
pub fn send(
    endpoint: &Endpoint,
    method: &str,
    headers: &[(&str, &str)],
    body: Option<&[u8]>,
) -> Result<Response> {
    send_with_timeout(endpoint, method, headers, body, IO_TIMEOUT)
}

/// `send` with a custom connect/read/write timeout, for best-effort requests.
pub fn send_with_timeout(
    endpoint: &Endpoint,
    method: &str,
    headers: &[(&str, &str)],
    body: Option<&[u8]>,
    timeout: Duration,
) -> Result<Response> {
    for (name, value) in headers {
        validate_header_value(name, value)?;
    }
    let mut request = Vec::with_capacity(512 + body.map_or(0, <[u8]>::len));
    request.extend_from_slice(
        format!(
            "{method} {} HTTP/1.1\r\nHost: {}\r\nAccept-Encoding: identity\r\nConnection: close\r\n",
            endpoint.target, endpoint.host_header
        )
        .as_bytes(),
    );
    for (name, value) in headers {
        request.extend_from_slice(format!("{name}: {value}\r\n").as_bytes());
    }
    if let Some(body) = body {
        request.extend_from_slice(format!("Content-Length: {}\r\n", body.len()).as_bytes());
    }
    request.extend_from_slice(b"\r\n");
    if let Some(body) = body {
        request.extend_from_slice(body);
    }
    let mut stream = connect(endpoint, timeout)?;
    stream
        .write_all(&request)
        .and_then(|()| stream.flush())
        .map_err(|error| io_message(&error))?;
    read_head(stream)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ipv4_with_port() {
        let endpoint = parse_endpoint("http://127.0.0.1:43123/mcp").unwrap();
        assert_eq!(endpoint.host, "127.0.0.1");
        assert_eq!(endpoint.port, 43123);
        assert_eq!(endpoint.target, "/mcp");
        assert_eq!(endpoint.host_header(), "127.0.0.1:43123");
    }

    #[test]
    fn parses_bracketed_ipv6() {
        let endpoint = parse_endpoint("http://[::1]:43123/mcp?x=1").unwrap();
        assert_eq!(endpoint.host, "::1");
        assert_eq!(endpoint.target, "/mcp?x=1");
        assert_eq!(endpoint.host_header(), "[::1]:43123");
    }

    #[test]
    fn omitted_or_default_port_is_80_and_left_out_of_the_host_header() {
        let omitted = parse_endpoint("http://tailnet-host.example").unwrap();
        assert_eq!(omitted.port, 80);
        assert_eq!(omitted.target, "/");
        assert_eq!(omitted.host_header(), "tailnet-host.example");
        assert_eq!(
            parse_endpoint("http://10.0.0.5:80/a")
                .unwrap()
                .host_header(),
            "10.0.0.5"
        );
    }

    #[test]
    fn query_without_path_gets_a_root_path() {
        assert_eq!(parse_endpoint("http://h?x=1").unwrap().target, "/?x=1");
    }

    #[test]
    fn rejects_other_schemes_and_header_injection() {
        assert!(parse_endpoint("https://example.com/mcp").is_err());
        assert!(parse_endpoint("http://h/mcp\r\nX: y").is_err());
        assert!(parse_endpoint("http://user:pw@h/mcp").is_err());
        assert!(parse_endpoint("http://h:99999/mcp").is_err());
        assert!(parse_endpoint("http://h:0/mcp").is_err());
        assert!(parse_endpoint("http://[::1]:0/mcp").is_err());
        assert!(parse_endpoint("not a url").is_err());
    }

    fn headers(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect()
    }

    #[test]
    fn framing_accepts_only_chunked_optionally_after_identity() {
        let framing = |value: &str| framing_for(200, &headers(&[("transfer-encoding", value)]));
        assert!(matches!(framing("chunked"), Ok(Framing::Chunked(_))));
        assert!(matches!(
            framing("Identity, Chunked"),
            Ok(Framing::Chunked(_))
        ));
        for rejected in [
            "gzip, chunked",
            "chunked, gzip",
            "gzip",
            "chunked, identity",
            "",
        ] {
            assert_eq!(
                framing(rejected).err().as_deref(),
                Some("unsupported Transfer-Encoding"),
                "{rejected}"
            );
        }
        let split = headers(&[
            ("transfer-encoding", "gzip"),
            ("transfer-encoding", "chunked"),
        ]);
        assert!(framing_for(200, &split).is_err());
    }

    #[test]
    fn response_header_lookup_ignores_case_of_the_requested_name() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let stream = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let response = Response {
            status: 200,
            headers: headers(&[
                ("content-type", "text/event-stream"),
                ("x-a", "1"),
                ("x-a", "2"),
            ]),
            body: Body {
                connection: Connection {
                    stream,
                    buffer: Vec::new(),
                    position: 0,
                },
                framing: Framing::Empty,
            },
        };
        assert_eq!(
            response.header("Content-Type").as_deref(),
            Some("text/event-stream")
        );
        assert_eq!(response.header("X-A").as_deref(), Some("1, 2"));
        assert_eq!(response.header("missing"), None);
    }

    #[test]
    fn header_values_reject_line_breaks() {
        assert!(validate_header_value("authorization", "Bearer a\r\nX: y").is_err());
        assert!(validate_header_value("authorization", "Bearer ok").is_ok());
    }
}
