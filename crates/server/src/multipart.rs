//! Just enough multipart/form-data (RFC 7578) for bundle uploads: parts are
//! taken by order, and their names and headers are ignored (spec 7.2).

/// The boundary from a `multipart/form-data; boundary=...` content type.
pub fn boundary(content_type: &str) -> Option<String> {
    let mut parts = content_type.split(';');
    if !parts
        .next()?
        .trim()
        .eq_ignore_ascii_case("multipart/form-data")
    {
        return None;
    }
    parts
        .find_map(|p| {
            let (k, v) = p.split_once('=')?;
            k.trim()
                .eq_ignore_ascii_case("boundary")
                .then(|| v.trim().trim_matches('"').to_string())
        })
        .filter(|b| !b.is_empty() && b.len() <= 70)
}

fn find(hay: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if from > hay.len() || needle.is_empty() {
        return None;
    }
    let first = needle[0];
    let mut i = from;
    while i + needle.len() <= hay.len() {
        match hay[i..hay.len() - needle.len() + 1]
            .iter()
            .position(|&b| b == first)
        {
            None => return None,
            Some(p) => {
                i += p;
                if &hay[i..i + needle.len()] == needle {
                    return Some(i);
                }
                i += 1;
            }
        }
    }
    None
}

/// The bodies of every part, in order.
pub fn parse<'a>(body: &'a [u8], boundary: &str) -> Result<Vec<&'a [u8]>, &'static str> {
    let delim = format!("--{boundary}");
    let delim = delim.as_bytes();
    // The first delimiter may open the body or follow a preamble line.
    let mut pos = if body.starts_with(delim) {
        delim.len()
    } else {
        let mut d = b"\r\n".to_vec();
        d.extend_from_slice(delim);
        find(body, &d, 0).ok_or("no multipart boundary")? + d.len()
    };
    let mut close = b"\r\n".to_vec();
    close.extend_from_slice(delim);
    let mut parts = Vec::new();
    loop {
        if body[pos..].starts_with(b"--") {
            return Ok(parts);
        }
        // Transport padding, then CRLF.
        while pos < body.len() && (body[pos] == b' ' || body[pos] == b'\t') {
            pos += 1;
        }
        if !body[pos..].starts_with(b"\r\n") {
            return Err("bad multipart delimiter line");
        }
        pos += 2;
        let headers_end = find(body, b"\r\n\r\n", pos).map(|i| i + 4);
        // A part with no headers starts with the blank line straight away.
        let start = if body[pos..].starts_with(b"\r\n") {
            pos + 2
        } else {
            headers_end.ok_or("unterminated part headers")?
        };
        let end = find(body, &close, start).ok_or("unterminated multipart part")?;
        parts.push(&body[start..end]);
        pos = end + close.len();
        if parts.len() > 70_000 {
            return Err("too many parts");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_parts_in_order() {
        assert_eq!(
            boundary("multipart/form-data; boundary=\"abc\"").as_deref(),
            Some("abc")
        );
        assert_eq!(boundary("application/json"), None);
        let body = b"preamble\r\n--abc\r\nContent-Disposition: form-data; name=\"bundle\"\r\nContent-Type: application/json\r\n\r\n{\"envelope\":\"x\"}\r\n--abc\r\nContent-Disposition: form-data; name=\"c0\"\r\n\r\n\x00\r\n--ab\x01\r\n--abc--\r\n";
        let parts = parse(body, "abc").unwrap();
        assert_eq!(
            parts,
            vec![&b"{\"envelope\":\"x\"}"[..], &b"\x00\r\n--ab\x01"[..]]
        );
        assert!(parse(b"--abc\r\nX: y\r\n\r\nunterminated", "abc").is_err());
    }
}
