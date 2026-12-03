//! Byte-level line splitting that matches `TextDecoder` + Effect `Stream.splitLines`.

const BOM: [u8; 3] = [0xef, 0xbb, 0xbf];

/// Splits on `\n`, `\r\n` and a lone `\r`, never on U+2028/U+2029. Those separators are ASCII bytes
/// that cannot occur inside a multi-byte UTF-8 sequence, so splitting before decoding is safe.
#[derive(Default)]
pub struct LineSplitter {
    pending: Vec<u8>,
    first_line: bool,
}

impl LineSplitter {
    pub fn new() -> Self {
        Self {
            pending: Vec::new(),
            first_line: true,
        }
    }

    fn take_line(&mut self, mut line: Vec<u8>) -> Vec<u8> {
        if self.first_line {
            self.first_line = false;
            if line.starts_with(&BOM) {
                line.drain(..BOM.len());
            }
        }
        line
    }

    /// Returns every line completed by `bytes`. Empty lines are returned too; callers skip them.
    pub fn push(&mut self, bytes: &[u8]) -> Vec<Vec<u8>> {
        let mut lines = Vec::new();
        let mut start = 0;
        for (index, byte) in bytes.iter().enumerate() {
            if *byte == b'\n' || *byte == b'\r' {
                self.pending.extend_from_slice(&bytes[start..index]);
                start = index + 1;
                let line = std::mem::take(&mut self.pending);
                lines.push(self.take_line(line));
            }
        }
        self.pending.extend_from_slice(&bytes[start..]);
        lines
    }

    /// The unterminated final line, if any.
    pub fn finish(&mut self) -> Option<Vec<u8>> {
        if self.pending.is_empty() {
            return None;
        }
        let line = std::mem::take(&mut self.pending);
        Some(self.take_line(line))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn split_all(chunks: &[&[u8]]) -> Vec<String> {
        let mut splitter = LineSplitter::new();
        let mut lines = Vec::new();
        for chunk in chunks {
            lines.extend(splitter.push(chunk));
        }
        lines.extend(splitter.finish());
        lines
            .into_iter()
            .filter(|line| !line.is_empty())
            .map(|line| String::from_utf8(line).unwrap())
            .collect()
    }

    #[test]
    fn splits_lf_crlf_and_lone_cr() {
        assert_eq!(split_all(&[b"a\nb\r\nc\rd"]), ["a", "b", "c", "d"]);
    }

    #[test]
    fn keeps_unicode_line_separators_inside_a_line() {
        assert_eq!(
            split_all(&["a\u{2028}b\u{2029}c\n".as_bytes()]),
            ["a\u{2028}b\u{2029}c"]
        );
    }

    #[test]
    fn joins_multibyte_sequences_split_across_reads() {
        let bytes = "x\u{1f30d}y\n".as_bytes();
        assert_eq!(split_all(&[&bytes[..3], &bytes[3..]]), ["x\u{1f30d}y"]);
    }

    #[test]
    fn strips_a_leading_bom_once() {
        assert_eq!(
            split_all(&[b"\xef\xbb", b"\xbfone\n\xef\xbb\xbftwo\n"]),
            ["one", "\u{feff}two"]
        );
    }

    #[test]
    fn emits_an_unterminated_final_line() {
        assert_eq!(split_all(&[b"a\n", b"tail"]), ["a", "tail"]);
    }

    #[test]
    fn crlf_split_across_reads_yields_only_blank_lines() {
        assert_eq!(split_all(&[b"a\r", b"\nb\n"]), ["a", "b"]);
    }
}
